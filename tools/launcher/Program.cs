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
///
/// 窗口策略：
/// 本程序编译为 WinExe（GUI 子系统，见 csproj），自身不分配控制台，
/// 从根源消除双击启动时弹出的黑窗口；子进程同样以 CreateNoWindow 启动。
/// 由于 GUI 子系统下 Console 输出无处可见，launcher 自身失败改为写入日志文件：
/// 优先 Data/launcher.log（若 Data 目录已存在），否则退回 %TEMP%。
/// 显式带命令行参数启动时进入诊断模式，附加父控制台输出，便于命令行排查。
/// </summary>
internal static class Program
{
    private const string PortableFlagName = "portable";
    private const string PortableDataDirName = "Data";
    private const string ProgramDirName = "Program";
    private const string InnerExeName = "dashplayer.exe";
    private const string EnvPortable = "DASHPLAYER_PORTABLE";
    private const string EnvDataDir = "DASHPLAYER_DATA_DIR";

    /// <summary>
    /// 把 launcher 自身失败信息写入日志文件，保留无控制台环境下的诊断能力。
    ///
    /// @param launcherDir launcher 所在根目录，用于优先写入其 Data/ 子目录。
    /// @param message 失败摘要。
    /// @param ex 异常详情（可为 null，表示非异常类失败）。
    /// </summary>
    private static void WriteLauncherLog(string launcherDir, string message, Exception? ex = null)
    {
        try
        {
            string dataDir = Path.Combine(launcherDir, PortableDataDirName);
            string logDir = Directory.Exists(dataDir) ? dataDir : Path.GetTempPath();
            string logPath = Path.Combine(logDir, "launcher.log");
            string line = $"[{DateTime.Now:yyyy-MM-dd HH:mm:ss}] {message}";
            if (ex != null)
            {
                line += $"\n{ex}";
            }
            File.AppendAllText(logPath, line + "\n\n");
        }
        catch
        {
            // 日志写入失败不再阻断，避免掩盖原始错误
        }
    }

    public static int Main(string[] args)
    {
        // 诊断模式：显式带参数启动时附加父控制台输出（正常双击启动 args 为空）
        bool diagnostic = args.Length > 0;
        if (diagnostic)
        {
            try
            {
                NativeMethods.AttachConsole(-1);
            }
            catch
            {
                // 无父控制台时忽略
            }
        }

        string launcherDir = AppContext.BaseDirectory;

        try
        {
            string programExe = Path.Combine(launcherDir, ProgramDirName, InnerExeName);

            if (!File.Exists(programExe))
            {
                string msg = $"[DashPlayer Launcher] 找不到程序文件：{programExe}";
                WriteLauncherLog(launcherDir, msg);
                Console.Error.WriteLine(msg);
                return 1;
            }

            bool isPortable = File.Exists(Path.Combine(launcherDir, PortableFlagName));

            var startInfo = new ProcessStartInfo
            {
                FileName = programExe,
                // 保持与用户双击 launcher 相同的工作目录
                WorkingDirectory = launcherDir,
                UseShellExecute = false,
                // 阻止子进程（Electron）创建控制台窗口，避免便携版启动时弹出黑窗口
                CreateNoWindow = true,
            };

            // 继承当前进程的所有环境变量，便携模式再注入两个标记
            // Environment.GetEnvironmentVariables() 返回非泛型 IDictionary，需显式 DictionaryEntry
            foreach (System.Collections.DictionaryEntry kv in Environment.GetEnvironmentVariables())
            {
                if (kv.Key?.ToString() is string key && kv.Value?.ToString() is string value)
                {
                    startInfo.Environment[key] = value;
                }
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
                string msg = "[DashPlayer Launcher] 启动失败";
                WriteLauncherLog(launcherDir, msg);
                Console.Error.WriteLine(msg);
                return 1;
            }

            process.WaitForExit();
            return process.ExitCode;
        }
        catch (Exception ex)
        {
            string msg = "[DashPlayer Launcher] 启动异常";
            WriteLauncherLog(launcherDir, msg, ex);
            Console.Error.WriteLine(msg);
            return 1;
        }
    }
}
