export const config = { maxDuration: 10 };

export default function handler(_req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Cache-Control", "no-store");
  res.statusCode = 200;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(
    JSON.stringify({
      status: "ok",
      engine: "rtsp-fmp4-zero-transcode-v2",
      version: "2.1.0",
      region: process.env.VERCEL_REGION || "sin1",
      zeroTranscode: true,
      ecoSubstream: true,
      endpoints: ["/api/video", "/api/keyframe", "/api/snapshot", "/snapshot", "/video", "/api/health"],
    })
  );
}
