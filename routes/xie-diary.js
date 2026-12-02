"use strict";
const fs = require("fs-extra");
const path = require("path");

module.exports = function registerXieDiaryRoutes(app, deps) {
  const {
    xieDiaryAuth,
    baseDir,
    diaryLib,
    diaryStore,
    readCrossInjectConfig,
    getDatePartsInTimeZone,
    TIME_ZONE,
    syncDiaryTimelineMessages,
    diaryBodyOnly,
    invalidateDiaryLetterKeepCache,
  } = deps;

  app.get("/xie-diary/api/list", { preHandler: xieDiaryAuth }, async (req, reply) => {
    try {
      // 2026-10-03：日记改 data/diary.json，按 id 点名；list 回 id/session/hidden/created_at/content/vc
      const entries = diaryStore.listEntries(baseDir).slice().sort((a, b) => b.id - a.id).map(e => ({
        id: e.id, session: e.session, hidden: e.hidden, pin: e.pin === true, created_at: e.created_at,
        kind: e.kind === "letter" ? "letter" : "diary", title: e.title || "",
        content: e.content, vc: countDiaryVersions(e.id)
      }));
      reply.send({ entries });
    } catch (err) {
      console.error("[xie-diary] 门户列表失败:", err);
      reply.code(500).send({ error: err.message });
    }
  });

  /* [位置:server.js·/xie-diary/api/entry & recall-feedback] [前端「本轮记忆」读单篇日记与提交赞踩/漏记反馈] [沿用现有 xieDiaryAuth 登录态；点不相关时同步写入 diary_recall_blocks.json 按(diary_id, term, span)精准屏蔽该段，所有反馈追加 data/diary_recall_feedback.jsonl 供后续调参] [注释时间 2026-12-01] */
  app.get("/xie-diary/api/entry/:id", { preHandler: xieDiaryAuth }, async (req, reply) => {
    try {
      const id = Number(req.params && req.params.id);
      if (!Number.isInteger(id) || id < 1) return reply.code(400).send({ error: "无效日记 id" });
      const e = diaryStore.getEntry(baseDir, id);
      if (!e) return reply.code(404).send({ error: "日记不存在：id=" + id });
      reply.send({ success: true, entry: { id: e.id, session: e.session, hidden: e.hidden === true, kind: e.kind === "letter" ? "letter" : "diary", title: e.title || "", created_at: e.created_at, content: e.content } });
    } catch (err) {
      reply.code(500).send({ error: err.message });
    }
  });

  app.post("/xie-diary/api/recall-feedback", { preHandler: xieDiaryAuth }, async (req, reply) => {
    try {
      const body = req.body || {};
      const kind = String(body.kind || "").trim(); // relevant | irrelevant | missed | note
      if (!["relevant", "irrelevant", "missed", "note"].includes(kind)) {
        return reply.code(400).send({ error: "kind 只能是 relevant / irrelevant / missed / note" });
      }
      const rec = {
        id: "drf_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 6),
        at: new Date().toISOString(),
        kind,
        session_id: body.session_id || null,
        msg_id: body.msg_id || null,
        diary_id: body.diary_id != null ? Number(body.diary_id) : null,
        matched_terms: Array.isArray(body.matched_terms) ? body.matched_terms : [],
        span: Array.isArray(body.span) ? body.span : null,
        snippet: String(body.snippet || "").slice(0, 120),
        score: body.score != null ? Number(body.score) : null,
        word_score: body.word_score != null ? Number(body.word_score) : null,
        vec_score: body.vec_score != null ? Number(body.vec_score) : null,
        query: String(body.query || "").slice(0, 300),
        note: String(body.note || "").trim().slice(0, 500),
      };
      const fbFile = path.join(baseDir, "data", "diary_recall_feedback.jsonl");
      fs.appendFileSync(fbFile, JSON.stringify(rec) + "\n", "utf8");

      let blocksAdded = [];
      if (kind === "irrelevant" && rec.diary_id) {
        const dr = require("../lib/diary-recall");
        const terms = rec.matched_terms.filter(Boolean);
        if (terms.length) {
          for (const t of terms) {
            blocksAdded.push(dr.addBlock(baseDir, {
              diary_id: rec.diary_id,
              mode: "keyword",
              term: t,
              span: rec.span || [0, 0],
              snippet_preview: rec.snippet,
            }));
          }
        } else {
          let qVec = null;
          if (rec.query) {
            try {
              const vecs = await require("../utils/memory-embed-client").embedBatch([rec.query], null, 5000);
              if (Array.isArray(vecs) && vecs.length) qVec = vecs[0];
            } catch (_) {}
          }
          blocksAdded.push(dr.addBlock(baseDir, {
            diary_id: rec.diary_id,
            mode: "vector",
            span: rec.span || [0, 0],
            snippet_preview: rec.snippet,
            query_vec: qVec || undefined,
          }));
        }
      }
      reply.send({ success: true, id: rec.id, blocked: blocksAdded.length });
    } catch (err) {
      console.error("[xie-diary] recall-feedback 失败:", err);
      reply.code(500).send({ error: err.message });
    }
  });

  /* [位置:server.js·/xie-diary/api/recall-config & recall-blocks] [日记页读改召回参数与管理精准片段屏蔽] [沿用 xieDiaryAuth 登录态，供日记页右上角设置弹层查看/调整门槛与屏蔽词、以及解除误点踩屏蔽的日记片段] [注释时间 2026-12-01] */
  app.get("/xie-diary/api/recall-config", { preHandler: xieDiaryAuth }, async (req, reply) => {
    try {
      const dr = require("../lib/diary-recall");
      const blocks = dr.readBlocks(baseDir).map(b => ({
        id: b.id,
        diary_id: b.diary_id,
        mode: b.mode,
        term: b.term || "",
        snippet_preview: b.snippet_preview || "",
        created_at: b.created_at || "",
      }));
      reply.send({ success: true, config: dr.readConfig(baseDir), bounds: dr.CONFIG_BOUNDS, blocks });
    } catch (err) {
      reply.code(500).send({ error: err.message });
    }
  });
  app.post("/xie-diary/api/recall-config", { preHandler: xieDiaryAuth }, async (req, reply) => {
    try {
      const dr = require("../lib/diary-recall");
      const saved = dr.saveConfig(baseDir, req.body || {});
      console.log("[xie-diary] 召回参数已更新:", JSON.stringify(saved));
      reply.send({ success: true, config: saved });
    } catch (err) {
      reply.code(500).send({ error: err.message });
    }
  });
  app.delete("/xie-diary/api/recall-blocks/:id", { preHandler: xieDiaryAuth }, async (req, reply) => {
    try {
      const dr = require("../lib/diary-recall");
      const ok = dr.removeBlock(baseDir, req.params && req.params.id);
      if (!ok) return reply.code(404).send({ error: "屏蔽记录不存在" });
      reply.send({ success: true });
    } catch (err) {
      reply.code(500).send({ error: err.message });
    }
  });

  // 小世界门户：切换某篇日记隐藏状态（2026-09-19 批6 D1）。与 /xie-diary/api/list 同级公开；
  // 与已删的管理台 /admin/diary/hide（2026-09-20 清理）曾操作同一份 data/diary_hidden.json，语义=不参与跨窗口注入、可恢复。
  app.post("/xie-diary/api/hide", { preHandler: xieDiaryAuth }, async (req, reply) => {
    try {
      const body = req.body || {};
      const e = diaryStore.getEntry(baseDir, body.id);
      if (!e) return reply.code(404).send({ error: "日记不存在：id=" + body.id });
      const wantHidden = body.hidden !== false;
      diaryStore.updateEntry(baseDir, e.id, { hidden: wantHidden });
      if (invalidateDiaryLetterKeepCache) invalidateDiaryLetterKeepCache();
      reply.send({ success: true, id: e.id, hidden: wantHidden });
    } catch (err) {
      console.error("[xie-diary] 切换隐藏失败:", err);
      reply.code(500).send({ error: err.message });
    }
  });

  // 小世界门户：置顶/取消置顶某篇日记（1010-13）。置顶日记在跨窗口注入（Earlier Days）固定排最前、占份数；
  // 置顶上限 = cross_inject_diary_count（管理台跨窗口注入日记条数）。与 list/hide 同级公开。
  app.post("/xie-diary/api/pin", { preHandler: xieDiaryAuth }, async (req, reply) => {
    try {
      const body = req.body || {};
      const e = diaryStore.getEntry(baseDir, body.id);
      if (!e) return reply.code(404).send({ error: "日记不存在：id=" + body.id });
      const wantPin = body.pin === true;
      if (wantPin) {
        const limit = Math.max(1, Number(readCrossInjectConfig().cross_inject_diary_count) || 3);
        const curPinned = diaryStore.listEntries(baseDir).filter(x => x.pin === true).length;
        if (!e.pin && curPinned >= limit) {
          return reply.code(400).send({ error: "置顶已满（最多 " + limit + " 条），先取消一条再置顶" });
        }
      }
      diaryStore.updateEntry(baseDir, e.id, { pin: wantPin });
      if (invalidateDiaryLetterKeepCache) invalidateDiaryLetterKeepCache();
      const after = diaryStore.listEntries(baseDir).filter(x => x.pin === true).length;
      reply.send({ success: true, id: e.id, pin: wantPin, pinned_count: after, limit: Math.max(1, Number(readCrossInjectConfig().cross_inject_diary_count) || 3) });
    } catch (err) {
      console.error("[xie-diary] 切换置顶失败:", err);
      reply.code(500).send({ error: err.message });
    }
  });

  // ========================
  // 门户日记历史版本（2026-10-02；2026-10-03 改按日记 id 归档）
  // 编辑保存前把整份旧内容另存一份 → 编辑不再是不可逆覆盖。
  // 存 data/diary_versions/d<id>/v<ISO>.md：刻意不放在 diary 下，
  // 不会被跨窗口注入扫到（文件名也不匹配日记正则，双保险）。
  // ========================
  const DIARY_VERSIONS_DIR = path.join(baseDir, "data", "diary_versions");
  const DIARY_VERSION_MAX = 50;   // 每篇最多留 50 份，超出删最旧
  function diaryVersionDir(id) { return path.join(DIARY_VERSIONS_DIR, "d" + id); }
  function saveDiaryVersion(id, content) {
    const dir = diaryVersionDir(id);
    fs.mkdirSync(dir, { recursive: true });
    const name = "v" + new Date().toISOString().replace(/[:.]/g, "-") + ".md";
    fs.writeFileSync(path.join(dir, name), String(content == null ? "" : content), "utf-8");
    try {   // 超出上限删最旧
      const all = fs.readdirSync(dir).filter(n => /^v.+\.md$/.test(n)).sort();
      for (let i = 0; i < all.length - DIARY_VERSION_MAX; i++) fs.unlinkSync(path.join(dir, all[i]));
    } catch (e) { console.warn('[xie-diary] version cleanup failed:', e.message); }
    return name;
  }
  function listDiaryVersions(id) {
    const dir = diaryVersionDir(id);
    let names = [];
    try { names = fs.readdirSync(dir).filter(n => /^v.+\.md$/.test(n)); } catch (e) { return []; }
    const pad = (x) => String(x).padStart(2, "0");
    return names.sort().reverse().map((n) => {
      let time = n.slice(1, -3), chars = 0;
      try {
        const st = fs.statSync(path.join(dir, n));
        const d = new Date(st.mtimeMs);
        time = d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + " "
             + pad(d.getHours()) + ":" + pad(d.getMinutes()) + ":" + pad(d.getSeconds());
      } catch (e) { console.error('[xie-diary] stat version failed:', e.message || e); }
      try { chars = fs.readFileSync(path.join(dir, n), "utf-8").length; } catch (e) { console.error('[xie-diary] read version failed:', e.message || e); }
      return { ts: n, time, chars };
    });
  }
  function countDiaryVersions(id) {
    try { return fs.readdirSync(diaryVersionDir(id)).filter(n => /^v.+\.md$/.test(n)).length; } catch (e) { return 0; }
  }
  function findDiaryVersion(id, ts) {
    const n = String(ts || "");
    if (!/^v[A-Za-z0-9_.:-]+\.md$/.test(n)) return null;    // 防目录穿越
    const dir = diaryVersionDir(id);
    const full = path.join(dir, n);
    if (full !== dir && !full.startsWith(dir + path.sep)) return null;
    return fs.existsSync(full) ? { full, name: n } : null;
  }
  // 门户：编辑日记（2026-09-20；2026-10-03 改 id + 只提交正文，头行按 created_at 保持）。
  app.post("/xie-diary/api/update", { preHandler: xieDiaryAuth }, async (req, reply) => {
    try {
      const body = req.body || {};
      const e = diaryStore.getEntry(baseDir, body.id);
      if (!e) return reply.code(404).send({ error: "日记不存在：id=" + body.id });
      const newText = String(body.text === undefined ? "" : body.text).trim();
      if (!newText) return reply.code(400).send({ error: "正文不能为空" });
      // 落盘前把整份旧内容另存为历史版本（编辑不再是不可逆覆盖）
      try { saveDiaryVersion(e.id, e.content); }
      catch (ve) { console.error("[xie-diary] 保存历史版本失败:", ve.message); }
      // 头行保持 created_at 的本地时间（与原格式一致），正文替换
      const p = getDatePartsInTimeZone(new Date(e.created_at), TIME_ZONE);
      const newContent = `## ${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}\n\n${newText}\n`;
      diaryStore.updateEntry(baseDir, e.id, { content: newContent });
      if (invalidateDiaryLetterKeepCache) invalidateDiaryLetterKeepCache();
      // 2026-10-19：按 diary_id 外键同步时间线（syncedEvents 字段保留 = 同步条数，旧前端字段兼容）
      const sync = syncDiaryTimelineMessages(e.session, e.id, diaryLib.wrapDiaryTag(newText, e.created_at));
      reply.send({ success: true, id: e.id, syncedEvents: sync.patched, timelineMissing: sync.missing, chars: newContent.length });
    } catch (err) {
      console.error("[xie-diary] 编辑日记失败:", err);
      reply.code(500).send({ error: err.message });
    }
  });

  // 门户：某篇日记的历史版本列表（2026-10-02；2026-10-03 改 id）。只回时间与字数，不回正文。
  app.get("/xie-diary/api/versions", { preHandler: xieDiaryAuth }, async (req, reply) => {
    try {
      const e = diaryStore.getEntry(baseDir, req.query.id);
      if (!e) return reply.code(404).send({ error: "日记不存在：id=" + req.query.id });
      reply.send({ versions: listDiaryVersions(e.id) });
    } catch (err) {
      console.error("[xie-diary] 版本列表失败:", err);
      reply.code(500).send({ error: err.message });
    }
  });
  // 门户：某个历史版本的正文（点「查看」时才取，避免列表一次拉几十份全文）
  app.get("/xie-diary/api/version", { preHandler: xieDiaryAuth }, async (req, reply) => {
    try {
      const e = diaryStore.getEntry(baseDir, req.query.id);
      if (!e) return reply.code(404).send({ error: "日记不存在：id=" + req.query.id });
      const v = findDiaryVersion(e.id, req.query.ts);
      if (!v) return reply.code(404).send({ error: "历史版本不存在" });
      reply.send({ content: fs.readFileSync(v.full, "utf-8") });
    } catch (err) {
      console.error("[xie-diary] 版本正文失败:", err);
      reply.code(500).send({ error: err.message });
    }
  });
  // 门户：把某篇日记恢复到指定历史版本（2026-10-02；2026-10-03 改 id）。
  // 恢复前先把「当前内容」存为一个新版本 —— 恢复本身也可逆，永不丢内容。
  app.post("/xie-diary/api/restore", { preHandler: xieDiaryAuth }, async (req, reply) => {
    try {
      const body = req.body || {};
      const e = diaryStore.getEntry(baseDir, body.id);
      if (!e) return reply.code(404).send({ error: "日记不存在：id=" + body.id });
      const v = findDiaryVersion(e.id, body.ts);
      if (!v) return reply.code(404).send({ error: "历史版本不存在" });
      saveDiaryVersion(e.id, e.content);
      const old = fs.readFileSync(v.full, "utf-8");
      diaryStore.updateEntry(baseDir, e.id, { content: old });
      if (invalidateDiaryLetterKeepCache) invalidateDiaryLetterKeepCache();
      // 2026-10-19：按 diary_id 外键同步时间线（恢复的正文剥掉「## 时间」头行后重包裹）
      const sync = syncDiaryTimelineMessages(e.session, e.id, diaryLib.wrapDiaryTag(diaryBodyOnly(old), e.created_at));
      reply.send({ success: true, id: e.id, chars: old.length, syncedEvents: sync.patched, timelineMissing: sync.missing });
    } catch (err) {
      console.error("[xie-diary] 恢复历史版本失败:", err);
      reply.code(500).send({ error: err.message });
    }
  });
};
