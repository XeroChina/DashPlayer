/**
 * 便携模式初始化。
 *
 * 必须在所有业务模块 import 之前执行——simple-logger.ts、db.ts 等在模块加载时
 * 就调用了 app.getPath('userData') 派生路径，若不在它们之前 setPath，路径就
 * 会被固化到系统默认位置，后续再调 setPath 也救不回来。
 *
 * 检测顺序：
 * 1. 环境变量 DASHPLAYER_PORTABLE=1（由 launcher 注入）；
 * 2. 应用根目录（exe 所在目录）是否存在 `portable` 标志文件；
 * 3. 上级目录是否存在 `portable` 标志文件（适配 launcher + Program 两级目录结构）。
 */
import fs from 'fs';
import path from 'path';
import { app } from 'electron';

const PORTABLE_FLAG_FILENAME = 'portable';
const PORTABLE_DATA_DIRNAME = 'Data';

/** 便携模式是否已激活（模块级变量，由 initPortableMode 设置）。 */
let _portableDataDir: string | null = null;

/**
 * 查询当前是否处于便携模式。
 * @returns 便携模式激活时返回 true。
 */
export function isPortableMode(): boolean {
    return _portableDataDir !== null;
}

/**
 * 获取便携模式下的 Data 目录路径。
 * @returns 便携模式激活时返回 Data 目录绝对路径；否则返回 null。
 */
export function getPortableDataDir(): string | null {
    return _portableDataDir;
}

/**
 * 向上查找 portable 标志文件，最多向上两层。
 *
 * 覆盖两种目录布局：
 * - 扁平：exe 目录本身就是根目录，portable 与其同级；
 * - 两级：launcher 在根目录，真正的 exe 在 Program/ 子目录。
 *
 * @param startDir 起始搜索目录。
 * @returns 包含 portable 标志的根目录；未找到返回 null。
 */
function findPortableRoot(startDir: string): string | null {
    let current = startDir;
    for (let i = 0; i < 3; i++) {
        const flagPath = path.join(current, PORTABLE_FLAG_FILENAME);
        if (fs.existsSync(flagPath)) {
            return current;
        }
        const parent = path.dirname(current);
        if (parent === current) {
            break;
        }
        current = parent;
    }
    return null;
}

/**
 * 初始化便携模式。
 *
 * 行为说明：
 * - 仅当 app.isPackaged 为 true 时生效；开发环境永远走正常系统路径，
 *   避免便携检测干扰本地开发调试。
 * - 便携模式下 userData 和 appData 都指向应用内 Data 目录，
 *   确保设置、数据库、日志、缓存全部自包含。
 * - portable 标志文件本身不被自动创建——用户/分发方决定是否启用便携模式。
 */
export function initPortableMode(): void {
    // 开发环境跳过，避免把日志/数据库塞到源码目录里
    if (!app.isPackaged) {
        return;
    }

    // 环境变量优先：launcher 显式注入时，以它为准
    const envPortable = process.env.DASHPLAYER_PORTABLE === '1';

    let portableRoot: string | null = null;

    if (envPortable) {
        const envDataDir = process.env.DASHPLAYER_DATA_DIR;
        portableRoot = envDataDir ? path.dirname(envDataDir) : null;
    }

    if (!portableRoot) {
        // 从 exe 所在目录向上查找 portable 标志
        const exeDir = path.dirname(app.getPath('exe'));
        portableRoot = findPortableRoot(exeDir);
    }

    if (!portableRoot) {
        return;
    }

    const portableDataDir = path.join(portableRoot, PORTABLE_DATA_DIRNAME);

    // 确保 Data 目录存在
    if (!fs.existsSync(portableDataDir)) {
        fs.mkdirSync(portableDataDir, { recursive: true });
    }

    // 记录到模块级变量，供运行时查询
    _portableDataDir = portableDataDir;

    // 重定向 userData —— 所有内部状态（数据库、日志、electron-store 设置）的根
    app.setPath('userData', portableDataDir);
    // appData 是 userData 的父级，一起改确保一致
    app.setPath('appData', path.dirname(portableDataDir));

    // 记录便携模式激活事实（logger 依赖 getAppStatePath，所以这条日志本身
    // 会写到刚刚设置好的 Data/logs/ 下，证明路径重定向已生效）
    console.log(`[portable] portable mode activated, data dir: ${portableDataDir}`);
}

/**
 * 模块加载时立即执行便携模式初始化。
 *
 * main.ts 顶部的 `import './backend/startup/initPortable'` 会触发这条自执行，
 * 之后的 simple-logger.ts、db.ts 等模块在读取 userData 路径时就会拿到
 * 已经重定向好的值。
 */
initPortableMode();
