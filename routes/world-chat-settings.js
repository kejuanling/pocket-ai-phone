'use strict';
/* [位置:routes/world-chat-settings.js] [聊天设置云端同步与小世界管理/免登分享路由] [从 server.js 批 6a 拆出的 8 条路由：/admin/chat-settings、/admin/world-pages*、/w/:key/*、/ws/:key*] [注释时间 2026-12-01] */
const fs = require('fs-extra');
const path = require('path');

module.exports = function (app, deps) {
  const {
    basicAuth,
    baseDir,
    CHAT_SETTINGS_FILE,
    writeJsonFileAtomic,
    getSessionSecret,
  } = deps;

  function consoleOwnedCfgKeys() {
    const blocked = new Set([
      "capacity_remind_enabled", "capacity_remind_threshold", "context_limit", "history_limit",
      "pagination", "history_pagination", "conversation_pagination", "max_history",
      "cross_inject_enabled", "cross_inject_diary", "cross_inject_diary_count", "cross_inject_diary_days",
      "cross_inject_memory", "cross_inject_memory_per_category", "cross_inject_push",
      "cross_inject_summary_days",
      "reparse_merge_max_chars",
      "reparse_system_prompt", "reparse_user_prompt",
      "clean_enabled", "clean_max_items", "clean_ref_dup_threshold", "clean_ref_threshold", "clean_ref_topk",
      "clean_system_prompt", "clean_temperature", "clean_user_prompt",
      "dedup_anchor_threshold", "dedup_cross_threshold", "dedup_threshold",
      "retrieval_top_k", "decay_days", "auto_pin_retrieval_count"
    ]);
    return blocked;
  }

  app.get("/admin/chat-settings", { preHandler: basicAuth }, async (req, reply) => {
    try {
      if (!fs.existsSync(CHAT_SETTINGS_FILE)) return reply.send({ ok: true, exists: false });
      const data = JSON.parse(fs.readFileSync(CHAT_SETTINGS_FILE, "utf-8")) || {};
      if (typeof data.api_key === "string") {
        data.api_key_set = !!data.api_key.trim();
        data.api_key = "";
      }
      if (data.cfg && typeof data.cfg === "object") {
        const blocked = consoleOwnedCfgKeys();
        const cleanCfg = {};
        for (const k of Object.keys(data.cfg)) if (!blocked.has(k)) cleanCfg[k] = data.cfg[k];
        data.cfg = cleanCfg;
      }
      reply.send({ ok: true, exists: true, data });
    } catch (err) { reply.code(500).send({ error: err.message }); }
  });

  app.put("/admin/chat-settings", { preHandler: basicAuth }, async (req, reply) => {
    try {
      const body = (req.body && typeof req.body === "object") ? req.body : {};
      let clean = {};
      try { if (fs.existsSync(CHAT_SETTINGS_FILE)) clean = JSON.parse(fs.readFileSync(CHAT_SETTINGS_FILE, "utf-8")) || {}; } catch (e) { clean = {}; }
      if (!clean || typeof clean !== "object" || Array.isArray(clean)) clean = {};
      if (typeof body.api_key === "string" && body.api_key.trim()) clean.api_key = body.api_key;
      if (typeof body.system_prompt === "string") clean.system_prompt = body.system_prompt;
      const cfgPatch = (body.cfg_patch && typeof body.cfg_patch === "object" && !Array.isArray(body.cfg_patch))
        ? body.cfg_patch
        : ((body.cfg && typeof body.cfg === "object" && !Array.isArray(body.cfg)) ? body.cfg : null);
      if (cfgPatch) {
        const blocked = consoleOwnedCfgKeys();
        const cfg = (clean.cfg && typeof clean.cfg === "object" && !Array.isArray(clean.cfg)) ? { ...clean.cfg } : {};
        for (const k of Object.keys(cfgPatch)) {
          const v = cfgPatch[k];
          const bgMatch = /^(bg_by_theme|bg_opacity_by_theme)\.([a-z0-9_-]+)$/.exec(k);
          if (bgMatch) {
            const mapKey = bgMatch[1], themeKey = bgMatch[2];
            if (blocked.has(mapKey)) continue;
            const map = (cfg[mapKey] && typeof cfg[mapKey] === "object" && !Array.isArray(cfg[mapKey])) ? { ...cfg[mapKey] } : {};
            if (v === null || v === undefined || v === "") delete map[themeKey];
            else map[themeKey] = v;
            cfg[mapKey] = map;
            continue;
          }
          if (blocked.has(k)) { console.warn("[chat-settings] 拦截管理台专属参数从设置页写入:", k); continue; }
          cfg[k] = v;
        }
        clean.cfg = cfg;
      }
      const _prevTTGlobal = (function () { try { const _o = JSON.parse(fs.readFileSync(CHAT_SETTINGS_FILE, "utf-8")); return (_o && _o.cfg) ? _o.cfg.time_tag_to_ai : undefined; } catch (e) { return undefined; } })();
      writeJsonFileAtomic(CHAT_SETTINGS_FILE, clean);
      if (cfgPatch && Object.prototype.hasOwnProperty.call(cfgPatch, "time_tag_to_ai") && cfgPatch.time_tag_to_ai !== _prevTTGlobal) {
        try {
          const sv2 = require("../context/context-snapshot-v2");
          const _dir = path.join(baseDir, "data", "session_ctx_snapshots_v2");
          let _n = 0;
          if (fs.existsSync(_dir)) {
            for (const _f of fs.readdirSync(_dir)) {
              if (!_f.endsWith(".json") || _f.startsWith(".stale-")) continue;
              const _sid = _f.replace(/\.json$/, "");
              try { sv2.deleteSnapshot(baseDir, _sid); sv2.clearStale(baseDir, _sid); _n++; } catch (e) {}
            }
          }
          console.log("[chat-settings] time_tag_to_ai 全局开关变化，已清全部快照 " + _n + " 个（下轮懒生成）");
        } catch (e) { console.warn("[chat-settings] 时间缀开关清快照失败:", e.message); }
      }
      reply.send({ ok: true, saved: true });
    } catch (err) { reply.code(500).send({ error: err.message }); }
  });

  /* [位置:routes/world-chat-settings.js·/admin/world-pages] [小世界页面清单] [列出 AI world 沙盒目录页面及免登分享链接] [注释时间 2026-12-01] */
  app.get("/admin/world-pages", { preHandler: basicAuth }, async (req, reply) => {
    try {
      const wp = require("../lib/world-pages");
      const secret = getSessionSecret();
      const pages = wp.list().map(p => ({ ...p, share: wp.buildShareUrl(secret, p.path) }));
      reply.send({ ok: true, pages, sandboxShare: wp.buildSandboxShareUrl(secret) });
    }
    catch (err) { reply.code(500).send({ error: err.message }); }
  });

  /* [位置:routes/world-chat-settings.js·/admin/world-pages/upload] [小世界新建或上传文件] [支持 {name, ext, content} 与旧 base64 {name, data}，允许 .html/.md/.txt/.json] [注释时间 2026-12-01] */
  const WORLD_ALLOWED_EXT = new Set([".html", ".md", ".txt", ".json"]);
  app.post("/admin/world-pages/upload", { preHandler: basicAuth }, async (req, reply) => {
    try {
      const { name, data, content, ext } = req.body || {};
      const rawText = (typeof content === "string")
        ? content
        : (data ? Buffer.from(String(data).replace(/^data:[^;]+;base64,/, ""), "base64").toString("utf8") : "");
      if (!name || !rawText.trim()) return reply.code(400).send({ ok: false, msg: "缺名字或内容" });
      let e = String(ext || ".html").trim().toLowerCase();
      if (!e.startsWith(".")) e = "." + e;
      if (!WORLD_ALLOWED_EXT.has(e)) return reply.code(400).send({ ok: false, msg: "不支持的文件类型" });
      const baseName = String(name).trim().replace(/\.(?:html?|md|txt|json)$/i, "");
      const safe = baseName.replace(/[^\w\u4e00-\u9fa5.-]/g, "_").replace(/^\.+/, "").slice(0, 40);
      if (!safe) return reply.code(400).send({ ok: false, msg: "名字无效" });
      const root = path.join(baseDir, "little-world", "apps", "world");
      await fs.promises.mkdir(root, { recursive: true });
      if (e === ".html") {
        const dir = path.join(root, safe);
        await fs.promises.mkdir(dir, { recursive: true });
        await fs.promises.writeFile(path.join(dir, "index.html"), rawText, "utf8");
        return reply.send({ ok: true, path: safe + "/" });
      }
      const fname = safe + e;
      await fs.promises.writeFile(path.join(root, fname), rawText, "utf8");
      reply.send({ ok: true, path: fname });
    } catch (err) { reply.code(500).send({ ok: false, msg: err.message }); }
  });

  /* [位置:routes/world-chat-settings.js·/admin/world-pages/delete] [小世界删除页面或文件] [仅允许删除 little-world/apps/world/ 下目录型页面或单文件，防路径穿越与符号链接] [注释时间 2026-12-01] */
  app.post("/admin/world-pages/delete", { preHandler: basicAuth }, async (req, reply) => {
    try {
      const rawPath = String((req.body && req.body.path) || "").trim();
      if (!rawPath) return reply.code(400).send({ ok: false, msg: "缺少目标路径" });
      const norm = rawPath.replace(/^\/+/, "").replace(/\/+$/, "");
      if (!norm || norm.includes("..") || norm.includes("\\") || norm.includes("\0") || norm.split("/").some(s => !s || s === "." || s.startsWith("."))) {
        return reply.code(400).send({ ok: false, msg: "路径无效" });
      }
      const root = path.join(baseDir, "little-world", "apps", "world");
      let realRoot;
      try { realRoot = fs.realpathSync(root); } catch (_) { return reply.code(404).send({ ok: false, msg: "目录不存在" }); }
      const target = path.resolve(realRoot, norm);
      if (target === realRoot || !target.startsWith(realRoot + path.sep)) {
        return reply.code(400).send({ ok: false, msg: "路径超出范围" });
      }
      let st;
      try { st = fs.lstatSync(target); } catch (_) { return reply.code(404).send({ ok: false, msg: "文件不存在" }); }
      if (st.isSymbolicLink()) return reply.code(400).send({ ok: false, msg: "不支持删除符号链接" });
      const realTarget = fs.realpathSync(target);
      if (realTarget === realRoot || !realTarget.startsWith(realRoot + path.sep)) {
        return reply.code(400).send({ ok: false, msg: "路径超出范围" });
      }
      if (st.isDirectory()) {
        await fs.promises.rm(realTarget, { recursive: true, force: false });
      } else if (st.isFile()) {
        if (path.basename(realTarget) === "index.html" && path.dirname(realTarget) === realRoot) {
          return reply.code(400).send({ ok: false, msg: "不能删除入口文件" });
        }
        await fs.promises.unlink(realTarget);
      } else {
        return reply.code(400).send({ ok: false, msg: "不支持的文件类型" });
      }
      return reply.send({ ok: true, deleted: rawPath });
    } catch (err) { reply.code(500).send({ ok: false, msg: err.message }); }
  });

  /* [位置:routes/world-chat-settings.js·serveWorldShare] [小世界按页独立路径钥匙免登访问] [按 HMAC 钥匙隔离页面并附带 CSP sandbox 隔离] [注释时间 2026-12-01] */
  function serveWorldShare(req, reply) {
    const r = require("../lib/world-pages").resolveShareFile(getSessionSecret(), req.url);
    if (r.status === 301) return reply.code(301).redirect(r.redirect);
    if (r.status !== 200) {
      return reply.code(r.status).type("text/plain; charset=utf-8").send(r.error || "Forbidden");
    }
    if (r.sandboxCsp) {
      reply.header("Content-Security-Policy", "sandbox allow-scripts allow-forms allow-popups allow-modals");
    }
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0");
    reply.header("Content-Length", String(r.size));
    reply.type(r.mime);
    return reply.send(fs.createReadStream(r.file));
  }
  app.get("/w/:key/*", serveWorldShare);
  app.get("/ws/:key", serveWorldShare);
  app.get("/ws/:key/*", serveWorldShare);
};
