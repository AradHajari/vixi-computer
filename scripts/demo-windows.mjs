// Records the Windows demos (`sheet` in LibreOffice Calc, `painting` in Krita) with Vixi Computer Use
// running live in the background (zero cursor steal, zero keyboard steal) alongside a concurrent notes writer.
//
//   node scripts/demo-windows.mjs sheet|painting [--out demo-out-win] [--model gemini-helium-high]
//                                 [--seconds 900] [--gif 8]
import { execFileSync, spawn } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import * as net from "node:net";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { runAgent } from "../bench/lib/agent.mjs";

const { values: opt, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    out: { type: "string", default: "demo-out-win" },
    model: { type: "string" },
    seconds: { type: "string", default: "900" },
    gif: { type: "string", default: "8" },
    "stage-x": { type: "string", default: "-1920" },
    "stage-y": { type: "string", default: "148" },
  },
});

const MODELS = {
  sheet: "gpt-6.2-sol",
  painting: "gpt-6.2-sol",
};
const [scene] = positionals;
const model = opt.model ?? MODELS[scene];
const stageX = Number(opt["stage-x"]);
const stageY = Number(opt["stage-y"]);
if (!MODELS[scene]) {
  console.error(
    "usage: node scripts/demo-windows.mjs sheet|painting [--out demo-out-win] [--model ...]",
  );
  process.exit(2);
}

const root = fileURLToPath(new URL("..", import.meta.url));
const demoDir = join(root, "scripts", "demo");
const out = resolve(opt.out, scene);
const desktopOut = join(out, "Desktop");
const vixiHome = join(out, "vixi-home");
const toolsDir = join(out, "tools");
const seconds = Number(opt.seconds);

const SOFFICE_EXE =
  process.env.VIXI_SOFFICE ??
  "C:/Users/hajar/dev/demo-apps/LibreOffice/SourceDir/LibreOffice/program/soffice.exe";
const SOFFICE_COM = SOFFICE_EXE.replace(/soffice\.exe$/i, "soffice.com");
const LO_PYTHON = SOFFICE_EXE.replace(/soffice\.exe$/i, "python.exe");
const KRITA_EXE =
  process.env.VIXI_KRITA ?? "C:/Users/hajar/dev/demo-apps/Krita/krita-x64-5.3.5/bin/krita.exe";
const CSC_EXE = "C:/Windows/Microsoft.NET/Framework64/v4.0.30319/csc.exe";
const CLI_MJS = join(root, "dist", "cli.mjs");

rmSync(out, { recursive: true, force: true });
mkdirSync(desktopOut, { recursive: true });
mkdirSync(join(vixiHome, "bridges"), { recursive: true });
mkdirSync(toolsDir, { recursive: true });

// Link installed cua-driver into isolated demo vixi-home so WinHelperClient + NativeOverlay stay active!
const realDriverDir = join(homedir(), ".vixi-computer", "driver");
if (existsSync(realDriverDir)) {
  symlinkSync(realDriverDir, join(vixiHome, "driver"), "junction");
}

// 1. Compile tiny non-activating WinForms viewer, concurrent notes writer, and window placer
const viewerExe = join(toolsDir, "demo-viewer.exe");
const notesExe = join(toolsDir, "demo-notes.exe");
const placeExe = join(toolsDir, "demo-place.exe");

const viewerCs = join(toolsDir, "demo-viewer.cs");
writeFileSync(
  viewerCs,
  `using System;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Windows.Forms;
class Viewer : Form {
  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr ctx);
  protected override bool ShowWithoutActivation { get { return true; } }
  public Viewer(string title, string imgPath, int x, int y, int w, int h) {
    SetProcessDpiAwarenessContext(new IntPtr(-4));
    Text = title;
    StartPosition = FormStartPosition.Manual;
    Location = new Point(x, y);
    Size = new Size(w, h);
    BackColor = Color.FromArgb(248, 248, 250);
    var pb = new PictureBox {
      Dock = DockStyle.Fill,
      SizeMode = PictureBoxSizeMode.Zoom,
      Image = Image.FromFile(imgPath)
    };
    Controls.Add(pb);
  }
  [STAThread]
  static void Main(string[] a) {
    Application.EnableVisualStyles();
    Application.Run(new Viewer(a[0], a[1], int.Parse(a[2]), int.Parse(a[3]), int.Parse(a[4]), int.Parse(a[5])));
  }
}
`,
);
execFileSync(
  CSC_EXE,
  [
    "/nologo",
    "/target:winexe",
    "/r:System.Windows.Forms.dll",
    "/r:System.Drawing.dll",
    `/out:${viewerExe}`,
    viewerCs,
  ],
  { windowsHide: true },
);

const notesCs = join(toolsDir, "demo-notes.cs");
writeFileSync(
  notesCs,
  `using System;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;
class NotesForm : Form {
  [StructLayout(LayoutKind.Sequential)] struct POINT { public int X, Y; }
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT pt);
  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr ctx);

  protected override bool ShowWithoutActivation { get { return true; } }

  TextBox box;
  string fullText;
  string outTextPath;
  string outTelPath;
  int pos = 0;
  int curMoves = 0;
  int fgChanges = 0;
  POINT lastCur;
  IntPtr lastFg;
  Timer typeTimer;
  Timer monTimer;

  public NotesForm(string srcPath, string outTxt, string outTel, int x, int y, int w, int h) {
    SetProcessDpiAwarenessContext(new IntPtr(-4));
    fullText = File.ReadAllText(srcPath, Encoding.UTF8).Replace("\\r\\n", "\\n").Replace("\\n", "\\r\\n");
    outTextPath = outTxt;
    outTelPath = outTel;
    Text = "Monday notes.txt - Notepad";
    StartPosition = FormStartPosition.Manual;
    Location = new Point(x, y);
    Size = new Size(w, h);
    BackColor = Color.White;
    box = new TextBox {
      Multiline = true,
      Dock = DockStyle.Fill,
      BorderStyle = BorderStyle.None,
      Font = new Font("Consolas", 10.5f),
      ScrollBars = ScrollBars.Vertical,
      ReadOnly = false,
      BackColor = Color.FromArgb(252, 252, 253),
      ForeColor = Color.FromArgb(30, 32, 38)
    };
    Controls.Add(box);

    GetCursorPos(out lastCur);
    lastFg = GetForegroundWindow();

    monTimer = new Timer { Interval = 15 };
    monTimer.Tick += (s, e) => {
      POINT p; GetCursorPos(out p);
      if (p.X != lastCur.X || p.Y != lastCur.Y) { curMoves++; lastCur = p; }
      IntPtr fg = GetForegroundWindow();
      if (fg != lastFg) { fgChanges++; lastFg = fg; }
    };
    monTimer.Start();

    typeTimer = new Timer { Interval = 120 };
    typeTimer.Tick += (s, e) => {
      if (pos < fullText.Length) {
        int step = fullText[pos] == '\\r' && pos + 1 < fullText.Length && fullText[pos + 1] == '\\n' ? 2 : 1;
        box.AppendText(fullText.Substring(pos, step));
        pos += step;
        box.SelectionStart = box.TextLength;
        box.ScrollToCaret();
      } else {
        typeTimer.Stop();
      }
      SaveState();
    };
    typeTimer.Start();
    FormClosed += (s, e) => SaveState();
  }

  void SaveState() {
    try {
      File.WriteAllText(outTextPath, box.Text, Encoding.UTF8);
      string expected = fullText.Substring(0, pos);
      bool exact = box.Text == expected;
      File.WriteAllText(outTelPath, "{\\"typed\\":" + pos + ",\\"total\\":" + fullText.Length +
        ",\\"exact\\":" + (exact ? "true" : "false") +
        ",\\"curMoves\\":" + curMoves + ",\\"fgChanges\\":" + fgChanges + "}", Encoding.UTF8);
    } catch {}
  }

  [STAThread]
  static void Main(string[] a) {
    Application.EnableVisualStyles();
    Application.Run(new NotesForm(a[0], a[1], a[2], int.Parse(a[3]), int.Parse(a[4]), int.Parse(a[5]), int.Parse(a[6])));
  }
}
`,
);
execFileSync(
  CSC_EXE,
  [
    "/nologo",
    "/target:winexe",
    "/r:System.Windows.Forms.dll",
    "/r:System.Drawing.dll",
    `/out:${notesExe}`,
    notesCs,
  ],
  { windowsHide: true },
);

const placeCs = join(toolsDir, "demo-place.cs");
writeFileSync(
  placeCs,
  `using System;
using System.Runtime.InteropServices;
using System.Text;
static class Placer {
  delegate bool EnumProc(IntPtr hwnd, IntPtr lp);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr lp);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowTextW(IntPtr h, StringBuilder sb, int max);
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr ctx);
  static int Main(string[] a) {
    SetProcessDpiAwarenessContext(new IntPtr(-4));
    string needle = a[0];
    int x = int.Parse(a[1]), y = int.Parse(a[2]), w = int.Parse(a[3]), h = int.Parse(a[4]);
    IntPtr found = IntPtr.Zero;
    EnumWindows((hwnd, lp) => {
      if (!IsWindowVisible(hwnd)) return true;
      var sb = new StringBuilder(512);
      GetWindowTextW(hwnd, sb, sb.Capacity);
      if (sb.ToString().IndexOf(needle, StringComparison.OrdinalIgnoreCase) >= 0) {
        found = hwnd;
        return false;
      }
      return true;
    }, IntPtr.Zero);
    if (found == IntPtr.Zero) return 1;
    ShowWindow(found, 4); // SW_SHOWNOACTIVATE
    SetWindowPos(found, IntPtr.Zero, x, y, w, h, 0x0010); // HWND_TOP + SWP_NOACTIVATE (never steals focus!)
    Console.WriteLine(found.ToInt64());
    return 0;
  }
}
`,
);
execFileSync(CSC_EXE, ["/nologo", "/target:winexe", `/out:${placeExe}`, placeCs], {
  windowsHide: true,
});

async function waitAndPlace(needle, x, y, w, h, timeoutMs = 30000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    try {
      execFileSync(placeExe, [needle, String(x), String(y), String(w), String(h)], {
        encoding: "utf8",
        stdio: "ignore",
        windowsHide: true,
      });
      return true;
    } catch {
      await new Promise((r) => setTimeout(r, 400));
    }
  }
  throw new Error(`Window matching "${needle}" did not appear`);
}

// 2. Start isolated Vixi daemon + selective auto-consent listener
const pipeName = `\\\\.\\pipe\\vixi-demo-${scene}-${process.pid}`;
const daemonEnv = {
  ...process.env,
  VIXI_COMPUTER_HOME: vixiHome,
  VIXI_COMPUTER_SOCKET: pipeName,
  VIXI_CALC_SAVE_DIR: desktopOut,
};

const children = [];
const spawnTracked = (cmd, args, opts = {}) => {
  const c = spawn(cmd, args, { stdio: "ignore", windowsHide: false, ...opts });
  children.push(c);
  return c;
};

const daemon = spawn(process.execPath, [CLI_MJS, "serve"], {
  env: daemonEnv,
  stdio: ["ignore", "pipe", "pipe"],
  windowsHide: true,
});
children.push(daemon);

// Wait for daemon pipe & subscribe consent auto-approver for ONLY the demo's target windows
let consentSock;
async function connectConsent() {
  const allowedRe =
    scene === "sheet" ? /(demo-viewer|soffice|libreoffice|scalc)/i : /(demo-viewer|krita)/i;
  for (let i = 0; i < 40; i++) {
    try {
      await new Promise((resolveConn, rejectConn) => {
        const s = net.createConnection(pipeName, () => {
          consentSock = s;
          resolveConn();
        });
        s.once("error", rejectConn);
      });
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  if (!consentSock) throw new Error("Vixi demo daemon did not start");
  let buf = "";
  let nextId = 1;
  consentSock.setEncoding("utf8");
  consentSock.on("data", (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.event === "consent" && msg.request) {
        const req = msg.request;
        const ok =
          allowedRe.test(String(req.appName ?? "")) || allowedRe.test(String(req.appId ?? ""));
        consentSock.write(
          `${JSON.stringify({
            id: nextId++,
            method: "consent.respond",
            params: { requestId: req.id, scope: ok ? "session" : "deny" },
          })}\n`,
        );
      }
    }
  });
}

let ffmpegRec;
const recRaw = join(out, "raw.mp4");
const notesOutTxt = join(out, "notes-typed.txt");
const notesTelJson = join(out, "notes-telemetry.json");
let promptText = "";
const destOds = join(desktopOut, "Q3 profit.ods");
const destNight = join(desktopOut, "Night.png");

try {
  await connectConsent();
  console.log(`[demo-windows:${scene}] Vixi daemon ready on ${pipeName}`);

  // 3. Stage windows cleanly inside (stageX, stageY, 1600, 960)
  if (scene === "sheet") {
    // Render Q3 sales.pdf -> PNG
    execFileSync(
      SOFFICE_COM,
      ["--headless", "--convert-to", "png", "--outdir", toolsDir, join(demoDir, "Q3 sales.pdf")],
      {
        stdio: "ignore",
        windowsHide: true,
      },
    );
    const salesPng = join(toolsDir, "Q3 sales.png");
    const wbJpg = join(demoDir, "Whiteboard.jpg");
    spawnTracked(viewerExe, [
      "Q3 sales.pdf",
      salesPng,
      String(stageX + 16),
      String(stageY + 20),
      "480",
      "390",
    ]);
    spawnTracked(viewerExe, [
      "Whiteboard.jpg",
      wbJpg,
      String(stageX + 16),
      String(stageY + 420),
      "480",
      "336",
    ]);
    spawnTracked(notesExe, [
      join(demoDir, "sheet-notes.txt"),
      notesOutTxt,
      notesTelJson,
      String(stageX + 16),
      String(stageY + 768),
      "480",
      "176",
    ]);
    await waitAndPlace("Q3 sales.pdf", stageX + 16, stageY + 20, 480, 390, 15000);
    await waitAndPlace("Whiteboard.jpg", stageX + 16, stageY + 420, 480, 336, 15000);
    await waitAndPlace("Monday notes.txt", stageX + 16, stageY + 768, 480, 176, 15000);

    // Launch LibreOffice Calc with isolated profile + private UNO pipe
    const loProfile = join(out, "lo-profile");
    mkdirSync(join(loProfile, "user"), { recursive: true });
    const xcu = join(demoDir, "registrymodifications.xcu");
    if (existsSync(xcu)) copyFileSync(xcu, join(loProfile, "user", "registrymodifications.xcu"));
    const unoPipe = `vixi_demo_calc_${process.pid}`;
    writeFileSync(
      join(vixiHome, "bridges", "calc-active.json"),
      JSON.stringify({ pipe: unoPipe, python: LO_PYTHON }),
    );
    const profUrl = "file:///" + loProfile.replace(/\\/g, "/");
    spawnTracked(SOFFICE_EXE, [
      "--calc",
      "--norestore",
      "--nologo",
      "--nofirststartwizard",
      `-env:UserInstallation=${profUrl}`,
      `--accept=pipe,name=${unoPipe};urp;StarOffice.ComponentContext`,
    ]);
    await waitAndPlace("LibreOffice Calc", stageX + 510, stageY + 20, 1074, 924, 35000);
    await new Promise((r) => setTimeout(r, 1500));

    promptText = readFileSync(join(demoDir, "sheet-windows.txt"), "utf8").replace(
      "DEST_ODS_PATH",
      destOds,
    );
  } else {
    // Painting scene
    copyFileSync(join(demoDir, "Night.png"), destNight);
    // Ensure Krita bridge plugin installed
    const pykrita = join(process.env.APPDATA, "krita", "pykrita");
    mkdirSync(join(pykrita, "vixi_bridge"), { recursive: true });
    copyFileSync(
      join(root, "native", "bridges", "krita", "kritapykrita_vixi_bridge.desktop"),
      join(pykrita, "kritapykrita_vixi_bridge.desktop"),
    );
    copyFileSync(
      join(root, "native", "bridges", "krita", "vixi_bridge", "__init__.py"),
      join(pykrita, "vixi_bridge", "__init__.py"),
    );

    spawnTracked(viewerExe, [
      "The Starry Night.jpg",
      join(demoDir, "The Starry Night.jpg"),
      String(stageX + 16),
      String(stageY + 20),
      "440",
      "355",
    ]);
    spawnTracked(notesExe, [
      join(demoDir, "painting-notes.txt"),
      notesOutTxt,
      notesTelJson,
      String(stageX + 16),
      String(stageY + 388),
      "440",
      "556",
    ]);
    await waitAndPlace("The Starry Night.jpg", stageX + 16, stageY + 20, 440, 355, 15000);
    await waitAndPlace("Monday notes.txt", stageX + 16, stageY + 388, 440, 556, 15000);

    const kritaChild = spawnTracked(KRITA_EXE, [destNight], {
      env: { ...process.env, VIXI_COMPUTER_HOME: vixiHome },
    });
    await waitAndPlace("Night.png", stageX + 468, stageY + 20, 1116, 924, 35000);
    // Wait for bridge file
    const bfile = join(vixiHome, "bridges", `krita-${kritaChild.pid}.json`);
    for (let i = 0; i < 40 && !existsSync(bfile); i++) {
      await new Promise((r) => setTimeout(r, 300));
    }
    if (!existsSync(bfile)) throw new Error(`Krita bridge file missing: ${bfile}`);
    await new Promise((r) => setTimeout(r, 1200));

    promptText = readFileSync(join(demoDir, "painting-windows.txt"), "utf8");
  }

  // 4. Start 30fps ffmpeg gdigrab recording of the 1600x960 demo stage
  const recStartMs = Date.now();
  ffmpegRec = spawn(
    process.env.FFMPEG ?? "ffmpeg",
    [
      "-v",
      "error",
      "-y",
      "-f",
      "gdigrab",
      "-framerate",
      "30",
      "-offset_x",
      String(stageX),
      "-offset_y",
      String(stageY),
      "-video_size",
      "1600x960",
      "-i",
      "desktop",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-crf",
      "18",
      "-pix_fmt",
      "yuv420p",
      recRaw,
    ],
    { stdio: ["pipe", "ignore", "ignore"], windowsHide: true },
  );
  await new Promise((r) => setTimeout(r, 1200));

  // 5. Run real agent (`agy` with Gemini Helium) using ONLY Vixi MCP tools!
  console.log(`[demo-windows:${scene}] Starting agent (${model})...`);
  const prevHome = process.env.VIXI_COMPUTER_HOME;
  const prevSock = process.env.VIXI_COMPUTER_SOCKET;
  process.env.VIXI_COMPUTER_HOME = vixiHome;
  process.env.VIXI_COMPUTER_SOCKET = pipeName;
  const run = await runAgent({
    out: join(out, "run"),
    model,
    seconds,
    prompt: promptText,
    server: [process.execPath, [CLI_MJS, "mcp"]],
  });
  if (prevHome === undefined) delete process.env.VIXI_COMPUTER_HOME;
  else process.env.VIXI_COMPUTER_HOME = prevHome;
  if (prevSock === undefined) delete process.env.VIXI_COMPUTER_SOCKET;
  else process.env.VIXI_COMPUTER_SOCKET = prevSock;

  console.log(`[demo-windows:${scene}] Agent finished:`, JSON.stringify(run));

  // Let final result rest on screen for 5 seconds
  await new Promise((r) => setTimeout(r, 5000));
  const recEndMs = Date.now();

  // Gracefully stop ffmpeg recording by sending 'q'
  if (ffmpegRec && !ffmpegRec.killed) {
    ffmpegRec.stdin.write("q");
    await new Promise((r) => {
      const t = setTimeout(() => {
        ffmpegRec.kill();
        r();
      }, 6000);
      ffmpegRec.once("close", () => {
        clearTimeout(t);
        r();
      });
    });
  }

  // 6. Trim & encode demo.mp4, demo.jpg, demo.gif
  const startSec = Math.max(0, ((run.firstCall ?? recStartMs) - recStartMs) / 1000 - 1);
  const endSec = Math.min(
    (recEndMs - recStartMs) / 1000,
    ((run.lastCall ?? recEndMs) - recStartMs) / 1000 + 5,
  );
  const durSec = Math.max(3, endSec - startSec);

  const mp4 = join(out, "demo.mp4");
  const jpg = join(out, "demo.jpg");
  const gif = join(out, "demo.gif");
  const ff = (...args) =>
    execFileSync(process.env.FFMPEG ?? "ffmpeg", ["-v", "error", "-y", ...args], {
      windowsHide: true,
    });

  ff(
    "-ss",
    startSec.toFixed(2),
    "-t",
    durSec.toFixed(2),
    "-i",
    recRaw,
    "-vf",
    "fps=30,scale=1440:-2:flags=lanczos",
    "-c:v",
    "libx264",
    "-preset",
    "slow",
    "-crf",
    "23",
    "-pix_fmt",
    "yuv420p",
    "-movflags",
    "+faststart",
    mp4,
  );
  ff("-sseof", "-2", "-i", mp4, "-frames:v", "1", "-q:v", "3", jpg);
  const palette =
    "split[a][b];[a]palettegen=max_colors=128[p];[b][p]paletteuse=dither=none:diff_mode=rectangle";
  ff("-i", mp4, "-vf", `setpts=PTS/${opt.gif},fps=8,scale=960:-2:flags=lanczos,${palette}`, gif);

  // Print concurrent notes & cursor/focus telemetry
  if (existsSync(notesTelJson)) {
    console.log(
      `[demo-windows:${scene}] Concurrent notes telemetry:`,
      readFileSync(notesTelJson, "utf8"),
    );
  }
  if (scene === "sheet") {
    console.log(`[demo-windows:sheet] Output ODS exists: ${existsSync(destOds)} (${destOds})`);
  } else {
    console.log(
      `[demo-windows:painting] Output PNG exists: ${existsSync(destNight)} (${destNight})`,
    );
  }
  console.log(`[demo-windows:${scene}] DONE -> ${out}`);
} finally {
  if (consentSock) consentSock.destroy();
  for (const c of children) {
    try {
      c.kill();
    } catch {}
  }
}
