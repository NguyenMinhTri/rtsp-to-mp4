/**
 * Thin Zero-Copy Streaming Launcher for 100% Pure-Rust RTSP Engine (`bin/navis-rtsp-core`)
 * on Vercel Fluid Compute (Singapore `sin1`).
 *
 * All RTSP TCP/RTP/SDP parsing, Digest/Basic auth, Sub-Stream downshift, StreamHub multi-viewer
 * deduplication, Zero-Transcode H.264/H.265 fMP4 & NVKF GPU Keyframe muxing, ONVIF SOAP
 * PTZ/Playback, and 31-Day Monthly Budget Guard run 100% natively in Pure Rust (`navis-rtsp-core`).
 */

import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

export const config = { maxDuration: 30 };

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BUNDLED_RUST_BIN = path.resolve(__dirname, "..", "bin", "navis-rtsp-core");
const TMP_RUST_BIN = "/tmp/navis-rtsp-core";
const RUST_HOST = "127.0.0.1";
const RUST_PORT = 10080;

let rustProc = null;
let bootPromise = null;
let resolvedFfmpegBin = null;

async function getFfmpegPathOnce() {
  if (resolvedFfmpegBin !== null) return resolvedFfmpegBin;
  try {
    const mod = await import("ffmpeg-static");
    resolvedFfmpegBin = mod?.default || "ffmpeg";
  } catch {
    resolvedFfmpegBin = "ffmpeg";
  }
  return resolvedFfmpegBin;
}

function prepareExecutableBinary() {
  try {
    fs.accessSync(BUNDLED_RUST_BIN, fs.constants.X_OK);
    return BUNDLED_RUST_BIN;
  } catch {
    if (!fs.existsSync(TMP_RUST_BIN) || fs.statSync(TMP_RUST_BIN).size !== fs.statSync(BUNDLED_RUST_BIN).size) {
      fs.copyFileSync(BUNDLED_RUST_BIN, TMP_RUST_BIN);
      fs.chmodSync(TMP_RUST_BIN, 0o755);
    }
    return TMP_RUST_BIN;
  }
}

function checkPortOpen(port) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host: RUST_HOST, port });
    const done = (ok) => {
      try { sock.destroy(); } catch {}
      resolve(ok);
    };
    sock.setTimeout(350);
    sock.once("connect", () => done(true));
    sock.once("error", () => done(false));
    sock.once("timeout", () => done(false));
  });
}

async function ensureRustEngine() {
  if (rustProc && rustProc.exitCode === null && (await checkPortOpen(RUST_PORT))) {
    return;
  }
  if (bootPromise) {
    return bootPromise;
  }
  bootPromise = (async () => {
    if (await checkPortOpen(RUST_PORT)) return;
    const binPath = prepareExecutableBinary();
    const ffmpegBin = await getFfmpegPathOnce();
    const child = spawn(binPath, [], {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        HOST: RUST_HOST,
        PORT: String(RUST_PORT),
        RENDER_REGION: process.env.VERCEL_REGION || "sin1",
        FFMPEG_BIN: ffmpegBin,
        // Strict 31-Day Monthly Budget for Vercel Free (100 GB/mo Fast Data Transfer, 4h Active CPU):
        // 1,800 MB/day live + 800 MB/day eco = max 2,600 MB/day -> 80.6 GB / 31 days (< 100 GB hard limit!)
        DAILY_LIVE_CAP_MB: process.env.DAILY_LIVE_CAP_MB || "1800",
        DAILY_TOTAL_CAP_MB: process.env.DAILY_TOTAL_CAP_MB || "2600",
        MAX_VIDEO_SECS: process.env.MAX_VIDEO_SECS || "20",
        MAX_WS_SECS: "25",
        MAX_STREAMS: "20",
        MAX_VIEWERS: "80",
        MAX_SNAPSHOT_CONCURRENCY: "3",
        IDLE_GRACE_SECS: "4",
      },
    });
    child.stdout?.on("data", (d) => process.stdout.write(d));
    child.stderr?.on("data", (d) => process.stderr.write(d));
    child.once("exit", () => {
      if (rustProc === child) rustProc = null;
    });
    rustProc = child;

    const deadline = Date.now() + 2500;
    while (Date.now() < deadline) {
      if (await checkPortOpen(RUST_PORT)) return;
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error("Pure-Rust RTSP core failed to bind localhost:10080");
  })().finally(() => {
    bootPromise = null;
  });

  return bootPromise;
}

function resolveUpstreamPath(reqUrl) {
  const raw = String(reqUrl || "/");
  const qIdx = raw.indexOf("?");
  let pathname = qIdx === -1 ? raw : raw.slice(0, qIdx);
  let rawQuery = qIdx === -1 ? "" : raw.slice(qIdx + 1);

  if (pathname === "/api/gateway" || pathname === "/api/gateway.js") {
    let extractedPath = "/";
    const keptParts = [];
    for (const part of rawQuery.split("&")) {
      if (!part) continue;
      if (part.startsWith("__path=")) {
        try {
          extractedPath = decodeURIComponent(part.slice(7)) || "/";
        } catch {
          extractedPath = part.slice(7) || "/";
        }
      } else {
        keptParts.push(part);
      }
    }
    pathname = extractedPath.startsWith("/") ? extractedPath : `/${extractedPath}`;
    rawQuery = keptParts.join("&");
  }

  return rawQuery ? `${pathname}?${rawQuery}` : pathname;
}

export default async function handler(req, res) {
  if (req.method === "OPTIONS") {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Private-Network", "true");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "*");
    res.statusCode = 200;
    res.end();
    return;
  }

  try {
    await ensureRustEngine();
  } catch (err) {
    res.statusCode = 500;
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.end(JSON.stringify({ error: err?.message || "Rust engine boot error" }));
    return;
  }

  const targetPath = resolveUpstreamPath(req.url);

  await new Promise((resolve) => {
    const upstream = http.request(
      {
        host: RUST_HOST,
        port: RUST_PORT,
        method: req.method || "GET",
        path: targetPath,
        headers: {
          Accept: req.headers.accept || "*/*",
          "User-Agent": "NavisVercelRustGateway/3.6",
        },
      },
      (rustRes) => {
        res.statusCode = rustRes.statusCode || 200;
        for (const [k, v] of Object.entries(rustRes.headers)) {
          if (v === undefined) continue;
          const lk = k.toLowerCase();
          if (lk === "transfer-encoding" || lk === "connection") continue;
          res.setHeader(k, v);
        }
        res.setHeader("X-Vercel-Region", process.env.VERCEL_REGION || "sin1");
        res.setHeader("X-Runtime-Core", "pure-rust-musl-v3.6");
        res.setHeader("X-Accel-Buffering", "no");
        if (typeof res.flushHeaders === "function") {
          res.flushHeaders();
        }

        rustRes.on("data", (chunk) => {
          if (!res.writableEnded && !res.destroyed) {
            res.write(chunk);
          }
        });
        rustRes.on("end", () => {
          if (!res.writableEnded) res.end();
          resolve();
        });
        rustRes.on("error", () => {
          if (!res.writableEnded) res.end();
          resolve();
        });
      }
    );

    const abortUpstream = () => {
      try { upstream.destroy(); } catch {}
      resolve();
    };
    req.once("close", abortUpstream);
    res.once("close", abortUpstream);
    upstream.on("error", (err) => {
      if (!res.headersSent) {
        res.statusCode = 502;
        res.setHeader("Access-Control-Allow-Origin", "*");
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.end(JSON.stringify({ error: err?.message || "Rust upstream error" }));
      } else if (!res.writableEnded) {
        res.end();
      }
      resolve();
    });

    upstream.end();
  });
}
