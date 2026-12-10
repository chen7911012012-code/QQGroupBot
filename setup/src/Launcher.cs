// QQ群管机器人 launcher (C# 5 only: no interpolation, no ?., no nameof, no out var)
using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;

namespace QQStarBotLauncher
{
    internal static class JobGuard
    {
        [StructLayout(LayoutKind.Sequential)]
        private struct JOBOBJECT_BASIC_LIMIT_INFORMATION
        {
            public long PerProcessUserTimeLimit;
            public long PerJobUserTimeLimit;
            public uint LimitFlags;
            public UIntPtr MinimumWorkingSetSize;
            public UIntPtr MaximumWorkingSetSize;
            public uint ActiveProcessLimit;
            public UIntPtr Affinity;
            public uint PriorityClass;
            public uint SchedulingClass;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct IO_COUNTERS
        {
            public ulong ReadOperationCount;
            public ulong WriteOperationCount;
            public ulong OtherOperationCount;
            public ulong ReadTransferCount;
            public ulong WriteTransferCount;
            public ulong OtherTransferCount;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
        {
            public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
            public IO_COUNTERS IoInfo;
            public UIntPtr ProcessMemoryLimit;
            public UIntPtr JobMemoryLimit;
            public UIntPtr PeakProcessMemoryUsed;
            public UIntPtr PeakJobMemoryUsed;
        }

        private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
        private const int JobObjectExtendedLimitInformation = 9;

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
        private static extern IntPtr CreateJobObject(IntPtr securityAttributes, string name);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetInformationJobObject(IntPtr job, int infoClass,
            IntPtr info, uint infoLength);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

        private static IntPtr _job = IntPtr.Zero;

        // KILL_ON_JOB_CLOSE: if the launcher dies (even force-killed), the node child dies with it.
        internal static bool Init()
        {
            try
            {
                _job = CreateJobObject(IntPtr.Zero, null);
                if (_job == IntPtr.Zero)
                {
                    return false;
                }
                JOBOBJECT_EXTENDED_LIMIT_INFORMATION info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
                info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                int size = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
                IntPtr ptr = Marshal.AllocHGlobal(size);
                try
                {
                    Marshal.StructureToPtr(info, ptr, false);
                    return SetInformationJobObject(_job, JobObjectExtendedLimitInformation, ptr, (uint)size);
                }
                finally
                {
                    Marshal.FreeHGlobal(ptr);
                }
            }
            catch (Exception)
            {
                return false;
            }
        }

        internal static void Attach(Process p)
        {
            if (_job == IntPtr.Zero)
            {
                return;
            }
            try
            {
                AssignProcessToJobObject(_job, p.Handle);
            }
            catch (Exception)
            {
            }
        }
    }
    internal static class Program
    {
        private const string MutexName = "Global\\QQStarBotLauncher";
        private static readonly object Sync = new object();
        private static Process _node;
        private static volatile bool _stopping;
        private static string _baseDir;
        private static string _logPath;
        private static StreamWriter _log;
        private static int _port = 8899;
        private static StatusForm _form;
        private static bool _noUi;
        private static int _restarts;

        [STAThread]
        private static int Main(string[] args)
        {
            Application.EnableVisualStyles();

            _baseDir = Path.GetDirectoryName(Application.ExecutablePath);
            if (string.IsNullOrEmpty(_baseDir))
            {
                _baseDir = Environment.CurrentDirectory;
            }
            _noUi = string.Equals(Environment.GetEnvironmentVariable("QQSTARBOT_NO_UI"), "1", StringComparison.Ordinal);
            _port = ReadPort();

            Mutex mutex = null;
            bool createdNew = false;
            try
            {
                mutex = new Mutex(true, MutexName, out createdNew);
            }
            catch (Exception)
            {
                mutex = null;
                createdNew = true;
            }

            if (!createdNew)
            {
                OpenBrowser();
                GC.KeepAlive(mutex);
                return 0;
            }

            string home = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "QQStarBot");
            try
            {
                Directory.CreateDirectory(home);
            }
            catch (Exception)
            {
            }
            Environment.SetEnvironmentVariable("QQSTARBOT_HOME", home);
            Environment.SetEnvironmentVariable("QQSTARBOT_APP_DIR", _baseDir);

            InitLog();
            Log("launcher start dir=" + _baseDir + " port=" + _port.ToString());
            if (JobGuard.Init())
            {
                Log("job object ready (kill-on-close)");
            }

            if (_noUi)
            {
                SupervisorLoop();
                Cleanup();
                GC.KeepAlive(mutex);
                return 0;
            }

            Thread worker = new Thread(SupervisorLoop);
            worker.IsBackground = true;
            worker.Start();

            _form = new StatusForm();
            _form.SetStatus(0, "正在启动 QQ群管机器人...");
            // 启动时后台检查 GitHub 更新（不阻断启动）
            Thread updateThread = new Thread(CheckUpdateOnStart);
            updateThread.IsBackground = true;
            updateThread.Start();
            Application.Run(_form);

            _stopping = true;
            Cleanup();
            GC.KeepAlive(mutex);
            return 0;
        }

        internal static int Port
        {
            get { return _port; }
        }

        internal static void RequestStop()
        {
            _stopping = true;
            KillNode();
        }

        internal static void RestartRequested()
        {
            KillNode();
        }

        private static void SupervisorLoop()
        {
            _restarts = 0;
            while (!_stopping)
            {
                string nodeExe = Path.Combine(Path.Combine(_baseDir, "node"), "node.exe");
                string appDir = Path.Combine(_baseDir, "app");
                string appJs = Path.Combine(appDir, "server.js");

                if (!File.Exists(nodeExe))
                {
                    Fail("找不到内置 Node 运行时：" + nodeExe);
                    return;
                }
                if (!File.Exists(appJs))
                {
                    Fail("找不到应用入口：" + appJs);
                    return;
                }

                Process p = new Process();
                try
                {
                    ProcessStartInfo psi = new ProcessStartInfo();
                    psi.FileName = nodeExe;
                    psi.Arguments = "\"" + appJs + "\"";
                    psi.WorkingDirectory = appDir;
                    psi.UseShellExecute = false;
                    psi.CreateNoWindow = true;
                    psi.RedirectStandardOutput = true;
                    psi.RedirectStandardError = true;
                    try
                    {
                        psi.StandardOutputEncoding = Encoding.UTF8;
                        psi.StandardErrorEncoding = Encoding.UTF8;
                    }
                    catch (Exception)
                    {
                    }
                    p.StartInfo = psi;
                    p.OutputDataReceived += OnNodeOut;
                    p.ErrorDataReceived += OnNodeErr;
                    p.Start();
                    JobGuard.Attach(p);
                    p.BeginOutputReadLine();
                    p.BeginErrorReadLine();
                }
                catch (Exception ex)
                {
                    Fail("启动 Node 失败：" + ex.Message);
                    return;
                }

                _node = p;
                Log("node started pid=" + p.Id.ToString());
                SetStatus(1, "QQ群管机器人 正在运行（端口 " + _port.ToString() + "）");
                StartBrowserLater();

                DateTime startedAt = DateTime.Now;
                p.WaitForExit();
                double ranSeconds = (DateTime.Now - startedAt).TotalSeconds;
                Log("node exited code=" + SafeExitCode(p) + " after " + ((int)ranSeconds).ToString() + "s");
                _node = null;

                if (_stopping)
                {
                    return;
                }

                if (ranSeconds > 60)
                {
                    _restarts = 0;
                }
                _restarts++;
                if (_restarts > 20)
                {
                    Fail("QQ群管机器人 连续启动失败 20 次，已放弃。请查看 logs\\app.log。");
                    return;
                }
                SetStatus(0, "进程退出，3 秒后重启（第 " + _restarts.ToString() + " 次）");
                Thread.Sleep(3000);
            }
        }

        private static int SafeExitCode(Process p)
        {
            try
            {
                return p.ExitCode;
            }
            catch (Exception)
            {
                return -1;
            }
        }

        private static void StartBrowserLater()
        {
            if (string.Equals(Environment.GetEnvironmentVariable("QQSTARBOT_NO_BROWSER"), "1", StringComparison.Ordinal))
            {
                Log("browser open skipped (QQSTARBOT_NO_BROWSER=1)");
                return;
            }
            Thread t = new Thread(delegate()
            {
                try
                {
                    Thread.Sleep(2000);
                    OpenBrowser();
                }
                catch (Exception ex)
                {
                    Log("browser thread error: " + ex.Message);
                }
            });
            t.IsBackground = true;
            t.Start();
        }

        private static string FindEdge()
        {
            string[] candidates = new string[] {
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), "Microsoft\\Edge\\Application\\msedge.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "Microsoft\\Edge\\Application\\msedge.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), "Microsoft\\EdgeWebView\\Application\\msedgewebview2.exe")
            };
            for (int i = 0; i < candidates.Length; i++)
            {
                try { if (File.Exists(candidates[i])) return candidates[i]; }
                catch (Exception) { }
            }
            return "";
        }

        // 用 Edge 的 --app 模式打开：无地址栏、无标签页，看起来就是程序自己的窗口，不会跳到浏览器
        internal static void OpenPanelWindow()
        {
            OpenBrowser();
        }

        private static void OpenBrowser()
        {
            if (string.Equals(Environment.GetEnvironmentVariable("QQSTARBOT_NO_BROWSER"), "1", StringComparison.Ordinal))
            {
                Log("browser open skipped (QQSTARBOT_NO_BROWSER=1)");
                return;
            }
            string url = PanelUrl();
            try
            {
                string edge = FindEdge();
                if (edge.Length > 0)
                {
                    ProcessStartInfo psi = new ProcessStartInfo();
                    psi.FileName = edge;
                    psi.Arguments = "--app=" + "\"" + url + "\" --window-size=1180,860 --disable-features=Translate";
                    psi.UseShellExecute = false;
                    Process.Start(psi);
                    Log("app window opened: " + url);
                }
                else
                {
                    Process.Start(url);
                    Log("browser opened " + url);
                }
            }
            catch (Exception ex)
            {
                try { Process.Start(url); Log("browser fallback: " + ex.Message); }
                catch (Exception) { }
            }
        }

        private static void KillNode()
        {
            Process p = _node;
            if (p == null)
            {
                return;
            }
            try
            {
                if (!p.HasExited)
                {
                    p.Kill();
                    Log("node killed pid=" + p.Id.ToString());
                }
            }
            catch (Exception ex)
            {
                Log("node kill failed: " + ex.Message);
            }
        }

        private static void Cleanup()
        {
            _stopping = true;
            KillNode();
            lock (Sync)
            {
                if (_log != null)
                {
                    try
                    {
                        _log.Flush();
                        _log.Dispose();
                    }
                    catch (Exception)
                    {
                    }
                    _log = null;
                }
            }
        }

        private static void Fail(string message)
        {
            Log("FATAL " + message);
            SetStatus(-1, message);
            if (_noUi)
            {
                return;
            }
            try
            {
                MessageBox.Show(message, "QQ群管机器人", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
            catch (Exception)
            {
            }
        }

        private static void SetStatus(int state, string text)
        {
            StatusForm f = _form;
            if (f == null)
            {
                return;
            }
            try
            {
                f.SetStatus(state, text);
            }
            catch (Exception)
            {
            }
        }

        private static void InitLog()
        {
            try
            {
                string dir = Path.Combine(_baseDir, "logs");
                Directory.CreateDirectory(dir);
                _logPath = Path.Combine(dir, "app.log");
                FileStream fs = new FileStream(_logPath, FileMode.Append, FileAccess.Write, FileShare.ReadWrite);
                _log = new StreamWriter(fs, new UTF8Encoding(false));
                _log.AutoFlush = true;
            }
            catch (Exception)
            {
                _log = null;
            }
        }

        internal static void Log(string message)
        {
            lock (Sync)
            {
                if (_log == null)
                {
                    return;
                }
                try
                {
                    _log.WriteLine("[" + DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + "] " + message);
                }
                catch (Exception)
                {
                }
            }
        }

        private static void OnNodeOut(object sender, DataReceivedEventArgs e)
        {
            if (e != null && e.Data != null)
            {
                Log("[out] " + e.Data);
            }
        }

        private static void OnNodeErr(object sender, DataReceivedEventArgs e)
        {
            if (e != null && e.Data != null)
            {
                Log("[err] " + e.Data);
            }
        }

        private static int ReadPort()
        {
            int port = 8899;
            try
            {
                string cfg = Path.Combine(
                    Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "QQStarBot"),
                    "config.json");
                if (File.Exists(cfg))
                {
                    string text = File.ReadAllText(cfg, Encoding.UTF8);
                    Match m = Regex.Match(text, "\"port\"\\s*:\\s*(\\d{1,5})");
                    if (m.Success)
                    {
                        int v;
                        if (int.TryParse(m.Groups[1].Value, out v) && v > 0 && v < 65536)
                        {
                            port = v;
                        }
                    }
                }
            }
            catch (Exception)
            {
            }
            return port;
        }

        // 面板 token：打开浏览器时直接带上，否则只能停在登录页，看起来像「点了没反应」
        internal static string ReadToken()
        {
            try
            {
                string cfg = Path.Combine(
                    Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "QQStarBot"),
                    "config.json");
                if (File.Exists(cfg))
                {
                    string text = File.ReadAllText(cfg, Encoding.UTF8);
                    Match m = Regex.Match(text, "\"panelToken\"\\s*:\\s*\"([^\"]+)\"");
                    if (m.Success) return m.Groups[1].Value;
                }
            }
            catch (Exception)
            {
            }
            return "";
        }

        internal static string PanelUrl()
        {
            string url = "http://127.0.0.1:" + Program.Port.ToString() + "/";
            string token = ReadToken();
            if (token.Length > 0) url += "?token=" + System.Uri.EscapeDataString(token);
            return url;
        }

        // ── 更新检测 ──────────────────────────────────────────────────
        // 调用随程序分发的 node 工具，输出单行 JSON；这里用正则取需要的字段。
        internal static string RunNodeTool(string action, int timeoutMs)
        {
            try
            {
                string node = Path.Combine(_baseDir, "node", "node.exe");
                string script = Path.Combine(_baseDir, "app", "tools", "update-check.mjs");
                if (!File.Exists(node) || !File.Exists(script)) return "";
                ProcessStartInfo psi = new ProcessStartInfo();
                psi.FileName = node;
                psi.Arguments = "\"" + script + "\" " + action;
                psi.WorkingDirectory = Path.Combine(_baseDir, "app");
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                psi.RedirectStandardOutput = true;
                psi.RedirectStandardError = true;
                Process p = Process.Start(psi);
                string output = p.StandardOutput.ReadToEnd();
                p.WaitForExit(timeoutMs);
                return output == null ? "" : output.Trim();
            }
            catch (Exception ex)
            {
                Log("update tool error: " + ex.Message);
                return "";
            }
        }

        internal static string JsonField(string json, string name)
        {
            if (string.IsNullOrEmpty(json)) return "";
            Match m = Regex.Match(json, "\"" + Regex.Escape(name) + "\"\\s*:\\s*\"([^\"]*)\"");
            return m.Success ? m.Groups[1].Value : "";
        }

        internal static bool JsonBool(string json, string name)
        {
            if (string.IsNullOrEmpty(json)) return false;
            return Regex.IsMatch(json, "\"" + Regex.Escape(name) + "\"\\s*:\\s*true");
        }

        private static void CheckUpdateOnStart()
        {
            try
            {
                string json = RunNodeTool("refresh", 180000);
                bool has = JsonBool(json, "hasUpdate");
                string latest = JsonField(json, "latest");
                string error = JsonField(json, "error");
                if (_form != null)
                {
                    if (has)
                    {
                        _form.SetUpdateText("发现新版本 " + latest + "，已下载更新包");
                        _form.SetStatus(1, "发现新版本 " + latest + "，点击「更新」安装");
                    }
                    else if (error.Length == 0)
                    {
                        _form.SetUpdateText("已是最新版本");
                    }
                    else
                    {
                        _form.SetUpdateText("更新检测失败：" + error);
                    }
                }
                Log("update check: hasUpdate=" + has.ToString() + " latest=" + latest + " error=" + error);
            }
            catch (Exception ex)
            {
                Log("update check exception: " + ex.Message);
            }
        }

        internal static void ApplyUpdate()
        {
            string json = RunNodeTool("apply", 180000);
            string error = JsonField(json, "error");
            bool ok = JsonBool(json, "ok");
            if (ok)
            {
                if (_form != null) _form.SetUpdateText("更新已安装，正在重启…");
                // 安装器已在后台覆盖；重启程序
                Thread t = new Thread(delegate()
                {
                    Thread.Sleep(2500);
                    try
                    {
                        ProcessStartInfo psi = new ProcessStartInfo();
                        psi.FileName = Path.Combine(_baseDir, "launcher.exe");
                        psi.WorkingDirectory = _baseDir;
                        Process.Start(psi);
                    }
                    catch (Exception) { }
                    Environment.Exit(0);
                });
                t.IsBackground = true;
                t.Start();
            }
            else
            {
                MessageBox.Show("更新失败：" + (error.Length > 0 ? error : "未知错误"), "QQ群管机器人",
                    MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
        }
    }

    internal sealed class StatusForm : Form
    {
        private Label _status;
        private Label _detail;
        private Label _update;

        public void SetUpdateText(string text)
        {
            if (this.InvokeRequired)
            {
                this.BeginInvoke(new Action<string>(this.SetUpdateText), new object[] { text });
                return;
            }
            _update.Text = text;
        }

        public StatusForm()
        {
            this.Text = "QQ群管机器人";
            this.ClientSize = new Size(440, 240);
            this.FormBorderStyle = FormBorderStyle.FixedSingle;
            this.MaximizeBox = false;
            this.MinimizeBox = true;
            this.StartPosition = FormStartPosition.CenterScreen;
            try
            {
                this.Font = new Font("Microsoft YaHei UI", 9F);
            }
            catch (Exception)
            {
            }
            this.FormClosing += OnFormClosing;

            Label title = new Label();
            title.Text = "QQ群管机器人";
            title.Font = new Font(this.Font.FontFamily, 14F, FontStyle.Bold);
            title.Location = new Point(18, 16);
            title.Size = new Size(380, 30);
            this.Controls.Add(title);

            _status = new Label();
            _status.Text = "正在启动...";
            _status.Location = new Point(18, 56);
            _status.Size = new Size(400, 22);
            this.Controls.Add(_status);

            _detail = new Label();
            _detail.Text = "访问地址：" + Program.PanelUrl();
            _detail.ForeColor = Color.DimGray;
            _detail.Location = new Point(18, 82);
            _detail.Size = new Size(400, 22);
            this.Controls.Add(_detail);

            _update = new Label();
            _update.Text = "正在检查更新…";
            _update.ForeColor = Color.DimGray;
            _update.Location = new Point(18, 110);
            _update.Size = new Size(400, 22);
            this.Controls.Add(_update);

            Button open = new Button();
            open.Text = "打开界面";
            open.Location = new Point(90, 180);
            open.Size = new Size(100, 30);
            open.Click += delegate(object s, EventArgs e)
            {
                Program.OpenPanelWindow();
            };
            this.Controls.Add(open);

            Button updateBtn = new Button();
            updateBtn.Text = "立即更新";
            updateBtn.Location = new Point(196, 180);
            updateBtn.Size = new Size(100, 30);
            updateBtn.Click += delegate(object s, EventArgs e)
            {
                Program.ApplyUpdate();
            };
            this.Controls.Add(updateBtn);

            Button quit = new Button();
            quit.Text = "退出";
            quit.Location = new Point(308, 180);
            quit.Size = new Size(100, 30);
            quit.Click += delegate(object s, EventArgs e)
            {
                this.Close();
            };
            this.Controls.Add(quit);
        }

        public void SetStatus(int state, string text)
        {
            if (this.InvokeRequired)
            {
                this.BeginInvoke(new Action<int, string>(this.SetStatus), new object[] { state, text });
                return;
            }
            _status.Text = text;
            if (state < 0)
            {
                _status.ForeColor = Color.Firebrick;
            }
            else if (state == 1)
            {
                _status.ForeColor = Color.SeaGreen;
            }
            else
            {
                _status.ForeColor = Color.DimGray;
            }
        }

        private void OnFormClosing(object sender, FormClosingEventArgs e)
        {
            Program.RequestStop();
        }
    }
}
