import { execFile } from 'child_process';
import fs from 'fs';
import path from 'path';
import { FFMPEG_SOURCE_MODES, type FfmpegCandidateCheck, type FfmpegSourceMode } from '@/common/contracts/ffmpeg-setting-vo';
import { storeGet } from '@/backend/infrastructure/settings/store';
import { getRuntimeResourcePath } from '@/backend/utils/runtimeEnv';

/** 应用要求的最低 FFmpeg 版本。 */
export const FFMPEG_MIN_VERSION = '5.0';

/** 应用运行必须存在的编码器名称。 */
const REQUIRED_ENCODERS = ['libx264', 'aac', 'libmp3lame'] as const;

/** 探测版本与编码器时的子进程超时时间（毫秒）。 */
const PROBE_TIMEOUT_MS = 8000;

/**
 * 解析得到的 FFmpeg 二进制路径集合。
 */
export interface FfmpegBinaryPaths {
    /** ffmpeg 可执行文件路径。 */
    ffmpegPath: string;
    /** 与 ffmpeg 配套的 ffprobe 可执行文件路径。 */
    ffprobePath: string;
    /** 实际来源。 */
    source: FfmpegSourceMode;
    /** 系统 ffmpeg 的版本号原文；使用内置或未探测时为 null。 */
    version: string | null;
}

/**
 * 解析后的版本信息。
 */
interface ParsedFfmpegVersion {
    /** 版本号原文，用于展示。 */
    raw: string;
    major: number;
    minor: number;
    patch: number;
}

/** 按「模式 + 路径」缓存解析结果，避免每次执行 ffmpeg 都重新探测。 */
let cachedResolution: { key: string; promise: Promise<FfmpegBinaryPaths> } | null = null;

/** 内置 ffmpeg 版本探测结果缓存（随安装包分发，运行期不会变化）。 */
let cachedBundledVersion: Promise<string | null> | null = null;

/** 系统 ffmpeg 自动检测结果缓存。 */
let cachedDetected: Promise<FfmpegCandidateCheck | null> | null = null;

/**
 * 获取内置 ffmpeg 路径（沿用应用既有约定：不带扩展名，Windows 由子进程解析 .exe）。
 */
function getBundledFfmpegPath(): string {
    return getRuntimeResourcePath('lib', 'ffmpeg');
}

/**
 * 获取内置 ffprobe 路径。
 */
function getBundledFfprobePath(): string {
    return getRuntimeResourcePath('lib', 'ffprobe');
}

/**
 * 补全可执行文件真实路径：原路径不存在时尝试 Windows 下的 .exe 后缀。
 *
 * @param filePath 可执行文件路径（可能不带后缀）。
 * @returns 磁盘上实际存在的路径；都不存在时返回原路径。
 */
function resolveExistingExecutablePath(filePath: string): string {
    if (fs.existsSync(filePath)) {
        return filePath;
    }
    if (process.platform === 'win32' && fs.existsSync(`${filePath}.exe`)) {
        return `${filePath}.exe`;
    }
    return filePath;
}

/**
 * 执行外部命令并返回标准输出文本。
 *
 * @param executablePath 可执行文件路径。
 * @param args 命令参数。
 * @returns 标准输出文本。
 */
function runText(executablePath: string, args: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
        execFile(
            executablePath,
            args,
            { timeout: PROBE_TIMEOUT_MS, windowsHide: true, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 },
            (error, stdout, stderr) => {
                if (error) {
                    const stderrText = String(stderr ?? '').trim();
                    reject(new Error(stderrText.length > 0 ? stderrText : error.message));
                    return;
                }
                resolve(String(stdout ?? ''));
            },
        );
    });
}

/**
 * 解析 ffmpeg -version 输出中的版本号。
 *
 * 每日构建（形如 `N-123456-gabcdef`、`git-2024-...`）视为最新代码，
 * 无法识别版本号时返回 null，由调用方显式报错。
 *
 * @param stdout ffmpeg -version 的标准输出。
 * @returns 版本信息；输出中找不到版本号时为 null。
 */
function parseFfmpegVersion(stdout: string): ParsedFfmpegVersion | null {
    const tokenMatch = /ffmpeg version\s+(\S+)/i.exec(stdout);
    if (!tokenMatch) {
        return null;
    }
    const raw = tokenMatch[1];
    const numeric = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(raw);
    if (numeric) {
        return {
            raw,
            major: Number(numeric[1]),
            minor: Number(numeric[2]),
            patch: Number(numeric[3] ?? '0'),
        };
    }
    // 每日构建版本号没有语义化数字，按最新代码处理
    if (/^(?:[Nn]-|git-)/.test(raw)) {
        return { raw, major: Number.MAX_SAFE_INTEGER, minor: 0, patch: 0 };
    }
    return null;
}

/**
 * 判断版本是否满足最低要求。
 *
 * @param version 已解析的版本信息。
 * @returns 达到或超过最低版本要求时返回 true。
 */
function meetsMinimumVersion(version: ParsedFfmpegVersion): boolean {
    const [minMajor, minMinor] = FFMPEG_MIN_VERSION.split('.').map(Number);
    if (version.major !== minMajor) {
        return version.major > minMajor;
    }
    return version.minor >= minMinor;
}

/**
 * 从 ffmpeg -encoders 输出中提取编码器名称集合。
 *
 * @param stdout ffmpeg -encoders 的标准输出。
 * @returns 编码器名称集合。
 */
function parseEncoderNames(stdout: string): Set<string> {
    const names = new Set<string>();
    for (const line of stdout.split(/\r?\n/)) {
        const match = /^\s*[A-Z.]+\s+(\S+)(?:\s|$)/.exec(line);
        if (match) {
            names.add(match[1]);
        }
    }
    return names;
}

/**
 * 校验一个 ffmpeg 可执行文件是否满足应用要求：
 * 可执行、版本不低于最低要求、同目录存在可用的 ffprobe、包含必需编码器。
 *
 * @param ffmpegPath 待校验的 ffmpeg 路径，支持带空格与相对路径。
 * @returns 校验结果；失败时 error 给出可直接展示的原因。
 */
export async function checkFfmpegExecutable(ffmpegPath: string): Promise<FfmpegCandidateCheck> {
    const trimmedPath = ffmpegPath.trim();
    const targetPath = trimmedPath.length > 0 ? path.resolve(trimmedPath) : '';
    const fail = (error: string, extra: Partial<FfmpegCandidateCheck> = {}): FfmpegCandidateCheck => ({
        ok: false,
        path: targetPath,
        version: null,
        ffprobePath: null,
        error,
        ...extra,
    });

    if (targetPath.length === 0) {
        return fail('ffmpeg 路径为空');
    }

    try {
        const stat = await fs.promises.stat(targetPath);
        if (!stat.isFile()) {
            return fail(`不是可执行文件：${targetPath}`);
        }
    } catch {
        return fail(`找不到 ffmpeg 文件：${targetPath}`);
    }

    let versionOutput: string;
    try {
        versionOutput = await runText(targetPath, ['-hide_banner', '-version']);
    } catch (error) {
        return fail(`无法执行 ffmpeg -version：${error instanceof Error ? error.message : String(error)}`);
    }
    const parsed = parseFfmpegVersion(versionOutput);
    if (!parsed) {
        return fail('无法识别 ffmpeg 版本号');
    }
    if (!meetsMinimumVersion(parsed)) {
        return fail(`ffmpeg 版本 ${parsed.raw} 低于最低要求 ${FFMPEG_MIN_VERSION}`, { version: parsed.raw });
    }

    const ffprobePath = path.join(
        path.dirname(targetPath),
        process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe',
    );
    if (!fs.existsSync(ffprobePath)) {
        return fail(`同目录下缺少 ffprobe（需将 ffmpeg 与 ffprobe 放在同一目录）：${ffprobePath}`, {
            version: parsed.raw,
        });
    }
    try {
        await runText(ffprobePath, ['-hide_banner', '-version']);
    } catch (error) {
        return fail(`ffprobe 无法执行：${error instanceof Error ? error.message : String(error)}`, {
            version: parsed.raw,
            ffprobePath,
        });
    }

    let encoderOutput: string;
    try {
        encoderOutput = await runText(targetPath, ['-hide_banner', '-encoders']);
    } catch (error) {
        return fail(`无法读取 ffmpeg 编码器列表：${error instanceof Error ? error.message : String(error)}`, {
            version: parsed.raw,
            ffprobePath,
        });
    }
    const availableEncoders = parseEncoderNames(encoderOutput);
    const missing = REQUIRED_ENCODERS.filter((name) => !availableEncoders.has(name));
    if (missing.length > 0) {
        return fail(`缺少必需编码器：${missing.join('、')}`, {
            version: parsed.raw,
            ffprobePath,
        });
    }

    return {
        ok: true,
        path: targetPath,
        version: parsed.raw,
        ffprobePath,
        error: null,
    };
}

/**
 * 列出系统上可能的 ffmpeg 位置：先查 PATH，再补常见安装目录。
 *
 * @returns 去重后的候选路径列表（不保证存在）。
 */
async function listSystemFfmpegCandidates(): Promise<string[]> {
    const candidates: string[] = [];
    const executableName = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';

    if (process.platform === 'win32') {
        try {
            const stdout = await runText('where.exe', ['ffmpeg']);
            for (const line of stdout.split(/\r?\n/)) {
                const entry = line.trim();
                if (entry.length > 0) {
                    candidates.push(entry);
                }
            }
        } catch {
            // PATH 中没有 ffmpeg 时 where 返回非零退出码，继续尝试常见安装目录
        }
        const localAppData = process.env.LOCALAPPDATA;
        const userProfile = process.env.USERPROFILE;
        const programData = process.env.ProgramData;
        const programFiles = process.env.ProgramFiles;
        if (localAppData) {
            candidates.push(path.join(localAppData, 'Microsoft', 'WinGet', 'Links', executableName));
        }
        if (userProfile) {
            candidates.push(path.join(userProfile, 'scoop', 'shims', executableName));
        }
        if (programData) {
            candidates.push(path.join(programData, 'chocolatey', 'bin', executableName));
        }
        if (programFiles) {
            candidates.push(path.join(programFiles, 'ffmpeg', 'bin', executableName));
        }
        candidates.push(path.join('C:\\ffmpeg', 'bin', executableName));
    } else {
        try {
            const stdout = await runText('which', ['ffmpeg']);
            for (const line of stdout.split(/\r?\n/)) {
                const entry = line.trim();
                if (entry.length > 0) {
                    candidates.push(entry);
                }
            }
        } catch {
            // which 找不到时继续尝试常见安装目录
        }
        candidates.push('/usr/local/bin/ffmpeg', '/usr/bin/ffmpeg', '/opt/homebrew/bin/ffmpeg', '/opt/local/bin/ffmpeg');
    }

    return Array.from(new Set(candidates));
}

/**
 * 探测系统已安装的 ffmpeg 并返回首个可用结果。
 *
 * 未找到任何可用候选时返回第一个候选的失败原因，便于界面提示；
 * 系统完全未安装 ffmpeg 时返回 null。
 *
 * @returns 检测结果或 null。
 */
export async function detectSystemFfmpeg(): Promise<FfmpegCandidateCheck | null> {
    if (!cachedDetected) {
        const promise = detectSystemFfmpegUncached();
        cachedDetected = promise;
        void promise.catch(() => {
            if (cachedDetected === promise) {
                cachedDetected = null;
            }
        });
    }
    return await cachedDetected;
}

/**
 * 实际执行系统 ffmpeg 探测（带缓存包装见 detectSystemFfmpeg）。
 */
async function detectSystemFfmpegUncached(): Promise<FfmpegCandidateCheck | null> {
    const candidates = (await listSystemFfmpegCandidates()).filter((candidate) => fs.existsSync(candidate));
    let firstFailure: FfmpegCandidateCheck | null = null;
    for (const candidate of candidates) {
        const result = await checkFfmpegExecutable(candidate);
        if (result.ok) {
            return result;
        }
        if (!firstFailure) {
            firstFailure = result;
        }
    }
    return firstFailure;
}

/**
 * 探测内置 ffmpeg 版本；未安装或执行失败时返回 null。
 */
export async function getBundledFfmpegVersion(): Promise<string | null> {
    if (!cachedBundledVersion) {
        cachedBundledVersion = probeBundledFfmpegVersion();
    }
    return await cachedBundledVersion;
}

/**
 * 执行内置 ffmpeg -version 解析版本号。
 */
async function probeBundledFfmpegVersion(): Promise<string | null> {
    const executablePath = resolveExistingExecutablePath(getBundledFfmpegPath());
    if (!fs.existsSync(executablePath)) {
        return null;
    }
    try {
        const stdout = await runText(executablePath, ['-hide_banner', '-version']);
        return parseFfmpegVersion(stdout)?.raw ?? null;
    } catch {
        return null;
    }
}

/**
 * 按指定模式与配置路径解析一组 FFmpeg 路径。
 *
 * 说明：
 * - `bundled` 直接返回内置路径，不启动子进程；
 * - `auto` 检测到可用系统 ffmpeg 时使用系统版本，否则使用内置；
 * - `custom` 校验失败时显式抛错，不回退内置，避免掩盖用户的错误配置。
 *
 * @param mode 来源模式。
 * @param configuredPath 手动指定路径（仅 custom 模式使用）。
 * @returns 解析得到的二进制路径集合。
 */
export async function resolveFfmpegPathsForMode(
    mode: FfmpegSourceMode,
    configuredPath: string,
): Promise<FfmpegBinaryPaths> {
    if (mode === 'custom') {
        const target = configuredPath.trim();
        if (target.length === 0) {
            throw new Error('未配置自定义 ffmpeg 路径');
        }
        const check = await checkFfmpegExecutable(target);
        if (!check.ok || !check.ffprobePath) {
            throw new Error(`自定义 ffmpeg 不可用：${check.error ?? '未知原因'}`);
        }
        return {
            ffmpegPath: check.path,
            ffprobePath: check.ffprobePath,
            source: 'custom',
            version: check.version,
        };
    }

    if (mode === 'auto') {
        const detected = await detectSystemFfmpeg();
        if (detected?.ok && detected.ffprobePath) {
            return {
                ffmpegPath: detected.path,
                ffprobePath: detected.ffprobePath,
                source: 'auto',
                version: detected.version,
            };
        }
    }

    return {
        ffmpegPath: getBundledFfmpegPath(),
        ffprobePath: getBundledFfprobePath(),
        source: 'bundled',
        version: null,
    };
}

/**
 * 读取设置中的 FFmpeg 来源模式并严格校验合法性。
 *
 * @param value 设置存储中的原始值。
 * @returns 合法的来源模式。
 */
function parseStoredSourceMode(value: string): FfmpegSourceMode {
    if ((FFMPEG_SOURCE_MODES as readonly string[]).includes(value)) {
        return value as FfmpegSourceMode;
    }
    throw new Error(`设置项 ffmpeg.mode 非法: ${value}`);
}

/**
 * 解析当前生效的 FFmpeg/ffprobe 路径（供运行时每次调用使用）。
 *
 * 结果按模式与配置路径缓存；设置变更时由保存流程调用 invalidateFfmpegBinaryCache 清空。
 *
 * @returns 当前生效的二进制路径集合。
 */
export async function resolveFfmpegBinaryPaths(): Promise<FfmpegBinaryPaths> {
    const mode = parseStoredSourceMode(storeGet('ffmpeg.mode'));
    const configuredPath = storeGet('ffmpeg.path').trim();
    const key = `${mode}|${configuredPath}`;

    if (cachedResolution && cachedResolution.key === key) {
        return await cachedResolution.promise;
    }

    const promise = resolveFfmpegPathsForMode(mode, configuredPath);
    cachedResolution = { key, promise };
    try {
        return await promise;
    } catch (error) {
        if (cachedResolution?.promise === promise) {
            cachedResolution = null;
        }
        throw error;
    }
}

/**
 * 清空 FFmpeg 路径与系统检测缓存，设置变更后调用。
 */
export function invalidateFfmpegBinaryCache(): void {
    cachedResolution = null;
    cachedDetected = null;
}
