"use strict";

const assert = require("assert");
const { createLazyToolState } = require("../../mcp/mcp-tool-loop");
const { toolKey } = require("../../mcp/mcp-service");

function mkRoute(serverId, name, desc, exposedName) {
  return {
    serverId,
    serverName: serverId,
    exposedName: exposedName || name,
    tool: {
      name,
      description: desc || `${name} description.`,
      inputSchema: { type: "object", properties: { q: { type: "string" } } }
    }
  };
}

const ROUTES = [
  mkRoute("srvA", "list_dir", "列出目录内容。用于浏览文件结构。"),
  mkRoute("srvA", "read_file", "读取指定文件内容。"),
  mkRoute("srvB", "web_search", "Search the web for latest news.")
];

let passed = 0;
function test(name, fn) {
  fn();
  passed += 1;
  console.log("PASS:", name);
}

test("关闭态透传全部工具，不注入 load_tools", () => {
  const st = createLazyToolState(ROUTES, { lazy: false, pinned: [] });
  assert.strictEqual(st.enabled, false);
  assert.strictEqual(st.loaderName, null);
  const names = st.activeTools().map((t) => t.function.name);
  assert.deepStrictEqual(names, ["list_dir", "read_file", "web_search"]);
  assert.strictEqual(st.handleCall("load_tools", { names: ["list_dir"] }), null);
});

test("全部工具都设常驻时退化为全量直出，不注入 load_tools", () => {
  const st = createLazyToolState(ROUTES, {
    lazy: true,
    pinned: [toolKey("srvA", "list_dir"), toolKey("srvA", "read_file"), toolKey("srvB", "web_search")]
  });
  assert.strictEqual(st.enabled, false);
  assert.strictEqual(st.loaderName, null);
  assert.strictEqual(st.activeTools().length, 3);
});

test("开启按需加载 + 常驻拆分：首轮只给 load_tools 与常驻工具", () => {
  const st = createLazyToolState(ROUTES, {
    lazy: true,
    pinned: [toolKey("srvA", "read_file")]
  });
  assert.strictEqual(st.enabled, true);
  assert.strictEqual(st.loaderName, "load_tools");
  const active0 = st.activeTools();
  assert.deepStrictEqual(active0.map((t) => t.function.name), ["load_tools", "read_file"]);
  const loaderDesc = active0[0].function.description;
  assert.ok(loaderDesc.includes("- list_dir：列出目录内容"), "目录应包含延迟工具");
  assert.ok(loaderDesc.includes("- web_search：Search the web"), "目录应包含 web_search");
  assert.ok(!loaderDesc.includes("- read_file："), "常驻工具不应重复出现在延迟目录里");
});

test("调用 load_tools 按精确名、大小写和关键词展开，且已常驻/未找到提示准确", () => {
  const st = createLazyToolState(ROUTES, {
    lazy: true,
    pinned: [toolKey("srvA", "read_file")]
  });
  const res = st.handleCall("load_tools", {
    names: ["LIST_DIR", "read_file", "ghost_tool"],
    query: "news"
  });
  assert.ok(res && typeof res.markdown === "string");
  assert.ok(res.markdown.includes("list_dir"));
  assert.ok(res.markdown.includes("web_search"));
  assert.ok(res.markdown.includes('params: {"type":"object","properties":{"q":{"type":"string"}}}'), "load_tools 返回应附带完整 params Schema");
  assert.ok(res.markdown.includes("已是常驻工具") && res.markdown.includes("read_file"));
  assert.ok(res.markdown.includes("未找到以下名称的工具") && res.markdown.includes("ghost_tool"));

  const namesAfter = st.activeTools().map((t) => t.function.name);
  assert.deepStrictEqual(namesAfter, ["load_tools", "read_file", "list_dir", "web_search"]);
  assert.deepStrictEqual(st.loadedToolNames().sort(), ["list_dir", "web_search"]);
});

test("ensureLoaded 兜底展开单个延迟工具", () => {
  const st = createLazyToolState(ROUTES, { lazy: true, pinned: [] });
  assert.deepStrictEqual(st.activeTools().map((t) => t.function.name), ["load_tools"]);
  st.ensureLoaded("web_search");
  assert.deepStrictEqual(st.activeTools().map((t) => t.function.name), ["load_tools", "web_search"]);
});

test("工具名与 load_tools 冲突时自动退化为 _mcp_load_tools", () => {
  const routesWithConflict = [
    mkRoute("srvA", "load_tools", "Custom tool named load_tools."),
    mkRoute("srvA", "read_file", "Read a file.")
  ];
  const st = createLazyToolState(routesWithConflict, { lazy: true, pinned: [] });
  assert.strictEqual(st.enabled, true);
  assert.strictEqual(st.loaderName, "_mcp_load_tools");
  assert.strictEqual(st.activeTools()[0].function.name, "_mcp_load_tools");
  assert.strictEqual(st.handleCall("load_tools", { names: ["read_file"] }), null);
  const res = st.handleCall("_mcp_load_tools", { names: ["read_file"] });
  assert.ok(res && res.markdown.includes("read_file"));
});

test("每轮新建状态互不污染（本轮展开不影响下一轮）", () => {
  const turn1 = createLazyToolState(ROUTES, { lazy: true, pinned: [] });
  turn1.handleCall("load_tools", { names: ["list_dir"] });
  assert.strictEqual(turn1.activeTools().length, 2);

  const turn2 = createLazyToolState(ROUTES, { lazy: true, pinned: [] });
  assert.deepStrictEqual(turn2.activeTools().map((t) => t.function.name), ["load_tools"]);
});

console.log(`ALL PASSED (${passed})`);
