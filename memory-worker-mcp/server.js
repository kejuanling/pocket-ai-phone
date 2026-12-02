"use strict";
/* [位置:memory-worker-mcp/server.js] [独立记忆外包工 MCP 服务] [完全独立于默认工具集的 MCP 服务，专供外包免费 AI 执行每日蒸馏（distill_*）与门卫评分补词（judge_*），监听 127.0.0.1:8782，经 nginx URL 随机密钥路径暴露] [注释时间 2026-12-02 改] */

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const ROOT_DIR = path.resolve(__dirname, "..");
const PORT = Number(process.env.MEMORY_WORKER_PORT || 8782);
const HOST = process.env.MEMORY_WORKER_HOST || "127.0.0.1";

const daySource = require(path.join(ROOT_DIR, "lib", "day-source"));
const { createStore } = require(path.join(ROOT_DIR, "memory", "memory-v2"));
const v2vectors = require(path.join(ROOT_DIR, "memory", "memory-v2-vectors"));
const { tokenize, similarity } = require(path.join(ROOT_DIR, "context", "context-v2-adapter"));
const { writeJsonAtomic } = require(path.join(ROOT_DIR, "utils", "json_atomic"));
const timeUtils = require(path.join(ROOT_DIR, "utils", "time_utils"));

const QUEUE_FILE = path.join(ROOT_DIR, "data", "memory_review_queue.json");
const QUEUE_LOCK_FILE = QUEUE_FILE + ".lock";
const DISTILL_STATE_FILE = path.join(ROOT_DIR, "data", "memory_distill_state.json");
const V2_CFG_FILE = path.join(ROOT_DIR, "data", "memory_v2_config.json");

function withQueueLock(fn, timeoutMs) {
  const limit = timeoutMs === undefined ? 2000 : timeoutMs;
  const start = Date.now();
  fs.mkdirSync(path.dirname(QUEUE_LOCK_FILE), { recursive: true });
  let fd = null;
  for (;;) {
    try { fd = fs.openSync(QUEUE_LOCK_FILE, "wx"); break; }
    catch (e) {
      if (e.code !== "EEXIST") throw e;
      if (Date.now() - start > limit) {
        try { fs.unlinkSync(QUEUE_LOCK_FILE); } catch (_) {}
        continue;
      }
      const buf = new Int32Array(new SharedArrayBuffer(4));
      Atomics.wait(buf, 0, 0, 10);
    }
  }
  try { return fn(); }
  finally {
    try { if (fd !== null) fs.closeSync(fd); } catch (_) {}
    try { fs.unlinkSync(QUEUE_LOCK_FILE); } catch (_) {}
  }
}

const TOOL_RESULT_MAX_CHARS = 800;
const CONTEXT_EDGE_TURNS = 20;
const TZ = timeUtils.resolveTimeZone();

function nowIso() { return new Date().toISOString(); }

function todayKey() {
  const p = timeUtils.getDatePartsInTimeZone(new Date(), TZ);
  const pad2 = n => (n < 10 ? "0" : "") + n;
  return p.year + "-" + pad2(p.month) + "-" + pad2(p.day);
}

function readJsonSafe(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    return raw == null ? fallback : raw;
  } catch (_) {
    return fallback;
  }
}

function normText(s) {
  return String(s || "").replace(/\s+/g, "").replace(/[「」『』"'“”‘’]/g, "").toLowerCase().trim();
}

function parseTriggers(raw) {
  if (!raw) return [];
  let arr = [];
  if (Array.isArray(raw)) arr = raw.map(x => String(x || "").trim()).filter(Boolean);
  else if (typeof raw === "string") arr = raw.split(/[,，、;\s]+/).map(x => x.trim()).filter(Boolean);
  return [...new Set(arr)].slice(0, 4);
}

function readAutoApprove() {
  const cfg = readJsonSafe(V2_CFG_FILE, {});
  return !!(cfg && cfg.judge_auto_approve);
}

function cosine(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || !a.length) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const den = Math.sqrt(na) * Math.sqrt(nb);
  return den > 0 ? dot / den : 0;
}

async function findSimilarActive(text, activeRows, vecCache, embedClient, topK) {
  const qNorm = String(text || "").trim();
  if (!qNorm || !activeRows.length) return [];
  const qt = tokenize(qNorm);
  let qVec = null;
  if (embedClient && !embedClient.fused()) {
    try {
      const res = await embedClient.embedBatch([qNorm], false, 8000);
      if (res && res[0] && res[0].length) qVec = res[0];
    } catch (_) {}
  }
  const scored = [];
  for (const e of activeRows) {
    const lit = similarity(qt, String(e.text || ""));
    let sem = 0;
    if (qVec && vecCache && vecCache[e.id] && Array.isArray(vecCache[e.id].v)) {
      sem = cosine(qVec, vecCache[e.id].v);
    }
    const score = Math.max(lit, sem);
    if (score >= 0.45) {
      scored.push({
        id: e.seq != null ? e.seq : e.id,
        raw_id: e.id,
        text: e.text,
        score: Math.round(score * 1000) / 1000,
      });
    }
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, topK || 3);
}

// ---------------- 6 Tools ----------------

async function handleDistillListDays(args) {
  const limit = Math.min(100, Math.max(1, parseInt(args.limit, 10) || 30));
  const st = readJsonSafe(DISTILL_STATE_FILE, {});
  const done = (st && st.done && typeof st.done === "object") ? st.done : {};
  const all = daySource.listDays(ROOT_DIR);
  const today = todayKey();
  const idx = daySource.getIndex(ROOT_DIR);
  const pending = [];
  for (const d of all) {
    if (done[d] || d >= today) continue;
    const probe = daySource.readDay(ROOT_DIR, d, { index: idx });
    if (probe.msgs && probe.msgs.length > 0) pending.push(d);
    if (pending.length >= limit) break;
  }
  const totalPending = all.filter(d => !done[d] && d < today).length;
  return {
    today,
    total_days: all.length,
    done_count: Object.keys(done).length,
    pending_approx: totalPending,
    pending_days: pending,
  };
}

async function handleDistillGetDay(args) {
  const date = String(args.date || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { error: "date 必填，格式 YYYY-MM-DD" };
  const part = Math.max(1, parseInt(args.part, 10) || 1);
  const partChars = Math.min(80000, Math.max(4000, parseInt(args.part_chars, 10) || 24000));
  const idx = daySource.getIndex(ROOT_DIR);
  const prevDay = daySource.shiftDay(date, -1);
  const nextDay = daySource.shiftDay(date, 1);
  const readOpts = { index: idx, maxMsgChars: 2000, includeTools: true, toolResultMaxChars: TOOL_RESULT_MAX_CHARS };
  const prev = prevDay ? daySource.readDay(ROOT_DIR, prevDay, Object.assign({}, readOpts, { sliceTurns: CONTEXT_EDGE_TURNS, fromEnd: true })) : { msgs: [], lines: [] };
  const dr = daySource.readDay(ROOT_DIR, date, readOpts);
  const next = nextDay ? daySource.readDay(ROOT_DIR, nextDay, Object.assign({}, readOpts, { sliceTurns: CONTEXT_EDGE_TURNS, fromEnd: false })) : { msgs: [], lines: [] };

  const fullText = [
    "=== 【前一天末尾对话】" + prevDay + " 最近 " + CONTEXT_EDGE_TURNS + " 轮（仅供上下文参考，严禁提取） ===",
    prev.lines.length ? prev.lines.join("\n") : "（前一天无对话）",
    "",
    "=== 【当天全部对话原文】" + date + " · 共 " + dr.msgs.length + " 条" + ((dr.tools || []).length ? " · 含工具记录 " + dr.tools.length + " 条" : "") + "（唯一提取目标） ===",
    dr.lines.length ? dr.lines.join("\n") : "（当天没有对话原文）",
    "",
    "=== 【后一天开头对话】" + nextDay + " 最近 " + CONTEXT_EDGE_TURNS + " 轮（仅供上下文参考，严禁提取） ===",
    next.lines.length ? next.lines.join("\n") : "（后一天无对话）",
  ].join("\n");

  const lines = fullText.split("\n");
  const chunks = [];
  let buf = [], len = 0;
  for (const ln of lines) {
    if (len + ln.length + 1 > partChars && buf.length) {
      chunks.push(buf.join("\n"));
      buf = [ln];
      len = ln.length + 1;
    } else {
      buf.push(ln);
      len += ln.length + 1;
    }
  }
  if (buf.length) chunks.push(buf.join("\n"));
  if (!chunks.length) chunks.push("");

  const pIdx = Math.min(part, chunks.length) - 1;
  return {
    date,
    part: pIdx + 1,
    total_parts: chunks.length,
    total_chars: fullText.length,
    msg_count: dr.msgs.length,
    tool_count: (dr.tools || []).length,
    content: chunks[pIdx],
  };
}

/* [位置:memory-worker-mcp/server.js·inferSourceSessionForCandidate] [为蒸馏候选自动推断隐藏来源会话 source_session] [需求:11-28 随手记20：不展示给 AI 和前端，仅落入底层 source_session 字段供记忆命中预选排除同会话] [注释时间 2026-11-28] */
function inferSourceSessionForCandidate(dayMsgs, candText, triggers) {
  if (!Array.isArray(dayMsgs) || !dayMsgs.length) return null;
  const allSids = [...new Set(dayMsgs.map(m => m && m.session).filter(Boolean))];
  if (!allSids.length) return null;
  if (allSids.length === 1) return allSids[0];
  const mTime = String(candText || "").match(/(\d{4}-\d{2}-\d{2})\s+(\d{1,2}):(\d{2})(?:\s*[-~～]\s*(\d{1,2}):(\d{2}))?/);
  if (mTime) {
    const startMin = parseInt(mTime[2], 10) * 60 + parseInt(mTime[3], 10);
    const endMin = mTime[4] ? (parseInt(mTime[4], 10) * 60 + parseInt(mTime[5], 10)) : startMin;
    const hitSids = new Set();
    for (const m of dayMsgs) {
      if (!m || !m.session || !m.time) continue;
      const ms = Date.parse(m.time);
      if (!Number.isFinite(ms)) continue;
      const bj = new Date(ms + 8 * 3600 * 1000);
      const mm = bj.getUTCHours() * 60 + bj.getUTCMinutes();
      if (mm >= startMin - 15 && mm <= endMin + 15) hitSids.add(m.session);
    }
    if (hitSids.size) return Array.from(hitSids).join(",");
  }
  const kwList = (Array.isArray(triggers) ? triggers : []).map(x => String(x || "").trim().toLowerCase()).filter(Boolean);
  if (kwList.length) {
    const hitSids = new Set();
    for (const m of dayMsgs) {
      if (!m || !m.session || !m.content) continue;
      const low = String(m.content).toLowerCase();
      if (kwList.some(k => low.includes(k))) hitSids.add(m.session);
    }
    if (hitSids.size) return Array.from(hitSids).join(",");
  }
  return allSids.join(",");
}

async function handleDistillSubmit(args) {
  const date = String(args.date || "").trim();
  const cands = Array.isArray(args.candidates) ? args.candidates : [];
  const markDone = args.mark_done !== false;

  const store = createStore({ rootDir: ROOT_DIR, config: {} });
  const activeSet = new Set(store.list({ status: "active" }).map(e => normText(e.text)));

  let dayMsgs = [];
  if (/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    try {
      const dr = daySource.readDay(ROOT_DIR, date, { index: daySource.getIndex(ROOT_DIR) });
      if (dr && Array.isArray(dr.msgs)) dayMsgs = dr.msgs;
    } catch (_) {}
  }

  let queued = 0;
  let skippedDup = 0;
  const queueIds = [];
  const now = nowIso();

  withQueueLock(() => {
    const queue = readJsonSafe(QUEUE_FILE, []);
    const queueSet = new Set(
      queue.filter(q => q && q.status === "pending_review" && q.draft && q.draft.text).map(q => normText(q.draft.text))
    );
    for (const c of cands) {
      if (!c || typeof c !== "object") continue;
      const text = String(c.text || c.content || "").trim();
      if (!text) continue;
      const key = normText(text);
      if (!key || activeSet.has(key) || queueSet.has(key)) {
        skippedDup++;
        continue;
      }
      queueSet.add(key);
      const qid = "mq_" + crypto.randomBytes(6).toString("hex");
      const triggers = parseTriggers(c.triggers);
      const sourceSession = inferSourceSessionForCandidate(dayMsgs, text, triggers);
      queue.push({
        id: qid,
        status: "pending_review",
        created_at: now,
        source: "memory_worker_mcp",
        reason: "外包 MCP 蒸馏提交（" + (date || "未标日期") + "）",
        details: ["由独立外包 MCP 蒸馏提交"],
        judge_status: "completed",
        judge: null,
        draft: {
          text,
          kind: "event",
          origin: "promotion",
          triggers,
          source_session: sourceSession,
          search_enabled: true,
          provenance: {
            method: "summary_promotion",
            channel: "dialog_distill",
            session_id: sourceSession,
            msg_id: null,
            quote: null,
            block_id: null,
          },
        },
      });
      queueIds.push(qid);
      queued++;
    }
    if (queued > 0) writeJsonAtomic(QUEUE_FILE, queue);
  });

  let marked = false;
  if (markDone && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
    const st = readJsonSafe(DISTILL_STATE_FILE, {});
    const done = Object.assign({}, (st && st.done && typeof st.done === "object") ? st.done : {});
    done[date] = now;
    writeJsonAtomic(DISTILL_STATE_FILE, Object.assign({}, st, {
      done,
      lastBatch: [date],
      lastBatchAt: now,
      batches: (Number(st && st.batches) || 0) + 1,
    }));
    marked = true;
  }

  return { ok: true, date: date || null, queued, skipped_dup: skippedDup, marked_done: marked, queue_ids: queueIds };
}

async function handleJudgeListPending(args) {
  const limit = Math.min(30, Math.max(1, parseInt(args.limit, 10) || 10));
  const queue = readJsonSafe(QUEUE_FILE, []);
  const pending = queue.filter(q =>
    q && q.status === "pending_review" && q.source !== "manual_direct" && q.judge_status !== "completed"
  );
  const picked = pending.slice(0, limit);
  const store = createStore({ rootDir: ROOT_DIR, config: {} });
  const activeRows = store.list({ status: "active" });

  let vecCache = null;
  let embedClient = null;
  try {
    embedClient = require(path.join(ROOT_DIR, "utils", "memory-embed-client"));
    await v2vectors.ensureVectors(activeRows);
    vecCache = readJsonSafe(path.join(ROOT_DIR, "data", "memory_v2_vectors.json"), {});
  } catch (_) {}

  const items = [];
  for (const q of picked) {
    const text = (q.draft && q.draft.text) || "";
    const sim = await findSimilarActive(text, activeRows, vecCache, embedClient, 3);
    items.push({
      queue_id: q.id,
      text,
      triggers: (q.draft && Array.isArray(q.draft.triggers)) ? q.draft.triggers : [],
      created_at: q.created_at,
      similar: sim.map(s => ({ id: s.id, text: s.text, score: s.score })),
    });
  }

  return {
    total_unjudged: pending.length,
    returned: items.length,
    auto_approve_enabled: readAutoApprove(),
    items,
  };
}

async function handleJudgeSubmit(args) {
  const results = Array.isArray(args.results) ? args.results : [];
  if (!results.length) return { error: "results 必填（非空数组）" };

  const autoOn = readAutoApprove();
  const store = createStore({ rootDir: ROOT_DIR, config: {} });
  const now = nowIso();
  let updated = 0;
  let autoApproved = 0;
  const notFound = [];

  withQueueLock(() => {
    const queue = readJsonSafe(QUEUE_FILE, []);
    const byId = new Map();
    for (const q of queue) {
      if (q && q.id) byId.set(q.id, q);
    }

    for (const r of results) {
      if (!r || typeof r !== "object") continue;
      const qid = String(r.queue_id || r.id || "").trim();
      const rec = byId.get(qid);
      if (!rec || rec.status !== "pending_review") {
        if (qid) notFound.push(qid);
        continue;
      }
      const wNum = r.worth == null ? null : Number(r.worth);
      const worth = (wNum != null && Number.isFinite(wNum) && wNum >= 0 && wNum <= 1)
        ? Math.round(wNum * 100) / 100
        : null;
      const worthReason = String(r.worth_reason || "").slice(0, 200) || null;
      const rel = String(r.relation || "coexist").trim();
      const relReason = String(r.relation_reason || "").slice(0, 200) || null;
      const triggers = r.triggers !== undefined ? parseTriggers(r.triggers) : null;

      if (triggers && triggers.length && rec.draft) {
        rec.draft.triggers = triggers;
      }
      const existingSim = (rec.judge && Array.isArray(rec.judge.similar)) ? rec.judge.similar : [];
      rec.judge = {
        worth,
        worth_reason: worthReason,
        volatility: null,
        volatility_reason: null,
        suggested_kind: null,
        suggested_kind_reason: null,
        similar: existingSim.length ? existingSim.map(s => Object.assign({}, s, { relation: rel, relation_reason: relReason })) : [],
      };
      rec.judge_status = "completed";
      rec.judge_error = null;
      rec.details = ["外包 MCP 门卫评分完成（relation=" + rel + (worth != null ? ", worth=" + worth : "") + "）"];
      updated++;

      if (autoOn && rel !== "duplicate" && worth != null && worth >= 0.6 && rec.draft && rec.draft.text) {
        const created = store.create({
          text: rec.draft.text,
          kind: "event",
          origin: rec.draft.origin || "promotion",
          triggers: Array.isArray(rec.draft.triggers) ? rec.draft.triggers : [],
          source_session: rec.draft.source_session || null,
          search_enabled: true,
          worth,
          worth_reason: worthReason,
          provenance: rec.draft.provenance || { method: "summary_promotion", channel: "dialog_distill" },
        });
        if (created && created.ok) {
          rec.status = "approved";
          rec.resolved_at = now;
          rec.entry_id = created.entry.id;
          autoApproved++;
        }
      }
    }

    if (updated > 0) writeJsonAtomic(QUEUE_FILE, queue);
  });
  return { ok: true, updated, auto_approved: autoApproved, auto_approve_enabled: autoOn, not_found: notFound };
}

async function handleMemoryLookup(args) {
  const store = createStore({ rootDir: ROOT_DIR, config: {} });
  const byId = String(args.id || "").trim();
  if (byId) {
    const e = store.get(byId);
    return e
      ? { items: [{ id: e.seq != null ? e.seq : e.id, content: e.text, tags: e.triggers || [], worth: e.worth, status: e.status }] }
      : { items: [] };
  }
  const q = String(args.q || "").trim();
  const limit = Math.min(50, Math.max(1, parseInt(args.limit, 10) || 10));
  const offset = Math.max(0, parseInt(args.offset, 10) || 0);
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
  const out = { items: page };
  if (rows.length !== page.length) out.total = rows.length;
  return out;
}

/* [位置:memory-worker-mcp/server.js·网关内部调用与会话/规则三工具] [迁移 session_context、session_state 并新增 get_rules] [需求:2026-11-28 将会话上下文与状态机工具迁入记忆工作 MCP，session_context 分为 before_state/after_state 两段且工具结果超 800 字截断（不保留 limit/max_chars），新增 get_rules 查看 1/2/3 三种工作前端提示词（默认不传 user 段）] [注释时间 2026-11-28] */
const GATEWAY_BASE = process.env.GATEWAY_URL || "http://127.0.0.1:3000";
const STATE_PROMPTS_FILE = path.join(ROOT_DIR, "data", "conversation_state_prompts.json");
const DISTILL_PROMPT_FILE = path.join(ROOT_DIR, "data", "memory_distill_prompt.json");
const JUDGE_PROMPT_FILE = path.join(ROOT_DIR, "data", "judge_prompt.json");

let _cachedInternalKey = null;
function getInternalKey() {
  if (_cachedInternalKey !== null) return _cachedInternalKey;
  if (process.env.INTERNAL_API_KEY) {
    _cachedInternalKey = String(process.env.INTERNAL_API_KEY).trim();
    return _cachedInternalKey;
  }
  try {
    const envTxt = fs.readFileSync(path.join(ROOT_DIR, ".env"), "utf8");
    const m = envTxt.match(/^INTERNAL_API_KEY=(.+)$/m);
    _cachedInternalKey = m ? m[1].trim().replace(/^["']|["']$/g, "") : "";
  } catch (_) {
    _cachedInternalKey = "";
  }
  return _cachedInternalKey;
}

async function gatewayFetch(method, urlPath, body, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs || 30000);
  try {
    const headers = { "x-internal-key": getInternalKey() };
    const opts = { method, headers, signal: ctrl.signal };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      opts.body = JSON.stringify(body);
    }
    const resp = await fetch(GATEWAY_BASE + urlPath, opts);
    const text = await resp.text();
    let data = null;
    try { data = JSON.parse(text); } catch (_) { data = { ok: false, error: "HTTP " + resp.status + ": " + text.slice(0, 200) }; }
    if (!resp.ok && data && !data.error) data.error = "HTTP " + resp.status;
    return data;
  } catch (e) {
    return { ok: false, error: e && e.name === "AbortError" ? "请求网关超时" : String((e && e.message) || e) };
  } finally {
    clearTimeout(timer);
  }
}

function isStateMsg(m) {
  if (!m || typeof m !== "object") return false;
  if (m._ctxRep && String(m.repId || "").startsWith("ctxrep_state_")) return true;
  if (typeof m.content === "string" && m.content.trimStart().startsWith("## Conversation State")) return true;
  return false;
}

function truncateToolText(s) {
  const str = String(s == null ? "" : s);
  if (str.length <= TOOL_RESULT_MAX_CHARS) return str;
  return str.slice(0, TOOL_RESULT_MAX_CHARS) + "…（已截断，原 " + str.length + " 字）";
}

function clipToolResultInMsg(m) {
  if (!m || typeof m !== "object") return m;
  const copy = Object.assign({}, m);
  if (copy.role === "tool") {
    if (typeof copy.content === "string" && copy.content.length > TOOL_RESULT_MAX_CHARS) {
      copy.content = truncateToolText(copy.content);
    } else if (Array.isArray(copy.content)) {
      copy.content = copy.content.map(part => {
        if (part && typeof part === "object" && typeof part.text === "string" && part.text.length > TOOL_RESULT_MAX_CHARS) {
          return Object.assign({}, part, { text: truncateToolText(part.text) });
        }
        return part;
      });
    }
  }
  if (Array.isArray(copy.tools)) {
    copy.tools = copy.tools.map(tc => {
      if (!tc || typeof tc !== "object") return tc;
      if (tc.result != null && String(tc.result).length > TOOL_RESULT_MAX_CHARS) {
        return Object.assign({}, tc, { result: truncateToolText(tc.result) });
      }
      return tc;
    });
  }
  return copy;
}

async function handleSessionContext(args) {
  const a = args || {};
  const sid = String(a.session_id || "").trim();
  if (!sid) return { error: "session_id 必填" };
  const partRaw = String(a.part || "after_state").trim().toLowerCase();
  const part = (partRaw === "before_state" || partRaw === "before") ? "before_state" : "after_state";
  const data = await gatewayFetch("GET", "/internal/session-context?session_id=" + encodeURIComponent(sid), undefined, 45000);
  if (!data || data.ok === false || data.error) {
    return { error: "获取会话上下文失败: " + ((data && data.error) || "未知错误") };
  }
  const msgs = Array.isArray(data.messages) ? data.messages : [];
  let stateIdx = -1;
  for (let i = 0; i < msgs.length; i++) {
    if (isStateMsg(msgs[i])) stateIdx = i;
  }
  let sliced;
  if (part === "before_state") {
    if (stateIdx >= 0) {
      sliced = msgs.slice(0, stateIdx);
    } else {
      sliced = msgs.filter(m => m && (m.role === "system" || m.role === "developer" || m.kind === "diary"));
    }
  } else {
    if (stateIdx >= 0) {
      sliced = msgs.slice(stateIdx + 1);
    } else {
      sliced = msgs.filter(m => m && m.role !== "system" && m.role !== "developer" && m.kind !== "diary");
    }
  }
  const clipped = sliced.map(clipToolResultInMsg);
  return {
    session_id: sid,
    part,
    state_found: stateIdx >= 0,
    total_messages: msgs.length,
    message_count: clipped.length,
    messages: clipped,
  };
}

async function handleSessionState(args) {
  const a = args || {};
  const action = String(a.action || "get").trim().toLowerCase();
  const sid = String(a.session_id || "").trim();
  if (!sid) return { error: "session_id 必填" };
  if (action === "get") {
    const data = await gatewayFetch("GET", "/internal/session-state?session_id=" + encodeURIComponent(sid), undefined, 20000);
    if (!data || data.ok === false || data.error) {
      return { error: "读取状态机失败: " + ((data && data.error) || "未知错误") };
    }
    return data;
  }
  if (action === "update") {
    const stateTxt = String(a.state || "").trim();
    if (!stateTxt) return { error: "update 时 state 必填（最新流动层状态正文）" };
    if (a.lu_add !== undefined && !Array.isArray(a.lu_add)) return { error: "lu_add 必须是字符串数组" };
    if (a.lu_insert !== undefined && !Array.isArray(a.lu_insert)) return { error: "lu_insert 必须是对象数组（每项含 after 与 text）" };
    if (a.lu_update !== undefined && !Array.isArray(a.lu_update)) return { error: "lu_update 必须是对象数组（每项含 index 与 text）" };
    const payload = {
      session_id: sid,
      state: stateTxt,
      lu_add: a.lu_add || [],
      lu_insert: a.lu_insert || [],
      lu_update: a.lu_update || [],
    };
    const data = await gatewayFetch("POST", "/internal/session-state", payload, 30000);
    if (!data || data.ok === false || data.error) {
      return { error: "更新状态机失败: " + ((data && data.error) || "未知错误") };
    }
    return data;
  }
  return { error: "action 只能是 get 或 update" };
}

async function handleGetRules(args) {
  const a = args || {};
  const workRaw = String(a.work == null ? "" : a.work).trim().toLowerCase();
  const includeUser = a.include_user === true;

  const stateData = readJsonSafe(STATE_PROMPTS_FILE, { list: [] });
  const stateList = Array.isArray(stateData && stateData.list) ? stateData.list : [];
  const distillData = readJsonSafe(DISTILL_PROMPT_FILE, {});
  const judgeData = readJsonSafe(JUDGE_PROMPT_FILE, {});

  if (!workRaw || workRaw === "list") {
    return {
      works: [
        { id: "1", key: "state", name: "状态机", prompt_count: stateList.length },
        { id: "2", key: "distill", name: "对话摘要提取", prompt_count: distillData && distillData.distill_system_prompt ? 1 : 0 },
        { id: "3", key: "judge", name: "门卫", prompt_count: judgeData && judgeData.template ? 1 : 0 },
      ],
      note: "传入 work（1/state、2/distill、3/judge）查看对应前端提示词；user 段默认不返回。",
    };
  }

  if (workRaw === "1" || workRaw === "state" || workRaw === "状态机") {
    const prompts = stateList.map(p => {
      const item = {
        id: p.id || "",
        name: p.name || "",
        system: p.system || "",
        updated_at: p.updated_at || "",
      };
      if (includeUser && p.user_template) item.user_template = p.user_template;
      return item;
    });
    return { work: "1", key: "state", name: "状态机", count: prompts.length, prompts };
  }

  if (workRaw === "2" || workRaw === "distill" || workRaw === "对话摘要提取" || workRaw === "每日蒸馏") {
    const out = {
      work: "2",
      key: "distill",
      name: "对话摘要提取",
      system: String((distillData && distillData.distill_system_prompt) || ""),
    };
    if (includeUser && distillData && distillData.distill_user_prompt) {
      out.user = String(distillData.distill_user_prompt);
    }
    return out;
  }

  if (workRaw === "3" || workRaw === "judge" || workRaw === "门卫") {
    return {
      work: "3",
      key: "judge",
      name: "门卫",
      prompt: String((judgeData && judgeData.template) || ""),
    };
  }

  return { error: "work 只能是 1/state（状态机）、2/distill（对话摘要提取）、3/judge（门卫），或留空查看清单" };
}

const TOOLS = [
  {
    name: "distill_list_days",
    description: "查看尚未蒸馏的对话日期列表（自动跳过今天与空天），返回待蒸日期数组与整体进度。",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "integer", description: "最多返回多少天，默认 30" },
      },
    },
    handler: handleDistillListDays,
  },
  {
    name: "distill_get_day",
    description: "拉取指定日期（YYYY-MM-DD）的打包对话原文：已自动排除归档与不参与检索的会话组，包含前一天末尾 20 轮参考 + 当天全部对话 + 后一天开头 20 轮参考，单条工具记录截断于 800 字。严格只按事件提炼当天值得留存的具体事情（格式：事件主题（YYYY-MM-DD 时段或时间）：具体事实，不记流水账）。内容较长时按 part 分段拉取。",
    inputSchema: {
      type: "object",
      properties: {
        date: { type: "string", description: "目标日期，格式 YYYY-MM-DD" },
        part: { type: "integer", description: "分段序号（从 1 开始，默认 1）" },
        part_chars: { type: "integer", description: "单段最大字符数，默认 24000" },
      },
      required: ["date"],
    },
    handler: handleDistillGetDay,
  },
  {
    name: "distill_submit",
    description: "提交某一天提取好的事件数组直接进入待审队列（仅做基础同文去重、不走门卫拦截），并可将该日期标记为已蒸馏。",
    inputSchema: {
      type: "object",
      properties: {
        date: { type: "string", description: "对应日期，格式 YYYY-MM-DD" },
        candidates: {
          type: "array",
          description: "事件候选数组",
          items: {
            type: "object",
            properties: {
              text: { type: "string", description: "事件正文：事件主题（YYYY-MM-DD 时段或时间）：具体事实，可带少量有信息量的原话" },
              triggers: { type: "array", items: { type: "string" }, description: "1-4 个具体检索关键词" },
            },
            required: ["text"],
          },
        },
        mark_done: { type: "boolean", description: "是否把该日期标记为已蒸馏，默认 true" },
      },
      required: ["date", "candidates"],
    },
    handler: handleDistillSubmit,
  },
  {
    name: "judge_list_pending",
    description: "分批拉取待审队列里尚未评分的候选事件，每条自动附带基于正文向量+字面检索出的最相似已有记忆，供门卫判重、打分与补齐关键词。",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "integer", description: "本次拉取条数，默认 10，最大 30" },
      },
    },
    handler: handleJudgeListPending,
  },
  {
    name: "judge_submit",
    description: "批量回写门卫评分结果（评分 worth 0-1、理由、是否重复 relation、以及补齐/修正后的关键词 triggers）。若前端已开启「自动通过」开关，不重复且评分 >= 0.6 的条目将自动入池。",
    inputSchema: {
      type: "object",
      properties: {
        results: {
          type: "array",
          description: "评分结果数组",
          items: {
            type: "object",
            properties: {
              queue_id: { type: "string", description: "待审条目的 queue_id" },
              worth: { type: "number", description: "价值评分（0 到 1 小数）" },
              worth_reason: { type: "string", description: "一句话评分理由" },
              relation: { type: "string", enum: ["duplicate", "update", "coexist"], description: "与相似已有记忆的关系" },
              relation_reason: { type: "string", description: "一句话关系说明" },
              triggers: { type: "array", items: { type: "string" }, description: "可选：补齐或修正后的 1-4 个检索关键词" },
            },
            required: ["queue_id", "worth"],
          },
        },
      },
      required: ["results"],
    },
    handler: handleJudgeSubmit,
  },
  {
    name: "memory_lookup",
    description: "只读检索现有记忆池中的客观事件（支持空格分词多关键词搜正文，或按序号 id 单查），供查重核对用。",
    inputSchema: {
      type: "object",
      properties: {
        q: { type: "string", description: "搜索关键词（空格隔开多词，需全部命中正文）" },
        id: { type: "string", description: "记忆序号 id（传 id 直接查单条）" },
        limit: { type: "integer", description: "返回条数，默认 10" },
        offset: { type: "integer", description: "分页偏移，默认 0" },
      },
    },
    handler: handleMemoryLookup,
  },
  {
    name: "session_context",
    description: "按 session_id 实时获取指定小手机会话的上下文，按范围二选一查看：\n- part=\"before_state\"：查看从人设到状态机之前的内容（人设、永久上下文、笔记本目录、置顶笔记、日记等，不含状态机本身及后续对话）。\n- part=\"after_state\"（默认）：查看状态机之后的最新对话与工具调用记录（单条工具结果超过 800 字自动截断）。",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string", description: "目标小手机会话 ID（必填）" },
        part: {
          type: "string",
          enum: ["before_state", "after_state"],
          description: "查看范围：before_state=人设到状态机前的内容；after_state=状态机后的对话内容（默认）",
        },
      },
      required: ["session_id"],
    },
    handler: handleSessionContext,
  },
  {
    name: "session_state",
    description: "查看或更新指定会话的状态机（交接单与来路账本）。\n- action=\"get\"（默认）：查看当前最新 state 正文与带序号的来路列表。\n- action=\"update\"：传入最新 state 正文，并可按需维护来路（lu_add 末尾追加、lu_insert 按序号插队、lu_update 按序号修改），更新后自动推进覆盖点并重建会话快照。\n具体写作规范请先调用 get_rules(work=\"state\") 查看前端提示词。",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["get", "update"], description: "get=查看最新状态机与带序号来路（默认）；update=写入新版本并自动重建快照" },
        session_id: { type: "string", description: "目标小手机会话 ID（必填）" },
        state: { type: "string", description: "update 必填：最新的状态机现在层正文" },
        lu_add: { type: "array", items: { type: "string" }, description: "update 可选：在来路末尾追加的新条目数组" },
        lu_insert: {
          type: "array",
          items: {
            type: "object",
            properties: {
              after: { type: "integer", description: "插到第几条来路后面（0 表示插到最前面）" },
              text: { type: "string", description: "带日期的来路事件内容" },
            },
            required: ["after", "text"],
          },
          description: "update 可选：按序号插队补录来路条目",
        },
        lu_update: {
          type: "array",
          items: {
            type: "object",
            properties: {
              index: { type: "integer", description: "要修改的来路序号（从 1 开始）" },
              text: { type: "string", description: "修改后的来路内容" },
            },
            required: ["index", "text"],
          },
          description: "update 可选：按序号更新某一条已有来路",
        },
      },
      required: ["session_id"],
    },
    handler: handleSessionState,
  },
  {
    name: "get_rules",
    description: "查看记忆工作流三项任务的前端提示词规则：\n1. state（状态机）\n2. distill（对话摘要提取 / 每日蒸馏）\n3. judge（门卫评估）\n不传 work 时列出 1/2/3 三种工作目录；传入 work（支持 \"1\"/\"state\"、\"2\"/\"distill\"、\"3\"/\"judge\"）返回对应前端提示词（多套提示词如状态机会全部返回；默认不返回 user 段，如需查看可传 include_user=true）。",
    inputSchema: {
      type: "object",
      properties: {
        work: { type: "string", description: "可选：\"1\"/\"state\"（状态机）、\"2\"/\"distill\"（对话摘要提取）、\"3\"/\"judge\"（门卫）；留空列出三种工作" },
        include_user: { type: "boolean", description: "可选：是否附带 user 段提示词，默认 false（不传）" },
      },
    },
    handler: handleGetRules,
  },
];

const TOOL_MAP = new Map(TOOLS.map(t => [t.name, t]));

// ---------------- MCP Streamable HTTP JSON-RPC ----------------

function sendRpc(req, res, payload) {
  const accept = String(req.headers.accept || "").toLowerCase();
  const body = JSON.stringify(payload);
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Accept, Mcp-Session-Id");
  res.setHeader("Access-Control-Allow-Methods", "POST, GET, OPTIONS");
  if (accept.includes("text/event-stream") && !accept.includes("application/json")) {
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache" });
    res.end("event: message\ndata: " + body + "\n\n");
  } else {
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(body);
  }
}

async function handleRpc(msg) {
  const id = msg && msg.id !== undefined ? msg.id : null;
  const method = String((msg && msg.method) || "");
  const params = (msg && msg.params) || {};

  if (method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: String(params.protocolVersion || "2025-03-26"),
        capabilities: { tools: {} },
        serverInfo: { name: "memory-worker-mcp", version: "1.0.0" },
      },
    };
  }
  if (method === "notifications/initialized") return null;
  if (method === "ping") return { jsonrpc: "2.0", id, result: {} };
  if (method === "tools/list") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        tools: TOOLS.map(t => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
      },
    };
  }
  if (method === "tools/call") {
    const name = String(params.name || "");
    const t = TOOL_MAP.get(name);
    if (!t) {
      return { jsonrpc: "2.0", id, error: { code: -32601, message: "Unknown tool: " + name } };
    }
    try {
      const out = await t.handler(params.arguments || {});
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(out, null, 2) }],
          isError: !!(out && out.error),
        },
      };
    } catch (err) {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify({ error: String((err && err.message) || err) }) }],
          isError: true,
        },
      };
    }
  }
  return { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found: " + method } };
}

const server = http.createServer((req, res) => {
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Content-Type, Accept, Mcp-Session-Id",
      "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
    });
    res.end();
    return;
  }
  if (req.method === "GET") {
    res.writeHead(405, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: "Method Not Allowed (use POST for MCP JSON-RPC)" }));
    return;
  }
  if (req.method !== "POST") {
    res.writeHead(405);
    res.end();
    return;
  }
  let raw = "";
  let tooLarge = false;
  req.on("data", chunk => {
    if (tooLarge) return;
    raw += chunk;
    if (raw.length > 10 * 1024 * 1024) {
      tooLarge = true;
      res.writeHead(413, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Payload Too Large" } }));
      req.destroy();
    }
  });
  req.on("end", async () => {
    if (tooLarge) return;
    try {
      let msg;
      try { msg = JSON.parse(raw); } catch (_) {
        res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }));
        return;
      }
      const out = await handleRpc(msg);
      if (out === null) {
        res.writeHead(202);
        res.end();
        return;
      }
      sendRpc(req, res, out);
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32603, message: String((err && err.message) || err) } }));
      } else if (!res.writableEnded) {
        try { res.end(); } catch (_) {}
      }
    }
  });
});

server.listen(PORT, HOST, () => {
  console.log("[memory-worker-mcp] listening on http://" + HOST + ":" + PORT + "/mcp");
});
