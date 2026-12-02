'use strict';
/* [位置:routes/context-compaction.js] [上下文压缩与标星管理路由] [从 server.js 批 5 拆出的 15 条 /admin/context-compaction/* 路由，保持原逻辑与接口协议完全不变] [注释时间 2026-12-01] */
const fs = require('fs-extra');
const path = require('path');

module.exports = function (app, deps) {
  const {
    basicAuth,
    baseDir,
    contextCompactor,
    contextReplacements,
    conversationState,
    buildUnifiedReplacementPreview,
    compactionLogMatch,
    getCompactionLogs,
    setCompactionLogs,
    persistCompactionLogs,
    getLastLLMMessages,
  } = deps;

  app.get("/admin/context-compaction/preview", { preHandler: basicAuth }, async (req, reply) => {
    try {
      const includeMessages = req.query.includeMessages === "1";
      const excludeGapMsgs = req.query.excludeGapMsgs === "1";
      const out = buildUnifiedReplacementPreview(includeMessages, excludeGapMsgs);
      /* [位置:routes/context-compaction.js·GET /admin/context-compaction/preview] [会话级状态机模型合并进概览 config] [带 session_id 时合并会话级模型配置到概览 config，不带时保持全局默认] [注释时间 2026-12-01] */
      const sid = req.query && (req.query.session_id || req.query.session);
      if (sid && out && out.config) {
        const m = require("../lib/session-cfg").createSessionCfg(baseDir).readCompactionModel(String(sid));
        out.config = Object.assign({}, out.config, { compaction_model_provider: (m && m.provider_id) || "", compaction_model: (m && m.model) || "" });
      }
      reply.send(out);
    } catch (err) {
      reply.code(500).send({ error: err.message });
    }
  });

  // 编号范围预览（1-based）：返回范围内每条原文，供未覆盖区滚动窗使用
  app.get("/admin/context-compaction/range-preview", { preHandler: basicAuth }, async (req, reply) => {
    try {
      const start = Number(req.query.start);
      const end = Number(req.query.end);
      const limit = req.query.limit !== undefined ? Number(req.query.limit) : 0;
      const offset = req.query.offset !== undefined ? Number(req.query.offset) : 0;
      const out = contextCompactor.rangePreview(start, end, { limit: limit, offset: offset });
      /* [位置:routes/context-compaction.js·range-preview] [附上实际送入模型的字数] [状态机页按字数提示分块，走 conversation-state 的 formatMessages 口径含工具调用结果] [注释时间 2026-12-01] */
      try {
        const sid = String((req.query && (req.query.session_id || req.query.session)) || "").trim();
        out.chars = conversationState.rangeCharsOf(sid, start, end);
      } catch (e) { out.chars = 0; }
      reply.send(out);
    } catch (err) {
      reply.code(500).send({ error: err.message });
    }
  });

  // 读取压缩参数配置
  app.get("/admin/context-compaction/config", { preHandler: basicAuth }, async (req, reply) => {
    try {
      const cfg = contextCompactor.loadConfig();
      const sid = req.query && (req.query.session_id || req.query.session);
      if (sid) {
        const sc = require("../lib/session-cfg").createSessionCfg(baseDir);
        const m = sc.readCompactionModel(String(sid));
        cfg.compaction_model_provider = (m && m.provider_id) || "";
        cfg.compaction_model = (m && m.model) || "";
        cfg.compaction_prompt_id = sc.readCompactionPrompt(String(sid)) || "";
      }
      reply.send(cfg);
    } catch (err) {
      reply.code(500).send({ error: err.message });
    }
  });

  // 保存压缩参数配置
  app.post("/admin/context-compaction/config", { preHandler: basicAuth }, async (req, reply) => {
    try {
      const body = (req.body && typeof req.body === "object") ? req.body : {};
      const sid = req.query && (req.query.session_id || req.query.session);
      let mdl = null;
      if (sid && (body.compaction_model !== undefined || body.compaction_model_provider !== undefined)) {
        mdl = { provider_id: String(body.compaction_model_provider || ""), model: String(body.compaction_model || "") };
        delete body.compaction_model;
        delete body.compaction_model_provider;
        require("../lib/session-cfg").createSessionCfg(baseDir).saveCompactionModel(String(sid), mdl.provider_id, mdl.model);
      }
      const r = contextCompactor.saveConfig(body);
      if (!r.ok && !mdl) return reply.code(400).send({ error: r.message });
      const cfg = Object.assign(r.ok ? r.config : contextCompactor.loadConfig(), mdl ? { compaction_model_provider: mdl.provider_id, compaction_model: mdl.model } : {});
      reply.send({ ok: true, config: cfg });
    } catch (err) {
      reply.code(500).send({ error: err.message });
    }
  });

  // 重要内容标记（前端按消息 key 标记，引擎 buildCompactionPrompt 会重点保留）
  app.post("/admin/context-compaction/mark", { preHandler: basicAuth }, async (req, reply) => {
    const body = req.body || {};
    const key = String(body.msg_id || body.key || "").trim();
    if (!key) return reply.code(400).send({ error: "msg_id/key 无效" });
    const altKey = String(body.key || "").trim();
    try {
      let content = String(body.content || "");
      let role = String(body.role || "").trim();
      if (!content.trim()) {
        content = "";
        try {
          const items = (contextReplacements.loadItems ? contextReplacements.loadItems() : []) || [];
          for (const it of items) {
            const matched = Array.isArray(it.matched) ? it.matched : [];
            for (const m of matched) {
              if (!m) continue;
              let k = null;
              try { k = contextReplacements.contentKey(m); } catch (e) { console.error('[routes/context-compaction.js:mark]', e.message || e); }
              if (k === key) {
                content = typeof m.content === "string" ? m.content : (Array.isArray(m.content) ? m.content.map(function (p) { return p && (p.text || p.content) || ""; }).join("") : "");
                role = m.role || "";
                break;
              }
            }
            if (content) break;
          }
        } catch (e) { /* 查找失败不阻断标星 */ }
      }
      const markRes = contextReplacements.setMark(key, body.marked === true, { content: content, role: role, msg_time: String(body.msg_time || ""), alt_key: body.marked === true ? "" : altKey });
      if (!markRes || markRes.ok === false) {
        return reply.code(400).send({ error: (markRes && markRes.error) || "标星失败" });
      }
      reply.send({ ok: true, key: key, marked: markRes.marked !== false });
    } catch (err) {
      reply.code(500).send({ error: err.message });
    }
  });

  // 容量提醒提示词（会话超上限时塞给 AI 的整条提醒；独立配置，与压缩提示词互不关联）
  app.get("/admin/context-compaction/ctx-limit-prompt", { preHandler: basicAuth }, async (req, reply) => {
    try {
      reply.send({ template: contextCompactor.loadCtxLimitPrompt() });
    } catch (err) {
      reply.send({ error: err.message });
    }
  });

  app.post("/admin/context-compaction/ctx-limit-prompt", { preHandler: basicAuth }, async (req, reply) => {
    try {
      const r = contextCompactor.saveCtxLimitPrompt(req.body && req.body.template);
      if (!r.ok) return reply.code(400).send({ error: r.message });
      reply.send({ ok: true, template: r.template });
    } catch (err) {
      reply.code(400).send({ error: err.message });
    }
  });

  app.delete("/admin/context-compaction/ctx-limit-prompt", { preHandler: basicAuth }, async (req, reply) => {
    try {
      const r = contextCompactor.resetCtxLimitPrompt();
      reply.send(r);
    } catch (err) {
      reply.code(500).send({ error: err.message });
    }
  });

  // 状态机提示词多套清单：GET = 全部套 + 本会话选中；POST = save/delete/select
  app.get("/admin/context-compaction/prompts", { preHandler: basicAuth }, async (req, reply) => {
    try {
      /* [位置:routes/context-compaction.js·GET /admin/context-compaction/prompts] [多套状态机提示词读] [清单与本会话选中一次带回，选中的套已删时返回空与生效侧回落口径一致] [注释时间 2026-12-01] */
      const sid = String((req.query && (req.query.session_id || req.query.session)) || "").trim();
      const list = conversationState.listPrompts();
      let selected = "";
      if (sid) {
        const pid = require("../lib/session-cfg").createSessionCfg(baseDir).readCompactionPrompt(sid);
        if (pid && list.some((p) => p && p.id === pid)) selected = pid;
      }
      reply.send({ list: list, selected: selected });
    } catch (err) {
      reply.code(500).send({ error: err.message });
    }
  });

  app.post("/admin/context-compaction/prompts", { preHandler: basicAuth }, async (req, reply) => {
    const body = (req.body && typeof req.body === "object") ? req.body : {};
    const action = String(body.action || "");
    try {
      /* [位置:routes/context-compaction.js·POST /admin/context-compaction/prompts] [多套状态机提示词写] [save/delete 走清单函数，select 校验存在性后写入 session_cfg] [注释时间 2026-12-01] */
      if (action === "save") {
        const rec = conversationState.savePromptRec(body.id, body.name, body.system, body.user_template);
        return reply.send({ ok: true, rec: rec, list: conversationState.listPrompts() });
      }
      if (action === "delete") {
        if (!conversationState.deletePromptRec(body.id)) return reply.code(404).send({ error: "这套提示词不存在或已删过" });
        return reply.send({ ok: true, list: conversationState.listPrompts() });
      }
      if (action === "select") {
        const sid = String((req.query && (req.query.session_id || req.query.session)) || "").trim();
        if (!sid) return reply.code(400).send({ error: "select 需要 session_id" });
        const id = String(body.id || "").trim();
        if (id && !conversationState.listPrompts().some((p) => p && p.id === id)) {
          return reply.code(404).send({ error: "这套提示词不存在" });
        }
        const selected = require("../lib/session-cfg").createSessionCfg(baseDir).saveCompactionPrompt(sid, id);
        return reply.send({ ok: true, selected: selected });
      }
      return reply.code(400).send({ error: "action 要是 save / delete / select" });
    } catch (err) {
      reply.code(500).send({ error: err.message });
    }
  });

  // 状态机「自动分块」的切点计算（只算切点、不建块）
  app.post("/admin/context-compaction/blocks", { preHandler: basicAuth }, async (req, reply) => {
    const body = req.body || {};
    const action = String(body.action || "");
    try {
      if (action !== "split_range") {
        return reply.code(400).send({ error: "只支持 action=split_range（dryRun，只算切点）；压缩块的手工管理已下线" });
      }
      if (body.dryRun !== true) {
        return reply.code(400).send({ error: "自动分块只支持 dryRun（只算切点，供状态机并入用）" });
      }
      const start = Number(body.start);
      const end = Number(body.end);
      const gapMinutes = Number(body.gapMinutes);
      if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start) {
        return reply.code(400).send({ error: "start/end 必须是 start<=end 的正整数（编号 1-based）" });
      }
      const ccCfg = contextCompactor.loadConfig ? (contextCompactor.loadConfig() || {}) : {};
      const r = contextReplacements.splitRangeByGaps(start - 1, end - 1, {
        gapMinutes: gapMinutes,
        chunkSize: Number(body.chunkSize) || Number(ccCfg.compaction_chunk_size) || 100,
        chunkMin: Number(body.chunkMin) || Number(ccCfg.compaction_chunk_min) || 40,
        chunkMax: Number(body.chunkMax) || Number(ccCfg.compaction_chunk_max) || 160,
        dryRun: true
      });
      if (!r.ok) return reply.send({ ok: false, message: r.message });
      return reply.send({
        ok: true, action: "split_range", count: r.count, gapMinutes: gapMinutes,
        segments: r.segments || [],
        dryRun: true
      });
    } catch (err) {
      reply.code(500).send({ error: err.message });
    }
  });

  app.get("/admin/context-compaction/logs", { preHandler: basicAuth }, (req, reply) => {
    const compactionLogs = getCompactionLogs();
    reply.send({ logs: compactionLogs, max: compactionLogs.length });
  });

  /* [位置:routes/context-compaction.js·logs/clear] [清空本会话日志] [仅删目标会话的非 pending 日志记录，保留其他会话、后台任务与运行中条目] [注释时间 2026-12-01] */
  app.post("/admin/context-compaction/logs/clear", { preHandler: basicAuth }, (req, reply) => {
    const sid = String((req.body && req.body.session) || "").trim();
    if (!sid) return reply.code(400).send({ error: "缺少 session（只支持清本会话日志）" });
    const compactionLogs = getCompactionLogs();
    const before = compactionLogs.length;
    const r = compactionLogMatch.clearSession(compactionLogs, sid);
    setCompactionLogs(r.logs);
    persistCompactionLogs();
    reply.send({ ok: true, removed: r.removed, kept: r.kept, left: r.logs.length, before: before });
  });

  // 标星列表（含 in_context 标记）
  app.get("/admin/context-compaction/marked-list", { preHandler: basicAuth }, async (req, reply) => {
    try {
      const res = contextReplacements.listMarked();
      try {
        const norm = function (s) { return String(s || "").toLowerCase().replace(/\s+/g, ""); };
        const lastLLMMessages = getLastLLMMessages();
        let captureText = "";
        if (Array.isArray(lastLLMMessages)) {
          captureText = lastLLMMessages.map(function (m) {
            const c = m && m.content;
            if (typeof c === "string") return c;
            if (Array.isArray(c)) return c.map(function (p) { return (p && typeof p.text === "string") ? p.text : ""; }).join("");
            return "";
          }).join("\n");
          captureText = norm(captureText);
        }
        if (captureText) {
          (res.results || []).forEach(function (r) {
            const full = norm(r.content);
            if (!full) { r.in_context = false; return; }
            const probe = full.length > 100 ? full.slice(0, 100) : full;
            r.in_context = captureText.indexOf(probe) >= 0;
          });
        } else {
          (res.results || []).forEach(function (r) { r.in_context = false; });
        }
      } catch (e) {
        (res.results || []).forEach(function (r) { if (r.in_context === undefined) r.in_context = false; });
      }
      reply.send(res);
    } catch (err) { reply.code(500).send({ error: err.message }); }
  });

  app.post("/admin/context-compaction/marked/update", { preHandler: basicAuth }, async (req, reply) => {
    const body = req.body || {};
    const key = String(body.key || "").trim();
    const content = String(body.content || "").trim();
    if (!key) return reply.code(400).send({ error: "key 无效" });
    if (!content) return reply.code(400).send({ error: "正文内容不能为空" });
    try {
      const r = contextReplacements.updateMark(key, { content: content });
      if (!r.ok) return reply.code(400).send({ error: r.error || "更新失败" });
      reply.send({ ok: true, content: r.content });
    } catch (err) { reply.code(500).send({ error: err.message }); }
  });
};
