"use strict";

module.exports = function registerDiaryInternalRoutes(app, deps) {
  const {
    baseDir,
    diaryLib,
    diaryStore,
    onDiaryToolWritten,
    getDatePartsInTimeZone,
    TIME_ZONE,
    backupBeforeToolDelete,
    invalidateDiaryLetterKeepCache,
  } = deps;

  // ===== MCP 工具（tools_server.py）经内部接口读写日记（2026-10-03）=====
  // 写操作集中在网关单进程，避免多进程并发写 diary.json；鉴权由全局 /internal 钩子处理。
  app.post("/internal/diary", async (req, reply) => {
    try {
      const body = req.body || {};
      const sid = body.session_id ? String(body.session_id).trim() : "";
      const saved = diaryLib.appendDiaryEntry(body.content, sid || null, { kind: body.kind === "letter" ? "letter" : "diary", title: body.title });
      // 2026-11-24：跨客户端传了 session_id 时同步落入目标会话时间线（内部按 diary_id 去重，不会与网关工具循环双写）
      let timelineSynced = false;
      if (saved && sid && body.content) {
        timelineSynced = !!onDiaryToolWritten(sid, String(body.content), saved.id);
      }
      // 2026-10-19：多返回新条目 id——tools_server.py 把它塞进工具回执，网关工具循环据此给
      // 时间线消息打 diary_id 外键（success 仍为布尔，旧判断不受影响）
      reply.send({ success: !!saved, id: (saved && saved.id) || undefined, timeline_synced: timelineSynced });
    } catch (err) {
      console.error("[internal/diary] 写日记失败:", err);
      reply.code(500).send({ error: err.message });
    }
  });
  // 读日记：只返回正文（自带「## 时间」头 = 时间+正文），不带会话编号/文件路径
  app.get("/internal/diary/view", async (req, reply) => {
    try {
      const all = diaryStore.listEntries(baseDir).filter(e => !e.hidden);
      // 1025 两段式检索：id=看某篇全文；q+limit=关键词搜索（返回 id+date+片段，省上下文）；
      // 优先级 id > q > date > 默认最近 count 篇。片段=第一个命中位置前后各约 12 字（共约 25 字），
      // 隐去换行；命中大小写不敏感。每条带 date（正文 ## 日期行，取不到回退 created_at），AI 判断时间线用。
      /* [位置:server.js·/internal/diary/view 单篇分段读与搜索分页] [单篇支持 start_line/end_line/numbered 与总行数/字数；关键词搜索支持 offset 翻页与 has_more] [对齐沙盒原生读搜体验] [注释时间 2026-12-01] */
      const _did = req.query.id !== undefined ? Number(req.query.id) : null;
      if (_did !== null && Number.isFinite(_did)) {
        const one = all.find(e => e.id === _did);
        if (!one) return reply.code(404).send({ error: "没有 id=" + _did + " 的日记" });
        const rawText = String(one.content || "").trim();
        const _m = rawText.match(/^##\s*(\d{4}-\d{2}-\d{2})/);
        const lines = rawText ? rawText.split(/\r?\n/) : [];
        const totalLines = lines.length;
        const out = {
          id: one.id,
          kind: one.kind === "letter" ? "envelope" : "diary",
          date: _m ? _m[1] : String(one.created_at || "").slice(0, 10),
          total_lines: totalLines,
          chars: rawText.length,
        };
        if (one.title) out.title = one.title;
        const hasSlice = (req.query.start_line !== undefined && req.query.start_line !== "")
          || (req.query.end_line !== undefined && req.query.end_line !== "");
        const wantNum = hasSlice || req.query.numbered === "1" || req.query.numbered === "true";
        if (hasSlice) {
          const sLine = req.query.start_line !== undefined && req.query.start_line !== "" ? parseInt(String(req.query.start_line), 10) : 1;
          let eLine = req.query.end_line !== undefined && req.query.end_line !== "" ? parseInt(String(req.query.end_line), 10) : (sLine + 199);
          if (!Number.isFinite(sLine) || sLine < 1) return reply.code(400).send({ error: "start_line 需为 >= 1 的整数" });
          if (!Number.isFinite(eLine) || eLine < sLine) return reply.code(400).send({ error: "end_line 不能小于 start_line" });
          if (totalLines > 0 && sLine > totalLines) return reply.code(400).send({ error: "日记共 " + totalLines + " 行，start_line=" + sLine + " 超出范围" });
          eLine = Math.min(eLine, Math.max(totalLines, sLine));
          const sliced = lines.slice(sLine - 1, eLine).map((ln, idx) => String(sLine + idx).padStart(6, " ") + " | " + ln).join("\n");
          out.start_line = sLine;
          out.end_line = Math.min(eLine, totalLines);
          out.numbered = true;
          out.content = sliced;
        } else if (wantNum) {
          out.numbered = true;
          out.content = lines.map((ln, idx) => String(idx + 1).padStart(6, " ") + " | " + ln).join("\n");
        } else {
          out.content = rawText;
        }
        return reply.send(out);
      }
      const _q = String(req.query.q || "").trim();
      if (_q) {
        let _limit = 10;
        let _offset = 0;
        try { _limit = Math.max(1, Math.min(Number(req.query.limit) || 10, 30)); } catch (e) { /* 兜底默认 */ }
        try { _offset = Math.max(0, parseInt(String(req.query.offset || "0"), 10) || 0); } catch (e) { _offset = 0; }
        const _kw = require("../lib/keyword-window");
        const _terms = _kw.terms(_q);
        const _hits = _terms.length ? all.filter(e => { const low = String(e.content || "").toLowerCase(); return _terms.every(t => low.indexOf(t) >= 0); }) : [];
        const _newest = _hits.slice().reverse();
        const _picked = _newest.slice(_offset, _offset + _limit);
        const _snip = (text) => _kw.snippet(text, _q, { head: 26 });
        return reply.send({
          total: _hits.length,
          has_more: _offset + _picked.length < _hits.length,
          entries: _picked.map(e => {
            const _m = String(e.content || "").match(/^##\s*(\d{4}-\d{2}-\d{2})/);
            const row = { id: e.id, date: _m ? _m[1] : String(e.created_at || "").slice(0, 10), snippet: _snip(e.content) };
            if (e.kind === "letter") row.kind = "envelope";
            if (e.title) row.title = e.title;
            return row;
          }),
        });
      }
      const date = String(req.query.date || "").trim();
      if (date) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return reply.code(400).send({ error: "date 格式应为 YYYY-MM-DD" });
        const day = all.filter(e => {
          const p = getDatePartsInTimeZone(new Date(e.created_at), TIME_ZONE);
          return `${p.year}-${p.month}-${p.day}` === date;
        });
        if (!day.length) return reply.code(404).send({ error: "没有 " + date + " 的日记" });
        return reply.send({ date, content: day.map(e => String(e.content).trim()).join("\n\n"), entries: day.map(e => ({ id: e.id, content: String(e.content).trim() })) });
      }
      let count = 1;
      try { count = Math.max(1, Math.min(Number(req.query.count) || 1, 30)); } catch (e) { /* client/stream cleanup */ }
      const picked = all.slice(-count);
      return reply.send({
        entries: picked.map(e => ({ id: e.id, content: String(e.content).trim() })),
        count: picked.length,
        message: "共 " + all.length + " 篇日记，返回最近 " + picked.length + " 篇；带 date=YYYY-MM-DD 可看某天",
      });
    } catch (err) {
      console.error("[internal/diary/view] 读日记失败:", err);
      reply.code(500).send({ error: err.message });
    }
  });

  /* [位置:server.js·/internal/diary/edit] [局部精确替换或改写已有日记/信封] [支持 old/new 精确替换、全文覆盖与改标题，保留原 id 与时间戳] [注释时间 2026-12-01] */
  app.post("/internal/diary/edit", async (req, reply) => {
    try {
      const body = (req.body && typeof req.body === "object") ? req.body : {};
      const id = Number(body.id);
      if (!Number.isInteger(id) || id < 1) return reply.code(400).send({ error: "id 必填（取自 diary_search 或 diary_read）" });
      const e = diaryStore.getEntry(baseDir, id);
      if (!e) return reply.code(404).send({ error: "没有这一条日记：id=" + id });
      const patch = {};
      const cur = String(e.content || "");
      if (body.old !== undefined && body.old !== null) {
        const oldStr = String(body.old);
        if (!oldStr) return reply.code(400).send({ error: "old 不能为空字符串" });
        const newStr = body.new !== undefined && body.new !== null ? String(body.new) : "";
        if (oldStr === newStr) return reply.code(400).send({ error: "old 和 new 完全相同，没有要改的" });
        const replaceAll = body.replace_all === true || String(body.replace_all).toLowerCase() === "true";
        const parts = cur.split(oldStr);
        const hits = parts.length - 1;
        if (hits === 0) return reply.code(400).send({ error: "old 未在日记正文中找到（须与 diary_read 原文一字不差，勿带行号前缀）" });
        if (hits > 1 && !replaceAll) return reply.code(400).send({ error: "old 命中 " + hits + " 处，请多带上下文或传 replace_all=true" });
        patch.content = replaceAll ? parts.join(newStr) : cur.replace(oldStr, () => newStr);
        patch._hits = replaceAll ? hits : 1;
      } else if (body.content !== undefined && body.content !== null) {
        let nextBody = String(body.content).trim();
        if (!nextBody) return reply.code(400).send({ error: "content 不能为空" });
        const hdr = cur.match(/^(##\s*\d{4}-\d{2}-\d{2}[^\n]*\n+)/);
        if (hdr && !/^##\s*\d{4}-\d{2}-\d{2}/.test(nextBody)) nextBody = hdr[1] + nextBody;
        patch.content = nextBody;
      }
      if (body.title !== undefined && body.title !== null) {
        patch.title = String(body.title).trim().slice(0, 60);
      }
      const hitsOut = patch._hits;
      delete patch._hits;
      if (!Object.keys(patch).length) return reply.code(400).send({ error: "至少提供 old+new、content 或 title 之一" });
      const updated = diaryStore.updateEntry(baseDir, id, patch);
      invalidateDiaryLetterKeepCache();
      try {
        if (e.session) require("../context/context-snapshot-v2").markStale(baseDir, e.session, "diary-edit");
      } catch (_) {}
      const out = { success: true, id: updated.id, kind: updated.kind === "letter" ? "envelope" : "diary" };
      if (updated.title) out.title = updated.title;
      if (hitsOut !== undefined) out.hits = hitsOut;
      reply.send(out);
    } catch (err) {
      console.error("[internal/diary/edit] 失败:", err);
      reply.code(500).send({ error: err.message });
    }
  });
  app.post("/internal/diary/delete", async (req, reply) => {
    try {
      const id = Number((req.body || {}).id);
      if (!Number.isInteger(id) || id < 1) return reply.code(400).send({ error: "id 必填（取自 list 返回的 id）" });
      const e = diaryStore.getEntry(baseDir, id);
      if (!e) return reply.code(404).send({ error: "没有这一条日记：id=" + id });
      const dir = backupBeforeToolDelete("diary-" + id, [diaryStore.storePath(baseDir)]);
      const st = diaryStore.loadStore(baseDir);
      st.entries = st.entries.filter(x => Number(x.id) !== id);
      diaryStore.saveStore(baseDir, st);
      invalidateDiaryLetterKeepCache();
      try {
        if (e.session) require("../context/context-snapshot-v2").markStale(baseDir, e.session, "diary-delete");
      } catch (_) {}
      console.warn("[tool-delete] AI 删除日记 id=" + id + " kind=" + (e.kind || "diary") + " 备份=" + dir);
      reply.send({ success: true, id, kind: e.kind === "letter" ? "letter" : "diary", preview: String(e.content || "").trim().replace(/\s+/g, " ").slice(0, 40), backup: dir });
    } catch (err) {
      console.error("[internal/diary/delete] 失败:", err);
      reply.code(500).send({ error: err.message });
    }
  });
  /* [位置:server.js·/internal/diary/context-hide] [按日记 id 移出或恢复上下文固定展示] [仅更新 context_hidden 字段：移出后 Earlier Days 与时间线上下文均不再注入该日记，但 lovediary 检索与读取仍可查到] [注释时间 2026-11-24] */
  app.post("/internal/diary/context-hide", async (req, reply) => {
    try {
      const body = req.body || {};
      const id = Number(body.id);
      if (!Number.isInteger(id) || id < 1) return reply.code(400).send({ error: "id 必填（取自上下文或 list 返回的日记 id）" });
      const e = diaryStore.getEntry(baseDir, id);
      if (!e) return reply.code(404).send({ error: "没有这一条日记：id=" + id });
      const wantHidden = body.hidden !== false;
      diaryStore.updateEntry(baseDir, e.id, { context_hidden: wantHidden });
      invalidateDiaryLetterKeepCache();
      try {
        if (e.session) require("../context/context-snapshot-v2").markStale(baseDir, e.session, "diary-context-hide");
      } catch (_) {}
      console.log("[diary] 上下文展示状态更新 id=" + e.id + " context_hidden=" + wantHidden);
      reply.send({ success: true, id: e.id, context_hidden: wantHidden });
    } catch (err) {
      console.error("[internal/diary/context-hide] 失败:", err);
      reply.code(500).send({ error: err.message });
    }
  });
  /* [位置:server.js·/internal/diary/recall-*] [日记混合召回调参、只读诊断与精准片段屏蔽接口] [供 lovediary(action=recall_config) 读写参数（带安全钳制）、供只读试跑查看提词/打分透明账单、供后续前端点不相关写入精准片段屏蔽] [注释时间 2026-12-01] */
  app.get("/internal/diary/recall-config", async (req, reply) => {
    try {
      const dr = require("../lib/diary-recall");
      reply.send({ success: true, config: dr.readConfig(baseDir), bounds: dr.CONFIG_BOUNDS });
    } catch (err) {
      reply.code(500).send({ error: err.message });
    }
  });
  app.post("/internal/diary/recall-config", async (req, reply) => {
    try {
      const dr = require("../lib/diary-recall");
      const saved = dr.saveConfig(baseDir, req.body || {});
      console.log("[diary-recall] 参数已更新:", JSON.stringify(saved));
      reply.send({ success: true, config: saved });
    } catch (err) {
      reply.code(500).send({ error: err.message });
    }
  });
  app.post("/internal/diary/recall-debug", async (req, reply) => {
    try {
      const body = req.body || {};
      const q = String(body.query || "").trim();
      if (!q) return reply.code(400).send({ error: "query 必填" });
      const dr = require("../lib/diary-recall");
      const res = await dr.recallForQuery({
        baseDir: baseDir,
        query: q,
        sessionId: body.session_id || null,
        commit: false,
        ignoreCooldown: body.ignore_cooldown !== false,
        ignoreEnabled: true,
        skipVec: body.skip_vec === true,
        configOverride: body.config_override || null,
      });
      reply.send({ success: true, hits: res.hits, top_candidates: res.topCandidates, debug: res.debug });
    } catch (err) {
      reply.code(500).send({ error: err.message });
    }
  });
  app.post("/internal/diary/recall-block", async (req, reply) => {
    try {
      const body = req.body || {};
      const did = Number(body.diary_id);
      if (!Number.isInteger(did) || did < 1) return reply.code(400).send({ error: "diary_id 必填" });
      const dr = require("../lib/diary-recall");
      const item = dr.addBlock(baseDir, body);
      console.log("[diary-recall] 已写入精准屏蔽:", item.id, "diary_id=" + did, "mode=" + item.mode, "term=" + (item.term || "-"));
      reply.send({ success: true, block: item });
    } catch (err) {
      reply.code(500).send({ error: err.message });
    }
  });
};
