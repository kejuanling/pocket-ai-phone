"use strict";
const {
  KNOWN_MODEL_ROLES,
  loadRoleModelsRaw,
  saveRoleModel,
  providerUsable,
} = require("../lib/model-router");

module.exports = function registerAiProvidersAdminRoutes(app, deps) {
  const {
    mcpManageAuth,
    loadAiProviders,
    saveAiProviders,
    readEnvValue,
    isAgyCliProvider,
  } = deps;

  app.get("/admin/ai-providers", { preHandler: mcpManageAuth }, async (req, reply) => {
    try {
      // 批注 2026-09-13（审查 S1）：api_key 不回明文，只回 api_key_set 布尔；PUT 端空值按 id 保留旧值。
      const providers = loadAiProviders().map(function (p) {
        if (!p || typeof p !== "object") return p;
        const has = !!(p.api_key && String(p.api_key).trim());
        const prov = Object.assign({}, p, { api_key: "", api_key_set: has });
        // 1021：Claude 订阅（OAuth）供应商补一个只读状态，前端据此显示「已连接/已过期」。
        // 1022：gemini / codex 走同一套状态（lib/oauth-login 现在也会出 needs_reauth），三家口径一致。
        // token 本体永远不出这个进程。
        {
          const _op = String(p.oauth_provider || "").trim();
          if (isAgyCliProvider(p)) {
            try {
              const _st = require("../lib/agy-cli-bridge").authStatus();
              prov.oauth_status = Object.assign({}, _st, { accounts: _st.connected ? 1 : 0 });
            } catch (e) { prov.oauth_status = { connected: false }; }
          } else if (_op) {
            try {
              // 账号池：默认账号的状态 + 一共挂了几个号；全都没了才算需要重登
              const _list = require("../lib/oauth-pool").list(_op);
              const _main = _list.find(function (x) { return x.account === 'default'; }) || _list[0] || { connected: false };
              prov.oauth_status = Object.assign({}, _main, {
                accounts: _list.length,
                needs_reauth: _list.length ? _list.every(function (x) { return !x.connected || x.needs_reauth; }) : false,
              });
            } catch (e) { prov.oauth_status = { connected: false }; }
          }
        }
        return prov;
      });
      reply.send({ ok: true, providers: providers });
    } catch (err) {
      console.error("[GET /admin/ai-providers] error:", err.message);
      reply.code(500).send({ error: err.message });
    }
  });

  // 2026-09-13 审查修复（前后端不对齐）：前端「自动导入心跳唤醒模型」此前期望从 /admin/env
  // 拿 TARGET_API_KEY 明文，但该接口出于安全从不回密钥（响应结构也对不上），该功能自上线起
  // 永不生效。改为后端专属端点：密钥不出服务器，前端只在供应商列表为空时触发导入。
  app.post("/admin/ai-providers/import-heartbeat", { preHandler: mcpManageAuth }, async (req, reply) => {
    try {
      const list = loadAiProviders();
      if (list.length) { reply.send({ ok: true, imported: false, reason: "已有供应商，跳过导入" }); return; }
      const url = readEnvValue("TARGET_API_URL");
      const key = readEnvValue("TARGET_API_KEY");
      const model = readEnvValue("MODEL_NAME") || "deepseek-v4-flash-vision-exp";
      if (!url || !key) { reply.send({ ok: true, imported: false, reason: "缺少 TARGET_API_URL/TARGET_API_KEY 配置" }); return; }
      const prov = {
        id: "p_" + Date.now().toString(36) + Math.floor(Math.random() * 1e4).toString(36),
        name: model || "心跳唤醒模型", api_url: url, api_key: key, model: model, models: [model], enabled: true
      };
      saveAiProviders([prov]);
      console.log("[ai-providers] 已自动导入心跳唤醒模型作为聊天模型（model=" + model + "）");
      reply.send({ ok: true, imported: true });
    } catch (err) {
      console.error("[import-heartbeat] error:", err.message);
      reply.code(500).send({ error: err.message });
    }
  });

  app.put("/admin/ai-providers", { preHandler: mcpManageAuth }, async (req, reply) => {  try {
      const arr = Array.isArray(req.body && req.body.providers) ? req.body.providers : [];
      // 批注 2026-09-13（审查 S1）：GET 已不回明文 api_key，客户端回传空值视为「未改动」，
      // 按 id 从旧配置恢复，避免脱敏回写抹掉真实凭据（也顺带修复「编辑不改 key 即被清空」）。
      const oldList = loadAiProviders();
      const clean = arr.map(function (p) {
        const o = { id: String(p.id || ""), name: String(p.name || ""), enabled: p.enabled !== false };
        if (p.api_url || p.base_url) o.api_url = String(p.api_url || p.base_url);
        if (p.api_key && String(p.api_key).trim()) {
          o.api_key = String(p.api_key);
        } else {
          const old = oldList.find(function (x) { return x && x.id === o.id && x.api_key; });
          if (old) o.api_key = String(old.api_key);
        }
        if (p.is_default === true || p.is_default === "true") o.is_default = true;
        if (p.profile && String(p.profile).trim()) o.profile = String(p.profile).trim();
        if (p.balance_url && String(p.balance_url).trim()) o.balance_url = String(p.balance_url).trim();
        // 1021：Claude 订阅（OAuth）供应商的鉴权与上游形状。
        // token 不在这里存，由 /root/claude-oauth/token.json + lib/claude-token 管理。
        ["auth_type", "oauth_provider", "oauth_proxy", "anthropic_base", "anthropic_beta"].forEach(function (k) {
          if (p[k] !== undefined && p[k] !== null && String(p[k]).trim()) o[k] = String(p[k]).trim();
        });
        if (p.via_anthropic_proxy === true || p.via_anthropic_proxy === "true") o.via_anthropic_proxy = true;
        ["max_tokens", "thinking_budget"].forEach(function (k) {
          const n = Number(p[k]);
          if (Number.isInteger(n) && n > 0) o[k] = n;
        });
        let _models = [];
        if (Array.isArray(p.models)) _models = p.models.map(function(s){ return String(s).trim(); }).filter(Boolean);
        else if (p.model) _models = [String(p.model).trim()].filter(Boolean);
        if (_models.length) o.models = _models;
        if (p.model) o.model = String(p.model).trim();
        else if (_models.length) o.model = _models[0];
        else o.model = "";
        // 1019 修复：前端 payload 不管理的服务端专属字段，按 id 从旧配置带回（否则每次全量 PUT 都会把它们抹掉，
        // 与 10-01 profile/balance_url 事故同类；kimi/kimiplan 的 sampling_override 曾因此在管理页点一次开关就丢失）。
        // 仅白名单透传：前端若显式传了同名字段则以前端为准。新增服务端专属字段时在此补一项。
        const _oldP = oldList.find(function (x) { return x && x.id === o.id; });
        // 2026-10-24 需求 37：每个模型自己的「走代理」开关（高级设置）→ 供应商的 proxy_models 数组；只留还在 models 里的；前端没传就从旧配置带回，传了空数组 = 全部关掉
        if (Array.isArray(p.proxy_models)) {
          const _pm = p.proxy_models.map(function (s) { return String(s).trim(); }).filter(function (m) { return m && _models.indexOf(m) >= 0; });
          if (_pm.length) o.proxy_models = _pm;
        } else if (_oldP && Array.isArray(_oldP.proxy_models)) {
          o.proxy_models = _oldP.proxy_models.filter(function (m) { return _models.indexOf(m) >= 0; });
          if (!o.proxy_models.length) delete o.proxy_models;
        }
        // 2026-10-27 图片转写：高级设置「直接看图」的模型清单；保存口径与 proxy_models 一致
        if (Array.isArray(p.vision_models)) {
          const _vm = p.vision_models.map(function (s) { return String(s).trim(); }).filter(function (m) { return m && _models.indexOf(m) >= 0; });
          if (_vm.length) o.vision_models = _vm;
        } else if (_oldP && Array.isArray(_oldP.vision_models)) {
          o.vision_models = _oldP.vision_models.filter(function (m) { return _models.indexOf(m) >= 0; });
          if (!o.vision_models.length) delete o.vision_models;
        }
        ["sampling_override"].forEach(function (k) {
          if (p[k] !== undefined && p[k] !== null && typeof p[k] === "object") o[k] = p[k];
          else if (_oldP && _oldP[k] !== undefined) o[k] = _oldP[k];
        });
        // 2026-10-22：订阅登录类的鉴权字段同理——前端漏带就从旧配置带回，别让回存把 Claude 订阅抹成「没有凭证」
        // （事故：phone 配置页 pvFrom 没带 oauth_provider，改存一次就丢，providerHasCredential 变 false，会话静默回退默认模型）
        if (p.use_agy_cli === true || p.use_agy_cli === "true") o.use_agy_cli = true;
        else if (p.use_agy_cli === false || p.use_agy_cli === "false") o.use_agy_cli = false;
        ["oauth_provider", "via_anthropic_proxy", "auth_type", "use_agy_cli", "oauth_proxy", "anthropic_base", "anthropic_beta", "max_tokens", "thinking_budget"].forEach(function (k) {
          if (o[k] === undefined && _oldP && _oldP[k] !== undefined) o[k] = _oldP[k];
        });
        return o;
      }).filter(function (p) { return p.name && p.api_url; });
      saveAiProviders(clean);
      reply.send({ ok: true, restart: "hot-reload", count: clean.length });
    } catch (err) {
      console.error("[PUT /admin/ai-providers] error:", err.message);
      reply.code(500).send({ error: err.message });
    }
  });

  // ===== 供应商测试连接（2026-09-30）：GET /models 优先（零消耗），不支持则回退最小 chat 请求 =====
  function provBaseOf(urlStr) {
    const u = String(urlStr || "").trim();
    if (!u) return "";
    // 去掉尾部路径（/chat/completions 或 /messages），得到基地址
    let b = u;
    if (b.endsWith("/chat/completions")) b = b.slice(0, -"/chat/completions".length);
    else if (b.endsWith("/messages")) b = b.slice(0, -"/messages".length);
    return b.replace(/\/+$/, "");
  }
  app.post("/admin/providers/test", { preHandler: mcpManageAuth }, async (req, reply) => {
    const body = (req.body && typeof req.body === "object") ? req.body : {};
    let apiUrl = String(body.api_url || "").trim(), apiKey = String(body.api_key || "").trim(), model = String(body.model || "").trim();
    let profile = String(body.profile || "").trim() || "default";
    if (body.id) {
      const p = loadAiProviders().find(function (x) { return x && String(x.id) === String(body.id); });
      if (p) { apiUrl = String(p.api_url || ""); apiKey = String(p.api_key || ""); model = String(p.model || ""); profile = String(p.profile || "") || "default"; }
    }
    if (!apiUrl || !apiKey) return reply.code(400).send({ ok: false, error: "缺少 API 地址或 Key" });
    const base = provBaseOf(apiUrl);
    const started = Date.now();
    const lat = function () { return Date.now() - started; };
    try {
      if (profile === "claude") {
        // Anthropic 原生：POST {base}/v1/messages（若 base 已含 /v1 等版本段则不重复拼 /v1）
        const _cb = base || apiUrl;
        const url = /\/v\d+$/.test(_cb) ? (_cb + "/messages") : (_cb + "/v1/messages");
        const ctrl = new AbortController(); const t = setTimeout(function(){ ctrl.abort(); }, 15000);
        const resp = await fetch(url, { method: "POST", signal: ctrl.signal, headers: { "Content-Type": "application/json", "x-api-key": apiKey, "anthropic-version": "2023-06-01" }, body: JSON.stringify({ model: model || "claude-3-5-sonnet-latest", max_tokens: 1, messages: [{ role: "user", content: "hi" }] }) });
        clearTimeout(t);
        if (resp.ok) return reply.send({ ok: true, latency_ms: lat(), note: "连通（Anthropic /v1/messages）" });
        const j = await resp.json().catch(function(){ return {}; });
        return reply.send({ ok: false, latency_ms: lat(), error: (j && (j.error && (j.error.message || j.error.type))) || ("HTTP " + resp.status) });
      }
      // OpenAI 兼容：先 GET /models（免费）
      try {
        const url = base + "/models";
        const ctrl = new AbortController(); const t = setTimeout(function(){ ctrl.abort(); }, 15000);
        const resp = await fetch(url, { method: "GET", signal: ctrl.signal, headers: { "Authorization": "Bearer " + apiKey } });
        clearTimeout(t);
        if (resp.ok) {
          const j = await resp.json().catch(function(){ return {}; });
          const n = (j && Array.isArray(j.data)) ? j.data.length : 0;
          return reply.send({ ok: true, latency_ms: lat(), note: "连通（GET /models" + (n ? "，拉取 " + n + " 个模型）" : "）") });
        }
      } catch (e) { /* 网络异常走 chat 回退 */ }
      // 回退最小 chat 请求
      const url = base + "/chat/completions";
      const ctrl = new AbortController(); const t = setTimeout(function(){ ctrl.abort(); }, 20000);
      const resp = await fetch(url, { method: "POST", signal: ctrl.signal, headers: { "Content-Type": "application/json", "Authorization": "Bearer " + apiKey }, body: JSON.stringify({ model: model || "default", max_tokens: 1, messages: [{ role: "user", content: "hi" }] }) });
      clearTimeout(t);
      if (resp.ok) return reply.send({ ok: true, latency_ms: lat(), note: "连通（最小 chat 请求）" });
      const j = await resp.json().catch(function(){ return {}; });
      return reply.send({ ok: false, latency_ms: lat(), error: (j && (j.error && (j.error.message || j.error.type))) || ("HTTP " + resp.status) });
    } catch (err) {
      return reply.send({ ok: false, latency_ms: lat(), error: "请求失败：" + (err && err.name === "AbortError" ? "超时(15s)" : (err && err.message || err)) });
    }
  });

  // ===== 供应商余额查询（2026-09-30）：读 balance_url，兼容 DeepSeek / one-api 等格式 =====
  function pickBalance(json) {
    if (json == null) return null;
    // DeepSeek 官方：{ balance_infos:[{total_balance, currency,...}] }
    if (Array.isArray(json.balance_infos) && json.balance_infos.length) {
      const b = json.balance_infos[0];
      return { balance: b.total_balance, currency: b.currency || "CNY" };
    }
    // StepFun 官方（2026-10-07 实测）：{object:"account",type:"prepaid",balance:14.35,total_cash_balance,total_voucher_balance}
    if (json.object === "account" && (typeof json.balance === "number" || (typeof json.balance === "string" && String(json.balance).trim() !== ""))) {
      return { balance: json.balance, currency: "CNY" };
    }
    // one-api/new-api 系：{ balance, quota } 或 { data:{balance} }
    for (const k of ["balance", "total_balance", "amount", "balance_usd"]) {
      if (typeof json[k] === "number" || typeof json[k] === "string") {
        if (String(json[k]).trim() !== "") return { balance: json[k], currency: "USD" };
      }
    }
    if (json.data && typeof json.data === "object") {
      // Kimi 官方（2026-10-01 实测）：{code,data:{available_balance(元),cash_balance,...}}
      if (typeof json.data.available_balance === "number") return { balance: json.data.available_balance, currency: "CNY" };
      // OpenRouter（2026-10-01 实测）：{data:{limit_remaining,limit,usage,...}}——limit_remaining=剩余信用额度
      if (typeof json.data.limit_remaining === "number" && typeof json.data.limit === "number") return { balance: json.data.limit_remaining, currency: "USD" };
      return pickBalance(json.data);
    }
    // MiniMax Token Plan（2026-10-07 实测）：{model_remains:{...},base_resp:{status_code,status_msg}}；未开通返回 status_code 2062
    if (json.base_resp && typeof json.base_resp === "object") {
      const sc = json.base_resp.status_code;
      if (sc != null && String(sc) !== "0") {
        return { balance: null, note: String(json.base_resp.status_msg || ("套餐状态码 " + sc)) };
      }
      if (json.model_remains && typeof json.model_remains === "object") {
        const keys = Object.keys(json.model_remains);
        if (keys.length) {
          const v = json.model_remains[keys[0]];
          const b = (v && typeof v === "object") ? (v.remaining != null ? v.remaining : (v.quota != null ? v.quota : null)) : (typeof v === "number" ? v : null);
          if (b != null) return { balance: b, currency: "CNY", note: "MiniMax 套餐剩余（" + keys[0] + "）" };
        }
      }
      return null;
    }
    return null;
  }
  /* [位置:server.js·POST /admin/providers/models] [拉取供应商模型列表] [服务端用已保存的 Key 转发 GET /models，前端不用再填 Key，也不受浏览器跨域限制；响应与日志都不含 Key] [注释时间 2026-10-21] */
  app.post("/admin/providers/models", { preHandler: mcpManageAuth }, async (req, reply) => {
    const body = (req.body && typeof req.body === "object") ? req.body : {};
    let apiUrl = String(body.api_url || "").trim(), apiKey = String(body.api_key || "").trim();
    let profile = String(body.profile || "").trim() || "default", oauth = "";
    let p = null;
    if (body.id) {
      p = loadAiProviders().find(function (x) { return x && String(x.id) === String(body.id); }) || null;
      if (p) {
        apiUrl = String(p.api_url || p.base_url || apiUrl);
        if (!apiKey) apiKey = String(p.api_key || "");   // 表单里显式填了就以填的为准（改 Key 试拉）
        profile = String(p.profile || "") || profile;
        oauth = String(p.oauth_provider || "");
      }
    }
    /* [位置:server.js·POST /admin/providers/models 订阅类分支] [订阅登录类也能拉模型目录] [11-17：原来这里一律回「没有模型列表接口」，但上游其实都能列（Gemini 订阅走 antigravity 的 fetchAvailableModels、Grok 订阅走 api.x.ai/v1/models），只是没有 Key 也没有 /models 这种通用接口；改成转给 routes/oauth-proxy 的 listSubscriptionModels，由它按供应商取目录并滤掉内部/出图出片 id。Claude 订阅对 OAuth 令牌 403，仍旧只能手动加，错误原话透出] [注释时间 2026-11-17；改动 2026-11-20：把 p 提到外层作用域，修复 listSubscriptionModels(p) ReferenceError] */
    if (oauth || /\/internal\//.test(apiUrl)) {
      if (!body.id || !p) return reply.send({ ok: false, error: "订阅登录类供应商要先保存，再拉目录" });
      try {
        const oauthProxy = require("./oauth-proxy");
        const r = await oauthProxy._internal.listSubscriptionModels(p);
        return reply.send({ ok: true, models: r.models, provider: r.provider });
      } catch (e) {
        return reply.send({ ok: false, error: String((e && e.message) || e) });
      }
    }
    if (!apiUrl) return reply.code(400).send({ ok: false, error: "缺少 API 地址" });
    if (!apiKey) return reply.send({ ok: false, error: "这个供应商还没有保存 Key" });
    const base = provBaseOf(apiUrl);
    const hasVer = /\/v\d+$/.test(base);
    const isClaude = profile === "claude";
    const headers = isClaude ? { "x-api-key": apiKey, "anthropic-version": "2023-06-01" } : { "Authorization": "Bearer " + apiKey };
    const urls = isClaude ? [(hasVer ? base : base + "/v1") + "/models?limit=1000"] : (hasVer ? [base + "/models"] : [base + "/models", base + "/v1/models"]);
    let lastErr = "没拉到";
    for (const url of urls) {
      try {
        const ctrl = new AbortController(); const t = setTimeout(function () { ctrl.abort(); }, 15000);
        const resp = await fetch(url, { method: "GET", signal: ctrl.signal, headers: headers });
        clearTimeout(t);
        if (resp.ok) {
          const j = await resp.json().catch(function () { return {}; });
          const arr = (j && (j.data || j.models)) || [];
          const ids = (Array.isArray(arr) ? arr : []).map(function (x) { return typeof x === "string" ? x : (x && (x.id || x.model || x.name)); }).filter(Boolean);
          return reply.send({ ok: true, models: ids });
        }
        lastErr = (resp.status === 401 || resp.status === 403) ? ("Key 被对方拒绝（HTTP " + resp.status + "）") : ("HTTP " + resp.status);
        if (resp.status === 401 || resp.status === 403) break;
      } catch (e) { lastErr = (e && e.name === "AbortError") ? "对方 15 秒没响应" : String((e && e.message) || e); }
    }
    return reply.send({ ok: false, error: lastErr });
  });
  app.post("/admin/providers/balance", { preHandler: mcpManageAuth }, async (req, reply) => {
    const body = (req.body && typeof req.body === "object") ? req.body : {};
    const id = String(body.id || "").trim();
    if (!id) return reply.code(400).send({ ok: false, error: "缺少供应商 id" });
    const p = loadAiProviders().find(function (x) { return x && String(x.id) === id; });
    if (!p) return reply.code(404).send({ ok: false, error: "供应商不存在" });
    // 2026-10-01：接受前端按类型预设传来的兜底余额接口（历史保存值被 PUT 副作用抹掉/从未填写时，列表按钮也能直接查）
    const bu = String((body.balance_url && String(body.balance_url).trim()) || p.balance_url || "").trim();
    if (!bu) return reply.send({ ok: false, error: "该供应商未配置余额接口" });
    if (!p.api_key) return reply.send({ ok: false, error: "供应商未配置 API Key" });
    const started = Date.now();
    try {
      const ctrl = new AbortController(); const t = setTimeout(function(){ ctrl.abort(); }, 15000);
      const resp = await fetch(bu, { method: "GET", signal: ctrl.signal, headers: { "Authorization": "Bearer " + String(p.api_key), "Accept": "application/json" } });
      clearTimeout(t);
      if (!resp.ok) return reply.send({ ok: false, error: "余额接口 HTTP " + resp.status });
      const j = await resp.json().catch(function(){ return {}; });
      const hit = pickBalance(j);
      if (hit) return reply.send({ ok: true, balance: hit.balance, currency: hit.currency, note: hit.note || "", latency_ms: Date.now() - started });
      return reply.send({ ok: false, error: "无法解析余额（接口返回格式未知）", raw: JSON.stringify(j).slice(0, 300) });
    } catch (err) {
      return reply.send({ ok: false, error: "余额查询失败：" + (err && err.name === "AbortError" ? "超时(15s)" : (err && err.message || err)) });
    }
  });

  // ---- 按用途路由模型：列出所有用途当前选择 + 可用供应商/模型（供设置页渲染） ----
  app.get("/admin/model-roles", { preHandler: mcpManageAuth }, async (req, reply) => {
    try {
      /* [位置:server.js·GET /admin/model-roles providers 过滤] [可用判据与 model-router 收拢对齐] [11-14 审查 C 批第 2 块：原过滤要求 p.api_key，订阅类供应商（Claude/Gemini 订阅走内部代理、配置里没有 api_key 字段）在「用途模型」下拉里永远不出现——而 resolveExplicitModel 早已按 providerUsable（api_key 或订阅类凭据）放行，选不了是链路断在数据源。改与 model-router 同判据，普通供应商显示不变，只是把订阅类补进来] [注释时间 2026-11-14] */
      const providers = loadAiProviders().filter(function (p) {
        return providerUsable(p);
      }).map(function (p) {
        return {
          id: p.id, name: p.name, is_default: p.is_default === true,
          models: Array.isArray(p.models) && p.models.length ? p.models : (p.model ? [p.model] : [])
        };
      });
      const rm = loadRoleModelsRaw();
      const out = {};
      Object.keys(KNOWN_MODEL_ROLES).forEach(function (role) {
        const e = rm[role] || {};
        const prov = e.provider_id ? providers.find(function (x) { return x.id === e.provider_id; }) : null;
        out[role] = {
          label: KNOWN_MODEL_ROLES[role],
          provider_id: e.provider_id || "",
          model: e.model || "",
          provider_name: prov ? prov.name : "",
          model_display: (prov && e.model) ? e.model : "（跟随聊天模型）"
        };
      });
      reply.send({ ok: true, roles: out, providers: providers });
    } catch (err) {
      console.error("[GET /admin/model-roles] error:", err.message);
      reply.code(500).send({ error: err.message });
    }
  });

  // 设置单个用途的模型（provider_id/model 均空 = 跟随全局聊天模型）
  app.put("/admin/model-roles/:role", { preHandler: mcpManageAuth }, async (req, reply) => {
    try {
      const role = String(req.params.role || "");
      if (!KNOWN_MODEL_ROLES[role]) return reply.code(400).send({ error: "unknown role: " + role });
      const providerId = String((req.body && req.body.provider_id) || "").trim();
      const modelName = String((req.body && req.body.model) || "").trim();
      if (!saveRoleModel(role, { provider_id: providerId, model: modelName })) {
        return reply.code(400).send({ error: "save failed" });
      }
      reply.send({ ok: true, restart: "hot-reload" });
    } catch (err) {
      console.error("[PUT /admin/model-roles] error:", err.message);
      reply.code(500).send({ error: err.message });
    }
  });

  /* [位置:server.js·GET /internal/models] [启用中的供应商与模型清单] [随手记 #24：yun-mcp-v2 的 models 工具转调这口（鉴权走全局 /internal 钩子的 x-internal-key），判据与设置页 /admin/model-roles 同源（model-router.listEnabledModels），只回名字与模型，不带密钥] [注释时间 2026-11-14] */
  app.get("/internal/models", async (req, reply) => {
    reply.send({ ok: true, providers: require("../lib/model-router").listEnabledModels() });
  });
};
