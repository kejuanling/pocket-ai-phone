'use strict';
/* [位置:routes/admin-logs.js] [日志、永久上下文与唤醒提示词管理路由] [从 server.js 批 5 拆出的 12 条 /admin/logs/* 路由，保持原逻辑与接口协议完全不变] [注释时间 2026-12-01] */
const fs = require('fs-extra');
const path = require('path');

module.exports = function (app, deps) {
  const {
    basicAuth,
    baseDir,
    atomicWriteFileSync,
    readLastLLMOfSession,
    lastLLMSessionFile,
    getLastLLMMessages,
    getLastLLMCaptureTime,
  } = deps;

  let lastLoggedContextCaptureTime = null; // 后台活动页同一份上下文只记一次，避免反复打开重复落盘

  // 获取唤醒提示词（wake_prompt.txt 当前内容）
  app.get("/admin/logs/wake-prompt", { preHandler: basicAuth }, async (req, reply) => {
    try {
      const promptPath = path.join(baseDir, "config", "wake_prompt.txt");
      reply.send({ text: fs.readFileSync(promptPath, "utf-8") });
    } catch (err) {
      reply.send({ text: "", error: err.message });
    }
  });

  // 保存唤醒提示词
  app.post("/admin/logs/wake-prompt", { preHandler: basicAuth }, async (req, reply) => {
    try {
      const text = String((req.body && req.body.text) || "").trim();
      if (!text) return reply.code(400).send({ error: "内容不能为空" });
      atomicWriteFileSync(path.join(baseDir, "config", "wake_prompt.txt"), text + "\n");
      reply.send({ ok: true });
    } catch (err) {
      reply.code(500).send({ error: err.message });
    }
  });

  /* [位置:routes/admin-logs.js·/admin/logs/pinned*] [永久上下文按 preset_id 隔离读写] [仅按 preset_id 读写独立文件，无全局默认文件] [注释时间 2026-12-01] */
  function _pinnedPresetId(req) {
    const q = (req.query && req.query.preset_id) || (req.body && req.body.preset_id) || "";
    return String(q || "").trim();
  }

  app.get("/admin/logs/pinned/counts", { preHandler: basicAuth }, async (req, reply) => {
    try {
      const presetPinned = require("../lib/preset-pinned");
      reply.send({ ok: true, counts: presetPinned.counts(baseDir) });
    } catch (err) { reply.code(500).send({ error: err.message }); }
  });

  app.post("/admin/logs/pinned/clone", { preHandler: basicAuth }, async (req, reply) => {
    try {
      const presetPinned = require("../lib/preset-pinned");
      const { from_preset_id, to_preset_id } = req.body || {};
      const list = await presetPinned.clone(baseDir, from_preset_id, to_preset_id);
      reply.send({ ok: true, count: list.length });
    } catch (err) { reply.code(400).send({ error: err.message }); }
  });

  app.delete("/admin/logs/pinned/scope/:preset_id", { preHandler: basicAuth }, async (req, reply) => {
    try {
      const presetPinned = require("../lib/preset-pinned");
      const ok = await presetPinned.removeScope(baseDir, req.params.preset_id);
      reply.send({ ok });
    } catch (err) { reply.code(500).send({ error: err.message }); }
  });

  app.get("/admin/logs/pinned", { preHandler: basicAuth }, async (req, reply) => {
    try {
      const pid = _pinnedPresetId(req);
      if (!pid) return reply.send({ list: [] });
      const presetPinned = require("../lib/preset-pinned");
      return reply.send({ list: presetPinned.list(baseDir, pid), preset_id: pid });
    } catch (err) { reply.code(500).send({ error: err.message }); }
  });

  app.post("/admin/logs/pinned", { preHandler: basicAuth }, async (req, reply) => {
    try {
      const { title, content, order } = req.body || {};
      const pid = _pinnedPresetId(req);
      if (!pid) return reply.code(400).send({ error: "请先选择一个预设（全局默认永久上下文已取消）" });
      const presetPinned = require("../lib/preset-pinned");
      const mem = await presetPinned.add(baseDir, pid, { title, content, order });
      return reply.send({ success: true, memory: mem });
    } catch (err) { reply.code(500).send({ error: err.message }); }
  });

  app.put("/admin/logs/pinned/:id", { preHandler: basicAuth }, async (req, reply) => {
    try {
      const { title, content, order } = req.body || {};
      const updates = {};
      if (title !== undefined) updates.title = title;
      if (content !== undefined) updates.content = content;
      if (order !== undefined) updates.order = order;
      const pid = _pinnedPresetId(req);
      if (!pid) return reply.code(400).send({ error: "请先选择一个预设（全局默认永久上下文已取消）" });
      const presetPinned = require("../lib/preset-pinned");
      const mem = await presetPinned.update(baseDir, pid, req.params.id, updates);
      if (!mem) return reply.code(404).send({ error: "not found" });
      return reply.send({ success: true, memory: mem });
    } catch (err) { reply.code(500).send({ error: err.message }); }
  });

  app.post("/admin/logs/pinned/reorder", { preHandler: basicAuth }, async (req, reply) => {
    try {
      const ids = (req.body || {}).ids;
      const pid = _pinnedPresetId(req);
      if (!pid) return reply.code(400).send({ error: "请先选择一个预设（全局默认永久上下文已取消）" });
      const presetPinned = require("../lib/preset-pinned");
      const list = await presetPinned.reorder(baseDir, pid, ids);
      if (!list) return reply.code(400).send({ error: "无效的排序数据" });
      return reply.send({ success: true, list });
    } catch (err) { reply.code(500).send({ error: err.message }); }
  });

  app.delete("/admin/logs/pinned/:id", { preHandler: basicAuth }, async (req, reply) => {
    try {
      const pid = _pinnedPresetId(req);
      if (!pid) return reply.code(400).send({ error: "请先选择一个预设（全局默认永久上下文已取消）" });
      const presetPinned = require("../lib/preset-pinned");
      const ok = await presetPinned.remove(baseDir, pid, req.params.id);
      return reply.send({ ok });
    } catch (err) { reply.code(500).send({ error: err.message }); }
  });

  // 最后一次发给 LLM 的完整上下文
  app.get("/admin/logs/context", { preHandler: basicAuth }, async (req, reply) => {
    try {
      const _qSid = String((req.query || {}).session_id || "").trim();
      if (_qSid) {
        const cap = readLastLLMOfSession(_qSid);
        if (!cap) { reply.send({ messages: [], total: 0, captureTime: null, session_id: _qSid }); return; }
        const ms = cap.messages.map(m => {
          if (m.role === "_divider") return { role: "_divider", content: m.content };
          return {
            role: m.role, content: m.content, images: m.images, attachments: m.attachments, tool_calls: m.tool_calls, tool_call_id: m.tool_call_id,
            reasoning_content: m.reasoning_content || undefined, thinking_blocks: m.thinking_blocks || undefined, anthropic_content_blocks: m.anthropic_content_blocks || undefined
          };
        });
        let _tn = 0, _tt = "";
        if (Array.isArray(cap.tools) && cap.tools.length) { _tn = cap.tools.length; _tt = JSON.stringify(cap.tools); }
        else try {
          const _sf = lastLLMSessionFile(_qSid);
          const _snap = _sf && JSON.parse(fs.readFileSync(path.join(baseDir, "data", "session_ctx_snapshots_v2", path.basename(_sf)), "utf8"));
          if (_snap && Array.isArray(_snap.tools) && _snap.tools.length) { _tn = _snap.tools.length; _tt = JSON.stringify(_snap.tools); }
        } catch (e) { /* 没有快照就不带 */ }
        reply.send({ messages: ms, total: ms.length, captureTime: cap.captureTime || null, session_id: _qSid, tools_n: _tn, tools_text: _tt });
        return;
      }
      const lastLLMMessages = getLastLLMMessages();
      const lastLLMCaptureTime = getLastLLMCaptureTime();
      if (!lastLLMMessages) { reply.send({ messages: [], total: 0, captureTime: null }); return; }
      const messages = lastLLMMessages.map(m => {
        if (m.role === "_divider") return { role: "_divider", content: m.content };
        return {
          role: m.role, content: m.content, images: m.images, attachments: m.attachments, tool_calls: m.tool_calls, tool_call_id: m.tool_call_id,
          reasoning_content: m.reasoning_content || undefined, thinking_blocks: m.thinking_blocks || undefined, anthropic_content_blocks: m.anthropic_content_blocks || undefined
        };
      });
      if (lastLLMCaptureTime && lastLLMCaptureTime !== lastLoggedContextCaptureTime) {
        lastLoggedContextCaptureTime = lastLLMCaptureTime;
        try {
          require("../lib/llm_log").record("activity_last_request", {
            url: "/admin/logs/context",
            request: JSON.stringify({ captureTime: lastLLMCaptureTime }),
            response: JSON.stringify({ messages, total: messages.length, captureTime: lastLLMCaptureTime }),
            meta: { captureTime: lastLLMCaptureTime }
          });
        } catch (e) { /* 诊断日志不影响管理台读取上下文 */ }
      }
      reply.send({ messages, total: messages.length, captureTime: lastLLMCaptureTime });
    } catch (err) { reply.code(500).send({ error: err.message }); }
  });

  // 唤醒日志
  app.get("/admin/logs/wake-up", { preHandler: basicAuth }, async (req, reply) => {
    try {
      const lines = parseInt(req.query.lines) || 200;
      const logPath = process.env.WAKE_UP_LOG_PATH || "/root/.pm2/logs/gateway-out.log";
      try {
        let raw = "";
        try {
          const st = fs.statSync(logPath);
          const readBytes = Math.min(st.size, 3 * 1024 * 1024);
          const buf = Buffer.alloc(readBytes);
          const fd = fs.openSync(logPath, "r");
          try { fs.readSync(fd, buf, 0, readBytes, st.size - readBytes); } finally { fs.closeSync(fd); }
          raw = buf.toString("utf-8");
          if (readBytes < st.size) raw = raw.slice(raw.indexOf("\n") + 1);
        } catch (e) {
          raw = fs.readFileSync(logPath, "utf-8");
        }
        const allLines = raw.split("\n").filter(l => l.trim());
        const KEEP = ["开始自动唤醒", "====", "[wake-scheduler]", "[wake-chat]", "[diary]"];
        const DROP = ["块已落盘", "直连完成", "已设定定时唤醒", "唤醒周期已重置",
          "唤醒调度器已在 gateway 内启动", "wake_completion_forward", "Wake Result",
          "[tag-parser]", "[wake-event]"];
        const filtered = allLines.filter(l => KEEP.some(k => l.includes(k)) && !DROP.some(k => l.includes(k)));
        const tailLines = filtered.slice(-lines);
        reply.send({ lines: tailLines, total: filtered.length });
      } catch {
        reply.send({ lines: [], total: 0, error: "日志文件不存在" });
      }
    } catch (err) { reply.code(500).send({ error: err.message }); }
  });
};
