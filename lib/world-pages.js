"use strict";
/* [位置:lib/world-pages.js] [小世界页面清单] [10-24：手机「我的 → 小世界」要列出他用 world 工具摆在 little-world/apps/world/ 下的页面。
   这里只读目录：一个页面 = 一个带 index.html 的目录，或根下的 .html 文件（根上的 index.html 是占位门牌，不算）；
   标题取 <title>，描述取 <meta name="description">；不跟符号链接、不读隐藏项；最多找三层、最多 200 个。
   注意区分：这是 AI 的 world 沙盒（工具 world_*，页面经 nginx /world/ 直出）；旧的「小世界·月下」门户是 workspace/index.html 那份静态页，和这里无关。] [注释时间 2026-10-24] */
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const ROOT = path.join(__dirname, "..", "little-world", "apps", "world");
const MAX = 200;

// [位置:lib/world-pages.js·head] [读页面头部 8KB 取 title/description] [11-15 健壮性：原实现 openSync 后 readSync 抛错（对目录/EIO/竞态）就不会 closeSync，手机「小世界」每列一次清单漏一个 fd，进程慢慢耗尽句柄；现在 let fh + try/finally 必关，失败仍返回空串，只影响该条标题/描述，清单条数与接口形状不变（同 routes/workflow-files.js·wfSniffHtml 的写法）] [注释时间 2026-11-15]
function head(file) {
  let fh = null;
  try {
    fh = fs.openSync(file, "r");
    const buf = Buffer.alloc(8192), n = fs.readSync(fh, buf, 0, 8192, 0);
    return buf.slice(0, n).toString("utf8");
  } catch (e) { return ""; } finally {
    if (fh !== null) { try { fs.closeSync(fh); } catch (_) {} }
  }
}
function unent(s) {
  return String(s || "").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&#39;/g, "'").replace(/\s+/g, " ").trim();
}
function info(file) {
  const h = head(file);
  const t = (h.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1];
  const d = (h.match(/<meta[^>]+name=["']description["'][^>]*content=["']([^"']*)["']/i) || [])[1]
    || (h.match(/<meta[^>]+content=["']([^"']*)["'][^>]*name=["']description["']/i) || [])[1];
  return { title: unent(t).slice(0, 60), desc: unent(d).slice(0, 80) };
}
function walk(dir, rel, depth, out) {
  let names;
  try { names = fs.readdirSync(dir).sort(); } catch (e) { return; }
  for (const name of names) {
    if (out.length >= MAX) return;
    if (name.startsWith(".")) continue;
    const full = path.join(dir, name);
    let st;
    try { st = fs.lstatSync(full); } catch (e) { continue; }
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      const idx = path.join(full, "index.html");
      let ist = null;
      try { ist = fs.lstatSync(idx); } catch (e) {}
      if (ist && ist.isFile()) {
        const i = info(idx);
        out.push({ path: rel + name + "/", title: i.title || name, desc: i.desc, mtime: ist.mtime.toISOString() });
      } else if (depth < 3) walk(full, rel + name + "/", depth + 1, out);
    } else if (st.isFile() && /\.(?:html?|md|txt|json)$/i.test(name) && name !== "index.html") {
      const ext = path.extname(name).toLowerCase();
      const isHtml = ext === ".html" || ext === ".htm";
      const i = isHtml ? info(full) : { title: "", desc: ext.slice(1).toUpperCase() };
      out.push({ path: rel + name, title: i.title || name.replace(/\.[^.]+$/, ""), desc: i.desc, ext, mtime: st.mtime.toISOString() });
    }
  }
}
// [位置:lib/world-pages.js·list] [名称:清单根目录可注入] [需求:测试要拿临时目录当 little-world/apps/world 造页（含坏页）验 fd，加一个可选 rootDir；线上 server.js 不带参，走 ROOT，行为不变] [注释时间 2026-11-15]
function list(rootDir) {
  const out = [];
  walk(rootDir || ROOT, "", 1, out);
  out.sort((a, b) => String(b.mtime).localeCompare(String(a.mtime)));
  return out;
}
// [位置:lib/world-pages.js·shareKey] [小世界按页独立路径钥匙] [11-26：每个小世界页面按路径单独算 HMAC-SHA256 钥匙，
// 生成 /w/<key>/<path>（谢的沙盒为 /ws/<key>/），免登录直开且相对路径子资源（图片/PDF/CSS/JS）自动带上同前缀，跨页不可复用。]
function signShareKey(secret, scope) {
  return crypto.createHmac("sha256", String(secret || ""))
    .update("world-share-v1:" + String(scope || ""))
    .digest("base64url")
    .slice(0, 16);
}
function timingSafeEq(a, b) {
  const ba = Buffer.from(String(a || "")), bb = Buffer.from(String(b || ""));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}
function encodeRelPath(relPath) {
  return String(relPath || "").split("/").map(seg => seg ? encodeURIComponent(seg) : "").join("/");
}
const SANDBOX_ROOT = path.join(__dirname, "..", "little-world", "apps", "xie-sandbox");
const SHARE_MIME = {
  ".html": "text/html; charset=utf-8", ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".js": "application/javascript; charset=utf-8", ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8", ".txt": "text/plain; charset=utf-8", ".md": "text/markdown; charset=utf-8", ".xml": "application/xml; charset=utf-8",
  ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".gif": "image/gif", ".webp": "image/webp", ".ico": "image/x-icon", ".avif": "image/avif",
  ".pdf": "application/pdf", ".mp3": "audio/mpeg", ".wav": "audio/wav", ".ogg": "audio/ogg",
  ".m4a": "audio/mp4", ".mp4": "video/mp4", ".webm": "video/webm",
  ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf", ".otf": "font/otf"
};
function shareMime(filePath) {
  return SHARE_MIME[path.extname(filePath).toLowerCase()] || "application/octet-stream";
}
function buildShareUrl(secret, pagePath) {
  const p = String(pagePath || "").replace(/^\/+/, "");
  if (!p) return "";
  return "/heartbeat/w/" + signShareKey(secret, "world:" + p) + "/" + encodeRelPath(p);
}
function buildSandboxShareUrl(secret) {
  return "/heartbeat/ws/" + signShareKey(secret, "xie-sandbox/") + "/";
}
function hasBadSegments(rawSub, decodedSub) {
  if (/%2e|%2f|%5c|%00|\\/i.test(rawSub)) return true;
  if (/[\0\\]/.test(decodedSub)) return true;
  const segs = decodedSub.split("/");
  return segs.some(s => s === ".." || s === "." || s.startsWith("."));
}
function verifyShareUri(secret, rawUri) {
  if (!secret || !rawUri) return false;
  const rawPath = String(rawUri).split(/[?#]/)[0].replace(/^\/heartbeat(?=\/w(?:s)?\/)/, "");
  const mw = rawPath.match(/^\/w\/([A-Za-z0-9_-]{12,32})\/(.+)$/);
  if (mw) {
    const key = mw[1], rawSub = mw[2];
    let decoded;
    try { decoded = decodeURIComponent(rawSub); } catch (e) { return false; }
    if (hasBadSegments(rawSub, decoded)) return false;
    const sub = decoded.replace(/^\/+/, "");
    if (!sub) return false;
    const scopes = new Set(["world:" + sub]);
    if (!sub.endsWith("/")) scopes.add("world:" + sub + "/");
    const parts = sub.split("/");
    let prefix = "";
    for (let i = 0; i < Math.min(parts.length - 1, 4); i++) {
      if (!parts[i]) continue;
      prefix += parts[i] + "/";
      scopes.add("world:" + prefix);
    }
    for (const sc of scopes) {
      if (timingSafeEq(key, signShareKey(secret, sc))) return true;
    }
    return false;
  }
  const ms = rawPath.match(/^\/ws\/([A-Za-z0-9_-]{12,32})(?:\/(.*))?$/);
  if (ms) {
    const key = ms[1], rawSub = ms[2] || "";
    if (rawSub) {
      let decoded;
      try { decoded = decodeURIComponent(rawSub); } catch (e) { return false; }
      if (hasBadSegments(rawSub, decoded)) return false;
    }
    return timingSafeEq(key, signShareKey(secret, "xie-sandbox/"));
  }
  return false;
}
// [位置:lib/world-pages.js·resolveShareFile] [校验钥匙并解析安全静态文件] [11-26：校验 /w/<key>/<path> 或 /ws/<key>/，
// 防路径穿越/隐藏文件/符号链接/备份扩展名，目录缺尾斜杠返回 redirect 供路由 301，保证相对路径子资源（图片/PDF）正常加载]
function resolveShareFile(secret, rawUri, opts) {
  const rootDir = (opts && opts.worldRoot) || ROOT;
  const sbDir = (opts && opts.sandboxRoot) || SANDBOX_ROOT;
  const clean = String(rawUri || "").split(/[?#]/)[0];
  const norm = clean.replace(/^\/heartbeat(?=\/w(?:s)?\/)/, "");
  if (!verifyShareUri(secret, norm)) return { status: 403, error: "链接无效或已失效" };
  let baseDir = null, rawSub = "", isSandbox = false;
  const mw = norm.match(/^\/w\/[A-Za-z0-9_-]{12,32}\/(.+)$/);
  const ms = norm.match(/^\/ws\/[A-Za-z0-9_-]{12,32}(?:\/(.*))?$/);
  if (mw) { baseDir = rootDir; rawSub = mw[1]; }
  else if (ms) { baseDir = sbDir; rawSub = ms[1] || ""; isSandbox = true; }
  else return { status: 403, error: "链接无效或已失效" };
  let decoded = "";
  try { decoded = decodeURIComponent(rawSub); } catch (e) { return { status: 400, error: "路径无效" }; }
  if (rawSub && hasBadSegments(rawSub, decoded)) return { status: 404, error: "Not Found" };
  const rel = decoded.replace(/^\/+/, "");
  if (/\.(?:bak|orig|old|swp|py|log|sql|tmp)(?:[-_.][^/]*)?$/i.test(rel)) return { status: 404, error: "Not Found" };
  let realBase;
  try { realBase = fs.realpathSync(baseDir); } catch (e) { return { status: 404, error: "Not Found" }; }
  let target = rel ? path.resolve(realBase, rel) : realBase;
  if (target !== realBase && !target.startsWith(realBase + path.sep)) return { status: 404, error: "Not Found" };
  let st;
  try { st = fs.lstatSync(target); } catch (e) { return { status: 404, error: "Not Found" }; }
  if (st.isSymbolicLink()) return { status: 404, error: "Not Found" };
  if (st.isDirectory()) {
    if (!norm.endsWith("/")) {
      const qs = String(rawUri || "").includes("?") ? String(rawUri).slice(String(rawUri).indexOf("?")) : "";
      return { status: 301, redirect: "/heartbeat" + norm + "/" + qs };
    }
    target = path.join(target, "index.html");
    try { st = fs.lstatSync(target); } catch (e) { return { status: 404, error: "Not Found" }; }
    if (st.isSymbolicLink() || !st.isFile()) return { status: 404, error: "Not Found" };
  } else if (!st.isFile()) {
    return { status: 404, error: "Not Found" };
  }
  let realTarget;
  try { realTarget = fs.realpathSync(target); } catch (e) { return { status: 404, error: "Not Found" }; }
  if (!realTarget.startsWith(realBase + path.sep)) return { status: 404, error: "Not Found" };
  return { status: 200, file: realTarget, mime: shareMime(realTarget), size: st.size, sandboxCsp: !isSandbox };
}
module.exports = { list, ROOT, SANDBOX_ROOT, signShareKey, encodeRelPath, buildShareUrl, buildSandboxShareUrl, verifyShareUri, resolveShareFile };
