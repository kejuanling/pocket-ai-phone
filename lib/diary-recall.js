"use strict";
/* [位置:lib/diary-recall.js] [日记混合召回引擎与调参/屏蔽底座] [用词面切词+DF去噪与 bge-m3 向量缓存做归一化加权融合，按绝对门槛过滤并经 keyword-window 截断片段；发给模型只留日期/片段/id，完整证据与提词诊断供前端展示与精准片段屏蔽] [注释时间 2026-12-01] */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const diaryStore = require("./diary-store");
const recallSources = require("./recall-sources");
const keywordWindow = require("./keyword-window");
const embedClient = require("../utils/memory-embed-client");
const { writeJsonAtomic } = require("../utils/json_atomic");

const ROOT_DIR = path.join(__dirname, "..");
const EMBED_BATCH_SIZE = 16;

const DEFAULT_CONFIG = {
  enabled: true,
  side_chars: 40,
  word_weight: 0.55,
  vec_weight: 0.45,
  min_score: 0.50,
  max_hits: 2,
  cooldown_hours: 48,
  max_df_ratio: 0.25,
  short_term_max_df: 5,
  extra_stopwords: ["哈哈", "哈哈哈", "哈哈哈哈", "笑死", "晚安", "抱抱", "马上回来", "洗个澡"],
  keep_terms: [],
};

const CONFIG_BOUNDS = {
  side_chars: [15, 150, true],
  word_weight: [0, 1, false],
  vec_weight: [0, 1, false],
  min_score: [0.2, 0.9, false],
  max_hits: [1, 3, true],
  cooldown_hours: [1, 168, true],
  max_df_ratio: [0.05, 0.8, false],
  short_term_max_df: [1, 30, true],
};

function dataPaths(baseDir) {
  const b = baseDir || ROOT_DIR;
  return {
    config: path.join(b, "data", "diary_recall_config.json"),
    state: path.join(b, "data", "diary_recall_state.json"),
    blocks: path.join(b, "data", "diary_recall_blocks.json"),
    vectors: path.join(b, "data", "diary_vectors.json"),
  };
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch (_) { return fallback; }
}

function clampNum(v, lo, hi, isInt, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  const c = Math.max(lo, Math.min(hi, n));
  return isInt ? Math.round(c) : Math.round(c * 1000) / 1000;
}

function normalizeWordList(arr) {
  if (!Array.isArray(arr)) return [];
  const out = [];
  const seen = new Set();
  for (const item of arr) {
    const s = String(item == null ? "" : item).trim().toLowerCase();
    if (!s || s.length > 24 || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
    if (out.length >= 200) break;
  }
  return out;
}

function normalizeConfig(raw) {
  const src = (raw && typeof raw === "object") ? raw : {};
  const cfg = Object.assign({}, DEFAULT_CONFIG);
  if (typeof src.enabled === "boolean") cfg.enabled = src.enabled;
  for (const k of Object.keys(CONFIG_BOUNDS)) {
    const [lo, hi, isInt] = CONFIG_BOUNDS[k];
    if (src[k] !== undefined) cfg[k] = clampNum(src[k], lo, hi, isInt, cfg[k]);
  }
  if (cfg.word_weight + cfg.vec_weight <= 0) {
    cfg.word_weight = DEFAULT_CONFIG.word_weight;
    cfg.vec_weight = DEFAULT_CONFIG.vec_weight;
  }
  if (src.extra_stopwords !== undefined) cfg.extra_stopwords = normalizeWordList(src.extra_stopwords);
  if (src.keep_terms !== undefined) cfg.keep_terms = normalizeWordList(src.keep_terms);
  return cfg;
}

function readConfig(baseDir) {
  const p = dataPaths(baseDir).config;
  return normalizeConfig(readJson(p, {}));
}

function saveConfig(baseDir, patch) {
  const p = dataPaths(baseDir).config;
  const cur = readConfig(baseDir);
  const next = normalizeConfig(Object.assign({}, cur, patch || {}));
  writeJsonAtomic(p, next);
  return next;
}

function readBlocks(baseDir) {
  const j = readJson(dataPaths(baseDir).blocks, { items: [] });
  return Array.isArray(j && j.items) ? j.items : [];
}

function addBlock(baseDir, entry) {
  const p = dataPaths(baseDir).blocks;
  const items = readBlocks(baseDir);
  const item = {
    id: "drb_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 6),
    diary_id: Number(entry.diary_id),
    mode: entry.mode === "vector" ? "vector" : "keyword",
    term: entry.term ? String(entry.term).trim().toLowerCase() : "",
    span: Array.isArray(entry.span) && entry.span.length === 2 ? [Number(entry.span[0]) || 0, Number(entry.span[1]) || 0] : [0, 0],
    snippet_preview: String(entry.snippet_preview || "").slice(0, 80),
    query_vec: Array.isArray(entry.query_vec) ? entry.query_vec : undefined,
    created_at: new Date().toISOString(),
  };
  items.push(item);
  writeJsonAtomic(p, { version: 1, items });
  return item;
}

// ── 纯函数工具：清洗、日记正文解析、词频统计、提词、打分、屏蔽判定 ──

/* [位置:lib/diary-recall.js·cleanQuery] [清洗提词与向量输入] [先剥除 <current_time> 与 [图片 id:...] / [表情包 ...] / [语音] / [文件 ...] / [视频] 等系统占位符再提词，避免「图片」等占位词混入提取词] [注释时间 2026-12-01；改动：新增方括号媒体与系统占位符剥离] */
function cleanQuery(raw) {
  return String(raw == null ? "" : raw)
    .replace(/<current_time>[\s\S]*?<\/current_time>/gi, " ")
    .replace(/\[(?:图片|照片|表情包|语音|音频|文件|视频|附件|Image|Audio)(?:\s+[^\]]*)?\]/gi, " ")
    .replace(/\[(?:系统唤醒|系统回执|系统消息)\]/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function parseDiaryEntry(e) {
  const raw = String((e && e.content) || "");
  const m = raw.match(/^##\s*(\d{4}-\d{2}-\d{2})[^\n]*\n*/);
  const date = m ? m[1] : (e && e.created_at ? String(e.created_at).slice(0, 10) : "");
  const body = raw.replace(/^##\s*\d{4}-\d{2}-\d{2}[^\n]*\n*/, "").trim();
  return { id: Number(e.id), date, body, created_at: (e && e.created_at) || "" };
}

function buildDiaryCorpusStats(entries) {
  const df = new Map();
  const docs = [];
  for (const e of entries) {
    const parsed = parseDiaryEntry(e);
    if (!parsed.body) continue;
    const low = parsed.body.toLowerCase();
    const g = recallSources.grams(parsed.body);
    // 也把英文数字 >=2 且含数字或 >=3 的词计入 DF
    const alnums = low.match(/[a-z0-9][a-z0-9._-]{1,24}/g) || [];
    for (const a of alnums) {
      if (a.length >= 3 || (/[a-z]/.test(a) && /\d/.test(a))) g.add(a);
    }
    for (const term of g) df.set(term, (df.get(term) || 0) + 1);
    docs.push(Object.assign(parsed, { low, grams: g }));
  }
  return { docs, df, totalDocs: docs.length };
}

const ZH_SEGMENTER = (typeof Intl !== "undefined" && Intl.Segmenter)
  ? new Intl.Segmenter("zh-CN", { granularity: "word" })
  : null;

const STOP_CHAR_RE = /[的了是在和与及我你她他它们这那有就也都不吗呢啊吧么哦嗯呀啦哈呗嘛哟哇]/;
const STOP_WORDS = new Set([
  "今天", "明天", "昨天", "现在", "一下", "一个", "一点", "什么", "怎么", "可以",
  "觉得", "知道", "时候", "但是", "因为", "所以", "还是", "已经", "没有", "不是",
  "好像", "真的", "自己", "东西", "事情", "晚上", "早上", "中午", "时间", "出来",
  "起来", "过来", "回来", "看到", "看见", "一起", "这个", "那个", "应该", "需要",
  "感觉", "刚才", "刚刚", "其实", "就是", "然后", "而且", "如果", "虽然", "不过",
  "有点", "有些", "很多", "好多", "这么", "那么", "这里", "那里", "以前", "以后",
  "最近", "一直", "还是", "本来", "反正", "大概", "可能", "突然", "忽然", "居然",
]);
const BAD_PREFIX_CH = new Set(Array.from("去来上下到从往向把被给让跟对比为按靠用拿找看说听写做搞弄打吃喝玩买卖发回问答走跑坐站躺睡醒等帮忘记怕爱恨想要会能得该敢肯愿才又再还先刚快别挺蛮超太很真好最更多少总老常正直光只单每各某另"));
const BAD_SUFFIX_CH = new Set(Array.from("去来了着过上下里中内外前后边旁完好到住起开掉走回出进看说吃喝玩做呢啊呀吧吗哦嗯啦哈呗嘛哟哇"));

/* [位置:lib/diary-recall.js·extractChineseTerms] [基于中文词边界的提词器] [12-01：替换原 2-4 字暴力滑窗，改用 Intl.Segmenter 按词边界切分并仅在合法边界拼 2-4 字复合词，杜绝「半小」「课去」「课上」这类无意义跨词碎片] [注释时间 2026-12-01] */
function extractChineseTerms(text, dfMap) {
  const out = new Set();
  const s = String(text == null ? "" : text).toLowerCase();
  const runs = s.match(/[一-龥]+/g) || [];
  for (const run of runs) {
    if (run.length < 2) continue;
    const tokens = ZH_SEGMENTER
      ? Array.from(ZH_SEGMENTER.segment(run)).map(x => x.segment).filter(Boolean)
      : [run];

    // 1. 词典直接切出的 ≥2 字完整实词
    for (const tok of tokens) {
      if (tok.length >= 2 && tok.length <= 6 && !STOP_CHAR_RE.test(tok) && !STOP_WORDS.has(tok)) {
        out.add(tok);
      }
    }

    // 2. 相邻 2~3 个词元拼成 2~4 字复合词（如「水课」「半小时」「红心木瓜」「烤红薯」「麻辣拌」）
    // 规则：不粘停用词、首尾不落无意义虚词/动补字，且拼出的复合词须在日记语料中真实出现过（df>0），杜绝「今天又」「美丽异」「店倒闭」「课去」「课上」等跨词碎串
    for (let i = 0; i < tokens.length; i++) {
      let acc = tokens[i];
      if (STOP_CHAR_RE.test(acc) || STOP_WORDS.has(acc)) continue;
      if (acc.length === 1 && BAD_PREFIX_CH.has(acc)) continue;
      for (let j = i + 1; j < tokens.length && j <= i + 2; j++) {
        const tj = tokens[j];
        if (STOP_CHAR_RE.test(tj) || STOP_WORDS.has(tj)) break;
        acc += tj;
        if (acc.length > 4) break;
        if (tj.length === 1 && BAD_SUFFIX_CH.has(tj)) continue;
        if (STOP_WORDS.has(acc)) continue;
        if (dfMap && !(dfMap.get(acc) > 0)) continue;
        out.add(acc);
      }
    }
  }
  return out;
}

function extractQueryTerms(rawQuery, dfMap, totalDocs, cfg) {
  const q = cleanQuery(rawQuery);
  const c = normalizeConfig(cfg);
  const extraStop = new Set(c.extra_stopwords || []);
  const keepSet = new Set(c.keep_terms || []);
  const maxDf = Math.max(4, Math.ceil(Math.max(1, totalDocs) * c.max_df_ratio));

  const candMap = new Map(); // term -> { term, weight, source }
  const filtered = [];
  const filteredSeen = new Set();
  const recordFilter = (term, reason) => {
    const key = term + "|" + reason;
    if (filteredSeen.has(key) || filtered.length >= 24) return;
    filteredSeen.add(key);
    filtered.push({ term, reason });
  };
  const addCand = (term, weight, source) => {
    const t = String(term || "").trim().toLowerCase();
    if (!t || t.length < 2) return;
    const prev = candMap.get(t);
    if (!prev || weight > prev.weight) candMap.set(t, { term: t, weight, source });
  };

  // 1. 白名单优先直接匹配
  const qlow = q.toLowerCase();
  for (const kt of keepSet) {
    if (kt && qlow.indexOf(kt) >= 0) addCand(kt, 1.5, "keep");
  }

  // 2. 书名号/引号内专名
  const quotedRe = /[《「“"]([^》」”"\n]{2,16})[》」”"]/g;
  let qm;
  while ((qm = quotedRe.exec(q))) {
    const inner = qm[1].trim();
    if (inner.length >= 2) addCand(inner, 1.6, "quoted");
  }

  // 3. 英文/数字专名（如 GPT-6.2、APEC、bge-m3）
  const alnums = qlow.match(/[a-z0-9][a-z0-9._-]{1,24}/g) || [];
  for (const a of alnums) {
    if (a.length >= 3 || (/[a-z]/.test(a) && /\d/.test(a))) {
      if (!/^\d{4}$/.test(a)) addCand(a, 1.4, "alnum");
    }
  }

  // 4. 基于中文词边界切词（先挖掉自定义屏蔽短语，避免其子串漏网）
  let qForGrams = qlow;
  for (const sw of extraStop) {
    if (sw && qForGrams.indexOf(sw) >= 0) {
      qForGrams = qForGrams.split(sw).join(" ");
      recordFilter(sw, "自定义屏蔽词");
    }
  }
  const gs = extractChineseTerms(qForGrams, dfMap);
  for (const g of gs) {
    const w = g.length >= 4 ? 1.25 : (g.length === 3 ? 1.15 : 0.85);
    addCand(g, w, "gram");
  }

  // 5. 应用自定义屏蔽词 & DF 去噪
  const kept = [];
  for (const item of candMap.values()) {
    const t = item.term;
    if (extraStop.has(t)) {
      recordFilter(t, "自定义屏蔽词");
      continue;
    }
    const df = dfMap.get(t) || 0;
    if (item.source === "keep") {
      kept.push(Object.assign({}, item, { df }));
      continue;
    }
    if (totalDocs > 0 && df > maxDf) {
      recordFilter(t, "泛词 " + df + "/" + totalDocs);
      continue;
    }
    if (item.source === "gram" && t.length === 2 && df > c.short_term_max_df) {
      recordFilter(t, "2字高频 " + df + "/" + totalDocs);
      continue;
    }
    kept.push(Object.assign({}, item, { df }));
  }

  // 长度降序、权重降序，去掉被更长已保留词完全包含且 df 更高的冗余子串
  kept.sort((a, b) => b.term.length - a.term.length || b.weight - a.weight);
  const terms = [];
  for (const it of kept) {
    if (it.source === "gram" && it.df > 0 && terms.some(p => p.df > 0 && p.term.length > it.term.length && p.term.indexOf(it.term) >= 0)) {
      continue;
    }
    terms.push(it);
  }
  return { query: q, terms, filtered };
}

function scoreKeywordMatch(doc, queryTerms, totalDocs) {
  if (!doc || !doc.low || !queryTerms.length) return { word_score: 0, matched_terms: [] };
  const matched = [];
  for (const qt of queryTerms) {
    if (doc.low.indexOf(qt.term) >= 0) matched.push(qt);
  }
  if (!matched.length) return { word_score: 0, matched_terms: [] };

  // 去重被更长命中词包含的子串（避免「马天宇」同时算「马天」「天宇」）
  matched.sort((a, b) => b.term.length - a.term.length || b.weight - a.weight);
  const uniq = [];
  for (const m of matched) {
    if (uniq.some(u => u.term.length > m.term.length && u.term.indexOf(m.term) >= 0)) continue;
    uniq.push(m);
  }

  const N = Math.max(10, totalDocs || 10);
  let raw = 0;
  for (const m of uniq) {
    const df = Math.max(1, m.df || 1);
    const idf = Math.log((N + 1) / (df + 0.5)) / Math.log(N + 1); // (0, 1]
    const lenBoost = m.term.length >= 4 ? 1.35 : (m.term.length === 3 ? 1.25 : 0.85);
    const rareBoost = (df <= 2 && m.term.length >= 3) ? 1.2 : 1.0;
    raw += m.weight * lenBoost * rareBoost * (0.45 + 0.55 * idf);
  }
  const wordScore = Math.round((1 - Math.exp(-raw / 1.35)) * 1000) / 1000;
  return { word_score: wordScore, matched_terms: uniq.map(u => u.term) };
}

function cosineSim(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || !a.length) return 0;
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
  return dot;
}

function mapVecScore(cosSim) {
  if (!Number.isFinite(cosSim)) return 0;
  const v = (cosSim - 0.38) / (0.82 - 0.38);
  return Math.round(Math.max(0, Math.min(1, v)) * 1000) / 1000;
}

function spansOverlap(a, b, pad) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== 2 || b.length !== 2) return false;
  const p = Number(pad) || 0;
  return a[0] <= b[1] + p && b[0] <= a[1] + p;
}

function locateSnippet(body, matchedTerms, queryText, sideChars) {
  const text = String(body || "");
  const side = Math.max(15, Number(sideChars) || 40);
  const q = matchedTerms.length ? matchedTerms : queryText;
  const loc = keywordWindow.locate(text, q, { side });
  if (loc && Array.isArray(loc.ranges) && loc.ranges.length) {
    const r = loc.ranges[loc.best >= 0 ? loc.best : 0];
    const prefix = r.start > 0 ? "……" : "";
    const suffix = r.end < text.length ? "……" : "";
    const snip = prefix + text.slice(r.start, r.end).replace(/\s+/g, " ").trim() + suffix;
    return { snippet: snip, span: [r.start, r.end] };
  }
  const end = Math.min(text.length, side * 2);
  const snip = text.slice(0, end).replace(/\s+/g, " ").trim() + (end < text.length ? "……" : "");
  return { snippet: snip, span: [0, end] };
}

function isSegmentBlocked(blocks, diaryId, matchedTerms, span, queryVec) {
  if (!Array.isArray(blocks) || !blocks.length) return false;
  const rel = blocks.filter(b => b && Number(b.diary_id) === Number(diaryId));
  if (!rel.length) return false;

  if (matchedTerms.length > 0) {
    // 只有当所有命中的关键词在当前片段区间都被屏蔽时，才拦截该片段
    const unblocked = matchedTerms.filter(t => {
      const tl = String(t).toLowerCase();
      return !rel.some(b => b.mode === "keyword" && b.term === tl && spansOverlap(span, b.span, 30));
    });
    return unblocked.length === 0;
  }
  if (Array.isArray(queryVec) && queryVec.length) {
    return rel.some(b => b.mode === "vector" && Array.isArray(b.query_vec) && spansOverlap(span, b.span, 40) && cosineSim(queryVec, b.query_vec) >= 0.82);
  }
  return false;
}

function formatPromptLine(hit) {
  const datePart = hit.date ? (" · " + hit.date) : "";
  return "[回忆日记 id:" + hit.diary_id + datePart + "] " + hit.snippet;
}

// ── 向量冻结缓存（增量补算） ──

function md5(s) { return crypto.createHash("md5").update(String(s || "")).digest("hex"); }

async function ensureDiaryVectors(baseDir, docs, timeoutMs) {
  const p = dataPaths(baseDir).vectors;
  const cache = readJson(p, {});
  const missing = [];
  for (const d of docs) {
    const h = md5(d.body);
    const cur = cache[String(d.id)];
    if (!cur || cur.h !== h || cur.model !== embedClient.EMBED_MODEL || !Array.isArray(cur.v) || !cur.v.length) {
      missing.push({ id: String(d.id), h, text: d.body.slice(0, 1500) });
    }
  }
  if (missing.length) {
    let changed = false;
    for (let i = 0; i < missing.length; i += EMBED_BATCH_SIZE) {
      const batch = missing.slice(i, i + EMBED_BATCH_SIZE);
      const vecs = await embedClient.embedBatch(batch.map(x => x.text), null, timeoutMs || 8000);
      if (!vecs || vecs.length !== batch.length) break;
      for (let j = 0; j < batch.length; j++) {
        cache[batch[j].id] = { h: batch[j].h, model: embedClient.EMBED_MODEL, v: vecs[j] };
      }
      changed = true;
    }
    if (changed) writeJsonAtomic(p, cache);
  }
  return cache;
}

// ── 纯函数排序主核（离线回测与线上共用） ──

function rankDiaries(params) {
  const { query, docs, df, totalDocs, cfg, vecCache, queryVec, blocks, cooldownMap, sessionId, now } = params;
  const c = normalizeConfig(cfg);
  const extracted = extractQueryTerms(query, df, totalDocs, c);
  const hasVec = Array.isArray(queryVec) && queryVec.length > 0 && vecCache && typeof vecCache === "object";
  const wSum = (hasVec ? (c.word_weight + c.vec_weight) : c.word_weight) || 1;
  const wWord = hasVec ? (c.word_weight / wSum) : 1;
  const wVec = hasVec ? (c.vec_weight / wSum) : 0;
  const cdMs = (c.cooldown_hours || 48) * 3600 * 1000;
  const nowTs = now || Date.now();
  const sessKeyPrefix = (sessionId || "_") + ":";

  const candidates = [];
  for (const doc of docs) {
    const kw = scoreKeywordMatch(doc, extracted.terms, totalDocs);
    let rawCos = 0;
    let vecScore = 0;
    if (hasVec) {
      const entry = vecCache[String(doc.id)];
      if (entry && Array.isArray(entry.v)) {
        rawCos = cosineSim(queryVec, entry.v);
        vecScore = mapVecScore(rawCos);
      }
    }
    // 两路都没信号直接跳过
    if (kw.word_score <= 0 && vecScore <= 0) continue;

    // 词面强命中时给保底权重，避免单靠高词面被零向量过度拉低
    let score = wWord * kw.word_score + wVec * vecScore;
    if (kw.word_score >= 0.72 && score < kw.word_score * 0.78) {
      score = kw.word_score * 0.78;
    }
    score = Math.round(score * 1000) / 1000;

    const loc = locateSnippet(doc.body, kw.matched_terms, extracted.query, c.side_chars);
    const blocked = isSegmentBlocked(blocks, doc.id, kw.matched_terms, loc.span, queryVec);
    const lastAt = Number((cooldownMap || {})[sessKeyPrefix + doc.id]) || 0;
    const cooling = !!(lastAt && nowTs - lastAt < cdMs);

    candidates.push({
      diary_id: doc.id,
      date: doc.date,
      snippet: loc.snippet,
      span: loc.span,
      matched_terms: kw.matched_terms,
      word_score: kw.word_score,
      vec_score: vecScore,
      raw_cos: Math.round(rawCos * 1000) / 1000,
      score,
      min_score: c.min_score,
      mode: kw.matched_terms.length ? (vecScore > 0 ? "hybrid" : "keyword") : "vector",
      blocked,
      cooling,
      passed: !blocked && !cooling && score >= c.min_score,
    });
  }

  candidates.sort((a, b) => b.score - a.score || b.diary_id - a.diary_id);
  const hits = candidates.filter(x => x.passed).slice(0, c.max_hits);

  return {
    hits,
    topCandidates: candidates.slice(0, 6),
    debug: {
      query: extracted.query,
      extracted_terms: extracted.terms.filter(t => t.df > 0 || t.source !== "gram").map(t => t.term),
      filtered_terms: extracted.filtered.map(f => f.term + "(" + f.reason + ")"),
      vec_used: hasVec,
      min_score: c.min_score,
    },
  };
}

// ── 运行时主入口 ──

async function recallForQuery(opts) {
  const o = opts || {};
  const baseDir = o.baseDir || ROOT_DIR;
  const cfg = o.configOverride ? normalizeConfig(Object.assign({}, readConfig(baseDir), o.configOverride)) : readConfig(baseDir);
  if (!o.ignoreEnabled && cfg.enabled === false) {
    return { hits: [], promptLines: [], topCandidates: [], debug: { disabled: true } };
  }
  const q = cleanQuery(o.query || "");
  if (q.length < 2) {
    return { hits: [], promptLines: [], topCandidates: [], debug: { query: q, extracted_terms: [], filtered_terms: [], skipped: "too_short" } };
  }

  const allEntries = diaryStore.listEntries(baseDir).filter(e => e && !e.hidden && e.kind !== "letter");
  if (!allEntries.length) {
    return { hits: [], promptLines: [], topCandidates: [], debug: { query: q, extracted_terms: [], filtered_terms: [], skipped: "no_diaries" } };
  }

  const { docs, df, totalDocs } = buildDiaryCorpusStats(allEntries);
  let vecCache = null;
  let queryVec = null;
  if (cfg.vec_weight > 0 && o.skipVec !== true) {
    try {
      const timeoutMs = Number(o.vecTimeoutMs) || 5000;
      const [vc, qv] = await Promise.all([
        ensureDiaryVectors(baseDir, docs, timeoutMs),
        embedClient.embedBatch([q], null, timeoutMs),
      ]);
      vecCache = vc;
      if (Array.isArray(qv) && qv.length) queryVec = qv[0];
    } catch (_) {
      vecCache = null;
      queryVec = null;
    }
  }

  const blocks = readBlocks(baseDir);
  const statePath = dataPaths(baseDir).state;
  const state = readJson(statePath, { last: {} });
  const now = o.now || Date.now();
  const res = rankDiaries({
    query: q,
    docs,
    df,
    totalDocs,
    cfg,
    vecCache,
    queryVec,
    blocks,
    cooldownMap: o.ignoreCooldown ? {} : (state.last || {}),
    sessionId: o.sessionId,
    now,
  });

  if (o.commit !== false && res.hits.length) {
    state.last = state.last || {};
    const prefix = (o.sessionId || "_") + ":";
    for (const h of res.hits) state.last[prefix + h.diary_id] = now;
    try { writeJsonAtomic(statePath, state); } catch (e) { console.warn("[diary-recall] 写冷却状态失败:", e.message); }
  }

  const promptLines = res.hits.map(formatPromptLine);
  return {
    hits: res.hits,
    promptLines,
    topCandidates: res.topCandidates,
    debug: res.debug,
  };
}

function removeBlock(baseDir, id) {
  const p = dataPaths(baseDir).blocks;
  const items = readBlocks(baseDir);
  const next = items.filter(x => x && String(x.id) !== String(id));
  if (next.length === items.length) return false;
  writeJsonAtomic(p, { version: 1, items: next });
  return true;
}

module.exports = {
  DEFAULT_CONFIG,
  CONFIG_BOUNDS,
  readConfig,
  saveConfig,
  readBlocks,
  addBlock,
  removeBlock,
  cleanQuery,
  parseDiaryEntry,
  buildDiaryCorpusStats,
  extractQueryTerms,
  scoreKeywordMatch,
  cosineSim,
  mapVecScore,
  spansOverlap,
  locateSnippet,
  isSegmentBlocked,
  formatPromptLine,
  ensureDiaryVectors,
  rankDiaries,
  recallForQuery,
};
