#!/usr/bin/env node
// Records an uncut demo of Vixi Computer Use driving one or more native app windows in the background.
// Subscribes to the vixi-computer daemon's per-window live stream (pure ScreenCaptureKit window frames —
// never captures the user's private desktop), follows whichever watched app window changed last,
// and encodes an H.264 MP4 (at --speed and optionally 1x), a poster JPG, and an optional GIF.
//
//   node scripts/demo.mjs --apps "Calculator,Notes" --out demo-out --name my-demo
//                         --title "What the agent was asked" [--speed 1] [--gif]
//
// Stop with Ctrl+C or `touch <out>/stop`. Needs ffmpeg on PATH (or VIXI_FFMPEG env var).
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { connectOrStartDaemon } from "../dist/index.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));

const { values: opt } = parseArgs({
  options: {
    apps: { type: "string" },
    out: { type: "string", default: "demo-out" },
    name: { type: "string", default: "demo" },
    title: { type: "string", default: "" },
    speed: { type: "string", default: "1" },
    fps: { type: "string", default: "30" },
    streamFps: { type: "string", default: "8" },
    gif: { type: "boolean", default: false },
    gifSpeed: { type: "string", default: "5" },
    width: { type: "string", default: "1440" },
    height: { type: "string", default: "900" },
  },
});

if (!opt.apps) {
  console.error(
    'usage: node scripts/demo.mjs --apps "App1,App2" [--out dir] [--name slug] [--title "..."] [--speed 1] [--gif]',
  );
  process.exit(2);
}

const ffmpegBin = process.env.VIXI_FFMPEG ?? "ffmpeg";

const watchedApps = opt.apps
  .split(",")
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);
const out = resolve(opt.out);
const width = Number(opt.width);
const height = Number(opt.height);
const fps = Number(opt.fps);
const speed = Number(opt.speed);
const gifSpeed = Number(opt.gifSpeed);
const streamFps = Number(opt.streamFps);

mkdirSync(out, { recursive: true });
rmSync(join(out, "stop"), { force: true });

const work = mkdtempSync(join(tmpdir(), "vixi-computer-demo-"));
const framesDir = join(work, "frames");
mkdirSync(framesDir);

const daemon = await connectOrStartDaemon();
const subscribed = new Map(); // windowId -> { streamId, appName }
const shots = []; // { file, t, windowId, appName }
let frameSeq = 0;

daemon.onEvent((ev) => {
  if (ev.event === "frame") {
    const f = ev.frame;
    void daemon
      .request({ method: "stream.ack", params: { streamId: f.streamId, seq: f.seq } })
      .catch(() => undefined);
    const ext = f.mime === "image/png" ? "png" : "jpg";
    const file = join(framesDir, `${String(frameSeq++).padStart(6, "0")}.${ext}`);
    writeFileSync(file, Buffer.from(f.data, "base64"));
    const meta = subscribed.get(f.windowId);
    shots.push({
      file,
      t: Date.now() / 1000,
      windowId: f.windowId,
      appName: meta?.appName ?? "",
      width: f.width,
      height: f.height,
      ...(f.cursor ? { cursor: f.cursor } : {}),
    });
  } else if (ev.event === "stream.ended") {
    for (const [wid, info] of subscribed) {
      if (info.streamId === ev.streamId) subscribed.delete(wid);
    }
  }
});

async function pollWindows() {
  try {
    const res = await daemon.request({
      method: "tool.call",
      params: {
        name: "computer_list",
        args: {},
        caller: { threadId: "demo-recorder", label: "recorder", autoApprove: true },
      },
    });
    if (res?.status !== "ok") return;
    const apps = res.result?.apps ?? [];
    for (const app of apps) {
      const match = watchedApps.some(
        (w) => app.name.toLowerCase() === w || app.appId.toLowerCase() === w,
      );
      if (!match) continue;
      const win = (app.windows ?? [])[0];
      if (!win || subscribed.has(win.windowId)) continue;
      const sub = await daemon.request({
        method: "stream.subscribe",
        params: { windowId: win.windowId, maxFps: streamFps },
      });
      subscribed.set(win.windowId, { streamId: sub.streamId, appName: app.name });
      console.log(`subscribed to ${app.name} (window ${win.windowId})`);
    }
  } catch {
    // Transient polling error; retry on next tick.
  }
}

await pollWindows();
const pollTimer = setInterval(() => void pollWindows(), 800);
console.log(
  `recording [${watchedApps.join(", ")}] to ${out} (touch ${join(out, "stop")} to finish)`,
);

function makeTitleCard(titleText, seconds, speedLabel) {
  const card = join(work, "title.jpg");
  const took =
    seconds < 90
      ? `${Math.max(1, Math.round(seconds))} s`
      : `${(seconds / 60).toFixed(1).replace(/\.0$/, "")} min`;
  const speedText = speedLabel === 1 ? "original speed" : `${speedLabel}x speed`;
  const safe = (s) => s.replace(/[':\\]/g, (c) => `\\${c}`);
  // Word-wrap title onto at most 2 lines for clean readability.
  const words = titleText.split(/\s+/);
  const lines = [];
  let cur = "";
  for (const w of words) {
    if ((cur + " " + w).trim().length > 42 && cur) {
      lines.push(cur);
      cur = w;
    } else {
      cur = (cur + " " + w).trim();
    }
  }
  if (cur) lines.push(cur);
  const line1 = lines[0] ?? titleText;
  const line2 = lines.slice(1).join(" ");

  const fontPath = [
    "/System/Library/Fonts/SFNS.ttf",
    "/System/Library/Fonts/Supplemental/Arial.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
  ].find((p) => existsSync(p));
  const fontArg = fontPath ? `:fontfile=${fontPath}` : "";

  const filters = [
    `drawbox=x=120:y=320:w=14:h=14:color=#ef4036:t=fill`,
    `drawtext=text='${safe("Vixi Computer Use")}':x=148:y=314:fontsize=26:fontcolor=#f87171${fontArg}`,
    `drawtext=text='${safe(line1)}':x=120:y=375:fontsize=42:fontcolor=#f4f4f5${fontArg}`,
    ...(line2
      ? [`drawtext=text='${safe(line2)}':x=120:y=432:fontsize=42:fontcolor=#f4f4f5${fontArg}`]
      : []),
    `drawtext=text='${safe(`Uncut: ${took} of background work at ${speedText}`)}':x=120:y=${line2 ? 515 : 465}:fontsize=24:fontcolor=#a1a1aa${fontArg}`,
  ].join(",");

  const r = spawnSync(
    ffmpegBin,
    [
      "-loglevel",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      `color=c=#0f1115:s=${width}x${height}:d=1`,
      "-vf",
      filters,
      "-frames:v",
      "1",
      "-q:v",
      "2",
      card,
    ],
    { stdio: "inherit" },
  );
  return r.status === 0 ? card : null;
}

function normalizeFrame(src, dst) {
  // Fit the captured native window cleanly onto a 1440x900 dark stage (#0f1115) with a crisp 2px red Vixi border.
  const r = spawnSync(
    ffmpegBin,
    [
      "-loglevel",
      "error",
      "-y",
      "-i",
      src,
      "-vf",
      `scale=${width - 80}:${height - 80}:force_original_aspect_ratio=decrease:flags=lanczos,pad=iw+6:ih+6:3:3:#ef4036,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:#0f1115`,
      "-q:v",
      "3",
      dst,
    ],
    { stdio: "inherit" },
  );
  return r.status === 0;
}

function encode(clip, outFile) {
  const listFile = `${outFile}.txt`;
  const lines = clip.map((c) => `file '${c.file}'\nduration ${Math.max(0.03, c.d).toFixed(4)}`);
  writeFileSync(listFile, `${lines.join("\n")}\nfile '${clip.at(-1).file}'\n`);
  const r = spawnSync(
    ffmpegBin,
    [
      "-loglevel",
      "error",
      "-y",
      "-f",
      "concat",
      "-safe",
      "0",
      "-i",
      listFile,
      "-vf",
      `fps=${fps},format=yuv420p`,
      "-c:v",
      "libx264",
      "-preset",
      "medium",
      "-crf",
      "18",
      "-movflags",
      "+faststart",
      outFile,
    ],
    { stdio: "inherit" },
  );
  rmSync(listFile, { force: true });
  if (r.status === 0) console.log(`wrote ${outFile}`);
  return r.status === 0;
}

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  clearInterval(pollTimer);
  await new Promise((r) => setTimeout(r, 600));
  for (const info of subscribed.values()) {
    await daemon
      .request({ method: "stream.unsubscribe", params: { streamId: info.streamId } })
      .catch(() => undefined);
  }
  daemon.close();

  if (shots.length < 2) {
    console.error(`not enough frames captured (${shots.length})`);
    rmSync(work, { recursive: true, force: true });
    process.exit(1);
  }

  try {
    const totalSec = shots.at(-1).t - shots[0].t;
    const mp4File = join(out, `${opt.name}.mp4`);
    const jpgFile = join(out, `${opt.name}.jpg`);

    // On macOS, use the CoreGraphics Vixi UI compositor (red frame, dock pill, animated gradient cursor + ripples).
    const swiftSrc = join(__dirname, "render-demo-frames.swift");
    const rendererBin = join(work, "render-demo-frames");
    let useNativeRenderer = false;
    if (process.platform === "darwin" && existsSync(swiftSrc)) {
      const compile = spawnSync("swiftc", ["-O", swiftSrc, "-o", rendererBin], {
        stdio: "inherit",
      });
      useNativeRenderer = compile.status === 0;
    }

    const encodeRendered = (spd, outFile) => {
      const renderDir = join(work, `render-${spd}x`);
      const manifestFile = join(work, `manifest-${spd}x.json`);
      writeFileSync(
        manifestFile,
        JSON.stringify({ width, height, fps, speed: spd, outDir: renderDir, shots }),
      );
      const rr = spawnSync(rendererBin, [manifestFile], { stdio: "inherit" });
      if (rr.status !== 0) return null;

      // Save final rendered frame as poster JPG on the primary pass.
      const frameList = [];
      for (let i = 0; ; i++) {
        const p = join(renderDir, `${String(i).padStart(6, "0")}.jpg`);
        if (!existsSync(p)) break;
        frameList.push(p);
      }
      if (frameList.length < 2) return null;
      if (spd === speed) {
        spawnSync("cp", [frameList.at(-1), jpgFile]);
        console.log(
          `wrote ${jpgFile} (${frameList.length} rendered frames, ${Math.round(totalSec)}s real time)`,
        );
      }

      const clip = frameList.map((file) => ({ file, d: 1 / fps }));
      if (opt.title) {
        const card = makeTitleCard(opt.title, totalSec, spd);
        if (card) clip.unshift({ file: card, d: 2.8 });
      }
      return encode(clip, outFile) ? outFile : null;
    };

    let ok = false;
    if (useNativeRenderer) {
      ok = Boolean(encodeRendered(speed, mp4File));
    } else {
      const normDir = join(work, "norm");
      mkdirSync(normDir);
      const normShots = [];
      for (let i = 0; i < shots.length; i++) {
        const dst = join(normDir, `${String(i).padStart(6, "0")}.jpg`);
        if (normalizeFrame(shots[i].file, dst)) {
          normShots.push({ ...shots[i], file: dst });
        }
      }
      if (normShots.length < 2) {
        console.error(`not enough normalized frames (${normShots.length})`);
        process.exitCode = 1;
        return;
      }
      spawnSync("cp", [normShots.at(-1).file, jpgFile]);
      const buildClip = (spd) => {
        const clip = normShots.map((s, k) => ({
          file: s.file,
          d: ((normShots[k + 1]?.t ?? s.t + 1.5) - s.t) / spd,
        }));
        if (opt.title) {
          const card = makeTitleCard(opt.title, totalSec, spd);
          if (card) clip.unshift({ file: card, d: 2.8 });
        }
        return clip;
      };
      ok = encode(buildClip(speed), mp4File);
    }

    if (ok && opt.gif) {
      const gifMp4 = join(work, "gif-src.mp4");
      const gifFile = join(out, `${opt.name}.gif`);
      const gifSource =
        gifSpeed === speed
          ? mp4File
          : useNativeRenderer && encodeRendered(gifSpeed, gifMp4)
            ? gifMp4
            : mp4File;
      const r = spawnSync(
        ffmpegBin,
        [
          "-loglevel",
          "error",
          "-y",
          "-i",
          gifSource,
          "-filter_complex",
          "fps=10,scale=960:-1:flags=lanczos,split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4",
          gifFile,
        ],
        { stdio: "inherit" },
      );
      if (r.status === 0) console.log(`wrote ${gifFile}`);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  process.exit(process.exitCode ?? 0);
}

process.on("SIGINT", () => void stop());
process.on("SIGTERM", () => void stop());
setInterval(() => {
  if (existsSync(join(out, "stop"))) void stop();
}, 400);
