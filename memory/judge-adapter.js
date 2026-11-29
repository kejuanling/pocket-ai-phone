"use strict";

// ========================
// Judge Adapter（C6）——Admission 流程中唯一允许 LLM 的模块（16.txt 契约）
// 边界：只判「候选 × 既有」的关系并可选产出合并文本；不写任何文件；不 require
// state_executor / memory-v2 / 旧记忆模块；不改 admission 决策（本模块对调用方只给建议）。
// 输出（0928 扩展四键；1007 加分类建议）：{ relation, confidence, reason, merged_text, suggested_kind, suggested_kind_reason }
//   relation ∈ duplicate | update | contradiction | coexist | need_review
//   merged_text：duplicate/update 时 LLM 合并后的唯一记忆文本（可空→调用方回退原行为）；
//                coexist/need_review 时恒为 null
// 双实现：
//   judgeMock —— 确定性桩：规范化相等/子集包含 → duplicate（merged_text=更全侧）；其余 need_review
//   judgeLLM  —— 真实接口（B prompt，16.txt §四）：callLLM 由调用方注入（依赖注入，
//                本模块不发真实网络请求）；非法输出重试 1 次 → need_review 兜底
// ========================

// 1004-04：contradiction 从禁用改为可用（0928 起一直被提示词挡住）。
// 用户判断"矛盾"是需要人工看的关键信号（例：「她喜欢红心木瓜」vs「她不爱吃木瓜」不是 update，是矛盾）。
const RELATIONS = ["duplicate", "update", "contradiction", "coexist", "need_review"];
const VOLATILITIES = ["stable", "volatile", "situational"];

function normalizeText(s) {
  return String(s || "")
    .replace(/\s+/g, "")
    .replace(/[「」『』"'""'']/g, "")
    .trim();
}

// ---- mock：确定性桩（judge_mode=mock 时使用） ----
function judgeMock(candidateText, existingText) {
  const c = normalizeText(candidateText);
  const e = normalizeText(existingText);
  const M = (relation, conf, reason) => ({ relation, confidence: conf, relation_reason: reason,
    worth: null, worth_reason: null, volatility: null, volatility_reason: null, merged_text: null,
    suggested_kind: null, suggested_kind_reason: null });
  if (!c || !e) return M("need_review", 0.5, "mock：空输入无法判定");
  if (c === e) return M("duplicate", 1, "mock：规范化后完全一致");
  if (e.includes(c) || c.includes(e)) {
    const fuller = c.length >= e.length ? "候选" : "既有";
    return M("duplicate", 0.9, `mock：子集/全量包含（${fuller}侧更全）`);
  }
  return M("need_review", 0.5, "mock：无语义判定能力，转人工/llm");
}

// ---- B prompt（16.txt §四原则：无角色扮演、固定判断顺序、封闭词表、一句 reason、单行 JSON）----
// 提示词页配置（2026-09-19）：data/judge_prompt.json 存自定义模板（占位符
// ${existing_kind}/${existing_text}/${candidate_kind}/${candidate_text}），不配置走内置组装（行为不变）。
const fs = require("fs");
const path = require("path");
const ROOT_DIR = path.join(__dirname, "..");  // 1018-13：模块已搬进子目录，项目根 = 上一级
const JUDGE_PROMPT_FILE = path.join(ROOT_DIR, "data", "judge_prompt.json");

// ---- B prompt（1004 改造：judge 退化为「只提供信息的人」）----
// 1004-04 用户拍板：
//  ① 五个关系全部开放（含 contradiction，0928 起一直被禁用），每个都要给理由
//  ② 额外输出两个纯信息字段：worth（值不值得长期记）+ volatility（会不会过时）
//  ③ 不再生成 merged_text——命中相似一律进待审，合并交人工在待审页对照决定
//  ④ 保留 1002 起在管理台累积的细化规则（更大清单/子项不判 duplicate、update 必须有可定位新旧信号）
/* [位置:memory/judge-adapter.js·JUDGE_TEMPLATE_DEFAULT] [客观事件门卫提示词：查重 + 评分 + 补关键词] [2026-11-28] [注释时间 2026-11-28] */
const JUDGE_TEMPLATE_DEFAULT =
  "你是客观事件记忆池的门卫评估器。记忆池只存「日期时间 + 客观事实」事件，不分分类。\n" +
  "请对【候选】与【既有】做三件事，只输出单行 JSON：\n\n" +
  "1. 关系 relation：与【既有】比对，判断是不是同一件事的重复（duplicate）、对已有事件的补充更新（update），还是不同的独立事件（coexist）；【既有】为「（无相似记忆）」时填 coexist。\n" +
  "2. 评分 worth（0 到 1）与一句话理由 worth_reason：评估这条事件以后被聊起或回忆的价值。0.8-1.0 为重要经历、做成的东西、关键转折或约定落定；0.5-0.8 为有具体信息量的日常事件与话题；0-0.5 为纯寒暄、无信息量碎片或与已有记忆完全重复。\n" +
  "3. 关键词 triggers（1-4 个）：检查候选现有关键词，缺失或太宽泛时补齐/修正为聊天里会自然说出的具体人名、地名、项目名、作品名或独特说法；原本已经准确则原样保留。\n\n" +
  '输出单行 JSON：{"relation":"duplicate|update|coexist","confidence":0.8,"relation_reason":"一句话","worth":0到1的小数,"worth_reason":"一句话","triggers":["词1","词2"]}\n' +
  "【既有】：${existing_text}\n" +
  "【候选】：${candidate_text}";

function parseTriggers(raw) {
  if (!raw) return null;
  let arr = [];
  if (Array.isArray(raw)) arr = raw.map(x => String(x || "").trim()).filter(Boolean);
  else if (typeof raw === "string") arr = raw.split(/[,，、;\s]+/).map(x => x.trim()).filter(Boolean);
  if (!arr.length) return null;
  return [...new Set(arr)].slice(0, 4);
}

function loadJudgeTemplate() {
  try {
    const cfg = JSON.parse(fs.readFileSync(JUDGE_PROMPT_FILE, "utf-8"));
    if (cfg && typeof cfg.template === "string") return cfg.template.trim();
  } catch (_) { /* 缺失/坏损用内置 */ }
  return "";
}

function saveJudgeTemplate(t) {
  const template = String(t == null ? "" : t).trim();
  fs.mkdirSync(path.dirname(JUDGE_PROMPT_FILE), { recursive: true });
  fs.writeFileSync(JUDGE_PROMPT_FILE + ".tmp", JSON.stringify({ template }, null, 2), "utf-8");
  fs.renameSync(JUDGE_PROMPT_FILE + ".tmp", JUDGE_PROMPT_FILE);
  return template;
}

function getJudgePromptConfig() {
  const custom = loadJudgeTemplate();
  return { custom, default_template: JUDGE_TEMPLATE_DEFAULT, effective: custom || JUDGE_TEMPLATE_DEFAULT };
}

function interpolateJudgeTemplate(tpl, candidateText, existingText, meta = {}) {
  return String(tpl)
    .replace(/\$\{existing_kind\}/g, meta.existingKind ? String(meta.existingKind) : "")
    .replace(/\$\{existing_text\}/g, String(existingText == null ? "" : existingText))
    .replace(/\$\{candidate_kind\}/g, meta.candidateKind ? String(meta.candidateKind) : "")
    .replace(/\$\{candidate_text\}/g, String(candidateText == null ? "" : candidateText));
}

function buildPrompt(candidateText, existingText, meta = {}) {
  const custom = loadJudgeTemplate();
  if (custom) return interpolateJudgeTemplate(custom, candidateText, existingText, meta);
  // 2026-10-01 单源收敛：兜底组装直接复用 JUDGE_TEMPLATE_DEFAULT（此前这里有一份独立硬编码文案，
  // 与常量双副本并存——改常量不动这里等于没改，benchmark 实测抓到）。富 kind 信息（status）保留。
  // 1007：subject 删除，不再拼进 kind 串。
  const ek = meta.existingKind ? `${meta.existingKind}/${meta.existingStatus || ""}` : "";
  const ck = meta.candidateKind ? `${meta.candidateKind}` : "";
  return interpolateJudgeTemplate(JUDGE_TEMPLATE_DEFAULT, candidateText, existingText, {
    existingKind: ek, candidateKind: ck,
  });
}

// ---- 输出解析（严格：relation 必须在枚举内、confidence 必须是 0-1 数字，否则判非法）----
function parseJudgeOutput(raw) {
  if (raw == null) return { ok: false, error: "空输出" };
  let s = String(raw).trim();
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) s = fence[1].trim();
  let obj = null;
  try {
    obj = JSON.parse(s);
  } catch (_) {
    const m = s.match(/\{[\s\S]*\}/);
    if (m) {
      try { obj = JSON.parse(m[0]); } catch (_2) { /* 保持 null */ }
    }
  }
  if (!obj || typeof obj !== "object") return { ok: false, error: "无法解析为 JSON" };
  if (!RELATIONS.includes(obj.relation)) return { ok: false, error: "relation 非法: " + obj.relation };
  const confRaw = obj.confidence == null ? 0.8 : Number(obj.confidence);
  const conf = (Number.isFinite(confRaw) && confRaw >= 0 && confRaw <= 1) ? confRaw : 0.8;
  const worth = (obj.worth == null || obj.worth === "") ? null : Number(obj.worth);
  const worthOk = (worth != null && Number.isFinite(worth) && worth >= 0 && worth <= 1);
  const vol = String(obj.volatility == null ? "" : obj.volatility).trim();
  const volOk = VOLATILITIES.indexOf(vol) >= 0;
  const sk = String(obj.suggested_kind == null ? "" : obj.suggested_kind).trim();
  const skOk = sk === "" || sk === "null" || ["fact", "rule", "event"].indexOf(sk) >= 0;
  const suggested_kind = (skOk && sk !== "" && sk !== "null") ? sk : null;
  const suggested_kind_reason = suggested_kind ? String(obj.suggested_kind_reason || "").slice(0, 200) : null;
  const triggers = parseTriggers(obj.triggers);
  return {
    ok: true,
    relation: obj.relation,
    confidence: conf,
    relation_reason: String(obj.relation_reason || obj.reason || "").slice(0, 200),
    worth: worthOk ? Math.round(worth * 100) / 100 : null,
    worth_reason: worthOk ? String(obj.worth_reason || "").slice(0, 200) : null,
    volatility: volOk ? vol : null,
    volatility_reason: volOk ? String(obj.volatility_reason || "").slice(0, 200) : null,
    merged_text: null,
    suggested_kind: suggested_kind,
    suggested_kind_reason: suggested_kind_reason,
    triggers: triggers,
  };
}

// ---- llm 实现（callLLM 注入：async (prompt, attempt) => raw 字符串）----
async function judgeLLM(candidateText, existingText, opts = {}) {
  const call = opts.callLLM;
  if (typeof call !== "function") {
    return { relation: "need_review", confidence: 0.5, relation_reason: "llm 通道未配置（callLLM 缺失），转人工", worth: null, worth_reason: null, volatility: null, volatility_reason: null, merged_text: null, suggested_kind: null, suggested_kind_reason: null };
  }
  const prompt = buildPrompt(candidateText, existingText, opts.meta || {});
  let lastErr = "unknown";
  for (let attempt = 1; attempt <= 2; attempt++) {
    let raw = null;
    try {
      raw = await call(prompt, attempt);
    } catch (err) {
      lastErr = "callLLM 异常: " + (err && err.message ? err.message : err);
      continue;
    }
    const parsed = parseJudgeOutput(raw);
    if (parsed.ok) {
      return { relation: parsed.relation, confidence: parsed.confidence, relation_reason: parsed.relation_reason,
               worth: parsed.worth, worth_reason: parsed.worth_reason,
               volatility: parsed.volatility, volatility_reason: parsed.volatility_reason, merged_text: null,
               suggested_kind: parsed.suggested_kind, suggested_kind_reason: parsed.suggested_kind_reason };
    }
    lastErr = parsed.error;
  }
  return { relation: "need_review", confidence: 0.5, relation_reason: "judge 输出两次非法已转人工（" + lastErr + "）",
           worth: null, worth_reason: null, volatility: null, volatility_reason: null, merged_text: null,
           suggested_kind: null, suggested_kind_reason: null };
}

// ---- 统一入口（恒 async；mock 立即兑现）----
async function judge(candidateText, existingText, opts = {}) {
  const mode = opts.mode || "mock";
  if (mode === "llm") return judgeLLM(candidateText, existingText, opts);
  return judgeMock(candidateText, existingText);
}

// ---- 批量判定（11-08 产品确定：门卫攒满一批一次模型调用）----
// 规则主体复用现有模板（用户改过的 judge_prompt.json 原文），只截掉模板尾部的单条输入区
// （【既有】/【候选】两行占位），换成 N 条候选的批量块与批量输出说明。
function batchRulePart(tpl) {
  const s = String(tpl || "");
  // 锚点必须是输入区的占位符 ${existing_text}，不能锚「【既有】」四个字——
  // 规则文字里也有「【既有】」字样（默认模板第 1 行、用户改过的 1902 字模板开头都有），
  // indexOf 会从第一处截断把整篇规则切掉（11-08 自审抓到）。占位符字面量只出现在输入区。
  const i = s.indexOf("${existing_text}");
  if (i < 0) return s.trim();   // 模板没有占位符：整篇当规则，批量说明照样拼上，不丢规则
  const lineStart = s.lastIndexOf("\n", i);
  return (lineStart >= 0 ? s.slice(0, lineStart) : s.slice(0, i)).trim();
}

// items: [{ text, kind, existingKind, similar:[{ text, kind }] }]；返回完整批量 prompt
function buildBatchPrompt(items, opts = {}) {
  const cfg = getJudgePromptConfig();
  const rules = batchRulePart(cfg.effective);
  const blocks = (items || []).map(function (it, i) {
    const sim = (it.similar || []);
    const kwStr = (Array.isArray(it.triggers) && it.triggers.length) ? ("\n现有关键词：" + it.triggers.join("、")) : "";
    return "—— 候选 " + (i + 1) + " ——\n" +
      String(it.text || "") + kwStr + "\n" +
      "相似既有：" + (sim.length
        ? sim.map(function (m, k) { return (k + 1) + ". " + String(m.text || ""); }).join("\n")
        : "无");
  }).join("\n\n");
  return rules +
    "\n\n【批量判定】下面一次性给出 " + items.length + " 条候选。每条互相独立，逐条单独判断。\n" +
    "每条输出：worth、worth_reason、triggers（1-4 个检索关键词，缺失或太泛时补齐修正）、similar（无相似时给空数组；有相似时每条给 sim_index 从 1 起、relation ∈ duplicate|update|coexist、relation_reason 一句话）。\n" +
    '输出单行 JSON：{"results":[{"index":1,"worth":0到1的小数,"worth_reason":"一句话","triggers":["词1","词2"],"similar":[{"sim_index":1,"relation":"coexist","relation_reason":"一句话"}]}]}，results 必须正好 ' + items.length + " 条，index 从 1 开始按候选顺序。\n\n" +
    blocks;
}

// 解析批量输出。返回 { ok:true, results:[按输入顺序逐条对齐] } 或 { ok:false, error, got }。
// results[i] 与单条 parseJudgeOutput 字段同构（relation/similar 可为空——无相似条目不给关系）；
// 某条 index 缺失/非法时该条位置为 null（调用方对 null 条目逐条补跑，不整批作废）。
function parseBatchOutput(raw, n) {
  if (raw == null) return { ok: false, error: "空输出" };
  let s = String(raw).trim();
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) s = fence[1].trim();
  let obj = null;
  try { obj = JSON.parse(s); }
  catch (_) {
    const m = s.match(/\{[\s\S]*\}/);
    if (m) { try { obj = JSON.parse(m[0]); } catch (_2) { /* 保持 null */ } }
  }
  if (!obj || typeof obj !== "object" || !Array.isArray(obj.results)) return { ok: false, error: "无法解析为 {results:[...]} 结构" };
  const byIndex = new Map();
  for (const r0 of obj.results) {
    if (r0 && typeof r0 === "object" && Number.isInteger(+r0.index) && +r0.index >= 1 && +r0.index <= n) byIndex.set(+r0.index, r0);
  }
  if (!byIndex.size) return { ok: false, error: "results 里没有合法 index" };
  const results = new Array(n).fill(null);
  for (let i = 0; i < n; i++) {
    const r0 = byIndex.get(i + 1);
    if (!r0) continue;   // 该条缺失 → null，调用方补跑
    const worth = (r0.worth == null || r0.worth === "") ? null : Number(r0.worth);
    const worthOk = (worth != null && Number.isFinite(worth) && worth >= 0 && worth <= 1);
    const vol = String(r0.volatility == null ? "" : r0.volatility).trim();
    const volOk = VOLATILITIES.indexOf(vol) >= 0;
    const sk = String(r0.suggested_kind == null ? "" : r0.suggested_kind).trim();
    const skOk = sk === "" || sk === "null" || ["fact", "rule", "event"].indexOf(sk) >= 0;
    const suggested_kind = (skOk && sk !== "" && sk !== "null") ? sk : null;
    const similar = Array.isArray(r0.similar)
      ? r0.similar.map(function (m) {
          const rel = String(m && m.relation == null ? "" : m.relation).trim();
          const conf = Number(m && m.confidence);
          return {
            sim_index: Number.isInteger(+(m && m.sim_index)) ? +(m.sim_index) : null,
            relation: RELATIONS.indexOf(rel) >= 0 ? rel : null,
            confidence: (Number.isFinite(conf) && conf >= 0 && conf <= 1) ? conf : null,
            relation_reason: String((m && m.relation_reason) || "").slice(0, 200) || null,
          };
        })
      : [];
    results[i] = {
      worth: worthOk ? Math.round(worth * 100) / 100 : null,
      worth_reason: worthOk ? String(r0.worth_reason || "").slice(0, 200) : null,
      volatility: volOk ? vol : null,
      volatility_reason: volOk ? String(r0.volatility_reason || "").slice(0, 200) : null,
      suggested_kind,
      suggested_kind_reason: suggested_kind ? String(r0.suggested_kind_reason || "").slice(0, 200) : null,
      triggers: parseTriggers(r0.triggers),
      similar,
    };
  }
  return { ok: true, results };
}

module.exports = { judge, judgeLLM, parseJudgeOutput, buildPrompt, normalizeText, RELATIONS, getJudgePromptConfig, saveJudgeTemplate, buildBatchPrompt, parseBatchOutput };
