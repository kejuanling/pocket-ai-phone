"use strict";

module.exports = function registerPapersInternalRoutes(app, deps) {
  const {
    baseDir,
    backupBeforeToolDelete,
    xieDiaryAuth,
  } = deps;

  // 小世界门户「留纸」页旧 API：补挂 xieDiaryAuth 与同门户口径一致（2026-12-02 q5 清理）
  app.get("/papers/api/list", { preHandler: xieDiaryAuth }, async (req, reply) => {
    try {
      // 2026-10-03：留纸改 data/papers.json，接口按 id 点名
      const papers = require("../lib/papers");
      const list = papers.listPapers().slice(0, 100).map(e => ({
        id: e.id, session: e.session, title: e.title, time: e.time
      }));
      reply.send({ papers: list });
    } catch (err) {
      console.error("[papers] 门户列表失败:", err);
      reply.code(500).send({ error: err.message });
    }
  });

  app.get("/papers/api/read", { preHandler: xieDiaryAuth }, async (req, reply) => {
    try {
      const paperStore = require("../lib/paper-store");
      const e = paperStore.getEntry(baseDir, (req.query || {}).id);
      if (!e) return reply.code(404).send({ error: "纸不存在" });
      reply.send({ id: e.id, title: e.title, content: e.content });
    } catch (err) {
      console.error("[papers] 门户读取失败:", err);
      reply.code(500).send({ error: err.message });
    }
  });

  // ===== MCP 工具（tools_server.py）经内部接口读写留纸（2026-10-03；2026-11-25 支持按会话绑定多本笔记本隔离）=====
  // 写操作集中在网关单进程，避免多进程并发写 papers.json；鉴权由全局 /internal 钩子处理。
  function _paperNbBase(req) {
    const sid = String((req.query && req.query.session_id) || (req.body && req.body.session_id) || "").trim();
    const nb = require("../lib/notebooks").resolveForSession(baseDir, sid);
    return nb.baseDir; // null 表示当前会话未绑定笔记本
  }
  app.post("/internal/paper", async (req, reply) => {
    try {
      const body = req.body || {};
      const nbBase = _paperNbBase(req);
      if (!nbBase) return reply.code(400).send({ error: "当前会话未绑定笔记本" });
      // 10-29：AI add 带 folder（完整路径，不存在会自动出现）；关键词 tags 与分类 category 不收（关键词只有用户能写）
      const papers = require("../lib/papers");
      const r = papers.withBaseDir(nbBase, () => papers.portalAdd({
        content: body.content, title: body.title, summary: body.summary, reason: body.reason, folder: body.folder,
      }));
      if (!r || !r.ok) return reply.code(400).send({ error: (r && r.error) || "留纸失败" });
      /* [位置:routes/server.js·/internal/paper 回包] [超长拆篇要把 ids 全回给工具] [11-16：正文超 20000 字会拆成多篇（标题·1/·2），只回一个 id 的话 AI 不知道后面还有几篇] [注释时间 2026-11-16] */
      reply.send({ success: true, id: r.id, ids: r.ids || [r.id], parts: r.parts || 1, titles: r.titles || [r.title],
        title: r.title, summary: r.summary || "", reason: r.reason || "",
        folder: body.folder ? String(body.folder).trim() : "",
        created_at: r.created_at, updated_at: r.updated_at, chars: r.chars, time: r.time });
    } catch (err) {
      console.error("[internal/paper] 留纸失败:", err);
      reply.code(500).send({ error: err.message });
    }
  });
  // 读留纸：不带参=最近 10 张列表（id/标题/时间/会话）；带 id=N=那一张干净正文（支持 start_line/end_line 分段读与 numbered）
  app.get("/internal/paper/view", async (req, reply) => {
    try {
      const nbBase = _paperNbBase(req);
      if (!nbBase) return reply.code(400).send({ error: "当前会话未绑定笔记本" });
      const papers = require("../lib/papers");
      const q = req.query || {};
      const id = String(q.id || "").trim();
      if (id) {
        /* [位置:server.js·/internal/paper/view] [单篇读取改走 papers.readPaper] [11-29：去掉冗余系统头与 edit(patch) 保持一致，新增 start_line/end_line 分段读、total_lines/chars/pinned] [注释时间 2026-11-29] */
        const r = papers.withBaseDir(nbBase, () => papers.readPaper({
          id,
          start_line: q.start_line,
          end_line: q.end_line,
          numbered: q.numbered === "1" || q.numbered === "true",
        }));
        if (!r || !r.ok) return reply.code(r && r.notFound ? 404 : 400).send({ error: (r && r.error) || "读取失败" });
        return reply.send(r);
      }
      // 1009-10：limit 控制列表张数（默认 10，上限 50），tools_server view_paper 透传
      let limit = parseInt(String((req.query || {}).limit || "10"), 10);
      if (!Number.isInteger(limit) || limit < 1) limit = 10;
      if (limit > 50) limit = 50;
      const all = papers.withBaseDir(nbBase, () => papers.listPapers());
      const list = all.filter(e => !e.is_index).slice(0, limit).map(e => ({
        id: e.id, title: e.title, summary: e.summary, folder: e.folder || "",
        time: e.time, created_at: e.created_at, updated_at: e.updated_at,
      }));
      reply.send({ papers: list, total: all.length,
        message: "带 id=编号 可看对应那张全文；limit 控制列表张数（默认10，最多50）" });
    } catch (err) {
      console.error("[internal/paper/view] 读留纸失败:", err);
      reply.code(500).send({ error: err.message });
    }
  });

  // 2026-10-16 工具集 v2：notebook 工具的分类概览 / 查询搜索 / 编辑（鉴权同上，走全局 /internal 钩子）
  app.get("/internal/paper/overview", async (req, reply) => {
    try {
      const nbBase = _paperNbBase(req);
      if (!nbBase) return reply.code(400).send({ error: "当前会话未绑定笔记本" });
      const papers = require("../lib/papers");
      reply.send(papers.withBaseDir(nbBase, () => papers.categoryOverview()));
    } catch (err) {
      console.error("[internal/paper/overview] 失败:", err);
      reply.code(500).send({ error: err.message });
    }
  });
  app.get("/internal/paper/query", async (req, reply) => {
    try {
      const nbBase = _paperNbBase(req);
      if (!nbBase) return reply.code(400).send({ error: "当前会话未绑定笔记本" });
      const q = req.query || {};
      let folder = q.folder;
      if (folder !== undefined && folder !== null && String(folder).trim() !== "") {
        const resolved = paperFolderRef(folder, nbBase);
        if (resolved === null) return reply.code(400).send({ error: "没有这个文件夹（fid 要用目录清单里当前的；或直接给完整路径）" });
        folder = resolved;
      }
      const papers = require("../lib/papers");
      reply.send(papers.withBaseDir(nbBase, () => papers.queryPapers({
        q: q.q,
        limit: q.limit,
        offset: q.offset,
        folder,
        regex: q.regex === "1" || q.regex === "true",
        recursive: q.recursive === "1" || q.recursive === "true",
        with_lines: q.with_lines === "1" || q.with_lines === "true",
        includeSubfolders: q.include_subfolders === "1" || q.include_subfolders === "true",
      })));
    } catch (err) {
      console.error("[internal/paper/query] 失败:", err);
      reply.code(500).send({ error: err.message });
    }
  });
  app.post("/internal/paper/edit", async (req, reply) => {
    try {
      const nbBase = _paperNbBase(req);
      if (!nbBase) return reply.code(400).send({ error: "当前会话未绑定笔记本" });
      const b = req.body || {};
      const papers = require("../lib/papers");
      const r = papers.withBaseDir(nbBase, () => papers.editPaper({
        id: b.id, mode: b.mode, content: b.content, old: b.old, new: b.new, replace_all: b.replace_all, title: b.title, summary: b.summary, reason: b.reason,   // 不收 category / tags（见上）；2026-11-21 新增 old/new/replace_all 局部替换
      }));
      if (!r || !r.ok) return reply.code(400).send({ error: (r && r.error) || "编辑失败" });
      reply.send(Object.assign({ success: true }, r));
    } catch (err) {
      console.error("[internal/paper/edit] 失败:", err);
      reply.code(500).send({ error: err.message });
    }
  });

  // 10-29：AI 工具的文件夹操作（notebook action=folder_add / edit 改文件夹摘要）。
  // folder 参数认 fid（目录清单里的 f1/f2…，随增删漂移，以当前概览为准）或完整路径（稳定，推荐）。
  function paperFolderRef(v, nbBase) {
    const s = String(v == null ? "" : v).trim();
    if (!/^f\d+$/i.test(s)) return s;
    const papers = require("../lib/papers");
    const hit = papers.withBaseDir(nbBase, () => papers.portalFoldersBrief()).find(r => r.fid.toLowerCase() === s.toLowerCase());
    return hit ? hit.path : null;
  }
  app.post("/internal/paper/folder/add", async (req, reply) => {
    try {
      const nbBase = _paperNbBase(req);
      if (!nbBase) return reply.code(400).send({ error: "当前会话未绑定笔记本" });
      const papers = require("../lib/papers");
      const r = papers.withBaseDir(nbBase, () => papers.portalFolderAddDeep((req.body || {}).path));
      if (!r || !r.ok) return reply.code(400).send({ error: (r && r.error) || "新建文件夹失败" });
      reply.send(Object.assign({ success: true }, r));
    } catch (err) {
      console.error("[internal/paper/folder/add] 失败:", err);
      reply.code(500).send({ error: err.message });
    }
  });
  app.post("/internal/paper/folder/edit", async (req, reply) => {
    try {
      const nbBase = _paperNbBase(req);
      if (!nbBase) return reply.code(400).send({ error: "当前会话未绑定笔记本" });
      const b = req.body || {};
      const ref = paperFolderRef(b.folder, nbBase);
      if (!ref) return reply.code(400).send({ error: "没有这个文件夹（fid 要用目录清单里当前的；或直接给完整路径）" });
      const papers = require("../lib/papers");
      const r = papers.withBaseDir(nbBase, () => papers.portalFolderSummary(ref, b.summary));
      if (!r || !r.ok) return reply.code(400).send({ error: (r && r.error) || "改摘要失败" });
      reply.send(Object.assign({ success: true, folder: r.path }, r));
    } catch (err) {
      console.error("[internal/paper/folder/edit] 失败:", err);
      reply.code(500).send({ error: err.message });
    }
  });
  /* [位置:server.js·/internal/paper/move & folder/rename & folder/delete] [AI 笔记本移动与文件夹重命名/删除] [11-29：把 lib/papers.js 已有的移动笔记、重命名文件夹、删空文件夹能力接给 AI 工具] [注释时间 2026-11-29] */
  app.post("/internal/paper/move", async (req, reply) => {
    try {
      const nbBase = _paperNbBase(req);
      if (!nbBase) return reply.code(400).send({ error: "当前会话未绑定笔记本" });
      const b = req.body || {};
      const rawFolder = b.folder == null ? "" : String(b.folder).trim();
      let target = "";
      if (rawFolder) {
        const ref = paperFolderRef(rawFolder, nbBase);
        if (ref === null) return reply.code(400).send({ error: "没有这个文件夹（fid 要用目录清单里当前的；或直接给完整路径）" });
        target = ref;
      }
      const papers = require("../lib/papers");
      const r = papers.withBaseDir(nbBase, () => papers.portalMove(b.id, target, { autoCreate: b.auto_create !== false }));
      if (!r || !r.ok) return reply.code(400).send({ error: (r && r.error) || "移动失败" });
      reply.send(Object.assign({ success: true }, r));
    } catch (err) {
      console.error("[internal/paper/move] 失败:", err);
      reply.code(500).send({ error: err.message });
    }
  });
  app.post("/internal/paper/folder/rename", async (req, reply) => {
    try {
      const nbBase = _paperNbBase(req);
      if (!nbBase) return reply.code(400).send({ error: "当前会话未绑定笔记本" });
      const b = req.body || {};
      const ref = paperFolderRef(b.path || b.folder, nbBase);
      if (!ref) return reply.code(400).send({ error: "没有这个文件夹（fid 要用目录清单里当前的；或直接给完整路径）" });
      const papers = require("../lib/papers");
      const r = papers.withBaseDir(nbBase, () => papers.portalFolderRename(ref, b.new_name));
      if (!r || !r.ok) return reply.code(400).send({ error: (r && r.error) || "重命名失败" });
      reply.send(Object.assign({ success: true }, r));
    } catch (err) {
      console.error("[internal/paper/folder/rename] 失败:", err);
      reply.code(500).send({ error: err.message });
    }
  });
  app.post("/internal/paper/folder/delete", async (req, reply) => {
    try {
      const nbBase = _paperNbBase(req);
      if (!nbBase) return reply.code(400).send({ error: "当前会话未绑定笔记本" });
      const b = req.body || {};
      const ref = paperFolderRef(b.path || b.folder, nbBase);
      if (!ref) return reply.code(400).send({ error: "没有这个文件夹（fid 要用目录清单里当前的；或直接给完整路径）" });
      const papers = require("../lib/papers");
      const r = papers.withBaseDir(nbBase, () => papers.portalFolderDelete(ref));
      if (!r || !r.ok) return reply.code(400).send({ error: (r && r.error) || "删除文件夹失败" });
      reply.send(Object.assign({ success: true }, r));
    } catch (err) {
      console.error("[internal/paper/folder/delete] 失败:", err);
      reply.code(500).send({ error: err.message });
    }
  });

  /* [位置:server.js·/internal/paper/pin] [AI 工具置顶/取消置顶笔记] [11-02：notebook edit 传 pinned；置顶的笔记全文进上下文 Pinned Notes 块（重建快照时更新），目录行标题带·已置顶] [注释时间 2026-11-02] */
  app.post("/internal/paper/pin", async (req, reply) => {
    try {
      const nbBase = _paperNbBase(req);
      if (!nbBase) return reply.code(400).send({ error: "当前会话未绑定笔记本" });
      const b = req.body || {};
      const papers = require("../lib/papers");
      const r = papers.withBaseDir(nbBase, () => papers.pinPaper(b.id, b.pinned));
      if (!r || !r.ok) return reply.code(400).send({ error: (r && r.error) || "置顶失败" });
      reply.send(Object.assign({ success: true }, r));
    } catch (err) {
      console.error("[internal/paper/pin] 失败:", err);
      reply.code(500).send({ error: err.message });
    }
  });

  app.post("/internal/paper/delete", async (req, reply) => {
    try {
      const nbBase = _paperNbBase(req);
      if (!nbBase) return reply.code(400).send({ error: "当前会话未绑定笔记本" });
      const id = Number((req.body || {}).id);
      if (!Number.isInteger(id) || id < 1) return reply.code(400).send({ error: "id 必填（取自 list 返回的 id）" });
      const paperStore = require("../lib/paper-store");
      const e = paperStore.getEntry(nbBase, id);
      if (!e) return reply.code(404).send({ error: "没有这一篇：id=" + id });
      if (e.is_index) return reply.code(400).send({ error: "笔记本目录由系统维护，不能删" });
      const dir = backupBeforeToolDelete("paper-" + id, [paperStore.storePath(nbBase), paperStore.historyPath(nbBase)]);
      const papers = require("../lib/papers");
      const r = papers.withBaseDir(nbBase, () => papers.portalDelete(id));
      if (!r || !r.ok) return reply.code(400).send({ error: (r && r.error) || "删除失败" });
      console.warn("[tool-delete] AI 删除笔记 id=" + id + " 标题=" + (e.title || "") + " 备份=" + dir);
      reply.send({ success: true, id, title: e.title || "", backup: dir });
    } catch (err) {
      console.error("[internal/paper/delete] 失败:", err);
      reply.code(500).send({ error: err.message });
    }
  });
};
