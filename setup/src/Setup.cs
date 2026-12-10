// QQ Star Bot setup / uninstaller (C# 5 only)
using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

namespace QQStarBotSetup
{
    internal static class Program
    {
        internal const string AppName = "QQ Star Bot";
        internal const string Version = "1.0.0";
        internal const string Publisher = "QQ Star Bot";
        internal const string RegKey = "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\QQStarBot";
        internal const string MagicName = "QQSTARPAYLOAD1";

        [STAThread]
        private static int Main(string[] args)
        {
            Application.EnableVisualStyles();
            try
            {
                string silentDir = null;
                string wizAutoDir = null;
                bool uninstall = false;
                bool silent = false;
                if (args != null)
                {
                    for (int i = 0; i < args.Length; i++)
                    {
                        string a = args[i];
                        if (a == null)
                        {
                            continue;
                        }
                        if (string.Equals(a, "/uninstall", StringComparison.OrdinalIgnoreCase))
                        {
                            uninstall = true;
                        }
                        else if (string.Equals(a, "/silent", StringComparison.OrdinalIgnoreCase) ||
                                 string.Equals(a, "/S", StringComparison.OrdinalIgnoreCase))
                        {
                            silent = true;
                        }
                        else if (a.StartsWith("/dir:", StringComparison.OrdinalIgnoreCase))
                        {
                            silentDir = a.Substring(5).Trim('"');
                        }
                        else if (a.StartsWith("/wizard-auto:", StringComparison.OrdinalIgnoreCase))
                        {
                            wizAutoDir = a.Substring(13).Trim('"');
                        }
                        else if (string.Equals(a, "/?", StringComparison.OrdinalIgnoreCase) ||
                                 string.Equals(a, "/help", StringComparison.OrdinalIgnoreCase))
                        {
                            MessageBox.Show(
                                "QQ Star Bot 安装程序\r\n\r\n" +
                                "  双击运行        显示安装向导\r\n" +
                                "  /silent /dir:DIR  静默安装到指定目录\r\n" +
                                "  /uninstall      卸载 QQ Star Bot",
                                "QQ Star Bot", MessageBoxButtons.OK, MessageBoxIcon.Information);
                            return 0;
                        }
                    }
                }

                if (uninstall)
                {
                    return Uninstaller.Run(silent);
                }

                if (silent || silentDir != null)
                {
                    string dir = silentDir;
                    if (string.IsNullOrEmpty(dir))
                    {
                        dir = Installer.DefaultInstallDir();
                    }
                    try
                    {
                        Installer.InstallAll(dir, true);
                        return 0;
                    }
                    catch (Exception ex)
                    {
                        SilentLog.Write("静默安装失败：" + ex.ToString());
                        return 1;
                    }
                }

                WizardForm wiz = new WizardForm();
                if (wizAutoDir != null && wizAutoDir.Trim().Length > 0)
                {
                    wiz.AutoAdvance(wizAutoDir.Trim());
                }
                Application.Run(wiz);
                return wiz.LastExitCode;
            }
            catch (Exception ex)
            {
                try
                {
                    MessageBox.Show("安装程序发生严重错误：\r\n" + ex.Message, "QQ Star Bot",
                        MessageBoxButtons.OK, MessageBoxIcon.Error);
                }
                catch (Exception)
                {
                }
                return 1;
            }
        }
    }

    internal static class SilentLog
    {
        internal static void Write(string text)
        {
            try
            {
                string dir = Path.Combine(Path.GetTempPath(), "qqstarbot-setup");
                Directory.CreateDirectory(dir);
                File.AppendAllText(Path.Combine(dir, "silent.log"),
                    "[" + DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + "] " + text + "\r\n",
                    new UTF8Encoding(false));
            }
            catch (Exception)
            {
            }
        }
    }

    internal sealed class PayloadInfo
    {
        internal long Offset;
        internal long End;
    }

    // Read-only window over the setup exe: [offset, end). Gives ZipArchive a stream
    // whose Length lands exactly on the EOCD, ignoring the trailing footer.
    internal sealed class SubStream : Stream
    {
        private readonly FileStream _inner;
        private readonly long _start;
        private readonly long _length;
        private long _pos;

        internal SubStream(FileStream inner, long start, long length)
        {
            _inner = inner;
            _start = start;
            _length = length;
            _pos = 0;
        }

        public override bool CanRead { get { return true; } }
        public override bool CanSeek { get { return true; } }
        public override bool CanWrite { get { return false; } }
        public override long Length { get { return _length; } }

        public override long Position
        {
            get { return _pos; }
            set { _pos = value; }
        }

        public override int Read(byte[] buffer, int offset, int count)
        {
            if (_pos >= _length)
            {
                return 0;
            }
            long remaining = _length - _pos;
            if (count > remaining)
            {
                count = (int)remaining;
            }
            _inner.Seek(_start + _pos, SeekOrigin.Begin);
            int n = _inner.Read(buffer, offset, count);
            if (n > 0)
            {
                _pos += n;
            }
            return n;
        }

        public override long Seek(long offset, SeekOrigin origin)
        {
            long target;
            if (origin == SeekOrigin.Begin)
            {
                target = offset;
            }
            else if (origin == SeekOrigin.Current)
            {
                target = _pos + offset;
            }
            else
            {
                target = _length + offset;
            }
            if (target < 0)
            {
                target = 0;
            }
            _pos = target;
            return _pos;
        }

        public override void Flush()
        {
        }

        public override void SetLength(long value)
        {
            throw new NotSupportedException();
        }

        public override void Write(byte[] buffer, int offset, int count)
        {
            throw new NotSupportedException();
        }
    }

    internal static class PayloadReader
    {
        internal static byte[] MagicBytes()
        {
            return Encoding.ASCII.GetBytes(Program.MagicName);
        }

        // Footer layout: ASCII "QQSTARPAYLOAD1" + little-endian int64 = payload start offset.
        // 14-byte magic + 8-byte int64 = 22 bytes at the tail; we scan the last 4 KiB
        // backwards so any padding variant still resolves.
        internal static PayloadInfo LocateInfo(string exePath)
        {
            using (FileStream fs = new FileStream(exePath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
            {
                long len = fs.Length;
                byte[] magic = MagicBytes();
                int need = magic.Length + 8;
                if (len < need)
                {
                    throw new InvalidDataException("安装程序文件不完整（长度 " + len.ToString() + " 字节）。");
                }
                int window = (int)Math.Min(len, 4096);
                fs.Seek(len - window, SeekOrigin.Begin);
                byte[] tail = new byte[window];
                int readTotal = 0;
                while (readTotal < window)
                {
                    int n = fs.Read(tail, readTotal, window - readTotal);
                    if (n <= 0)
                    {
                        break;
                    }
                    readTotal += n;
                }
                int pos = LastIndexOf(tail, readTotal, magic);
                if (pos < 0)
                {
                    throw new InvalidDataException("未找到内嵌 payload（文件尾部缺少魔数标记）。");
                }
                if (pos + need > readTotal)
                {
                    throw new InvalidDataException("payload 尾部标记不完整。");
                }
                long offset = BitConverter.ToInt64(tail, pos + magic.Length);
                long payloadEnd = len - window + pos;
                if (offset < 0 || offset > payloadEnd)
                {
                    throw new InvalidDataException("payload 偏移非法：" + offset.ToString());
                }
                PayloadInfo info = new PayloadInfo();
                info.Offset = offset;
                info.End = payloadEnd;
                return info;
            }
        }

        internal static long Locate(string exePath)
        {
            return LocateInfo(exePath).Offset;
        }

        private static int LastIndexOf(byte[] haystack, int count, byte[] needle)
        {
            for (int i = count - needle.Length; i >= 0; i--)
            {
                int j = 0;
                while (j < needle.Length && haystack[i + j] == needle[j])
                {
                    j++;
                }
                if (j == needle.Length)
                {
                    return i;
                }
            }
            return -1;
        }

        internal static void ExtractTo(string exePath, string targetDir,
            Action<long, long, string> progress, long totalBytes)
        {
            PayloadInfo info = LocateInfo(exePath);
            using (FileStream fs = new FileStream(exePath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
            {
                using (SubStream sub = new SubStream(fs, info.Offset, info.End - info.Offset))
                {
                    using (ZipArchive zip = new ZipArchive(sub, ZipArchiveMode.Read))
                    {
                        long done = 0;
                        string targetRoot = Path.GetFullPath(targetDir);
                        foreach (ZipArchiveEntry entry in zip.Entries)
                        {
                            string rel = entry.FullName.Replace('/', Path.DirectorySeparatorChar);
                            string dest = Path.GetFullPath(Path.Combine(targetRoot, rel));
                            if (!dest.StartsWith(targetRoot, StringComparison.OrdinalIgnoreCase))
                            {
                                throw new InvalidDataException("payload 中出现越界路径：" + entry.FullName);
                            }
                            if (rel.EndsWith(Path.DirectorySeparatorChar.ToString()))
                            {
                                Directory.CreateDirectory(dest);
                                continue;
                            }
                            string parent = Path.GetDirectoryName(dest);
                            if (!string.IsNullOrEmpty(parent))
                            {
                                Directory.CreateDirectory(parent);
                            }
                            using (Stream src = entry.Open())
                            {
                                using (FileStream outFs = new FileStream(dest, FileMode.Create, FileAccess.Write, FileShare.None))
                                {
                                    byte[] buf = new byte[131072];
                                    int n;
                                    while ((n = src.Read(buf, 0, buf.Length)) > 0)
                                    {
                                        outFs.Write(buf, 0, n);
                                        done += n;
                                    }
                                }
                            }
                            if (progress != null)
                            {
                                progress(done, totalBytes, entry.FullName);
                            }
                        }
                    }
                }
            }
        }
    }

    internal static class Shortcuts
    {
        private static object NewWshShell()
        {
            Type t = Type.GetTypeFromProgID("WScript.Shell");
            if (t == null)
            {
                throw new InvalidOperationException("当前系统未注册 WScript.Shell，无法创建快捷方式。");
            }
            return Activator.CreateInstance(t);
        }

        private static void Create(string lnkPath, string target, string workingDir, string icon, string description)
        {
            string parent = Path.GetDirectoryName(lnkPath);
            if (!string.IsNullOrEmpty(parent))
            {
                Directory.CreateDirectory(parent);
            }
            object shell = NewWshShell();
            Type shellType = shell.GetType();
            object lnk = shellType.InvokeMember("CreateShortcut", BindingFlags.InvokeMethod, null,
                shell, new object[] { lnkPath });
            Type lnkType = lnk.GetType();
            lnkType.InvokeMember("TargetPath", BindingFlags.SetProperty, null, lnk, new object[] { target });
            lnkType.InvokeMember("WorkingDirectory", BindingFlags.SetProperty, null, lnk,
                new object[] { workingDir });
            lnkType.InvokeMember("Description", BindingFlags.SetProperty, null, lnk, new object[] { description });
            if (!string.IsNullOrEmpty(icon))
            {
                lnkType.InvokeMember("IconLocation", BindingFlags.SetProperty, null, lnk, new object[] { icon });
            }
            lnkType.InvokeMember("Save", BindingFlags.InvokeMethod, null, lnk, new object[0]);
        }

        internal static string DesktopLnk()
        {
            return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory),
                Program.AppName + ".lnk");
        }

        internal static string StartMenuDir()
        {
            return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs),
                Program.AppName);
        }

        internal static string AppLnk()
        {
            return Path.Combine(StartMenuDir(), Program.AppName + ".lnk");
        }

        internal static string UninstallLnk()
        {
            return Path.Combine(StartMenuDir(), "卸载 " + Program.AppName + ".lnk");
        }

        internal static void CreateAll(string installDir, bool includeDesktop)
        {
            string launcher = Path.Combine(installDir, "launcher.exe");
            string uninstaller = Path.Combine(installDir, "uninstall.exe");
            string icon = launcher + ",0";

            if (includeDesktop)
            {
                Create(DesktopLnk(), launcher, installDir, icon, Program.AppName);
            }
            Create(AppLnk(), launcher, installDir, icon, Program.AppName);
            Create(UninstallLnk(), uninstaller, installDir, icon, "卸载 " + Program.AppName);
        }

        internal static void RemoveAll()
        {
            Remove(DesktopLnk());
            Remove(AppLnk());
            Remove(UninstallLnk());
            try
            {
                string dir = StartMenuDir();
                if (Directory.Exists(dir) && Directory.GetFileSystemEntries(dir).Length == 0)
                {
                    Directory.Delete(dir, true);
                }
            }
            catch (Exception)
            {
            }
        }

        private static void Remove(string path)
        {
            try
            {
                if (File.Exists(path))
                {
                    File.SetAttributes(path, FileAttributes.Normal);
                    File.Delete(path);
                }
            }
            catch (Exception)
            {
            }
        }
    }

    internal static class Installer
    {
        internal static string DefaultInstallDir()
        {
            return Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "Programs",
                "QQStarBot");
        }

        internal static long PayloadBytes(string exePath)
        {
            try
            {
                long offset = PayloadReader.Locate(exePath);
                return new FileInfo(exePath).Length - offset;
            }
            catch (Exception)
            {
                return 0;
            }
        }

        // Full install: extract + shortcuts + registry + uninstaller copy.
        internal static void InstallAll(string installDir, bool includeDesktop)
        {
            string self = Application.ExecutablePath;
            if (string.IsNullOrEmpty(self) || !File.Exists(self))
            {
                throw new FileNotFoundException("无法定位安装程序自身。", self);
            }
            installDir = Path.GetFullPath(installDir);
            if (Directory.Exists(installDir) && File.Exists(Path.Combine(installDir, "install.json")))
            {
                ShutdownDeployedLauncher();
            }
            Directory.CreateDirectory(installDir);

            long total = PayloadBytes(self);
            PayloadReader.ExtractTo(self, installDir, null, total);

            string nodeExe = Path.Combine(Path.Combine(installDir, "node"), "node.exe");
            string launcher = Path.Combine(installDir, "launcher.exe");
            if (!File.Exists(launcher))
            {
                throw new InvalidDataException("payload 中缺少 launcher.exe。");
            }
            if (!File.Exists(nodeExe))
            {
                throw new InvalidDataException("payload 中缺少 node\\node.exe。");
            }

            string home = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "QQStarBot");
            Directory.CreateDirectory(home);

            WriteInstallJson(installDir);

            string uninstaller = Path.Combine(installDir, "uninstall.exe");
            File.Copy(self, uninstaller, true);

            Shortcuts.CreateAll(installDir, includeDesktop);
            RegistryWrite(installDir, uninstaller, launcher);
            SilentLog.Write("安装完成：" + installDir);
        }

        private static void ShutdownDeployedLauncher()
        {
            try
            {
                System.Diagnostics.Process[] ps = System.Diagnostics.Process.GetProcessesByName("launcher");
                for (int i = 0; i < ps.Length; i++)
                {
                    try
                    {
                        ps[i].Kill();
                        ps[i].WaitForExit(3000);
                    }
                    catch (Exception)
                    {
                    }
                }
            }
            catch (Exception)
            {
            }
        }

        internal static void WriteInstallJson(string installDir)
        {
            StringBuilder sb = new StringBuilder();
            sb.Append("{\r\n");
            sb.Append("  \"path\": ").Append(JsonStr(installDir)).Append(",\r\n");
            sb.Append("  \"version\": ").Append(JsonStr(Program.Version)).Append(",\r\n");
            sb.Append("  \"installedAt\": ").Append(JsonStr(DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss")));
            sb.Append("\r\n}\r\n");
            File.WriteAllText(Path.Combine(installDir, "install.json"), sb.ToString(), new UTF8Encoding(false));
        }

        private static string JsonStr(string s)
        {
            if (s == null)
            {
                return "\"\"";
            }
            StringBuilder sb = new StringBuilder("\"");
            for (int i = 0; i < s.Length; i++)
            {
                char c = s[i];
                if (c == '\\' || c == '"')
                {
                    sb.Append('\\').Append(c);
                }
                else if (c == '\r')
                {
                    sb.Append("\\r");
                }
                else if (c == '\n')
                {
                    sb.Append("\\n");
                }
                else if (c < ' ')
                {
                    sb.Append("\\u").Append(((int)c).ToString("x4"));
                }
                else
                {
                    sb.Append(c);
                }
            }
            sb.Append('"');
            return sb.ToString();
        }

        private static long DirSize(string dir)
        {
            long sum = 0;
            try
            {
                string[] files = Directory.GetFiles(dir, "*", SearchOption.AllDirectories);
                for (int i = 0; i < files.Length; i++)
                {
                    try
                    {
                        sum += new FileInfo(files[i]).Length;
                    }
                    catch (Exception)
                    {
                    }
                }
            }
            catch (Exception)
            {
            }
            return sum;
        }

        internal static void RegistryWrite(string installDir, string uninstaller, string launcher)
        {
            using (RegistryKey k = Registry.CurrentUser.CreateSubKey(Program.RegKey))
            {
                if (k == null)
                {
                    throw new InvalidOperationException("无法写入注册表项 HKCU\\" + Program.RegKey);
                }
                k.SetValue("DisplayName", Program.AppName, RegistryValueKind.String);
                k.SetValue("DisplayVersion", Program.Version, RegistryValueKind.String);
                k.SetValue("Publisher", Program.Publisher, RegistryValueKind.String);
                k.SetValue("InstallLocation", installDir, RegistryValueKind.String);
                k.SetValue("UninstallString", "\"" + uninstaller + "\" /uninstall", RegistryValueKind.String);
                k.SetValue("QuietUninstallString", "\"" + uninstaller + "\" /uninstall /silent",
                    RegistryValueKind.String);
                k.SetValue("DisplayIcon", launcher + ",0", RegistryValueKind.String);
                k.SetValue("NoModify", 1, RegistryValueKind.DWord);
                k.SetValue("NoNoRepair", 1, RegistryValueKind.DWord);
                long kb = DirSize(installDir) / 1024;
                if (kb < 1)
                {
                    kb = 1;
                }
                k.SetValue("EstimatedSize", (int)kb, RegistryValueKind.DWord);
            }
        }

        internal static void RegistryDelete()
        {
            try
            {
                Registry.CurrentUser.DeleteSubKeyTree(Program.RegKey, false);
            }
            catch (Exception)
            {
            }
        }
    }

    internal static class Uninstaller
    {
        internal static int Run(bool silent)
        {
            string self = Application.ExecutablePath;
            string dir = Path.GetDirectoryName(self);
            if (string.IsNullOrEmpty(dir))
            {
                dir = Installer.DefaultInstallDir();
            }

            if (!silent)
            {
                DialogResult r = MessageBox.Show(
                    "确定要卸载 " + Program.AppName + " 吗？\r\n\r\n安装位置：" + dir,
                    "卸载 " + Program.AppName, MessageBoxButtons.OKCancel, MessageBoxIcon.Question);
                if (r != DialogResult.OK)
                {
                    return 0;
                }
            }

            try
            {
                KillByName("launcher");
                KillByName("node");
            }
            catch (Exception)
            {
            }

            Shortcuts.RemoveAll();
            Installer.RegistryDelete();

            try
            {
                string home = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "QQStarBot");
                if (Directory.Exists(home))
                {
                    Directory.Delete(home, true);
                }
            }
            catch (Exception ex)
            {
                SilentLog.Write("删除数据目录失败：" + ex.Message);
            }

            ScheduleSelfDelete(dir, self);
            return 0;
        }

        private static void KillByName(string name)
        {
            try
            {
                System.Diagnostics.Process[] ps = System.Diagnostics.Process.GetProcessesByName(name);
                for (int i = 0; i < ps.Length; i++)
                {
                    try
                    {
                        if (ps[i].Id != System.Diagnostics.Process.GetCurrentProcess().Id)
                        {
                            ps[i].Kill();
                            ps[i].WaitForExit(3000);
                        }
                    }
                    catch (Exception)
                    {
                    }
                }
            }
            catch (Exception)
            {
            }
        }

        private static void ScheduleSelfDelete(string dir, string self)
        {
            // Walk up until the folder no longer looks like an install dir.
            string target = dir;
            string marker = Path.Combine(dir, "install.json");
            if (!File.Exists(marker))
            {
                string parent = Path.GetDirectoryName(dir);
                if (!string.IsNullOrEmpty(parent) && File.Exists(Path.Combine(parent, "install.json")))
                {
                    target = parent;
                }
            }
            try
            {
                string cmd = "/c ping -n 3 127.0.0.1 >nul & rd /s /q \"" + target + "\"";
                System.Diagnostics.ProcessStartInfo psi = new System.Diagnostics.ProcessStartInfo();
                psi.FileName = "cmd.exe";
                psi.Arguments = cmd;
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                psi.WindowStyle = System.Diagnostics.ProcessWindowStyle.Hidden;
                System.Diagnostics.Process.Start(psi);
                SilentLog.Write("已安排删除目录：" + target);
            }
            catch (Exception ex)
            {
                SilentLog.Write("安排删除失败：" + ex.Message);
                try
                {
                    Directory.Delete(target, true);
                }
                catch (Exception)
                {
                }
            }
        }
    }

    internal sealed class WizardForm : Form
    {
        private readonly string _self;
        private readonly TextBox _pathBox;
        private readonly Label _status;
        private readonly ProgressBar _bar;
        private readonly Panel _pageWelcome;
        private readonly Panel _pageProgress;
        private readonly Panel _pageDone;
        private readonly CheckBox _runNow;
        private readonly Button _next;
        private readonly Button _cancel;
        private readonly Label _donePath;
        private int _step;
        private string _installDir;
        private int _lastExitCode;

        internal int LastExitCode
        {
            get { return _lastExitCode; }
        }

        // Headless driver used by automated acceptance: jump straight to the install page.
        internal void AutoAdvance(string dir)
        {
            _pathBox.Text = dir;
            System.Windows.Forms.Timer t = new System.Windows.Forms.Timer();
            t.Interval = 900;
            t.Tick += delegate(object s, EventArgs e)
            {
                t.Stop();
                t.Dispose();
                OnNext(null, EventArgs.Empty);
            };
            t.Start();
        }

        public WizardForm()
        {
            _self = Application.ExecutablePath;
            this.Text = "QQ Star Bot 安装程序";
            this.ClientSize = new Size(560, 340);
            this.FormBorderStyle = FormBorderStyle.FixedSingle;
            this.MaximizeBox = false;
            this.StartPosition = FormStartPosition.CenterScreen;
            try
            {
                this.Font = new Font("Microsoft YaHei UI", 9F);
            }
            catch (Exception)
            {
            }

            _pageWelcome = new Panel();
            _pageWelcome.Dock = DockStyle.Fill;
            _pageWelcome.Visible = false;
            this.Controls.Add(_pageWelcome);

            _pageProgress = new Panel();
            _pageProgress.Dock = DockStyle.Fill;
            _pageProgress.Visible = false;
            this.Controls.Add(_pageProgress);

            _pageDone = new Panel();
            _pageDone.Dock = DockStyle.Fill;
            _pageDone.Visible = false;
            this.Controls.Add(_pageDone);

            // ---- welcome page ----
            Label head = new Label();
            head.Text = "欢迎使用 " + Program.AppName + " 安装程序";
            head.Font = new Font(this.Font.FontFamily, 13F, FontStyle.Bold);
            head.Location = new Point(20, 18);
            head.Size = new Size(510, 30);
            _pageWelcome.Controls.Add(head);

            Label ver = new Label();
            ver.Text = "版本 " + Program.Version + "    发布者 " + Program.Publisher;
            ver.ForeColor = Color.DimGray;
            ver.Location = new Point(22, 52);
            ver.Size = new Size(510, 20);
            _pageWelcome.Controls.Add(ver);

            Label desc = new Label();
            desc.Text = "此向导将把 QQ Star Bot 安装到你的用户目录，无需管理员权限。\r\n" +
                        "安装后将创建桌面和开始菜单快捷方式，并可在\"程序和功能\"中卸载。";
            desc.Location = new Point(22, 84);
            desc.Size = new Size(510, 44);
            _pageWelcome.Controls.Add(desc);

            Label lblDir = new Label();
            lblDir.Text = "安装路径：";
            lblDir.Location = new Point(22, 144);
            lblDir.Size = new Size(80, 22);
            _pageWelcome.Controls.Add(lblDir);

            _pathBox = new TextBox();
            _pathBox.Text = Installer.DefaultInstallDir();
            _pathBox.Location = new Point(104, 141);
            _pathBox.Size = new Size(352, 24);
            _pageWelcome.Controls.Add(_pathBox);

            Button browse = new Button();
            browse.Text = "浏览...";
            browse.Location = new Point(462, 140);
            browse.Size = new Size(74, 26);
            browse.Click += new EventHandler(OnBrowse);
            _pageWelcome.Controls.Add(browse);

            Label drop = new Label();
            drop.Text = "卸载用的记录会写入 HKCU，不会改动系统全局设置。";
            drop.ForeColor = Color.DimGray;
            drop.Location = new Point(22, 176);
            drop.Size = new Size(510, 20);
            _pageWelcome.Controls.Add(drop);

            // ---- progress page ----
            Label pHead = new Label();
            pHead.Text = "正在安装...";
            pHead.Font = new Font(this.Font.FontFamily, 12F, FontStyle.Bold);
            pHead.Location = new Point(20, 20);
            pHead.Size = new Size(500, 28);
            _pageProgress.Controls.Add(pHead);

            _bar = new ProgressBar();
            _bar.Location = new Point(22, 70);
            _bar.Size = new Size(514, 24);
            _bar.Minimum = 0;
            _bar.Maximum = 100;
            _pageProgress.Controls.Add(_bar);

            _status = new Label();
            _status.Text = "准备中...";
            _status.Location = new Point(22, 104);
            _status.Size = new Size(514, 22);
            _pageProgress.Controls.Add(_status);

            // ---- done page ----
            Label dHead = new Label();
            dHead.Text = "安装完成";
            dHead.Font = new Font(this.Font.FontFamily, 13F, FontStyle.Bold);
            dHead.Location = new Point(20, 22);
            dHead.Size = new Size(500, 30);
            _pageDone.Controls.Add(dHead);

            Label dBody = new Label();
            dBody.Name = "doneBody";
            dBody.Text = "QQ Star Bot 已安装。\r\n\r\n桌面与开始菜单已创建快捷方式，可随时在\"程序和功能\"中卸载。";
            dBody.Location = new Point(22, 60);
            dBody.Size = new Size(514, 76);
            _pageDone.Controls.Add(dBody);

            _donePath = new Label();
            _donePath.ForeColor = Color.DimGray;
            _donePath.Location = new Point(22, 138);
            _donePath.Size = new Size(514, 40);
            _pageDone.Controls.Add(_donePath);

            _runNow = new CheckBox();
            _runNow.Text = "立即启动 QQ Star Bot";
            _runNow.Checked = true;
            _runNow.Location = new Point(22, 186);
            _runNow.Size = new Size(300, 24);
            _pageDone.Controls.Add(_runNow);

            // ---- shared buttons ----
            _next = new Button();
            _next.Text = "下一步";
            _next.Location = new Point(370, 292);
            _next.Size = new Size(84, 30);
            _next.Click += new EventHandler(OnNext);
            this.Controls.Add(_next);

            _cancel = new Button();
            _cancel.Text = "取消";
            _cancel.Location = new Point(462, 292);
            _cancel.Size = new Size(76, 30);
            _cancel.Click += new EventHandler(OnCancel);
            this.Controls.Add(_cancel);

            ShowStep(0);
        }

        private void ShowStep(int step)
        {
            _step = step;
            _pageWelcome.Visible = step == 0;
            _pageProgress.Visible = step == 1;
            _pageDone.Visible = step == 2;

            if (step == 0)
            {
                _pageWelcome.BringToFront();
                _cancel.Visible = true;
                _next.Text = "安装";
                _next.Enabled = true;
                _cancel.Text = "取消";
                _cancel.Enabled = true;
            }
            else if (step == 1)
            {
                _pageProgress.BringToFront();
                _next.Visible = false;
                _cancel.Visible = false;
            }
            else
            {
                _pageDone.BringToFront();
                _next.Visible = true;
                _cancel.Visible = false;
                _next.BringToFront();
                _next.Text = "关闭";
                _next.Enabled = true;
                return;
            }

            // Dock-filled pages must not swallow the shared wizard buttons.
            _next.BringToFront();
            _cancel.BringToFront();
        }

        private void OnBrowse(object sender, EventArgs e)
        {
            try
            {
                using (FolderBrowserDialog dlg = new FolderBrowserDialog())
                {
                    dlg.Description = "选择 QQ Star Bot 的安装目录";
                    dlg.SelectedPath = _pathBox.Text;
                    dlg.ShowNewFolderButton = true;
                    if (dlg.ShowDialog(this) == DialogResult.OK)
                    {
                        _pathBox.Text = Path.Combine(dlg.SelectedPath, "QQStarBot");
                    }
                }
            }
            catch (Exception ex)
            {
                MessageBox.Show("选择目录失败：" + ex.Message, Program.AppName,
                    MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
        }

        private void OnCancel(object sender, EventArgs e)
        {
            if (_step == 1)
            {
                return;
            }
            if (_step == 2)
            {
                this.Close();
                return;
            }
            this.Close();
        }

        private void OnNext(object sender, EventArgs e)
        {
            if (_step == 2)
            {
                _lastExitCode = 0;
                this.Close();
                return;
            }
            if (_step == 1)
            {
                return;
            }

            string dir = (_pathBox.Text == null) ? "" : _pathBox.Text.Trim();
            if (dir.Length == 0)
            {
                MessageBox.Show("请填写安装路径。", Program.AppName, MessageBoxButtons.OK,
                    MessageBoxIcon.Warning);
                return;
            }
            try
            {
                dir = Path.GetFullPath(dir);
            }
            catch (Exception ex)
            {
                MessageBox.Show("安装路径无效：" + ex.Message, Program.AppName, MessageBoxButtons.OK,
                    MessageBoxIcon.Warning);
                return;
            }
            if (dir.Length < 4 || dir.IndexOfAny(Path.GetInvalidPathChars()) >= 0)
            {
                MessageBox.Show("安装路径无效：" + dir, Program.AppName, MessageBoxButtons.OK,
                    MessageBoxIcon.Warning);
                return;
            }

            _installDir = dir;
            ShowStep(1);
            Thread worker = new Thread(delegate()
            {
                DoInstall(dir);
            });
            worker.IsBackground = true;
            worker.Start();
        }

        private void DoInstall(string dir)
        {
            try
            {
                long total = PayloadBytes(_self);
                string self = _self;
                Action<long, long, string> progress = delegate(long done, long totalBytes, string name)
                {
                    long span = totalBytes > 0 ? totalBytes : 1;
                    int pct = (int)Math.Min(100, (done * 100) / span);
                    SetProgress(pct, "正在解压：" + name);
                };
                SetProgress(0, "正在准备安装目录...");
                Directory.CreateDirectory(dir);
                PayloadReader.ExtractTo(self, dir, progress, total);

                SetProgress(82, "正在写入安装记录...");
                string home = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "QQStarBot");
                Directory.CreateDirectory(home);
                Installer.WriteInstallJson(dir);

                SetProgress(88, "正在安装卸载程序...");
                string uninstaller = Path.Combine(dir, "uninstall.exe");
                File.Copy(self, uninstaller, true);

                SetProgress(92, "正在创建快捷方式...");
                Shortcuts.CreateAll(dir, true);

                SetProgress(96, "正在注册卸载信息...");
                Installer.RegistryWrite(dir, uninstaller, Path.Combine(dir, "launcher.exe"));

                SetProgress(100, "安装完成。");
                FinishOk(dir);
            }
            catch (Exception ex)
            {
                SilentLog.Write("向导安装失败：" + ex.ToString());
                FinishFail(ex.Message);
            }
        }

        private void FinishOk(string dir)
        {
            if (this.InvokeRequired)
            {
                this.BeginInvoke(new Action<string>(FinishOk), new object[] { dir });
                return;
            }
            _donePath.Text = "安装位置：" + dir;
            if (_runNow != null)
            {
                _runNow.Checked = !string.Equals(
                    Environment.GetEnvironmentVariable("QQSTARBOT_NO_LAUNCH"), "1", StringComparison.Ordinal);
            }
            ShowStep(2);
            SilentLog.Write("向导安装完成：" + dir);
        }

        private void FinishFail(string message)
        {
            if (this.InvokeRequired)
            {
                this.BeginInvoke(new Action<string>(FinishFail), new object[] { message });
                return;
            }
            MessageBox.Show("安装失败：\r\n" + message, Program.AppName,
                MessageBoxButtons.OK, MessageBoxIcon.Error);
            ShowStep(0);
        }

        private long PayloadBytes(string exe)
        {
            return Installer.PayloadBytes(exe);
        }

        private void SetProgress(int pct, string text)
        {
            if (this.InvokeRequired)
            {
                this.BeginInvoke(new Action<int, string>(SetProgress), new object[] { pct, text });
                return;
            }
            if (pct < 0)
            {
                pct = 0;
            }
            if (pct > 100)
            {
                pct = 100;
            }
            _bar.Value = pct;
            if (text != null)
            {
                _status.Text = text;
            }
        }

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            if (_step == 1)
            {
                e.Cancel = true;
                return;
            }
            base.OnFormClosing(e);
            if (_step == 2 && _runNow != null && _runNow.Checked && _installDir != null)
            {
                try
                {
                    string launcher = Path.Combine(_installDir, "launcher.exe");
                    if (File.Exists(launcher))
                    {
                        System.Diagnostics.ProcessStartInfo psi = new System.Diagnostics.ProcessStartInfo();
                        psi.FileName = launcher;
                        psi.WorkingDirectory = _installDir;
                        psi.UseShellExecute = true;
                        System.Diagnostics.Process.Start(psi);
                    }
                }
                catch (Exception ex)
                {
                    SilentLog.Write("启动失败：" + ex.Message);
                    MessageBox.Show("启动 QQ Star Bot 失败：" + ex.Message, Program.AppName,
                        MessageBoxButtons.OK, MessageBoxIcon.Warning);
                }
            }
        }
    }
}
