"use strict";

module.exports = function registerMemoryInternalRoutes(app, deps) {
  const {
    contextReplacements,
    getMemoryV2Admission,
  } = deps;

  /* [位置:server.js·/internal/context-search] [只按日期 / 最近 N 条取原文，不做关键词检索] [11-09：AI 的 context 工具按关键词找原文走 /internal/search（和手机同一套），这个接口现在只剩「time_prefix 按日期定位」「latest 最近 N 条」两种用法；原来的 q / mode / threshold / use_latest_user（没传 q 时拿最新用户消息当检索词）都没有调用方了，连同老检索一起删。单条正文上限默认 500 字，可用 cap= 覆盖。归档、子会话、「不参与检索」组的会话读不到（context-replacements.loadAllSessionTimelines 统一排除）] [注释时间 2026-11-09] */
  app.get("/internal/context-search", async (req, reply) => {
    try {
      const allSessions = req.query.all_sessions === "1" || req.query.all_sessions === "true";
      const limit = Number(req.query.limit) || undefined;
      const timePrefix = req.query.time_prefix !== undefined ? String(req.query.time_prefix) : undefined;
      const latest = req.query.latest !== undefined ? Number(req.query.latest) : 0;
      const contentCap = Number(req.query.cap) || 500;
      const result = await contextReplacements.searchContextEnhanced("", { allSessions, limit, timePrefix, latest, contentCap });
      reply.send(result);
    } catch (err) {
      console.error("[GET /internal/context-search] error:", err.message);
      reply.code(500).send({ error: err.message });
    }
  });


  /* [位置:server.js·/internal/memory-pool/retrieve & tags] [记忆工具纯正文多词检索（参考笔记本 queryPapers）+ 修改标签接口] [2026-11-28：记忆工具收口为 search（按空格拆多词全词命中正文 text，支持 limit/offset 分页及按序号 id 单查）和 tags（按序号 id 覆盖更新 triggers 关键词）] [注释时间 2026-11-28] */
  app.get("/internal/memory-pool/retrieve", async (req, reply) => {
    try {
      const { createStore } = require("../memory/memory-v2");
      const store = createStore({ config: {} });
      const byId = String(req.query.id || "").trim();
      if (byId) {
        const e = store.get(byId);
        return reply.send(e
          ? { ok: true, total: 1, items: [{ id: e.seq != null ? e.seq : e.id, content: e.text, tags: Array.isArray(e.triggers) ? e.triggers : [], worth: e.worth, status: e.status, created_at: e.created_at }] }
          : { ok: true, total: 0, items: [] });
      }
      const q = String(req.query.q || "").trim();
      let limit = parseInt(req.query.limit, 10);
      if (!Number.isInteger(limit) || limit < 1) limit = 10;
      if (limit > 50) limit = 50;
      let offset = parseInt(req.query.offset, 10);
      if (!Number.isInteger(offset) || offset < 0) offset = 0;

      let rows = store.list({ status: "active" });
      const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
      if (terms.length) {
        rows = rows.filter(e => {
          const hay = String(e.text || "").toLowerCase();
          return terms.every(t => hay.includes(t));
        });
      }
      const page = rows.slice(offset, offset + limit).map(e => ({
        id: e.seq != null ? e.seq : e.id,
        content: e.text,
        tags: Array.isArray(e.triggers) ? e.triggers : [],
        worth: e.worth,
      }));
      reply.send({ ok: true, total: rows.length, items: page });
    } catch (err) {
      console.error("[GET /internal/memory-pool/retrieve] error:", err.message);
      reply.code(500).send({ error: err.message });
    }
  });

  app.post("/internal/memory-pool/tags", async (req, reply) => {
    try {
      const { createStore } = require("../memory/memory-v2");
      const b = req.body || {};
      const id = String(b.id == null ? "" : b.id).trim();
      if (!id) return reply.code(400).send({ error: "id 必填：记忆序号 id" });
      const raw = b.tags !== undefined ? b.tags : b.keywords;
      let tags = [];
      if (Array.isArray(raw)) {
        tags = raw.map(x => String(x || "").trim()).filter(Boolean);
      } else if (typeof raw === "string") {
        tags = raw.split(/[,，、;\s]+/).map(x => x.trim()).filter(Boolean);
      } else {
        return reply.code(400).send({ error: "tags 必填（关键词数组或逗号分隔字符串）" });
      }
      const store = createStore({ config: {} });
      const e = store.get(id);
      if (!e) return reply.code(404).send({ error: "找不到这条记忆：id=" + id });
      const r = store.updateFields(e.id, { triggers: tags });
      if (!r.ok) return reply.code(400).send({ error: r.error });
      reply.send({ ok: true, id: e.seq != null ? e.seq : e.id, tags: r.entry.triggers || [] });
    } catch (err) {
      console.error("[POST /internal/memory-pool/tags] error:", err.message);
      reply.code(500).send({ error: err.message });
    }
  });

  // 记忆池新增记忆：MCP 工具 memory_add 用（x-internal-key 鉴权）
  // 0918 起：v2 总闸任一开启时改道 V2 admission（tool 入口），双闸全关时原路直灌旧池（回滚通道）
  app.post("/internal/memory-pool/add", async (req, reply) => {
    try {
      const b = req.body || {};
      const content = String(b.content || "").trim();
      if (!content) return reply.code(400).send({ error: "content 必填" });
      if (getMemoryV2Admission()) {
        const v2 = await getMemoryV2Admission().submitMemoryAdd(
          { content, kind: b.kind || b.category, vibe: b.vibe, triggers: b.triggers },
          { sessionId: String(b.session_id || "").trim() }
        );
        if (v2.action === "review") {
          return reply.send({
            success: true, v2: true, action: v2.action,
            id: v2.candidate && v2.candidate.id || null,
            queue_id: v2.queue_id || null,
            note: "已进入人工待审队列，门卫评分在后台进行",
          });
        }
        if (v2.action === "reject") return reply.code(400).send({ error: "记忆未受理", validation: v2.validation || null });
        if (v2.action === "error") return reply.code(500).send({ error: v2.error || "记忆提交失败" });
      }
      // 2026-09-28：V1 记忆池删除，旧池直灌回滚通道移除——V2 admission 不可用即失败
      reply.code(503).send({ error: "V2 记忆通道未就绪" });
    } catch (err) {
      console.error("[POST /internal/memory-pool/add] error:", err.message);
      reply.code(500).send({ error: err.message });
    }
  });

  // 记忆池按 id 置顶/取消置顶：MCP 工具 memory_pin 用（x-internal-key 鉴权）
  // 0919 换新：写 V2 anchor（memory_search 数据源已切 V2，返回 V2 集合条目 id，迁移条目保留 mp_ 原id）；anchor=注入层常驻标记
  app.post("/internal/memory-pool/pin", async (req, reply) => {
    try {
      const b = req.body || {};
      const id = String(b.id || "").trim();
      if (!id) return reply.code(400).send({ error: "id 必填：记忆 id（memory_search 返回）" });
      const store = require("../memory/memory-v2").createStore({ config: {} });
      // 0920 扩展：可选 sunk（true=沉底 archive，false=恢复 revive）；pinned 缺省 true 保持旧契约
      if (b.sunk !== undefined) {
        const r = store.updateStatus(id, b.sunk ? "archived" : "active", { reason: b.sunk ? "archived" : "revive" });
        if (!r.ok) return reply.code(404).send({ error: "找不到这条记忆：id=" + id });
        const e0 = r.entry;
        let e = e0;
        if (b.pinned !== undefined) {
          const r2 = store.updateFields(id, { anchor: !!b.pinned });
          if (r2.ok) e = r2.entry;
        }
        return reply.send({ success: true, entry: { id: e.id, content: e.text, pinned: e.anchor === true, sunk: e.status === "archived" } });
      }
      const pinned = b.pinned === undefined ? true : !!b.pinned;
      const r = store.updateFields(id, { anchor: pinned });
      if (!r.ok) return reply.code(404).send({ error: "找不到这条记忆：id=" + id });
      const e = r.entry;
      reply.send({ success: true, entry: { id: e.id, content: e.text, pinned: e.anchor === true, sunk: e.status === "archived" } });
    } catch (err) {
      console.error("[POST /internal/memory-pool/pin] error:", err.message);
      reply.code(500).send({ error: err.message });
    }
  });

  // 记忆池按 id 改写正文：MCP 工具 memory_update 用（x-internal-key 鉴权）
  // 1018 用户拍板：不再直接覆盖——新正文与原记忆一起进待审（backfill.action=update，待审页改前改后对照），
  // 批准 = 新条入池 + 原条沉底（superseded/updated，与老数据重跑同一通道）；驳回 = 原条不动。
  app.post("/internal/memory-v2/update", async (req, reply) => {
    try {
      const b = req.body || {};
      const id = String(b.id || "").trim();
      const content = String(b.content || "").trim();
      if (!id) return reply.code(400).send({ error: "id 必填：记忆 id（memory_search 返回）" });
      if (!content) return reply.code(400).send({ error: "content 必填：覆盖后的记忆正文" });
      const old = require("../memory/memory-v2").createStore({ config: {} }).get(id);
      if (!old) return reply.code(404).send({ error: "找不到这条记忆：id=" + id });
      if (old.status !== "active") return reply.code(400).send({ error: "这条记忆不是生效状态（" + old.status + "），不能改写" });
      if (content === String(old.text || "").trim()) return reply.send({ success: true, unchanged: true, entry: { id: old.id, content: old.text } });
      if (!getMemoryV2Admission() || !getMemoryV2Admission().executorMain) return reply.code(503).send({ error: "memory-v2 admission 未初始化" });
      const draft = { text: content, backfill: { action: "update", target_id: old.id, old_text: old.text, reason: "AI 通过 memory_update 提议改写" } };
      for (const k of ["kind", "direction", "origin", "provenance", "established_at", "sensitive", "triggers", "vibe", "worth", "worth_reason", "volatility", "volatility_reason"]) {
        if (old[k] !== undefined && old[k] !== null) draft[k] = old[k];
      }
      const q = getMemoryV2Admission().executorMain.review(draft, "memory_update 提议改写；须人工审核（通过后原记忆沉底）", { details: ["memory_update"], source: "memory_update" });
      if (!q || !q.ok) return reply.code(500).send({ error: "进待审失败：" + ((q && q.error) || "unknown") });
      reply.send({ success: true, queued: true, queue_id: q.queue_id, entry: { id: old.id, content: old.text } });
    } catch (err) {
      console.error("[POST /internal/memory-v2/update] error:", err.message);
      reply.code(500).send({ error: err.message });
    }
  });
};
