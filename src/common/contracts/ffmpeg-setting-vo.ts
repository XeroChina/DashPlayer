/**
 * FFmpeg 来源模式。
 *
 * 应用不再内置 FFmpeg，需使用系统已安装的 ffmpeg 或用户手动指定的 ffmpeg：
 * - `auto`：自动检测系统安装的 ffmpeg；
 * - `custom`：使用用户手动指定的 ffmpeg 可执行文件（需与 ffprobe 同目录）。
 */
export type FfmpegSourceMode = 'auto' | 'custom';

/** FFmpeg 来源模式的全部合法取值。 */
export const FFMPEG_SOURCE_MODES: readonly FfmpegSourceMode[] = ['auto', 'custom'];

/**
 * 单个 ffmpeg 候选可执行文件的校验结果。
 */
export interface FfmpegCandidateCheck {
    /** 是否满足版本、ffprobe 同目录与必需编码器要求。 */
    ok: boolean;
    /** 校验使用的 ffmpeg 绝对路径。 */
    path: string;
    /** 探测到的版本号原文；无法探测时为 null。 */
    version: string | null;
    /** 同目录下的 ffprobe 路径；缺失时为 null。 */
    ffprobePath: string | null;
    /** 校验失败原因；通过时为 null。 */
    error: string | null;
}

/**
 * 当前实际生效的 FFmpeg 二进制路径集合。
 */
export interface FfmpegEffectivePaths {
    /** 生效的 ffmpeg 可执行文件路径。 */
    ffmpegPath: string;
    /** 生效的 ffprobe 可执行文件路径。 */
    ffprobePath: string;
    /** 生效来源。 */
    source: FfmpegSourceMode;
    /** 系统 ffmpeg 的版本号原文；未探测时为 null。 */
    version: string | null;
}

/**
 * FFmpeg 设置页详情。
 */
export interface FfmpegSettingDetailVO {
    /** 当前保存的来源模式。 */
    mode: FfmpegSourceMode;
    /** 当前保存的手动路径（仅 custom 模式使用）。 */
    path: string;
    /** 应用要求的最低 FFmpeg 版本。 */
    minimumVersion: string;
    /** 当前生效的二进制路径；不可用时为 null。 */
    effective: FfmpegEffectivePaths | null;
    /** 当前不可用时的错误信息与安装指引。 */
    effectiveError: string | null;
    /** 自动检测系统 ffmpeg 的结果；未检测到候选时为 null。 */
    detected: FfmpegCandidateCheck | null;
    /** FFmpeg 官方下载地址，引导用户自行安装。 */
    downloadUrl: string;
}

/**
 * 保存 FFmpeg 设置的请求体。
 */
export interface FfmpegSettingSaveVO {
    /** 目标来源模式。 */
    mode: FfmpegSourceMode;
    /** 手动指定的 ffmpeg 路径（仅 custom 模式需要）。 */
    path: string;
}
