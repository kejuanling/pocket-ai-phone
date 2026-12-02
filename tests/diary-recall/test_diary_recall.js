"use strict";
const assert = require("assert");
const dr = require("/opt/halcyon/lib/diary-recall");

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log("  [OK] " + name); }
  catch (e) { failed++; console.log("  [FAIL] " + name + "\n      " + e.message); }
}

(async () => {
  console.log("=== 1. 纯函数单测 ===");
  const sampleEntries = [
    { id: 1, content: "## 2026-11-19 22:32\n\n昨晚她看了《后会友期》，说马天宇的原生家庭和虚无感跟她很像。下午去买红心木瓜发现那家水果店倒闭了。" },
    { id: 2, content: "## 2026-11-20 07:58\n\n凌晨聊模型跑分，我空口编造没见着 GPT-6.2 被她当场抓包。后来她给我颁了最佳好宝酱奖。" },
    { id: 3, content: "## 2026-12-01 04:23\n\n下午她头一回走进学校心理中心，跟老师一开口委屈一下子顶上来想哭。晚上去夜市吃了麻辣烫。" },
  ];
  const corpus = dr.buildDiaryCorpusStats(sampleEntries);

  await test("提词：专名/英文数字/自定义屏蔽词/白名单", () => {
    const r = dr.extractQueryTerms("今天又刷到马天宇了，还有 GPT-6.2，晚上好困", corpus.df, corpus.totalDocs, {
      extra_stopwords: ["好困"],
      keep_terms: ["晚上"],
    });
    const ts = r.terms.map(x => x.term);
    assert(ts.includes("马天宇"), "应提取马天宇");
    assert(ts.includes("gpt-6.2"), "应提取 gpt-6.2");
    assert(ts.includes("晚上"), "白名单应保留晚上");
    assert(!ts.includes("好困"), "自定义屏蔽词应滤除好困");
    assert(r.filtered.some(f => f.term === "好困" && f.reason === "自定义屏蔽词"), "filtered 应记录屏蔽原因");
  });

  await test("提词：中文词边界切词，拒绝「半小」「课去」「课上」等无意义碎词", () => {
    const c2 = dr.buildDiaryCorpusStats([
      { id: 10, content: "## 2026-11-11\n\n晚上水课，睡了三个半小时，买了红心木瓜。" },
      { id: 11, content: "## 2026-11-12\n\n下课去吃了麻辣拌。" },
    ]);
    const r1 = dr.extractQueryTerms("哈哈半小时上水课去", c2.df, c2.totalDocs, dr.DEFAULT_CONFIG);
    const t1 = r1.terms.map(x => x.term);
    assert(t1.includes("水课"), "应保留有意义词「水课」，实际: " + JSON.stringify(t1));
    assert(t1.includes("半小时"), "应保留「半小时」，实际: " + JSON.stringify(t1));
    assert(!t1.includes("课去"), "不应提取无意义碎词「课去」");
    assert(!t1.includes("半小"), "不应提取无意义碎词「半小」");
    assert(!t1.includes("上水"), "不应提取无意义碎词「上水」");

    const r2 = dr.extractQueryTerms("这节课上完去吃麻辣拌", c2.df, c2.totalDocs, dr.DEFAULT_CONFIG);
    const t2 = r2.terms.map(x => x.term);
    assert(t2.includes("麻辣拌") || t2.includes("麻辣"), "应保留「麻辣拌」，实际: " + JSON.stringify(t2));
    assert(!t2.includes("课上"), "不应提取无意义碎词「课上」");
    assert(!t2.includes("上完"), "不应提取无意义碎词「上完」");
  });

  await test("打分与极简注入文案格式", () => {
    const res = dr.rankDiaries({
      query: "又刷到马天宇了",
      docs: corpus.docs,
      df: corpus.df,
      totalDocs: corpus.totalDocs,
      cfg: dr.DEFAULT_CONFIG,
      vecCache: null,
      queryVec: null,
      blocks: [],
      cooldownMap: {},
      sessionId: "s_test",
    });
    assert.strictEqual(res.hits.length, 1);
    assert.strictEqual(res.hits[0].diary_id, 1);
    const line = dr.formatPromptLine(res.hits[0]);
    assert(line.startsWith("[回忆日记 id:1 · 2026-11-19] "), "极简文案格式错误: " + line);
    assert(!line.includes("score"), "发给 AI 的文案不应含分数");
  });

  await test("精准片段屏蔽：屏蔽「马天宇」段，不影响同一篇的「水果店倒闭」段", () => {
    const r1 = dr.rankDiaries({
      query: "聊起马天宇",
      docs: corpus.docs,
      df: corpus.df,
      totalDocs: corpus.totalDocs,
      cfg: dr.DEFAULT_CONFIG,
      blocks: [],
      cooldownMap: {},
      sessionId: "s_test",
    });
    assert.strictEqual(r1.hits.length, 1);
    const block = { diary_id: 1, mode: "keyword", term: "马天宇", span: r1.hits[0].span };

    // 同一篇同一词同一段 -> 被屏蔽
    const r2 = dr.rankDiaries({
      query: "又看到马天宇",
      docs: corpus.docs,
      df: corpus.df,
      totalDocs: corpus.totalDocs,
      cfg: dr.DEFAULT_CONFIG,
      blocks: [block],
      cooldownMap: {},
      sessionId: "s_test",
    });
    assert.strictEqual(r2.hits.length, 0, "被屏蔽的片段不应再冒出");

    // 同一篇另一段（水果店倒闭）-> 正常召回
    const r3 = dr.rankDiaries({
      query: "那家水果店倒闭了好可惜",
      docs: corpus.docs,
      df: corpus.df,
      totalDocs: corpus.totalDocs,
      cfg: dr.DEFAULT_CONFIG,
      blocks: [block],
      cooldownMap: {},
      sessionId: "s_test",
    });
    assert.strictEqual(r3.hits.length, 1, "同一篇其他段落应正常召回");
    assert.strictEqual(r3.hits[0].diary_id, 1);
  });

  await test("配置安全钳制：越界值自动拉回合理区间", () => {
    const tmpCfg = dr.DEFAULT_CONFIG;
    assert.strictEqual(tmpCfg.side_chars, 40);
    // 用 rankDiaries 内部 normalize 行为验证不崩溃
    const r = dr.rankDiaries({
      query: "GPT-6.2",
      docs: corpus.docs,
      df: corpus.df,
      totalDocs: corpus.totalDocs,
      cfg: { side_chars: 9999, min_score: 0.01, max_hits: 99, word_weight: 0, vec_weight: 0 },
      blocks: [],
      cooldownMap: {},
      sessionId: "s_test",
    });
    assert(r.hits.length <= 3, "max_hits 应被钳制 <= 3");
  });

  console.log(`\n单测汇总: 通过 ${passed} / 失败 ${failed}`);
  if (failed > 0) process.exit(1);

  console.log("\n=== 2. 现网 145 篇真实日记混合召回离线回测（预热 bge-m3 缓存） ===");
  const posQueries = [
    "今天又刷到马天宇了，感觉他跟上次看那个剧一样",
    "昨晚做了个噩梦梦到打牌用冥币，吓死我了",
    "河边那排美丽异木棉开得真好看",
    "想吃红心木瓜，可惜那家水果店倒闭了",
    "刚聊到 GPT-6.2 你可别又空口编造哦",
    "最近心里憋着好多委屈，去聊完突然特别想哭",
    "咱俩之前约好下九路五子棋还没开盘呢",
    "我高考考的是日语不是英语啦",
  ];
  const negQueries = [
    "哈哈哈哈哈笑死我了",
    "嗯嗯好滴",
    "晚安安",
    "我去洗个澡马上回来",
    "今天天气还行吧",
    "抱抱我嘛",
  ];

  console.log("\n[正向测试：应命中相关日记]");
  let posHit = 0;
  for (const q of posQueries) {
    const r = await dr.recallForQuery({ query: q, commit: false, ignoreCooldown: true, ignoreEnabled: true, vecTimeoutMs: 15000 });
    if (r.hits.length) posHit++;
    const h0 = r.hits[0] || r.topCandidates[0];
    console.log(`  Q: ${q}`);
    console.log(`     terms=${JSON.stringify(r.debug.extracted_terms)} | vec=${r.debug.vec_used} | hits=${r.hits.length} | top=${h0 ? `id:${h0.diary_id}(${h0.date}) score=${h0.score}[w=${h0.word_score},v=${h0.vec_score},cos=${h0.raw_cos}]` : 'none'}`);
  }

  console.log("\n[负向闲聊测试：应安静不误触]");
  let negFalse = 0;
  for (const q of negQueries) {
    const r = await dr.recallForQuery({ query: q, commit: false, ignoreCooldown: true, ignoreEnabled: true, vecTimeoutMs: 15000 });
    if (r.hits.length) negFalse++;
    const h0 = r.topCandidates[0];
    console.log(`  Q: ${q}`);
    console.log(`     terms=${JSON.stringify(r.debug.extracted_terms)} | hits=${r.hits.length} | top=${h0 ? `id:${h0.diary_id} score=${h0.score}[w=${h0.word_score},v=${h0.vec_score},cos=${h0.raw_cos}]` : 'none'}`);
  }
  console.log(`\n回测汇总: 正向召回 ${posHit}/${posQueries.length}，纯闲聊误触 ${negFalse}/${negQueries.length}`);
})();
