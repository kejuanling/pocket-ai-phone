"use strict";

const assert = require("assert");
const fs = require("fs-extra");
const os = require("os");
const path = require("path");

const notebooks = require("../../lib/notebooks");
const papers = require("../../lib/papers");
const { createSessionCfg } = require("../../lib/session-cfg");
const shadow = require("../../context/context-v2-shadow");

function main() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "multi-nb-test-"));
  fs.ensureDirSync(path.join(base, "data"));

  // 1. Registry CRUD (no builtin default notebook)
  assert.strictEqual(notebooks.list(base).length, 0);
  assert.strictEqual(notebooks.normalizeId("default"), "none");
  assert.strictEqual(notebooks.normalizeId(""), "none");
  assert.strictEqual(notebooks.resolveBaseDir(base, "default"), null);

  const c1 = notebooks.create(base, "干活的");
  assert.ok(c1.ok && c1.notebook && c1.notebook.id.startsWith("nb_"));
  const nbWork = c1.notebook.id;

  const c2 = notebooks.create(base, "like");
  assert.ok(c2.ok && c2.notebook && c2.notebook.id.startsWith("nb_"));
  const nbLike = c2.notebook.id;

  const dup = notebooks.create(base, "干活的");
  assert.strictEqual(dup.ok, false, "duplicate name should fail");

  const r1 = notebooks.rename(base, nbWork, "工作笔记");
  assert.ok(r1.ok && r1.notebook.name === "工作笔记");
  assert.strictEqual(notebooks.rename(base, "default", "任意名").ok, false);

  // 2. Complete data isolation via withBaseDir
  const likeDir = notebooks.resolveBaseDir(base, nbLike);
  const likeAdd = papers.withBaseDir(likeDir, () => papers.portalAdd({ title: "陪伴笔记", content: "LIKE_NOTE_BODY", summary: "陪伴摘要" }));
  assert.ok(likeAdd.ok);
  papers.withBaseDir(likeDir, () => papers.pinPaper(likeAdd.id, true));

  const workDir = notebooks.resolveBaseDir(base, nbWork);
  const workAdd = papers.withBaseDir(workDir, () => papers.portalAdd({ title: "工作任务", content: "WORK_NOTE_BODY", summary: "工作摘要" }));
  assert.ok(workAdd.ok);
  papers.withBaseDir(workDir, () => papers.pinPaper(workAdd.id, true));

  // 3. Session binding & context-v2-shadow isolation
  const scfg = createSessionCfg(base);
  scfg.saveNotebookId("s_unbound", "default");
  scfg.saveNotebookId("s_like", nbLike);
  scfg.saveNotebookId("s_work", nbWork);

  const inUnbound = shadow.assembleInput({ baseDir: base, sessionId: "s_unbound", llmMessages: [], loadTimeline: () => [], normalizeContentToText: s => s });
  const inLike = shadow.assembleInput({ baseDir: base, sessionId: "s_like", llmMessages: [], loadTimeline: () => [], normalizeContentToText: s => s });
  const inWork = shadow.assembleInput({ baseDir: base, sessionId: "s_work", llmMessages: [], loadTimeline: () => [], normalizeContentToText: s => s });

  assert.strictEqual(inUnbound.notebookLines.length, 0, "unbound/default session must inject no notebook index");
  assert.strictEqual(inUnbound.pinnedNotesLines.length, 0, "unbound/default session must inject no pinned notes");

  assert.ok(inLike.notebookLines.join("\n").includes("陪伴笔记"));
  assert.ok(!inLike.notebookLines.join("\n").includes("工作任务"));
  assert.ok(inLike.pinnedNotesLines.join("\n").includes("LIKE_NOTE_BODY"));

  assert.ok(inWork.notebookLines.join("\n").includes("工作任务"));
  assert.ok(!inWork.notebookLines.join("\n").includes("陪伴笔记"));
  assert.ok(inWork.pinnedNotesLines.join("\n").includes("WORK_NOTE_BODY"));

  // 4. Preset sessions dynamically follow preset nb changes
  const cfgPath = path.join(base, "config", "chat-settings.json");
  fs.ensureDirSync(path.dirname(cfgPath));
  scfg.savePinnedScope("s_preset", { scope: "preset:p_demo", enabled: true });

  fs.writeJsonSync(cfgPath, { cfg: { sess_presets: [{ id: "p_demo", nb: nbWork }] } });
  assert.strictEqual(notebooks.resolveForSession(base, "s_preset").id, nbWork);

  fs.writeJsonSync(cfgPath, { cfg: { sess_presets: [{ id: "p_demo", nb: "" }] } });
  const resEmpty = notebooks.resolveForSession(base, "s_preset");
  assert.strictEqual(resEmpty.id, "none");
  assert.strictEqual(resEmpty.baseDir, null);

  // Preset removed -> falls back to session's saved notebook_id
  scfg.saveNotebookId("s_preset", nbLike);
  fs.writeJsonSync(cfgPath, { cfg: { sess_presets: [] } });
  assert.strictEqual(notebooks.resolveForSession(base, "s_preset").id, nbLike);

  // 5. Delete custom notebook (with backup)
  assert.strictEqual(notebooks.remove(base, "default").ok, false);
  const del = notebooks.remove(base, nbWork);
  assert.ok(del.ok);
  assert.strictEqual(notebooks.list(base).length, 1);

  fs.removeSync(base);
  console.log("ALL MULTI-NOTEBOOK TESTS PASSED");
}

main();
