/**
 * Zero-Server-Decode H.264 Keyframe Relay (`NVKF` binary) on Vercel Singapore (`sin1`)
 *
 * Client-Decode-First architecture (0% ffmpeg CPU on server!):
 *   - Connects to RTSP camera via pure Node TCP, grabs ONLY the first H.264 IDR keyframe
 *     (~15-40 KB raw), immediately sends RTSP TEARDOWN, and returns a compact NVKF packet:
 *       [0..4]   "NVKF" magic
 *       [4..6]   width (u16_be)
 *       [6..8]   height (u16_be)
 *       [8..10]  avccLen (u16_be)
 *       [10..14] idrLen (u32_be)
 *       [14..]   avcC bytes + 4-byte-len-prefixed AVCC IDR frame bytes
 *   - Web browser decodes the IDR frame 100% client-side on GPU using WebCodecs VideoDecoder (<5ms)!
 *   - 3-second in-memory cache + in-flight request coalescing.
 *   - Returns 415 (`NEEDS_SERVER_DECODE`) if camera is non-H.264 so client cleanly falls back
 *     to free `/api/snapshot?quality=auto`.
 */

import { maskRtspUrl, normalizeRtspUrl, streamRtspH264ToFmp4, toEcoSubstreamUrl } from "../lib/rtsp-fmp4.js";

export const config = { maxDuration: 15 };

const CACHE_TTL_MS = 6000;
const MAX_CACHE_ENTRIES = 64;
const keyframeCache = new Map(); // url -> { packet, meta, ts }
const inFlight = new Map();

function decodeTagId(tagId) {
  return String(tagId)
    .replaceAll("question", "?")
    .replaceAll("equal", "=")
    .replaceAll("ampersand", "&");
}

function packNvkf(meta, idrBuf) {
  const avcc = meta.avcc;
  const out = Buffer.allocUnsafe(14 + avcc.length + idrBuf.length);
  out.write("NVKF", 0, 4, "ascii");
  out.writeUInt16BE(meta.width & 0xffff, 4);
  out.writeUInt16BE(meta.height & 0xffff, 6);
  out.writeUInt16BE(avcc.length & 0xffff, 8);
  out.writeUInt32BE(idrBuf.length >>> 0, 10);
  avcc.copy(out, 14);
  idrBuf.copy(out, 14 + avcc.length);
  return out;
}

async function grabKeyframe(rtspUrl) {
  let initMeta = null;
  let idrBuf = null;

  await streamRtspH264ToFmp4({
    rtspUrl,
    maxSeconds: 8,
    connectTimeoutMs: 6500,
    onInit: (info) => {
      initMeta = info;
    },
    onFragment: (_frag, info) => {
      if (info.isKey && info.sampleBuf && info.sampleBuf.length > 0) {
        idrBuf = info.sampleBuf;
        return false; // Stop immediately after 1st IDR keyframe!
      }
      return true;
    },
  });

  if (!initMeta || !idrBuf) {
    const err = new Error("No H.264 IDR keyframe received");
    err.code = "NO_KEYFRAME";
    throw err;
  }

  return {
    packet: packNvkf(initMeta, idrBuf),
    meta: {
      codecString: initMeta.codecString,
      width: initMeta.width,
      height: initMeta.height,
    },
  };
}

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader(
    "Access-Control-Expose-Headers",
    "X-Stream-Engine, X-Video-Codec, X-Video-Codec-String, X-Video-Width, X-Video-Height, X-Cache, X-Next-Refresh, X-Vercel-Region"
  );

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
  const cacheKey = ecoUrl || rtspUrl;

  const now = Date.now();
  const cached = keyframeCache.get(cacheKey);
  if (cached && now - cached.ts < CACHE_TTL_MS) {
    res.setHeader("Content-Type", "application/octet-stream");
    res.setHeader("Content-Length", cached.packet.length);
    res.setHeader("Cache-Control", "private, max-age=5");
    res.setHeader("X-Stream-Engine", "rtsp-client-decode-v2");
    res.setHeader("X-Video-Codec", "h264");
    res.setHeader("X-Video-Codec-String", cached.meta.codecString);
    res.setHeader("X-Video-Width", String(cached.meta.width));
    res.setHeader("X-Video-Height", String(cached.meta.height));
    res.setHeader("X-Cache", "HIT");
    res.setHeader("X-Next-Refresh", "12000");
    res.setHeader("X-Vercel-Region", process.env.VERCEL_REGION || "sin1");
    res.end(cached.packet);
    return;
  }

  try {
    let promise = inFlight.get(cacheKey);
    if (!promise) {
      console.log(`[keyframe] GRAB ${maskRtspUrl(cacheKey)}`);
      promise = (async () => {
        if (ecoUrl) {
          try {
            return await grabKeyframe(ecoUrl);
          } catch (subErr) {
            if (subErr?.code === "NEEDS_TRANSCODE") throw subErr;
            return await grabKeyframe(rtspUrl);
          }
        }
        return await grabKeyframe(rtspUrl);
      })().finally(() => inFlight.delete(cacheKey));
      inFlight.set(cacheKey, promise);
    }
    const result = await promise;
    if (keyframeCache.size >= MAX_CACHE_ENTRIES) {
      keyframeCache.delete(keyframeCache.keys().next().value);
    }
    keyframeCache.set(cacheKey, { ...result, ts: Date.now() });

    res.setHeader("Content-Type", "application/octet-stream");
    res.setHeader("Content-Length", result.packet.length);
    res.setHeader("Cache-Control", "private, max-age=5");
    res.setHeader("X-Stream-Engine", "rtsp-client-decode-v2");
    res.setHeader("X-Video-Codec", "h264");
    res.setHeader("X-Video-Codec-String", result.meta.codecString);
    res.setHeader("X-Video-Width", String(result.meta.width));
    res.setHeader("X-Video-Height", String(result.meta.height));
    res.setHeader("X-Cache", "MISS");
    res.setHeader("X-Next-Refresh", "12000");
    res.setHeader("X-Vercel-Region", process.env.VERCEL_REGION || "sin1");
    res.end(result.packet);
  } catch (err) {
    const isNeedsTranscode = err?.code === "NEEDS_TRANSCODE";
    res.statusCode = isNeedsTranscode ? 415 : 502;
    res.json({
      error: err?.message || "Keyframe grab failed",
      code: isNeedsTranscode ? "NEEDS_SERVER_DECODE" : (err?.code || "RTSP_ERROR"),
    });
  }
}
