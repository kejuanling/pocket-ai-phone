"use strict";
const fs = require("fs-extra");
const path = require("path");

module.exports = function registerToolsMcpAdminRoutes(app, deps) {
  const {
    basicAuth,
    mcpManageAuth,
    readJsonFileSafe,
    writeJsonFileAtomic,
    mcpProbeServer,
    MCP_SERVERS_CONFIG,
    SESSION_CFG_DIR,
    baseDir,
    clearMcpClientsCache,
  } = deps;
  const CHAT_SETTINGS_FILE = path.join(baseDir, "config", "chat-settings.json");

  // ========================
  // 工具集管理（mcp-tools）：停用工具 / 改说明 / 改 schema + 服务启停
  // ========================
  const MCP_TOOLS_DIR = path.join(baseDir, "ai-toolbox");
  const MCP_TOOLS_CONFIG = path.join(MCP_TOOLS_DIR, "tools_config.json");
  const MCP_TOOLS_MANIFEST = path.join(MCP_TOOLS_DIR, "tools_manifest.json");
  const MCP_TOOLS_HISTORY = path.join(MCP_TOOLS_DIR, "tools_history.json");

  // 覆盖项合并：新值 null 表示“清除覆盖”，其余按 key 覆盖；返回全新对象
  function mergeOverrideObj(oldObj, newObj) {
    const merged = Object.assign({}, oldObj || {});
    if (newObj && typeof newObj === "object") {
      Object.keys(newObj).forEach(function (k) {
        if (newObj[k] === null || newObj[k] === undefined) delete merged[k];
        else merged[k] = newObj[k];
      });
    }
    return merged;
  }

  function readToolsHistory() {
    const list = readJsonFileSafe(MCP_TOOLS_HISTORY, []);
    return Array.isArray(list) ? list : [];
  }

  let toolsWriteChain = Promise.resolve();
  function appendToolsHistory(entries) {
    const task = async () => {
      if (!entries || !entries.length) return readToolsHistory().slice(0, 300);
      const hist = entries.concat(readToolsHistory()).slice(0, 300); // 新的在前
      writeJsonFileAtomic(MCP_TOOLS_HISTORY, hist);
      return hist;
    };
    toolsWriteChain = toolsWriteChain.then(task, task);
    return toolsWriteChain;
  }

  // 对比旧/新配置，生成修改记录
  function buildToolsHistory(oldDisabled, oldDesc, oldSchema, newDisabled, newDesc, newSchema) {
    const now = new Date().toISOString();
    const entries = [];
    const oldD = new Set(oldDisabled || []);
    const newD = new Set(newDisabled || []);
    newD.forEach(function (n) {
      if (!oldD.has(n)) entries.push({ time: now, tool: n, field: "enabled", old: true, new: false, source: "工具页" });
    });
    oldD.forEach(function (n) {
      if (!newD.has(n)) entries.push({ time: now, tool: n, field: "enabled", old: false, new: true, source: "工具页" });
    });
    const descKeys = new Set(Object.keys(oldDesc || {}).concat(Object.keys(newDesc || {})));
    descKeys.forEach(function (name) {
      const oldV = (oldDesc && oldDesc[name]) || "";
      const newV = (newDesc && newDesc[name]) || "";
      if (oldV !== newV) entries.push({ time: now, tool: name, field: "description", old: oldV, new: newV, source: "工具页" });
    });
    const schemaKeys = new Set(Object.keys(oldSchema || {}).concat(Object.keys(newSchema || {})));
    schemaKeys.forEach(function (name) {
      const oldS = JSON.stringify((oldSchema && oldSchema[name]) || {});
      const newS = JSON.stringify((newSchema && newSchema[name]) || {});
      if (oldS !== newS) entries.push({ time: now, tool: name, field: "schema", old: oldS, new: newS, source: "工具页" });
    });
    return entries;
  }

  app.get("/admin/tools", { preHandler: mcpManageAuth }, async (req, reply) => {
    try {
      const manifest = readJsonFileSafe(MCP_TOOLS_MANIFEST, null);
      const config = readJsonFileSafe(MCP_TOOLS_CONFIG, {});
      reply.send({
        manifest: manifest,
        config: config,
        history: readToolsHistory().slice(0, 100),
        config_path: MCP_TOOLS_CONFIG,
        manifest_path: MCP_TOOLS_MANIFEST,
        note: manifest ? null : "工具清单还没生成：请先重启 mcp-tools 服务（或点下方「重启」）"
      });
    } catch (err) {
      console.error("[GET /admin/tools] error:", err.message);
      reply.code(500).send({ error: err.message });
    }
  });

  app.put("/admin/tools", { preHandler: mcpManageAuth }, async (req, reply) => {
    try {
      const body = req.body || {};
      const existing = readJsonFileSafe(MCP_TOOLS_CONFIG, {});
      const oldDisabled = Array.isArray(existing.disabled) ? existing.disabled : [];
      const oldDescriptions = (existing.descriptions && typeof existing.descriptions === "object") ? existing.descriptions : {};
      const oldSchemas = (existing.schemas && typeof existing.schemas === "object") ? existing.schemas : {};
      const disabled = Array.isArray(body.disabled) ? body.disabled.filter(function (n) { return typeof n === "string"; }) : oldDisabled;
      const descriptions = mergeOverrideObj(oldDescriptions, body.descriptions);
      const schemas = mergeOverrideObj(oldSchemas, body.schemas);
      writeJsonFileAtomic(MCP_TOOLS_CONFIG, { disabled: disabled, descriptions: descriptions, schemas: schemas });
      /* [位置:server.js·PUT /admin/tools] [改完说明立即生效] [10-27：工具清单走 30 秒缓存（mcp-tool-loop getToolsForSession），管理台/小手机改完说明原本最多晚半分钟才到 AI；这里改完就清缓存，和「工具集」里其他服务器保存后一致] [注释时间 2026-10-27] */
      try { require("../mcp/mcp-tool-loop").invalidateToolsCache(); } catch (e) { console.warn("[PUT /admin/tools] 清工具缓存失败:", e.message); }
      const history = buildToolsHistory(oldDisabled, oldDescriptions, oldSchemas, disabled, descriptions, schemas);
      // 历史在 appendToolsHistory 内串行化（读-改-写同链），并返回最新历史供展示
      const newestHistory = await appendToolsHistory(history);
      // 配置已热加载生效（tools_server 监控配置文件自动重载），无需重启服务
      const manifest = readJsonFileSafe(MCP_TOOLS_MANIFEST, null);
      reply.send({
        ok: true,
        restart: "hot-reload",
        manifest: manifest,
        config: readJsonFileSafe(MCP_TOOLS_CONFIG, {}),
        history: (newestHistory || readToolsHistory()).slice(0, 100)
      });
    } catch (err) {
      console.error("[PUT /admin/tools] error:", err.message);
      reply.code(500).send({ error: err.message });
    }
  });

  // [位置:server.js·mcpProbeCached] [GET /admin/mcp/servers 探测结果 60 秒缓存 + 并发合并]
  // [11-21：原接口每次都逐台现连探测 5~8 秒，前端 30 秒后台轮询会压垮网关；照 routes/session-mcp.js probeCached 模式，
  // 按服务器配置指纹缓存 60 秒、并发合并、成功才缓存、?refresh=1 强刷、PUT /admin/mcp/servers 后清缓存；返回浅拷贝防下游改写 probe.tools 污染缓存]
  const MCP_PROBE_TTL_MS = 60000;
  const _mcpProbeCache = new Map();
  function mcpProbeCached(server, force) {
    const key = String(server.id || "") + "|" + JSON.stringify([server.url, server.command, server.args, server.env, server.headers, server.transport, server.type]);
    const hit = _mcpProbeCache.get(key);
    if (!force && hit) {
      if (hit.pending) return hit.pending.then((r) => Object.assign({}, r));
      if (Date.now() - hit.at < MCP_PROBE_TTL_MS) return Promise.resolve(Object.assign({}, hit.res));
    }
    const pending = mcpProbeServer(server).then(function (res) {
      if (res && res.connected && !res.error && Array.isArray(res.tools)) _mcpProbeCache.set(key, { at: Date.now(), res: res });
      else _mcpProbeCache.delete(key);
      return Object.assign({}, res);
    }, function (e) { _mcpProbeCache.delete(key); throw e; });
    _mcpProbeCache.set(key, { pending: pending });
    return pending;
  }

  app.get("/admin/mcp/servers", { preHandler: mcpManageAuth }, async (req, reply) => {
    try {
      const force = String((req.query && req.query.refresh) || "") === "1";
      const cfg = JSON.parse(fs.readFileSync(MCP_SERVERS_CONFIG, "utf-8"));
      const list = (cfg.servers || []).map(async function (s) {
        const base = { id: s.id, name: s.name, type: s.type, url: s.url, command: s.command, args: s.args || [], headers: s.headers || {}, enabled: s.enabled !== false };
        // 工具白名单原样带回前端，避免管理台保存时丢失（PUT 端会保留该字段）
        if (Array.isArray(s.allowTools)) base.allowTools = s.allowTools.map(String);
        // 工具级黑名单（聊天端工具查看页的每工具开关）同样带回，避免保存时丢失
        if (Array.isArray(s.blockTools)) base.blockTools = s.blockTools.map(String);
        // 超时配置同样带回前端，整表回存时不丢（PUT 端透传保留）
        if (Number(s.callTimeoutMs) > 0) base.callTimeoutMs = Number(s.callTimeoutMs);
        if (s.retryOnTimeout === true) base.retryOnTimeout = true;
        if (s.enabled === false) return Object.assign(base, { connected: false, tools: [], toolCount: 0, note: "已停用" });
        try {
          const probe = await mcpProbeCached(s, force);
          // 「工具集合」服务器：用 mcp-tools 的 manifest/config 丰富每个工具（启用/描述/参数）
          if (s.name === "工具集合" || /:8771\b/.test(String(s.url || ""))) {
            const manifest = readJsonFileSafe(MCP_TOOLS_MANIFEST, null);
            const tcfg = readJsonFileSafe(MCP_TOOLS_CONFIG, {});
            const disabled = Array.isArray(tcfg.disabled) ? tcfg.disabled : [];
            const descs = (tcfg.descriptions && typeof tcfg.descriptions === "object") ? tcfg.descriptions : {};
            const schemas = (tcfg.schemas && typeof tcfg.schemas === "object") ? tcfg.schemas : {};
            const mtools = (manifest && Array.isArray(manifest.tools)) ? manifest.tools : [];
            const enriched = mtools.map(function (t) {
              const nm = t && t.name;
              const schema = schemas[nm] || (t && t.inputSchema) || null;
              const params = (schema && schema.properties && typeof schema.properties === "object") ? Object.keys(schema.properties) : [];
              return { name: nm, description: (descs[nm] != null ? descs[nm] : (t && t.description) || ""), enabled: disabled.indexOf(nm) < 0, params: params };
            }).filter(function (t) { return t.name; });
            return Object.assign(base, probe, { tools: enriched, toolCount: enriched.length, managedTools: true });
          }
          // 工具全部返回、逐个标 enabled（聊天端工具查看页按此渲染开关）：
          // allowTools 白名单外的 / blockTools 黑名单内的工具注入侧会被滤掉，这里标 enabled:false
          if (Array.isArray(probe.tools)) {
            const allow = Array.isArray(base.allowTools) ? base.allowTools : null;
            const block = Array.isArray(base.blockTools) ? base.blockTools : null;
            probe.tools = probe.tools.map((t) => Object.assign({}, t, {
              enabled: (!allow || allow.indexOf(t && t.name) >= 0) && (!block || block.indexOf(t && t.name) < 0)
            }));
            probe.toolCount = probe.tools.filter((t) => t.enabled !== false).length;
          }
          return Object.assign(base, probe);
        } catch (e) {
          return Object.assign(base, { connected: false, tools: [], toolCount: 0, error: String((e && e.message) || e) });
        }
      });
      const servers = await Promise.all(list);
      // 批注 2026-09-13（审查 S1）：headers 常含 Authorization token，不回明文——
      // 非空值置空并列入 headers_set，PUT 端空值按 id 从旧配置恢复（回传即保留）。
      const safeServers = servers.map(function (s) {
        if (!s || !s.headers || typeof s.headers !== "object") return s;
        const out = Object.assign({}, s, { headers: {} });
        const set = [];
        for (const k of Object.keys(s.headers)) {
          if (String(s.headers[k] || "").trim()) { out.headers[k] = ""; set.push(k); }
          else out.headers[k] = s.headers[k];
        }
        if (set.length) out.headers_set = set;
        return out;
      });
      reply.send({ ok: true, servers: safeServers, config_path: MCP_SERVERS_CONFIG });
    } catch (err) {
      console.error("[GET /admin/mcp/servers] error:", err.message);
      reply.code(500).send({ error: err.message });
    }
  });

  app.put("/admin/mcp/servers", { preHandler: mcpManageAuth }, async (req, reply) => {
    try {
      const body = req.body || {};
      const arr = Array.isArray(body.servers) ? body.servers : [];
      // 批注 2026-09-13（审查 S1）：GET 已不回明文 headers，客户端回传的空值视为「未改动」，
      // 按 id 从旧配置恢复非空值，避免脱敏回写把真实凭据抹掉。
      let _oldServers = [];
      try { _oldServers = (JSON.parse(fs.readFileSync(MCP_SERVERS_CONFIG, "utf-8")).servers) || []; } catch (e) { console.warn('[server.js:4891] optional read failed:', e.message || e); }
      const clean = arr.map(function (s) {
        const o = { id: String(s.id || ""), name: String(s.name || ""), type: String(s.type || "auto"), enabled: s.enabled !== false };
        if (s.url) o.url = String(s.url);
        if (s.command) o.command = String(s.command);
        if (Array.isArray(s.args)) o.args = s.args.map(String);
        if (s.headers && typeof s.headers === "object") {
          const old = _oldServers.find(function (x) { return x && x.id === o.id; });
          const merged = {};
          for (const k of Object.keys(s.headers)) {
            const v = String(s.headers[k] || "").trim();
            merged[k] = v ? v : String((old && old.headers && old.headers[k]) || "");
          }
          if (Object.keys(merged).some(function (k) { return String(merged[k] || "").trim(); })) o.headers = merged;
        }
        // 工具白名单：透传保留（mcp-service.loadTools 据此过滤注入给模型的工具）
        if (Array.isArray(s.allowTools)) o.allowTools = s.allowTools.map(String);
        // 工具级黑名单：透传保留（每工具开关，关闭的工具不注入模型）
        if (Array.isArray(s.blockTools)) o.blockTools = s.blockTools.map(String);
        // 单次调用超时 / 超时重试：透传保留（mcp-client.callTool 读取；此前整表保存会把它们抹掉）
        if (Number(s.callTimeoutMs) > 0) o.callTimeoutMs = Number(s.callTimeoutMs);
        if (s.retryOnTimeout === true) o.retryOnTimeout = true;
        return o;
      }).filter(function (s) { return s.id && s.name; });
      writeJsonFileAtomic(MCP_SERVERS_CONFIG, { servers: clean });
      // [位置:server.js·PUT /admin/mcp/servers·全局关停级联] [全局关掉/删除 MCP 服务器时，同步关掉已有会话与预设里对它的开启规则] [2026-11-26：此前仅写 mcp-servers.json，老会话/预设的 mcp_rules 里若曾被打底成 def=on，sessionClientsByRules 会忽略全局 enabled=false 继续补连并注入工具，导致全局 UI 显示关了但模型仍能调；仅对「从开变关 / 被删」的服务器级联，不影响全局本来就关着、事后在单会话显式点开的服务器]
      try {
        const nextMap = new Map(clean.map(function (s) { return [s.id, s]; }));
        const newlyOff = _oldServers
          .filter(function (s) { return s && s.id && s.enabled !== false && (!nextMap.has(s.id) || nextMap.get(s.id).enabled === false); })
          .map(function (s) { return String(s.id); });
        if (newlyOff.length) {
          const offSet = new Set(newlyOff);
          // 1) 同步关掉已有会话的 session_cfg（mcp_rules 与旧 mcp_on）
          if (fs.existsSync(SESSION_CFG_DIR)) {
            for (const f of fs.readdirSync(SESSION_CFG_DIR)) {
              if (!f.endsWith(".json")) continue;
              const fp = path.join(SESSION_CFG_DIR, f);
              try {
                const o = JSON.parse(fs.readFileSync(fp, "utf-8"));
                if (!o || typeof o !== "object") continue;
                let changed = false;
                if (o.mcp_rules && o.mcp_rules.servers && typeof o.mcp_rules.servers === "object") {
                  for (const id of newlyOff) {
                    const sr = o.mcp_rules.servers[id];
                    if (sr && (sr.def === "on" || (Array.isArray(sr.except) && sr.except.length > 0))) {
                      o.mcp_rules.servers[id] = { def: "off", except: [] };
                      changed = true;
                    }
                  }
                }
                if (Array.isArray(o.mcp_on)) {
                  const kept = o.mcp_on.filter(function (k) { const i = String(k).indexOf("::"); return i < 0 || !offSet.has(String(k).slice(0, i)); });
                  if (kept.length !== o.mcp_on.length) { o.mcp_on = kept; changed = true; }
                }
                if (changed) writeJsonFileAtomic(fp, o);
              } catch (e) { /* 单文件异常不阻断保存 */ }
            }
          }
          // 2) 同步关掉会话预设（config/chat-settings.json -> cfg.sess_presets）
          if (fs.existsSync(CHAT_SETTINGS_FILE)) {
            try {
              const cs = JSON.parse(fs.readFileSync(CHAT_SETTINGS_FILE, "utf-8"));
              const presets = cs && cs.cfg && Array.isArray(cs.cfg.sess_presets) ? cs.cfg.sess_presets : null;
              let csChanged = false;
              if (presets) {
                presets.forEach(function (pr) {
                  if (!pr || typeof pr !== "object") return;
                  if (pr.mcp_rules && pr.mcp_rules.servers && typeof pr.mcp_rules.servers === "object") {
                    newlyOff.forEach(function (id) {
                      const sr = pr.mcp_rules.servers[id];
                      if (sr && (sr.def === "on" || (Array.isArray(sr.except) && sr.except.length > 0))) {
                        pr.mcp_rules.servers[id] = { def: "off", except: [] };
                        csChanged = true;
                      }
                    });
                  }
                  if (Array.isArray(pr.mcps)) {
                    const kept = pr.mcps.filter(function (k) { const i = String(k).indexOf("::"); return i < 0 || !offSet.has(String(k).slice(0, i)); });
                    if (kept.length !== pr.mcps.length) { pr.mcps = kept; csChanged = true; }
                  }
                });
              }
              if (csChanged) writeJsonFileAtomic(CHAT_SETTINGS_FILE, cs);
            } catch (e) { /* 预设文件异常不阻断保存 */ }
          }
        }
      } catch (e) { console.warn("[PUT /admin/mcp/servers] cascade disable failed:", e && e.message); }
      clearMcpClientsCache(); // 强制下次重载
      try { require("../mcp/mcp-service").clearExtraClients(); } catch (e) {}
      _mcpProbeCache.clear(); // 11-21：配置变更清探测缓存
      require("../mcp/mcp-tool-loop").invalidateToolsCache(); // 1026：工具缓存同步失效（原工具指纹缓存已随冻结取消删除）
      reply.send({ ok: true, restart: "hot-reload", count: clean.length });
    } catch (err) {
      console.error("[PUT /admin/mcp/servers] error:", err.message);
      reply.code(500).send({ error: err.message });
    }
  });
};
