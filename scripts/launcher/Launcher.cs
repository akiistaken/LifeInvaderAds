// LifeInvader Ads desktop launcher: loading screen + system tray.
// Compiled by scripts/launcher/build.ps1 with the C# compiler built into Windows
// (.NET Framework 4.x), so it must stay within C# 5 syntax.
using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;

[assembly: AssemblyTitle("LifeInvader Ads")]
[assembly: AssemblyProduct("LifeInvader Ads")]
[assembly: AssemblyDescription("LifeInvader Ads launcher")]
[assembly: AssemblyVersion("1.0.0.0")]
[assembly: AssemblyFileVersion("1.0.0.0")]

namespace LifeInvader
{
    static class Program
    {
        public const string AppUrl = "http://localhost:3000";
        const string MutexName = "Local\\LifeInvaderAds.Launcher";
        public const string ActivateEventName = "Local\\LifeInvaderAds.Activate";

        [STAThread]
        static void Main()
        {
            bool created;
            using (var mutex = new Mutex(true, MutexName, out created))
            {
                if (!created)
                {
                    // Already running: ask that instance to open the app (or show its progress).
                    try { using (var evt = EventWaitHandle.OpenExisting(ActivateEventName)) evt.Set(); }
                    catch { Util.OpenUrl(AppUrl); }
                    return;
                }
                // Stay out of the game's way.
                try { Process.GetCurrentProcess().PriorityClass = ProcessPriorityClass.BelowNormal; } catch { }
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                Application.SetUnhandledExceptionMode(UnhandledExceptionMode.CatchException);
                Application.ThreadException += delegate(object s, ThreadExceptionEventArgs e)
                {
                    MessageBox.Show("Something went wrong in the LifeInvader launcher:\n\n" + e.Exception.Message,
                        "LifeInvader Ads", MessageBoxButtons.OK, MessageBoxIcon.Error);
                };
                using (var activate = new EventWaitHandle(false, EventResetMode.AutoReset, ActivateEventName))
                {
                    Application.Run(new TrayApp(activate));
                }
                GC.KeepAlive(mutex);
            }
        }
    }

    static class Util
    {
        public static void OpenUrl(string url)
        {
            try { Process.Start(new ProcessStartInfo(url) { UseShellExecute = true }); } catch { }
        }

        public static void OpenFile(string path)
        {
            try { Process.Start(new ProcessStartInfo(path) { UseShellExecute = true }); }
            catch
            {
                try { Process.Start("notepad.exe", "\"" + path + "\""); } catch { }
            }
        }

        public static Stream Resource(string name)
        {
            return Assembly.GetExecutingAssembly().GetManifestResourceStream("LifeInvader." + name);
        }

        public static Icon LoadIcon(Size size)
        {
            using (var s = Resource("app.ico"))
            {
                if (s == null) return (Icon)SystemIcons.Application.Clone();
                return new Icon(s, size);
            }
        }

        public static Bitmap LoadLogo()
        {
            using (var s = Resource("icon.png"))
            {
                if (s == null) return null;
                using (var img = Image.FromStream(s)) return new Bitmap(img);
            }
        }

        public static GraphicsPath RoundRect(RectangleF r, float radius)
        {
            var p = new GraphicsPath();
            float d = Math.Min(radius * 2, Math.Min(r.Width, r.Height));
            if (d <= 0.5f) { p.AddRectangle(r); return p; }
            p.AddArc(r.X, r.Y, d, d, 180, 90);
            p.AddArc(r.Right - d, r.Y, d, d, 270, 90);
            p.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
            p.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
            p.CloseFigure();
            return p;
        }
    }

    static class Theme
    {
        public static readonly Color Background = Color.FromArgb(23, 15, 18);     // neutral-950
        public static readonly Color Surface = Color.FromArgb(36, 25, 30);        // neutral-900
        public static readonly Color Border = Color.FromArgb(56, 42, 48);         // neutral-800
        public static readonly Color BorderHover = Color.FromArgb(80, 63, 70);    // neutral-700
        public static readonly Color Text = Color.FromArgb(250, 248, 248);        // neutral-50
        public static readonly Color TextSoft = Color.FromArgb(230, 221, 224);    // neutral-200
        public static readonly Color TextMuted = Color.FromArgb(155, 121, 133);   // neutral-400
        public static readonly Color TextFaint = Color.FromArgb(102, 83, 90);     // neutral-600
        public static readonly Color Brand = Color.FromArgb(168, 17, 45);         // brand-500
        public static readonly Color BrandLight = Color.FromArgb(201, 42, 66);    // brand-400
        public static readonly Color BrandGlow = Color.FromArgb(42, 5, 16);       // brand-950
        public static readonly Color ErrorText = Color.FromArgb(255, 129, 150);
        public static readonly Color Ok = Color.FromArgb(74, 222, 128);
        public static readonly Color Busy = Color.FromArgb(245, 181, 74);
        public static readonly Color Bad = Color.FromArgb(248, 113, 113);
    }

    // ------------------------------------------------------------------ logging

    sealed class Logger : IDisposable
    {
        readonly object gate = new object();
        StreamWriter writer;
        public readonly string FilePath;

        public Logger(string dir)
        {
            FilePath = Path.Combine(dir, "launcher.log");
            try
            {
                Directory.CreateDirectory(dir);
                if (File.Exists(FilePath)) File.Copy(FilePath, Path.Combine(dir, "launcher.previous.log"), true);
                var stream = new FileStream(FilePath, FileMode.Create, FileAccess.Write, FileShare.ReadWrite | FileShare.Delete);
                writer = new StreamWriter(stream, new UTF8Encoding(false));
                writer.AutoFlush = true;
            }
            catch { writer = null; }
            Write("=== LifeInvader Ads launcher started " + DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + " ===");
        }

        public void Write(string line)
        {
            lock (gate)
            {
                if (writer == null) return;
                try { writer.WriteLine("[" + DateTime.Now.ToString("HH:mm:ss") + "] " + line); } catch { }
            }
        }

        public void Dispose()
        {
            lock (gate)
            {
                if (writer != null) { try { writer.Dispose(); } catch { } writer = null; }
            }
        }
    }

    // ------------------------------------------------------- job object (kill-on-close)

    static class Job
    {
        [StructLayout(LayoutKind.Sequential)]
        struct BasicLimits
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
        struct IoCounters
        {
            public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount;
            public ulong ReadTransferCount, WriteTransferCount, OtherTransferCount;
        }

        [StructLayout(LayoutKind.Sequential)]
        struct ExtendedLimits
        {
            public BasicLimits Basic;
            public IoCounters Io;
            public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
        }

        const int JobObjectExtendedLimitInformation = 9;
        const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
        static extern IntPtr CreateJobObject(IntPtr attributes, string name);
        [DllImport("kernel32.dll")]
        static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref ExtendedLimits info, uint length);
        [DllImport("kernel32.dll")]
        static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
        [DllImport("kernel32.dll")]
        static extern bool TerminateJobObject(IntPtr job, uint exitCode);
        [DllImport("kernel32.dll")]
        static extern bool CloseHandle(IntPtr handle);

        // When the last handle closes (including if the launcher crashes or is
        // killed), Windows terminates every process in the job.
        public static IntPtr Create()
        {
            IntPtr job = CreateJobObject(IntPtr.Zero, null);
            if (job == IntPtr.Zero) return job;
            var info = new ExtendedLimits();
            info.Basic.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, ref info, (uint)Marshal.SizeOf(typeof(ExtendedLimits))))
            {
                CloseHandle(job);
                return IntPtr.Zero;
            }
            return job;
        }

        public static bool Assign(IntPtr job, IntPtr process) { return AssignProcessToJobObject(job, process); }
        public static void Terminate(IntPtr job) { TerminateJobObject(job, 1); }
        public static void Close(IntPtr job) { CloseHandle(job); }
    }

    // ------------------------------------------------------------- node host

    sealed class ServerHost : IDisposable
    {
        static readonly Regex Ansi = new Regex(@"\x1B\[[0-9;?]*[ -/]*[@-~]", RegexOptions.Compiled);
        readonly string nodePath, script, workDir;
        readonly Logger log;
        readonly ManualResetEvent outDone = new ManualResetEvent(false);
        readonly ManualResetEvent errDone = new ManualResetEvent(false);
        Process proc;
        IntPtr job = IntPtr.Zero;

        public event Action<string> LineReceived;
        public event Action<int> Exited;

        public ServerHost(string nodePath, string script, string workDir, Logger log)
        {
            this.nodePath = nodePath;
            this.script = script;
            this.workDir = workDir;
            this.log = log;
        }

        public static string FindNode()
        {
            string path = Environment.GetEnvironmentVariable("PATH") ?? "";
            foreach (string raw in path.Split(';'))
            {
                string dir = raw.Trim().Trim('"');
                if (dir.Length == 0) continue;
                try
                {
                    string candidate = Path.Combine(Environment.ExpandEnvironmentVariables(dir), "node.exe");
                    if (File.Exists(candidate)) return candidate;
                }
                catch { }
            }
            string[] fallbacks = {
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "nodejs\\node.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs\\nodejs\\node.exe"),
            };
            foreach (string f in fallbacks) if (File.Exists(f)) return f;
            return null;
        }

        public void Start()
        {
            var psi = new ProcessStartInfo(nodePath, "\"" + script + "\" --managed");
            psi.WorkingDirectory = workDir;
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.RedirectStandardInput = true;
            psi.RedirectStandardOutput = true;
            psi.RedirectStandardError = true;
            psi.StandardOutputEncoding = Encoding.UTF8;
            psi.StandardErrorEncoding = Encoding.UTF8;
            psi.EnvironmentVariables["NO_COLOR"] = "1";

            proc = new Process();
            proc.StartInfo = psi;
            proc.EnableRaisingEvents = true;
            proc.OutputDataReceived += delegate(object s, DataReceivedEventArgs e)
            {
                if (e.Data == null) { outDone.Set(); return; }
                HandleLine(e.Data, false);
            };
            proc.ErrorDataReceived += delegate(object s, DataReceivedEventArgs e)
            {
                if (e.Data == null) { errDone.Set(); return; }
                HandleLine(e.Data, true);
            };
            var started = proc;
            proc.Exited += delegate
            {
                ThreadPool.QueueUserWorkItem(delegate
                {
                    try
                    {
                        // Let the last lines (e.g. the error message) arrive first.
                        WaitHandle.WaitAll(new WaitHandle[] { outDone, errDone }, 1500);
                        int code = -1;
                        try { code = started.ExitCode; } catch { }
                        log.Write("Launcher: server process exited (" + code + ").");
                        var handler = Exited;
                        if (handler != null) handler(code);
                    }
                    catch { }
                });
            };

            log.Write("Launcher: starting " + nodePath + " " + psi.Arguments);
            proc.Start();
            job = Job.Create();
            if (job != IntPtr.Zero && !Job.Assign(job, proc.Handle))
            {
                Job.Close(job);
                job = IntPtr.Zero;
                log.Write("Launcher: could not attach the job object; falling back to taskkill on exit.");
            }
            proc.BeginOutputReadLine();
            proc.BeginErrorReadLine();
        }

        void HandleLine(string raw, bool isError)
        {
            string line = Ansi.Replace(raw, "").TrimEnd();
            if (line.Trim().Length == 0) return;
            if (!line.StartsWith("@@")) log.Write((isError ? "! " : "") + line);
            var handler = LineReceived;
            if (handler != null) handler(line);
        }

        // Ask start-local.cjs to stop its servers, then make sure nothing is left behind.
        public void Stop()
        {
            if (proc == null) return;
            bool exited = false;
            try
            {
                exited = proc.HasExited;
                if (!exited)
                {
                    try { proc.StandardInput.WriteLine("stop"); proc.StandardInput.Close(); } catch { }
                    exited = proc.WaitForExit(6000);
                    if (!exited) log.Write("Launcher: servers did not stop in time; forcing shutdown.");
                }
            }
            catch { }
            if (job != IntPtr.Zero) Job.Terminate(job);
            else if (!exited)
            {
                try
                {
                    var kill = new ProcessStartInfo("taskkill", "/pid " + proc.Id + " /T /F");
                    kill.CreateNoWindow = true;
                    kill.UseShellExecute = false;
                    using (var p = Process.Start(kill)) p.WaitForExit(5000);
                }
                catch { }
            }
        }

        public void Dispose()
        {
            if (job != IntPtr.Zero) { Job.Close(job); job = IntPtr.Zero; }
            if (proc != null) { try { proc.Dispose(); } catch { } proc = null; }
        }
    }

    // ------------------------------------------------------------ UI controls

    sealed class FlatButton : Control
    {
        public bool Primary;
        public bool MinimizeGlyph;
        bool hover, pressed;

        public FlatButton()
        {
            SetStyle(ControlStyles.UserPaint | ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer |
                     ControlStyles.ResizeRedraw | ControlStyles.Selectable, true);
            Cursor = Cursors.Hand;
            TabStop = true;
        }

        protected override void OnMouseEnter(EventArgs e) { hover = true; Invalidate(); base.OnMouseEnter(e); }
        protected override void OnMouseLeave(EventArgs e) { hover = false; pressed = false; Invalidate(); base.OnMouseLeave(e); }
        protected override void OnMouseDown(MouseEventArgs e) { pressed = true; Invalidate(); base.OnMouseDown(e); }
        protected override void OnMouseUp(MouseEventArgs e) { pressed = false; Invalidate(); base.OnMouseUp(e); }
        protected override void OnGotFocus(EventArgs e) { Invalidate(); base.OnGotFocus(e); }
        protected override void OnLostFocus(EventArgs e) { Invalidate(); base.OnLostFocus(e); }

        protected override void OnKeyDown(KeyEventArgs e)
        {
            if (e.KeyCode == Keys.Space || e.KeyCode == Keys.Enter) { OnClick(EventArgs.Empty); e.Handled = true; }
            base.OnKeyDown(e);
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            var g = e.Graphics;
            g.Clear(Parent != null ? Parent.BackColor : Theme.Background);
            g.SmoothingMode = SmoothingMode.AntiAlias;
            var r = new RectangleF(0.5f, 0.5f, Width - 1.5f, Height - 1.5f);
            Color fill, border, text;
            if (MinimizeGlyph)
            {
                fill = pressed ? Theme.Border : hover ? Theme.Surface : Theme.Background;
                border = fill;
                text = hover ? Theme.Text : Theme.TextMuted;
            }
            else if (Primary)
            {
                fill = pressed ? Theme.Brand : hover ? Theme.BrandLight : Theme.Brand;
                border = Focused ? Theme.ErrorText : fill;
                text = Color.White;
            }
            else
            {
                fill = pressed ? Theme.Border : hover ? Theme.Border : Theme.Surface;
                border = Focused || hover ? Theme.BorderHover : Theme.Border;
                text = Theme.TextSoft;
            }
            using (var path = Util.RoundRect(r, Height * 0.22f))
            using (var b = new SolidBrush(fill))
            using (var p = new Pen(border))
            {
                g.FillPath(b, path);
                g.DrawPath(p, path);
            }
            if (MinimizeGlyph)
            {
                float w = Width * 0.36f;
                using (var p = new Pen(text, Math.Max(1f, Height / 22f)))
                    g.DrawLine(p, (Width - w) / 2f, Height / 2f, (Width + w) / 2f, Height / 2f);
            }
            else
            {
                TextRenderer.DrawText(g, Text, Font, ClientRectangle, text,
                    TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.SingleLine);
            }
        }
    }

    // ------------------------------------------------------------ splash window

    sealed class SplashForm : Form
    {
        enum Mode { Loading, Ready, Error }

        const int W = 420, H = 280;
        readonly float scale;
        readonly Bitmap logo;
        readonly System.Windows.Forms.Timer anim = new System.Windows.Forms.Timer();
        readonly Stopwatch clock = Stopwatch.StartNew();
        readonly Font titleFont, statusFont, detailFont, footerFont, buttonFont;
        readonly FlatButton hideButton, retryButton, secondaryButton, closeButton;
        readonly ToolTip tips = new ToolTip();

        Mode mode = Mode.Loading;
        string title = "LifeInvader Ads", status = "Starting...", detail = "", message = "";
        string stepKey = "check";
        double stepStarted, sessionStarted;
        float progress, target;
        int fade; // +1 fading in, -1 fading out
        Action afterFadeOut;

        public event EventHandler HideRequested, RetryRequested, SecondaryRequested, CloseRequested;

        [DllImport("user32.dll")] static extern bool ReleaseCapture();
        [DllImport("user32.dll")] static extern IntPtr SendMessage(IntPtr hWnd, int msg, IntPtr wParam, IntPtr lParam);
        [DllImport("dwmapi.dll")] static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int value, int size);

        public SplashForm(Icon icon)
        {
            using (var g = Graphics.FromHwnd(IntPtr.Zero)) scale = Math.Max(1f, g.DpiX / 96f);
            logo = Util.LoadLogo();

            Text = "LifeInvader Ads";
            Icon = icon;
            FormBorderStyle = FormBorderStyle.None;
            StartPosition = FormStartPosition.CenterScreen;
            ShowInTaskbar = true;
            BackColor = Theme.Background;
            DoubleBuffered = true;
            KeyPreview = true;
            ClientSize = new Size(S(W), S(H));

            titleFont = new Font("Segoe UI Semibold", S(18), FontStyle.Regular, GraphicsUnit.Pixel);
            statusFont = new Font("Segoe UI", S(13.5f), FontStyle.Regular, GraphicsUnit.Pixel);
            detailFont = new Font("Segoe UI", S(11.5f), FontStyle.Regular, GraphicsUnit.Pixel);
            footerFont = new Font("Segoe UI", S(11), FontStyle.Regular, GraphicsUnit.Pixel);
            buttonFont = new Font("Segoe UI Semibold", S(12.5f), FontStyle.Regular, GraphicsUnit.Pixel);

            hideButton = new FlatButton { MinimizeGlyph = true, Bounds = R(W - 42, 10, 30, 26), TabStop = false };
            hideButton.Click += delegate { Raise(HideRequested); };
            tips.SetToolTip(hideButton, "Hide to tray (keeps starting in the background)");

            retryButton = MakeButton("Retry", true);
            secondaryButton = MakeButton("View Logs", false);
            closeButton = MakeButton("Close", false);
            retryButton.Click += delegate { Raise(RetryRequested); };
            secondaryButton.Click += delegate { Raise(SecondaryRequested); };
            closeButton.Click += delegate { Raise(CloseRequested); };
            Controls.AddRange(new Control[] { hideButton, retryButton, secondaryButton, closeButton });

            anim.Interval = 33;
            anim.Tick += delegate { Tick(); };
            ResetLoading();
        }

        FlatButton MakeButton(string text, bool primary)
        {
            var b = new FlatButton { Text = text, Primary = primary, Font = buttonFont, Visible = false };
            return b;
        }

        int S(float v) { return (int)Math.Round(v * scale); }
        Rectangle R(float x, float y, float w, float h) { return new Rectangle(S(x), S(y), S(w), S(h)); }
        double Now { get { return clock.Elapsed.TotalSeconds; } }
        void Raise(EventHandler h) { if (h != null) h(this, EventArgs.Empty); }

        protected override CreateParams CreateParams
        {
            get
            {
                var cp = base.CreateParams;
                cp.ClassStyle |= 0x20000; // CS_DROPSHADOW
                return cp;
            }
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            try { int round = 2; DwmSetWindowAttribute(Handle, 33, ref round, 4); } catch { } // Windows 11 rounded corners
        }

        protected override void OnVisibleChanged(EventArgs e)
        {
            base.OnVisibleChanged(e);
            anim.Enabled = Visible; // no repaints while hidden in the tray
        }

        protected override void OnMouseDown(MouseEventArgs e)
        {
            base.OnMouseDown(e);
            if (e.Button == MouseButtons.Left)
            {
                ReleaseCapture();
                SendMessage(Handle, 0xA1, (IntPtr)2, IntPtr.Zero); // drag window
            }
        }

        protected override void OnKeyDown(KeyEventArgs e)
        {
            base.OnKeyDown(e);
            if (e.KeyCode == Keys.Escape) { e.Handled = true; Raise(mode == Mode.Error ? CloseRequested : HideRequested); }
            else if (e.KeyCode == Keys.Enter && mode == Mode.Error && !secondaryButton.Focused && !closeButton.Focused)
            { e.Handled = true; Raise(RetryRequested); }
        }

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            if (e.CloseReason == CloseReason.UserClosing)
            {
                e.Cancel = true;
                Raise(mode == Mode.Error ? CloseRequested : HideRequested);
                return;
            }
            base.OnFormClosing(e);
        }

        // ---- state changes

        public bool IsError { get { return mode == Mode.Error; } }

        public void ResetLoading()
        {
            mode = Mode.Loading;
            title = "LifeInvader Ads";
            status = "Starting...";
            detail = "";
            stepKey = "check";
            stepStarted = sessionStarted = Now;
            progress = 0f;
            target = 0.04f;
            afterFadeOut = null;
            if (fade < 0) { fade = 0; Opacity = 1; }
            LayoutButtons();
            Invalidate();
        }

        public void SetStep(string key, string text)
        {
            if (mode != Mode.Loading) return;
            if (key != stepKey) { stepKey = key; stepStarted = Now; }
            status = text;
            detail = "";
            Invalidate();
        }

        public void SetDetail(string text)
        {
            if (mode != Mode.Loading) return;
            detail = text.Trim();
            if (detail.Length > 160) detail = detail.Substring(0, 160);
        }

        public void ShowReady(string text)
        {
            mode = Mode.Ready;
            status = text;
            detail = "";
            target = 1f;
            LayoutButtons();
            Invalidate();
        }

        public void ShowError(string text, string secondaryLabel)
        {
            mode = Mode.Error;
            title = "Couldn't start LifeInvader";
            message = text;
            secondaryButton.Text = secondaryLabel;
            LayoutButtons();
            Invalidate();
            retryButton.Focus();
        }

        void LayoutButtons()
        {
            bool err = mode == Mode.Error;
            hideButton.Visible = !err;
            retryButton.Visible = secondaryButton.Visible = closeButton.Visible = err;
            if (!err) return;
            int bw = 112, cw = 88, gap = 10, bh = 34;
            int total = bw * 2 + cw + gap * 2;
            float x = (W - total) / 2f, y = H - 58;
            retryButton.Bounds = R(x, y, bw, bh);
            secondaryButton.Bounds = R(x + bw + gap, y, bw, bh);
            closeButton.Bounds = R(x + bw * 2 + gap * 2, y, cw, bh);
        }

        // ---- show / hide with a short fade

        public void Present()
        {
            if (!Visible)
            {
                Opacity = 0;
                fade = 1;
                Show();
            }
            else if (fade < 0) { fade = 1; afterFadeOut = null; }
            if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
            Activate();
            BringToFront();
        }

        public void FadeOut(Action done)
        {
            if (!Visible) { if (done != null) done(); return; }
            afterFadeOut = done;
            fade = -1;
        }

        void Tick()
        {
            if (mode == Mode.Loading) target = TargetFor(stepKey, Now - stepStarted);
            progress += (target - progress) * 0.12f;
            if (Math.Abs(target - progress) < 0.002f) progress = target;

            if (fade > 0)
            {
                Opacity = Math.Min(1.0, Opacity + 0.2);
                if (Opacity >= 1.0) fade = 0;
            }
            else if (fade < 0)
            {
                Opacity = Math.Max(0.0, Opacity - 0.14);
                if (Opacity <= 0.0)
                {
                    fade = 0;
                    Hide();
                    Opacity = 1;
                    var done = afterFadeOut;
                    afterFadeOut = null;
                    if (done != null) done();
                }
            }
            Invalidate();
        }

        // Real steps drive the bar; long steps creep forward so it never looks frozen.
        static float TargetFor(string key, double t)
        {
            switch (key)
            {
                case "install": return 0.12f + 0.20f * (float)(1 - Math.Exp(-t / 60));
                case "build": return 0.34f + 0.42f * (float)(1 - Math.Exp(-t / 45));
                case "start": return 0.80f + 0.15f * (float)(1 - Math.Exp(-t / 4));
                default: return 0.04f + 0.06f * (float)(1 - Math.Exp(-t / 2));
            }
        }

        static string StepLabel(string key)
        {
            switch (key)
            {
                case "install": return "Step 2 of 4";
                case "build": return "Step 3 of 4";
                case "start": return "Step 4 of 4";
                default: return "Step 1 of 4";
            }
        }

        // ---- painting

        protected override void OnPaint(PaintEventArgs e)
        {
            var g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.InterpolationMode = InterpolationMode.HighQualityBicubic;
            g.PixelOffsetMode = PixelOffsetMode.HighQuality;

            // Background: soft brand glow at the top fading into the app's dark neutral.
            var glowRect = new Rectangle(0, 0, ClientSize.Width, S(150));
            using (var glow = new LinearGradientBrush(glowRect, mode == Mode.Error ? Color.FromArgb(58, 8, 22) : Theme.BrandGlow, Theme.Background, 90f))
                g.FillRectangle(glow, glowRect);
            using (var border = new Pen(Theme.Border))
                g.DrawRectangle(border, 0, 0, ClientSize.Width - 1, ClientSize.Height - 1);

            int iconSize = S(60);
            if (logo != null)
                g.DrawImage(logo, new Rectangle((ClientSize.Width - iconSize) / 2, S(30), iconSize, iconSize));

            var center = TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.SingleLine |
                         TextFormatFlags.EndEllipsis | TextFormatFlags.NoPrefix;
            TextRenderer.DrawText(g, title, titleFont, R(16, 100, W - 32, 28),
                mode == Mode.Error ? Theme.ErrorText : Theme.Text, center);

            if (mode == Mode.Error)
            {
                TextRenderer.DrawText(g, message, statusFont, R(32, 134, W - 64, 76), Theme.TextSoft,
                    TextFormatFlags.HorizontalCenter | TextFormatFlags.WordBreak | TextFormatFlags.EndEllipsis | TextFormatFlags.NoPrefix);
                return;
            }

            TextRenderer.DrawText(g, status, statusFont, R(32, 134, W - 64, 24),
                mode == Mode.Ready ? Theme.Ok : Theme.TextSoft, center);

            // Progress bar with a moving sheen.
            var track = new RectangleF(S(48), S(174), ClientSize.Width - S(96), S(6));
            using (var path = Util.RoundRect(track, track.Height / 2))
            using (var b = new SolidBrush(Theme.Border))
                g.FillPath(b, path);
            float fillWidth = Math.Max(track.Height, track.Width * Math.Min(1f, progress));
            var fill = new RectangleF(track.X, track.Y, fillWidth, track.Height);
            using (var path = Util.RoundRect(fill, track.Height / 2))
            {
                using (var b = new LinearGradientBrush(new RectangleF(track.X - 1, track.Y, track.Width + 2, track.Height), Theme.Brand, Theme.BrandLight, 0f))
                    g.FillPath(b, path);
                if (mode == Mode.Loading)
                {
                    float band = S(70);
                    float phase = (float)((Now % 1.6) / 1.6);
                    float x = fill.X - band + (fill.Width + band) * phase;
                    var bandRect = new RectangleF(x, fill.Y, band, fill.Height);
                    using (var sheen = new LinearGradientBrush(new RectangleF(x - 1, fill.Y, band + 2, fill.Height), Color.Transparent, Color.Transparent, 0f))
                    {
                        var blend = new ColorBlend(3);
                        blend.Colors = new[] { Color.FromArgb(0, 255, 255, 255), Color.FromArgb(90, 255, 255, 255), Color.FromArgb(0, 255, 255, 255) };
                        blend.Positions = new[] { 0f, 0.5f, 1f };
                        sheen.InterpolationColors = blend;
                        var clip = g.Clip;
                        g.SetClip(path);
                        g.FillRectangle(sheen, bandRect);
                        g.Clip = clip;
                    }
                }
            }

            TextRenderer.DrawText(g, detail, detailFont, R(32, 190, W - 64, 20), Theme.TextMuted, center);

            // Footer.
            var footer = R(20, H - 34, W - 40, 20);
            var left = TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.SingleLine | TextFormatFlags.NoPrefix;
            var right = TextFormatFlags.Right | TextFormatFlags.VerticalCenter | TextFormatFlags.SingleLine | TextFormatFlags.NoPrefix;
            string hint = mode == Mode.Ready ? "Find it any time in the system tray" : StepLabel(stepKey) + "  \u2022  Runs quietly in your system tray";
            TextRenderer.DrawText(g, hint, footerFont, footer, Theme.TextFaint, left);
            var elapsed = TimeSpan.FromSeconds(Now - sessionStarted);
            TextRenderer.DrawText(g, ((int)elapsed.TotalMinutes) + ":" + elapsed.Seconds.ToString("00"), footerFont, footer, Theme.TextFaint, right);
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                anim.Dispose();
                tips.Dispose();
                if (logo != null) logo.Dispose();
                titleFont.Dispose(); statusFont.Dispose(); detailFont.Dispose(); footerFont.Dispose(); buttonFont.Dispose();
            }
            base.Dispose(disposing);
        }
    }

    // ------------------------------------------------------------ tray menu theme

    sealed class DarkColors : ProfessionalColorTable
    {
        public override Color ToolStripDropDownBackground { get { return Theme.Surface; } }
        public override Color ImageMarginGradientBegin { get { return Theme.Surface; } }
        public override Color ImageMarginGradientMiddle { get { return Theme.Surface; } }
        public override Color ImageMarginGradientEnd { get { return Theme.Surface; } }
        public override Color MenuBorder { get { return Theme.Border; } }
        public override Color MenuItemBorder { get { return Theme.BorderHover; } }
        public override Color MenuItemSelected { get { return Theme.Border; } }
        public override Color MenuItemSelectedGradientBegin { get { return Theme.Border; } }
        public override Color MenuItemSelectedGradientEnd { get { return Theme.Border; } }
        public override Color SeparatorDark { get { return Theme.Border; } }
        public override Color SeparatorLight { get { return Theme.Surface; } }
    }

    sealed class DarkRenderer : ToolStripProfessionalRenderer
    {
        public DarkRenderer() : base(new DarkColors()) { RoundedEdges = false; }

        protected override void OnRenderMenuItemBackground(ToolStripItemRenderEventArgs e)
        {
            if (e.Item.Tag is Color) return; // status line is informational
            base.OnRenderMenuItemBackground(e);
        }

        protected override void OnRenderItemText(ToolStripItemTextRenderEventArgs e)
        {
            if (e.Item.Tag is Color)
            {
                TextRenderer.DrawText(e.Graphics, e.Text, e.TextFont, e.TextRectangle, (Color)e.Item.Tag, e.TextFormat);
                return;
            }
            e.TextColor = e.Item.Enabled ? Theme.Text : Theme.TextFaint;
            base.OnRenderItemText(e);
        }
    }

    // ------------------------------------------------------------ app controller

    sealed class TrayApp : ApplicationContext
    {
        enum State { Starting, Running, Stopped, Failed, External, Exiting }

        readonly string root;
        readonly Logger log;
        readonly Control ui = new Control();
        readonly RegisteredWaitHandle activateWait;
        readonly Icon trayIcon, windowIcon;
        readonly NotifyIcon tray = new NotifyIcon();
        readonly ContextMenuStrip menu = new ContextMenuStrip();
        readonly ToolStripMenuItem openItem, statusItem, restartItem, logsItem, quitItem;
        readonly SplashForm splash;

        ServerHost host;
        State state;
        string lastError;
        bool nodeMissing, trayHintShown;

        public TrayApp(EventWaitHandle activate)
        {
            root = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');
            log = new Logger(Path.Combine(root, "logs"));
            ui.CreateControl();
            IntPtr forceHandle = ui.Handle;

            trayIcon = Util.LoadIcon(SystemInformation.SmallIconSize);
            windowIcon = Util.LoadIcon(new Size(32, 32));

            openItem = new ToolStripMenuItem("Open LifeInvader Ads", null, delegate { Open(); });
            openItem.Font = new Font(menu.Font, FontStyle.Bold);
            statusItem = new ToolStripMenuItem("Starting...") { Enabled = false };
            restartItem = new ToolStripMenuItem("Restart Servers", null, delegate { Restart(); });
            logsItem = new ToolStripMenuItem("View Logs", null, delegate { Util.OpenFile(log.FilePath); });
            quitItem = new ToolStripMenuItem("Quit", null, delegate { Quit(); });
            menu.Renderer = new DarkRenderer();
            menu.ShowImageMargin = false;
            menu.Items.AddRange(new ToolStripItem[] {
                openItem, statusItem, new ToolStripSeparator(), restartItem, logsItem, new ToolStripSeparator(), quitItem });

            tray.Icon = trayIcon;
            tray.Text = "LifeInvader Ads";
            tray.ContextMenuStrip = menu;
            tray.MouseClick += delegate(object s, MouseEventArgs e) { if (e.Button == MouseButtons.Left) Open(); };
            tray.BalloonTipClicked += delegate { Open(); };
            tray.Visible = true;

            splash = new SplashForm(windowIcon);
            splash.HideRequested += delegate { HideSplash(); };
            splash.RetryRequested += delegate { Restart(); };
            splash.CloseRequested += delegate { Quit(); };
            splash.SecondaryRequested += delegate
            {
                if (nodeMissing) Util.OpenUrl("https://nodejs.org/");
                else Util.OpenFile(log.FilePath);
            };

            activateWait = ThreadPool.RegisterWaitForSingleObject(activate,
                delegate { Post(Open); }, null, Timeout.Infinite, false);

            Start();
        }

        void Post(Action action)
        {
            try
            {
                if (!ui.IsDisposed) ui.BeginInvoke((MethodInvoker)delegate { action(); });
            }
            catch (InvalidOperationException) { } // includes ObjectDisposedException
        }

        static void After(int ms, Action action)
        {
            var t = new System.Windows.Forms.Timer { Interval = ms };
            t.Tick += delegate { t.Stop(); t.Dispose(); action(); };
            t.Start();
        }

        // ---- lifecycle

        void Start()
        {
            state = State.Starting;
            lastError = null;
            nodeMissing = false;
            splash.ResetLoading();
            splash.Present();
            UpdateTray();

            string script = Path.Combine(root, "scripts", "start-local.cjs");
            if (!File.Exists(script))
            {
                Fail("Couldn't find scripts\\start-local.cjs. Keep LifeInvader.exe in the LifeInvader Ads folder.");
                return;
            }
            string node = ServerHost.FindNode();
            if (node == null)
            {
                nodeMissing = true;
                Fail("Node.js 24.14 or newer is required. Install it from nodejs.org, then click Retry.");
                return;
            }

            var h = new ServerHost(node, script, root, log);
            h.LineReceived += delegate(string line) { Post(delegate { if (h == host) OnLine(line); }); };
            h.Exited += delegate(int code) { Post(delegate { if (h == host) OnExited(code); }); };
            host = h;
            try { h.Start(); }
            catch (Exception ex)
            {
                host = null;
                h.Dispose();
                Fail("Couldn't start Node.js: " + ex.Message);
            }
        }

        void OnLine(string line)
        {
            if (!line.StartsWith("@@")) { splash.SetDetail(line); return; }
            string[] parts = line.Substring(2).Split('|');
            switch (parts[0])
            {
                case "STATUS":
                    if (parts.Length >= 3) splash.SetStep(parts[1], parts[2]);
                    break;
                case "READY":
                    OnReady();
                    break;
                case "EXTERNAL":
                    state = State.External;
                    log.Write("Launcher: servers already running; opening the browser.");
                    splash.ShowReady("Already running \u2014 opening your browser...");
                    splash.Present();
                    After(900, delegate { Util.OpenUrl(Program.AppUrl); splash.FadeOut(Quit); });
                    break;
                case "ERROR":
                    if (parts.Length >= 2) lastError = parts[1];
                    break;
            }
        }

        void OnReady()
        {
            state = State.Running;
            UpdateTray();
            if (splash.Visible)
            {
                splash.ShowReady("Ready! Opening LifeInvader...");
                After(650, delegate
                {
                    if (state != State.Running) return;
                    splash.FadeOut(delegate { Util.OpenUrl(Program.AppUrl); ShowTrayHint(); });
                });
            }
            else
            {
                Util.OpenUrl(Program.AppUrl);
                ShowTrayHint();
            }
        }

        void ShowTrayHint()
        {
            if (trayHintShown) return;
            trayHintShown = true;
            tray.ShowBalloonTip(4000, "LifeInvader Ads is running",
                "It lives here in the system tray. Right-click the icon for options.", ToolTipIcon.Info);
        }

        void OnExited(int code)
        {
            if (state == State.Exiting || state == State.External) return;
            string msg = lastError ?? ("The app stopped unexpectedly (exit code " + code + ").");
            var h = host;
            host = null;
            if (h != null) { h.Stop(); h.Dispose(); }
            if (state == State.Starting) { Fail(msg); return; }
            state = State.Stopped;
            lastError = msg;
            UpdateTray();
            splash.ShowError(msg, "View Logs");
            tray.ShowBalloonTip(6000, "LifeInvader Ads stopped", msg + " Click for options.", ToolTipIcon.Error);
        }

        void Fail(string msg)
        {
            state = State.Failed;
            lastError = msg;
            log.Write("ERROR: " + msg);
            splash.ShowError(msg, nodeMissing ? "Get Node.js" : "View Logs");
            splash.Present();
            UpdateTray();
        }

        void StopHost()
        {
            var h = host;
            host = null;
            if (h == null) return;
            Cursor.Current = Cursors.WaitCursor;
            h.Stop();
            h.Dispose();
            Cursor.Current = Cursors.Default;
        }

        void Open()
        {
            switch (state)
            {
                case State.Running: Util.OpenUrl(Program.AppUrl); break;
                case State.Exiting: break;
                default: splash.Present(); break; // progress or error details
            }
        }

        void HideSplash()
        {
            splash.FadeOut(null);
            if (state == State.Starting)
                tray.ShowBalloonTip(3000, "Still starting in the background",
                    "LifeInvader Ads will open in your browser when it's ready.", ToolTipIcon.Info);
        }

        void Restart()
        {
            if (state == State.Exiting) return;
            log.Write("Launcher: restarting servers.");
            state = State.Exiting; // ignore the exit of the old process
            statusItem.Text = "\u25CF Restarting...";
            statusItem.Tag = Theme.Busy;
            StopHost();
            Start();
        }

        void Quit()
        {
            if (state == State.Exiting && host == null && !tray.Visible) return;
            state = State.Exiting;
            log.Write("Launcher: quitting.");
            tray.Visible = false;
            if (splash.Visible) splash.Hide();
            StopHost();
            ExitThread();
        }

        void UpdateTray()
        {
            string text;
            Color color;
            switch (state)
            {
                case State.Running: text = "Running \u2022 Ports 3000 / 4032"; color = Theme.Ok; break;
                case State.Stopped:
                case State.Failed: text = "Stopped \u2014 click Restart"; color = Theme.Bad; break;
                default: text = "Starting..."; color = Theme.Busy; break;
            }
            statusItem.Text = "\u25CF " + text;
            statusItem.Tag = color;
            restartItem.Text = state == State.Stopped || state == State.Failed ? "Start Servers" : "Restart Servers";
            string tip = "LifeInvader Ads \u2014 " + text;
            tray.Text = tip.Length > 63 ? tip.Substring(0, 63) : tip;
        }

        protected override void ExitThreadCore()
        {
            try { activateWait.Unregister(null); } catch { }
            StopHost();
            tray.Visible = false;
            tray.Dispose();
            menu.Dispose();
            splash.Dispose();
            trayIcon.Dispose();
            windowIcon.Dispose();
            ui.Dispose();
            log.Dispose();
            base.ExitThreadCore();
        }
    }
}
