import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const authPath = path.join(process.env.APPDATA || os.homedir(), "com.vercel.cli", "Data", "auth.json");
const cleanAuthJson = fs.readFileSync(authPath, "utf8").replace(/^\uFEFF/, "");
fs.writeFileSync(authPath, cleanAuthJson, "utf8");
const { token } = JSON.parse(cleanAuthJson);
const TEAM_ID = "team_FrrY7sSKTkJYLJEIpud2ddGg";
const PROJECT_ID = "prj_YgDHMw4XydsRfSorWvTBYjIEM231";
const ROOT = "C:\\Users\\Tri\\rtsp-mp4";

function readEntry(relPath, binary = false) {
  const full = path.join(ROOT, relPath);
  const buf = fs.readFileSync(full);
  return binary
    ? { file: relPath.replace(/\\/g, "/"), data: buf.toString("base64"), encoding: "base64" }
    : { file: relPath.replace(/\\/g, "/"), data: buf.toString("utf8"), encoding: "utf-8" };
}

const files = [
  readEntry("package.json"),
  readEntry("package-lock.json"),
  readEntry("vercel.json"),
  readEntry("api/gateway.js"),
  readEntry("bin/navis-rtsp-core", true),
];

console.log(`[vercel-api] Uploading ${files.length} files (Pure-Rust ELF core: ${(fs.statSync(path.join(ROOT, "bin/navis-rtsp-core")).size / 1024).toFixed(1)} KB)...`);

// Ensure public production endpoints have no SSO login wall
await fetch(`https://api.vercel.com/v9/projects/${PROJECT_ID}?teamId=${TEAM_ID}`, {
  method: "PATCH",
  headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
  body: JSON.stringify({ ssoProtection: null }),
}).catch(() => {});

const createRes = await fetch(
  `https://api.vercel.com/v13/deployments?teamId=${TEAM_ID}&skipAutoDetectionConfirmation=1`,
  {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      name: "rtsp-mp4",
      project: PROJECT_ID,
      target: "production",
      projectSettings: {
        framework: null,
      },
      files,
    }),
  }
);

const created = await createRes.json();
if (!createRes.ok) {
  console.error("[vercel-api] Deploy create error:", JSON.stringify(created, null, 2));
  process.exit(1);
}

console.log(`[vercel-api] Created deployment ${created.id} -> url=${created.url} state=${created.readyState}`);

const deadline = Date.now() + 120_000;
while (Date.now() < deadline) {
  await new Promise((r) => setTimeout(r, 3000));
  const stRes = await fetch(`https://api.vercel.com/v13/deployments/${created.id}?teamId=${TEAM_ID}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const st = await stRes.json();
  console.log(`[vercel-api] State: ${st.readyState} | aliases=${JSON.stringify(st.alias || [])}`);
  if (st.readyState === "READY") {
    const prodProjRes = await fetch(`https://api.vercel.com/v9/projects/${PROJECT_ID}?teamId=${TEAM_ID}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const prodProj = await prodProjRes.json();
    const aliases = st.alias && st.alias.length > 0 ? st.alias : [st.url];
    console.log(`[vercel-api] READY! Production URLs: ${aliases.map((a) => `https://${a}`).join(", ")}`);
    console.log(`[vercel-api] Project targets:`, JSON.stringify(prodProj?.targets?.production?.alias || []));
    process.exit(0);
  }
  if (st.readyState === "ERROR" || st.readyState === "CANCELED") {
    console.error("[vercel-api] Build failed:", JSON.stringify(st, null, 2));
    const evRes = await fetch(`https://api.vercel.com/v3/deployments/${created.id}/events?teamId=${TEAM_ID}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const evTxt = await evRes.text();
    console.error("[vercel-api] Build logs:", evTxt.slice(-3000));
    process.exit(1);
  }
}
console.error("[vercel-api] Timed out waiting for READY");
process.exit(1);
