'use strict';
/* [位置:routes/conversation-state.js] [会话状态机与上下文快照 v2 管理路由] [从 server.js 批 5 拆出的 13 条 /admin/conversation-state* 与 /admin/ctx-snapshot-v2* 路由] [注释时间 2026-12-01] */
const fs = require('fs-extra');
const path = require('path');

module.exports = function (app, deps) {
  const {
    basicAuth,
    baseDir,
    conversationState,
    addCompactionLog,
    httpPostJson,
    readEnvValue,
    readStateTasks,
    writeStateTasks,
  } = deps;

  function _csSessionOf(req) {
    const q = req.query || {};
    const b = req.body || {};
    return String(q.session || q.session_id || b.session || b.session_id || "").trim();
  }

  function stateWorkerUrl() {
    const port = Number(process.env.STATE_WORKER_PORT || 3110);
    return "http://127.0.0.1:" + port;
  }

  app.get("/admin/conversation-state", { preHandler: basicAuth }, async (req, reply) => {
    const sid = _csSessionOf(req);
    if (!sid) return reply.code(400).send({ error: "缺少 session 参数" });
    try {
      const st = conversationState.getState(sid);
      st.candidate = conversationState.getCandidate(sid);
      reply.send(st);
    } catch (err) {
      reply.code(400).send({ error: err.message });
    }
  });

  // 上下文快照 v2：状态查询 + 手动重建
  app.get("/admin/ctx-snapshot-v2", { preHandler: basicAuth }, async (req, reply) => {
    const sid = _csSessionOf(req);
    if (!sid) return reply.code(400).send({ error: "缺少 session 参数" });
    try {
      const sv = require("../context/context-snapshot-v2");
      const snap = sv.loadSnapshot(baseDir, sid);
      return reply.send({
        ok: true,
        session_id: sid,
        exists: !!snap,
        stale: sv.isStale(baseDir, sid),
        created_at: snap && snap.created_at || null,
        updated_at: snap && snap.updated_at || null,
        entries_len: snap && Array.isArray(snap.entries) ? snap.entries.length : 0,
        history_len: snap && Array.isArray(snap.history) ? snap.history.length : 0,
        content_len: snap && Array.isArray(snap.content) ? snap.content.length : 0,
        snap_point: snap && Number.isFinite(snap.snap_point) ? Number(snap.snap_point) : null,
        v2_blocks: snap && Array.isArray(snap.v2_blocks) ? snap.v2_blocks.length : 0,
        tools: snap && Array.isArray(snap.tools) ? snap.tools.length : (snap && snap.tools === null ? "pending(未回填)" : 0),
        tail_start: snap ? (Number(snap.tail_start) || 0) : null,
        fp: snap && snap.fp || "",
        state_fp: snap && snap.state_fp || "",
        tools_fp: snap && snap.tools_fp || "",
      });
    } catch (err) {
      return reply.code(400).send({ error: err.message });
    }
  });

  app.post("/admin/ctx-snapshot-v2/rebuild", { preHandler: basicAuth }, async (req, reply) => {
    const sid = _csSessionOf(req);
    if (!sid) return reply.code(400).send({ error: "缺少 session 参数" });
    try {
      const sv = require("../context/context-snapshot-v2");
      sv.deleteSnapshot(baseDir, sid);
      sv.clearStale(baseDir, sid);
      console.log("[ctx-snapshot-v2] 手动重建已触发 session=" + sid);
      return reply.send({ ok: true, session_id: sid, message: "快照已删除，下次请求自动重建" });
    } catch (err) {
      return reply.code(400).send({ error: err.message });
    }
  });

  // 丢弃某会话的待确认候选
  app.post("/admin/conversation-state/candidate/discard", { preHandler: basicAuth }, async (req, reply) => {
    const sid = _csSessionOf(req);
    if (!sid) return reply.code(400).send({ error: "缺少 session 参数" });
    try {
      reply.send(conversationState.clearCandidate(sid));
    } catch (err) {
      reply.code(400).send({ error: err.message });
    }
  });

  app.get("/admin/conversation-state/version", { preHandler: basicAuth }, async (req, reply) => {
    const sid = _csSessionOf(req);
    const v = Number((req.query || {}).version);
    if (!sid || !Number.isInteger(v)) return reply.code(400).send({ error: "缺少 session 或 version" });
    try {
      reply.send(conversationState.getVersionText(sid, v));
    } catch (err) {
      reply.code(400).send({ error: err.message });
    }
  });

  // 预览：异步转发 state-worker 后台调 LLM 出候选状态 + 操作清单
  app.post("/admin/conversation-state/preview", { preHandler: basicAuth }, async (req, reply) => {
    const body = req.body || {};
    const sid = _csSessionOf(req);
    if (!sid) return reply.code(400).send({ error: "缺少 session 参数" });
    const start = Number(body.start);
    const end = Number(body.end);
    if (!Number.isInteger(start) || !Number.isInteger(end) || end < start) {
      return reply.code(400).send({ error: "区间参数不正确" });
    }
    if (end - start + 1 > 1000) {
      return reply.code(400).send({ error: "区间过大（1000 条以内），分几次并入" });
    }
    try {
      const tasksNow = readStateTasks();
      if (tasksNow.some(function (t) { return t && t.session === sid && t.status === "running"; })) {
        return reply.code(409).send({ error: "这个会话已经有一个生成任务在跑，等它出结果再试" });
      }
    } catch (e) { /* 任务文件读失败不阻断，worker 侧兜底 */ }
    try {
      const candNow = conversationState.getCandidate(sid);
      if (candNow && candNow.ok && candNow.exists && body.overwrite !== true) {
        const ex = candNow.candidate || {};
        return reply.code(409).send({
          error: "这个会话已有一份未确认的候选（" + String(ex.state || "").length + " 字，" +
            (ex.created_at || "时间未知") + " 生成）。重新生成会覆盖它；确认覆盖请带 overwrite 重新提交",
          conflict: true,
          existing_candidate: {
            chars: String(ex.state || "").length,
            created_at: ex.created_at || null,
          },
        });
      }
    } catch (e) { /* 读候选失败不阻断，worker 侧 previewMerge 兜底 */ }
    const entry = addCompactionLog({
      label: "状态并入 · " + sid.slice(-12),
      session: sid,
      status: "pending",
      action: "state",
      message: "正在算新状态：第 " + start + "~" + end + " 条（" + (end - start + 1) + " 条，后台计算中）",
    });
    try {
      const tasks = readStateTasks();
      tasks.push({ id: entry.id, session: sid, start: start, end: end, overwrite: body.overwrite === true, status: "running", createdAt: new Date().toISOString() });
      writeStateTasks(tasks);
    } catch (e) { console.warn("[state-worker] 任务文件写入失败:", e.message); }
    try {
      const r = await httpPostJson(stateWorkerUrl() + "/state/run", JSON.stringify({
        logId: entry.id, session: sid, start: start, end: end, overwrite: body.overwrite === true,
      }), { "X-Internal-Key": readEnvValue("INTERNAL_API_KEY") }, 8000);
      if (r && r.ok === false) {
        addCompactionLog({ id: entry.id, status: "error", message: String(r.error || "worker 拒绝任务") });
      }
    } catch (e) {
      addCompactionLog({ id: entry.id, status: "error", message: "生成服务（state-worker）不可达：" + ((e && e.message) || String(e)) });
    }
    reply.send({ ok: true, submitted: true, logId: entry.id });
  });

  // 确认并入：blocked 里列出的 remove 不生效
  app.post("/admin/conversation-state/commit", { preHandler: basicAuth }, async (req, reply) => {
    const body = req.body || {};
    const sid = _csSessionOf(req);
    if (!sid) return reply.code(400).send({ error: "缺少 session 参数" });
    try {
      require("../context/context-snapshot-v2").markStale(baseDir, sid, "state-commit");
      const r = conversationState.commitMerge({
        session: sid,
        state: body.state,
        ops: body.ops,
        blocked: body.blocked,
        start_msg: body.start_msg,
        end_msg: body.end_msg,
        range_label: body.range_label,
        label_start: body.label_start,
        label_end: body.label_end,
        count: body.count,
        source: body.source,
      });
      reply.send(r);
    } catch (err) {
      reply.code(400).send({ error: (err && err.message) || String(err) });
    }
  });

  // 手动改当前状态正文（需 confirm:true）
  app.post("/admin/conversation-state/edit", { preHandler: basicAuth }, async (req, reply) => {
    const body = req.body || {};
    const sid = _csSessionOf(req);
    if (!sid) return reply.code(400).send({ error: "缺少 session 参数" });
    if (body.confirm !== true) {
      return reply.code(400).send({ error: "改写状态正文需要显式确认：请带 confirm:true（会直接覆盖当前版本的正文）" });
    }
    try {
      require("../context/context-snapshot-v2").markStale(baseDir, sid, "state-edit");
      reply.send(conversationState.editStateText({ session: sid, text: body.text }));
    } catch (err) {
      reply.code(400).send({ error: (err && err.message) || String(err) });
    }
  });

  app.post("/admin/conversation-state/rollback", { preHandler: basicAuth }, async (req, reply) => {
    const body = req.body || {};
    const sid = _csSessionOf(req);
    if (!sid) return reply.code(400).send({ error: "缺少 session 参数" });
    try {
      require("../context/context-snapshot-v2").markStale(baseDir, sid, "state-rollback");
      reply.send(conversationState.rollback({ session: sid, version: body.version }));
    } catch (err) {
      reply.code(400).send({ error: (err && err.message) || String(err) });
    }
  });

  // 撤销最后一次并入（需 confirm:true）
  app.post("/admin/conversation-state/undo", { preHandler: basicAuth }, async (req, reply) => {
    const body = req.body || {};
    const sid = _csSessionOf(req);
    if (!sid) return reply.code(400).send({ error: "缺少 session 参数" });
    if (body.confirm !== true) {
      return reply.code(400).send({ error: "撤销需要显式确认：请带 confirm:true（撤销会移除当前状态，被吃掉的那段原文回到未覆盖区）" });
    }
    try {
      reply.send(conversationState.undoLastMerge({ session: sid }));
    } catch (err) {
      reply.code(400).send({ error: (err && err.message) || String(err) });
    }
  });

  /* [位置:routes/conversation-state.js·POST /admin/conversation-state/cancel] [暂停压缩] [转发 state-worker /state/cancel 停止运行中的压缩任务，无 running 记录时直接返回] [注释时间 2026-12-01] */
  app.post("/admin/conversation-state/cancel", { preHandler: basicAuth }, async (req, reply) => {
    const sid = _csSessionOf(req);
    if (!sid) return reply.code(400).send({ error: "缺少 session 参数" });
    try {
      const tasksNow = readStateTasks();
      if (!tasksNow.some(function (t) { return t && t.session === sid && t.status === "running"; })) {
        return reply.send({ ok: false, error: "这个会话没有在跑的压缩任务" });
      }
    } catch (e) { /* 任务文件读失败不阻断，worker 侧兜底 */ }
    try {
      const r = await httpPostJson(stateWorkerUrl() + "/state/cancel", JSON.stringify({ session: sid }),
        { "X-Internal-Key": readEnvValue("INTERNAL_API_KEY") }, 8000);
      if (!r || r.ok === false) return reply.code(502).send({ error: (r && r.error) || "worker 拒绝取消" });
      return reply.send(r);
    } catch (e) {
      return reply.code(502).send({ error: "生成服务（state-worker）不可达：" + ((e && e.message) || String(e)) });
    }
  });

  // 状态机提示词：读 / 存 / 恢复默认
  app.get("/admin/conversation-state/prompt", { preHandler: basicAuth }, async (req, reply) => {
    try {
      reply.send(conversationState.loadPromptConfig());
    } catch (err) {
      reply.code(400).send({ error: err.message });
    }
  });

  app.post("/admin/conversation-state/prompt", { preHandler: basicAuth }, async (req, reply) => {
    const body = req.body || {};
    try {
      if (String(body.action || "") === "reset") {
        return reply.send(conversationState.resetPromptConfig());
      }
      reply.send(conversationState.savePromptConfig(body.system, body.user_template));
    } catch (err) {
      reply.code(400).send({ error: err.message });
    }
  });
};
