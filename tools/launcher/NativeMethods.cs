namespace DashPlayerLauncher;

/// <summary>
/// 启动器使用的原生方法声明（当前仅诊断模式附加父控制台）。
/// </summary>
internal static class NativeMethods
{
    /// <summary>
    /// 将当前进程附加到父进程的控制台，使 GUI 子系统程序在命令行启动时
    /// 能把 Console 输出显示到调用方终端，用于排查启动失败。
    /// </summary>
    /// <param name="dwProcessId">目标进程 id，-1 (ATTACH_PARENT_PROCESS) 表示父进程。</param>
    /// <returns>附加成功返回 true，无父控制台时返回 false。</returns>
    [System.Runtime.InteropServices.DllImport("kernel32.dll", SetLastError = true)]
    [return: System.Runtime.InteropServices.MarshalAs(System.Runtime.InteropServices.UnmanagedType.Bool)]
    internal static extern bool AttachConsole(int dwProcessId);
}
