/* [位置:lib/timeline-versions.js] [同会话版本存档（双层锚点：编辑用户消息挂用户、重生成AI挂AI）] [11-10 初版；2026-11-26 升级为双层结构：顶层 slots 存用户编辑版本，每槽可选 ai:{cur,slots} 存该用户版本下的 AI 重生成版本；自动兼容旧单层存档（所有存档用户正文与现网一致时按 AI 层识别）] [注释时间 2026-11-26]
   文件：data/timeline_versions/<sid>.json  =  { "<锚点 user 消息 id>": { v: 2, cur: Number, slots: [ {content, tail, at, ai?: {cur, slots:[{tail, at}]}} ] } }
   约定：
   - 顶层 cur 指向「此刻活在时间线里」的用户槽，它自己的 content/tail 是 null（真身在时间线）；其余用户槽存完整的用户内容与切走时的整段尾巴，同时保留各自名下的 ai 子树。
   - 当前用户槽若存在 ai 子树，ai.cur 指向「此刻活在时间线里」的 AI 槽（tail 为 null）；其余 AI 槽存该轮及之后的整段尾巴。
   - 本文件只做数据变换和读写，不碰时间线：调用方先算出结果、先把时间线落盘成功，再 save 版本文件。 */
"use strict";
const fs = require("fs");
const path = require("path");

const MAX_SLOTS = 20;   // 每层最多留多少个版本；超出丢最旧的非当前槽
const SID_RE = /^[A-Za-z0-9_-]+$/;

function dirOf(baseDir) { return path.join(baseDir, "data", "timeline_versions"); }
function fileOf(baseDir, sid) {
  if (!SID_RE.test(String(sid || ""))) throw new Error("非法会话ID");
  return path.join(dirOf(baseDir), sid + ".json");
}

function load(baseDir, sid) {
  try {
    const f = fileOf(baseDir, sid);
    if (!fs.existsSync(f)) return {};
    const o = JSON.parse(fs.readFileSync(f, "utf8"));
    return (o && typeof o === "object" && !Array.isArray(o)) ? o : {};
  } catch (e) { console.warn("[timeline-versions] 读取失败 " + sid + ": " + e.message); return {}; }
}

// 空对象 = 没有任何版本，直接删文件，不留空壳
function save(baseDir, sid, store) {
  const f = fileOf(baseDir, sid);
  if (!store || !Object.keys(store).length) { try { fs.unlinkSync(f); } catch (e) { if (e.code !== "ENOENT") throw e; } return; }
  fs.mkdirSync(dirOf(baseDir), { recursive: true });
  const tmp = f + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(store));
  fs.renameSync(tmp, f);
}

function dropSession(baseDir, sid) {
  try { fs.unlinkSync(fileOf(baseDir, sid)); return true; } catch (e) { if (e.code !== "ENOENT") console.warn("[timeline-versions] 删会话版本失败 " + sid + ": " + e.message); return false; }
}

// 锚点消息被删：它名下所有版本一起删。返回是否有变化（调用方决定要不要 save）
function dropAnchors(store, ids) {
  let hit = false;
  (ids || []).forEach(function (id) { if (store[id]) { delete store[id]; hit = true; } });
  return hit;
}

function clone(x) { return JSON.parse(JSON.stringify(x)); }

function sameContent(a, b) {
  try { return JSON.stringify(a) === JSON.stringify(b); } catch (e) { return a === b; }
}

/* [位置:lib/timeline-versions.js·normalizeEntry] [旧单层存档自动归类] [2026-11-26：11-10 旧版把用户编辑与 AI 重生成混在顶层 slots；当 liveContent 可得且所有非当前槽的 content 都与 liveContent 相同，说明从未改过用户消息，自动归类/升级到当前用户槽的 ai 子树，让存量会话里的 ‹2/2› 立刻回到 AI 气泡下] [注释时间 2026-11-26] */
function normalizeEntry(entry, liveContent) {
  if (!entry || !Array.isArray(entry.slots)) return entry;
  if (entry.v >= 2) return entry;
  if (entry.slots.some(function (s) { return s && s.ai; })) { entry.v = 2; return entry; }
  if (liveContent === undefined || entry.slots.length < 2) return entry;
  let allSame = true;
  for (let i = 0; i < entry.slots.length; i++) {
    if (i === entry.cur) continue;
    const s = entry.slots[i];
    if (!s || s.content === undefined || s.content === null || !sameContent(s.content, liveContent)) {
      allSame = false;
      break;
    }
  }
  entry.v = 2;
  if (!allSame) return entry;
  const curSlot = entry.slots[entry.cur] || {};
  const aiSlots = entry.slots.map(function (s, i) {
    return {
      tail: i === entry.cur ? null : clone(s && s.tail != null ? s.tail : []),
      at: (s && s.at) || null
    };
  });
  entry.slots = [{
    content: null,
    tail: null,
    at: curSlot.at || null,
    ai: { cur: entry.cur, slots: aiSlots }
  }];
  entry.cur = 0;
  return entry;
}

function trimSlots(obj) {
  while (obj.slots.length > MAX_SLOTS) {
    const drop = obj.cur === 0 ? 1 : 0;
    obj.slots.splice(drop, 1);
    if (drop < obj.cur) obj.cur -= 1;
  }
}

/* [位置:lib/timeline-versions.js·pruneEmptyAiSlots] [清理AI层空尾巴幽灵槽] [2026-11-26 报障：旧版删掉某版AI回复后会在 slots 里留下 tail:[] 的空槽，导致仍显示 2/2 且切回去一片空白；非当前 AI 槽若 tail 为空则直接裁掉，剩 <=1 个时回收 ai 子树] [注释时间 2026-11-26] */
function pruneEmptyAiSlots(store, anchorId) {
  const e = store && store[anchorId];
  if (!e || !Array.isArray(e.slots)) return false;
  let dirty = false;
  for (let u = 0; u < e.slots.length; u++) {
    const uSlot = e.slots[u];
    const ai = uSlot && uSlot.ai;
    if (!ai || !Array.isArray(ai.slots)) continue;
    for (let i = ai.slots.length - 1; i >= 0; i--) {
      if (i === ai.cur) continue;
      const s = ai.slots[i];
      if (!s || !Array.isArray(s.tail) || s.tail.length === 0) {
        ai.slots.splice(i, 1);
        if (i < ai.cur) ai.cur -= 1;
        dirty = true;
      }
    }
    if (ai.slots.length <= 1) { delete uSlot.ai; dirty = true; }
  }
  if (dirty && e.slots.length <= 1 && !(e.slots[0] && e.slots[0].ai)) delete store[anchorId];
  return dirty;
}

/* [位置:lib/timeline-versions.js·archive] [版本存档（区分 user / ai 两层）] [mode='ai'：重生成 AI 回复，存入当前用户槽的 ai.slots；mode='user'：编辑用户消息并重生成，存入顶层 slots 并保留旧用户槽的 ai 子树；省略 mode 默认 'user' 兼容旧调用] [注释时间 2026-11-26] */
function archive(store, anchorId, live, mode) {
  const lv = mode === "ai" ? "ai" : "user";
  const now = new Date().toISOString();
  let e = store[anchorId];
  if (e && !e.v && live && live.content !== undefined) normalizeEntry(e, live.content);
  if (e) pruneEmptyAiSlots(store, anchorId);
  e = store[anchorId];

  if (lv === "ai") {
    if (!Array.isArray(live && live.tail) || !live.tail.length) {
      const u0 = e && e.slots && e.slots[e.cur];
      const a0 = u0 && u0.ai;
      return { level: "ai", count: (a0 && a0.slots) ? a0.slots.length : 1, cur: a0 ? a0.cur : 0 };
    }
    if (!e || !Array.isArray(e.slots) || !e.slots.length) {
      e = { v: 2, cur: 0, slots: [{ content: null, tail: null, at: now }] };
      store[anchorId] = e;
    }
    e.v = 2;
    const uSlot = e.slots[e.cur];
    if (!uSlot.ai || !Array.isArray(uSlot.ai.slots) || !uSlot.ai.slots.length) {
      uSlot.ai = { cur: 0, slots: [{ tail: null, at: now }] };
    }
    uSlot.ai.slots[uSlot.ai.cur] = { tail: clone(live.tail || []), at: now };
    uSlot.ai.slots.push({ tail: null, at: now });
    uSlot.ai.cur = uSlot.ai.slots.length - 1;
    trimSlots(uSlot.ai);
    return { level: "ai", count: uSlot.ai.slots.length, cur: uSlot.ai.cur };
  }

  if (!e || !Array.isArray(e.slots) || !e.slots.length) {
    e = { v: 2, cur: 0, slots: [{ content: null, tail: null, at: null }] };
    store[anchorId] = e;
  }
  e.v = 2;
  const prevAi = e.slots[e.cur] && e.slots[e.cur].ai;
  e.slots[e.cur] = { content: clone(live.content), tail: clone(live.tail || []), at: now };
  if (prevAi) e.slots[e.cur].ai = prevAi;
  e.slots.push({ content: null, tail: null, at: now });
  e.cur = e.slots.length - 1;
  trimSlots(e);
  return { level: "user", count: e.slots.length, cur: e.cur };
}

/* [位置:lib/timeline-versions.js·switchTo] [按层切换版本（user / ai）] [level='ai'：仅切换当前用户槽下的 AI 回复尾巴，用户消息正文不动；level='user'：切换用户消息正文与整段尾巴，同时各自保留其 ai 子树] [注释时间 2026-11-26] */
function switchTo(store, anchorId, index, live, level) {
  const e = store[anchorId];
  if (!e || !Array.isArray(e.slots)) return null;
  if (!e.v && live && live.content !== undefined) normalizeEntry(e, live.content);
  const lv = level === "ai" ? "ai" : "user";

  if (lv === "ai") {
    const uSlot = e.slots[e.cur];
    const ai = uSlot && uSlot.ai;
    if (!ai || !Array.isArray(ai.slots)) return null;
    if (!Number.isInteger(index) || index < 0 || index >= ai.slots.length || index === ai.cur) return null;
    const target = ai.slots[index];
    if (!target || target.tail == null) return null;
    const out = { content: live.content, tail: clone(target.tail) };
    ai.slots[ai.cur] = { tail: clone(live.tail || []), at: new Date().toISOString() };
    ai.slots[index] = { tail: null, at: target.at || null };
    ai.cur = index;
    return out;
  }

  if (!Number.isInteger(index) || index < 0 || index >= e.slots.length || index === e.cur) return null;
  const target = e.slots[index];
  if (!target || target.tail == null) return null;
  const prevAi = e.slots[e.cur] && e.slots[e.cur].ai;
  const targetAi = target.ai;
  const out = { content: clone(target.content), tail: clone(target.tail) };
  e.slots[e.cur] = { content: clone(live.content), tail: clone(live.tail || []), at: new Date().toISOString() };
  if (prevAi) e.slots[e.cur].ai = prevAi;
  e.slots[index] = { content: null, tail: null, at: target.at || null };
  if (targetAi) e.slots[index].ai = targetAi;
  e.cur = index;
  return out;
}

/* [位置:lib/timeline-versions.js·removeSlot] [删掉一个非当前版本（按层回收）] [AI 层删到只剩 1 个时清掉 uSlot.ai，若顶层也只有 1 个则回收整条；用户层删到只剩 1 个且无剩余 AI 版本时回收整条] [注释时间 2026-11-26] */
function removeSlot(store, anchorId, index, level) {
  const e = store[anchorId];
  if (!e || !Array.isArray(e.slots)) return false;
  const lv = level === "ai" ? "ai" : "user";

  if (lv === "ai") {
    const uSlot = e.slots[e.cur];
    const ai = uSlot && uSlot.ai;
    if (!ai || !Array.isArray(ai.slots)) return false;
    if (!Number.isInteger(index) || index < 0 || index >= ai.slots.length || index === ai.cur) return false;
    ai.slots.splice(index, 1);
    if (index < ai.cur) ai.cur -= 1;
    if (ai.slots.length <= 1) delete uSlot.ai;
    if (e.slots.length <= 1 && !uSlot.ai) delete store[anchorId];
    return true;
  }

  if (!Number.isInteger(index) || index < 0 || index >= e.slots.length || index === e.cur) return false;
  e.slots.splice(index, 1);
  if (index < e.cur) e.cur -= 1;
  if (e.slots.length <= 1) {
    const remainAi = e.slots[0] && e.slots[0].ai;
    if (!remainAi || !Array.isArray(remainAi.slots) || remainAi.slots.length <= 1) delete store[anchorId];
  }
  return true;
}

/* 找到紧跟某条 user 锚点之后、下一条 user 之前的最后一条 assistant 消息 id（供前端把 AI 版本条挂到 AI 气泡下） */
function findAiTargetId(timeline, anchorIdx) {
  if (!Array.isArray(timeline) || anchorIdx < 0) return null;
  let lastAiId = null;
  for (let i = anchorIdx + 1; i < timeline.length; i++) {
    const m = timeline[i];
    if (!m || m.role === "system") continue;
    if (m.role === "user") break;
    if (m.role === "assistant" && m.id) lastAiId = m.id;
  }
  return lastAiId;
}

/* 单条锚点给前端的摘要：{ user?: {count, cur}, ai?: {count, cur, targetId} }，两层都 <2 返回 null */
function entrySummary(entry, liveContent, aiTargetId) {
  if (!entry || !Array.isArray(entry.slots)) return null;
  const e = clone(entry);
  if (!e.v && liveContent !== undefined) normalizeEntry(e, liveContent);
  const tmp = { _: e };
  pruneEmptyAiSlots(tmp, "_");
  if (!tmp._) return null;
  const uCount = e.slots.length;
  const uSlot = e.slots[e.cur];
  const ai = uSlot && uSlot.ai;
  const aCount = (ai && Array.isArray(ai.slots)) ? ai.slots.length : 0;
  if (uCount < 2 && aCount < 2) return null;
  const out = {};
  if (uCount >= 2) out.user = { count: uCount, cur: e.cur };
  if (aCount >= 2) out.ai = { count: aCount, cur: ai.cur, targetId: aiTargetId || null };
  return out;
}

// 给前端的摘要：支持传完整 timeline 数组（推荐，可自动识别旧单层并带出 ai.targetId），也兼容传 existingIds Set
function summary(store, timelineOrIds) {
  const out = {};
  if (Array.isArray(timelineOrIds)) {
    const idPos = new Map();
    timelineOrIds.forEach(function (m, i) { if (m && m.id && !idPos.has(m.id)) idPos.set(m.id, i); });
    Object.keys(store || {}).forEach(function (id) {
      const idx = idPos.get(id);
      if (idx === undefined) return;
      const es = entrySummary(store[id], timelineOrIds[idx].content, findAiTargetId(timelineOrIds, idx));
      if (es) out[id] = es;
    });
    return out;
  }
  const has = timelineOrIds instanceof Set ? timelineOrIds : new Set(timelineOrIds || []);
  Object.keys(store || {}).forEach(function (id) {
    if (!has.has(id)) return;
    const es = entrySummary(store[id], undefined, null);
    if (es) out[id] = es;
  });
  return out;
}

/* 把「锚点 + 用户内容 + 尾巴」组回一份新时间线（不改传入的 timeline） */
function composeTimeline(timeline, anchorIdx, content, tail) {
  const head = timeline.slice(0, anchorIdx + 1);
  const a = Object.assign({}, head[anchorIdx]);
  if (content !== undefined && content !== null) a.content = content;
  head[anchorIdx] = a;
  return head.concat(tail || []);
}

/* 压缩联动（2026-11-10 产品确定）：确认压缩块后，被压区间内的版本锚点条目一起删掉 */
function coveredAnchors(store, idPos, blocks) {
  const out = [];
  const range = [];
  (blocks || []).forEach(function (b) {
    const m = (b && Array.isArray(b.matched) && b.matched.length) ? b.matched : null;
    if (!m) return;
    let a = null, z = null;
    for (let i = 0; i < m.length; i++) { if (m[i] && m[i].id) { a = m[i]; break; } }
    for (let i = m.length - 1; i >= 0; i--) { if (m[i] && m[i].id) { z = m[i]; break; } }
    if (!a || !z) return;
    const s = idPos.get(String(a.id)), e = idPos.get(String(z.id));
    if (s === undefined || e === undefined) return;
    range.push(s <= e ? [s, e] : [e, s]);
  });
  if (!range.length) return out;
  Object.keys(store || {}).forEach(function (id) {
    const p = idPos.get(String(id));
    if (p === undefined) return;
    for (let i = 0; i < range.length; i++) { if (p >= range[i][0] && p <= range[i][1]) { out.push(id); break; } }
  });
  return out;
}

module.exports = {
  MAX_SLOTS, load, save, dropSession, dropAnchors, normalizeEntry, pruneEmptyAiSlots,
  archive, switchTo, removeSlot, findAiTargetId, entrySummary, summary,
  composeTimeline, coveredAnchors, fileOf
};
