/**
 * Fast RTSP JPEG Snapshot Endpoint on Vercel Singapore (`sin1`)
 *
 * Replaces slow Render.com Free (`rtsp-snapshot-server.onrender.com`, which sleeps 30-60s):
 *   - 3-second in-memory LRU cache + in-flight request coalescing (N concurrent tabs = 1 camera hit!)
 *   - Bounded 8-second capture timeout
 */

import { spawn } from "node:child_process";
import { maskRtspUrl, normalizeRtspUrl, toEcoSubstreamUrl } from "../lib/rtsp-fmp4.js";

export const config = { maxDuration: 15 };

const CACHE_TTL_MS = 6000;
const MAX_CACHE_ENTRIES = 48;
const snapshotCache = new Map(); // key -> { buf, ts }
const inFlight = new Map(); // key -> Promise<Buffer>

function decodeTagId(tagId) {
  return String(tagId)
    .replaceAll("question", "?")
    .replaceAll("equal", "=")
    .replaceAll("ampersand", "&");
}

async function captureJpeg(rtspUrl, width) {
  const { default: ffmpegPath } = await import("ffmpeg-static");
  return new Promise((resolve, reject) => {
    const args = [
      "-hide_banner",
      "-loglevel", "error",
      "-probesize", "131072",
      "-analyzeduration", "400000",
      "-rtsp_transport", "tcp",
      "-i", rtspUrl,
      "-frames:v", "1",
      "-vf", `scale=${width}:-2`,
      "-q:v", "5",
      "-f", "image2",
      "-",
    ];
    const ff = spawn(ffmpegPath, args, { stdio: ["ignore", "pipe", "pipe"] });
    const chunks = [];
    let stderr = "";

    ff.stdout.on("data", (c) => chunks.push(c));
    ff.stderr.on("data", (c) => { stderr += c.toString(); });

    const timer = setTimeout(() => {
      try { ff.kill("SIGKILL"); } catch { }
      reject(new Error("Snapshot timeout (8s)"));
    }, 8000);

    ff.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    ff.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0 && chunks.length > 0) {
        resolve(Buffer.concat(chunks));
      } else {
        reject(new Error(`Snapshot failed (code=${code}): ${stderr.trim() || "no frame"}`));
      }
    });
  });
}

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Access-Control-Expose-Headers", "X-Cache, X-Next-Refresh, X-Vercel-Region");

  if (req.method === "OPTIONS") {
    res.statusCode = 200;
    res.end();
    return;
  }

  const q = req.query || {};
  let rtspUrl = q.url || q.tagid || "";
  if (!rtspUrl) {
    res.statusCode = 400;
    res.json({ error: "Missing ?url=rtsp://..." });
    return;
  }
  rtspUrl = normalizeRtspUrl(rtspUrl);
  const wantHd = q.hd === "1" || q.hd === "true";
  const ecoUrl = !wantHd ? toEcoSubstreamUrl(rtspUrl) : null;

  // Adaptive auto width on Free tier based on concurrent in-flight captures & client network hint
  const netHint = String(q.net || "").toLowerCase();
  const autoWidth =
    netHint === "2g" || netHint === "slow-2g" || inFlight.size >= 6
      ? 360
      : netHint === "3g" || inFlight.size >= 3
      ? 480
      : 640;
  const width = Math.min(Math.max(parseInt(q.w || String(autoWidth), 10) || autoWidth, 240), 1280);
  const cacheKey = `${ecoUrl || rtspUrl}|${width}`;
  const now = Date.now();

  const cached = snapshotCache.get(cacheKey);
  if (cached && now - cached.ts < CACHE_TTL_MS) {
    res.setHeader("Content-Type", "image/jpeg");
    res.setHeader("Content-Length", cached.buf.length);
    res.setHeader("Cache-Control", "private, max-age=5");
    res.setHeader("X-Cache", "HIT");
    res.setHeader("X-Next-Refresh", "12000");
    res.setHeader("X-Vercel-Region", process.env.VERCEL_REGION || "sin1");
    res.end(cached.buf);
    return;
  }

  try {
    let promise = inFlight.get(cacheKey);
    if (!promise) {
      console.log(`[snapshot] CAPTURE ${maskRtspUrl(ecoUrl || rtspUrl)} w=${width}`);
      promise = (async () => {
        if (ecoUrl) {
          try {
            return await captureJpeg(ecoUrl, width);
          } catch {
            return await captureJpeg(rtspUrl, width);
          }
        }
        return await captureJpeg(rtspUrl, width);
      })().finally(() => inFlight.delete(cacheKey));
      inFlight.set(cacheKey, promise);
    }
    const img = await promise;
    if (snapshotCache.size >= MAX_CACHE_ENTRIES) {
      snapshotCache.delete(snapshotCache.keys().next().value);
    }
    snapshotCache.set(cacheKey, { buf: img, ts: Date.now() });

    res.setHeader("Content-Type", "image/jpeg");
    res.setHeader("Content-Length", img.length);
    res.setHeader("Cache-Control", "private, max-age=5");
    res.setHeader("X-Cache", "MISS");
    res.setHeader("X-Next-Refresh", "12000");
    res.setHeader("X-Vercel-Region", process.env.VERCEL_REGION || "sin1");
    res.end(img);
  } catch (err) {
    console.error(`[snapshot] ERROR ${maskRtspUrl(rtspUrl)}:`, err?.message);
    res.statusCode = 502;
    res.json({ error: err?.message || "Snapshot failed" });
  }
}
