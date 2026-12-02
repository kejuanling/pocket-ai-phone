"use strict";

const assert = require("assert");
const agy = require("../../lib/agy-cli-bridge");
const { convertToolsFieldToToolRole } = require("../../routes/chat-context");
const { buildToolResultContent } = require("../../mcp/mcp-tool-loop");

const {
  BRIDGE_VER,
  formatToolsProtocol,
  parseToolCalls,
  planRun,
  normalizeMessages,
  buildSettledHashes,
  normalizeToolCallArgs,
} = agy._internal;

const BASE_TOOLS = [
  {
    type: "function",
    function: {
      name: "load_tools",
      description: "按需加载工具目录：\n- wake：设置定时唤醒\n- server_time：查看时间",
      parameters: { type: "object", properties: { names: { type: "array", items: { type: "string" } } } },
    },
  },
  {
    type: "function",
    function: {
      name: "notebook",
      description: "常驻笔记本工具",
      parameters: { type: "object", properties: { action: { type: "string" } } },
    },
  },
];

const EXPANDED_TOOLS = BASE_TOOLS.concat([
  {
    type: "function",
    function: {
      name: "wake",
      description: "设置定时唤醒闹钟",
      parameters: { type: "object", properties: { minutes: { type: "number" } } },
    },
  },
  {
    type: "function",
    function: {
      name: "server_time",
      description: "获取服务器当前时间",
      parameters: { type: "object", properties: {} },
    },
  },
]);

let passed = 0;
function test(name, fn) {
  fn();
  passed += 1;
  console.log("PASS:", name);
}

test("load_tools 展开后 toolsHash 保持与基础工具一致，且 parseToolCalls 放行动态加载工具", () => {
  const tpBase = formatToolsProtocol(BASE_TOOLS, []);
  const tpExpanded = formatToolsProtocol(EXPANDED_TOOLS, ["wake", "server_time"]);
  assert.strictEqual(tpExpanded.hash, tpBase.hash, "动态展开工具不应改变 toolsHash");
  assert.strictEqual(tpExpanded.block, tpBase.block, "<available_tools> 文本块应完全一致");
  assert.ok(tpExpanded.allowedNames.has("wake") && tpExpanded.allowedNames.has("server_time"), "白名单应包含动态加载工具");
  assert.ok(tpExpanded.allowedNames.has("load_tools") && tpExpanded.allowedNames.has("notebook"));

  const parsed = parseToolCalls('<tool_call>{"name":"wake","arguments":{"minutes":2}}</tool_call>', tpExpanded.allowedNames);
  assert.strictEqual(parsed.tool_calls.length, 1);
  assert.strictEqual(parsed.tool_calls[0].function.name, "wake");
});

test("normalizeToolCallArgs 消除模型带空格 JSON 与落盘 JSON.stringify 的差异", () => {
  const a = normalizeToolCallArgs('{ "names" : [ "wake" , "server_time" ] }');
  const b = normalizeToolCallArgs('{"names":["wake","server_time"]}');
  assert.strictEqual(a, b);
});

test("完整复现 22:47 load_tools + wake 工具轮 -> 22:52 定时唤醒全程 mode=resume", () => {
  const model = "gemini-4-neon-medium";
  const baseSys = { role: "system", content: "你是小手机助手。" };
  const u0 = { role: "user", content: "晚上好" };
  const a0 = { role: "assistant", content: "晚上好呀" };
  const u1 = { role: "user", content: "你设一个两分钟以后的唤醒" };

  // 第 1 子轮前已有历史会话 cid_0
  const tpBase = formatToolsProtocol(BASE_TOOLS, []);
  const sess0 = {
    conversationId: "cid_0",
    model,
    bridgeVer: BRIDGE_VER,
    toolsHash: tpBase.hash,
    sentHashes: normalizeMessages([baseSys, u0]).map((m) => m.hash),
    lastAssistantNorm: "晚上好呀",
    updatedAt: 1000,
  };

  // 子轮 1：发起请求，应命中 resume (exact)
  const msgsRound1 = [baseSys, u0, a0, u1];
  const plan1 = planRun(msgsRound1, model, [sess0], BASE_TOOLS, []);
  assert.strictEqual(plan1.mode, "resume");
  assert.strictEqual(plan1.reason, "exact");
  assert.strictEqual(plan1.conversationId, "cid_0");

  // 子轮 1 返回 load_tools 调用（故意带空格 JSON）
  const tc1 = [{ id: "call_1", type: "function", function: { name: "load_tools", arguments: '{ "names": ["wake", "server_time"] }' } }];
  const sess1 = {
    conversationId: "cid_0",
    model,
    bridgeVer: BRIDGE_VER,
    toolsHash: tpBase.hash,
    sentHashes: plan1.norm.map((m) => m.hash),
    lastAssistantNorm: normalizeMessages([{ role: "assistant", content: "", tool_calls: tc1 }])[0].text,
    updatedAt: 2000,
  };

  // 子轮 2：load_tools 返回后，tools 含 wake/server_time 且 lazyLoadedNames=["wake","server_time"]
  const toolRes1 = buildToolResultContent({ name: "load_tools", time: "2026-11-30 22:47:50", error: null, markdown: "已加载 wake 与 server_time" });
  const msgsRound2 = msgsRound1.concat([
    { role: "assistant", content: "", tool_calls: tc1 },
    { role: "tool", tool_call_id: "call_1", content: toolRes1 },
  ]);
  const plan2 = planRun(msgsRound2, model, [sess1], EXPANDED_TOOLS, ["wake", "server_time"]);
  assert.strictEqual(plan2.mode, "resume", "load_tools 展开后子轮 2 应继续 resume");
  assert.strictEqual(plan2.reason, "exact");
  assert.strictEqual(plan2.conversationId, "cid_0");

  // 子轮 2 返回 server_time + wake 并行调用
  const tc2 = [
    { id: "call_2", type: "function", function: { name: "server_time", arguments: "{}" } },
    { id: "call_3", type: "function", function: { name: "wake", arguments: '{"minutes":2,"reason":"测试"}' } },
  ];
  const sess2 = {
    conversationId: "cid_0",
    model,
    bridgeVer: BRIDGE_VER,
    toolsHash: tpBase.hash,
    sentHashes: plan2.norm.map((m) => m.hash),
    lastAssistantNorm: normalizeMessages([{ role: "assistant", content: "", tool_calls: tc2 }])[0].text,
    updatedAt: 3000,
  };

  // 子轮 3：工具回执返回，应继续 resume
  const toolRes2 = buildToolResultContent({ name: "server_time", time: "2026-11-30 22:48:18", error: null, markdown: '{"time":"22:48"}' });
  const toolRes3 = buildToolResultContent({ name: "wake", time: "2026-11-30 22:48:19", error: null, markdown: '{"ok":true}' });
  const msgsRound3 = msgsRound2.concat([
    { role: "assistant", content: "", tool_calls: tc2 },
    { role: "tool", tool_call_id: "call_2", content: toolRes2 },
    { role: "tool", tool_call_id: "call_3", content: toolRes3 },
  ]);
  const plan3 = planRun(msgsRound3, model, [sess2], EXPANDED_TOOLS, ["wake", "server_time"]);
  assert.strictEqual(plan3.mode, "resume");
  assert.strictEqual(plan3.conversationId, "cid_0");

  // 子轮 3 收尾生成正式回复，保存 settledHashes
  const finalReply = "闹钟设好了，22:50 响。";
  const settledHashes = buildSettledHashes(msgsRound3, finalReply);
  assert.ok(Array.isArray(settledHashes) && settledHashes.length > 0, "工具轮收尾应生成 settledHashes");
  const sess3 = {
    conversationId: "cid_0",
    model,
    bridgeVer: BRIDGE_VER,
    toolsHash: tpBase.hash,
    sentHashes: plan3.norm.map((m) => m.hash),
    lastAssistantNorm: finalReply,
    settledHashes,
    updatedAt: 4000,
  };

  // 下一轮（22:52 定时唤醒）：从时间线落盘的 assistant.tools 经真实 convertToolsFieldToToolRole 还原！
  const timelineAfterPersist = [
    baseSys,
    u0,
    a0,
    u1,
    {
      id: "msg_3214d29e",
      role: "assistant",
      content: finalReply,
      tools: [
        { name: "load_tools", args: { names: ["wake", "server_time"] }, time: "2026-11-30 22:47:50", result: "已加载 wake 与 server_time", error: null },
        { name: "server_time", args: {}, time: "2026-11-30 22:48:18", result: '{"time":"22:48"}', error: null },
        { name: "wake", args: { minutes: 2, reason: "测试" }, time: "2026-11-30 22:48:19", result: '{"ok":true}', error: null },
      ],
    },
    { role: "user", content: "[系统唤醒] 闹钟「测试」到点了。" },
  ];
  const wakeMsgs = convertToolsFieldToToolRole(timelineAfterPersist);
  // 新一轮恢复精简态 BASE_TOOLS，lazyLoadedNames=[]
  const planWake = planRun(wakeMsgs, model, [sess3], BASE_TOOLS, []);
  assert.strictEqual(planWake.mode, "resume", "下一轮唤醒应经 settledHashes 命中 resume");
  assert.strictEqual(planWake.reason, "settled_tools");
  assert.strictEqual(planWake.conversationId, "cid_0");
  assert.strictEqual(planWake.prompt, "[系统唤醒] 闹钟「测试」到点了。");
});

test("前端编辑工具轮正文后 settledHashes 失配并安全回退 fresh", () => {
  const model = "gemini-4-neon-medium";
  const tpBase = formatToolsProtocol(BASE_TOOLS, []);
  const tc = [{ id: "c1", type: "function", function: { name: "server_time", arguments: "{}" } }];
  const toolRes = buildToolResultContent({ name: "server_time", time: "22:48", error: null, markdown: "22:48" });
  const raw = [
    { role: "system", content: "sys" },
    { role: "user", content: "几点了" },
    { role: "assistant", content: "", tool_calls: tc },
    { role: "tool", tool_call_id: "c1", content: toolRes },
  ];
  const settledHashes = buildSettledHashes(raw, "现在 22:48。");
  const sess = {
    conversationId: "cid_edit",
    model,
    bridgeVer: BRIDGE_VER,
    toolsHash: tpBase.hash,
    sentHashes: normalizeMessages(raw).map((m) => m.hash),
    lastAssistantNorm: "现在 22:48。",
    settledHashes,
    updatedAt: 5000,
  };

  // 用户手动编辑了刚才 AI 的正文
  const editedTimeline = convertToolsFieldToToolRole([
    { role: "system", content: "sys" },
    { role: "user", content: "几点了" },
    {
      id: "m1",
      role: "assistant",
      content: "现在 22:49（已编辑）。",
      tools: [{ name: "server_time", args: {}, time: "22:48", result: "22:48", error: null }],
    },
    { role: "user", content: "好的" },
  ]);
  const plan = planRun(editedTimeline, model, [sess], BASE_TOOLS, []);
  assert.strictEqual(plan.mode, "fresh", "编辑正文后必须回退 fresh");
  assert.ok(plan.reason.startsWith("prefix_diff@") || plan.reason === "len_mismatch");
});

test("世界书 <dynamic_injection> 与日记召回 Possibly Relevant Memories 不落盘消失后仍命中 resume", () => {
  const model = "gemini-4-neon-medium";
  const tpBase = formatToolsProtocol(BASE_TOOLS, []);
  const sys = { role: "system", content: "你是小手机助手。" };
  const u0 = { role: "user", content: "在吗" };
  const a0 = { role: "assistant", content: "在呢" };
  const dynDiary = { role: "user", content: "[系统消息] ## Possibly Relevant Memories\n2026-11-06 日记：喝奶茶\n\n" };
  const dynWb = { role: "user", content: "[系统消息] <dynamic_injection>\n### 规则\n保持轻松口吻\n</dynamic_injection>\n\n" };
  const u1 = { role: "user", content: "奶茶太甜了" };

  // 第 N 轮：刚触发了日记召回 + 世界书动态注入，应命中旧会话 cid_dyn，且 delta 完整携带两个动态注入
  const sess0 = {
    conversationId: "cid_dyn",
    model,
    bridgeVer: BRIDGE_VER,
    toolsHash: tpBase.hash,
    sentHashes: normalizeMessages([sys, u0]).filter((m) => !m.transient).map((m) => m.hash),
    lastAssistantNorm: "在呢",
    updatedAt: 1000,
  };
  const planN = planRun([sys, u0, a0, dynDiary, dynWb, u1], model, [sess0], BASE_TOOLS, []);
  assert.strictEqual(planN.mode, "resume", "当轮触发动态注入应命中 resume");
  assert.ok(planN.prompt.includes("Possibly Relevant Memories"), "delta 应携带日记召回");
  assert.ok(planN.prompt.includes("<dynamic_injection>"), "delta 应携带世界书动态注入");
  assert.ok(planN.prompt.includes("奶茶太甜了"), "delta 应携带用户消息");

  // 第 N 轮保存会话：sentHashes 自动跳过瞬态动态注入
  const sess1 = {
    conversationId: "cid_dyn",
    model,
    bridgeVer: BRIDGE_VER,
    toolsHash: tpBase.hash,
    sentHashes: planN.norm.filter((m) => !m.transient).map((m) => m.hash),
    lastAssistantNorm: "三分糖都甜的话兑点水吧。",
    updatedAt: 2000,
  };

  // 第 N+1 轮：上一轮的 dynDiary/dynWb 没落盘已经消失，本轮换了一条新的世界书动态注入 dynWb2
  const a1 = { role: "assistant", content: "三分糖都甜的话兑点水吧。" };
  const dynWb2 = { role: "user", content: "[系统消息] <dynamic_injection>\n### 新规则\n简短回复\n</dynamic_injection>\n\n" };
  const u2 = { role: "user", content: "好嘞兑好了" };
  const planNext = planRun([sys, u0, a0, u1, a1, dynWb2, u2], model, [sess1], BASE_TOOLS, []);
  assert.strictEqual(planNext.mode, "resume", "上一轮不落盘动态注入消失后，下一轮仍应命中 resume");
  assert.strictEqual(planNext.reason, "exact");
  assert.strictEqual(planNext.conversationId, "cid_dyn");
  assert.ok(planNext.prompt.includes("简短回复") && planNext.prompt.includes("好嘞兑好了"), "本轮新动态注入与用户消息应完整进入 delta");
  assert.ok(!planNext.prompt.includes("保持轻松口吻"), "上一轮旧动态注入不应重复发送");
});

console.log(`ALL PASSED (${passed})`);
