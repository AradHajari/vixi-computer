// npm run test:overlay [folder]. Only the windows created here are moved, hidden or sent messages.
using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Json = System.Collections.Generic.Dictionary<string,object>;

sealed class Check : Form {
    bool menu;
    protected override bool ShowWithoutActivation { get { return true; } }
    protected override CreateParams CreateParams {
        get {
            var p = base.CreateParams;
            if (menu) p.ClassStyle = 0x20808; // same class as a ToolStripDropDown
            p.ExStyle |= 0x08000000; // WS_EX_NOACTIVATE
            return p;
        }
    }

    [DllImport("user32")] static extern bool SetProcessDpiAwarenessContext(IntPtr dpi);
    [DllImport("user32")] static extern bool ShowWindow(IntPtr h, int how);
    [DllImport("user32")] static extern bool IsIconic(IntPtr h);
    [DllImport("user32")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32")] static extern bool GetWindowDisplayAffinity(IntPtr h, out int affinity);
    [DllImport("user32")] static extern int GetWindowLong(IntPtr h, int index);
    [DllImport("user32")] static extern int GetWindowThreadProcessId(IntPtr h, out int pid);
    [DllImport("user32")] static extern bool PostMessage(IntPtr h, int msg, IntPtr w, IntPtr l);
    [DllImport("user32", CharSet=CharSet.Unicode)] static extern IntPtr FindWindowEx(IntPtr parent, IntPtr after, string cls, string name);
    [DllImport("user32")] static extern bool EnumWindows(Visit visit, IntPtr arg);
    delegate bool Visit(IntPtr h, IntPtr arg);
    [DllImport("dwmapi")] static extern int DwmGetWindowAttribute(IntPtr h, int attr, out int value, int bytes);
    [StructLayout(LayoutKind.Sequential)] struct Rect { public int left, top, right, bottom; }
    [DllImport("dwmapi")] static extern int DwmGetWindowAttribute(IntPtr h, int attr, out Rect value, int bytes);
    [DllImport("dwmapi")] static extern int DwmFlush();
    [DllImport("dwmapi")] static extern int DwmSetWindowAttribute(IntPtr h, int attr, ref int value, int bytes);
    [DllImport("shell32")] static extern int SHQueryUserNotificationState(out int state);
    [DllImport("winmm")] static extern int timeBeginPeriod(int ms);
    [DllImport("winmm")] static extern int timeEndPeriod(int ms);

    [ComImport, Guid("AA509086-5CA9-4C25-8F95-589D3C07B48A")] class Desktops {}
    [ComImport, Guid("A5CD92FF-29BE-454C-8D04-D82879FB3F1B"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface Manager {
        [PreserveSig] int IsHere(IntPtr h, out bool here);
        [PreserveSig] int Desktop(IntPtr h, out Guid id);
        [PreserveSig] int Move(IntPtr h, ref Guid id);
    }

    static readonly JavaScriptSerializer json = new JavaScriptSerializer { MaxJsonLength = 8388608 };
    static readonly Stopwatch clock = Stopwatch.StartNew();
    static readonly ConcurrentQueue<string> events = new ConcurrentQueue<string>();
    static Process overlay, helper;
    static string folder;
    static IntPtr target;
    static string name;
    static int failures;
    static volatile bool done, moving;
    static int motionSamples, missing;
    static int samples, stray, transitions;
    static int frames, outlines, floatingOutlines;
    static bool wants;
    static string action, clicked;
    static int clickedCard;

    static Process Start(string path) {
        return Process.Start(new ProcessStartInfo(path) {
            CreateNoWindow = true, UseShellExecute = false, RedirectStandardInput = true,
            RedirectStandardOutput = true, StandardOutputEncoding = Encoding.UTF8
        });
    }

    static void End(Process p) {
        if (p == null || p.HasExited) return;
        p.StandardInput.Close();
        if (!p.WaitForExit(1500)) p.Kill();
    }

    static void Say(object command) { overlay.StandardInput.WriteLine(json.Serialize(command)); }
    static void Test(string label, bool pass) {
        Console.WriteLine((pass ? "ok " : "FAIL ") + label);
        if (!pass) failures++;
    }

    static void Wait(int ms) {
        long end = clock.ElapsedMilliseconds + ms;
        do {
            Application.DoEvents();
            string line;
            while (events.TryDequeue(out line)) {
                var item = json.Deserialize<Json>(line);
                if (item.ContainsKey("wants")) wants = (bool)item["wants"];
                if (item.ContainsKey("action")) {
                    action = (string)item["action"];
                    clicked = (string)item["view"];
                    clickedCard = (int)item["card"];
                }
            }
            Thread.Sleep(2);
        } while (clock.ElapsedMilliseconds < end);
    }

    static bool OnScreen(IntPtr h) {
        int cloaked;
        return IsWindowVisible(h) && !IsIconic(h) &&
            DwmGetWindowAttribute(h, 14, out cloaked, 4) == 0 && cloaked == 0;
    }

    static IntPtr Panel(string title, string cls=null) {
        var h = IntPtr.Zero;
        int pid;
        while ((h = FindWindowEx(IntPtr.Zero, h, cls, title)) != IntPtr.Zero) {
            GetWindowThreadProcessId(h, out pid);
            if (pid == overlay.Id && OnScreen(h)) return h;
        }
        return IntPtr.Zero;
    }

    static void Watch() {
        while (!done) {
            if (moving) {
                motionSamples++;
                if (Panel(name,"VixiOverlayGlass")==IntPtr.Zero || Panel(name,"VixiOverlayBar")==IntPtr.Zero) missing++;
            }
            // Read the owner on both sides so a transition during sampling cannot count.
            if (!OnScreen(target) && Panel(name) != IntPtr.Zero && !OnScreen(target)) {
                // SW_HIDE clears WS_VISIBLE before DWM presents the change.
                // Also check every visible transition independently in WatchPixels.
                transitions++;
                DwmFlush();
                if (!OnScreen(target) && Panel(name)!=IntPtr.Zero && !OnScreen(target)) stray++;
            }
            samples++;
            Thread.Sleep(2);
        }
    }

    static void MoveAndResize(Check form) {
        var original=form.Bounds;
        moving=true;
        for (int i=0; i<120; i++) {
            var r=original;
            int d=(int)(55*Math.Sin(i*Math.PI/15));
            if (i<60) r.Offset(d,d);
            else r.Inflate(d,d);
            form.Bounds=r;
            Wait(16);
        }
        form.Bounds=original;
        moving=false;
        Test("outline and bar stay visible through moves and resizes ("+missing+" missing in "+
            motionSamples+" samples)",motionSamples>0 && missing==0);
        Wait(250);
    }

    // One screen read contains both the red outline and the blue document.
    // Window flags can change before DWM has presented the transition.
    static void WatchPixels() {
        Rect r;
        if (DwmGetWindowAttribute(target,9,out r,16)!=0) return;
        int y=(r.top+r.bottom)/2;
        using (var line=new Bitmap(24,1))
        using (var g=Graphics.FromImage(line)) {
            while (!done) {
                g.CopyFromScreen(r.left,y,0,0,line.Size);
                frames++;
                if (line.GetPixel(1,0).ToArgb()==Color.FromArgb(239,64,54).ToArgb()) {
                    outlines++;
                    if (line.GetPixel(23,0).ToArgb()!=Color.MidnightBlue.ToArgb()) floatingOutlines++;
                }
                Thread.Sleep(2);
            }
        }
    }

    static Json Look(int pid, IntPtr h, string file, bool panels = true) {
        Json last = new Json();
        for (int i = 0; i < 6; i++) {
            var ask = new Json { {"op","look"}, {"id",i+1}, {"pid",pid}, {"windowId",h.ToInt64()},
                {"ms",1200}, {"px",320}, {"era","1.0"} };
            if (panels) ask["overlay"] = overlay.Id;
            if (last.ContainsKey("hash")) ask["hash"] = last["hash"];
            helper.StandardInput.WriteLine(json.Serialize(ask));
            last = (Json)json.Deserialize<Json>(helper.StandardOutput.ReadLine())["value"];
            if (last.ContainsKey("gone") || last.ContainsKey("locked")) return last;
            if (file=="preview.png" && last.ContainsKey("data")) {
                Rect bounds;
                DwmGetWindowAttribute(h,9,out bounds,16);
                bool sharp=(bool)last["sharp"];
                int width=sharp ? bounds.right-bounds.left : 320;
                using (var stream=new MemoryStream(Convert.FromBase64String((string)last["data"])))
                using (var frame=Image.FromStream(stream)) {
                    Test(sharp ? "full-size sharp picture" : "motion picture fits 320 px",
                        frame.Width==width && frame.Height==(bounds.bottom-bounds.top)*width/(bounds.right-bounds.left));
                }
            }
            if (!last.ContainsKey("data") || !(bool)last["sharp"]) continue;
            if (folder != null) File.WriteAllBytes(Path.Combine(folder,file),Convert.FromBase64String((string)last["data"]));
            break;
        }
        return last;
    }

    static void ContextMenuOf(Check form, Json bare, bool expected) {
        using (var menu=new ContextMenuStrip { AutoClose=false }) {
            menu.Items.Add("Window menu");
            menu.Items.Add("Save a copy");
            menu.Show(form,new Point(50,75));
            Wait(300);
            var frame=Look(Process.GetCurrentProcess().Id,target,expected ? "context.png" : "ambiguous.png",false);
            Test(expected ? "background context menu is included" : "ambiguous context menu is excluded",
                menu.Visible && GetForegroundWindow()!=target && frame.ContainsKey("hash") && bare.ContainsKey("hash")
                && frame["hash"].Equals(bare["hash"])!=expected);
            menu.Close();
        }
    }

    static void Use() {
        Say(new { op="set", windowId=target.ToInt64(), state="active", app="Notebook" });
        Say(new { op="cursor", windowId=target.ToInt64(), cursor=new { action="move",
            at=new { x=190,y=98 }, live=true, label="Open" } });
    }

    static void CheckDesktops() {
        var desktops = (Manager)new Desktops();
        Guid here, other = Guid.Empty;
        desktops.Desktop(target, out here);
        EnumWindows(delegate(IntPtr h, IntPtr unused) {
            Guid id;
            if (desktops.Desktop(h,out id) == 0 && id != here && id != Guid.Empty) other=id;
            return other == Guid.Empty;
        }, IntPtr.Zero);
        if (here == Guid.Empty || other == Guid.Empty || desktops.Move(target,ref other) != 0) {
            Console.WriteLine("skip no second virtual desktop available");
            return;
        }
        try {
            Wait(400);
            Test("no panel on the old desktop", !OnScreen(target) && Panel(name) == IntPtr.Zero);
            Say(new { op="remove", windowId=target.ToInt64() });
            Wait(150);
            Use();
            Wait(400);
            Test("started on another desktop", Panel(name) == IntPtr.Zero);
        } finally {
            desktops.Move(target,ref here);
        }
        Wait(400);
        Test("back on this desktop", OnScreen(target) && Panel(name) != IntPtr.Zero);
    }

    static void Float(int ms, Json picture, string view = "a", bool watched = false, int card = 1) {
        long end = clock.ElapsedMilliseconds + ms;
        while (clock.ElapsedMilliseconds < end) {
            Say(new { op="float", chat="check", id=1, from=1, hasCard=true, isWatched=watched,
                card, isLost=picture==null,
                view, kind="window", title="Quarterly numbers", at=1000, place=1, count=3,
                pid=Process.GetCurrentProcess().Id, windowId=target.ToInt64(), picture=wants ? picture : null });
            Wait(230);
        }
    }

    static void CheckFloat(Json picture) {
        const string title = "Vixi Preview";
        Float(1750,picture);
        Test("no float over a visible window", !wants && Panel(title) == IntPtr.Zero);
        ShowWindow(target,0);
        var before = GetForegroundWindow();
        Float(750,picture);
        Test("no float at once", !wants);
        Float(1600,picture);
        int state;
        SHQueryUserNotificationState(out state);
        if (state >= 1 && state <= 4) {
            Test("no float during presentation (notification state " + state + ")", !wants && Panel(title)==IntPtr.Zero);
            return;
        }
        var panel = Panel(title);
        Test("float after settling", wants && panel != IntPtr.Zero);
        if (panel == IntPtr.Zero) return;
        Test("foreground unchanged", GetForegroundWindow() == before);
        if (Environment.GetEnvironmentVariable("VIXI_COMPUTER_SHARED_FLOAT") != "1") {
            int affinity;
            Test("excluded from screen capture", GetWindowDisplayAffinity(panel,out affinity) && affinity==17);
        } else if (folder != null) Look(overlay.Id,panel,"floating.png");
        IntPtr point = new IntPtr((150 << 16) | 100);
        Say(new { op="interactive", on=false });
        Wait(100);
        PostMessage(panel,0x201,IntPtr.Zero,point);
        PostMessage(panel,0x202,IntPtr.Zero,point);
        Wait(120);
        Test("ignores input during real clicks", (GetWindowLong(panel,-20) & 32)!=0 && action==null);
        Say(new { op="interactive", on=true });
        Float(300,null,"a",false,2);
        PostMessage(panel,0x202,IntPtr.Zero,point);
        Wait(100);
        Test("a release without a press does nothing", action==null);
        PostMessage(panel,0x201,IntPtr.Zero,point);
        PostMessage(panel,0x202,IntPtr.Zero,point);
        Wait(120);
        Test("click opens the card and view still shown", action=="open" && clicked=="a" && clickedCard==1);
        Test("click hides the floating window at once", Panel(title)==IntPtr.Zero);
        Float(2400,picture,"a",false,2);
        Test("shown again after settling", Panel(title)!=IntPtr.Zero);
        Float(2200,null,"b");
        Test("old picture expires", Panel(title)==IntPtr.Zero);
        Float(500,picture,"b");
        Test("new picture shown", Panel(title)!=IntPtr.Zero);
        Float(100,new Json { {"data","invalid"} },"b");
        Test("asks for an unreadable picture again", !wants);
        Float(700,picture,"b");
        Test("retry shown", Panel(title)!=IntPtr.Zero);
        Float(300,picture,"b",true);
        Test("hidden for a visible chat", !wants && Panel(title)==IntPtr.Zero);
        Float(2400,picture);
        Test("visible again", Panel(title)!=IntPtr.Zero);
        Say(new { op="float", chat="check" });
        Wait(150);
        Test("withdrawn at once", Panel(title)==IntPtr.Zero);
        Float(2400,picture);
        Test("reopened", Panel(title)!=IntPtr.Zero);
        Wait(2700);
        Test("hidden after silence", Panel(title)==IntPtr.Zero);
    }

    [STAThread] static int Main(string[] args) {
        SetProcessDpiAwarenessContext(new IntPtr(-4));
        Application.EnableVisualStyles();
        if (args.Length > 1) {
            folder = args[1];
            Directory.CreateDirectory(folder);
        }
        var screen = Array.Find(Screen.AllScreens, s => !s.Primary) ?? Screen.PrimaryScreen;
        using (var form = new Check { Text="Preview check", StartPosition=FormStartPosition.Manual,
            Location=new Point(screen.WorkingArea.Left+80,screen.WorkingArea.Top+70),
            Size=new Size(720,430), BackColor=Color.MidnightBlue }) {
            form.Controls.Add(new Label { Text="Quarterly numbers", ForeColor=Color.White,
                Font=new Font("Segoe UI",22), Location=new Point(22,22), AutoSize=true });
            timeBeginPeriod(1);
            Thread watch=null, pixels=null;
            try {
                overlay=Start(Path.Combine(args[0],"vixi-overlay.exe"));
                overlay.OutputDataReceived += (s,e) => { if (e.Data!=null) events.Enqueue(e.Data); };
                overlay.BeginOutputReadLine();
                helper=Start(Path.Combine(args[0],"vixi-helper.exe"));
                helper.StandardOutput.ReadLine();
                form.Show();
                target=form.Handle;
                name="vixi:"+target.ToInt64();
                watch=new Thread(Watch) { IsBackground=true };
                watch.Start();
                Use();
                Wait(600);
                Test("panels on their window", OnScreen(target) && Panel(name)!=IntPtr.Zero);
                MoveAndResize(form);
                var picture=Look(Process.GetCurrentProcess().Id,target,"preview.png");
                Test("sharp picture", picture.ContainsKey("data") && (bool)picture["sharp"] && picture.ContainsKey("width"));
                // Compare the document alone. The real cursor returns to its resting place during this check.
                var bare=Look(Process.GetCurrentProcess().Id,target,"uncovered.png",false);
                using (var document = new Check { Location=form.Location, Size=form.Size, StartPosition=FormStartPosition.Manual, BackColor=Color.Crimson }) {
                    document.Show();
                    using (var popup = new Check { menu=true, Location=new Point(form.Left+40,form.Top+60),
                        Size=new Size(180,120), StartPosition=FormStartPosition.Manual,
                        FormBorderStyle=FormBorderStyle.None, BackColor=Color.Gold }) {
                        popup.Show(document);
                        Wait(350);
                        var other=Look(Process.GetCurrentProcess().Id,target,"other-menu.png",false);
                        Test("another document's menu is excluded", other.ContainsKey("hash") && other["hash"].Equals(bare["hash"]));
                        popup.Owner = form;
                        Wait(350);
                        var own=Look(Process.GetCurrentProcess().Id,target,"own-menu.png",false);
                        Test("this document's menu is included", own.ContainsKey("hash") && !own["hash"].Equals(bare["hash"]));
                    }
                    Wait(350);
                    var covered=Look(Process.GetCurrentProcess().Id,target,"covered.png",false);
                    Test("another document of this process is excluded", covered.ContainsKey("hash") && covered["hash"].Equals(bare["hash"]));
                    ContextMenuOf(document,bare,false);
                }
                ContextMenuOf(form,bare,true);
                pixels=new Thread(WatchPixels) { IsBackground=true };
                pixels.Start();
                Wait(150);
                CheckDesktops();
                int cloak=1;
                if (DwmSetWindowAttribute(target,13,ref cloak,4)==0) {
                    Wait(350);
                    Test("cloaked", !OnScreen(target) && Panel(name)==IntPtr.Zero);
                    cloak=0;
                    DwmSetWindowAttribute(target,13,ref cloak,4);
                    Wait(350);
                } else Console.WriteLine("skip DWM did not allow explicit cloaking");
                ShowWindow(target,7);
                Wait(350);
                Test("minimized", IsIconic(target) && Panel(name)==IntPtr.Zero);
                ShowWindow(target,4);
                Wait(350);
                Test("restored", OnScreen(target) && Panel(name)!=IntPtr.Zero);
                ShowWindow(target,0);
                Wait(350);
                Test("hidden", !OnScreen(target) && Panel(name)==IntPtr.Zero);
                done=true;
                watch.Join();
                pixels.Join();
                Test("no panel without its window ("+stray+" stray in "+samples+" samples, "+
                    transitions+" transitions rechecked at presentation)",stray==0);
                Test("outline and document on screen together ("+floatingOutlines+" stray in "+frames+
                    " reads, "+outlines+" with outline)",outlines>0 && floatingOutlines==0);
                Say(new { op="remove", windowId=target.ToInt64() });
                ShowWindow(target,4);
                Wait(350);
                CheckFloat(picture);
                Test("wrong process is gone", Look(1,target,"wrong.png").ContainsKey("gone"));
            } finally {
                done=true;
                if (watch!=null) watch.Join();
                if (pixels!=null) pixels.Join();
                End(overlay);
                End(helper);
                timeEndPeriod(1);
            }
        }
        return failures==0 ? 0 : 1;
    }
}
