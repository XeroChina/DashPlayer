import type { ForgeConfig } from '@electron-forge/shared-types';
import { VitePlugin } from '@electron-forge/plugin-vite';
import { FusesPlugin } from '@electron-forge/plugin-fuses';
import { FuseV1Options, FuseVersion } from '@electron/fuses';
import path from 'node:path';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { MAIN_RUNTIME_EXTERNALS } from './vite.main.config';

const execFileAsync = promisify(execFile);

/**
 * 判断路径是否存在（fs/promises 没有 exists）。
 *
 * @param target 待检查的绝对路径。
 * @returns 路径存在时返回 true。
 */
const pathExists = async (target: string): Promise<boolean> => {
    try {
        await fs.access(target);
        return true;
    } catch {
        return false;
    }
};

/**
 * 打包时裁掉非目标平台/架构的原生库变体。
 *
 * 背景：onnxruntime-node 会把 darwin/linux/win32 × x64/arm64 六套预编译库
 * （约 208MB）一起装进 node_modules，其中 5/6 对当前产物毫无用处；这些异架构
 * ELF 还会让 Linux RPM 打包阶段的 brp-strip 报 "Unable to recognise the
 * format" 而整包失败。sharp 的平台包、better-sqlite3 的预编译目录同理。
 *
 * 裁剪路径与依赖包内的实际布局强耦合：依赖升级改变布局后，失效的路径只会静默
 * 跳过（pathExists 判空），异架构文件重新混进产物，直到 RPM 打包阶段才以看不懂的
 * strip 报错暴露（v6.18.0 Linux 产物缺失即此因）。因此升级这些依赖时要同步核对
 * 下面每条路径，宁可在此显式失败。
 *
 * @param buildPath 打包暂存目录（应用根目录）。
 * @param platform 目标平台（darwin/linux/win32/mas）。
 * @param arch 目标架构（x64/arm64/ia32）。
 */
const pruneForeignNativeVariants = async (buildPath: string, platform: string, arch: string): Promise<void> => {
    // mac App Store 构建的原生库目录名与 darwin 一致
    const nativePlatform = platform === 'mas' ? 'darwin' : platform;

    const drop = async (target: string): Promise<void> => {
        if (!await pathExists(target)) return;
        await fs.rm(target, { recursive: true, force: true });
        console.log(`[prune-native] 移除 ${path.relative(buildPath, target)}`);
    };

    // onnxruntime-node：bin/napi-v3/<platform>/<arch> 只保留目标组合
    const variantsRoot = path.join(buildPath, 'node_modules/onnxruntime-node/bin/napi-v3');
    if (await pathExists(variantsRoot)) {
        for (const variantPlatform of await fs.readdir(variantsRoot)) {
            const platformDir = path.join(variantsRoot, variantPlatform);
            if (variantPlatform !== nativePlatform) {
                await drop(platformDir);
                continue;
            }
            for (const variantArch of await fs.readdir(platformDir)) {
                if (variantArch !== arch) {
                    await drop(path.join(platformDir, variantArch));
                }
            }
        }
    }

    // sharp：@img/sharp-<platform>-<arch>、@img/sharp-libvips-<platform>-<arch>
    const imgRoot = path.join(buildPath, 'node_modules/@img');
    if (await pathExists(imgRoot)) {
        for (const pkg of await fs.readdir(imgRoot)) {
            if (!pkg.startsWith('sharp-') || pkg.includes(`-${nativePlatform}-${arch}`)) continue;
            await drop(path.join(imgRoot, pkg));
        }
    }

    // better-sqlite3：13 起改为 NAPI 预编译，全部平台/架构扁平平铺在 prebuilds/ 下
    // （prebuilds/<platform>-<arch>.node；12 及更早的 bin/<platform>-<arch>-<abi>/ 已不存在）。
    // 运行时 lib/binding.js 只按 process.platform/arch 取一个文件，其余组合既无用又是
    // RPM brp-strip 的失败源；linuxmusl-* 同理（glibc 发行版上永远不会被加载）。
    const sqlitePrebuildsRoot = path.join(buildPath, 'node_modules/better-sqlite3/prebuilds');
    const sqlitePrebuildKeep = `${nativePlatform}-${arch}.node`;
    if (!await pathExists(path.join(sqlitePrebuildsRoot, sqlitePrebuildKeep))) {
        // 布局再次变化时必须当场失败：静默跳过会重新发出含异架构原生库的包，
        // 且只在 Linux RPM 阶段以 strip 报错的形式间接暴露
        throw new Error(`better-sqlite3 缺少本平台预编译产物，prebuilds 布局可能已变化：${sqlitePrebuildsRoot}`);
    }
    for (const variant of await fs.readdir(sqlitePrebuildsRoot)) {
        if (variant === sqlitePrebuildKeep) continue;
        await drop(path.join(sqlitePrebuildsRoot, variant));
    }
};

/**
 * 裁剪随包 node_modules 中不参与运行的文件，降低安装包体积。
 *
 * 只删除明确不会在执行期读取的内容：source map、类型声明、TypeScript 源码、
 * 调试符号与导出库、文档测试目录；@huggingface/transformers 仅保留 Node 入口
 * 实际引用的两个 bundle，避免把浏览器端 WASM 与 Web bundle 打进桌面应用。
 * better-sqlite3 运行期只用 lib 与 prebuilds，C++ 源码（deps/src）一并移除。
 *
 * @param buildPath 打包暂存目录（应用根目录）。
 */
const pruneRuntimePackageJunk = async (buildPath: string): Promise<void> => {
    const nodeModulesRoot = path.join(buildPath, 'node_modules');
    if (!await pathExists(nodeModulesRoot)) return;

    const junkDirNames = new Set([
        'test', 'tests', '__tests__', '__mocks__', 'docs', 'doc',
        'example', 'examples', 'benchmark', 'benchmarks',
        '.github', '.circleci', '.vscode', 'coverage',
    ]);
    const junkExtensions = new Set([
        '.map', '.ts', '.tsx', '.mts', '.cts', '.tsbuildinfo',
        '.pdb', '.lib', '.exp', '.iobj', '.ipdb',
    ]);
    const docExtensions = new Set(['.md', '.markdown', '.mdx', '.rst']);
    const docBaseNames = new Set([
        'readme', 'changelog', 'changes', 'history', 'contributing',
        'code_of_conduct', 'authors', 'security',
    ]);

    const shouldRemoveFile = (name: string): boolean => {
        const lower = name.toLowerCase();
        const extension = path.extname(lower);
        if (junkExtensions.has(extension) || lower.endsWith('.d.ts') || lower.endsWith('.d.mts') || lower.endsWith('.d.cts')) {
            return true;
        }
        const isLegalNotice = /^(license|licence|copying|notice)/.test(lower);
        if (docExtensions.has(extension) && !isLegalNotice) {
            return true;
        }
        const baseName = docExtensions.has(extension) ? lower.slice(0, -extension.length) : lower;
        return docBaseNames.has(baseName) && !isLegalNotice;
    };

    let removedFiles = 0;
    let removedDirs = 0;
    const removeEntry = async (target: string): Promise<void> => {
        const stat = await fs.stat(target);
        await fs.rm(target, { recursive: stat.isDirectory(), force: true });
        if (stat.isDirectory()) {
            removedDirs += 1;
        } else {
            removedFiles += 1;
        }
    };
    const walk = async (dir: string): Promise<void> => {
        for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
            const fullPath = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                if (junkDirNames.has(entry.name.toLowerCase())) {
                    await removeEntry(fullPath);
                    continue;
                }
                await walk(fullPath);
            } else if (entry.isFile() && shouldRemoveFile(entry.name)) {
                await removeEntry(fullPath);
            }
        }
    };
    await walk(nodeModulesRoot);

    // better-sqlite3 运行期只加载 lib 与 prebuilds/<platform>-<arch>.node
    const betterSqliteDir = path.join(nodeModulesRoot, 'better-sqlite3');
    for (const relative of ['deps', 'src', 'binding.gyp']) {
        const target = path.join(betterSqliteDir, relative);
        if (await pathExists(target)) {
            await removeEntry(target);
            console.log(`[prune-runtime] 移除 ${path.relative(buildPath, target)}`);
        }
    }

    // @huggingface/transformers 在 Node 侧只用 dist/transformers.node.{cjs,mjs}
    const transformersDist = path.join(nodeModulesRoot, '@huggingface/transformers/dist');
    if (await pathExists(transformersDist)) {
        const keepNames = new Set(['transformers.node.cjs', 'transformers.node.mjs']);
        for (const entry of await fs.readdir(transformersDist)) {
            if (keepNames.has(entry)) continue;
            await removeEntry(path.join(transformersDist, entry));
        }
    }

    console.log(`[prune-runtime] 移除 ${removedFiles} 个非运行文件、${removedDirs} 个文档/测试目录`);
};

/**
 * onnxruntime 原生绑定动态依赖的 VC++ 运行库清单（x64）。
 * 与 onnxruntime_binding.node / onnxruntime.dll 的导入表一一对应；升级 onnxruntime 时要重新核对。
 */
const ONNXRUNTIME_WINDOWS_VC_DLLS = ['msvcp140.dll', 'msvcp140_1.dll', 'vcruntime140.dll', 'vcruntime140_1.dll'];

/**
 * 把 VC++ 运行库随包分发到 onnxruntime-node 的 win32 绑定目录。
 *
 * 背景：onnxruntime-node 分发的是微软预编译的 /MD 二进制（绑定与 onnxruntime.dll 的
 * 导入表依赖 MSVCP140(_1)/VCRUNTIME140(_1)），而干净 Windows（未装 VC++
 * Redistributable）的 System32 里没有这些 DLL，Node 以 dlopen 加载绑定时直接报
 * 「找不到指定的模块」(126)，轻量翻译整条链路不可用。Node 以
 * LOAD_WITH_ALTERED_SEARCH_PATH 加载 .node，依赖优先在绑定自身目录解析，所以把运行库
 * 副本放到绑定同目录（随 asar unpack 落到 app.asar.unpacked 内）即可自足。
 *
 * 来源取构建机 System32（与 download.mjs 的 vcomp140 同源、同 fail-closed 约定）：
 * vc_redist 安装的副本是 app-local 可再分发版本，缺件说明构建机没装 VC++
 * Redistributable，显式失败而不是发出一个在干净系统上不可用的包。该副本不随
 * Windows Update 更新：微软给 CRT 发安全更新时需要跟版重建安装包。
 *
 * @param buildPath 打包暂存目录（应用根目录）。
 * @param platform 目标平台（darwin/linux/win32/mas）。
 * @param arch 目标架构（x64/arm64/ia32）。
 */
const bundleVcRuntimeForOnnxruntime = async (buildPath: string, platform: string, arch: string): Promise<void> => {
    if (platform !== 'win32') return;
    if (arch !== 'x64') {
        throw new Error(`onnxruntime 的 VC++ 运行库随包只支持 win32/x64，当前目标架构为 ${arch}：需要补充该架构的运行库来源`);
    }
    const targetDir = path.join(buildPath, 'node_modules/onnxruntime-node/bin/napi-v3/win32/x64');
    if (!await pathExists(targetDir)) {
        throw new Error(`打包暂存目录里没有 onnxruntime 绑定目录：${targetDir}，检查 node_modules 白名单是否漏了 onnxruntime-node`);
    }
    for (const name of ONNXRUNTIME_WINDOWS_VC_DLLS) {
        const src = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', name);
        if (!await pathExists(src)) {
            throw new Error(`找不到 ${src}：Windows 打包需要构建机安装 VC++ Redistributable（微软官方 vc_redist.x64.exe），轻量翻译依赖随包的这些运行库`);
        }
        const dest = path.join(targetDir, name);
        await fs.copyFile(src, dest);
        console.log(`[onnxruntime-crt] ${name} -> ${path.relative(buildPath, dest)}`);
    }
};

/**
 * 校验打包产物里随包运行库确实落到了绑定目录。
 *
 * asar unpack 规则或 node_modules 白名单一旦回归，运行库会被留在 asar 内或直接丢包
 * （实测的失败形态就是干净系统上 dlopen 报 126），在这里当场失败而不是等用户报错。
 *
 * @param packageResult postPackage 提供的打包结果（平台与产物目录）。
 */
const assertOnnxruntimeVcRuntimePacked = async (packageResult: { platform: string; outputPaths: string[] }): Promise<void> => {
    if (packageResult.platform !== 'win32') return;
    for (const outputPath of packageResult.outputPaths) {
        for (const name of ONNXRUNTIME_WINDOWS_VC_DLLS) {
            const dllPath = path.join(outputPath, 'resources/app.asar.unpacked/node_modules/onnxruntime-node/bin/napi-v3/win32/x64', name);
            if (!await pathExists(dllPath)) {
                throw new Error(`打包产物缺少随包运行库：${dllPath}，干净 Windows 上轻量翻译会加载失败`);
            }
        }
        console.log(`[onnxruntime-crt] 产物校验通过：${outputPath}`);
    }
};

/**
 * 从打包产物中移除历史遗留的内置 ffmpeg/ffprobe。
 *
 * 应用现在要求使用系统已安装或用户手动指定的 FFmpeg，不再随包分发；`lib` 目录由
 * extraResource 整体拷贝，构建机若残留旧文件会一并打进安装包，因此在此兜底清理。
 *
 * @param packageResult postPackage 提供的打包结果（平台与产物目录）。
 */
const pruneBundledFfmpeg = async (packageResult: { platform: string; outputPaths: string[] }): Promise<void> => {
    const names = ['ffmpeg', 'ffmpeg.exe', 'ffprobe', 'ffprobe.exe'];
    for (const outputPath of packageResult.outputPaths) {
        const resourceDirs = packageResult.platform === 'darwin'
            ? (await fs.readdir(outputPath))
                .filter((entry) => entry.endsWith('.app'))
                .map((entry) => path.join(outputPath, entry, 'Contents', 'Resources'))
            : [path.join(outputPath, 'resources')];
        for (const resourceDir of resourceDirs) {
            for (const name of names) {
                const target = path.join(resourceDir, 'lib', name);
                if (await pathExists(target)) {
                    await fs.rm(target, { force: true });
                    console.log(`[ffmpeg] 移除随包二进制：${target}`);
                }
            }
        }
    }
};

/**
 * 裁剪 Electron 自带的多语言资源，仅保留应用实际使用的中英文。
 *
 * @param packageResult postPackage 提供的打包结果（平台与产物目录）。
 */
const pruneElectronLocales = async (packageResult: { platform: string; outputPaths: string[] }): Promise<void> => {
    const keepLocales = new Set(['en-US.pak', 'zh-CN.pak']);
    for (const outputPath of packageResult.outputPaths) {
        const localesDir = path.join(outputPath, 'locales');
        if (!await pathExists(localesDir)) continue;
        for (const entry of await fs.readdir(localesDir)) {
            if (!entry.endsWith('.pak') || keepLocales.has(entry)) continue;
            await fs.rm(path.join(localesDir, entry), { force: true });
        }
    }
};

/**
 * 把 mac 打包产物就地重签为有效的 ad-hoc 签名。
 *
 * 背景：未配置 osxSign 时，electron-packager 的产物保留 Electron 预编译二进制的
 * ad-hoc 签名（identifier=com.github.Electron），而打包阶段对 Info.plist 的改写
 * （应用名、extendInfo 用途声明）让这份签名失效（codesign --verify 报
 * invalid Info.plist）。macOS 对签名无效的应用直接拒绝麦克风等 TCC 授权：
 * 不弹授权框、系统设置里不出现条目、也不留拒绝记录，授权状态一律 denied。
 * ad-hoc 重签后系统才会正常弹授权框；identifier 会自动取 Info.plist 的 bundle id。
 *
 * @param packageResult postPackage 提供的打包结果（平台与产物目录；mac 的 .app 在目录内）。
 */
const adhocResignMacApp = async (packageResult: { platform: string; outputPaths: string[] }): Promise<void> => {
    if (packageResult.platform !== 'darwin') return;
    for (const outputPath of packageResult.outputPaths) {
        const appBundles = (await fs.readdir(outputPath)).filter((entry) => entry.endsWith('.app'));
        if (appBundles.length === 0) {
            throw new Error(`mac 产物目录里没有 .app：${outputPath}`);
        }
        for (const bundle of appBundles) {
            const appPath = path.join(outputPath, bundle);
            console.log(`[mac-sign] ad-hoc 重签 ${appPath}`);
            await execFileAsync('codesign', ['--force', '--deep', '--sign', '-', appPath]);
        }
    }
};

/**
 * 不需要打进桌面端生产包的传递依赖名集合。
 *
 * - `onnxruntime-web`：`@huggingface/transformers` 的 Node 入口（`transformers.node.*`）编译期已忽略它，
 *   排除该浏览器端子树可从安装包省去约 97MB 无用 WASM 与类型定义；
 * - `node-addon-api`：仅为 C++ 原生模块编译期头文件；
 * - `undici-types` / `type-fest`：纯 TypeScript 类型声明包。
 */
const IGNORED_RUNTIME_PACKAGES = new Set(['onnxruntime-web', 'node-addon-api', 'undici-types', 'type-fest']);

/**
 * 判断某个传递依赖在桌面端运行时打包阶段是否应跳过。
 *
 * @param packageName npm 包名。
 * @returns 属于编译期/纯类型/浏览器端占位包时返回 true。
 */
const shouldSkipRuntimePackage = (packageName: string): boolean =>
    IGNORED_RUNTIME_PACKAGES.has(packageName) || packageName.startsWith('@types/');

/**
 * 在当前包目录的嵌套 `node_modules` 或根 `node_modules` 中定位依赖目录。
 *
 * @param rootDir 仓库根目录。
 * @param packageName 目标依赖包名。
 * @param parentPkgDir 上游依赖所在目录（用于解析非扁平嵌套依赖）。
 * @returns 找到的依赖目录绝对路径；未安装时返回 null。
 */
const findInstalledPackageDir = (rootDir: string, packageName: string, parentPkgDir?: string): string | null => {
    const candidates = parentPkgDir
        ? [path.join(parentPkgDir, 'node_modules', packageName), path.join(rootDir, 'node_modules', packageName)]
        : [path.join(rootDir, 'node_modules', packageName)];
    for (const candidate of candidates) {
        if (fsSync.existsSync(path.join(candidate, 'package.json'))) {
            return candidate;
        }
    }
    return null;
};

/**
 * 从主进程 external 根清单自动推导需要随包分发的 `node_modules` 目录白名单。
 *
 * 相比手工维护传递依赖列表，按真实依赖图推导可以避免升级依赖后漏包或残留死条目。
 * 必选依赖缺失会直接抛错，可选依赖（如异平台原生包）缺失则安全跳过。
 *
 * @param rootDir 仓库根目录。
 * @param rootPackages 主进程 Vite 配置中的 external 根包名列表。
 * @returns 以 `/` 开头的 POSIX 相对路径数组，供 `packagerConfig.ignore` 放行。
 */
const resolveExternalNodeModulePrefixes = (rootDir: string, rootPackages: readonly string[]): string[] => {
    const visitedDirs = new Set<string>();
    const prefixes = new Set<string>();

    const visit = (packageName: string, options: { parentPkgDir?: string; optional: boolean }): void => {
        if (shouldSkipRuntimePackage(packageName)) return;

        const pkgDir = findInstalledPackageDir(rootDir, packageName, options.parentPkgDir);
        if (!pkgDir) {
            if (options.optional) return;
            throw new Error(`缺少主进程运行时依赖：${packageName}（来源：${options.parentPkgDir ?? 'root'}）`);
        }

        if (visitedDirs.has(pkgDir)) return;
        visitedDirs.add(pkgDir);

        const relativePrefix = `/${path.relative(rootDir, pkgDir).replaceAll('\\', '/')}`;
        prefixes.add(relativePrefix);

        const manifest = JSON.parse(fsSync.readFileSync(path.join(pkgDir, 'package.json'), 'utf8')) as {
            dependencies?: Record<string, string>;
            optionalDependencies?: Record<string, string>;
        };
        for (const dep of Object.keys(manifest.dependencies ?? {})) {
            visit(dep, { parentPkgDir: pkgDir, optional: false });
        }
        for (const dep of Object.keys(manifest.optionalDependencies ?? {})) {
            visit(dep, { parentPkgDir: pkgDir, optional: true });
        }
    };

    for (const rootPkg of rootPackages) {
        visit(rootPkg, { optional: false });
    }

    return [...prefixes].sort();
};

const keptNodeModulePrefixes = resolveExternalNodeModulePrefixes(__dirname, MAIN_RUNTIME_EXTERNALS);

// --- 便携版构建辅助函数 ---

/**
 * 把一个目录整体拷贝到目标位置，支持跨盘（rename 失败时退化为递归 copy）。
 * @param src 源目录路径。
 * @param dest 目标目录路径。
 */
const moveDirectory = async (src: string, dest: string): Promise<void> => {
    try {
        await fs.rename(src, dest);
    } catch {
        // 跨盘或 rename 不支持时退化为 copy + rm
        await fs.cp(src, dest, { recursive: true });
        await fs.rm(src, { recursive: true, force: true });
    }
};

/**
 * 把便携版目录打 zip。
 *
 * Windows 用 PowerShell 的 Compress-Archive，其他平台用系统 zip 命令。
 * 打包完成后产物由自定义 maker 返回并交给 publisher 上传。
 *
 * @param portableDir 便携版目录（含 launcher、Program/、portable 标志）。
 * @param outputZip 最终 zip 文件路径。
 */
const zipPortableDirectory = async (portableDir: string, outputZip: string): Promise<void> => {
    if (process.platform === 'win32') {
        // PowerShell：目录内容作为 zip 根，保持扁平结构
        await execFileAsync('powershell.exe', [
            '-NoProfile', '-Command',
            `Compress-Archive -Path '${path.join(portableDir, '*')}' -DestinationPath '${outputZip}' -Force`,
        ]);
    } else {
        // zip：在便携版目录内执行，让内容直接成为 zip 根
        await execFileAsync('zip', ['-r', outputZip, '.'], { cwd: portableDir });
    }
};

/**
 * 为指定平台架构构建便携版 zip。
 *
 * 目录布局：
 *   DashPlayer/
 *   ├── dashplayer.exe      (launcher)
 *   ├── portable            (空标志文件)
 *   ├── Data/               (首次启动时自动创建)
 *   └── Program/
 *       ├── dashplayer.exe  (真正的 Electron 应用)
 *       └── resources/...
 *
 * @param platform 目标平台（'win32'）。
 * @param arch 目标架构（'x64'）。
 * @param version 应用版本号。
 * @param appDir electron-packager 输出目录（完整的 Electron 应用目录）。
 * @returns 便携版 zip 路径；未构建（缺少 launcher 等）时返回 null。
 */
const buildPortableZip = async (
    platform: string,
    arch: string,
    version: string,
    appDir: string,
): Promise<string | null> => {
    // 便携版当前只支持 Windows（launcher 是 .NET 自包含 exe）
    if (platform !== 'win32') {
        return null;
    }

    if (!await pathExists(appDir)) {
        console.log(`[portable] electron-packager 输出目录不存在，跳过便携版：${appDir}`);
        return null;
    }

    // launcher.exe 来自 tools/launcher 的 dotnet publish 产物
    // CI 流程会先执行 dotnet publish，产物路径与此处一致
    const launcherCandidates = [
        path.resolve('tools/launcher/bin/Release/net8.0/win-x64/publish/dashplayer.exe'),
        path.resolve('tools/launcher/publish/dashplayer.exe'),
        path.resolve('tools/launcher/dashplayer.exe'),
    ];
    let launcherPath: string | null = null;
    for (const candidate of launcherCandidates) {
        if (await pathExists(candidate)) {
            launcherPath = candidate;
            break;
        }
    }
    if (!launcherPath) {
        console.log(`[portable] launcher.exe 不存在，跳过便携版构建。期望位置之一：\n${launcherCandidates.join('\n')}`);
        return null;
    }

    // 构建临时便携版目录
    const portableStagingDir = path.resolve('out', `portable-staging-${platform}-${arch}`);
    await fs.rm(portableStagingDir, { recursive: true, force: true });
    await fs.mkdir(portableStagingDir, { recursive: true });

    // Program/ 子目录放完整 Electron 应用
    const programDir = path.join(portableStagingDir, 'Program');
    await moveDirectory(appDir, programDir);
    console.log(`[portable] 应用 -> ${path.relative('out', programDir)}`);

    // launcher 放根目录
    await fs.copyFile(launcherPath, path.join(portableStagingDir, 'dashplayer.exe'));

    // 创建空的 portable 标志文件
    await fs.writeFile(path.join(portableStagingDir, 'portable'), '');

    // 打 zip
    const zipPath = path.resolve('out', `DashPlayer-${version}-${arch}-portable.zip`);
    await zipPortableDirectory(portableStagingDir, zipPath);
    console.log(`[portable] 便携版已构建：${zipPath}`);

    // 清理临时目录
    await fs.rm(portableStagingDir, { recursive: true, force: true });

    return zipPath;
};

/**
 * 自定义 Forge maker 的最小协议形状。
 */
interface PortableZipMaker {
    /** Forge 用来识别自定义 maker 的标记。 */
    __isElectronForgeMaker: true;
    /** maker 名称。 */
    name: string;
    /** 支持的平台列表。 */
    platforms: readonly string[];
    /** 返回自身副本，Forge 每次构建前调用。 */
    clone(): PortableZipMaker;
    /** 构建前准备目标架构配置。 */
    prepareConfig(targetArch: string): Promise<void>;
    /** 当前宿主是否支持执行该 maker。 */
    isSupportedOnCurrentPlatform(): boolean;
    /** 校验外部二进制依赖。 */
    ensureExternalBinariesExist(): void;
    /** 生成并返回产物绝对路径列表。 */
    make(opts: {
        dir: string;
        targetPlatform: string;
        targetArch: string;
        packageJSON: { version: string };
    }): Promise<string[]>;
}

/**
 * 自定义 maker：仅产出 Windows 便携版 zip，不再生成 MSI/Squirrel 等安装包。
 *
 * 通过实现 Forge maker 协议的鸭子类型对象接入，避免额外引入 maker 基类依赖；
 * core 通过 `__isElectronForgeMaker` 识别自定义 maker 并调用其生命周期方法。
 */
const portableZipMaker: PortableZipMaker = {
    __isElectronForgeMaker: true,
    name: 'portable-zip',
    platforms: ['win32'],
    clone(): PortableZipMaker {
        return portableZipMaker;
    },
    async prepareConfig(): Promise<void> {
        // 无需按架构准备额外配置
    },
    isSupportedOnCurrentPlatform(): boolean {
        return process.platform === 'win32';
    },
    ensureExternalBinariesExist(): void {
        // 仅依赖 .NET launcher 产物，由构建流程提前发布
    },
    /**
     * 调用便携版打包逻辑并返回唯一的 zip 产物。
     *
     * @param opts Forge 传入的打包上下文，使用其已打包应用目录与版本信息。
     * @returns 仅包含便携版 zip 的产物路径数组。
     */
    async make(opts): Promise<string[]> {
        const zipPath = await buildPortableZip(
            opts.targetPlatform,
            opts.targetArch,
            opts.packageJSON.version,
            opts.dir,
        );
        if (!zipPath) {
            throw new Error('便携版 zip 构建失败：未生成产物');
        }
        return [zipPath];
    },
};

const config: ForgeConfig = {
    packagerConfig: {
        // `@electron-forge/plugin-vite` 默认只打入 `/.vite/**`，
        // DashPlayer 还需随包携带未打包的主进程运行时依赖（含原生模块），其余文件全部忽略以控制包体。
        ignore: (file: string) => {
            if (!file) return false;
            if (file.startsWith('/.vite')) return false;
            if (file === '/node_modules') return false;

            // ignore 返回 true 时 electron-packager 会连整棵子树一起跳过，
            // 所以除了白名单路径自身，还必须放行它的所有祖先目录：
            // 只写 `/node_modules/@huggingface/transformers` 而漏掉父目录
            // `/node_modules/@huggingface` 时，scoped 依赖会整体丢包
            // （打包版启动即 Cannot find module '@huggingface/transformers'）。
            for (const prefix of keptNodeModulePrefixes) {
                if (file === prefix
                    || file.startsWith(`${prefix}/`)
                    || prefix.startsWith(`${file}/`)) {
                    return false;
                }
            }

            return true;
        },
        asar: {
            // 原生库必须解到 app.asar.unpacked：dyld/ld.so 读不了 asar 内部，
            // 例如 onnxruntime 的 binding.node 会按 @rpath（自身目录）找
            // libonnxruntime.*，只解包 .node 会导致 dlopen 报 Library not loaded。
            // Windows 同理：onnxruntime_binding.node 的导入表直接依赖同目录的
            // onnxruntime.dll / DirectML.dll，DLL 留在 asar 内时 LoadLibrary
            // 报「找不到指定的模块」（126），装机后启动即崩。
            unpack: '**/*.{wasm,node,dylib,dll,so,so.*}',
        },
        icon: './assets/icons/icon',
        // macOS 10.15+ 的 TCC 隐私授权：应用 Info.plist 里声明了用途说明，系统才会在
        // 首次 getUserMedia 时弹出麦克风授权框；缺这一条时不弹框、请求直接被拒，
        // 打包版配音录音会报"麦克风权限被拒绝"（开发环境用的是 Electron 壳自身的授权，
        // 所以只在安装包里复现）。用途文案会原样显示在系统弹框里。
        extendInfo: {
            NSMicrophoneUsageDescription: 'DashPlayer 需要使用麦克风录制配音音频。',
        },
        extraResource: ['./drizzle', './lib', './resources'],
        // 可执行文件命名统一为不带横杠的 dashplayer，与 package.json 的 desktopName 保持一致。
        executableName: 'dashplayer',
        name: 'DashPlayer',
    },
    rebuildConfig: {},
    makers: [
        portableZipMaker as unknown as ForgeConfig['makers'][number],
    ],
    plugins: [
        new VitePlugin({
            build: [
                { entry: 'src/main.ts', config: 'vite.main.config.ts' },
                { entry: 'src/preload.ts', config: 'vite.preload.config.ts' },
            ],
            renderer: [{ name: 'main_window', config: 'vite.renderer.config.ts' }],
        }),
        new FusesPlugin({
            version: FuseVersion.V1,
            [FuseV1Options.RunAsNode]: false,
            [FuseV1Options.EnableCookieEncryption]: true,
            [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
            [FuseV1Options.EnableNodeCliInspectArguments]: false,
            [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
            [FuseV1Options.OnlyLoadAppFromAsar]: true,
        }),
    ],
    publishers: [
        {
            name: '@electron-forge/publisher-github',
            config: {
                repository: { owner: 'XeroChina', name: 'DashPlayer' },
            },
        },
    ],
    hooks: {
        // 在 asar 打包前：裁掉异平台/异架构原生库（同时避免 Linux RPM 的 brp-strip 失败），
        // 并把 VC++ 运行库随包放进 onnxruntime 的 Windows 绑定目录
        packageAfterCopy: async (_forgeConfig, buildPath, _electronVersion, platform, arch) => {
            await pruneForeignNativeVariants(buildPath, platform, arch);
            await bundleVcRuntimeForOnnxruntime(buildPath, platform, arch);
            await pruneRuntimePackageJunk(buildPath);
        },
        // asar 打包后校验随包运行库确实进了 app.asar.unpacked（unpack 规则/白名单回归时当场失败），
        // 裁剪 Electron 多语言资源，并清理历史遗留的内置 ffmpeg 与 mac 重签
        postPackage: async (_forgeConfig, packageResult) => {
            await assertOnnxruntimeVcRuntimePacked(packageResult);
            await pruneBundledFfmpeg(packageResult);
            await pruneElectronLocales(packageResult);
            await adhocResignMacApp(packageResult);
        },
    },
};

export default config;
