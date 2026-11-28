using System.Diagnostics;
using System.IO;

namespace DashPlayerLauncher;

/// <summary>
/// 便携版入口启动器。
///
/// 目录布局：
///   DashPlayer/           <-- 根目录（launcher 所在）
///   ├── dashplayer.exe    <-- 本 launcher
///   ├── portable          <-- 便携标志文件（空文件即可）
///   ├── Data/             <-- 用户数据（自动创建）
///   └── Program/          <-- 真正的 Electron 应用
///       ├── dashplayer.exe
///       └── resources/...
///
/// 行为说明：
/// - 检测根目录 portable 标志，激活则注入便携环境变量；
/// - 启动 Program/dashplayer.exe，透传命令行参数；
/// - 同步等待子进程结束，返回相同退出码。
/// </summary>
internal static class Program
{
    private const string PortableFlagName = "portable";
    private const string PortableDataDirName = "Data";
    private const string ProgramDirName = "Program";
    private const string InnerExeName = "dashplayer.exe";
    private const string EnvPortable = "DASHPLAYER_PORTABLE";
    private const string EnvDataDir = "DASHPLAYER_DATA_DIR";

    public static int Main(string[] args)
    {
        string launcherDir = AppContext.BaseDirectory;
        string programExe = Path.Combine(launcherDir, ProgramDirName, InnerExeName);

        if (!File.Exists(programExe))
        {
            Console.Error.WriteLine($"[DashPlayer Launcher] 找不到程序文件：{programExe}");
            return 1;
        }

        bool isPortable = File.Exists(Path.Combine(launcherDir, PortableFlagName));

        var startInfo = new ProcessStartInfo
        {
            FileName = programExe,
            // 保持与用户双击 launcher 相同的工作目录
            WorkingDirectory = launcherDir,
            UseShellExecute = false,
        };

        // 继承当前进程的所有环境变量，便携模式再注入两个标记
        // Environment.GetEnvironmentVariables() 返回非泛型 IDictionary，需显式 DictionaryEntry
        foreach (System.Collections.DictionaryEntry kv in Environment.GetEnvironmentVariables())
        {
            startInfo.Environment[kv.Key.ToString()] = kv.Value?.ToString();
        }

        if (isPortable)
        {
            string dataDir = Path.Combine(launcherDir, PortableDataDirName);
            Directory.CreateDirectory(dataDir);
            startInfo.Environment[EnvPortable] = "1";
            startInfo.Environment[EnvDataDir] = dataDir;
        }

        // 透传命令行参数
        foreach (string arg in args)
        {
            startInfo.ArgumentList.Add(arg);
        }

        using var process = Process.Start(startInfo);
        if (process == null)
        {
            Console.Error.WriteLine("[DashPlayer Launcher] 启动失败");
            return 1;
        }

        process.WaitForExit();
        return process.ExitCode;
    }
}
