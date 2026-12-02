const PROJECT_ROOT = require('./lib/project-root').projectRoot();
require("dotenv").config();

// 2026-09-21 审查 H2：全局异常兜底。Node 15+ 未处理的 Promise rejection 默认杀进程，
// 本进程承载 HTTP/SSE/唤醒定时器/流式回写，任一异步异常都会整体退出——记录后继续运行。
process.on("unhandledRejection", (reason) => {
  const detail = reason && reason.stack ? String(reason.stack).slice(0, 500) : String(reason).slice(0, 500);
  console.error(JSON.stringify({ level: "error", event: "unhandled_rejection", detail }));
});
// 崩溃退出的判定依据（2026-10-29）：见下方 uncaughtException 的说明。
const _procStartedAt = Date.now();
let _crashExitCount = 0;
let _crashExitWindowAt = 0;

process.on("uncaughtException", (err) => {
  const detail = err && err.stack ? String(err.stack).slice(0, 500) : String(err).slice(0, 500);
  console.error(JSON.stringify({ level: "fatal", event: "uncaught_exception", detail }));

  // 2026-10-29 修复（审查 P1）：原实现只记日志、继续运行。
  // uncaughtException 意味着进程状态已不可信（可能写盘写到一半、某个 Map/结构被改坏），
  // 继续接流量会在坏状态上产出错误响应、甚至把错误数据写进时间线；而 pm2 完全看不出来
  // （进程没退出 → 重启计数不涨、告警不触发），问题会静默累积到下次重启才暴露。
  // 改为：标记停机 → 极短窗口把生成中的部分回复落盘（沿用 1025 拍板的「重启可以，字不能丢」）
  // → 以非 0 码退出，交 pm2 拉起干净进程。
  // 窗口只给 300ms 而非 gracefulShutdown 的 110s：异常状态下多待一秒就多一分写坏数据的风险，
  // 这 300ms 只用于跑一次同步的 flushPendingGens，并把上面的日志刷出去。
  // 逃生阀 1：.env 设 DISABLE_CRASH_EXIT=true → 完全回到「只记日志继续跑」的旧行为。
  if (String(process.env.DISABLE_CRASH_EXIT || "").trim().toLowerCase() === "true") {
    console.error(JSON.stringify({ level: "error", event: "uncaught_exception_kept_alive", note: "DISABLE_CRASH_EXIT=true，按旧行为继续运行" }));
    return;
  }
  // 逃生阀 2（防重启风暴）：两种情形下不退出，只记录。
  //   ① 进程启动不足 10s 就崩 —— 大概率「启动即崩」，退出只会让 pm2 反复拉起；
  //      而 ecosystem.config.js 未配 max_restarts，pm2 默认 1 分钟内 16 次重启后判 errored 停服，
  //      那比「带伤继续跑」更糟。
  //   ② 同一个进程内 1 分钟已崩超 3 次 —— 说明某条高频路径在持续抛错，退出救不了。
  // 注意：②的计数在进程重启后归零，所以它只覆盖「单进程内高频抛错」；
  // 覆盖不了「每次跑一阵就崩」的循环（那属 pm2 / 外部监控层面，需人工看致命日志）。
  const _now = Date.now();
  if (_now - _procStartedAt < 10 * 1000) {
    console.error(JSON.stringify({ level: "fatal", event: "uncaught_exception_during_startup", uptime_ms: _now - _procStartedAt, note: "启动 10s 内崩溃，不退出以免 pm2 重启风暴" }));
    return;
  }
  if (_now - _crashExitWindowAt > 60 * 1000) { _crashExitWindowAt = _now; _crashExitCount = 0; }
  _crashExitCount++;
  if (_crashExitCount > 3) {
    console.error(JSON.stringify({ level: "fatal", event: "uncaught_exception_not_exiting", count: _crashExitCount, note: "本进程 1 分钟内超过 3 次，暂停退出以免重启风暴；请查日志定位根因" }));
    return;
  }
  // flushPendingGens / activeGenMap 都在本文件后段声明：这里靠「function 声明提升 + 运行时才调用」，
  // 并整体 try/catch —— 万一异常发生在模块加载早期，兜底逻辑本身也不会二次抛出。
  try { global.__GATEWAY_SHUTTING_DOWN = true; } catch (e2) { /* 忽略 */ }
  try {
    const n = flushPendingGens();
    if (n) console.error(JSON.stringify({ level: "error", event: "uncaught_exception_flushed", count: n }));
  } catch (e2) { /* 落盘兜底失败也要退出，不能卡在坏状态 */ }
  setTimeout(function () { process.exit(1); }, 300);
});

const Fastify = require("fastify");
const fs = require("fs-extra");
const path = require("path");
const crypto = require("crypto");
// Context V2 组装（预览接口与主聊天同源，2026-09-19）
const { buildContextBlocks } = require("./context/context-v2-builder");
const ctxV2Shadow = require("./context/context-v2-shadow");
// 会话级配置读写（2026-10-03 从下方抽出）：跨窗口开关要真正生效，
// context-v2-runtime.js 也得读同一份实现，而它是本文件 require 的——只能走 lib，不能反向引用。
const { createSessionCfg } = require("./lib/session-cfg");
const sessionCfg = createSessionCfg(__dirname);
const { readSessionArchive, writeSessionArchive, unarchiveSession } = require("./lib/session-archive");   // 2026-11-03 server.js 拆分批 2：归档名单读写拆出（原 8712-8727 行）
const { sessionCrossInjectOverride, saveSessionCrossInjectOverride, readInjectBlocks, saveInjectBlocks, readStarredDialogLimit, saveStarredDialogLimit, readSessionDiaryCount, saveSessionDiaryCount, readClaudeThinkingEffort, readClaudeCache1h, saveClaudeCache1h, saveClaudeThinkingEffort, readGlmDropHistReasoning, saveGlmDropHistReasoning, readGrokThinkingEffort, saveGrokThinkingEffort, readStripTraceToAi, saveStripTraceToAi } = sessionCfg;

// === MCP 工具循环接入（隔离式，ENABLE_MCP=true 才生效）===
const mcp = require("./mcp/mcp-tool-loop");
const { createClients: mcpCreateClients, probeServer: mcpProbeServer } = require("./mcp/mcp-client");
const MCP_SERVERS_CONFIG = path.join(__dirname, "config", "mcp-servers.json");
const MCP_ENABLED = () => readEnvValue("ENABLE_MCP") === "true";
let _mcpClientsCache = null;
function getMcpClients() {
  if (!_mcpClientsCache) {
    try { _mcpClientsCache = mcpCreateClients(MCP_SERVERS_CONFIG); }
    catch (e) { console.warn("[mcp] 加载配置失败:", e.message); _mcpClientsCache = []; }
  }
  return _mcpClientsCache;
}
// === end MCP ===

// ========================
// 实时推送（SSE）订阅注册表：/v1/events 按会话广播「有新消息」事件，
// 让已打开的聊天页实时收到别的设备发来的消息 / 唤醒主动消息，无需手动刷新。
// ========================
const sseSubscribers = new Map(); // sessionId -> Set<reply>
const SSE_HEARTBEAT_MS = 25000;
function sseSubscribe(sessionId, reply) {
  if (!sseSubscribers.has(sessionId)) sseSubscribers.set(sessionId, new Set());
  sseSubscribers.get(sessionId).add(reply);
}
function sseUnsubscribe(sessionId, reply) {
  const set = sseSubscribers.get(sessionId);
  if (set) { set.delete(reply); if (set.size === 0) sseSubscribers.delete(sessionId); }
}
// 广播一次「该会话有新消息」的轻量信号；聊天页收到后再去拉历史，避免把大 payload 推给所有客户端。
function sseNotify(sessionId) {
  const sid = String(sessionId || "default");
  const set = sseSubscribers.get(sid);
  if (!set || set.size === 0) return;
  const payload = JSON.stringify({ type: "history_update", session_id: sid, at: Date.now() });
  for (const reply of Array.from(set)) {
    try { reply.raw.write("data: " + payload + "\n\n"); }
    catch (e) { set.delete(reply); } // 2026-09-21 审查 H13：写失败即摘除，死连接不再滞留 Set 反复遍历
  }
}

/* [位置:server.js·sseNotice] [给某个会话的聊天页推一条一次性提示] [模型回退等「后台悄悄换了」的事要让她当场看到；聊天页收到 type=model_fallback 弹 toast] [注释时间 2026-10-22] */
function sseNotice(sessionId, obj) {
  const sid = String(sessionId || "default");
  const set = sseSubscribers.get(sid);
  if (!set || set.size === 0) return;
  const payload = JSON.stringify(Object.assign({ session_id: sid, at: Date.now() }, obj));
  for (const reply of Array.from(set)) {
    try { reply.raw.write("data: " + payload + "\n\n"); }
    catch (e) { set.delete(reply); }
  }
}

// 僵尸连接清扫：客户端异常断开时若未触发 close 事件（半死 TCP），reply.raw.destroyed 会置位；
// 周期性扫描并移除，避免 sseSubscribers 里的 Set 无限累积。unref() 不阻止进程退出。
const SSE_ZOMBIE_SCAN_MS = 60 * 1000;
function sweepSseSubscribers() {
  for (const [sid, set] of sseSubscribers) {
    for (const reply of Array.from(set)) {
      // 2026-09-21 审查 H13：destroyed 之外补判 writableEnded/writableFinished（半开连接三选一命中即摘）
      try {
        const raw = reply.raw;
        if (!raw || raw.destroyed || raw.writableEnded || raw.writableFinished) set.delete(reply);
      }
      catch (e) { set.delete(reply); }
    }
    if (set.size === 0) sseSubscribers.delete(sid);
  }
}
setInterval(sweepSseSubscribers, SSE_ZOMBIE_SCAN_MS).unref();

// 客户端可见性（1021）：页面在前台/后台由前端 visibilitychange 上报。
// 推送判据从「有没有 SSE 连接」改成「她是不是真的在看」——iOS 把 PWA 冻到后台后，
// 那条 SSE 在服务端看起来仍然活着（半开 TCP 不会被 destroyed 标记），
// 旧判据会让每次回复完成都被判成「她在看」而跳过推送。
const clientVisible = new Map(); // sessionId -> { visible, at }
const CLIENT_VISIBLE_TTL_MS = 90 * 1000;
function setClientVisible(sessionId, visible) {
  const sid = String(sessionId || "default");
  clientVisible.set(sid, { visible: !!visible, at: Date.now() });
  if (clientVisible.size > 200) {
    const cutoff = Date.now() - CLIENT_VISIBLE_TTL_MS * 4;
    for (const [k, v] of clientVisible) if (!v || v.at < cutoff) clientVisible.delete(k);
  }
}
// 没上报过 = 保守当「没在看」（宁可多推一条，也不要漏）
function isClientWatching(sessionId) {
  const st = clientVisible.get(String(sessionId || "default"));
  if (!st) return false;
  if (Date.now() - (st.at || 0) > CLIENT_VISIBLE_TTL_MS) return false;
  return !!st.visible;
}

// ========================
// 沉底记忆自动清理（1010-17 用户需求）：archived（沉底）超过 7 天的记忆自动硬删除。
// 沉底时间取 superseded_at（updateStatus 归档时写入，revive 恢复时会清空该字段，天然不会被误删）。
// 删除不可恢复，删除前打日志留痕（id + 沉底时间）。每 6 小时扫一次，重启时先扫一遍兜底。
// ========================
const MEMORY_ARCHIVE_TTL_DAYS = 7;
const MEMORY_ARCHIVE_SCAN_MS = 6 * 60 * 60 * 1000;
function sweepArchivedMemories() {
  try {
    const store = require("./memory/memory-v2").createStore({ rootDir: __dirname, config: {} });
    const cutoff = Date.now() - MEMORY_ARCHIVE_TTL_DAYS * 24 * 3600 * 1000;
    const rows = store.list({ status: "archived" });
    const doomed = rows.filter(function (e) {
      if (!e.superseded_at) return false; // 缺沉底时间戳不删，保守兜底
      return new Date(e.superseded_at).getTime() < cutoff;
    });
    for (const e of doomed) {
      const r = store.hardDelete(e.id);
      console.log("[memory-archive-cleanup] 删除沉底超 " + MEMORY_ARCHIVE_TTL_DAYS + " 天记忆 id=" + e.id + " 沉底时间=" + (e.superseded_at || "") + " ok=" + r.ok);
    }
    if (doomed.length) console.log("[memory-archive-cleanup] 本次清理沉底记忆 " + doomed.length + " 条");
  } catch (err) {
    console.error("[memory-archive-cleanup] error:", err && err.message);
  }
}
setInterval(sweepArchivedMemories, MEMORY_ARCHIVE_SCAN_MS).unref();
sweepArchivedMemories(); // 启动先扫一次

// ========================
// 时间线守卫（1010-21 用户需求：会话记录文件被删除时自动强备份，防误删事故重演）。
// 两层：1) 写时保护——saveTimeline 每次落盘后同步副本到 data/timeline_guard/（每会话保留最近 N 份轮转）；
//       2) watchdog——每 5 分钟扫描，发现 enhanced_messages_*.json 缺失（guard 有副本且不在墓碑期）
//       即从副本自动恢复 + 落盘 sentinel_events（后台提醒栏可见）+ Bark 推送。
// 主动删除（墓碑期）不恢复，尊重用户删会话的意图。
// ========================
const TIMELINE_DIR_NAME = "timeline_data"; // 1018-12：时间线文件统一放 timeline_data/（相对 cwd=项目根，与旧 TIMELINE_FILE 约定一致）
const TIMELINE_GUARD_DIR = path.join(__dirname, "data", "timeline_guard");
const TIMELINE_GUARD_KEEP = 3;                 // 每会话保留最近 N 份副本（含最新，轮转）
const TIMELINE_GUARD_SCAN_MS = 5 * 60 * 1000;  // watchdog 巡检间隔

// 写时保护：saveTimeline 落盘后同步一份副本（JSON 字符串与盘上一致）。轮转：<name> → <name>.1 → .2 → .3，删 .4
function guardTimelineCopy(file, content) {
  try {
    fs.ensureDirSync(TIMELINE_GUARD_DIR);
    const gName = path.basename(file);
    if (gName.indexOf("enhanced_messages_s_sub_") === 0) return;  // 2026-10-27：子进程会话不写守护副本（主动清理不该被 watchdog 复活）
    // 旧副本 shift（最多 KEEP-1 份历史）
    for (let i = TIMELINE_GUARD_KEEP - 1; i >= 1; i--) {
      const from = path.join(TIMELINE_GUARD_DIR, gName + "." + i);
      const to = path.join(TIMELINE_GUARD_DIR, gName + "." + (i + 1));
      if (fs.existsSync(from)) { try { fs.renameSync(from, to); } catch (e) { console.warn('[server.js:135] cleanup failed:', e.message); } }
    }
    const latest = path.join(TIMELINE_GUARD_DIR, gName + ".1");
    if (fs.existsSync(path.join(TIMELINE_GUARD_DIR, gName))) {
      try { fs.renameSync(path.join(TIMELINE_GUARD_DIR, gName), latest); } catch (e) { console.warn('[server.js:139] cleanup failed:', e.message); }
    }
    // 最新主副本原子写
    const tmp = path.join(TIMELINE_GUARD_DIR, gName + ".tmp");
    fs.writeFileSync(tmp, content);
    fs.renameSync(tmp, path.join(TIMELINE_GUARD_DIR, gName));
  } catch (e) { console.warn("[timeline-guard] 写保护失败:", e.message); }
}

// 事件落盘（与 log_sentinel.py 同格式，后台活动「后台提醒」栏 24h 窗口可见；保留最近 50 条）
function appendSentinelEvent(rule, title, body) {
  try {
    const file = path.join(__dirname, "data", "sentinel_events.json");
    let data = { events: [] };
    try {
      const o = readJsonFileSafe(file, null);
      if (o && Array.isArray(o.events)) data = o;
    } catch (e) { console.warn('[server.js:156] optional read failed:', e.message || e); }
    data.events.push({ ts: Date.now(), rule: rule, title: title, body: body });
    data.events = data.events.slice(-50);
    // 用 function 声明的 atomicWriteFileSync（const _writeJsonAtomicBase 在启动兜底时尚未初始化，TDZ）
    atomicWriteFileSync(file, JSON.stringify(data));
  } catch (e) { console.warn("[timeline-guard] 事件落盘失败:", e.message); }
}

// watchdog：巡检根目录时间线 vs guard 副本，缺失即恢复（墓碑期跳过）
function scanTimelineGuard() {
  try {
    if (!fs.existsSync(TIMELINE_GUARD_DIR)) return;
    const guardFiles = fs.readdirSync(TIMELINE_GUARD_DIR).filter(function (f) {
      if (!/^enhanced_messages_.*\.json$/.test(f)) return false;
      if (f.indexOf(".") !== f.lastIndexOf(".")) return false;  // 只认最新主副本（不带 .N 后缀）
      return f.indexOf("enhanced_messages_s_sub_") !== 0;       // 2026-10-27：子进程会话不参与恢复（同 guardTimelineCopy）
    });
    for (const g of guardFiles) {
      const target = path.join(__dirname, TIMELINE_DIR_NAME, g);
      if (fs.existsSync(target)) continue;           // 正常存在
      const token = g.replace(/^enhanced_messages_/, "").replace(/\.json$/, "");
      if (isSessionTombstoned(token)) continue;      // 主动删除（墓碑期）不恢复
      const src = path.join(TIMELINE_GUARD_DIR, g);
      let content = "";
      try { content = fs.readFileSync(src, "utf8"); JSON.parse(content); } catch (e) { console.warn("[timeline-guard] 副本损坏，跳过恢复:", g); continue; }
      atomicWriteFileSync(target, content);
      appendSentinelEvent("timeline-guard-restore", "会话记录文件被删除，已自动恢复", "会话 " + token + " 的时间线文件缺失，已从自动备份恢复（" + g + "）。若非误删请人工确认。");
      sendPushNotification({
        title: "会话记录文件被删，已自动恢复",
        body: "会话 " + token + " 的时间线文件缺失，已从自动备份恢复。若非误删请人工确认。",
        channel: "bark"
      }).catch(function (e) { console.error("[timeline-guard] 推送失败:", e.message); });
      console.warn("[timeline-guard] 已恢复缺失时间线: " + g);
    }
  } catch (e) { console.warn("[timeline-guard] 扫描异常:", e.message); }
}
// scanTimelineGuard 定时与启动首扫已下移至 createTimeline 初始化之后（见下文批 7b）

// ========================
// 幂等回放：同一 client_msg_id 的重复请求直接回放上次已生成的回复，
// 避免网络重发导致上游重复生成 + 时间线重复写入。
// ========================
// client_msg_id -> {text, reasoning, tools, usage, ts}
//                或 {pending:true, ts, waiters:[fn]}（生成中的占位，2026-09-23 F8）
const recentReplies = new Map();
// 1004-05：进行中生成的实时快照（sessionId -> {text, reasoning, tools, ts, done}）。
// 前端断流/切后台回来后轮询 /v1/chat/status 拉这里续显，不再要求用户手动刷新。
// done=true 表示本轮已落盘，保留 10 分钟供最后一次补拉后清理。
const activeGenMap = new Map();
const ACTIVE_GEN_TTL_MS = 10 * 60 * 1000;

// ============================================================
// 生成快照回收者（1021）——参照 TanStack AI 的 lease/reaper：生产者续租（刷新 ts），
// 独立回收者把「租约过期」的快照标成明确终态（done+aborted），读者看到的永远是终态而不是靠猜。
// 全局唯一一个定时器（不是每次生成一个），所以不存在「某条收尾路径漏 clear 造出僵尸」。
// GEN_REAPER_MODE：off 不扫 / dry 只记日志不改状态（默认，先量误判） / reap 真回收。
// GEN_REAPER_STALE_MS：多久没动静算过期，默认 45s（续租补全后 reasoning/工具事件也刷新 ts）。
// ============================================================
const GEN_REAPER_SCAN_MS = 10 * 1000;
function sweepStaleGenerations() {
  const mode = String(process.env.GEN_REAPER_MODE || "dry").toLowerCase();
  if (mode === "off") return 0;
  const staleMs = Number(process.env.GEN_REAPER_STALE_MS) > 0 ? Number(process.env.GEN_REAPER_STALE_MS) : 45 * 1000;
  const now = Date.now();
  let hit = 0;
  for (const [sid, g] of activeGenMap) {
    if (!g) { activeGenMap.delete(sid); continue; }
    // 2026-10-29 修复（审查 P1）：原实现只处理未完成项（g.done 直接 continue），
    // 已完成的快照**没有任何周期回收路径**——唯一的删除点在 routes/chat.js:538，
    // 挂在前端轮询 /v1/chat/status 的请求里；不轮询（或断线后没再拉）的会话，
    // 其快照（整轮 text/reasoning/tools/parts）会永久驻留堆内存。
    // 按 242 行注释承诺的语义「done 后保留 10 分钟供最后一次补拉」到期即回收。
    // 已完成项不涉及在途生成、无中断风险，故不受 GEN_REAPER_MODE=dry 约束
    // （dry 模式的用意是观察「误判在途生成为陈旧」，与已完项无关）。
    if (g.done) {
      if (now - (g.ts || 0) > ACTIVE_GEN_TTL_MS) activeGenMap.delete(sid);
      continue;
    }
    const idle = now - (g.ts || 0);
    if (idle < staleMs) continue;
    hit++;
    if (mode === "reap") {
      g.done = true;
      g.aborted = true;
      g.abortReason = "stale";
      g.ts = now;
      console.warn("[gen-reaper] 回收陈旧生成快照 session=" + sid + " idle=" + Math.round(idle / 1000) + "s chars=" + String(g.text || "").length);
    } else {
      if (!g._reaperNoted) { g._reaperNoted = true; console.warn("[gen-reaper:dry] 会被回收（未改状态） session=" + sid + " idle=" + Math.round(idle / 1000) + "s chars=" + String(g.text || "").length + " reasoning=" + String(g.reasoning || "").length + " tools=" + (g.tools || []).length); }
    }
  }
  return hit;
}
setInterval(sweepStaleGenerations, GEN_REAPER_SCAN_MS).unref();
const IDEMPOTENCY_TTL_MS = 10 * 60 * 1000; // 10 分钟内重复请求视为同一条
const RECENT_REPLIES_MAX = 200; // 上限，防止长期运行膨胀（配合 TTL 过期仍会残留，故再加硬上限）
// 2026-09-23 审查 F8：pending 占位的等待上限。首个请求失败/崩溃时要靠它兜底降级，
// 否则重入请求会一直挂到连接超时。取 90s，与客户端「静默超时」同量级。
const IDEMPOTENCY_PENDING_WAIT_MS = 90 * 1000;
// 1003-27：同 client_msg_id 重入请求等待首轮的总上限（5 分钟）。
// 首轮仍在生成时（前端断连自动重发 + 长生成/工具循环）不得降级重调上游，
// 否则会产生双份上游调用、两个一模一样的回复；到总上限仍无结果才允许降级。
const IDEMPOTENCY_PENDING_TOTAL_MS = 5 * 60 * 1000;
// 2026-10-29 新增（审查 P1）：pending 占位的悬挂上限。
// 淘汰时跳过 pending 的原意是「正在生成的占位不能被淘汰，否则同一消息会重复打上游」，
// 但不能没有任何兜底——上游挂起或客户端消失且首轮永不收尾时，pending 只增不减，
// 200 条硬上限完全失效，recentReplies 可无界增长（每条含 text/tools/usage 等完整快照）。
// 取「总等待上限 + 5 分钟」余量：正常生成远早于此时结束，只有真悬挂才会被回收。
const PENDING_EVICT_MS = IDEMPOTENCY_PENDING_TOTAL_MS + 5 * 60 * 1000;
function isRecentReplyCacheable(r) {
  return r && typeof r.text === "string" && r.text.length > 0;
}
// 唤醒某占位的全部等待者（payload=null 表示「降级为新请求处理」）
function _wakeReplyWaiters(entry, payload) {
  if (!entry || !Array.isArray(entry.waiters)) return;
  const ws = entry.waiters;
  entry.waiters = [];
  for (const w of ws) { try { w(payload); } catch (e) { /* client/stream cleanup */ } }
}
// 按 ts 淘汰最旧一条（超上限时）；被淘汰者若是 pending 占位，一并唤醒其等待者
function _evictOldestReply() {
  if (recentReplies.size <= RECENT_REPLIES_MAX) return;
  let oldestKey = null, oldestTs = Infinity;
  for (const [k, v] of recentReplies) {
    if (v && v.pending) continue; // 正在生成的占位不能被硬上限淘汰，否则同一消息会重复打上游
    if (v && typeof v.ts === "number" && v.ts < oldestTs) { oldestTs = v.ts; oldestKey = k; }
  }
  // 全是 pending 占位时的兜底：淘汰已悬挂超过 PENDING_EVICT_MS 的最旧一个。
  // 原实现走到这里直接 return，等于「一旦 pending 堆积就再也淘汰不掉」。
  if (oldestKey === null) {
    const now = Date.now();
    for (const [k, v] of recentReplies) {
      if (!v || !v.pending) continue;
      const ts = typeof v.ts === "number" ? v.ts : 0;
      if (ts < oldestTs && (now - ts) > PENDING_EVICT_MS) { oldestTs = ts; oldestKey = k; }
    }
    if (oldestKey !== null) {
      console.warn("[idempotency] 回收悬挂过久的 pending 占位（超过 " + Math.round(PENDING_EVICT_MS / 1000) + "s），避免 recentReplies 无界增长");
    }
  }
  if (oldestKey === null) return;
  const victim = recentReplies.get(oldestKey);
  recentReplies.delete(oldestKey);
  _wakeReplyWaiters(victim, null);
}
// 写入结果并做「按 ts 淘汰最旧」的硬上限；若同 id 存在 pending 占位，唤醒其等待者。
function setRecentReply(id, entry) {
  if (!id) return;
  const prev = recentReplies.get(id);
  recentReplies.set(id, entry);
  _evictOldestReply();
  // 2026-09-23（F8）：唤醒等待同 client_msg_id 的重入请求，让它们回放本次结果而非重复调上游
  if (prev && prev.pending) _wakeReplyWaiters(prev, entry);
}
// 请求开始登记 pending 占位。返回 owner 对象代表本请求取得生成权；false 表示已有结果/请求占位。
// owner 身份必须一路传到 clearPendingReply，避免旧请求迟到收尾时删除新请求的占位。
function beginPendingReply(id) {
  if (!id) return false;
  const cur = recentReplies.get(id);
  if (cur && !cur.pending && isRecentReplyCacheable(cur) && (Date.now() - cur.ts) < IDEMPOTENCY_TTL_MS) return false;
  if (cur && cur.pending) return false;
  const owner = { pending: true, ts: Date.now(), waiters: [] };
  recentReplies.set(id, owner);
  _evictOldestReply();
  return owner;
}
// 等待同 id 的首个请求产出结果；超时或占位消失则返回 null（调用方降级为新请求处理）。
function waitPendingReply(id, timeoutMs) {
  return new Promise(function (resolve) {
    const cur = recentReplies.get(id);
    if (!cur || !cur.pending) { resolve(cur || null); return; }
    let done = false;
    let waiter = null;
    const timer = setTimeout(function () {
      if (done) return; done = true;
      // 1003-27：超时不再删除占位——占位是否仍 pending 由调用方判断（首轮还活着 → 继续等，
      // 不降级重调上游）；删除占位的责任归 clearPendingReply（失败）/setRecentReply（成功覆盖）/
      // 调用方总上限兜底。原实现超时即删占位，会令「首轮 >90s 仍在生成」的重入请求误判首轮已死
      // 而再次调用上游，产生双份相同回复。
      // 2026-10-29 修复（审查 P1）：但**必须把 waiter 自己从数组摘除**——原实现只 resolve
      // 不移除，每个超时的重入请求都会在 waiters 里留一个闭包（持有 resolve 与 timer 引用），
      // 长期运行下该数组只增不减。（成功路径由 _wakeReplyWaiters 整批清空，不受影响。）
      if (waiter) { const i = cur.waiters.indexOf(waiter); if (i >= 0) cur.waiters.splice(i, 1); }
      resolve(null);
    }, Math.max(1000, Number(timeoutMs) || IDEMPOTENCY_PENDING_WAIT_MS));
    waiter = function (entry) {
      if (done) return; done = true;
      clearTimeout(timer);
      resolve(entry || null);
    };
    cur.waiters.push(waiter);
  });
}
// 生成失败时只允许占位所有者释放自己的 pending，避免迟到的旧请求清掉替代状态。
function clearPendingReply(id, owner) {
  if (!id || !owner) return;
  const cur = recentReplies.get(id);
  if (cur === owner && cur.pending) { recentReplies.delete(id); _wakeReplyWaiters(cur, null); }
}

// ---- 模型供应商（多供应商路由）----
const AI_PROVIDERS_CONFIG = path.join(__dirname, "config", "ai-providers.json");
// 1021：发送前来源白名单。单独一个文件，避免被前端「整体保存设置」覆盖掉。
const IP_ALLOW_CONFIG = path.join(__dirname, "config", "ip-allow.json");
function readSendAllowlist() {
  try {
    const j = JSON.parse(fs.readFileSync(IP_ALLOW_CONFIG, "utf-8"));
    const a = Array.isArray(j && j.send_allowlist) ? j.send_allowlist : [];
    return a.map(function (x) { return String(x).trim(); }).filter(Boolean);
  } catch (e) {
    return [];
  }
}
function loadAiProviders() {
  try {
    const raw = fs.readFileSync(AI_PROVIDERS_CONFIG, "utf-8");
    const cfg = JSON.parse(raw);
    return Array.isArray(cfg) ? cfg : (Array.isArray(cfg.providers) ? cfg.providers : []);
  } catch (e) { return []; }
}
function saveAiProviders(list, roleModels) {
  // role_models 随 providers 同文件保存：调用方传入则用传入值，否则保留盘上现值
  let rm = (roleModels && typeof roleModels === "object") ? roleModels : loadRoleModelsRaw();
  writeJsonFileAtomic(AI_PROVIDERS_CONFIG, { providers: list || [], role_models: rm || {} });
}
// 按用途路由模型（2026-09-24）：抽到独立 model-router.js，server.js API 与后台任务模块共用同一份解析
const {
  KNOWN_MODEL_ROLES,
  loadRoleModelsRaw,
  saveRoleModel,
  resolveRoleModel,
  providerUsable
} = require("./lib/model-router");

// ---- 人设权威（2026-09-24 B 方案）：服务端自己决定该会话该用哪个人设，前端请求带的 system 不再决定盘上存什么 ----
// 解析顺序：data/session-prompts.json(sid->backupId) -> data/prompt-backups.json 内容 -> chat-settings.json 全局 system_prompt
// 1007-17 人设 gitid：把「该会话当前引用哪份人设备份」单独抽出来，供人设版本化取标识。
// 原逻辑就藏在 resolveSessionSystemPrompt 里，抽出来后两边共用同一口径，不会漂移。
function sessionPromptBackupId(sessionId) {
  try {
    const sid = String(sessionId || "default").trim() || "default";
    const spFile = path.join(__dirname, "data", "session-prompts.json");
    if (fs.existsSync(spFile)) {
      const j = JSON.parse(fs.readFileSync(spFile, "utf-8"));
      // 0929-30：session-prompts.json 是顶层结构 {sid: backupId}（无 prompts 包裹），
      // 旧读取 j.prompts[sid] 永远读不到 → 会话级人设一直回退全局。兼容两种结构。
      if (j && typeof j === "object") {
        if (typeof j[sid] === "string") return j[sid];
        if (j.prompts && typeof j.prompts[sid] === "string") return j.prompts[sid];
      }
    }
  } catch (e) { console.error('[server.js:326]', e.message || e); }
  return "";
}
function resolveSessionSystemPrompt(sessionId) {
  try {
    const sid = String(sessionId || "default").trim() || "default";
    // 1) 会话级映射
    const backupId = sessionPromptBackupId(sid);
    if (backupId) {
      try {
        const pbFile = path.join(__dirname, "data", "prompt-backups.json");
        if (fs.existsSync(pbFile)) {
          const arr = JSON.parse(fs.readFileSync(pbFile, "utf-8"));
          const hit = Array.isArray(arr) ? arr.find(function (b) { return b && b.id === backupId && typeof b.content === "string"; }) : null;
          if (hit && hit.content && hit.content.trim()) return hit.content.trim();
          console.warn("[resolveSessionSystemPrompt] 会话人设引用的备份缺失，回退全局人设: session=" + sid + " backupId=" + backupId);
        } else {
          console.warn("[resolveSessionSystemPrompt] 会话人设引用的备份缺失（备份文件不存在），回退全局人设: session=" + sid + " backupId=" + backupId);
        }
      } catch (e) { console.error('[server.js:345]', e.message || e); }
    }
  } catch (e) { console.error('[server.js:347]', e.message || e); }
  // 2) 全局人设（chat-settings.json）
  try {
    const cs = JSON.parse(fs.readFileSync(path.join(__dirname, "config", "chat-settings.json"), "utf-8"));
    if (cs && typeof cs.system_prompt === "string" && cs.system_prompt.trim()) return cs.system_prompt.trim();
  } catch (e) { console.warn('[server.js:352] optional read failed:', e.message || e); }
  return "";
}
// 1021：有没有可用的凭证。OAuth 订阅供应商没有 api_key（令牌在服务端自己管），
// 但它是可用的——此前的判断只看 api_key，会把 Claude 订阅当成「不可用」静默回退到别的供应商。
// 1022：判据从「配置里写着 oauth_provider」改成「令牌库里真的有令牌」。
// 老写法把凭证的存在性押在一个会被前端整表回存的字段上，配置页漏带一次就把有令牌的供应商判死
// （10-22 事故：Claude 订阅被回存丢了 oauth_provider，会话静默回退默认模型）。
// 三处调用问的是同一个问题，所以只在这里判一次；文件很小，5 秒缓存兜住每请求调用。
/* [位置:server.js·providerHasCredential] [凭证闸门的判据] [判「能不能用」只问令牌库，不问会被前端回存抹掉的配置字段] [注释时间 2026-10-22；改动：oauth 供应商改为查令牌库 + 5 秒缓存] */
const _oauthCredCache = new Map();
function oauthCredentialUsable(op) {
  const at = Date.now();
  const hit = _oauthCredCache.get(op);
  if (hit && at - hit.at < 5000) return hit.ok;
  let ok = false;
  try {
    // 三家同一口径：令牌库里有令牌，且不是「全部账号都失效」的状态
    ok = !!require('./lib/oauth-login').hasToken(op) && !require('./lib/oauth-pool').needsReauth(op);
  } catch (e) { ok = false; }
  _oauthCredCache.set(op, { at: at, ok: ok });
  return ok;
}
function isAgyCliProvider(p) {
  return !!(p && String(p.oauth_provider || '').trim() === 'antigravity' && p.use_agy_cli === true);
}
function isAgyCliConfigured() {
  try { return loadAiProviders().some(isAgyCliProvider); } catch (e) { return false; }
}
function providerHasCredential(p) {
  if (!p) return false;
  if (isAgyCliProvider(p)) {
    try { return !!require('./lib/agy-cli-bridge').hasAuth(); } catch (e) { return false; }
  }
  const op = String(p.oauth_provider || '').trim();
  if (op) return oauthCredentialUsable(op);
  return !!(p.api_key && String(p.api_key).trim());
}
// 取「标记为默认」或第一个已启用的供应商（未配置则回退 TARGET_API_*）
function resolveActiveProvider() {
  const ps = loadAiProviders();
  const def = ps.find(function (p) { return p.is_default === true && p.enabled !== false && (p.api_url || p.base_url) && providerHasCredential(p); });
  if (def) return def;
  return ps.find(function (p) { return p.enabled !== false && (p.api_url || p.base_url) && providerHasCredential(p); }) || null;
}
/* [位置:server.js·providerUnusableReason] [供应商现在能不能用，不能用说原因] [设置会话模型时当场拒绝并说明；与 resolveChatModel 的 usable 判断同口径] [注释时间 2026-10-22] */
function providerUnusableReason(pid) {
  const p = loadAiProviders().find(function (x) { return x && x.id === pid; });
  if (!p) return "这个供应商已经不存在了";
  if (p.enabled === false) return "这个供应商是停用状态";
  if (!(p.api_url || p.base_url)) return "这个供应商没填地址";
  if (!providerHasCredential(p)) {
    // 订阅登录类：把「还没登录」和「登录已失效」分开说，前端和回退提示都靠这句话
    const op = String(p.oauth_provider || '').trim();
    if (op) {
      let st = null;
      try {
        st = op === 'claude' ? require('./lib/claude-token').status() : require('./lib/oauth-login').status(op);
      } catch (e) { st = null; }
      if (st && st.needs_reauth) return '订阅登录已失效（' + (st.needs_reauth_reason || '令牌被拒') + '），去设置页点「登录」重新授权一下';
      return '订阅登录还没连上（令牌库里没有令牌），去设置页点「登录」授权一下';
    }
    return "这个供应商没有可用的凭证（没填 Key，或订阅登录信息丢了）";
  }
  return "";
}
const _fallbackNoticeAt = new Map();
// 统一聊天模型解析（2026-09-08）：会话级设置(供应商+模型) → 全局默认供应商 → env 兜底。
// 直通路径与 MCP 工具循环共用同一口径；模型名必须属于供应商模型列表，不在则回退供应商默认并告警。
function resolveChatModel(sessionId, bodyModel, opts) {
  const quiet = !!(opts && opts.quiet);   // 2026-10-28：菜单只读解析时不弹 fallback 提示、不刷告警
  const sessPid = sessionModelProviderOverride(sessionId);
  const sessModel = sessionModelNameOverride(sessionId);
  const providers = loadAiProviders();
  const usable = function (p) { return p && p.enabled !== false && (p.api_url || p.base_url) && providerHasCredential(p); };
  const modelsOf = function (p) {
    if (Array.isArray(p.models) && p.models.length) return p.models;
    if (p.model) return [p.model];
    return [];
  };
  // L1 会话级显式设置
  if (sessPid) {
    const hit = providers.find(function (p) { return p.id === sessPid && usable(p); });
    if (hit) {
      const list = modelsOf(hit);
      if (sessModel && list.length && list.indexOf(sessModel) < 0) {
        console.warn("[resolveChatModel] 会话指定模型不在该供应商列表，回退供应商默认: " + sessModel);
      } else if (sessModel) {
        return { provider: hit, model: sessModel };
      }
      return { provider: hit, model: hit.model || list[0] || sessModel || bodyModel || "" };
    }
    if (!quiet) console.warn("[resolveChatModel] 会话指定供应商不可用，回退全局默认: " + sessPid);
    // 2026-10-22：不再只写后台日志——聊天页弹提示说清楚「设的是什么、实际用的是什么、为什么」（同一会话 60 秒内只提示一次）
    if (!quiet) try {
      const _now = Date.now();
      if (sessionId && _now - (_fallbackNoticeAt.get(sessionId) || 0) > 60000) {
        _fallbackNoticeAt.set(sessionId, _now);
        const _want = providers.find(function (p) { return p.id === sessPid; });
        const _act = resolveActiveProvider();
        sseNotice(sessionId, {
          type: "model_fallback",
          text: "这个会话设的「" + ((_want && _want.name) || sessPid) + (sessModel ? " · " + sessModel : "") + "」现在用不了（" + (providerUnusableReason(sessPid) || "原因不明") + "），这次先用默认的「" + ((_act && _act.name) || "默认") + " · " + ((_act && _act.model) || "") + "」",
        });
      }
    } catch (e) { /* 提示失败不影响回复 */ }
  }
  // L2 全局默认供应商
  const active = resolveActiveProvider();
  if (active) {
    const list = modelsOf(active);
    const bm = bodyModel && (!list.length || list.indexOf(bodyModel) >= 0) ? bodyModel : "";
    if (bodyModel && list.length && list.indexOf(bodyModel) < 0) {
      console.warn("[resolveChatModel] 请求模型不在默认供应商列表，回退供应商默认: " + bodyModel);
    }
    return { provider: active, model: bm || active.model || list[0] || "" };
  }
  // L3 env 兜底
  return { provider: null, model: bodyModel || readEnvValue("MODEL_NAME") || "" };
}
// 2026-09-30 V4 收敛：消息时间戳原子件统一引 time_utils（本地四份正则实现已删），
// 别名保持原函数名，调用点零改动。parseCurrentTimeTagLoose/parseLeadingWallTime/parseTrailingWallTime
// 为原 extractCurrentTimeTagLabel/parseTimestampLabel/extractTrailingTimestampLabel 的并集增强版。
const {
  getDatePartsInTimeZone,
  formatDateTimeInTimeZone,
  parseWakeTarget,
  resolveTimeZone,
  zonedWallTimeToDate,
  parseCurrentTimeTagLoose: extractCurrentTimeTagLabel,
  parseLeadingWallTime: parseTimestampLabel,
  parseLeadingWallTime: extractTimestamp,
  parseTrailingWallTime: extractTrailingTimestampLabel
} = require("./utils/time_utils");
const { writeJsonAtomic: _writeJsonAtomicBase } = require("./utils/json_atomic");

const contextCompactor = require("./context/context-compactor");
const sendQueue = require("./lib/send-queue");   // 11-04 发送排队
const traceLib = require("./lib/trace");   // 11-04 此刻 <trace>：落盘处剥离
const traceNotes = require("./lib/trace-notes");   // 11-07 此刻记录库（整句存，一条一个 msg_id）
const phoneTags = require("./workspace/phone-tags.js");   // 11-06：卡片 <card> JSON 容错（与前端同一份：落库前修 + 比对归一）
const contextReplacements = require("./context/context-replacements");
const conversationState = require("./lib/conversation-state");
const compactionLogMatch = require("./lib/compaction-log-match");
const { httpPostJson } = require("./lib/http_json"); // 1007-05：状态机独立进程转发 worker 用
// 状态机日志接进压缩页悬浮球（addCompactionLog 是函数声明，提升可用；闭包隔开 compactionLogs 的 TDZ）
conversationState.setLogFn(function (entry) {
  // 1004-12：状态机日志统一打 action=state 标签，前端压缩页日志按"状态机压缩"分组
  if (entry && typeof entry === "object" && !entry.action) entry = Object.assign({}, entry, { action: "state" });
  return addCompactionLog(entry);
});

const DEFAULT_BODY_LIMIT_MB = 50;

// 请求体大小上限（MB → 字节）：REQUEST_BODY_LIMIT_MB 可调，默认 50MB（大 base64 附件需要）
function readBodyLimitBytes() {
  const configured = Number(process.env.REQUEST_BODY_LIMIT_MB);
  const mb = Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_BODY_LIMIT_MB;
  return Math.floor(mb * 1024 * 1024);
}

const app = Fastify({
  logger: true,
  bodyLimit: readBodyLimitBytes()
});

app.register(require("@fastify/formbody"));

// [位置:server.js·octet-stream 流式解析器] [工作流大文件直传通道] [11-10：上传 exe（98MB）走原 JSON+base64 通道过不去（nginx 20m+base64 膨胀）；新增 /admin/workflow/upload-raw 直传端点，body 用原始字节流（fastify 5 自定义 parser 不传 parseAs 时默认拿 stream，路由侧 pipe 落盘，不整读进内存）；parser 级 bodyLimit 220MB 覆盖全局 50MB，只对声明 Content-Type: application/octet-stream 的请求生效，现有 JSON/text 接口不受影响] [注释时间 2026-11-10]
app.addContentTypeParser("application/octet-stream", { bodyLimit: 220 * 1024 * 1024 }, (req, payload, done) => done(null, payload));

// 多会话：压缩/上下文替换按会话时间线工作。对 /admin/context-compaction/* 与 /admin/context-replacements/* 请求，从 query 的 session_id 设置活跃会话；响应后复位（无 session_id 则回退主会话）。
// 2026-10-03：/admin/conversation-state/*（状态机）也按会话工作，接进同一个机制——
// 否则 compressibleItems()/loadTimeline() 读到的是「上一个请求留下的活跃会话」，
// 并入的原文会取错会话。对已有两个前缀的行为零改动（它们只传 session_id）。
app.addHook("onRequest", async (req, reply) => {
  if (req.url && (req.url.startsWith("/admin/context-compaction") || req.url.startsWith("/admin/context-replacements") || req.url.startsWith("/admin/conversation-state"))) {
    const sidRaw = req.query && (req.query.session_id !== undefined ? req.query.session_id : req.query.session);
    const sid = sidRaw ? String(sidRaw) : null;
    req.__ctxWasSet = sid != null;
    contextReplacements.setActiveSession(sid);
  }
});
app.addHook("onResponse", async (req, reply) => {
  if (req.__ctxWasSet) {
    contextReplacements.setActiveSession(null);
    req.__ctxWasSet = false;
  }
});

const PORT = Number(process.env.PORT) || 3000;
const TARGET_API_URL = process.env.TARGET_API_URL;
const TIME_ZONE = resolveTimeZone();
const IS_RAILWAY_RUNTIME = Boolean(
  process.env.RAILWAY_ENVIRONMENT ||
  process.env.RAILWAY_PROJECT_ID ||
  process.env.RAILWAY_SERVICE_ID
);
const TIMELINE_FILE = path.join(TIMELINE_DIR_NAME, "enhanced_messages.json");
try { fs.ensureDirSync(TIMELINE_DIR_NAME); } catch (e) { console.error("[timeline] 建 timeline_data 失败:", e.message); }
// 多会话：按 sessionId 计算对应的时间线文件。
// 空/缺省 sessionId 走默认主会话（enhanced_messages.json），100% 兼容旧行为。
// 清洗后为空的会话ID（如纯中文）用哈希生成稳定文件名：否则不同会话会共用 enhanced_messages_.json 串数据。
// 2026-09-21 审查 R20：实现收敛到 lib/session-token.js（diary.js / context-replacements.js 同源副本已一并收敛）
const { safeSessionToken } = require("./lib/session-token");
const upstreamAlert = require("./lib/upstream-alert"); // 2026-09-28 上游 402（余额不足）提醒
upstreamAlert.setPushFn(function (opts) { return sendPushNotification(opts); });

// 1021：Claude 订阅的出海线路看护。每 5 分钟探一次出口，断了就重连火种 US-V18；
// 连续 3 次失败就停手并发 Bark，把状态交回给人。只影响 Claude 那条供应商，
// 出口守卫会继续拦着不让裸奔，其它聊天完全不受影响。
try {
  const egressKeeper = require("./lib/egress-keeper");
  egressKeeper.setPushFn(function (opts) { return sendPushNotification(opts); });
  egressKeeper.start();
} catch (e) {
  console.warn("[egress-keeper] 启动失败（不影响主服务）:", e.message);
}
function timelineFileFor(sessionId) {
  // 1009-06：default「主会话」概念已清理（早期遗留，无主/副之分）——default 不再映射主时间线，
  // 与其他会话同一路径 enhanced_messages_<token>.json
  const token = safeSessionToken(sessionId);
  return path.join(TIMELINE_DIR_NAME, "enhanced_messages_" + token + ".json");
}
// 批注 2026-07-17：管理页保存 .env 后要让 PM2 刷新进程环境；保留原进程名，
// 只补 --update-env，避免用户改完推送配置却继续运行旧值。
const DEFAULT_RESTART_COMMAND = "cd " + PROJECT_ROOT + " && pm2 restart gateway --update-env 2>&1";
// 上游模型请求超时（毫秒），防止上游挂起时 /v1 请求永久阻塞
const UPSTREAM_TIMEOUT_MS = Number(process.env.UPSTREAM_TIMEOUT_MS) || 180000;

// 布尔环境读取：注意这里直读 process.env（非 readEnvValue 的 cachedEnv 口径），
// 管理台改 .env 后要等重启才对本函数生效
function readBooleanEnv(key, fallback = false) {
  const raw = String(process.env[key] ?? "").trim().toLowerCase();
  if (!raw) return fallback;
  return ["1", "true", "yes", "on"].includes(raw);
}

function publicApiEnabled() {
  const raw = String(readEnvValue("ALLOW_PUBLIC_API") || "").trim().toLowerCase();
  return ["true", "1", "yes", "on"].includes(raw);
}

function configuredModelName() {
  // 批注 2026-07-15：/v1/models 要暴露部署者实际配置的模型名；
  // 不能继续硬编码示例模型，否则 Kelivo 模型选择会和真实上游不一致。
  return String(readEnvValue("MODEL_NAME") || "gateway-model").trim() || "gateway-model";
}

// ========================
// 多模态消息处理
// ========================

function isImageContentPart(part) {
  if (!part || typeof part !== "object") return false;
  if (part.image_url) return true;
  const type = typeof part.type === "string" ? part.type.toLowerCase() : "";
  return type.includes("image");
}

function isFileContentPart(part) {
  if (!part || typeof part !== "object") return false;
  if (part.file) return true;
  const type = typeof part.type === "string" ? part.type.toLowerCase() : "";
  return type.includes("file");
}

// 文件 part → 文本摘要：LLM/时间线/日志共用（LLM 不解析 file 结构，只感知"用户发了文件"）
function filePartSummary(part) {
  const f = (part && typeof part === "object" && part.file) || null;
  if (f && typeof f === "object") {
    const name = String(f.name || "文件").trim() || "文件";
    const mime = String(f.mime || "").trim();
    const size = typeof f.size === "number" && f.size > 0 ? f.size : 0;
    let s = "[文件] " + name;
    if (mime) s += "（" + mime + "）";
    if (size) s += "，" + (size >= 1048576 ? (size / 1048576).toFixed(1) + "MB" : size >= 1024 ? Math.round(size / 1024) + "KB" : size + "B");
    return s;
  }
  return "[文件]";
}


// ========================
// 文件内容注入（2026-09-10 方案A）：文本类文件把正文读进模型上下文，
// 让 AI 真正"看到"文件内容；非文本保留元信息摘要，正文读取失败会明确标注。
// 仅 LLM 转发链路使用；时间线/日志仍走 filePartSummary 纯摘要，防 localStorage 膨胀。
// ========================
const UPLOADS_DIR = path.join(__dirname, "data", "uploads");
const TEXT_FILE_EXTS = new Set([
  "txt", "md", "markdown", "csv", "json", "log", "py", "js", "mjs", "ts", "tsx", "jsx",
  "html", "htm", "css", "xml", "yaml", "yml", "ini", "conf", "cfg", "sh", "bash", "zsh",
  "java", "c", "h", "cpp", "hpp", "go", "rs", "sql", "toml", "env", "properties", "rst",
  "tex", "vue", "svelte", "dockerfile", "gradle", "lock"
]);
function isTextFilePart(fileObj) {
  const f = fileObj && typeof fileObj === "object" ? fileObj : {};
  const m = String(f.name || "").match(/\.([a-zA-Z0-9]{1,12})$/);
  const ext = m ? m[1].toLowerCase() : "";
  if (TEXT_FILE_EXTS.has(ext)) return true;
  const mt = String(f.mime || "").toLowerCase();
  return mt.startsWith("text/") ||
    mt === "application/json" || mt === "application/xml" ||
    mt === "application/javascript" || mt === "application/x-javascript" ||
    mt === "application/yaml" || mt === "application/x-yaml";
}
// 1008-20：文档类文件（PDF/Word docx）——正文走上传时提取的 <原文件>.txt 缓存，模型可见内容
function isDocFilePart(fileObj) {
  const f = fileObj && typeof fileObj === "object" ? fileObj : {};
  const m = String(f.name || "").match(/\.([a-zA-Z0-9]{1,12})$/);
  const ext = m ? m[1].toLowerCase() : "";
  if (ext === "pdf" || ext === "docx") return true;
  const mt = String(f.mime || "").toLowerCase();
  return mt === "application/pdf" || mt.indexOf("wordprocessingml") >= 0;
}
// 读文档正文缓存（<原文件>.txt，上传时由 /v1/upload-file 生成；旧文件/解析失败无缓存返回 null）
function readDocCacheFile(fileObj) {
  const f = fileObj && typeof fileObj === "object" ? fileObj : {};
  const url = String(f.url || "");
  const m = url.match(/\/uploads\/([^/?#]+)/);
  if (!m) return null;
  let name;
  try { name = decodeURIComponent(m[1]); } catch (e) { name = m[1]; }
  const fp = path.join(UPLOADS_DIR, path.basename(name)) + ".txt";
  try {
    const s = fs.readFileSync(fp, "utf8");
    return s || null;
  } catch (e) { return null; }
}
// 从 /uploads/<file> URL 读取本地文件正文（同步，只读前 maxLen+1 字节，超长截断）。失败返回 null。
function readUploadedFileContent(fileObj, maxLen) {
  maxLen = maxLen || 10000;
  const f = fileObj && typeof fileObj === "object" ? fileObj : {};
  const url = String(f.url || "");
  const m = url.match(/\/uploads\/([^/?#]+)/);
  if (!m) return null;
  let name;
  try { name = decodeURIComponent(m[1]); } catch (e) { name = m[1]; }
  const fp = path.join(UPLOADS_DIR, path.basename(name));
  try {
    const fd = fs.openSync(fp, "r");
    let s = "";
    try {
      const buf = Buffer.alloc(maxLen + 1);
      const n = fs.readSync(fd, buf, 0, maxLen + 1, 0);
      if (n > 0) s = buf.toString("utf8", 0, n);
    } finally { fs.closeSync(fd); }
    if (s.length > maxLen) s = s.slice(0, maxLen) + "\n…(内容过长已截断)";
    return s;
  } catch (e) { return null; }
}
// 文件 part -> LLM 文本：可读文本注入正文；必需正文缺失时显式告知，不再静默降级为摘要。
function filePartTextForLLM(part) {
  const summary = filePartSummary(part);
  const f = part && typeof part === "object" && part.file ? part.file : null;
  if (!f) return summary;
  if (!isTextFilePart(f) && !isDocFilePart(f)) return summary;
  if (isTextFilePart(f)) {
    const content = readUploadedFileContent(f);
    if (content === null || !content.trim()) return summary + "\n【正文读取失败：当前只有文件元信息，未读取到正文；不要声称已阅读文件全文。】";
    return summary + "\n【文件内容】\n" + content;
  }
  // 上传阶段应已提取 PDF/DOCX 正文；旧附件或缓存丢失时显式标注，绝不静默伪装成已读取全文。
  const docText = readDocCacheFile(f);
  if (docText && docText.trim()) return summary + "\n【文件内容】\n" + docText;
  return summary + "\n【正文读取失败：当前只有文件元信息，未读取到正文；不要声称已阅读文件全文。】";
}

function getTextFromContentPart(part) {
  if (typeof part === "string") return part;
  if (!part || typeof part !== "object") return "";
  const type = typeof part.type === "string" ? part.type.toLowerCase() : "";
  if (type === "text" || type === "input_text") return part.text || part.content || "";
  if (typeof part.text === "string") return part.text;
  return "";
}

// 从 assistant 消息提取思考链文本：依次找 reasoning_content/reasoning/thinking 字段
// （字符串或分片数组），再找 content 里的 think/reason 类型分片；取第一个非空来源
function extractAssistantThinking(message) {
  if (!message || typeof message !== "object") return "";
  const direct = [message.reasoning_content, message.reasoning, message.thinking];
  for (const v of direct) {
    if (typeof v === "string" && v.trim()) return v.trim();
    if (Array.isArray(v)) {
      const s = v.map(p => (typeof p === "string" ? p : (p && (p.text || p.content)) || "")).filter(Boolean).join("\n").trim();
      if (s) return s;
    }
  }
  if (Array.isArray(message.content)) {
    const parts = message.content.filter(p => p && typeof p === "object" && typeof p.type === "string" && (p.type.toLowerCase().includes("think") || p.type.toLowerCase().includes("reason")));
    const s = parts.map(p => p.text || p.content || "").filter(Boolean).join("\n").trim();
    if (s) return s;
  }
  return "";
}

// 任意 content 形态（字符串/多模态数组/null）→ 纯文本：文本分片取文本、图片→[图片]、
// 文件→元信息摘要、其他→[非文本内容]。全文件最常用的内容归一函数，时间线/日志/扣住等都靠它
function normalizeContentToText(content) {
  if (typeof content === "string") return content;
  if (content == null) return "";

  if (Array.isArray(content)) {
    const parts = content
      .map(part => {
        const text = getTextFromContentPart(part).trim();
        if (text) return text;
        if (isImageContentPart(part)) return "[图片]";
        if (isFileContentPart(part)) return filePartSummary(part);
        return "";
      })
      .filter(Boolean);
    return parts.join("\n");
  }

  if (isImageContentPart(content)) return "[图片]";
  if (isFileContentPart(content)) return filePartSummary(content);
  return "[非文本内容]";
}

// 截掉 Kelivo 客户端 system prompt 自带的「## search_web 工具使用说明」及之后内容
// （第三方 App 注入的宣传段，与本项目人设无关，不进时间线/不进模型）
function stripKelivoSystemBloat(text) {
  const marker = '## search_web 工具使用说明';
  const idx = text.indexOf(marker);
  if (idx === -1) return text;
  return text.substring(0, idx).trimEnd();
}

// 时间线落盘前的消息归一：content 转纯文本；system 额外剥 Kelivo 自带说明段
function normalizeMessageForTimeline(msg) {
  const raw = normalizeContentToText(msg.content);
  const cleaned = msg.role === 'system' ? stripKelivoSystemBloat(raw) : raw;
  return { ...msg, content: cleaned };
}


/* [位置:server.js·getTimelineKeepLetterIds / isAssistantTimelineDiaryMsg / formatTimelineDiaryForLLM] [时间线日记移出模型上下文、仅保留信封] [按 diary.json mtime 缓存未隐藏且未 context_hidden 的信封（kind=letter）id 集合；发给模型前将本会话时间线里的普通日记（role=assistant 且 kind=diary 或历史 [DIARY] 块）直接过滤出上下文，仅信封保留在上下文并补带 id；不动跨窗口 Earlier Days 与 developer 通知] [注释时间 2026-12-01] */
const _TIMELINE_DIARY_WRAP_RE = /^\s*(?:（(?:\d{4}-\d{2}-\d{2} \d{2}:\d{2}\s+)?diary(?:\s*·\s*id:\s*\d+)?）\s*)?\[DIARY\]/i;
let _diaryLetterKeepCache = { mtimeMs: -1, ids: new Set() };
function getTimelineKeepLetterIds() {
  try {
    const p = diaryStore.storePath(__dirname);
    const st = fs.statSync(p);
    if (st.mtimeMs === _diaryLetterKeepCache.mtimeMs) return _diaryLetterKeepCache.ids;
    const entries = diaryStore.listEntries(__dirname);
    const ids = new Set();
    for (const e of entries) {
      if (e && e.kind === "letter" && e.hidden !== true && e.context_hidden !== true) ids.add(String(e.id));
    }
    _diaryLetterKeepCache = { mtimeMs: st.mtimeMs, ids };
    return ids;
  } catch (e) {
    return _diaryLetterKeepCache.ids;
  }
}

function isAssistantTimelineDiaryMsg(msg) {
  if (!msg || msg.role !== "assistant") return false;
  if (msg.kind === "diary") return true;
  if (typeof msg.content === "string" && _TIMELINE_DIARY_WRAP_RE.test(msg.content)) return true;
  return false;
}

function formatTimelineDiaryForLLM(msg) {
  if (!isAssistantTimelineDiaryMsg(msg)) return msg;
  if (msg.diary_id == null) return null;
  const idStr = String(msg.diary_id);
  if (!getTimelineKeepLetterIds().has(idStr)) return null;
  if (typeof msg.content !== "string" || !msg.content) return msg;
  const firstLine = msg.content.split("\n")[0] || "";
  if (/\bid:\s*\d+/i.test(firstLine)) return msg;
  if (/^\s*（(\d{4}-\d{2}-\d{2} \d{2}:\d{2}) diary）/.test(msg.content)) {
    return { ...msg, content: msg.content.replace(/^(\s*（\d{4}-\d{2}-\d{2} \d{2}:\d{2} diary）)/, (m) => m.slice(0, -1) + " · id:" + idStr + "）") };
  }
  return { ...msg, content: "（diary · id:" + idStr + "）\n" + msg.content };
}

// 消息 → LLM 可用形态（发模型前的统一入口）：system 清洗、文件 part 转文本（文本类注入正文，
// 见「文件内容注入」节）、多模态数组透传/转文本、空内容返回 null 由调用方丢弃
function prepareMessageForLLM(msg) {
  if (msg.role === "assistant" && msg.tool_calls) return msg;
  if (msg.role === "tool") return msg;
  if (msg.role === "system") {
    // 系统时间不再追加到 system prompt，改为动态注入到最后一条 user 之后（方案A）
    let content = stripKelivoSystemBloat(normalizeContentToText(msg.content));
    return { ...msg, content };
  }
  if (isAssistantTimelineDiaryMsg(msg)) {
    const formatted = formatTimelineDiaryForLLM(msg);
    if (!formatted) return null;
    msg = formatted;
  }
  if (typeof msg.content === "string") return msg;

  if (Array.isArray(msg.content)) {
    // 2026-09-10：文件 part 上游模型不解析（可能拒收未知结构），转文本摘要；图片 part 原样透传。
    // 2026-09-10 方案A：文本类文件把正文读进上下文（readUploadedFileContent），AI 真正可见文件内容；
    // 非文本附件保持元信息摘要；文本/PDF/DOCX 正文缺失时注入明确警告，避免误称已读全文；图片 part 原样透传。
    if (!msg.content.some(isFileContentPart)) return msg;
    return { ...msg, content: msg.content.map(function (p) {
      if (isFileContentPart(p)) return { type: "text", text: filePartTextForLLM(p) };
      return p;
    }) };
  }

  const textContent = normalizeContentToText(msg.content);
  if (!textContent) return null;
  return { ...msg, content: textContent };
}

// 单条消息的日志摘要（只记角色/形态/字数/分片数，内容不进 pm2 日志）
function summarizeMessageForLog(msg) {
  const parts = Array.isArray(msg?.content) ? msg.content : [msg?.content];
  const textChars = parts.reduce((sum, part) => sum + getTextFromContentPart(part).length, 0);
  return {
    role: msg?.role || "",
    content_type: Array.isArray(msg?.content) ? "multimodal" : typeof msg?.content,
    text_chars: textChars || normalizeContentToText(msg?.content).length,
    image_parts: parts.filter(isImageContentPart).length,
    file_parts: parts.filter(isFileContentPart).length,
    tool_calls: Array.isArray(msg?.tool_calls) ? msg.tool_calls.length : 0
  };
}

function summarizeMessagesForLog(messages = []) {
  const list = Array.isArray(messages) ? messages : [];
  const roles = {};
  let imageParts = 0;
  let fileParts = 0;
  let textChars = 0;
  for (const msg of list) {
    const item = summarizeMessageForLog(msg);
    roles[item.role] = (roles[item.role] || 0) + 1;
    imageParts += item.image_parts;
    fileParts += item.file_parts;
    textChars += item.text_chars;
  }
  return { total: list.length, roles, text_chars: textChars, image_parts: imageParts, file_parts: fileParts };
}

// ========================
// Streaming tag filter helper
// 上游（如 DeepSeek）会把 <memory>/<pin> 拆成 <、memory、> 等多个 SSE 事件，
// 字节层找不到完整标签，必须在 content 文本层做带缓冲的过滤。
// ========================
// 与唤醒调度器（lib/wake-scheduler.js，2026-09-15 起同在 gateway 进程内）共用同一份
// wake_schedule.json（v2 多会话 per-session 槽位）：读写已收口到 lib/wake-schedule.js
// （文件锁 + 锁内重读合并 + 损坏拒写），调度器以 20s 轻量轮询文件指纹感知变化后重挂定时器
// （原 wake-up 独立进程轮询，进程已退役）。批注 2026-09-13（审查 D3）。
const wakeSchedule = require("./lib/wake-schedule");
function saveWakeSchedule(nextWakeAtIso, sessionId, options) {
  return wakeSchedule.saveSlot(nextWakeAtIso, sessionId, options);
}

// 对话侧 <wake> 闹钟标签：AI 在对话里设置闹钟（日期时间或分钟）；标签不显示给用户。
// 返回剥离标签后的文本；同时把闹钟写入 wake_schedule.json（唤醒调度器轮询感知后挂定时器）。
// 2026-09-26：支持尾部 keep=true —— 该闹钟不受「用户中途发言即作废」影响（落 keep 字段）。
function parseWakeTagAndSchedule(text, sessionId) {
  // 2026-10-25 代码块保护：反引号/代码块内的 <wake> 只算展示不设闹钟（与 tag-parser.codeMask 同源判定）
  const cm = require("./lib/tag-parser").codeMask(text);
  /* [位置:server.js·parseWakeTagAndSchedule 子会话] [子会话只剥 <wake> 不排闹钟] [2026-11-01 审查：子会话回复若正文提到 <wake> 会真给子会话定闹钟（显式闹钟能叫醒未锁定会话，白跑一轮模型）；子会话不需要唤醒，剥掉标签即可，不落调度] [注释时间 2026-11-01] */
  if (/^s_sub_/.test(String(sessionId || ""))) return cm.restore(String(cm.text || "").replace(/<wake>[\s\S]*?<\/wake>/gi, "").trim());

  const cleaned = String(cm.text || "").replace(/<wake>[\s\S]*?<\/wake>/gi, "").trim();
  const m = String(cm.text || "").match(/<wake>([\s\S]*?)<\/wake>/i);
  if (!m) return cm.restore(cleaned);
  const target = parseWakeTarget(cm.restore(m[1]), TIME_ZONE);
  if (!target) {
    console.log("[wake] <wake> 内容无效（忽略）:", m[1]);
    return cm.restore(cleaned);
  }
  const nextWakeAt = target.at || new Date(Date.now() + target.minutes * 60 * 1000);
  if (nextWakeAt.getTime() <= Date.now()) {
    console.log("[wake] <wake> 时间已过（忽略）:", m[1]);
    return cm.restore(cleaned);
  }
  try {
    saveWakeSchedule(nextWakeAt.toISOString(), sessionId, { keep: !!target.keep });
    console.log(`[wake] 对话设置闹钟：${formatDateTimeInTimeZone(nextWakeAt, TIME_ZONE)}（${nextWakeAt.toISOString()}，会话 ${sessionId || "default"}${target.keep ? "，keep=true 不受用户发言影响" : ""}）`);
  } catch (err) {
    console.warn("[wake] 保存闹钟失败:", err.message);
  }
  return cm.restore(cleaned);
}


function createContentTagFilter() {
  /* [位置:server.js·createContentTagFilter] [流式标签过滤改成注册表驱动] [10-28 第6项：原来这里是手写前缀状态机（标签名写死、不认代码块/表格）；现在实现在 lib/tag-stream.js——每来一段增量就在全文上用与收尾相同的 strip（workspace/phone-tags.js）算该显示的字，只发新增的一截，写了一半的标签/没收尾的整段标签/没配对的反引号/疑似表格先扣着。接口不变：push(delta, emit) / flush。旧实现见 git 历史] [注释时间 2026-10-28] */
  return require("./lib/tag-stream").createTagStreamFilter();
}

// ========================
// 读取 timeline
// ========================
// 时间线读缓存：按 mtime/size 指纹失效。返回的永远是深拷贝（structuredClone），
// 调用方（appendMessages/appendRequestMessages/历史接口等）原地增删改的是克隆，
// 绝不污染缓存里的共享数组，避免跨请求/跨异步共享可变引用导致串扰。
// 任何 saveTimeline 都会改动文件 mtime/size → 指纹变化 → 下次自动重读，无需显式失效。
// 时间线核心读写与守卫：2026-12-02 批 7b 拆到 lib/timeline.js
const {
  loadTimeline,
  saveTimeline,
  isSessionTombstoned,
  markSessionDeleted,
  extractTimestampWithMemory,
  isSpecialEvent,
  isRealMessageForTimeline,
  buildTimeline,
  appendMessages,
  appendMessage,
  patchMessage,
  diaryBodyOnly,
  syncDiaryTimelineMessages,
  tailHasReply,
  appendRequestMessages,
  handleSnapshotAfterTailCut,
  appendSpecialEvent,
} = require("./lib/timeline").createTimeline({
  baseDir: __dirname,
  timelineFileFor,
  guardTimelineCopy,
  contextReplacements,
  normalizeContentToText,
  normalizeMessageForTimeline,
  isImageContentPart,
  sseNotify,
  resolveSessionSystemPrompt,
  sessionPromptBackupId,
  unarchiveSession,
  sendPushNotification: (...args) => sendPushNotification(...args),
  enableMemLog: true,
});

// 启动时间线守护巡检（原 273-274 行，下移至 createTimeline 之后以确保 isSessionTombstoned 与 TIMELINE_DIR_NAME 均已就绪）
setInterval(scanTimelineGuard, TIMELINE_GUARD_SCAN_MS).unref();
scanTimelineGuard(); // 启动兜底先扫一次

function atomicWriteFileSync(file, content) {
  const tmp = file + "." + process.pid + "." + Date.now() + ".tmp";
  try {
    // 2026-09-22 审查 M3：rename 前补 fsync——否则数据可能仍在页缓存，掉电/断电后
    // rename 已生效但内容截断（.env、时间线、墓碑等关键小文件都走这里）
    const fd = fs.openSync(tmp, "w");
    try { fs.writeFileSync(fd, content); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file);
  } finally {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (e) { console.warn('[server.js:1049] cleanup failed:', e.message); }
  }
}


// 剥离内部标签（用于把客户端清洗版和时间线原始版互相匹配）
// 剥离模型抄进正文的「工具回声」块【工具 · NAME】{.../[...]/(...)}：
// 权威工具结果由 toolHistory(tools 字段) 与「【工具调用记录】」承担，模型重复抄写会造成冗余/刷屏，故服务端删除。
// 与前端 extractToolEchoBlocks 同判据（标签后紧跟 { [ （ 才当作工具结果块）。
function stripToolEchoBlocks(content) {
  const s = String(content || "");
  if (s.indexOf("【工具") < 0) return s;
  const re = /【工具\s*[·．.]?\s*[^】\n]+】/g;
  let rebuilt = "", last = 0, m, found = false;
  while ((m = re.exec(s)) !== null) {
    const after = s.slice(re.lastIndex);
    if (!/^\s*\n?\s*[{\[（]/.test(after)) continue;
    const restAfter = s.slice(re.lastIndex);
    const nextTool = restAfter.search(/【工具\s*[·．.]?\s*[^】\n]+】/);
    const sep = restAfter.search(/\n\s*---\s*\n/);
    let end = restAfter.length;
    if (nextTool >= 0) end = Math.min(end, nextTool);
    if (sep >= 0) end = Math.min(end, sep);
    rebuilt += s.slice(last, m.index);   // 去掉该工具回声块
    last = re.lastIndex + end;
    re.lastIndex = last;
    found = true;
  }
  if (!found) return s;
  rebuilt += s.slice(last);
  return rebuilt.replace(/\n{3,}/g, "\n\n");
}

function stripPosition(messages) {
  // 只保留消息正文，剥离内部排序与时间字段（position/time 等内部字段不外泄给上游/前端）
  return messages.map(({ position, time, ...rest }) => rest);
}

let wakeUpLastHeartbeat = null;
let lastLLMMessages = null;
let lastLLMCaptureTime = null;
// 供拆到 routes/chat.js 的 /v1/chat/completions 回写「当前请求上下文」捕获，
// 保持与 server.js 内的 lastLLMMessages/lastLLMCaptureTime 同一引用(管理台 /admin/logs/context 读取)。
// 1021：捕获落盘（data/last_llm_context.json），网关重启后「当前请求上下文」不再是空的。异步写，失败不影响聊天。
const LAST_LLM_FILE = path.join(__dirname, "data", "last_llm_context.json");
try {
  const _j = JSON.parse(fs.readFileSync(LAST_LLM_FILE, "utf8"));
  if (_j && Array.isArray(_j.messages)) { lastLLMMessages = _j.messages; lastLLMCaptureTime = _j.captureTime || null; }
} catch (e) { /* 没有就算了 */ }
// 1021：按会话各存一份最近一次真正发出去的请求（小手机「当前请求上下文」只看当前会话，不看全局最后一次）。
// 一个会话一个文件，覆盖写；会话 id 只取安全字符，避免路径穿越。
const LAST_LLM_BY_SESSION_DIR = path.join(__dirname, "data", "last_llm_by_session");
function lastLLMSessionFile(sessionId) {
  const sid = String(sessionId || "").trim();
  if (!sid || !/^[A-Za-z0-9_.-]{1,80}$/.test(sid) || sid === "." || sid === "..") return null;
  return path.join(LAST_LLM_BY_SESSION_DIR, sid + ".json");
}
function readLastLLMOfSession(sessionId) {
  const f = lastLLMSessionFile(sessionId);
  if (!f) return null;
  try {
    const j = JSON.parse(fs.readFileSync(f, "utf8"));
    return j && Array.isArray(j.messages) ? j : null;
  } catch (e) { return null; }
}
/* [位置:server.js·setLastLLMCapture tools] [会话存档带上实际发出的工具定义] [10-29 #46：上游实报 token 含工具定义，页面「工具定义」行却一直是空的——真正发的 tools 只在工具循环内部（快照 v2 的 tools 自 1026 解冻后恒为 null）；加第 4 可选参数带出来，只写会话存档文件（全局 last_llm_context.json 不写，管理台全局分支不用 tools，省体积）；/admin/logs/context 优先读这里、回落快照] [注释时间 2026-10-29] */
function setLastLLMCapture(messages, time, sessionId, tools) {
  lastLLMMessages = messages;
  lastLLMCaptureTime = time;
  try {
    fs.writeFile(LAST_LLM_FILE, JSON.stringify({ messages: messages, captureTime: time }), function (e) { if (e) console.warn("[last-llm-context] 落盘失败:", e.message); });
  } catch (e) { /* ignore */ }
  const sf = lastLLMSessionFile(sessionId);
  if (sf) {
    try {
      fs.mkdirSync(LAST_LLM_BY_SESSION_DIR, { recursive: true });
      fs.writeFile(sf, JSON.stringify({ session: String(sessionId), messages: messages, captureTime: time, tools: (Array.isArray(tools) && tools.length) ? tools : undefined }), function (e) { if (e) console.warn("[last-llm-context] 会话落盘失败:", e.message); });
    } catch (e) { /* ignore */ }
  }
}

// ========================
// 网易云环境（网易云 MCP 会话管理）
// ========================
const ENV_FILE = ".env";
const PREFERRED_ENV_ORDER = [
  "TARGET_API_URL",
  "TARGET_API_KEY",
  "GATEWAY_API_KEY",
  "MODEL_NAME",
  "BARK_KEY",
  "CUSTOM_ICON_URL",
  "ALLOW_PUBLIC_API",
  "PUSH_PROVIDER",
  "DIARY_ENABLED",
  "DIARY_DIR",
  "REQUEST_BODY_LIMIT_MB",
  "DAY_WAKE_AFTER_MINUTES",
  "NIGHT_WAKE_AFTER_MINUTES",
  "DAY_CHECK_INTERVAL_MINUTES",
  "NIGHT_CHECK_INTERVAL_MINUTES",
  "WAKE_DAY_START_HOUR",
  "WAKE_DAY_END_HOUR",
  "WEATHER_ENABLED",
  "WEATHER_LOCATION_NAME",
  "WEATHER_LAT",
  "WEATHER_LON",
  "WEATHER_UNITS",
  "PORT",
  "GATEWAY_BASE_URL",
  "TIME_ZONE",
  "RESTART_COMMAND",
  "ADMIN_USER",
  "ADMIN_PASSWORD"
];

// 网易云会话/账号辅助（2026-11-03 server.js 拆分批 3：原 1959-2020 行拆到 lib/netease-session.js，路由与告警扫描共用）
const { NETEASE_SESSION_FILE, readNetEaseEnv, readNeteaseSession, writeNeteaseSession, fetchNeteaseAccount } = require("./lib/netease-session");

// 请求是否期望 JSON 响应（Content-Type 或 Accept 含 application/json）
function wantsJsonResponse(req) {
  const contentType = req.headers["content-type"] || "";
  const accept = req.headers.accept || "";
  return contentType.includes("application/json") || accept.includes("application/json");
}

// 2026-10-29 修复（审查 P1）：把取值解析与写入侧 serializeEnvValue 对齐，并遵循 dotenv 17.4.2 的实际规则。
// 原实现是 `trimmed.slice(eqIndex + 1).trim()`——**不认任何引号**，而写侧（见下方 serializeEnvValue）
// 对含 `#` 或首尾空白的值会加引号包裹，于是：
//   写侧把口令 p#x 落盘为 'p#x' → 这里读回的是**带引号的** 'p#x'（长度都变了）→
//   下次保存以它为基底再包一层 → 值逐轮畸变，最终表现是「口令没改却突然登不进 / 上游 key 莫名失效」。
// dotenv 规则（与 serializeEnvValue 上方注释同源，实测核对）：
//   单引号包裹 → 原样保留，不做任何还原；
//   双引号包裹 → 只还原 \n 与 \r（不还原 \" 与 \\）；
//   无引号     → 第一个 # 之后视为行内注释并截断，再 trim。
// 兼容性：现有 .env 中若无 quoted 值、也无未加引号的 `#`，行为与改动前逐字一致。
function parseEnvValue(raw) {
  const v = String(raw == null ? "" : raw).trim();
  if (v.length >= 2 && v[0] === "'" && v[v.length - 1] === "'") return v.slice(1, -1);
  if (v.length >= 2 && v[0] === '"' && v[v.length - 1] === '"') {
    return v.slice(1, -1).replace(/\\n/g, "\n").replace(/\\r/g, "\r");
  }
  const hashIdx = v.indexOf("#");
  return (hashIdx >= 0 ? v.slice(0, hashIdx) : v).trim();
}

// 解析 .env 文件为键值对象（忽略空行与 # 注释行）
function loadEnvFileObject() {
  const result = {};
  try {
    const envContent = fs.readFileSync(ENV_FILE, "utf-8");
    for (const line of envContent.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eqIndex = trimmed.indexOf("=");
      if (eqIndex <= 0) continue;
      const key = trimmed.slice(0, eqIndex).trim();
      const value = trimmed.slice(eqIndex + 1).trim();
      result[key] = parseEnvValue(value);
    }
  } catch (e) { console.error('[server.js:1859]', e.message || e); }
  return result;
}

// 启动时把 .env 读进内存一次，readEnvValue 之后只读缓存，避免每次调用都读盘。
// 任何写路径（/admin/save、改密码等）都会经过 writeEnvUpdates，写完后刷新该缓存。
let cachedEnv = loadEnvFileObject();

function serializeEnvValue(value) {
  const raw = String(value ?? "");
  // 2026-09-22 审查 M4：原实现只把换行转成 \n——含 `#` 的值写入 .env 后会被 dotenv 当**行内注释截断**
  // （如口令 p@ss#word 读回只剩 p@ss），首尾空白也会被 trim 掉。
  // 实测 dotenv 17.4.2 规则：解析时**只还原 `\n`/`\r`，不还原 `\"` 与 `\\`**——所以「转义引号」无效，
  // 唯一安全做法是加引号包裹。包裹策略：
  //   ① 值不含单引号 → 用**单引号**包裹（dotenv 对单引号值不做任何还原，值可原样保留，含双引号也安全）；
  //   ② 否则值不含双引号 → 用双引号包裹；
  //   ③ 两者都含（或含换行）→ 无法安全包裹，按原样写入并告警。
  // 其余情况保持原路径，行为与改动前逐字一致（含换行的值仍写为字面 \n，不改其语义）。
  const needQuote = raw.indexOf("#") !== -1 || /^\s|\s$/.test(raw);
  if (needQuote) {
    const hasNl = raw.indexOf("\n") !== -1 || raw.indexOf("\r") !== -1;
    if (!hasNl) {
      if (raw.indexOf("'") === -1) return "'" + raw + "'";
      if (raw.indexOf('"') === -1) return '"' + raw + '"';
    }
    console.warn("[env] 配置值含 # / 首尾空白，且同时含引号或换行，无法安全加引号包裹，按原样写入（回读可能被截断）");
  }
  return raw.replace(/\r?\n/g, "\\n");
}

// serialize .env read-merge-write to avoid concurrent /admin/save overwrite
let envWriteChain = Promise.resolve();
function writeEnvUpdates(updates) {
  const task = async () => {
    const merged = { ...loadEnvFileObject(), ...updates };
    const orderedKeys = [
      ...PREFERRED_ENV_ORDER.filter(key => Object.prototype.hasOwnProperty.call(merged, key)),
      ...Object.keys(merged)
        .filter(key => !PREFERRED_ENV_ORDER.includes(key))
        .sort()
    ];
    const lines = orderedKeys.map(key => `${key}=${serializeEnvValue(merged[key])}`);
    atomicWriteFileSync(ENV_FILE, lines.join("\n") + "\n");
    // 2026-09-22 审查 M3：原子写经临时文件 rename，权限随 umask（实测线上 .env 为 0644，
    // 任何本地用户可读全部密钥）。.env 强制 0600。
    try { fs.chmodSync(ENV_FILE, 0o600); } catch (e) { console.warn("[env] chmod 0600 失败:", e.message); }
    cachedEnv = { ...merged };
    // 2026-09-21 审查 H8：同步 process.env，否则 isAuthorized/validSessionToken 仍读旧值，
    // 管理台改完口令出现「新口令登不进、旧口令照样能进」直到 pm2 restart
    for (const key of Object.keys(updates)) {
      const v = updates[key];
      if (v === undefined || v === null) delete process.env[key];
      else process.env[key] = String(v);
    }
  };
  envWriteChain = envWriteChain.then(task, task);
  return envWriteChain;
}

function readRestartCommand() {
  return readEnvValue("RESTART_COMMAND") || DEFAULT_RESTART_COMMAND;
}

// ========================
// 安全：放行 /admin，其他仅本地/局域网
// ========================
app.addHook("onRequest", (req, reply, done) => {
  if (req.url.startsWith("/admin") || req.url.startsWith("/w/") || req.url.startsWith("/ws/")) return done();
  // 内部接口：若配置了 INTERNAL_API_KEY 则必须携带
  const isInternalPath = req.url.startsWith("/internal/");
  if (isInternalPath) {
    const internalKey = readEnvValue("INTERNAL_API_KEY");
    // 2026-09-21 审查 H6：fail-closed——未配置 INTERNAL_API_KEY 时直接拒绝（原为放行落到网络判断）
    if (!internalKey) {
      reply.code(403).send({ error: "INTERNAL_API_KEY 未配置，内部接口已封锁" });
      return;
    }
    const supplied = String(req.headers["x-internal-key"] || "").trim();
    if (supplied !== internalKey) {
      reply.code(401).send({ error: "Invalid internal key" });
      return;
    }
    return done();
  }
  // 批注 2026-07-15：公网部署常经过反代，真实公网请求可能在 Node 侧显示为 127/10 网段；
  // 所以 ALLOW_PUBLIC_API=true 后必须先验 /v1 的网关 key，避免被云平台内网 IP 绕过。
  if (publicApiEnabled() && req.url.startsWith("/v1/")) {
    const configuredKey = readEnvValue("GATEWAY_API_KEY");
    if (!configuredKey) {
      reply.code(401).send({ error: "公网 /v1 已开启，但 GATEWAY_API_KEY 未配置" });
      return;
    }
    const auth = String(req.headers.authorization || "");
    const bearer = auth.match(/^Bearer\s+(.+)$/i)?.[1]?.trim() || "";
    const headerKey = String(req.headers["x-gateway-api-key"] || req.headers["x-api-key"] || "").trim();
    if (bearer === configuredKey || headerKey === configuredKey) return done();
    // 批注 2026-08-29：多浏览器/跨设备同步。聊天页登录后夹带 admin_session cookie，
    // 登录本身就用管理员账号密码校验（与 GATEWAY key 同等级或更强），
    // 所以允许"已登录会话"访问 /v1/*（读历史 + 发消息），
    // 避免每个浏览器都要在 localStorage 里单独存一份 GATEWAY key。
    try {
      const cookies = parseCookies(req.headers.cookie);
      if (cookies.admin_session && validSessionToken(cookies.admin_session)) return done();
    } catch (e) { console.error('[server.js:1962]', e.message || e); }
    // 批注 2026-07-30：Kelivo 可能在模型探测或旧预设里继续带错 key；
    // 只记路径和 header 类型，帮助排查缓存/重复请求，绝不把任意密钥写入日志。
    console.warn(JSON.stringify({
      event: "gateway_auth_rejected",
      path: req.url.split("?")[0],
      auth_source: bearer ? "bearer" : headerKey ? "x-api-key" : "missing"
    }));
    reply.code(401).send({ error: "Gateway API Key 无效或缺失" });
    return;
  }
  // 客户端真实 IP：只有直连来源是可信内网（本机/内网）时才信任 nginx 转发的
  // X-Real-IP / X-Forwarded-For，避免公网直连时伪造转发头绕过内网判断。
  const rawIp = req.ip || req.connection.remoteAddress || "";
  // Node 双栈环境下 IPv4 常被映射为 ::ffff:x.x.x.x，先归一化再判断
  const directIp = String(rawIp).replace(/^::ffff:/i, "");
  const isLocalPeer = directIp === "127.0.0.1" || directIp === "::1" || directIp === "localhost" || /^(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.)/.test(directIp);
  let ip = directIp;
  if (isLocalPeer) {
    // 2026-09-21 审查 H6：只信 X-Real-IP，弃用 X-Forwarded-For 末段兜底——
    // 链路上多一跳未改写 XFF 的代理时，攻击者自造 XFF 首段即可伪造可信 IP。
    // 线上 nginx 反代到 3000 的全部 location 均已设 X-Real-IP（2026-09-21 核实）。
    const realIp = String(req.headers["x-real-ip"] || "").trim();
    if (realIp) {
      ip = String(realIp).replace(/^::ffff:/i, "");
    }
  }
  // 1021：发送前来源白名单。只管会真的发上游的入口——不在白名单就当场拒绝，
  // 不进入上游、不消耗额度、不落消息。列表为空时完全不干预（默认行为）。
  if (req.url && req.url.split("?")[0] === "/v1/chat/completions") {
    const allow = readSendAllowlist();
    if (allow.length && !require("./lib/ip-allow").isAllowed(ip, allow)) {
      reply.code(403).send({ error: "CLIENT_IP_DENIED", message: "当前网络未被允许发送消息", client_ip: ip });
      return done();
    }
  }
  const isTrustedNetwork = ip === "127.0.0.1" || ip === "::1" || ip === "localhost" || /^(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.)/.test(ip);
  if (isTrustedNetwork) return done();
  reply.code(403).send("Forbidden");
});

// ========================
// Models
// ========================
// ---- 快照过期检测（1008-10：会话列表「重建快照」红点，纯只读）----
// 判定「快照冻结前缀与最新实际状态有变化」（新消息追加不算）：
//   format 旧格式快照（无 v3 content/snap_point）；edited 失效标记（编辑/状态机/压缩）；
//   system 当前系统提示 vs 快照。（1026 起 tools 不再冻进快照，不参与本检测）
// 1010-11 阶段4a改：注入块红点改为「内容指纹（token 序列）真变」判断。
// 与主聊天同源组装当前注入块（assembleInput + buildContextBlocks，与 /admin/cross-window-inject 预览同链），
// 供 snapshotStaleOf 与快照冻结的 fixed_blocks 逐块比对：当前内容以冻结内容为前缀（startsWith）
// = 冻结 token 仍是当前前缀 → 不红；冻结块被替换/修改/消失 → 红。
// 新日记追加在 diary 块末尾（或 cutoff 不注入）→ 前缀不变 → 不红。不再用源文件 mtime（碰一下/追加即误红）。
// 缓存：按 (会话, 源文件 mtime 签名) 短 TTL，避免会话列表逐会话重复读大文件。
const _injBlkCache = new Map(); // sessionId -> { sig, at, map }
function buildCurrentInjectBlocksFor(sessionId) {
  try {
    const sid = String(sessionId || "default").trim() || "default";
    let sig = "";
    // papers.json 一并计入（1031）：笔记本目录行来源，笔记一改就要用新数据算目录行集合（11-28 取消全局 pinned.json）
    const _srcFiles = ["memory_v2.json", "cross_inject_config.json", "diary.json", "memory_summary_cache.json", "context_compaction_marks.json", "papers.json"];
    for (const fn of _srcFiles) {
      try { sig += fs.statSync(path.join(__dirname, "data", fn)).mtimeMs + "|"; } catch (e) { sig += "0|"; }
    }
    try {
      const _ps = sessionCfg.readPinnedScope(sid);
      const _pp = require("./lib/preset-pinned");
      const _liveEn = _ps.scope ? _pp.resolveEnabled(__dirname, _ps.scope, _ps.enabled) : false;
      sig += (_ps.scope || "") + ":" + String(_liveEn) + ":" + (_ps.scope ? _pp.mtimeMs(__dirname, _ps.scope) : 0) + "|";
    } catch (e) { sig += "0|"; }
    try {
      const _nb = require("./lib/notebooks").resolveForSession(__dirname, sid);
      sig += _nb.id + ":" + require("./lib/notebooks").mtimeMs(__dirname, _nb.id) + "|";
    } catch (e) { sig += "0|"; }
    const _now = Date.now();
    const c = _injBlkCache.get(sid);
    if (c && c.sig === sig && _now - c.at < 4000 && c.map) return c.map;
    const input = ctxV2Shadow.assembleInput({
      baseDir: __dirname,
      sessionId: sid,
      llmMessages: [],
      loadTimeline: loadTimeline,
      normalizeContentToText: normalizeContentToText,
    });
    // 1018：日记/标星/笔记本按本会话冻结成员渲染（只读，不登记）——成员被改才会和快照不同；没成员的块不比
    let _cap = null;
    try { _cap = require("./lib/frozen-blocks").prepareInput(__dirname, sid, input, null, { loadTimeline: loadTimeline, starredLimit: sessionCfg.readStarredDialogLimit(sid) }); } catch (e) { _cap = null; }
    const built = buildContextBlocks(input);
    const map = { __frozenMembers: (_cap && _cap.store && _cap.store.members) || {} };
    for (const b of (built.blocks || [])) {
      if (b && b.key && !b.empty && typeof b.content === "string" && b.content) map[b.key] = b.content;
    }
    if (_injBlkCache.size > 30) _injBlkCache.clear();
    _injBlkCache.set(sid, { sig: sig, at: _now, map: map });
    return map;
  } catch (e) {
    return null;
  }
}
// 1031：笔记本目录「目录行集合」签名——只取目录行（文件夹行 fid｜路径｜摘要 / 文件行 id｜标题｜摘要），
// 做排序无关的集合比（排序已改按创建时间，编辑不挪行；稳妥起见仍不比顺序）。头部说明、「N 个文件夹、共 M 篇」
// 计数行、「更早的 X 篇」提示不参与——文件夹里加减笔记只动计数，按10-31 拍板不算目录变化、不提醒。
function _indexRowsSig(text) {
  const rows = [];
  for (const line of String(text || "").split("\n")) {
    const head = String(line.replace(/^[　\s]+/, "")).split("｜")[0] || "";
    if (line.indexOf("｜") >= 0 && /^(f\d+|\d+)$/.test(head)) rows.push(line.trim());
  }
  return rows.sort().join("\n");
}
async function snapshotStaleOf(sessionId) {
  try {
    const sv2 = require("./context/context-snapshot-v2");
    const snap = sv2.loadSnapshot(__dirname, sessionId);
    if (!snap) return { stale: false, reasons: [] };
    const reasons = [];
    if (!Array.isArray(snap.content) || !Number.isFinite(snap.snap_point)) reasons.push("format");
    if (sv2.isStale(__dirname, sessionId)) reasons.push("edited");
    // 1026：工具列表冻结已取消（不再冻进快照），tools 维度从快照过期检测移除——工具变化即时生效，不再要求重建快照
    try {
      const cur = (typeof resolveSessionSystemPrompt === "function") ? (resolveSessionSystemPrompt(sessionId) || "") : "";
      // 1008-13 修复：快照 system 是 {role,content} 对象，String 化恒为 "[object Object]" → 恒红误报；改为比 content
      if (String((snap.system && snap.system.content) || "") !== cur) reasons.push("system");
    } catch (e) { console.error('[server.js:2074]', e.message || e); }
    try {
      // 1018 跨窗口注入定稿：红点只看「会变的」——按块内容指纹逐块比对，哪块变了报哪块。
      //   会变：永久上下文（system_instructions）、core、long（人设见上方 system；
      //        状态机更新已自动重建，不需要提示）。
      //   建好即固定：日记 / 标星——只比有冻结成员的（以前日记块参与比对，AI 写篇日记就亮）。
      //   笔记本目录（1031 产品确定）：改比「目录行集合」，见下方 _indexRowsSig。
      //   置顶笔记（1102 产品确定）：不冻结、重建时按当前置顶重出，比块内容指纹（置顶/取消置顶会同时动目录行和本块）。
      //   结构：本会话勾选 vs 快照生成时的勾选（inject_meta.selected）；存量快照无记录时按「勾了且现在有内容
      //        但快照里没有 / 快照里有但没勾」推断。跨窗口注入总开关关闭时不提示（请求时已按开关过滤）。
      if (Array.isArray(snap.fixed_blocks) && sessionCfg.sessionCrossInjectOverride(sessionId) !== false) {
        const _fp = function (s) { return (typeof s === "string" && s) ? crypto.createHash("sha256").update(s).digest("hex").slice(0, 16) : ""; };
        const _frozenMap = {};
        for (const fb of snap.fixed_blocks) { if (fb && fb.key) _frozenMap[fb.key] = fb.content; }
        const _inj = sessionCfg.readInjectBlocks(sessionId);
        const _want = new Set(Array.isArray(_inj) ? _inj : sessionCfg.DEFAULT_INJECT_BLOCKS);
        const _curMap = buildCurrentInjectBlocksFor(sessionId) || {};
        const CHANGEABLE = ["system_instructions"];
        for (const k of CHANGEABLE) {
          if (!_want.has(k)) continue;
          if (_fp(_frozenMap[k]) !== _fp(_curMap[k])) reasons.push("block:" + k);
        }
        // 固定块：只比有冻结成员的（成员内容被手动修改/删除才会不同；新写的进不来，不会误报）
        const _mem = _curMap.__frozenMembers || {};
        for (const k of ["conversation_continuity", "starred_dialog"]) {
          if (!Object.prototype.hasOwnProperty.call(_mem, k) || !_want.has(k)) continue;
          if (_fp(_frozenMap[k]) !== _fp(_curMap[k])) reasons.push("block:" + k);
        }
        /* [位置:server.js·snapshotStaleOf notebook] [合并笔记本目录与置顶笔记红点比对，下线记忆池关键词] [2026-11-28] [注释时间 2026-11-28] */
        if (_want.has("notebook")) {
          if (_fp(_indexRowsSig(_frozenMap.notebook_index || "")) !== _fp(_indexRowsSig(_curMap.notebook_index || ""))) {
            reasons.push("block:notebook_index");
          }
          if (_fp(_frozenMap.pinned_notes || "") !== _fp(_curMap.pinned_notes || "")) {
            reasons.push("block:pinned_notes");
          }
        }
        // 结构：只看会产出注入块的键（state_machine 走替换通道、recent_dialog 是建会话时的一次性动作）
        const STRUCT_KEYS = ["conversation_continuity", "starred_dialog", "notebook", "state_inherit"];
        const _sel = (snap.inject_meta && Array.isArray(snap.inject_meta.selected)) ? new Set(sessionCfg.normalizeInjectBlocks(snap.inject_meta.selected) || snap.inject_meta.selected) : null;
        let _structChanged = false;
        for (const k of STRUCT_KEYS) {
          const nowOn = _want.has(k);
          if (_sel) { if (nowOn !== _sel.has(k)) { _structChanged = true; break; } continue; }
          if (k === "state_inherit") continue;   // 存量快照无从推断，不报
          const inSnap = k === "notebook"
            ? ((typeof _frozenMap.notebook_index === "string" && !!_frozenMap.notebook_index) || (typeof _frozenMap.pinned_notes === "string" && !!_frozenMap.pinned_notes))
            : (typeof _frozenMap[k] === "string" && !!_frozenMap[k]);
          const hasNow = k === "notebook"
            ? ((typeof _curMap.notebook_index === "string" && !!_curMap.notebook_index) || (typeof _curMap.pinned_notes === "string" && !!_curMap.pinned_notes))
            : (typeof _curMap[k] === "string" && !!_curMap[k]);
          if ((nowOn && !inSnap && hasNow) || (!nowOn && inSnap)) { _structChanged = true; break; }
        }
        if (_structChanged) reasons.push("structure");
      }
    } catch (e) { console.error('[snapshotStaleOf blocks]', e.message || e); }
    return { stale: reasons.length > 0, reasons: reasons.slice(0, 6) };
  } catch (e) {
    return { stale: false, reasons: [] };
  }
}


require("./routes/chat")(app, {
  baseDir: __dirname,
  providerUnusableReason,
  configuredModelName,
  loadTimeline,
  isRealMessageForTimeline,
  timelineFileFor,
  normalizeMessageForTimeline,
  buildTimeline,
  saveTimeline,
  appendMessage,
  appendMessages,
  appendRequestMessages,
  handleSnapshotAfterTailCut,   // 2026-11-10 版本切换后要按锚点处理快照
  readSessionArchive,
  tailHasReply,
  markSessionDeleted,
  sseSubscribe,
  sseUnsubscribe,
  sseNotify,
  SSE_HEARTBEAT_MS,
  setClientVisible,
  isClientWatching,
  recentReplies,
  activeGenMap,

  ACTIVE_GEN_TTL_MS,
  sweepStaleGenerations,
  isRecentReplyCacheable,
  IDEMPOTENCY_TTL_MS,
  IDEMPOTENCY_PENDING_WAIT_MS,
  IDEMPOTENCY_PENDING_TOTAL_MS,
  setRecentReply,
  beginPendingReply,
  waitPendingReply,
  clearPendingReply,
  sessionCrossInjectOverride,
  saveSessionCrossInjectOverride,
  readInjectBlocks,
  saveInjectBlocks,
  readStarredDialogLimit,
  saveStarredDialogLimit,
  readSessionDiaryCount,
  saveSessionDiaryCount,
  readClaudeThinkingEffort,
  saveClaudeThinkingEffort,
  readGrokThinkingEffort,
  saveGrokThinkingEffort,
  readClaudeCache1h,
  saveClaudeCache1h,
  readGlmDropHistReasoning,
  saveGlmDropHistReasoning,
  prepareMessageForLLM,
  normalizeContentToText,
  isSpecialEvent,
  extractTimestampWithMemory,
  stripPosition,
  resolveChatModel,
  resolveSessionSystemPrompt,
  snapshotStaleOf,
  sessionModelProviderOverride,
  saveSessionModelProviderOverride,
  sessionModelNameOverride,
  saveSessionModelNameOverride,
  // 1025 时间缀开关（会话级三态 + 生效值 + 剥离函数），/v1/sessions/:id/time-tag-to-ai 与主聊剥离用
  sessionTimeTagOverride,
  saveSessionTimeTagOverride,
  resolveTimeTagToAi,
  stripTimeTagsFromMessages,
  // 2026-11-21 trace 剥离开关（会话级），/v1/sessions/:id/strip-trace 与主聊/唤醒剥离用
  readStripTraceToAi,
  saveStripTraceToAi,
  stripTraceFromMessages,
  // 10-29 #49 elapsed 标签开关（同款三态），/v1/sessions/:id/elapsed-tag 与主聊注入用
  sessionElapsedTagOverride,
  saveSessionElapsedTagOverride,
  resolveElapsedTagToAi,
  readEnvValue,
  UPSTREAM_TIMEOUT_MS,
  handleMcpRequest,
  getMcpClients,
  splitMultimodalContent,
  extractAssistantThinking,
  parseWakeTagAndSchedule,
  createContentTagFilter,
  appendSpecialEvent,
  removeTimelineMessages,   /* 2026-11-12 唤醒失败回滚 [唤醒] 块用（wakeChatDeps 透传给 wake-chat） */
  MCP_ENABLED,
  summarizeMessagesForLog,
  setLastLLMCapture
});

// ========================
// 统一唤醒调用器（2026-09-15 唤醒并入网关）：进程内直调 wakeChatModule.runWakeCompletion
// 与对话侧同一套上下文加工（chat-context.js）；唤醒特有行为仍在调用方。
// （原 POST /internal/wake-completions HTTP 端点零消费者，2026-09-21 审查清理删除）
// ========================
const wakeChatModule = require("./routes/wake-chat");

// diary_add 工具写日记 → 时间线落库（2026-09-29 起，2026-10-03 提为具名函数）。
// 日记正文只在工具参数 args.content 里，工具端回执不返正文，服务端必须自己补一条 kind=diary
// 隐藏消息，否则 AI 重建上下文时看不到自己写过什么（isRealDiary 让它永不压缩）。
// 对话侧两条工具循环（streamToolLoop 主路径 + runWithTools 兜底）与唤醒侧工具循环共用这一个实现。
// 注：diaryLib 在下方 .env 读取区之后才初始化（const 有 TDZ），本函数只在请求期被调用，运行期安全。
function onDiaryToolWritten(sid, dContent, diaryId) {
  try {
    if (!sid || !dContent) return false;
    if (diaryId != null) {
      const existing = loadTimeline(sid);
      for (let i = existing.length - 1; i >= Math.max(0, existing.length - 30); i--) {
        const m = existing[i];
        if (m && m.kind === "diary" && m.diary_id != null && String(m.diary_id) === String(diaryId)) {
          return true;   // 2026-11-24：防重，跨客户端 /internal/diary 与网关工具循环不重复落同一篇日记
        }
      }
    }
    const msg = { role: "assistant", content: diaryLib.wrapDiaryTag(dContent), kind: "diary", time: new Date().toISOString() };
    if (diaryId != null) msg.diary_id = diaryId;   // 2026-10-19：外键，页面编辑/恢复按它定点同步
    appendMessages(sid, [msg], { silent: true });
    console.log("[diary] diary_add 已落库时间线 (session=" + sid + ", chars=" + dContent.length + ", diary_id=" + diaryId + ")");
    return true;
  } catch (e) { console.warn("[diary] diary_add 落库时间线失败:", e.message); return false; }
}

const wakeChatDeps = {
  baseDir: __dirname,
  loadTimeline,
  saveTimeline,
  appendMessages,
  appendSpecialEvent,
  isSpecialEvent,
  removeTimelineMessages,   /* 2026-11-12：唤醒失败时撤回已落盘的 [唤醒] 块（复用通知撤回的同一实现，splice 原地删保指纹） */
  normalizeContentToText,
  stripPosition,
  resolveChatModel,
  resolveSessionSystemPrompt,
  readEnvValue,
  UPSTREAM_TIMEOUT_MS,
  setLastLLMCapture,
  splitMultimodalContent,
  prepareMessageForLLM,
  extractTimestampWithMemory,   // 2026-09-22 审查 §3.5：唤醒侧时间反查与对话侧统一口径（原只认 tm.time）
  resolveTimeTagToAi,           // 1025 时间缀开关：唤醒上下文同样按开关剥 <current_time>
  stripTimeTagsFromMessages,
  readStripTraceToAi,           // 2026-11-21 trace 剥离开关：唤醒上下文同样按开关剥 <trace>
  stripTraceFromMessages,
  onDiaryWritten: onDiaryToolWritten,   // 2026-10-03：唤醒侧 streamToolLoop 与对话侧同一实现，不再漏 diary_add 日记
  readClaudeThinkingEffort,   // 10-30：唤醒与聊天一致——Claude 思考档位按会话读
  readGrokThinkingEffort,     // 11-16：唤醒与聊天一致——Grok 思考档位按会话读
  readClaudeCache1h,          // 11-04：唤醒同样按会话决定缓存 1h
  readGlmDropHistReasoning,   // 11-15：唤醒与聊天一致——GLM 历史思考按会话读
  incrementalContext: contextReplacements.buildIncrementalContext,   // 0929 增量：块摘要化+尾部现算
  fullCache: false   // 10-30：唤醒与聊天一模一样——同样只走增量缓存（原来唤醒走整体缓存，两侧上下文在 fp 命中时可能走不同路径）
};
wakeChatModule(app, wakeChatDeps);

// ========================
// 唤醒调度器（2026-09-15 批3收尾）：wake-up 独立进程退役，调度内核并入 gateway，
// 进程内直调 runWakeCompletion / applyWakeEventV2 / sendPushNotification（无 HTTP 自环）。
// 仅构建闭包；定时器与检查循环在下方 listen 回调里 start()。
// ========================
const wakeScheduler = require("./lib/wake-scheduler")({
  baseDir: __dirname,
  readEnvValue,
  normalizeContentToText,
  touchHeartbeat() { wakeUpLastHeartbeat = Date.now(); },
  sendPushNotification,
  applyWakeEventV2,
  runWakeCompletion: wakeChatModule.runWakeCompletion,
  wakeDeps: wakeChatDeps,
  activeGenMap,
  ACTIVE_GEN_TTL_MS
});

// ========================
// Chat Completions
// ========================
// 会话级配置（模型供应商 / 模型名 / 跨窗口注入开关）读写：
// 实现已搬到 lib/session-cfg.js——跨窗口开关 1003-19 起真正生效，context-v2-runtime.js 也要读同一份。
// 2026-10-03：V1「跨窗口自动注入」整条链路（跨窗口记忆快照 data/cross_snapshot_<sid>.json +
// 相关记忆/近期日记文本计算）随 ctx_v2 全面启用一并删除，此处不再有注入实现。
// 现存注入只有 V2 的 conversation_continuity（Earlier Days）块，见 context-v2-runtime.js。
// 历史沿革：标星「记忆碎片」注入 2026-09-05 移除；跨窗口快照 2026-08-30 引入、09-28 拆除。
// ========================
const SESSION_CFG_DIR = sessionCfg.SESSION_CFG_DIR;   // 2026-10-03 随会话级配置读写一起搬到 lib/session-cfg.js
// 会话级模型供应商覆盖：返回该会话指定的供应商 id，null=跟随全局。
function sessionModelProviderOverride(sessionId) {
  const token = safeSessionToken(sessionId || "default");
  const file = path.join(SESSION_CFG_DIR, token + ".json");
  try {
    if (fs.existsSync(file)) {
      const o = fs.readJsonSync(file);
      if (o && typeof o.model_provider_id === "string" && o.model_provider_id) return o.model_provider_id;
    }
  } catch (e) { console.warn("[session-cfg] 读取模型供应商覆盖失败:", e.message); }
  return null;
}
function saveSessionModelProviderOverride(sessionId, providerId) {
  const token = safeSessionToken(sessionId || "default");
  const file = path.join(SESSION_CFG_DIR, token + ".json");
  let o = {};
  try { if (fs.existsSync(file)) o = fs.readJsonSync(file) || {}; } catch (e) { o = {}; }
  if (providerId === null || providerId === undefined || providerId === "") delete o.model_provider_id;
  else o.model_provider_id = String(providerId);
  fs.ensureDirSync(SESSION_CFG_DIR);
  fs.writeJsonSync(file, o);
  return o;
}
// ========================
// 1025（产品确定）：时间缀开关——她消息末尾的 <current_time> 标签是否发给模型。
// 三层：会话级覆盖（data/session_cfg/<sid>.json，null=跟随全局）→ 全局 cfg.time_tag_to_ai（缺省 true）。
// 关 = 发给模型的 user 消息剥掉标签；时间线落盘、唤醒调度（msg.time 字段）、压缩账本均不受影响。
// ========================
function sessionTimeTagOverride(sessionId) {
  const token = safeSessionToken(sessionId || "default");
  const file = path.join(SESSION_CFG_DIR, token + ".json");
  try {
    if (fs.existsSync(file)) {
      const o = fs.readJsonSync(file);
      if (o && typeof o.time_tag_to_ai === "boolean") return o.time_tag_to_ai;
    }
  } catch (e) { /* ignore */ }
  return null;
}
function saveSessionTimeTagOverride(sessionId, val) {
  const token = safeSessionToken(sessionId || "default");
  const file = path.join(SESSION_CFG_DIR, token + ".json");
  let o = {};
  try { if (fs.existsSync(file)) o = fs.readJsonSync(file) || {}; } catch (e) { o = {}; }
  if (val !== true && val !== false) delete o.time_tag_to_ai;
  else o.time_tag_to_ai = val;
  fs.ensureDirSync(SESSION_CFG_DIR);
  fs.writeJsonSync(file, o);
  return o;
}
function resolveTimeTagToAi(sessionId) {
  const o = sessionTimeTagOverride(sessionId);
  if (o !== null) return o;
  try {
    const cs = JSON.parse(fs.readFileSync(path.join(__dirname, "config", "chat-settings.json"), "utf-8"));
    if (cs && cs.cfg && cs.cfg.time_tag_to_ai === false) return false;
  } catch (e) { /* 读不到按默认开 */ }
  return true;
}
// ========================
// 10-29（用户 #49）：[elapsed:45s] 距上一轮时间差标签——发送前动态注入最后一条 user 消息末尾。
// 会话级三态（data/session_cfg/<sid>.json 的 elapsed_tag_to_ai，null=跟随）→ 人设级（11-15：rp 预设组
// 统一关——prompt-backups.json 条目的 elapsed_tag_to_ai，缺省=跟随）→ 全局默认开。
// 优先级：会话显式设置 > 人设设置 > 全局默认；动态注入不落盘：关了直接不加、无需剥离；
// 时间线落盘、压缩、唤醒、快照均不带，只在主聊对话出口出现一次（状态机块不受影响）。
// ========================
function sessionElapsedTagOverride(sessionId) {
  const token = safeSessionToken(sessionId || "default");
  const file = path.join(SESSION_CFG_DIR, token + ".json");
  try {
    if (fs.existsSync(file)) {
      const o = fs.readJsonSync(file);
      if (o && typeof o.elapsed_tag_to_ai === "boolean") return o.elapsed_tag_to_ai;
    }
  } catch (e) { /* ignore */ }
  return null;
}
function saveSessionElapsedTagOverride(sessionId, val) {
  const token = safeSessionToken(sessionId || "default");
  const file = path.join(SESSION_CFG_DIR, token + ".json");
  let o = {};
  try { if (fs.existsSync(file)) o = fs.readJsonSync(file) || {}; } catch (e) { o = {}; }
  if (val !== true && val !== false) delete o.elapsed_tag_to_ai;
  else o.elapsed_tag_to_ai = val;
  fs.ensureDirSync(SESSION_CFG_DIR);
  writeJsonFileAtomic(file, o);
  return o;
}
/* [位置:server.js·personaElapsedTag] [人设级时间差标签开关] [11-15：rp 预设组统一关 [elapsed]——读该会话引用的人设条目的 elapsed_tag_to_ai（false=关/true=开/缺省=跟随）；与 resolveSessionSystemPrompt 同口径每次现读盘上，人设改了下一条消息即生效] [注释时间 2026-11-15] */
function personaElapsedTag(sessionId) {
  try {
    const backupId = sessionPromptBackupId(sessionId);
    if (!backupId) return undefined;
    const pbFile = path.join(__dirname, "data", "prompt-backups.json");
    if (!fs.existsSync(pbFile)) return undefined;
    const arr = JSON.parse(fs.readFileSync(pbFile, "utf-8"));
    const hit = Array.isArray(arr) ? arr.find(function (b) { return b && b.id === backupId; }) : null;
    if (hit && typeof hit.elapsed_tag_to_ai === "boolean") return hit.elapsed_tag_to_ai;
  } catch (e) { /* 读不到按未设置 */ }
  return undefined;
}
function resolveElapsedTagToAi(sessionId) {
  const o = sessionElapsedTagOverride(sessionId);
  if (o !== null) return o;              /* 会话里显式设过的以会话为准 */
  const p = personaElapsedTag(sessionId); /* 11-15：没设过再看人设（rp 预设组统一关），人设也没说才走全局默认开 */
  if (p !== undefined) return p;
  return true;
}
const _TIME_TAG_RE = /\n?<current_time>[\s\S]*?<\/current_time>/gi;
function stripTimeTagText(t) {
  return String(t || "").replace(_TIME_TAG_RE, "").replace(/\s+$/, "");
}
// 就地剥离 messages 里 user 消息正文的 <current_time>（string / multimodal parts 两种形态）。
// 剥后正文变空的消息保留原样（防纯时间戳消息被剥成空正文发上游）。
function stripTimeTagsFromMessages(messages) {
  if (!Array.isArray(messages)) return messages;
  for (const m of messages) {
    if (!m || m.role !== "user") continue;
    if (typeof m.content === "string") {
      if (m.content.indexOf("current_time") === -1) continue;
      const s = stripTimeTagText(m.content);
      if (s.trim()) m.content = s;
    } else if (Array.isArray(m.content)) {
      m.content = m.content.map(function (p) {
        if (p && p.type === "text" && typeof p.text === "string" && p.text.indexOf("current_time") !== -1) {
          const s = stripTimeTagText(p.text);
          if (s.trim()) return Object.assign({}, p, { text: s });
        }
        return p;
      });
    }
  }
  return messages;
}
/* [位置:server.js·stripTraceFromMessages] [发给模型前就地剥离 assistant 消息里的 <trace>] [11-21：trace 剥离开关开启时，发给 AI 的上下文剥掉 <trace>…</trace>（时间线落盘与前端显示不受影响）；剥后变空的消息保留原样避免发出空 assistant 消息] [注释时间 2026-11-21] */
function stripTraceFromMessages(messages) {
  if (!Array.isArray(messages)) return messages;
  for (const m of messages) {
    if (!m || m.role !== "assistant") continue;
    if (typeof m.content === "string") {
      if (m.content.toLowerCase().indexOf("<trace") === -1) continue;
      const s = traceLib.stripTrace(m.content).text;
      if (s && s.trim()) m.content = s;
    } else if (Array.isArray(m.content)) {
      m.content = m.content.map(function (p) {
        if (p && p.type === "text" && typeof p.text === "string" && p.text.toLowerCase().indexOf("<trace") !== -1) {
          const s = traceLib.stripTrace(p.text).text;
          if (s && s.trim()) return Object.assign({}, p, { text: s });
        }
        return p;
      });
    }
  }
  return messages;
}
function sessionModelNameOverride(sessionId) {
  const token = safeSessionToken(sessionId || "default");
  const file = path.join(SESSION_CFG_DIR, token + ".json");
  try {
    if (fs.existsSync(file)) {
      const o = fs.readJsonSync(file);
      if (o && typeof o.model_name === "string" && o.model_name) return o.model_name;
    }
  } catch (e) { /* ignore */ }
  return null;
}
function saveSessionModelNameOverride(sessionId, modelName) {
  const token = safeSessionToken(sessionId || "default");
  const file = path.join(SESSION_CFG_DIR, token + ".json");
  let o = {};
  try { if (fs.existsSync(file)) o = fs.readJsonSync(file) || {}; } catch (e) { o = {}; }
  if (modelName === null || modelName === undefined || modelName === "") delete o.model_name;
  else o.model_name = String(modelName);
  fs.ensureDirSync(SESSION_CFG_DIR);
  fs.writeJsonSync(file, o);
  return o;
}
// ========================
// 跨窗口注入参数（2026-09-28：V1 memory_pool_config.json 归档后独立存储 data/cross_inject_config.json；
// V2 Earlier Days 篇数（context-v2-shadow）与回退路径/预览同源，管理台配置页可调）
// ========================
const CROSS_INJECT_CONFIG_FILE = path.join(__dirname, "data", "cross_inject_config.json");
function readCrossInjectConfig() {
  const base = { cross_inject_enabled: true, cross_inject_memory: true, cross_inject_diary: true, cross_inject_diary_count: 3 };
  try {
    const o = fs.readJsonSync(CROSS_INJECT_CONFIG_FILE) || {};
    if (o.cross_inject_diary_count != null) base.cross_inject_diary_count = Math.max(1, Number(o.cross_inject_diary_count) || 3);
    return base;
  } catch (e) { return base; }
}
function saveCrossInjectConfig(patch) {
  const cur = readCrossInjectConfig();
  if (patch && patch.cross_inject_diary_count != null) cur.cross_inject_diary_count = Math.max(1, Number(patch.cross_inject_diary_count) || 3);
  fs.ensureDirSync(path.dirname(CROSS_INJECT_CONFIG_FILE));
  writeJsonFileAtomic(CROSS_INJECT_CONFIG_FILE, { cross_inject_diary_count: cur.cross_inject_diary_count });
  return cur;
}
// === MCP_TOOL_LOOP_BEGIN ===
// MCP 工具循环入口：如果启用，则用 mcp-tool-loop 处理；返回 true 表示已处理并写完响应。
// messages 为已处理好的 sanitizedMessages（含记忆/时间线/替换/裁剪）
async function handleMcpRequest(body, reply, req, messages, sessionId, kelivoMessages) {
  if (!MCP_ENABLED()) return false;
  const clients = getMcpClients();
  if (!clients || clients.length === 0) return false;
  // 统一模型解析（2026-09-08）：与直通路径同口径，会话级设置 → 全局默认 → env 兜底
  const { provider: prov, model } = resolveChatModel(sessionId, body.model);
  const _ut = require("./lib/upstream-target").resolveTarget(prov, readEnvValue, model);
  const targetApiUrl = _ut.url;
  const targetApiKey = _ut.key;
  const targetExtraHeaders = _ut.headers;
  /* 11-04 补：Claude 加强缓存——工具循环此前丢头（断点全是 5 分钟），与 chat.js 直通路径/wake-chat 同口径按会话开关带 1h；产品确定按会话隔离，子会话也在 subagent-runner 同款处理（2026-11-12 收紧为 isClaudeChat：Gemini 订阅无人读此头） */
  if (_ut.headers && typeof readClaudeCache1h === 'function' && require("./lib/upstream-target").isClaudeChat(prov) && readClaudeCache1h(sessionId)) _ut.headers['x-claude-cache-ttl'] = '1h';
  if (!targetApiUrl || !targetApiKey) return false;
  /* [位置:server.js·handleMcpRequest 思考档位] [工具循环按实际供应商归一思考档位] [11-16：Grok 订阅在工具循环里也要带顶层 reasoning_effort（流式与非流式兜底共用同一个值）；判据用 upstream-target.grokEffortFor，grok-4.x 才发、空=不传；其它供应商沿用 body 里已注入/客户端自带的值，行为不变] [注释时间 2026-11-16] */
  let _reasoningEffort = (body && body.reasoning_effort) || null;
  try {
    const _utg2 = require("./lib/upstream-target");
    if (_utg2.isGrokChat(prov)) {
      _reasoningEffort = _utg2.grokEffortFor(model, (typeof readGrokThinkingEffort === 'function') ? readGrokThinkingEffort(sessionId) : null);
    }
  } catch (e) { /* 归一失败就按原值走，不挡生成 */ }

  // 方案2：工具循环逐轮即时回传。onEvent 把「本轮正文/思考 + 每工具 start/end」实时写成 SSE，
  // 前端据此渲染工具卡与正文交错 + running→done 状态；显式停止也复用同一快照落盘。
  let streamStarted = false;
  const _mcpRid = (typeof body.reply_msg_id === "string" && body.reply_msg_id.trim()) ? body.reply_msg_id.trim().slice(0, 64) : "";
  const _mcpUid = (() => {
    const arr = Array.isArray(body && body.messages) ? body.messages : [];
    for (let i = arr.length - 1; i >= 0; i--) {
      if (arr[i] && arr[i].role === "user" && typeof arr[i].id === "string" && arr[i].id.trim()) return arr[i].id.trim().slice(0, 64);
    }
    return "";
  })();
  // 新一轮先清空旧快照，避免“刚点停止、尚未收到首个 token”时误存上一轮回复。
  /* [位置:server.js·MCP生成快照合并] [复用早占位保留 userMsgId 与 startedAt] [避免无条件覆盖 chat.js 提前写入的早占位导致 userMsgId 丢失或引用切换] [注释时间 2026-12-01] */
  if (sessionId) {
    const _prevAg = activeGenMap.get(sessionId);
    const _mcpNow = Date.now();
    if (_prevAg && !_prevAg.done && _prevAg._early && (!_prevAg.replyMsgId || !_mcpRid || _prevAg.replyMsgId === _mcpRid)) {
      _prevAg._early = false;
      _prevAg.ts = _mcpNow;
      _prevAg.phaseAt = _mcpNow;
      if (_mcpRid && !_prevAg.replyMsgId) _prevAg.replyMsgId = _mcpRid;
      if (_mcpUid && !_prevAg.userMsgId) _prevAg.userMsgId = _mcpUid;
    } else {
      activeGenMap.set(sessionId, { text: "", reasoning: "", tools: [], ts: _mcpNow, startedAt: _mcpNow, done: false, persisted: false, phase: "waiting", phaseAt: _mcpNow, replyMsgId: _mcpRid, userMsgId: _mcpUid });
    }
  }
  /* [位置:server.js·streamDelta 非流式静默] [非流式请求不写 SSE，但进度照常更新] [2026-11-01：子会话派单是 stream:false，原来 onEvent 只挂给流式请求，非流式时 activeGenMap 的 chars/ts 从头到尾不动，上游其实在正常吐字，看门狗却按「180 秒没数据」把整轮掐掉，时间线一个字不落 -> 前端零响应；手动「继续」是流式请求，所以正常。现在 onEvent 恒挂（_ag 有进度、状态页/抽屉可见、被掐也能存半截），SSE 只在流式时写] [注释时间 2026-11-01] */
  const streamDelta = (deltaObj) => {
    if (body.stream !== true) return;   // 非流式（子会话后台派单）不写 SSE
    if (!streamStarted) {
      reply.raw.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no", Connection: "keep-alive" });
      try { reply.raw.flushHeaders(); } catch (e) { /* client/stream cleanup */ }
      streamStarted = true;
    }
    // 1004-04（覆盖原 R7）：客户端断开后不再中断生成循环——改为静默丢弃 SSE 事件，让模型跑完并
    // 照常落盘。原实现抛 client gone → 工具循环中止 → assistant 回复半途丢弃不落盘，用户切后台/关页面
    // 回来刷新就看不到回复。代价是真关页面也会跑完这一轮（用户已确认接受 A 方案）。
    if (reply.raw.destroyed || reply.raw.writableEnded || reply.raw.writableFinished) {
      return;
    }
    try { reply.raw.write("data: " + JSON.stringify({
      id: "chatcmpl-mcp",
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [{ index: 0, delta: deltaObj, finish_reason: null }]
    }) + "\n\n"); } catch (e) { /* socket 半死写失败：静默丢弃，不中断生成 */ }
  };
  const _finishCancelledMcp = async () => {
    const _ag = activeGenMap.get(sessionId) || { text: "", reasoning: "", tools: [], ts: Date.now(), startedAt: Date.now(), done: false, persisted: false, phase: "waiting", phaseAt: Date.now(), replyMsgId: (typeof body.reply_msg_id === "string" && body.reply_msg_id.trim()) ? body.reply_msg_id.trim().slice(0, 64) : "" };
    const _partial = String(_ag.text || "");
    const _rid = (typeof body.reply_msg_id === "string" && body.reply_msg_id.trim()) ? body.reply_msg_id.trim().slice(0, 64) : null;
    // 2026-10-27 补口（用户实测「终止以后聊天记录也没了」）：正文为空但思考/工具已有内容时也落盘，固定标记占正文——
    // 原先整轮跳过，停止/重启后这轮在时间线里完全消失，看起来像聊天记录丢了。
    const _hasExtras = !!String(_ag.reasoning || "").trim() || (Array.isArray(_ag.tools) && _ag.tools.some(Boolean)) || (Array.isArray(_ag.parts) && _ag.parts.length > 0);
    const _content = _partial.trim() ? _partial : (_hasExtras ? "（回复在此中断，未生成正文——思考与工具步骤已保留）" : "");
    /* [位置:server.js·_finishCancelledMcp 占位符进时间线] [中断占位文案同步写进 parts + running 工具收尾] [占位文案此前只进 content 不进 parts，前端 tlCheck 判不等 → 思考工具全堆开头；同步推进 parts 最后一个 text 节点，还在 running 的工具标 failed 不再空转] [注释时间 2026-10-28] */
    if (!_partial.trim() && _hasExtras && Array.isArray(_ag.parts)) {
      const _hasText = _ag.parts.some(n => n && n.type === "text" && String(n.text || "").trim());
      if (!_hasText) _ag.parts.push({ type: "text", text: _content, ts: Date.now() });
      _ag.parts.forEach(n => { if (n && n.type === "tool" && n.tool && n.tool.status === "running") { n.tool.status = "failed"; if (!n.tool.error) n.tool.error = "回复被中断"; } });
    }
    let _persisted = false;
    try {
      if (_content.trim()) {
        const _timeline = loadTimeline(sessionId);
        const _exists = _timeline.some(m => m && !m.deleted && m.role === "assistant" && (_rid ? m.id === _rid : m.content === _content));
        // 1024-02（2026-10-24）：停止落盘补齐 segments/stream_timeline，与正常完成同口径——
        // 此前只存正文+思考+工具平铺、没存顺序，刷新后小手机退化成「工具全在前」的旧排版，与实时不一致。
        if (!_exists) appendMessages(sessionId, [{ id: _rid || undefined, role: "assistant", content: _content, reasoning: _ag.reasoning || "", tools: _ag.tools || [], tokens: null, segments: String(_content).split(/\n\s*\n/).map(function (s) { return stripToolEchoBlocks(tagParser.stripTags(s)); }).filter(Boolean), stream_timeline: (Array.isArray(_ag.parts) && _ag.parts.length) ? _ag.parts.slice() : undefined }]);
        _persisted = true;
      }
    } catch (_saveErr) {
      console.warn("[mcp] 用户中断后的部分回复落盘失败:", _saveErr.message);
    }
    _ag.done = true;
    _ag.persisted = _persisted;
    _ag.ts = Date.now();
    activeGenMap.set(sessionId, _ag);
    console.warn("[mcp] 用户已停止生成，部分回复已收尾 (session=" + (sessionId || "default") + ", chars=" + _content.length + ", persisted=" + _persisted + ")");
    if (body.stream !== true) {
      try { reply.code(200).send({ choices: [{ message: { role: "assistant", content: _content }, finish_reason: "stop" }] }); } catch (e) { /* client/stream cleanup */ }
      return true;
    }
    if (!streamStarted) {
      try { reply.raw.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no", Connection: "keep-alive" }); } catch (e) { /* client/stream cleanup */ }
    }
    try {
      if (_content) reply.raw.write("data: " + JSON.stringify({ id: "chatcmpl-mcp", object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], final_content: _content, final_stream_timeline: (Array.isArray(_ag.parts) && _ag.parts.length) ? _ag.parts : undefined }) + "\n\n");   // 1024-02：终帧带时间线，前端当场渲染即正确
      reply.raw.write("data: [DONE]\n\n");
      reply.raw.end();
    } catch (e) { /* client/stream cleanup */ }
    return true;
  };

  // 1021：失败收尾。此前上游报错会直接 throw 出去交给外层 502，
  // 快照停在 done=false（客户端永远「正在思考」，只能等看门狗或回收者兜）。
  /* [位置:server.js·persistPartialOnFail] [上游中途断流 / 报错时，已经流给她看的正文要存下来] [以前只有「用户点停止」会把已生成的正文落库；失败路径（如上游 terminated）直接抛错，前端已显示的正文刷新后就没了，像整条回复都没发。现在失败也按同口径落盘；2026-10-27 再补：正文空但有思考/工具时也落占位标记，失败不再整轮蒸发（见函数内注释）] [注释时间 2026-10-22 改 2026-10-27] */
  const persistPartialOnFail = (err) => {
    try {
      const _ag = activeGenMap.get(sessionId);
      if (!_ag) return false;
      const _partial = String(_ag.text || "");
      // 2026-10-27 补口：失败路径同停止/重启口径——正文空但有思考/工具时也落占位标记（原担心空 assistant 消息
      // 触发上游 400；占位是非空纯文本，history→messages 只发字符串，不会触发）
      const _hasExtras = !!String(_ag.reasoning || "").trim() || (Array.isArray(_ag.tools) && _ag.tools.some(Boolean)) || (Array.isArray(_ag.parts) && _ag.parts.length > 0);
      if (!_partial.trim() && !_hasExtras) return false;
      const _content = _partial.trim() ? _partial : "（回复在此中断，未生成正文——思考与工具步骤已保留）";
      const _rid = (typeof body.reply_msg_id === "string" && body.reply_msg_id.trim()) ? body.reply_msg_id.trim().slice(0, 64) : null;
      /* 同 _finishCancelledMcp：占位文案进 parts + running 工具收尾 */
      if (!_partial.trim() && _hasExtras && Array.isArray(_ag.parts)) {
        const _hasText = _ag.parts.some(n => n && n.type === "text" && String(n.text || "").trim());
        if (!_hasText) _ag.parts.push({ type: "text", text: _content, ts: Date.now() });
        _ag.parts.forEach(n => { if (n && n.type === "tool" && n.tool && n.tool.status === "running") { n.tool.status = "failed"; if (!n.tool.error) n.tool.error = "回复被中断"; } });
      }
      const _timeline = loadTimeline(sessionId);
      const _exists = _timeline.some(m => m && !m.deleted && m.role === "assistant" && (_rid ? m.id === _rid : m.content === _content));
      // 1024-02（2026-10-24）：失败落盘同停止路径口径，补 segments/stream_timeline（快照里已按到达顺序记 parts）
      if (!_exists) appendMessages(sessionId, [{ id: _rid || undefined, role: "assistant", content: _content, reasoning: _ag.reasoning || "", tools: _ag.tools || [], tokens: null, segments: String(_content).split(/\n\s*\n/).map(function (s) { return stripToolEchoBlocks(tagParser.stripTags(s)); }).filter(Boolean), stream_timeline: (Array.isArray(_ag.parts) && _ag.parts.length) ? _ag.parts.slice() : undefined }]);
      if (_ag) _ag.persisted = true;
      console.warn("[mcp] 工具循环失败，已把已生成的部分正文落库 (session=" + (sessionId || "default") + ", chars=" + _content.length + ", err=" + String((err && err.message) || err || "").slice(0, 80) + ")");
      return true;
    } catch (e) {
      console.warn("[mcp] 失败后的部分回复落盘失败:", e && e.message);
      return false;
    }
  };
  const markGenFailed = (err) => {
    try {
      const _ag = activeGenMap.get(sessionId);
      if (_ag && !_ag.done) { _ag.done = true; _ag.error = String((err && err.message) || err || "unknown").slice(0, 200); _ag.ts = Date.now(); }
    } catch (e) { /* 收尾失败不该盖掉原始错误 */ }
  };
  const onEvent = (evt) => {
    if (!evt) return;
    // 1004-05：实时累积快照（断流续显用）——lazy init，按 sessionId 一份
    let _ag = activeGenMap.get(sessionId);
    // 1025：lazy init 补 replyMsgId——生成中退出重进的前端靠 /v1/chat/status 吐的 reply_msg_id 调 /v1/chat/stop；
    // 此前只有直通路径（routes/chat.js _partialGen）带 id，工具路径快照一直没有，重进后停止必失效（用户 1025：暂停任何时候都要能停）
    if (!_ag || _ag.done) { _ag = { text: "", reasoning: "", tools: [], ts: Date.now(), startedAt: Date.now(), done: false, phase: "waiting", phaseAt: Date.now(), replyMsgId: _mcpRid, userMsgId: _mcpUid }; activeGenMap.set(sessionId, _ag); }
    try {
      if (evt.type === "text") {
        // 逐段正文先剥标签/工具回声再下发，保证用户看不到 <memory> 等标签与模型自抄的工具结果；
        // 存记忆副作用仍由收尾对完整文本做一次（extractAndStore）。
        const clean = stripToolEchoBlocks(tagParser.stripTags(evt.text));
        _ag.text += clean;
        // 1024-02（2026-10-24）：快照加一份按到达顺序的 parts（思考/正文/工具交错），与 streamToolLoop
        // 的 streamTimeline 同构——停止/失败落盘时带上，前端刷新后才能按实时顺序还原（此前只有平铺数组）。
        if (!_ag.parts) _ag.parts = [];
        const _lp = _ag.parts[_ag.parts.length - 1];
        // 2026-11-18：parts 节点带 ts（进入时间线的时刻）——极简主题思考行算耗时用；与 mcp-tool-loop.js 的 streamTimeline 同口径，合并增量不改 ts
        if (_lp && _lp.type === "text") _lp.text += clean; else _ag.parts.push({ type: "text", text: clean, ts: Date.now() });
        _ag.ts = Date.now();
        _ag.phase = "writing"; _ag.phaseAt = _ag.ts;
        for (let i = 0; i < clean.length; i += 24) streamDelta({ content: clean.slice(i, i + 24) });
      } else if (evt.type === "reasoning") {
        const clean = tagParser.stripTags(evt.text);
        _ag.reasoning += clean;
        if (!_ag.parts) _ag.parts = [];
        const _rp = _ag.parts[_ag.parts.length - 1];
        if (_rp && _rp.type === "reasoning") _rp.text += clean; else _ag.parts.push({ type: "reasoning", text: clean, ts: Date.now() });
        _ag.ts = Date.now();   // 1021 续租：思考阶段也算「生产者还活着」，否则深度思考会被当成已死
        if (_ag.phase !== "writing" && _ag.phase !== "tool") { _ag.phase = "reasoning"; }
        _ag.phaseAt = _ag.ts;
        for (let i = 0; i < clean.length; i += 60) streamDelta({ reasoning_content: clean.slice(i, i + 60) });
      } else if (evt.type === "tool_start") {
        const p = { index: evt.index, id: evt.id, name: evt.name, args: evt.args };
        _ag.tools.push({ id: evt.id, name: evt.name, args: evt.args, status: "running" });
        if (!_ag.parts) _ag.parts = [];
        _ag.parts.push({ type: "tool", tool: { index: evt.index, id: evt.id, name: evt.name, args: evt.args || "", status: "running", result: "", error: null }, ts: Date.now() });
        _ag.ts = Date.now();
        _ag.phase = "tool"; _ag.phaseAt = _ag.ts;
        streamDelta({ tool_start: p });
      } else if (evt.type === "tool_args_delta") {
        _ag.ts = Date.now();
        // 参数增量同步进 parts 的工具节点（落盘后详情可见），与 SSE 下发同源
        if (Array.isArray(_ag.parts)) {
          const _dp = _ag.parts.find(function (n) { return n && n.type === "tool" && n.tool && n.tool.id === evt.id; });
          if (_dp) _dp.tool.args = (_dp.tool.args || "") + (evt.delta || "");
        }
        streamDelta({ tool_args_delta: { index: evt.index, id: evt.id, delta: evt.delta || "" } });
      } else if (evt.type === "tool_end") {
        const p = { index: evt.index, id: evt.id, name: evt.name, args: evt.args, result: evt.result, error: evt.error, ok: evt.ok };
        const _ti = _ag.tools.findIndex(function (t) { return t.id === evt.id; });
        if (_ti >= 0) { _ag.tools[_ti].status = evt.error ? "error" : "ok"; _ag.tools[_ti].result = evt.result; }
        if (Array.isArray(_ag.parts)) {
          const _pp = _ag.parts.find(function (n) { return n && n.type === "tool" && n.tool && n.tool.id === evt.id; });
          if (_pp) { _pp.tool.status = evt.error ? "error" : "done"; _pp.tool.result = evt.result || ""; _pp.tool.error = evt.error || null; }
        }
        _ag.ts = Date.now();
        streamDelta({ tool_end: p });
      }
    } catch (e) {
      // streamDelta 把客户端断开作为异常抛出；必须继续上抛给 streamToolLoop.emit，
      // 由其将 clientGone 置位并停止后续工具/上游请求。
      throw e;
    }
  };

  /* [位置:server.js·上游空闲看门狗] [上游一段时间没有任何数据就主动断开，已写的正文落库] [10-23：glm 在「写完正文要调工具」这一步会卡住，网关傻等到 undici 的 5 分钟才断，前端干等还丢了消息；现在 60 秒（环境变量 GEN_IDLE_ABORT_MS，0=关）没有任何数据就中断：正文、思考、工具参数、工具结果任何一种都算有数据；等首字阶段放宽到 180 秒，有工具在跑放宽到 300 秒（工具自己有超时）；中断后走和 terminated 一样的失败收尾（落已写的正文、标 failed），前端提示重试] [注释时间 2026-10-23] */
  let _idleAborted = false;
  let _idleT = null;
  const _idleLimit = (process.env.GEN_IDLE_ABORT_MS !== undefined && process.env.GEN_IDLE_ABORT_MS !== "" && Number.isFinite(Number(process.env.GEN_IDLE_ABORT_MS))) ? Number(process.env.GEN_IDLE_ABORT_MS) : 60000;
  if (_idleLimit > 0 && sessionId && req && req.chatAbortController) {
    _idleT = setInterval(() => {
      try {
        const g = activeGenMap.get(sessionId), ac = req.chatAbortController;
        if (!g || g.done || ac.signal.aborted) { clearInterval(_idleT); _idleT = null; return; }
        const idle = Date.now() - (g.ts || 0);
        const running = (g.tools || []).some(t => t && t.status === "running");
        /* [位置:server.js·上游空闲看门狗 子会话放宽] [子会话首字/工具阶段放宽到 10 分钟] [2026-11-01：子会话是异步任务，派单时主会话/唤醒常在同一账号上生成，上游首字被排队 3 分钟以上就撞 180 秒阈值被掐断，failover 再从零等一轮 -> 时间线只有 user 没有 assistant，前端看着就是零响应；子会话没人盯着界面，放宽到 10 分钟（30 分钟绝对超时仍在）] [注释时间 2026-11-01] */
        const _subGen = /^s_sub_/.test(String(sessionId || ""));
        const lim = _subGen ? Math.max(_idleLimit, 600000) : (g.phase === "waiting" ? Math.max(_idleLimit, 180000) : (running ? Math.max(_idleLimit, 300000) : _idleLimit));
        if (idle >= lim) {
          _idleAborted = true;
          console.warn("[gen-idle] 上游 " + Math.round(idle / 1000) + " 秒没有任何数据，主动中断 session=" + sessionId + " phase=" + g.phase + " chars=" + String(g.text || "").length + " tools=" + (g.tools || []).length);
          clearInterval(_idleT);
          _idleT = null;
          ac.abort();
        }
      } catch (e) { /* 看门狗自己出错不影响生成 */ }
    }, 5000);
    _idleT.unref();
  }
  const _idleErr = () => new Error("上游 " + Math.round(_idleLimit / 1000) + " 秒没有任何数据，已中断（已写出的部分已保存）");
  const _subUpstreamTimeoutMs = /^s_sub_/.test(String(sessionId || "")) ? 600000 : undefined;   // 子会话派单等首字放宽（2026-11-01）
  let r;
  try {
    // 2026-09-09 工具路径改流式：优先走 streamToolLoop（全程 stream:true，正文/思考链实时回传，
    // 工具就地执行并继续流式），避免「检测到工具就整轮非流式等待」导致的慢。失败则回退 runWithTools（非流式兜底）。
    try {
      r = await mcp.streamToolLoop({
        upstreamUrl: targetApiUrl,
        upstreamKey: targetApiKey,
        upstreamHeaders: targetExtraHeaders,
        model,
        messages: messages || body.messages || [],
        serverClients: clients,
        temperature: body.temperature,
        top_p: body.top_p,
        max_tokens: body.max_tokens,
        reasoningEffort: _reasoningEffort,
        pullInjected: function () { return sendQueue.take(sessionId); },   // 11-04 发送排队：每轮请求前取走中途排队的消息
        hasInjected: function () { return sendQueue.status(sessionId).pending.length > 0; },
        onEvent,
        sessionId,
        upstreamTimeoutMs: _subUpstreamTimeoutMs,
        onDiaryWritten: onDiaryToolWritten,
        // 1007 上下文快照 v2：工具冻死
        // 1007-17 修复：此处原写裸 baseDir，全文件无该变量 → ReferenceError，
        // 导致流式工具循环必失败、回退非流式后又必失败（工具功能整体失效）。
        snapshotV2: Object.assign(require("./context/context-snapshot-v2"), { baseDir: __dirname }),
        baseDir: __dirname,
        /* [位置:server.js·handleMcpRequest streamToolLoop] [主聊天不限工具轮数] [2026-10-28：「主聊天50轮限制去掉」，原默认 50（DEFAULT_MAX_TOOL_ROUNDS）；Infinity 下循环只靠「模型不再要工具/用户停止/客户端断开」退出，轮次截断提醒恒不可达；兜底仍是 gen-idle 看门狗 + 每轮 180s 超时 + 停止按钮] [注释时间 2026-10-28] */
        maxToolRounds: toolMaxRounds(),
        signal: req && req.chatAbortController ? req.chatAbortController.signal : null
      });
    } catch (toolLoopErr) {
      // 显式停止：保存已生成的快照，再结束本轮；绝不降级重跑一遍模型。
      if (_idleAborted) { const _ie = _idleErr(); persistPartialOnFail(_ie); markGenFailed(_ie); throw _ie; }
      if (req && req.chatAbortController && req.chatAbortController.signal.aborted) {
        return await _finishCancelledMcp();
      }
      // 一旦已经向客户端发出 SSE，就不能再从头跑一遍 runWithTools：
      // 否则客户端会收到两套事件，正文/工具卡可能重复或顺序损坏。
      if (streamStarted) { persistPartialOnFail(toolLoopErr); markGenFailed(toolLoopErr); throw toolLoopErr; }
      /* [位置:server.js·限流不回退] 10-24：429（对面限流）/ 401 / 403 再发一次非流式只会叠加限流或同样被拒，直接按失败收尾；超时、断流这类才回退重试 */
      if (/HTTP (429|401|403)\b/.test(String((toolLoopErr && toolLoopErr.message) || ""))) { persistPartialOnFail(toolLoopErr); markGenFailed(toolLoopErr); throw toolLoopErr; }
      console.warn("[mcp] 流式工具循环失败，回退 runWithTools (非流式):", toolLoopErr.message);
      try {
        r = await mcp.runWithTools({
        upstreamUrl: targetApiUrl,
        upstreamKey: targetApiKey,
        // 2026-10-22：非流式兜底漏传上游附加头（x-internal-key / x-provider-id）——走本机 Anthropic 代理的供应商，
        // 流式失败回退到这里就必 401「Invalid internal key」，把真实错误盖掉。与上面 streamToolLoop 保持一致。
        upstreamHeaders: targetExtraHeaders,
        model,
        messages: messages || body.messages || [],
        serverClients: clients,
        temperature: body.temperature,
        top_p: body.top_p,
        max_tokens: body.max_tokens,
        reasoningEffort: _reasoningEffort,
        pullInjected: function () { return sendQueue.take(sessionId); },
        hasInjected: function () { return sendQueue.status(sessionId).pending.length > 0; },
        onEvent,
        sessionId,
        onDiaryWritten: onDiaryToolWritten,
        // 1007 上下文快照 v2：工具冻死
        // 1007-17 修复：同上，原裸 baseDir 未定义
        snapshotV2: Object.assign(require("./context/context-snapshot-v2"), { baseDir: __dirname }),
        baseDir: __dirname,
        maxToolRounds: toolMaxRounds(),   // 1028-01：非流式兜底与上方 streamToolLoop 同口径（主聊天不限轮，产品确定）；2026-10-29 起走 TOOL_MAX_ROUNDS 可配置，默认仍 Infinity
        upstreamTimeoutMs: _subUpstreamTimeoutMs,
        signal: req && req.chatAbortController ? req.chatAbortController.signal : null
      });
      } catch (fallbackErr) {
        if (_idleAborted) { const _ie = _idleErr(); persistPartialOnFail(_ie); markGenFailed(_ie); throw _ie; }
        if (req && req.chatAbortController && req.chatAbortController.signal.aborted) return await _finishCancelledMcp();
        persistPartialOnFail(fallbackErr);
        markGenFailed(fallbackErr);
        throw fallbackErr;
      }
    }
  } finally {
    if (_idleT) { clearInterval(_idleT); _idleT = null; }
  }

  // 1004-05 兜底：不管本轮有没有正文，生成结束就把快照标 done（空回复/异常也别让前端一直轮询）。
  // 有正文时上面落盘块会用最终 r.text 覆盖；这里先按已累积的 text 收尾。
  const _agFinal = activeGenMap.get(sessionId);
  if (_agFinal && !_agFinal.done) { _agFinal.done = true; _agFinal.ts = Date.now(); }
  // 工具循环跑完后，把「完整消息序列」捕获进 lastLLMMessages，
  // 让「当前请求上下文」如实展示带 tool_calls / tool 结果的真实链路（而非基础上下文）。
  try {
    const finalMsgs = r && r.finalMessages;
    if (Array.isArray(finalMsgs) && finalMsgs.length) {
      setLastLLMCapture(finalMsgs.map(m => {
        const cap = splitMultimodalContent(m.content);
        return {
          role: m.role,
          content: cap.content,
          images: cap.images && cap.images.length ? cap.images : undefined,
          attachments: cap.attachments || undefined,
          tool_calls: m.tool_calls || undefined,
          tool_call_id: m.tool_call_id || undefined,
          /* 10-29 #46：存档保留思考链（reasoning_content / Claude 思考块原样回传）——上游计 token，统计页并入「最近对话」 */
          reasoning_content: m.reasoning_content || undefined,
          thinking_blocks: (Array.isArray(m.thinking_blocks) && m.thinking_blocks.length) ? m.thinking_blocks : undefined,
          anthropic_content_blocks: (Array.isArray(m.anthropic_content_blocks) && m.anthropic_content_blocks.length) ? m.anthropic_content_blocks : undefined
        };
      }), new Date().toISOString(), sessionId, r && r.tools);
    }
  } catch (capErr) {
    console.warn("[mcp] 捕获最终上下文失败:", capErr.message);
  }

  // 提取 <memory>/<pin>/<wake>/<quiet> 标签：存记忆池并剥离，避免标签显示给用户
  let aiClean = (r && r.text) || "";
  const _tagNotes = [];   // 2026-10-28 第6项：新写法标签没写成的说明，回复落盘后追加 developer 消息
  if (aiClean) {
    // 对话侧 <wake>/<quiet> 调度必须用剥离前的原始文本解析；此前 MCP 分支只剥标签不落调度，
    // 对话内闹钟/免打扰静默失效（2026-09-11 修复），与非 MCP 路径（routes/chat.js）同口径。
    try {
      parseWakeTagAndSchedule(aiClean, sessionId);
    } catch (e) {
      console.warn("[mcp] 闹钟调度解析失败:", e.message);
    }
    try {
      const cleaned = await tagParser.extractAndStore(aiClean, { sessionId, notes: _tagNotes });
      if (typeof cleaned === "string" && cleaned) aiClean = cleaned;
    } catch (e) {
      console.warn("[mcp] 标签解析失败:", e.message);
    }
  }
  // 剥离工具回声（权威结果走 toolHistory，避免模型重复抄写/刷屏）
  aiClean = stripToolEchoBlocks(aiClean);

  // 2026-09-24 B3（M1 提级）：最终落盘版数据在函数级构造一次——时间线写回（下方 if 块内）
  // 与 SSE 终止帧（块外，try-catch 包裹）必须共用同一份。此前 storedText/timeline 映射都在
  // if 块内，终止帧直接引用会 ReferenceError 且被终止帧的 try-catch 静默吞掉
  // → 表现为"字段永远不下发、前端静默退回旧行为"，测试还可能假通过。
  // 1004-11：与落盘同口径——落盘 visibleStored 剥日记块，终止帧此前不剥 → 前端本地缓存
  // 含 [DIARY] 与时间线字节不一致（补拉每次校准）。这里统一剥掉。
  const _storedBase = stripToolEchoBlocks((r && r.text) ? r.text : (aiClean || ""));
  /* [位置:server.js·_storedDiary 子会话] [子会话不写日记] [2026-11-01 审查：报告正文若引用 [DIARY] 写法会真写日记文件；子会话不该动日记，只做「剥块」不做「落盘」] [注释时间 2026-11-01] */
  const _storedDiary = (_storedBase && !/^s_sub_/.test(String(sessionId || ""))) ? diaryLib.extractDiaryFromResponse(_storedBase) : { diaryContent: "", remainingText: _storedBase };

  const finalStoredText = _storedDiary.diaryContent ? _storedDiary.remainingText : _storedBase;
  const finalTimelinePayload = (r && Array.isArray(r.streamTimeline))
    ? r.streamTimeline.map(function (n) {
        if (!n || !n.type) return null;
        /* 2026-11-18：透传 ts（节点时刻）——极简主题思考行显示「Thought · 5s」；旧节点无 ts 则 undefined（JSON 序列化自动省略，前端自然降级不显示秒数） */
        if (n.type === "text") return { type: "text", text: String(n.text || ""), ts: n.ts };
        if (n.type === "tool" && n.tool) return { type: "tool", tool: n.tool, ts: n.ts };
        if (n.type === "reasoning") return n.text ? { type: "reasoning", text: String(n.text), ts: n.ts } : null;   // 1021：思考节点（仅显示用，小手机抽屉交替渲染）
        return null;
      }).filter(Boolean)
    : undefined;   // runWithTools 回退无 streamTimeline → 不下发，前端退回自己的映射

  // 修复：MCP 分支此前拦截了主流程的"AI 回复写回时间线"，导致刷新后回复丢失。
  // 这里把最终回复也写回当前会话的时间线。
  if (r && r.text) {
    try {
      // 1004-05：标记快照完成，前端补拉拿到最终内容
      const _agDone = activeGenMap.get(sessionId);
      if (_agDone) { _agDone.text = r.text; _agDone.reasoning = r.reasoning || _agDone.reasoning; _agDone.done = true; _agDone.persisted = true; _agDone.ts = Date.now(); }
      // 1004-06：服务端主动推送——iOS 后台会冻结前端 JS，前端 notify fetch 发不出去。
      // 落盘时检查该会话有无在线 SSE 订阅：无订阅=用户不在看这个会话（切后台/关页面）→ 直接发推送。
      try {
        const _subs = sseSubscribers.get(sessionId);
        const _watching = isClientWatching(sessionId);
        console.log("[push] reply-done 判定 session=" + sessionId + " watching=" + _watching + " subs=" + ((_subs && _subs.size) || 0));
        /* [位置:server.js·reply-done 推送] [回复完成推送默认关闭] [10-23：正在聊天页里聊，回复完成后仍收到系统通知（服务端只看 SSE 订阅判断在不在看，小手机页面不一定挂订阅，判不准）；先关掉，.env 设 REPLY_DONE_PUSH=1 才恢复；判断方案见需求文档] [注释时间 2026-10-23] */
        if (!_watching && readEnvValue("REPLY_DONE_PUSH") === "1" && !/^s_sub_/.test(String(sessionId || ""))) {   // 2026-10-27：子会话回复不推送（第 12 项）
          const _pushBody = String(r.text || "").replace(/<[^>]+>/g, "").replace(/[#*`>\n]/g, " ").trim().slice(0, 200);
          if (_pushBody) sendPushNotification({ title: "", body: _pushBody, sessionId, channel: "webpush" }).then(function (pr) { console.log("[push] 结果 " + JSON.stringify(pr)); }).catch(function (e) { console.error('[mcp-push] push failed:', e.message || e); });
        }
      } catch (e) { console.error('[mcp-push] check failed:', e.message || e); }
      // 方案二增量：以盘上为基同步请求差量（人设同步/去重补齐/重生成尾部对齐），
      // 不再拿请求消息数组全量重建覆盖——前端只带局部历史（分页/懒加载）也不会丢服务器完整历史。
      const reqMsgs = Array.isArray(kelivoMessages) && kelivoMessages.length
        ? kelivoMessages
        : (messages || body.messages || []);
      // 2026-09-23：透传重生成锚点 id（前端点「重新生成」时上报），服务端据此按 id 截断
      // 该 user 消息之后的全部时间线内容，替代原先「按内容尾部对齐」在中间重生成时清不干净的问题
      const syncRes = appendRequestMessages(sessionId, reqMsgs, { regenAnchorId: body.regen_anchor_id });
      /* 11-04 发送排队：本轮中途被取走的排队消息，落在用户本轮消息之后、AI 回复之前（id 沿用前端给的，下一次请求带上它不会重复） */
      try {
        const _inj = sendQueue.drainTaken(sessionId);
        if (_inj.length) appendMessages(sessionId, _inj.map(function (x) { return { id: x.id, role: "user", content: x.text, time: x.time }; }));
      } catch (e) { console.warn("[send-queue] 排队消息落盘失败:", e.message); }
      // 稳定 id 沿用（2026-09-22）：自建前端预生成 reply_msg_id 随请求上行，落盘沿用同一 id——
      // 回复落库前后端 id 一致，落库后、SSE 补拉前的编辑/删除也能被 /v1/timeline/sync 的 diff 分支按 id 定点命中。
      // 冲突兜底：盘上已存在同 id 则弃用客户端 id（appendMessages 回退服务端 uuid），防时间线出现重复 id。
      let replyMsgId = (typeof body.reply_msg_id === "string" && body.reply_msg_id.trim())
        ? body.reply_msg_id.trim().slice(0, 64) : null;
      if (replyMsgId && loadTimeline(sessionId).some(function (m) { return m && m.id === replyMsgId; })) replyMsgId = null;
      // 工具结果已经由 assistant.tools 结构化保存，不再额外写入旧式「【工具调用记录】」assistant 消息。
      const toAppend = [];
      // 富字段一并落时间线：reasoning/tools/tokens，跨设备刷新不再丢（前端 /v1/history 读取这些字段）。
      // 盘尾已有同内容回复（重试/重复写回）则跳过，不重复追写。
      // 存储用原始文本但去工具回声：保留 <wake>/<memory> 等标签作为上下文一部分；下发/回放仍用 aiClean。
      // 2026-09-24 B3：storedText/timeline 映射提级为函数级 finalStoredText/finalTimelinePayload（与终止帧共用）
      const storedText = finalStoredText;
      // 1005 修复：此前 finalStoredText 已剥过一次 DIARY，这里又对剥过的文本再提取一次 → 永远为空。
      // 改为直接复用首次提取的 _storedDiary。
      const _diaryResult = _storedDiary;
      const visibleStored = storedText;
      if (!tailHasReply(sessionId, visibleStored)) {
        if (_diaryResult.diaryContent) {
          const _diarySaved = diaryLib.appendDiaryEntry(_diaryResult.diaryContent, sessionId);
          toAppend.push({ role: "assistant", content: diaryLib.wrapDiaryTag(_diaryResult.diaryContent), kind: "diary", diary_id: (_diarySaved && _diarySaved.id) || undefined });
        }
        const _drMeta = req && req._diaryRecallMeta;
        toAppend.push({
          id: replyMsgId || undefined,
          // 1005 改：后端流水账落原始完整文本（r.text 含[DIARY]标签），不剥；下发前端时剥。
          role: "assistant", content: (r && r.text) ? r.text : aiClean, reasoning: r.reasoning || "", tools: r.toolHistory || [], tokens: r.usage || null,
          segments: (r.toolHistory && r.toolHistory.length) ? (r.segments || []).map(function(s){ return stripToolEchoBlocks(tagParser.stripTags(s)); }) : undefined,
          stream_timeline: finalTimelinePayload,   // 真实事件时间线：刷新时按 text/tool 原顺序重建（与终止帧下发同一份）
          recalled_diaries: (_drMeta && Array.isArray(_drMeta.hits) && _drMeta.hits.length) ? _drMeta.hits : undefined,
          diary_recall_debug: (_drMeta && _drMeta.debug) ? _drMeta.debug : undefined
        });
      }
      if (toAppend.length) { appendMessages(sessionId, toAppend); if (_tagNotes.length) appendMessages(sessionId, [{ role: "developer", content: _tagNotes.join("\n") }]); }
      console.log("[mcp] AI 回复已写回时间线 (session=" + (sessionId || "default") + ", chars=" + r.text.length + ", 补齐=" + syncRes.appended + ", 清尾=" + syncRes.removedTail + ", 追加=" + toAppend.length + ", rid=" + (replyMsgId ? replyMsgId.slice(0, 8) : "-") + ")");
    } catch (wr) {
      console.warn("[mcp] 写回时间线失败:", wr.message);
    }
  }

  // 缓存本次已生成的回复，供同 client_msg_id 的重复请求直接回放。
  if (aiClean && body && body.client_msg_id) {
    setRecentReply(String(body.client_msg_id).trim(), {
      text: aiClean, model, reasoning: r.reasoning || "", tools: r.toolHistory || [], usage: r.usage || null, ts: Date.now(),
      // 2026-09-24 B3（M2）：回放时 final 字段的数据源。text 保持 aiClean（剥标签版，回放下行
      // 正文与实时口径一致）；storedText（含标签，与时间线同源）单独存、专供 final_content——
      // 否则回放落盘=剥标签版 ≠ 时间线含标签版 → 补拉照样校准（回放是重试/断线重发的高频场景）。
      storedText: finalStoredText,
      streamTimeline: finalTimelinePayload || null
    });
  }

  // 把最终文本转成 OpenAI 兼容 SSE 流（工具轮次已结束，这里流式回传最终结果）
  if (body.stream === true) {
    if (streamStarted) {
      // 2026-09-13 审查修复：onEvent 逐轮流式回传后补终止 chunk——此前裸 end 无
      // finish_reason/usage/[DONE]，与 buildSSE 收尾口径不一致，依赖终止事件的客户端会卡住、usage 丢失
      try {
        reply.raw.write("data: " + JSON.stringify({
          id: "chatcmpl-mcp",
          object: "chat.completion.chunk",
          created: Math.floor(Date.now() / 1000),
          model,
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: (r && r.usage) || null,
          // 2026-09-24 B3：最终落盘版随流下发（与时间线写回共用 finalStoredText/finalTimelinePayload，
          // 见上方 M1 提级注释），自建前端据此落盘、与服务器时间线字节级一致。
          // 顶层字段第三方客户端忽略；空/undefined 时不下发，前端退回自己的映射（向后兼容）。
          ...(finalStoredText ? { final_content: finalStoredText } : {}),
          ...(finalTimelinePayload ? { final_stream_timeline: finalTimelinePayload } : {})
        }) + "\n\n");
        reply.raw.write("data: [DONE]\n\n");
      } catch (e) { /* client/stream cleanup */ }
      try { reply.raw.end(); } catch (e) { /* client/stream cleanup */ }
      return true;
    }   // 方案2：已用 onEvent 逐轮流式回传，避免 buildSSE 重复
    // 2026-09-24 B3：runWithTools 回退出口（未发过 SSE 才会走到）同样下发 final——与上方时间线
    // 写回共用同一份（runWithTools 无 streamTimeline → finalTimelinePayload 为 undefined 不下发）
    const stream = mcp.buildSSE(aiClean, { model, usage: r.usage, reasoning: r.reasoning, toolHistory: r.toolHistory, finalContent: finalStoredText || undefined, finalTimeline: finalTimelinePayload || undefined });
    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive"
    });
    const reader = stream.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        reply.raw.write(value);
      }
      reply.raw.end();
    } catch (e) {
      try { reply.raw.end(); } catch (e) { /* client/stream cleanup */ }
    }
    return true;
  }

  // 非流式：返回 OpenAI JSON
  reply.send({
    id: "chatcmpl-mcp",
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{
      index: 0,
      message: { role: "assistant", content: aiClean },
      finish_reason: "stop"
    }],
    usage: r.usage
  });
  return true;
}
// === MCP_TOOL_LOOP_END ===


// ========================
// 内部接口：记录唤醒事件
// ========================
// 2026-09-13 审查修复：唤醒事件幂等去重——HTTP 重试会把同一唤醒事件/回复重复落库
// （appendSpecialEvent 无内容查重，buildTimeline 的视图去重掩盖不了盘上累积）。
// 进程内指纹窗口 10 分钟：同会话+同内容组合的重复请求直接跳过。

// ========================
// 内部：小世界事件落时间线（2026-09-19 批6 D4）
// unified_server.py 在「用户写日记 / 经期开始结束」时回调：往「最新请求的会话」时间线末尾追加一条
// developer(kind=diary) 隐藏消息——前端不显示、模型可见（与 [唤醒] 块同一展示过滤口径）。
// 鉴权：/internal/ 路径统一走 X-Internal-Key（见顶部 onRequest 钩子），不另设账号。
// 最新会话口径 = 项目根 enhanced_messages*.json 中 mtime 最新者（重启不丢，与「最新请求」字面语义一致）。
// ========================
// 小世界事件总开关（2026-10-01 用户拍板：暂时关闭）。
// 开关文件：data/timeline-event.json —— 写 {"enabled":false} 即丢弃全部事件
// （不落时间线、不进模型上下文）；文件缺失或 enabled 不为 false 时保持原行为。
// 每次请求读一次文件判定，改完即时生效，无需重启 gateway。
function timelineEventEnabled() {
  try {
    const p = path.join(__dirname, "data", "timeline-event.json");
    if (!fs.existsSync(p)) return true;
    const j = JSON.parse(fs.readFileSync(p, "utf-8"));
    return (j && j.enabled === false) ? false : true;
  } catch (e) { return true; }
}
// 按谓词移除时间线消息（2026-10-01 通知撤回用）。
// 用 splice 原地删而非 filter：loadTimeline 返回的数组带 __fp（盘上指纹），
// filter 会产出新数组丢掉该属性，可能绕过 saveTimeline 的过期快照守卫；splice 保留数组身份与指纹。
function removeTimelineMessages(sessionId, predicate) {
  const tl = loadTimeline(sessionId);
  if (!Array.isArray(tl)) return 0;
  const hit = [];
  for (let i = tl.length - 1; i >= 0; i--) {
    let ok = false;
    try { ok = !!predicate(tl[i]); } catch (e) { ok = false; }
    if (ok) hit.push(i);
  }
  for (const i of hit) tl.splice(i, 1);
  if (hit.length) saveTimeline(tl, sessionId);
  return hit.length;
}
function latestRequestedSessionId() {
  let best = { mtimeMs: -1, sid: "default" };
  try {
    for (const f of fs.readdirSync(path.join(__dirname, TIMELINE_DIR_NAME))) {
      const m = f.match(/^enhanced_messages(?:[_-]([A-Za-z0-9_-]+))?\.json$/);
      if (!m) continue;
      let mt = 0;
      try { mt = fs.statSync(path.join(__dirname, TIMELINE_DIR_NAME, f)).mtimeMs; } catch (e) { continue; }
      if (mt > best.mtimeMs) best = { mtimeMs: mt, sid: m[1] || "default" };
    }
  } catch (e) { console.error('[server.js:2721]', e.message || e); }
  return best.sid;
}
function fmtEventDateTime(iso) {
  try {
    const p = getDatePartsInTimeZone(new Date(iso), TIME_ZONE);
    return p.month + "-" + p.day + " " + p.hour + ":" + p.minute;
  } catch (e) { return ""; }
}
// 状态机 worker 日志回调（1007-05）：state-worker 进程不直接写 compaction_log
//（避免与 gateway 双进程覆盖，日志唯一写者仍是 gateway），统一走这里更新。
// 鉴权沿用 /internal/ 的 X-Internal-Key（顶部 onRequest 钩子）。
app.post("/internal/state-log", async (req, reply) => {
  const entry = req.body || {};
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    return reply.send({ ok: false, error: "bad entry" });
  }
  try {
    const r = addCompactionLog(Object.assign({ action: "state" }, entry));
    return reply.send(r || { ok: true });
  } catch (err) {
    reply.code(500).send({ ok: false, error: (err && err.message) || String(err) });
  }
});

app.post("/internal/timeline-event", async (req, reply) => {
  try {
    const body = req.body || {};
    const type = String(body.type || "").trim();
    // 撤回通知（2026-10-01）：用户删日记后由 unified_server.py 回调。
    // 刻意放在通知开关判定**之前**——开关只管「要不要落新通知」，撤回是清理动作，
    // 即使通知已关闭也要能清掉历史遗留的失效通知。
    if (type === "diary_undo") {
      const undoSid = latestRequestedSessionId();
      const undoEid = (body.entry_id != null && String(body.entry_id) !== "") ? String(body.entry_id) : "";
      const undoT = body.time ? new Date(body.time) : null;
      const undoLabel = (undoT && !isNaN(undoT.getTime())) ? fmtEventDateTime(undoT.toISOString()) : "";
      const refKey = undoEid ? ("han_diary:" + undoEid) : "";
      const removed = removeTimelineMessages(undoSid, function (m) {
        if (!m || m.role !== "developer" || m.kind !== "diary") return false;
        // 新数据带 event_ref → 按 entry_id 精确匹配；老数据无 event_ref → 回退按时间标签匹配
        if (refKey) return m.event_ref === refKey;
        if (undoLabel) return String(m.content || "").indexOf("涵写了日记（" + undoLabel + "）") !== -1;
        return false;
      });
      console.log("[timeline-event] diary_undo entry_id=" + (undoEid || "-") + " 会话 " + undoSid + " 撤回=" + removed);
      return reply.send({ success: true, session: undoSid, removed: removed });
    }
    if (!timelineEventEnabled()) {
      console.log("[timeline-event] 开关已关闭，丢弃事件 type=" + type);
      return reply.send({ success: false, disabled: true, type: type });
    }
    const parsed = body.time ? new Date(body.time) : new Date();
    const timeIso = isNaN(parsed.getTime()) ? new Date().toISOString() : parsed.toISOString();
    const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ""));
    let content = "";
    let eventRef = "";   // 可回溯标记：删日记时据此精确撤回本条通知
    if (type === "han_diary") {
      content = "[小世界] 涵写了日记（" + fmtEventDateTime(timeIso) + "）";
      if (body.entry_id != null && String(body.entry_id) !== "") eventRef = "han_diary:" + String(body.entry_id);
    } else if (type === "period_start") {
      if (!isDate(body.start)) return reply.code(400).send({ error: "start 日期格式应为 YYYY-MM-DD" });
      content = "[小世界] 涵记录了经期开始（" + String(body.start).slice(5) + "）";
    } else if (type === "period_end") {
      if (!isDate(body.start) || !isDate(body.end)) return reply.code(400).send({ error: "start/end 日期格式应为 YYYY-MM-DD" });
      const days = Math.round((new Date(body.end) - new Date(body.start)) / 86400000) + 1;
      content = "[小世界] 涵记录了经期结束（" + String(body.start).slice(5) + "～" + String(body.end).slice(5) + "，共 " + days + " 天）";
    } else {
      return reply.code(400).send({ error: "未知事件类型：" + type });
    }
    const sid = latestRequestedSessionId();
    const added = appendMessages(sid, [{ role: "developer", kind: "diary", content, time: timeIso, event_ref: eventRef || undefined }], { silent: true });
    console.log("[timeline-event] " + type + " -> 会话 " + sid);
    reply.send({ success: true, session: sid, id: added[0] ? added[0].id : null });
  } catch (err) {
    console.error("[timeline-event] 落时间线失败:", err.message);
    reply.code(500).send({ error: err.message });
  }
});

// 日记落库唯一格式（2026-09-21 用户拍板）：[DIARY]日记内容[/DIARY]。
// 不管调用方传什么形态（裸正文/自带标签），剥净标签后统一重包裹；剥完为空则返回空串由调用方跳过。
function normalizeDiaryForStore(raw) {
  // 2026-10-22：统一交给 diaryLib.wrapDiaryTag（带「（日期 时间 diary）」时间行；入参已带时间行则沿用）
  return diaryLib.wrapDiaryTag(raw);
}

// wake-event v2 落库实现（2026-09-15 批3收尾抽出）：网关内唤醒调度器（lib/wake-scheduler.js）进程内直调，无 HTTP 入口。
function applyWakeEventV2(body) {
  try {
    const { session_id, speak, diary, diary_id: diaryId, push, event, tools, wake_block_id, reasoning, stream_timeline, tokens } = body || {};
    const evSession = typeof session_id === "string" && session_id.trim() ? String(session_id).trim() : null;
    const speakRaw = String(speak || "").trim();
    const diaryRaw = normalizeDiaryForStore(diary);
    const eventRaw = String(event || "").trim();
    const pushMeta = (push && typeof push === "object") ? push : null;
    const wakeTools = Array.isArray(tools) ? tools.filter(t => t && t.name) : [];
    const appended = [];
    if (diaryRaw) appended.push({ role: "assistant", content: diaryRaw, kind: "diary", diary_id: (diaryId != null) ? diaryId : undefined });
    // 2026-09-24（用户拍板 B 案）：时间线是流水账记录层，AI 所有输出原样入库不可改写（0920 拍板核心）。
    // [NO_ACTION] 开头的静默输出同样原样落 assistant 行、打 kind=noaction——
    // /v1/history 与 sidx 下发层按 kind 过滤（与 kind=diary 同款机制），前端不显示；
    // 服务端上下文重建（buildConversation 读盘上全量）仍能看到，AI 不再"失忆"上次的静默决定。
    // （旧拦截"跳过 [NO_ACTION] 原文"是 0829 加的，0920 拍板时漏撤，导致该类输出实际未入库。）
    if (speakRaw) {
      const msg = { role: "assistant", content: speakRaw };
      /* [位置:server.js·applyWakeEventV2 kind] [noaction 不在开头也打 kind] [2026-11-19：唤醒常先写 <trace> 再写 <noaction>，只认开头时 kind 空，首页活动卡读不到原因。判定在 lib/tag-actions.js·speakIsNoaction（先剥一个 <wake>，代码块里的不算）。正文原样落盘，不改写] [注释时间 2026-11-19] */
      if (require("./lib/tag-actions").speakIsNoaction(speakRaw)) msg.kind = "noaction";
      if (tokens) msg.tokens = tokens;   // 2026-11-01：唤醒 token 用量随回复落盘（抽屉统计行），静默消息与普通消息同待遇
      if (pushMeta) msg.push = pushMeta;
      if (wakeTools.length) msg.tools = wakeTools;
      // 2026-09-24 P3-3：唤醒思考链落盘（聊天链路 MCP 路径同样落 reasoning），前端刷新后可见思考链区块
      const wakeReasoning = typeof reasoning === "string" && reasoning.trim() ? String(reasoning).trim() : "";
      if (wakeReasoning) msg.reasoning = wakeReasoning;
      /* [位置:server.js·applyWakeEventV2 stream_timeline] [唤醒回复带时间线] [10-27：唤醒路径此前不写 stream_timeline，带工具的消息永远退化为思考工具全堆开头；routes/wake-chat.js 把 streamToolLoop 返回的时间线传过来，落盘同主聊天口径] [注释时间 2026-10-28] */
      if (Array.isArray(stream_timeline) && stream_timeline.length) msg.stream_timeline = stream_timeline;
      appended.push(msg);
    }
    // 2026-09-20 恢复判定回写：event=唤醒判定记录（发推/未发/失败，沿用文本格式，推送管理读端直接解析）
    // → developer 系统层消息落时间线，前端不显示（与 [唤醒] 块同层）
    if (eventRaw) appended.push({ role: "developer", content: eventRaw });
    if (appended.length) appendMessages(evSession, appended);
    // 静默但调过工具：工具记录回填到本次的 developer [唤醒] 块上，不丢工具痕迹。
    // 1008-19 修复：event 判定记录（发送成功/未推送）恒有值，原 !appended.length 判断是死代码，
    // AI 完全无正文输出（speak/diary 均空）但调过工具时工具痕迹会丢——改为按"有无 assistant 输出"判断。
    const hasAssistantOut = appended.some(function (m) { return m && m.role === "assistant"; });
    if (!hasAssistantOut && wakeTools.length && wake_block_id) {
      try { patchMessage(evSession, wake_block_id, { tools: wakeTools }); } catch (e) { console.error('[server.js:2847]', e.message || e); }
    }
    console.log(`[wake-event] v2 落库 (session ${evSession || "default"}, speak=${speakRaw ? 1 : 0}, diary=${diaryRaw ? 1 : 0}, push=${pushMeta ? 1 : 0}, event=${eventRaw ? 1 : 0}, tools=${wakeTools.length})`);
    return { ok: true, v2: true, appended: appended.length };
  } catch (err) {
    console.error("[wake-event] v2 落库失败:", err.message);
    return { ok: false, error: err.message };
  }
}

// ========================
// 读取 .env 值
// ========================
function readEnvValue(key) {
  // 批注 2026-07-30：Railway Variables 是云端部署的权威配置源；
  // 容器内 .env 只作兜底，避免管理页保存出的临时文件覆盖平台变量。
  if (IS_RAILWAY_RUNTIME && process.env[key]) return process.env[key];
  // 启动时已把 .env 读进内存缓存，避免热路径每次读盘；/admin/save 等写路径后已刷新。
  if (Object.prototype.hasOwnProperty.call(cachedEnv, key)) return cachedEnv[key];
  return process.env[key] || "";
}

function readEnvValueOrDefault(key, fallback) {
  const value = readEnvValue(key);
  return value === "" ? fallback : value;
}

// 日记共享模块（2026-09-26）：MCP 工具循环分支的 [DIARY] 提取/落库，与 routes/chat.js、
// lib/wake-scheduler.js 同一实现（lib/diary.js），杜绝三路径口径漂移。
// 依赖 readEnvValue，故在 .env 读取区之后初始化；请求期才被 handleMcpRequest 调用。
const diaryLib = require("./lib/diary")({ baseDir: __dirname, readEnvValue });
// 2026-10-03：日记 JSON 存储（data/diary.json）统一读写模块
const diaryStore = require("./lib/diary-store");

function normalizePositiveInteger(value, key, fallback) {
  const n = Number(value);
  if (Number.isFinite(n) && n >= 1) return String(Math.floor(n));
  return readEnvValueOrDefault(key, fallback);
}

function normalizeHour(value, key, fallback, min, max) {
  const n = Number(value);
  if (Number.isFinite(n) && n >= min && n <= max) return String(Math.floor(n));
  return readEnvValueOrDefault(key, fallback);
}

function normalizeBooleanString(value, key, fallback) {
  const raw = String(value ?? "").trim().toLowerCase();
  if (["true", "1", "yes", "on"].includes(raw)) return "true";
  if (["false", "0", "no", "off"].includes(raw)) return "false";
  return readEnvValueOrDefault(key, fallback);
}

function normalizePushProvider(value) {
  const raw = String(value || "").trim().toLowerCase();
  if (raw === "bark" || raw === "webpush") return raw;
  return readEnvValueOrDefault("PUSH_PROVIDER", "bark");
}

function normalizeWeatherUnits(value) {
  const raw = String(value || "").trim().toLowerCase();
  if (raw === "fahrenheit") return "fahrenheit";
  if (raw === "metric" || raw === "celsius") return "metric";
  // 空值或非法值：保留 .env 原配置，避免保存表单时把单位意外重置
  return readEnvValueOrDefault("WEATHER_UNITS", "metric");
}

function readDiaryEntries(limit) {
  // 2026-10-03：日记改存 data/diary.json（lib/diary-store）；返回 id 倒序（最新在前，兼容旧行为）
  const out = diaryStore.listEntries(__dirname).slice().sort((a, b) => b.id - a.id);
  return limit ? out.slice(0, limit) : out;
}

// ========================
// 管理台：修改日记（文件 + 时间线特殊事件同步）
// 编辑日记文件后，把时间线里同日的「醒来写了日记」特殊事件一并更新（旧事件「自动写了日记」同样匹配），
// 保证注入 LLM 上下文的内容与日记文件一致。
// ========================
// ========================
// HTTP Basic Auth
// ========================
// ========================
// 管理台会话（记住登录）
// ========================
const SESSION_MAX_AGE_DAYS = 30;
const SESSION_SECRET_FILE = path.join(__dirname, "data", "session_secret.txt");
let sessionSecret = null;
function getSessionSecret() {
  if (sessionSecret) return sessionSecret;
  try {
    const saved = fs.readFileSync(SESSION_SECRET_FILE, "utf-8").trim();
    if (saved) {
      sessionSecret = saved;
      return saved;
    }
  } catch (e) { console.error('[server.js:2942]', e.message || e); }
  sessionSecret = crypto.randomBytes(32).toString("hex");
  try {
    fs.writeFileSync(SESSION_SECRET_FILE, sessionSecret, { mode: 0o600 });
  } catch (e) { console.error('[server.js:2946]', e.message || e); }
  return sessionSecret;
}
// 签发管理台会话 token（有效期 30 天，HMAC-SHA256 签名；密钥持久化于 data/session_secret.txt）
function createSessionToken(maxAgeMs) {
  const exp = Date.now() + (maxAgeMs || SESSION_MAX_AGE_DAYS * 24 * 3600 * 1000);
  const payload = `${exp}.${process.env.ADMIN_USER}`;
  const sig = crypto.createHmac("sha256", getSessionSecret()).update(payload).digest("hex");
  return `${payload}.${sig}`;
}
function validSessionToken(token) {
  if (!token) return false;
  const parts = token.split(".");
  if (parts.length !== 3) return false;
  const [expS, user, sig] = parts;
  if (user !== process.env.ADMIN_USER) return false;
  if (!/^\d+$/.test(expS) || Number(expS) < Date.now()) return false;
  const expected = crypto.createHmac("sha256", getSessionSecret()).update(`${expS}.${user}`).digest("hex");
  // 非hex签名会让 Buffer.from(...,"hex") 解析成空/短buffer，timingSafeEqual 直接抛错变 500——先校验字符集，异常一律按 401 拒绝
  if (!/^[0-9a-f]+$/i.test(sig) || sig.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(sig, "hex"), Buffer.from(expected, "hex"));
}
function createCsrfToken() {
  return crypto.randomBytes(32).toString("hex");
}
function ensureCsrfCookie(req, reply) {
  const cookies = parseCookies(req.headers.cookie);
  if (cookies.admin_session && validSessionToken(cookies.admin_session) && !cookies.admin_csrf) {
    reply.header("Set-Cookie", `admin_csrf=${createCsrfToken()}; Path=/; Secure; SameSite=Lax; Max-Age=${SESSION_MAX_AGE_DAYS * 24 * 3600}`);
  }
}
function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try {
      out[key] = decodeURIComponent(val);
    } catch (e) {
      out[key] = val;
    }
  }
  return out;
}
function adminBasePath(req) {
  return req.url.startsWith("/heartbeat/admin") ? "/heartbeat/admin" : "/admin";
}
let _warnedNoAdminCred = false;
function isAuthorized(req) {
  const cookies = parseCookies(req.headers.cookie);
  if (cookies.admin_session && validSessionToken(cookies.admin_session)) return true;
  const auth = req.headers.authorization || "";
  const spIdx = auth.indexOf(" ");
  const scheme = spIdx >= 0 ? auth.slice(0, spIdx) : auth;
  const encoded = spIdx >= 0 ? auth.slice(spIdx + 1) : "";
  // 2026-09-22 审查 M6：scheme 按 HTTP 规范大小写不敏感（原 `!== "Basic"` 会拒掉 "basic"/"BASIC"，
  // 某些客户端/代理会改大小写）；同时改用 indexOf+slice 取凭据，不再依赖 split 的段数。
  if (scheme.toLowerCase() !== "basic" || !encoded) return false;
  const decoded = Buffer.from(encoded, "base64").toString();
  const colonIndex = decoded.indexOf(":");
  const user = decoded.substring(0, colonIndex);
  const password = decoded.substring(colonIndex + 1);
  // 2026-09-21 审查 H7：改恒定时间比较，与 validSessionToken 同标准；长度不等先拒（长度本身不构成秘密）
  const expUser = String(process.env.ADMIN_USER || "");
  const expPass = String(process.env.ADMIN_PASSWORD || "");
  // 2026-09-22 审查 M6：口令未配置时 fail-closed。原实现两者皆空时 `timingSafeEqual("","")` 为真，
  // 于是「空用户名 + 空密码」即可进入管理台（配置残缺的部署存在认证绕过）。
  if (!expUser || !expPass) {
    if (!_warnedNoAdminCred) {
      _warnedNoAdminCred = true;
      console.error("[auth] ADMIN_USER/ADMIN_PASSWORD 未配置，管理台已拒绝全部请求（fail-closed）");
    }
    return false;
  }
  const ok = user.length === expUser.length && password.length === expPass.length
    && crypto.timingSafeEqual(Buffer.from(user), Buffer.from(expUser))
    && crypto.timingSafeEqual(Buffer.from(password), Buffer.from(expPass));
  return ok;
}

function basicAuth(req, reply, done) {
  if (isAuthorized(req)) {
    ensureCsrfCookie(req, reply);
    done();
    return;
  }
  // 2026-09-21 审查 H7：带了凭据但错误才计失败（未带凭据的普通访问不计，避免浏览者把自己锁死）
  const authHeader = String(req.headers.authorization || "");
  if (authHeader.startsWith("Basic ") && authHeader.length > 6) {
    loginFail();
  }
  reply.code(401).header("WWW-Authenticate", 'Basic realm="Admin"').send("Unauthorized");
}

function mobileAuth(req, reply, done) {
  if (isAuthorized(req)) {
    ensureCsrfCookie(req, reply);
    done();
    return;
  }
  reply.redirect(adminBasePath(req) + "/mobile/login");
}

// 管理台 CSRF 双提交校验：仅当请求携带有效会话 cookie 时，要求 X-CSRF-Token 与 admin_csrf cookie 一致。
// 使用 Basic 认证的脚本/客户端不受影响；登录接口与 /internal/ 内部工具接口不参与校验。
app.addHook("preHandler", (req, reply, done) => {
  const url = req.url || "";
  const isAdmin = url.startsWith("/admin") || url.startsWith("/heartbeat/admin") || url.startsWith("/v1/") || url.startsWith("/papers/api/") || url.startsWith("/xie-diary/api/");
  if (!isAdmin) return done();
  const method = (req.method || "").toUpperCase();
  if (!["POST", "PUT", "DELETE", "PATCH"].includes(method)) return done();
  if (url.endsWith("/mobile/login")) return done();
  if (url.endsWith("/chat-login")) return done();
  // 聊天页语音接口：已过 mcpManageAuth 鉴权，豁免 CSRF（前端读 cookie 易错）
  if (url.endsWith("/admin/tts") || url.endsWith("/admin/voice-config")) return done();
  const cookies = parseCookies(req.headers.cookie);
  if (!(cookies.admin_session && validSessionToken(cookies.admin_session))) return done();
  const cookieToken = cookies.admin_csrf || "";
  const headerToken = String(req.headers["x-csrf-token"] || "");
  if (!cookieToken || !headerToken || cookieToken !== headerToken) {
    reply.code(403).type("text/plain").send("CSRF token invalid");
    return done();
  }
  return done();
});

const LOGIN_PAGE_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>管理台登录</title>
<style>
  *{box-sizing:border-box;margin:0;padding:0}
  body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;background:#f5f6fa;display:flex;align-items:center;justify-content:center;min-height:100vh;padding:20px}
  .card{width:100%;max-width:360px;background:#fff;border-radius:16px;padding:28px 24px;box-shadow:0 8px 30px rgba(0,0,0,.08)}
  h1{font-size:20px;margin-bottom:6px}
  p.sub{font-size:13px;color:#888;margin-bottom:24px}
  label{display:block;font-size:13px;color:#555;margin:14px 0 6px}
  input{width:100%;padding:11px 12px;border:1px solid #dde1e7;border-radius:10px;font-size:15px;outline:none}
  input:focus{border-color:#d8a8b0;box-shadow:0 0 0 3px rgba(216,168,176,0.25)}
  button{width:100%;margin-top:24px;padding:12px;border:none;border-radius:10px;background:#4a6cf7;color:#fff;font-size:16px;cursor:pointer}
  button:active{opacity:.85}
  .err{background:#fdecec;color:#c0392b;font-size:13px;padding:10px 12px;border-radius:8px;margin-top:16px}
  .hint{font-size:12px;color:#aaa;margin-top:14px;text-align:center}
</style>
</head>
<body>
  <form class="card" method="post" action="">
    <h1>管理台</h1>
    <p class="sub">登录后 30 天内免登录</p>
    <label>用户名</label>
    <input type="text" name="user" autocomplete="username" required autofocus>
    <label>密码</label>
    <input type="password" name="password" autocomplete="current-password" required>
    <!--ERROR-->
    <button type="submit">登 录</button>
    <p class="hint">登录状态保留 30 天，仅本机浏览器有效</p>
  </form>
</body>
</html>`;

// ========================
// 管理台登录接口
// ========================
// 批注 2026-09-13（审查 S3）：管理台登录防爆破。经两层反代后所有请求在 Node 侧同源
// （X-Real-IP 被二跳覆盖为 127.0.0.1，见 0913-02 审查 S2），无法按来源 IP 区分，
// 故按「账号」全局锁定：连续 5 次失败锁 15 分钟，成功登录即清零。个人系统单管理员账号，此口径够用。
const LOGIN_MAX_FAILS = 5;
const LOGIN_LOCK_MS = 15 * 60 * 1000;
let loginFails = 0;
let loginLockedUntil = 0;
function loginLocked() { return Date.now() < loginLockedUntil; }
function loginFail() {
  loginFails++;
  if (loginFails >= LOGIN_MAX_FAILS) {
    loginLockedUntil = Date.now() + LOGIN_LOCK_MS;
    loginFails = 0;
    console.warn("[login] 连续失败过多，管理台登录锁定 15 分钟");
  }
}
function loginOk() { loginFails = 0; loginLockedUntil = 0; }
function loginRemainingLockMinutes() { return Math.max(1, Math.ceil((loginLockedUntil - Date.now()) / 60000)); }

app.get("/admin/mobile/login", async (req, reply) => {
  reply.type("text/html").send(LOGIN_PAGE_HTML.replace("<!--ERROR-->", ""));
});

app.post("/admin/mobile/login", async (req, reply) => {
  if (loginLocked()) {
    await new Promise(r => setTimeout(r, 500));
    reply.type("text/html").send(LOGIN_PAGE_HTML.replace("<!--ERROR-->", '<div class="err">失败次数过多，已锁定 ' + loginRemainingLockMinutes() + ' 分钟</div>'));
    return;
  }
  const body = req.body || {};
  const ok = String(body.user || "") === process.env.ADMIN_USER
    && String(body.password || "") === process.env.ADMIN_PASSWORD;
  if (ok) {
    loginOk();
    const csrf = createCsrfToken();
    reply.header("Set-Cookie", [
      `admin_session=${createSessionToken()}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_MAX_AGE_DAYS * 24 * 3600}`,
      `admin_csrf=${csrf}; Path=/; Secure; SameSite=Lax; Max-Age=${SESSION_MAX_AGE_DAYS * 24 * 3600}`
    ]);
    reply.redirect(adminBasePath(req) + "/mobile");
    return;
  }
  await new Promise(r => setTimeout(r, 500));
  loginFail();
  reply.type("text/html").send(LOGIN_PAGE_HTML.replace("<!--ERROR-->", '<div class="err">用户名或密码错误</div>'));
});

// 聊天前端登录：复用管理台账号密码校验（JSON 接口，供 /chat 页做密码登录用）
app.post("/admin/chat-login", async (req, reply) => {
  if (loginLocked()) {
    return reply.code(429).send({ ok: false, error: "失败次数过多，已锁定 " + loginRemainingLockMinutes() + " 分钟" });
  }
  const body = req.body || {};
  console.log("[chat-login] got user=" + JSON.stringify(String(body.user || "")) + " pwLen=" + String(body.password || "").length + " at=" + new Date().toISOString());
  const ok = String(body.user || "") === process.env.ADMIN_USER
    && String(body.password || "") === process.env.ADMIN_PASSWORD;
  if (ok) {
    loginOk();
    // 让 /chat 页也能走管理台会话：登录成功后下发 admin_session + admin_csrf cookie，
    // chat.html 内置卡片即可直接调 /heartbeat/admin/*（cookie 认证 + CSRF 双提交）。
    const csrf = createCsrfToken();
    reply.header("Set-Cookie", [
      `admin_session=${createSessionToken()}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_MAX_AGE_DAYS * 24 * 3600}`,
      `admin_csrf=${csrf}; Path=/; Secure; SameSite=Lax; Max-Age=${SESSION_MAX_AGE_DAYS * 24 * 3600}`
    ]);
    reply.send({ ok: true });
    return;
  }
  await new Promise(r => setTimeout(r, 500));
  loginFail();
  console.log("[chat-login] rejected user=" + JSON.stringify(String(body.user || "") ));
  reply.code(401).send({ ok: false, error: "账号或密码错误" });
});

// [位置:server.js·POST /admin/chat-logout] [聊天页/小手机退出登录] [退出时让服务端把 admin_session / admin_csrf 两个 cookie 立即过期——admin_session 是 HttpOnly，前端 JS 删不掉，只能服务端下发过期 Set-Cookie] [注释时间 2026-10-21]
// 鉴权：不加白名单。它是 POST，走上面的 CSRF 钩子——只有带着有效 admin_session 且 X-CSRF-Token 与 admin_csrf 一致的请求才能退出，防跨站诱导退出。
// 只清当前这台设备的 cookie，不轮换会话密钥（改密才轮换，见 change-password），所以不影响她别的设备。
app.post("/admin/chat-logout", async (req, reply) => {
  const gone = "Path=/; Secure; SameSite=Lax; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT";
  reply.header("Set-Cookie", [
    "admin_session=; HttpOnly; " + gone,
    "admin_csrf=; " + gone
  ]);
  reply.send({ ok: true });
});

// [位置:server.js·GET /admin/session-check] [nginx auth_request 探测端点] [2026-11-10 晚：
// 日记/月历等锁内页面从 basic auth 换成挂小手机登录态——iOS/PWA 记不住 basic auth 凭据，
// 用户每次进日记都被弹原生密码框。nginx 锁内请求经 auth_request 转到这里：带有效 admin_session
// cookie → 204 放行；否则 401（不带 WWW-Authenticate，浏览器不会弹原生框：页面请求由 nginx
// 302 到 /login 中转页登录后跳回，锁内 API 由 nginx 回 JSON 401、小手机 phone-net 弹样式
// 登录框并自动重试）。GET 不参与 CSRF 校验（3557 钩子只拦写方法），本路由无 preHandler——
// 它本身就是鉴权探测器，勿加鉴权。]
app.get("/admin/session-check", async (req, reply) => {
  try {
    const cookies = parseCookies(req.headers.cookie);
    if (cookies.admin_session && validSessionToken(cookies.admin_session)) {
      return reply.code(204).send();
    }
  } catch (e) { /* cookie 解析异常按未登录处理 */ }
  reply.code(401).send();
});

/* [位置:server.js·GET /internal/shot-session] [给截图工具签发 1 小时短期登录态] [11-12：screenshot 老是截到登录页——无头浏览器没有 admin_session cookie；这里按 x-internal-key（顶部 /internal/ 钩子）签发，worker 只给本站域名注入，不用让 MCP 去读 session_secret] [注释时间 2026-11-12] */
app.get("/internal/shot-session", async (req, reply) => {
  const ttl = 3600 * 1000;
  const hosts = ["127.0.0.1", "localhost"];
  try { const h = new URL(readEnvValue("PUBLIC_BASE_URL") || "").hostname; if (h) hosts.push(h); } catch (e) { /* 没配就只放本机 */ }
  reply.send({ ok: true, hosts, session: createSessionToken(ttl), csrf: createCsrfToken(), expires_in: ttl / 1000 });
});

// 修改登录密码（管理台/聊天页共用）：校验旧密码，写回 .env 并热更新 process.env
app.post("/admin/change-password", { preHandler: basicAuth }, async (req, reply) => {
  try {
    const body = req.body || {};
    const oldPw = String(body.old_password || "");
    const newPw = String(body.new_password || "").trim();
    if (oldPw !== (process.env.ADMIN_PASSWORD || "")) {
      return reply.code(400).send({ ok: false, error: "旧密码不正确" });
    }
    if (!newPw) return reply.code(400).send({ ok: false, error: "新密码不能为空" });
    if (newPw.length < 4) return reply.code(400).send({ ok: false, error: "新密码至少 4 位" });
    await writeEnvUpdates({ ADMIN_PASSWORD: newPw });
    process.env.ADMIN_PASSWORD = newPw;   // 热生效：basicAuth/chat-login 直接读取该值
    // 批注 2026-09-13（审查 S5）：改密成功即轮换会话密钥——所有已签发的 admin_session
    // （HMAC 用旧密钥）立即失效，包括可能已泄漏的 token；所有设备需重新登录（预期行为）。
    sessionSecret = crypto.randomBytes(32).toString("hex");
    try {
      fs.writeFileSync(SESSION_SECRET_FILE, sessionSecret, { mode: 0o600 });
    } catch (e) {
      console.error("[change-password] 轮换会话密钥失败:", e.message);
    }
    console.log("[change-password] 登录密码已更新，会话密钥已轮换（所有登录态失效）");
    reply.send({ ok: true });
  } catch (err) { reply.code(500).send({ error: err.message }); }
});

// ========================
// 管理页面 GET /admin
// ========================
// 管理台入口：桌面版已移除，统一跳转到移动端管理台
app.get("/admin", { preHandler: mobileAuth }, async (req, reply) => {
  reply.redirect(adminBasePath(req) + "/mobile");
});

app.post("/admin/save", { preHandler: basicAuth }, async (req, reply) => {
  try {
    const {
      target_url,
      target_key,
      gateway_api_key,
      model_name,
      bark_key,
      custom_icon,
      day_wake_after,
      night_wake_after,
      day_check_interval,
      night_check_interval,
      wake_day_start_hour,
      wake_day_end_hour,
      weather_enabled,
      weather_location_name,
      weather_lat,
      weather_lon,
      weather_units,
      all_public_api,
      push_provider,
      user_display_name,
      ai_display_name,
      diary_enabled
    } = req.body || {};

    if (!target_url || !model_name) {
      return reply.code(400).send({ error: "target_url / model_name 必填" });
    }

    const finalTargetKey = target_key || readEnvValue("TARGET_API_KEY");
    const finalGatewayKey = gateway_api_key || readEnvValue("GATEWAY_API_KEY");
    const finalBarkKey = bark_key || readEnvValue("BARK_KEY");

    // 批注 2026-06-26：公开版把唤醒策略和天气信息开放到管理页；保存时做轻量校验，避免空值把运行中的唤醒节奏写坏。
    // 批注 2026-07-15：GATEWAY_API_KEY 是公开 /v1 的客户端鉴权 key，不能和上游 TARGET_API_KEY 混在一起展示或返回。
    await writeEnvUpdates({
      TARGET_API_URL: target_url,
      TARGET_API_KEY: finalTargetKey,
      GATEWAY_API_KEY: finalGatewayKey,
      MODEL_NAME: model_name,
      BARK_KEY: finalBarkKey,
      CUSTOM_ICON_URL: custom_icon ?? readEnvValue("CUSTOM_ICON_URL"),
      DAY_WAKE_AFTER_MINUTES: normalizePositiveInteger(day_wake_after, "DAY_WAKE_AFTER_MINUTES", "60"),
      NIGHT_WAKE_AFTER_MINUTES: normalizePositiveInteger(night_wake_after, "NIGHT_WAKE_AFTER_MINUTES", "180"),
      DAY_CHECK_INTERVAL_MINUTES: normalizePositiveInteger(day_check_interval, "DAY_CHECK_INTERVAL_MINUTES", "60"),
      NIGHT_CHECK_INTERVAL_MINUTES: normalizePositiveInteger(night_check_interval, "NIGHT_CHECK_INTERVAL_MINUTES", "180"),
      WAKE_DAY_START_HOUR: normalizeHour(wake_day_start_hour, "WAKE_DAY_START_HOUR", "10", 0, 23),
      WAKE_DAY_END_HOUR: normalizeHour(wake_day_end_hour, "WAKE_DAY_END_HOUR", "24", 1, 24),
      WEATHER_ENABLED: normalizeBooleanString(weather_enabled, "WEATHER_ENABLED", "false"),
      WEATHER_LOCATION_NAME: weather_location_name ?? readEnvValue("WEATHER_LOCATION_NAME"),
      WEATHER_LAT: weather_lat ?? readEnvValue("WEATHER_LAT"),
      WEATHER_LON: weather_lon ?? readEnvValue("WEATHER_LON"),
      WEATHER_UNITS: normalizeWeatherUnits(weather_units),
      ALLOW_PUBLIC_API: normalizeBooleanString(all_public_api, "ALLOW_PUBLIC_API", "false"),
      PUSH_PROVIDER: normalizePushProvider(push_provider),
      USER_DISPLAY_NAME: user_display_name ?? readEnvValue("USER_DISPLAY_NAME"),
      AI_DISPLAY_NAME: ai_display_name ?? readEnvValue("AI_DISPLAY_NAME"),
      DIARY_ENABLED: normalizeBooleanString(diary_enabled, "DIARY_ENABLED", "true"),
      ADMIN_USER: readEnvValue("ADMIN_USER"),
      ADMIN_PASSWORD: readEnvValue("ADMIN_PASSWORD")
    });
    console.log("\n✅ .env 已更新（热生效，无需重启）\n");

    if (wantsJsonResponse(req)) {
      return reply.send({ success: true });
    }

    reply.type("text/html").send(`<!DOCTYPE html>
<html lang="zh">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>已保存</title></head>
<body style="text-align:center;font-family:-apple-system,sans-serif;padding:40px;">
  <h2>✅ 配置已保存</h2>
  <p>现在可以返回管理页，点击重启按钮让新配置生效。</p>
  <a href="/admin">← 返回设置</a>
</body></html>`);
  } catch (err) {
    console.error(err);
    reply.code(500).send({ error: err.message });
  }
});

// ========================
// 网易云管理接口（2026-11-03 server.js 拆分批 3：整段原 3823-3942 行已拆到 routes/netease-admin.js，逻辑未改）
// ========================
require("./routes/netease-admin")(app, { basicAuth, readNetEaseEnv, readNeteaseSession, writeNeteaseSession, fetchNeteaseAccount, NETEASE_SESSION_FILE, TIME_ZONE, formatDateTimeInTimeZone });

// ========================
// 管理页一键重启
// ========================
// POST /admin/restart 已于 2026-12-01 批 6a 拆到 routes/admin-ops.js（与 alerts/backup 一起挂载）

// ========================

// ========================
// 记忆管理 API
// ========================

// 记忆语义检索（MCP 工具调用，AI 主动检索记忆；只读，不触碰冷却/浮现状态）

// ========================
// 心动时刻同步（heart 网页为唯一真源，记忆池只做检索镜像）
// ========================
// 按网页 id (source_moment_id) 增量同步：新增 / 更新 / 复活




// ========================
// 记忆池（8 分类结构化记忆）管理
// ========================
// Memory V2 admission（C5）：惰性轻量初始化，失败仅停用 V2（v2_enabled 默认 false，旧池行为不变）
// 2026-09-28：V2 记忆向量后台预热（启动 8s + 每 10 分钟增量，对齐旧池机制；新增即算由 memory-v2 写入路径负责）
try { require("./memory/memory-v2-vectors").startWarmup(); } catch (e) { console.warn("[memory-v2] 向量预热启动失败:", e.message); }

let memoryV2Admission = null;
try {
  memoryV2Admission = require("./memory/memory-admission").createAdmission({});
} catch (err) {
  console.warn("[memory-v2] admission 初始化失败，V2 停用:", err.message);
}

require("./routes/memory-internal")(app, {
  contextReplacements,
  getMemoryV2Admission: () => memoryV2Admission,
});

// 按 msg_id 直捞时间线原文（11-08：蒸馏出处抓拍、重跑查证共用；时间线快照会被清理，活着的才能捞到）
const { createMessageLookup } = require("./lib/message-lookup");
const msgLookup = createMessageLookup({ baseDir: __dirname });

// 记忆蒸馏调度器（1002 记忆改造 §8 第 3 项）：配置 data/memory_distill_config.json；路由 /admin/memory-distill/*
// 3.1 配置+调度骨架+手动触发；3.2 起分批/预取/抽取/校验/落待审接入
let memoryDistill = null;
let memorySummary = null;
let memoryBackfill = null;
try {
  memoryDistill = require("./lib/memory-distill")({
    baseDir: __dirname,
    addCompactionLog: addCompactionLog,
    persistCompactionLogs: persistCompactionLogs,
    // 3.3 预取通道：直接调 contextReplacements.searchContextEnhanced（11-09 起 AI 的内容检索已改走 /internal/search，这条是后台专用）
    searchContext: function (q, o) { return contextReplacements.searchContextEnhanced(q, o); },
    // 11-08：按 evidence uuid 直捞时间线原文（证据没命中时抓拍出处，记忆自带 quote）
    lookupMessage: msgLookup.lookup,
    // 3.6 落待审通道：Memory V2 admission 单例（promotion 通道一律进 review，不直接入池）
    admission: memoryV2Admission,
  });
  } catch (err) { console.warn("[memory-distill] 初始化失败，蒸馏停用:", err.message); }

  // 两块 LLM 总结调度器（1002 记忆改造 §8 第 6 项）：Core Identity / Long-term Understanding
  // 选材 = 记忆池全部活跃记忆（rule→Core，fact→Understanding），不是置顶几条；
  // 每晚定时按指纹判断：池子没变就不调 LLM，变了才重生成并写缓存。
  try {
    memorySummary = require("./lib/memory-summary")({
      baseDir: __dirname,
      addCompactionLog: addCompactionLog,
      persistCompactionLogs: persistCompactionLogs,
    });
  } catch (err) { console.warn("[memory-summary] 初始化失败，两块总结停用:", err.message); }

  // 老数据重跑（1002 记忆改造 §8 第 5 项；2026-11-08 重构为「记忆清洗器」）：
  // 六动作 keep/tag/update/supplement/merge/sink 全部落待审（sink 通过=旧条归档，不再写建议列表）；
  // 输入一行一条带出处（记忆自带 quote），模型拿不准可用 memory_search / context_search（后台 JSON 协议里的名字，不是 MCP 工具）查证（上限 10 轮）。
  try {
    memoryBackfill = require("./lib/memory-backfill")({
      baseDir: __dirname,
      addCompactionLog: addCompactionLog,
      persistCompactionLogs: persistCompactionLogs,
      // context_search（后台 JSON 协议名）：与蒸馏同源，直接调 searchContextEnhanced
      searchContext: function (q, o) { return contextReplacements.searchContextEnhanced(q, o); },
      // memory_search：池内检索（查全局重复/矛盾），数据源与 MCP memory_search 同款（V2 + retrieveHybrid）
      memorySearch: async function (q, limit) {
        const { createStore } = require("./memory/memory-v2");
        const v2vectors = require("./memory/memory-v2-vectors");
        const rows = createStore({ config: {} }).list({ status: "active" });
        return v2vectors.retrieveHybrid(rows, String(q || "").trim(), { topK: Math.max(1, Math.min(10, Number(limit) || 5)) });
      },
      // 3.6 同款落待审通道：Memory V2 admission 单例（promotion 通道一律进 review）
      admission: memoryV2Admission,
    });
  } catch (err) { console.warn("[memory-backfill] 初始化失败，老数据重跑停用:", err.message); }

// 2026-09-28：V1 记忆池删除——旧池静默迁移（startMemoryBackgroundMigration）与 routes/memory-pool 挂载已移除

// 记忆流水线 judge 判定提示词（2026-11-03 server.js 拆分批 4c：3 条路由 + judgeAdapter 已拆到 routes/memory-judge-prompt.js，逻辑未改）
require("./routes/memory-judge-prompt")(app, { basicAuth, admission: memoryV2Admission, baseDir: __dirname });
require("./routes/memory-review")(app, {
  basicAuth,
  admission: memoryV2Admission,
  // 11-08：backfill 卡通过后新条继承已跑标记（防止替换出的新 id 立刻被下一批重选中）
  onBackfillResolved: function (info) {
    try {
      if (memoryBackfill && info && info.new_id) {
        const oldIds = (Array.isArray(info.old) ? info.old : []).map(function (x) { return x && x.old_id; }).filter(Boolean);
        const r = memoryBackfill.inheritDone(oldIds, info.new_id);
        if (r.ok) addCompactionLog({ action: "system", label: "后台任务", status: "success", message: "[memory-backfill] 新记忆 " + info.new_id + " 继承已跑标记（" + r.done_at + "）" });
      }
    } catch (e) { console.warn("[memory-review] inheritDone 失败:", e.message); }
  },
});
// 记忆 V2 管理台：集合查看 + 聊天页入池（manual_review 走流水线进 review）
require("./routes/memory-v2-admin")(app, { basicAuth, admission: memoryV2Admission, baseDir: __dirname });
// 聊天页主题云同步 + 背景图/头像转存（/v1/themes, /v1/upload-image, /uploads/:file）
require("./routes/themes")(app, { baseDir: __dirname });
// 1019 Anthropic 原生协议翻译代理（/internal/anthropic/chat/completions，x-internal-key 鉴权由全局钩子负责）：
// claude 供应商的 api_url 指向本路由后，主链路/MCP 工具循环/后台 postChatStream 三处出口不用改。
require("./routes/anthropic-proxy")(app, { baseDir: __dirname });
require("./routes/send-queue")(app, { baseDir: __dirname, activeGenMap });   // 11-04 发送排队
// 1021：Gemini / ChatGPT 订阅账号的翻译代理（主链路只会说 OpenAI 协议）
require("./routes/oauth-proxy")(app, { baseDir: __dirname });
/* [位置:server.js·生图生视频注册] [订阅出图出片链路] [11-17 拍板先只做后端接口：POST /v1/media/gen（kind=image|video）、GET /v1/media/gen/:id、GET /v1/media/items、POST /v1/media/collect、POST /v1/media/prune；入口页后面单说] [注释时间 2026-11-17] */
require("./routes/media-gen")(app, { baseDir: __dirname });

// ===== 相关记忆注入配置/预览 + 两块总结版本存档（2026-11-03 server.js 拆分批 4b：整段（原 4364-4470 行，7 条路由 + _SUMMARY_HIST_* 三个小函数）已拆到 routes/memory-summary-tools.js，逻辑未改）=====
require("./routes/memory-summary-tools")(app, { basicAuth, baseDir: __dirname });

// ========================
// 记忆蒸馏 / 两块总结 / 老数据重跑 管理接口（2026-11-03 server.js 拆分批 4a：整段（原 4481-4710 行 + requireDistill）已拆到 routes/memory-pipelines.js，逻辑未改；三个调度器对象已在上面赋值，按值传入）
// ========================
require("./routes/memory-pipelines")(app, { basicAuth, memoryDistill, memorySummary, memoryBackfill });

// ========================
// 推送管理（时间线里的推送回显）
// ========================
// 解析推送回显内容
// 2026-09-22 审查 R19：注入 loadTimeline/saveTimeline，让推送编辑/删除走时间线四道守卫 + 快照指纹
// 2026-10-06 1006-03 恢复：df1b765 误删 routes/push-events.js 与挂载行，前端推送管理卡仍在调用，恢复挂载
require("./routes/push-events")(app, { basicAuth, baseDir: __dirname, loadTimeline, saveTimeline, sendPushNotification });
// 10-20 第十七轮：小手机「AI 在做什么」卡只读接口（唤醒回执 + 最近工具调用，无写副作用）
require("./routes/phone-activity")(app, { basicAuth, baseDir: __dirname });
// 1021：小手机设置页「网络」分组后端（火种 VPN 登录 + 机场订阅导入）；凭证只在服务端流动，状态接口不回显
require("./routes/network-admin")(app, { basicAuth, baseDir: __dirname });
// 1021：会话级 MCP 工具开关（聊天页「+」面板的 MCP 入口；全局开关仍在 /admin/mcp/servers）
require("./routes/session-mcp")(app, { basicAuth, baseDir: __dirname });
// 2026-10-27 会话进展状态（进行中/待回复/待反馈/已完成）读写，AI 用 <status> 标签写（lib/tag-parser → lib/session-meta）
// 2026-11-06 闹钟浮球：多传 wakeScheduler，删闹钟后立刻重挂定时器
require("./routes/session-status")(app, { basicAuth, wakeScheduler });
// 2026-10-27 工具集：本机自建 MCP 服务器的工具清单 + 工具说明/参数覆盖（小手机桌面「工具集」；8771 那台仍走上面的 /admin/tools）
require("./routes/mcp-tool-overrides")(app, { basicAuth, baseDir: __dirname });
// 2026-10-28 随手记：工作流/00用户随手记 当数据文件，小手机「我的」里读/加/划掉（已完成）
require("./routes/jotter")(app, { basicAuth, baseDir: __dirname });
// 2026-11-01 颜文字：表情面板「颜文字」标签页的清单，存 data/kaomoji.json（长按编辑/置顶/删除、可新增），见 routes/kaomoji.js
require("./routes/kaomoji")(app, { basicAuth, baseDir: __dirname });
// 2026-11-21 世界书（动态注入指令）：存 data/worldbook.json，增删改查+注入开关，出站前按开关动态注入不落盘，见 routes/worldbook.js、lib/worldbook.js
require("./routes/worldbook")(app, { basicAuth, baseDir: __dirname });
// 2026-11-08 表情包管理：表情面板「表情包」页上传（识图自动生成 id/描述/tags，跟「图片转写」同款模型）
//   + 长按移到最前/改描述/删除（全量回存），见 routes/stickers.js
require("./routes/stickers")(app, { basicAuth, baseDir: __dirname });
// 2026-11-05 聊天主题配置云同步：气泡主题/输入框/背景/字体字号等存 data/chat-theme.json，手机以云端为准，见 routes/theme-sync.js
require("./routes/theme-sync")(app, { basicAuth, baseDir: __dirname });
// 2026-10-23 相册：照片引用存 data/album.json，小手机用 /v1/album*，AI 工具 album 用 /internal/album*（见 lib/album.js、routes/album.js）
require("./lib/album").init({ baseDir: __dirname, loadTimeline });
require("./routes/album")(app, {});
// 2026-11-07 痕迹页（小手机「痕迹」app，桌面第三页游戏胶囊位）：trace_notes 列表+关键词+召回文案、msg_id 上下文窗口（逻辑在 routes/trace-notes.js，与召回同源）
require("./routes/trace-notes")(app, { loadTimeline, normalizeContentToText, isRealMessageForTimeline });
/* [位置:server.js·挂载] [命中页接口] [11-14 随手记15：召回命中记录列表（context-v2-runtime 钩子月度 jsonl + 时间线历史浮现增量索引），给小手机痕迹页「命中」分段；上下文窗口复用上面 trace-notes 的 /v1/trace-context（新增 at 时间锚定）] [注释时间 2026-11-14] */
require("./routes/recall-hits")(app, { loadTimeline, normalizeContentToText, isRealMessageForTimeline });
// 2026-10-23 唤醒订阅（第 9 条）：手机「唤醒设置」的开关接口，数据与规则见 lib/wake-subs.js
// 2026-10-23 语音消息：千问 Omni 转写+标注（豆包识别下线），见 lib/voice-msg.js
require("./routes/voice-msg")(app, { auth: mcpManageAuth });
// 2026-10-27 图片转写：用途模型走 /admin/model-roles，这里只管提示词
require("./routes/image-desc")(app, { auth: mcpManageAuth });
// 2026-10-24 供应商里某个模型「走代理」：本机转发口，经火种 VPN 出口发出去（需求 37，见 routes/http-proxy.js / lib/upstream-target.js）
require("./routes/http-proxy")(app, { baseDir: __dirname });
// 2026-10-23 月历每天的统计（需求 44）：GET /v1/daily-stats?month=YYYY-MM，按时间线现状算，见 lib/daily-stats.js
require("./routes/daily-stats")(app, { baseDir: __dirname });
// 2026-10-23 订阅事件叫醒（第 9 条第二步）：unified-backend 回调 /internal/wake-event {key}（x-internal-key 由全局 /internal hook 验）；相册由 album.onChange 直接触发（只认她自己放的）
try { const mg = require("./lib/wake-subs").migrateSleepIntoEvent(); if (mg && mg.migrated) console.log("[sleep-wake] 一次性迁移：旧睡眠唤醒名单并入事件唤醒名单 →", mg.migrated.join("、") || "（空）"); else if (mg && mg.error) console.warn("[sleep-wake] 迁移失败:", mg.error); } catch (e) { console.warn("[sleep-wake] 迁移异常:", e.message); }   // 2026-11-10 睡眠唤醒并入事件唤醒（同一份名单），必须在 wakeEvents 之前
const wakeEvents = require("./lib/wake-events")({ baseDir: __dirname, wakeSubs: require("./lib/wake-subs"), fire: wakeScheduler.fireEvent });   // 2026-11-10 去掉合并窗口：事件一来立刻叫（lib/wake-events.js）
try { require("./lib/location-detect")({ baseDir: __dirname, notify: function (k) { return wakeEvents.notify(k); }, getToken: function () { return readEnvValue("PHONE_STATE_TOKEN") || ""; } }).start(); } catch (e) { console.warn("[location-detect] 启动失败:", e.message); }   // 11-04 位置变了叫醒（1 小时内最多一次）
// 2026-11-09：lib/sleep-detect.js（按手机 App 记录猜睡着/醒来）不再启动——手机上报不准，睡眠改由聊天判断（睡眠唤醒，见 wake-scheduler 的 getSleepStart），醒来改为她自己设的每天闹钟。文件保留备查。
require("./routes/wake-subs")(app, { wakeScheduler, wakeEvents, wakeSchedule, parseWakeTarget, formatDateTimeInTimeZone, TIME_ZONE, baseDir: __dirname }); // 批 6a 并入 wake-event 与 wake-alarms
try {
  require("./lib/album").get().onChange(function (ev) { if (ev && ev.type === "add" && ev.item && ev.item.by === "her") wakeEvents.notify("album"); });
} catch (e) { console.warn("[wake-events] 相册事件挂接失败:", e.message); }

// 2026-10-25 子智能体（需求单 26 重设计版）：8771 的 subagent 工具转调这三口（鉴权走全局 /internal hook 的 x-internal-key）。
// 引擎 lib/subagent-runner.js：子会话只带云服务器+DeepSeek搜索，跑完按 <标签> 出报告、自动归档、
// 会话名加「子进程 · 」前缀；状态全落盘 data/subagent/<sid>.json，重启后 running→interrupted 惰性判定。
const subagentLegacy = require("./lib/subagent-runner")({
  baseDir: __dirname,
  readEnvValue,
  appendMessages,
  streamToolLoop: mcp.streamToolLoop,
  normalizeContentToText
});
/* [位置:server.js·subagentRunner 引擎分发] [子智能体 = 用预设开的普通会话] [10-27（需求单第 12 项）：新引擎 lib/subagent-preset-runner.js 用 from-preset 建会话 + 内部发普通聊天请求，报告/log 读时间线，与普通会话同一条流水线；旧引擎保留，老的 s_sub_ 会话（有 data/subagent 记录）继续走旧引擎；data/subagent-engine.json {"engine":"legacy"} 可一键切回旧引擎，不用重启] [注释时间 2026-10-27] */
const subagentPreset = require("./lib/subagent-preset-runner")({
  baseDir: __dirname,
  readEnvValue,
  inject: (o) => app.inject(o),
  loadTimeline,
  getGen: (sid) => activeGenMap.get(sid)
});
const subagentRunner = require("./lib/subagent-engine")({ legacy: subagentLegacy, preset: subagentPreset, baseDir: __dirname });
// /internal/subagent/*（5 条）已于 2026-12-01 批 6a 并入 routes/session-misc.js

// 2026-10-25 wake 工具（多闹钟 + daily 循环）：8771 转调这四口；旧 <wake> 单槽标签不动，两套并存。
// 工具设的闹钟不受她发言影响（产品确定写死），取消只走 delete/clear。
// /internal/wake-alarms/*（5 条）已于 2026-12-01 批 6a 并入 routes/wake-subs.js



// 2026-10-08 方案A：压缩块内容/启停变化 → 对应会话快照全量重建。
// 快照 content 冻结了 rep 块（摘要），块被撤销/停用/隐藏/改正文而快照不重建 = 改动永远不生效。
function snapshotSessionOfBlock(id) {
  try {
    const it = contextReplacements.loadItems().find(function (x) { return x && x.id === id; });
    return (it && it.session) ? String(it.session) : "";
  } catch (e) { return ""; }
}
function invalidateSnapshotForSession(sid, reason) {
  if (!sid) return;
  try {
    require("./context/context-snapshot-v2").markStale(__dirname, sid, reason);
    console.log("[ctx-snapshot-v2] 压缩块变化已标快照失效 session=" + sid + " reason=" + reason);
  } catch (e) {
    console.warn("[ctx-snapshot-v2] 压缩块变化标失效失败:", e && e.message);
  }
}






/* [位置:server.js·MANAGED_SERVICES] [后台页服务清单：补齐用途 desc、新增记忆外包工 MCP 与手机状态上报、修正网易云 systemd 名] [2026-11-28] [注释时间 2026-11-28] */
const MANAGED_SERVICES = [
  { name: "gateway", type: "pm2", label: "聊天主网关", desc: "小手机聊天、唤醒、记忆池与笔记本总入口" },
  { name: "state-worker", type: "pm2", label: "状态机后台", desc: "独立跑会话状态机压缩，不卡主聊天" },
  { name: "mcp-tools", type: "systemd", label: "小机工具集 MCP（8771）", desc: "聊天 AI 调用的笔记、记忆、日历、相册等工具" },
  { name: "memory-worker-mcp", type: "pm2", label: "记忆外包工 MCP（8782）", desc: "给外包免费 AI 跑每日蒸馏和门卫评分" },
  { name: "unified-backend", type: "systemd", label: "小世界后端（8777）", desc: "待办、涵的日记、月历经期、五子棋等小应用" },
  { name: "phone-api", type: "systemd", label: "手机状态上报（8080）", desc: "接收手机电量、天气与 App 使用记录" },
  { name: "netease-music", type: "systemd", label: "网易云音乐 MCP（3303）", desc: "查歌、拉歌词、推歌到小手机播放" },
  { name: "yun-mcp-v2", type: "systemd", label: "云文件助手 MCP（9010）", desc: "读写服务器代码、截图与派子智能体" },
  { name: "email-mcp", type: "pm2", label: "邮箱 MCP", desc: "收发邮件服务" },
  { name: "zzf-mcp", type: "systemd", label: "远程玩具 MCP（8890）", desc: "远程玩具控制服务" },
  { name: "nginx", type: "systemd", label: "nginx 入口（80/443）", desc: "全站 HTTPS 域名反代与静态页面分发" },
  { name: "embed-server", type: "pm2", label: "本地向量服务", desc: "旧本地向量模型服务（已改用云端，备启）" },
  { name: "spicy-monopoly", type: "port", port: 8773, label: "涩涩大富翁 MCP（8773）", desc: "大富翁小游戏 MCP（备启）", cmd: `cd ${PROJECT_ROOT}/spicy-monopoly && SPICY_MONOPOLY_MCP_TRANSPORT=streamable-http SPICY_MONOPOLY_MCP_HOST=0.0.0.0 SPICY_MONOPOLY_MCP_PORT=8773 SPICY_MONOPOLY_MCP_PATH=/mcp SPICY_MONOPOLY_MCP_BEARER_TOKEN=${process.env.SPICY_MONOPOLY_MCP_BEARER_TOKEN || ""} nohup node mcp-server.js > mcp_spicy.log 2>&1 &`, pattern: "spicy-monopoly" }
];

function readJsonFileSafe(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;
    return JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch (err) {
    return fallback;
  }
}

// 原子写 JSON（tmp+rename）。2026-09-30 V10 收敛：与上方 atomicWriteJsonSync 的历史重复已合并，
// 统一委托 json_atomic.writeJsonAtomic；函数名保留（10 处调用点零改动）。
function writeJsonFileAtomic(file, data) {
  _writeJsonAtomicBase(file, data);
}

// 2026-10-29 新增（审查 P1）：异步执行 shell 命令（20s 超时），返回 {ok, output}，
// exec 走子进程，不阻塞事件循环。原同步版 runShellCommand 已无调用点并清理（2026-12-02）。
// 口径：systemctl is-active 对非活跃服务以非零退出码输出 "inactive"，故以 stdout 为准，无 stdout 才退回错误消息。
function runShellAsync(cmd) {
  const { exec } = require("child_process");
  return new Promise(function (resolve) {
    exec(cmd, { encoding: "utf-8", timeout: 20000 }, function (err, stdout) {
      const out = String(stdout || "").trim();
      resolve({ ok: !err, output: out || (err ? String(err.message || "").trim() : "") });
    });
  });
}

// 2026-10-29：工具轮数改为可配置，**默认仍是 Infinity**（2026-10-28 拍板「主聊天 50 轮限制去掉」，
// 见 2782 行注释）。这里只留一个环境变量出口，需要时不必改代码就能临时设成有限值
// （排查工具死循环、控上游费用）。取值规则：
//   不设 / 空 / 0 / off / infinity / inf → Infinity（保持现有行为）
//   正整数 → 该值
//   其他非法值 → Infinity（保守：不因写错配置改变现有行为）
// 用函数声明而非顶层 const：本函数在请求路径上调用（此时模块早已加载完成），
// 既避免本项目已踩过 4 次的「const 声明前引用」TDZ，也让改 .env 后下一次请求即时生效。
function toolMaxRounds() {
  const v = String(readEnvValue("TOOL_MAX_ROUNDS") || "").trim().toLowerCase();
  if (!v || v === "0" || v === "off" || v === "infinity" || v === "inf") return Infinity;
  const n = Number(v);
  return (Number.isFinite(n) && n > 0) ? Math.floor(n) : Infinity;
}

// 2026-10-06 1006-03 恢复：df1b765 误删 /admin/alerts，前端后台活动「后台提醒」卡仍在调用，原实现自 df1b765^ 恢复。
// 批次4 C5：后台活动「提醒」板块数据源：网易云 Cookie 失效 / 会话上下文达容量上限 / 服务异常
// /admin/alerts 与 /admin/backup/status 已于 2026-12-01 批 6a 拆到 routes/admin-ops.js（在 SESSION_NAMES_FILE 定义后挂载，避免 TDZ）

// 2026-09-24：优先取最近一轮上游真实返回的 prompt_tokens（routes/chat.js 落盘 assistant.tokens=usage），
// 这才是"实际发给上游的 token"；老会话/没跑过一轮的才 fallback 到 estimateAlertTokens 估算。
function latestActualPromptTokens(timeline) {
  for (let i = timeline.length - 1; i >= 0; i--) {
    const m = timeline[i];
    if (!m || m.role !== "assistant" || m.deleted) continue;
    const u = m.tokens;
    if (u && typeof u === "object" && Number.isFinite(u.prompt_tokens) && u.prompt_tokens > 0) {
      return u.prompt_tokens;
    }
  }
  return null;
}

// 批次4 C5：容量提醒 token 估算（与容量提醒守卫 countUncompressedTokens 同口径）
// 2026-09-22 审查 H10：计入 system/developer 头部块与 tool/tool_calls 往返，避免守卫失效。
function estimateAlertTokens(timeline) {
  let tok = 0;
  for (const m of timeline) {
    if (!m) continue;
    if (m._ctxRep || m._ccSummary) continue;
    if (isSpecialEvent(m)) continue;
    const c = m.content;
    if (typeof c === "string") {
      if (c.startsWith("## Historical Summary") || c.startsWith("（回忆 · ") || c.startsWith("（对话摘要")) continue;
      tok += contextCompactor.estimateTokens(c);
    } else if (Array.isArray(c)) {
      for (const part of c) {
        if (!part) continue;
        if (part.type === "text" && typeof part.text === "string") tok += contextCompactor.estimateTokens(part.text);
        else if (part.type === "image" || part.type === "image_url") tok += contextCompactor.EST_IMAGE_TOKENS;   // §3.5：去掉 `|| 1200` 兜底字面（EST_IMAGE_TOKENS 恒有值，两口径统一）
        else if (part.type === "file" && part.file && typeof part.file.name === "string") tok += contextCompactor.estimateTokens("[文件] " + part.file.name);
        else tok += 1;
      }
    }
    // tool_calls 本身也占 token（名称 + 参数 JSON）
    if (Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) {
        if (!tc || !tc.function) continue;
        if (tc.function.name) tok += contextCompactor.estimateTokens(tc.function.name);
        if (typeof tc.function.arguments === "string") tok += contextCompactor.estimateTokens(tc.function.arguments);
        else if (tc.function.arguments) tok += contextCompactor.estimateTokens(JSON.stringify(tc.function.arguments));
      }
    }
  }
  return tok;
}

// MCP 服务器注册表管理（聊天客户端"设置→连接"或管理台调用）
// 鉴权：管理台/聊天页会话（admin_session cookie，聊天页经 chat-login 下发）或 admin basicAuth。
// 批注 2026-09-13（审查 S1）：不再接受 GATEWAY_API_KEY——那是下发给聊天客户端的 /v1 key，
// 若可进管理接口，等于一个泄露的聊天 key 就能读走全部上游凭据并注册任意 MCP command（RCE 面）。
// 聊天页登录后已持有 admin_session cookie（mcpAuthHeaders 同时带 credentials:include），功能不受影响。
function mcpManageAuth(req, reply, done) {
  if (isAuthorized(req)) return done();
  return basicAuth(req, reply, done);
}

require("./routes/tools-mcp-admin")(app, {
  basicAuth,
  mcpManageAuth,
  readJsonFileSafe,
  writeJsonFileAtomic,
  mcpProbeServer,
  MCP_SERVERS_CONFIG,
  SESSION_CFG_DIR,
  baseDir: __dirname,
  clearMcpClientsCache: () => { _mcpClientsCache = null; },
});

require("./routes/oauth-egress-admin")(app, {
  basicAuth,
  mcpManageAuth,
  isAgyCliConfigured,
  readSendAllowlist,
});

require("./routes/ai-providers-admin")(app, {
  mcpManageAuth,
  loadAiProviders,
  saveAiProviders,
  readEnvValue,
  isAgyCliProvider,
});

// 2026-11-09：Claude 订阅额度（5 小时 / 7 天窗口已用百分比），点一下才查（见 routes/claude-usage.js）
require("./routes/claude-usage")(app, { mcpManageAuth, loadAiProviders });
// 2026-11-12：Gemini 订阅额度（各模型剩余比例 + 重置时间，纯读上游模型目录不消耗额度），同款「点一下才查」
require("./routes/gemini-usage")(app, { mcpManageAuth, loadAiProviders });
// 2026-11-18：Grok 订阅额度（周额度总已用% + 重置时间 + 各产品占比，纯读 grok.com GetGrokCreditsConfig），同款「点一下才查」
require("./routes/grok-usage")(app, { mcpManageAuth, loadAiProviders });

require("./routes/voice-admin")(app, {
  mcpManageAuth,
  baseDir: __dirname,
  writeJsonFileAtomic,
});

require("./routes/admin-services")(app, {
  basicAuth,
  MANAGED_SERVICES,
  runShellAsync,
  baseDir: __dirname,
});

// ========================
// 上下文压缩（分块预览 / 摘要生成 / 边界调整）
// ========================

// 统一替换预览（管理台「上下文压缩」页）：2026-12-02 批 7a 拆到 lib/replacement-preview.js
const { buildUnifiedReplacementPreview } = require("./lib/replacement-preview").createReplacementPreview({
  contextReplacements,
  contextCompactor,
  getMemoryEngine: function () { return memoryEngine; },
});

// ── 状态机任务文件（1007-05：独立 worker 进程）──
// gateway 登记任务（status running）→ worker 完成后翻 done/error；
// gateway 启动钩子据它判断「这条 pending 是不是 worker 还在跑」（避免误标中断）。
const STATE_TASKS_FILE = path.join(__dirname, "data", "state_tasks.json");
function readStateTasks() {
  try { return JSON.parse(fs.readFileSync(STATE_TASKS_FILE, "utf8")); } catch (e) { return []; }
}
function writeStateTasks(tasks) {
  const tmp = STATE_TASKS_FILE + "." + process.pid + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(tasks));
  fs.renameSync(tmp, STATE_TASKS_FILE); // 原子换名，防双进程并发读读到半个文件
}

// ---------------- 摘要生成日志（文件持久化，保留当天；重启不丢） ----------------
// 2026-09-29：原「最近 10 条」改「当天」——生成任务多时 10 条放不下（keh3 一次批量 35 块），
// 当天 00:00（服务器本地时区，+8）之后的条目全保留，跨天自动清出；已读角标逻辑不受影响（不清日志）。
const COMPACTION_LOG_FILE = path.join(__dirname, "data", "compaction_log.json");
function compactionLogDayStart() {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}
function inCompactionLogDay(l) {
  try { return !!(l && new Date(l.time).getTime() >= compactionLogDayStart()); }
  catch (e) { return false; }
}
let compactionLogs = [];
try {
  const loaded = JSON.parse(fs.readFileSync(COMPACTION_LOG_FILE, "utf8"));
  if (Array.isArray(loaded)) compactionLogs = loaded.filter(inCompactionLogDay);
} catch (e) { compactionLogs = []; }
function persistCompactionLogs() {
  try { fs.writeFileSync(COMPACTION_LOG_FILE, JSON.stringify(compactionLogs.filter(inCompactionLogDay))); } catch (e) { /* 持久化失败不影响运行 */ }
}

// 1007-05：启动时把"残留 pending"标为中断——生成/状态机任务是内存态，gateway 重启即中断，
// 但 pending 日志条目不翻状态会永远显示"进行中"（02:43/17:18 两次实测）。规则：
// status=pending 且 无同 id 已被翻状态的条目（同 id 更新=同一任务的 pending→success/error）
// 且 无更晚的同 action 成功/失败条目（distill「开始跑」与「完成」是两条独立条目，有后继=已完成）
// → 判定为重启中断，标 status=interrupted，前端显示「中断」。
(function markInterruptedOnBoot(){
  try {
    // 1007-05：任务文件里还在 running 的（独立进程 state-worker 还活着在算）不标中断，
    // 等 worker 完成回调翻状态；无任务记录的残留 pending（老路径）照旧标中断。
    const runningTaskIds = (function () {
      try {
        return readStateTasks().filter(function (t) { return t && t.status === "running"; }).map(function (t) { return t.id; });
      } catch (e) { return []; }
    })();
    let changed = false;
    compactionLogs.forEach(function (l) {
      if (!l || l.status !== "pending") return;
      if (runningTaskIds.indexOf(l.id) !== -1) return;
      const idUpdated = compactionLogs.some(function (o) { return o !== l && o.id === l.id && o.status !== "pending"; });
      if (idUpdated) return;
      const laterDone = compactionLogs.some(function (o) {
        return o !== l && o.action === l.action && (o.status === "success" || o.status === "error" || o.status === "skipped") &&
          new Date(o.time).getTime() > new Date(l.time).getTime();
      });
      if (laterDone) return;
      l.status = "interrupted";
      l.message = "（服务重启中断）" + String(l.message || "");
      changed = true;
    });
    if (changed) persistCompactionLogs();
  } catch (e) { /* 标记失败不影响启动 */ }
})();
function addCompactionLog(entry) {
  const now = new Date().toISOString();
  // 1003-25：防字符串入参（memory-summary/backfill 的 log 曾直接传字符串，
  // 被 Object.assign 按字符索引拆成 {"0":"[","1":"m"...} 垃圾，前端显示「未知操作进行中」）
  if (entry == null) return null;
  if (typeof entry !== "object") {
    entry = { label: "后台任务", status: "success", message: String(entry) };
  }
  // 2026-09-29 修复：带 id 的 entry 是"更新已有日志"（生成任务的 pending→success/error 翻状态），
  // 原实现总是 unshift 新建 → 同一次生成产生 pending+success 两条、且前端 trackedGenId 只匹配
  // logs[0]，多点几次生成后 id 错位 → 消息栏永远"进行中"。更新时原地替换并移到最前
  // （保持"最新状态"在 logs[0]），time 刷新为本次更新时间（前端显示完成时刻）。
  if (entry && entry.id) {
    const idx = compactionLogs.findIndex(function (l) { return l && l.id === entry.id; });
    if (idx >= 0) {
      const old = compactionLogs[idx];
      compactionLogs.splice(idx, 1);
      const merged = Object.assign({}, old, entry, { id: old.id, time: now });
      compactionLogs.unshift(merged);
      persistCompactionLogs();
      return merged;
    }
  }
  // 1004-12：调度启动日志去重——gateway 每次重启各模块都写一条，同一天同模块只保留一条（刷新时间不新增）
  if (entry.action === "system" && String(entry.message || "").indexOf("调度已启动") >= 0) {
    const prefix = String(entry.message || "").split("：")[0];
    const dup = compactionLogs.find(function (l) {
      return l && l.action === "system" && String(l.message || "").indexOf("调度已启动") >= 0 &&
        String(l.message || "").split("：")[0] === prefix;
    });
    if (dup) {
      dup.time = now;
      persistCompactionLogs();
      return dup;
    }
  }
  const log = Object.assign({ id: Date.now() + '-' + Math.random().toString(36).slice(2, 8), time: now }, entry);
  compactionLogs.unshift(log);
  compactionLogs = compactionLogs.filter(inCompactionLogDay);
  persistCompactionLogs();
  return log;
}

// 上下文压缩/标星（15 条）与会话状态机/上下文快照 v2（13 条）：2026-12-01 批 5 拆到 routes/context-compaction.js 与 routes/conversation-state.js
require("./routes/context-compaction")(app, {
  basicAuth,
  baseDir: __dirname,
  contextCompactor,
  contextReplacements,
  conversationState,
  buildUnifiedReplacementPreview,
  compactionLogMatch,
  getCompactionLogs: function () { return compactionLogs; },
  setCompactionLogs: function (next) { compactionLogs = next; },
  persistCompactionLogs,
  getLastLLMMessages: function () { return lastLLMMessages; },
});
require("./routes/conversation-state")(app, {
  basicAuth,
  baseDir: __dirname,
  conversationState,
  addCompactionLog,
  httpPostJson,
  readEnvValue,
  readStateTasks,
  writeStateTasks,
});


require("./routes/admin-env-cross")(app, {
  basicAuth,
  mobileAuth,
  baseDir: __dirname,
  ctxV2Shadow,
  loadTimeline,
  normalizeContentToText,
  buildContextBlocks,
  readCrossInjectConfig,
  saveCrossInjectConfig,
  readDiaryEntries,
  formatDateTimeInTimeZone,
  TIME_ZONE,
  readEnvValue,
  readEnvValueOrDefault,
  getWakeUpLastHeartbeat: () => wakeUpLastHeartbeat,
});



// 2026-10-22 批 B：小手机笔记本页的读写（用户视角：关键词 / 目录笔记 / 增删改 / 本机笔记迁入）；auth 同 /xie-diary/api
require("./routes/papers-portal")(app, { auth: xieDiaryAuth, baseDir: __dirname });

// ========================
// 门户：谢的日记（2026-09-13 只读；2026-09-19 批6 D1 增隐藏状态与切换）
// 数据源 = diary/ 全目录（共享层 + 各会话目录），与跨窗口注入同一扫描口径但**不做日期边界**：
// 这是用户自己的阅览页，已隐藏篇置灰标出（hidden=true），可一键恢复；隐藏只影响注入给 AI。
// ========================
function xieDiaryAuth(req, reply, done) {
  // 门户日记口令门（2026-09-20）：Bearer GATEWAY_API_KEY / X-API-Key，或已登录管理台会话 cookie 放行
  const configuredKey = readEnvValue("GATEWAY_API_KEY");
  const auth = String(req.headers.authorization || "");
  const bearer = auth.match(/^Bearer\s+(.+)$/i)?.[1]?.trim() || "";
  const headerKey = String(req.headers["x-api-key"] || "").trim();
  if (configuredKey && (bearer === configuredKey || headerKey === configuredKey)) return done();
  try {
    const cookies = parseCookies(req.headers.cookie);
    if (cookies.admin_session && validSessionToken(cookies.admin_session)) return done();
  } catch (e) { console.error('[xieDiaryAuth] cookie check failed:', e.message || e); }
  reply.code(401).send({ error: "需要访问口令" });
}

/* [位置:server.js·/internal/diary/delete、/internal/paper/delete] [AI 的日记 / 笔记本工具删除] [10-24 需求 54：lovediary / notebook 加 action=delete；删之前把整份数据备份到 data/backups/tool-delete/<时间戳>/；日记只在 data/diary.json（AI 自己的日记和信封）里删，她的碎碎念是另一份存储，碰不到；笔记本沿用 papers 的删除（整篇先进 papers-history.json 再删，目录笔记不能删），注意笔记本里没有记「谁写的」，AI 能删任何一篇普通笔记；鉴权同其它 /internal 接口] [注释时间 2026-10-24] */
function backupBeforeToolDelete(tag, files) {
  const dir = path.join(__dirname, "data", "backups", "tool-delete", new Date().toISOString().replace(/[:.]/g, "-") + "-" + tag);
  fs.mkdirSync(dir, { recursive: true });
  files.forEach(function (fp) { try { if (fs.existsSync(fp)) fs.copyFileSync(fp, path.join(dir, path.basename(fp))); } catch (e) { console.warn("[tool-delete] 备份失败 " + fp + ": " + e.message); throw e; } });
  return dir;
}

require("./routes/papers-internal")(app, {
  baseDir: __dirname,
  backupBeforeToolDelete,
  xieDiaryAuth,
});

require("./routes/diary-internal")(app, {
  baseDir: __dirname,
  diaryLib,
  diaryStore,
  onDiaryToolWritten,
  getDatePartsInTimeZone,
  TIME_ZONE,
  backupBeforeToolDelete,
  invalidateDiaryLetterKeepCache: () => { _diaryLetterKeepCache.mtimeMs = -1; },
});

require("./routes/xie-diary")(app, {
  xieDiaryAuth,
  baseDir: __dirname,
  diaryLib,
  diaryStore,
  readCrossInjectConfig,
  getDatePartsInTimeZone,
  TIME_ZONE,
  syncDiaryTimelineMessages,
  diaryBodyOnly,
  invalidateDiaryLetterKeepCache: () => { _diaryLetterKeepCache.mtimeMs = -1; },
});


// ========================
// 日志与上下文查看 API
// ========================

// 日志、永久上下文与唤醒提示词（12 条）：2026-12-01 批 5 拆到 routes/admin-logs.js
require("./routes/admin-logs")(app, {
  basicAuth,
  baseDir: __dirname,
  atomicWriteFileSync,
  readLastLLMOfSession,
  lastLLMSessionFile,
  getLastLLMMessages: function () { return lastLLMMessages; },
  getLastLLMCaptureTime: function () { return lastLLMCaptureTime; },
});

// 多模态 content 拆分：文字保留原文，图片/音频/文件只留标记，
// 避免 base64 大字符串进入管理台上下文面板导致手机渲染卡死
function splitMultimodalContent(content) {
  if (typeof content === "string") return { content, images: null, attachments: 0 };
  if (Array.isArray(content)) {
    const texts = [];
    const images = [];
    let attachments = 0;
    for (const part of content) {
      if (!part) continue;
      if (typeof part === "string") { texts.push(part); continue; }
      const type = part.type;
      if (type === "text") {
        const t = part.text;
        if (typeof t === "string" && t.trim()) texts.push(t);
      } else if (type === "image_url") {
        const raw = part.image_url;
        const url = typeof raw === "string" ? raw : (raw && raw.url);
        const mime = (typeof url === "string" && url.indexOf(";") > 0)
          ? url.slice(0, url.indexOf(";")).replace("data:", "")
          : (typeof url === "string" && url.startsWith("http") ? "image/url" : "image");
        const bytes = (typeof url === "string" && url.startsWith("data:"))
          ? Math.round((url.length - url.indexOf(",") - 1) * 3 / 4) : 0;
        images.push({ mime: mime || "image", bytes });
      } else {
        attachments++;
      }
    }
    return { content: texts.join("\n"), images, attachments };
  }
  return { content: String(content == null ? "" : content) };
}

// 推送（Bark / WebPush，与唤醒系统同一套配置）
// sessionId：目标会话（WebPush 通道按会话定向订阅；bark 忽略此字段）。
// 唤醒/告警类调用方必须传；后台回复类由 /v1/notify/reply-done 带入。
// 待办到点提醒：与 wake scheduler 独立，时间和发送状态保存在统一后端数据文件。
const TODO_REMINDER_CLAIM_URL = "http://127.0.0.1:8777/todo/api/reminders/claim";
const TODO_REMINDER_RESULT_URL = "http://127.0.0.1:8777/todo/api/reminders/result";
let todoReminderScanRunning = false;
async function scanTodoReminders() {
  if (todoReminderScanRunning) return;
  todoReminderScanRunning = true;
  try {
    const key = readEnvValue("INTERNAL_API_KEY");
    if (!key) {
      console.warn("[todo-reminder] INTERNAL_API_KEY 未配置，暂不扫描");
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    let response;
    try {
      response = await fetch(TODO_REMINDER_CLAIM_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Internal-Key": key },
        body: JSON.stringify({ now_ms: Date.now() }),
        signal: controller.signal
      });
    } finally { clearTimeout(timer); }
    if (!response.ok) throw new Error("claim HTTP " + response.status);
    const data = await response.json();
    const reminders = Array.isArray(data.reminders) ? data.reminders : [];
    for (const item of reminders) {
      let pushResult = { ok: false, reason: "推送未执行" };
      try {
        const detail = String(item.text || "待办事项").replace(/^📌\s*/, "").trim();
        pushResult = await sendPushNotification({
          title: "待办提醒",
          body: detail ? ("到时间啦：" + detail.slice(0, 350)) : "你有一条待办事项到时间啦。",
          sessionId: latestRequestedSessionId(),
          channel: "webpush"
        });
      } catch (e) {
        pushResult = { ok: false, reason: e && e.message ? e.message : String(e) };
      }
      try {
        const resultResponse = await fetch(TODO_REMINDER_RESULT_URL, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Internal-Key": key },
          body: JSON.stringify({ id: item.id, ok: !!(pushResult && pushResult.ok), error: pushResult && pushResult.reason })
        });
        if (!resultResponse.ok) throw new Error("result HTTP " + resultResponse.status);
      } catch (e) {
        // 结果写回失败时租约到期后自动重试；极端情况下可能重复推送，但不会永久丢提醒。
        console.error("[todo-reminder] 状态写回失败 id=" + item.id + ": " + e.message);
      }
      console.log("[todo-reminder] id=" + item.id + " push=" + (!!(pushResult && pushResult.ok)) + (pushResult && pushResult.reason ? " reason=" + pushResult.reason : ""));
    }
  } catch (e) {
    console.error("[todo-reminder] 扫描失败：", e && e.message ? e.message : e);
  } finally {
    todoReminderScanRunning = false;
  }
}

async function sendPushNotification({ title, body, sessionId, channel } = {}) {
  // 15s 超时：Bark 对端挂起时不能卡住免打扰释放等调用方
  const pushController = new AbortController();
  const pushTimer = setTimeout(() => pushController.abort(), 15000);
  const doBark = async function () {
    const barkKey = readEnvValue("BARK_KEY");
    if (!barkKey) return { ok: false, reason: "Bark Key 未配置" };
    const response = await fetch("https://api.day.app/push", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title, body, device_key: barkKey, icon: readEnvValue("CUSTOM_ICON_URL") }),
      signal: pushController.signal
    });
    const responseText = await response.text();
    let result = {};
    try { result = JSON.parse(responseText); } catch (e) { console.error('[server.js:7274]', e.message || e); }
    if (!response.ok || (result.code && result.code !== 200)) {
      return { ok: false, reason: result.message || `HTTP ${response.status}` };
    }
    return { ok: true };
  };
  try {
    // 2026-10-09 双渠道分流：channel 显式指定时按类型走（AI 消息提醒=webpush、后台告警=bark），
    // 未指定时按 PUSH_PROVIDER 兜底（旧行为不变）。webpush 失败自动回退 Bark 保底，不漏提醒。
    const provider = (channel || readEnvValue("PUSH_PROVIDER") || "bark").trim().toLowerCase();
    if (provider === "webpush") {
      const r = await require("./lib/webpush").sendToSession({ title, body, sessionId });
      if (r && r.ok) return r;
      // webpush 失败回退 Bark（timer 仍有效，bark 受 15s 超时保护；成功路径由 finally 统一清 timer）
      const br = await doBark();
      if (br.ok) return { ok: true, providerLabel: "Bark", fallback: "webpush", fallbackReason: (r && r.reason) || "webpush 失败" };
      return r;
    }
    if (provider !== "bark") return { ok: false, reason: `不支持的 PUSH_PROVIDER：${provider}` };
    return await doBark();
  } catch (err) {
    return { ok: false, reason: err.name === "AbortError" ? "推送超时(15s)" : err.message };
  } finally {
    clearTimeout(pushTimer);
  }
}

// 前端在聊天页切后台时，AI 回复结束后调这个接口弹 Bark 通知
// /v1/notify/reply-done 与 /v1/push/*（3 条）已于 2026-12-01 批 6a 并入 routes/push-events.js
// 聊天页设置与小世界管理/免登分享（8 条）：2026-12-01 批 6a 拆到 routes/world-chat-settings.js（CHAT_SETTINGS_FILE 5260 行也用，留在此处注入）
const CHAT_SETTINGS_FILE = path.join(__dirname, "config", "chat-settings.json");
require("./routes/world-chat-settings")(app, {
  basicAuth,
  baseDir: __dirname,
  CHAT_SETTINGS_FILE,
  writeJsonFileAtomic,
  getSessionSecret,
});

// ================= [位置:server.js·会话杂项接口] [会话改名/人设/归档/置顶/锁定唤醒/分支/当前会话 + 子智能体详情/状态/终止] [2026-11-03 server.js 拆分批 2：路由整段（原 8630-8891 行）已拆到 routes/session-misc.js，归档名单读写拆到 lib/session-archive.js，逻辑未改；SESSION_NAMES_FILE 别处也用（约 5354 行），定义留在这里] [注释时间 2026-11-03]
// 会话改名映射跨设备同步（存 data/session-names.json）
const SESSION_NAMES_FILE = path.join(__dirname, "data", "session-names.json");
// 运维杂项管理路由（3 条：restart / alerts / backup/status）：2026-12-01 批 6a 拆到 routes/admin-ops.js
require("./routes/admin-ops")(app, {
  basicAuth,
  baseDir: __dirname,
  readRestartCommand,
  readNeteaseSession,
  fetchNeteaseAccount,
  readJsonFileSafe,
  SESSION_NAMES_FILE,
  contextCompactor,
  TIMELINE_FILE,
  TIMELINE_DIR_NAME,
  latestActualPromptTokens,
  estimateAlertTokens,
  upstreamAlert,
  MANAGED_SERVICES,
  runShellAsync,
});
require("./routes/session-misc")(app, { basicAuth, subagentRunner, writeJsonFileAtomic, sessionCfg, baseDir: __dirname, SESSION_NAMES_FILE, readSessionArchive, writeSessionArchive });

// 唤醒原始日志（wake-up 独立进程的 pm2 日志尾读）：2026-09-15 进程退役后日志不再增长，
// 仅剩历史排查价值；路径可经 WAKE_UP_LOG_PATH 覆盖

// ========================
// 启动服务
// ========================
// ========================
// 初始化记忆引擎
// ========================
const tagParser = require("./lib/tag-parser");
const memoryEngine = require("./memory/memory-engine");

require("./memory/memory-engine").init().then(() => {
  console.log("[memory] 记忆引擎就绪");
}).catch(err => {
  console.error("[memory] 记忆引擎初始化失败:", err.message);
});

// 2026-09-28：V1 记忆池删除——memory-pool require/init/shutdown 全部移除
// （memory-engine 空壳 shutdown 已于 1335d36 删除；退出仅保留 V2 记忆闪存兜底）
// 1019 重启保护：收到退出信号时先排空——有回复在生成就等它落盘再退（最长 110s，pm2 kill_timeout=125s）。
// 排空期间新的聊天请求直接 503（前端稍后重试），不再开新生成。第二次信号立即退出。
function busyWork() {
  const now = Date.now();
  const items = [];
  for (const [sid, g] of activeGenMap) {
    if (g && !g.done && now - (g.ts || 0) < ACTIVE_GEN_TTL_MS) items.push("生成中:" + sid);
  }
  for (const [id, r] of recentReplies) {
    if (r && r.pending && now - (r.ts || 0) < IDEMPOTENCY_TTL_MS) items.push("待回复:" + String(id).slice(0, 12));
  }
  try { if (wakeScheduler && wakeScheduler.isBusy && wakeScheduler.isBusy()) items.push("唤醒进行中"); } catch (e) { /* ignore */ }
  return items;
}
// 1025 产品确定：排空超时强杀前，把生成中的部分回复先落盘——重启可以，字不能丢。
// 口径与用户手动停止的 partial 收尾一致（正文+思考+工具+segments+stream_timeline），但不回写 HTTP（进程都要退了）。
function flushPendingGens() {
  let n = 0;
  for (const [sid, g] of activeGenMap) {
    try {
      if (!g || g.done || g.persisted) continue;
      const partial = String(g.text || "");
      // 2026-10-27 补口（「重启可以，字不能丢」的延伸）：正文空但思考/工具已有内容时也落盘占位，
      // 否则重启后这轮在时间线里完全消失——10-27 凌晨实测事故：生成中重启，整轮回复蒸发。
      const hasExtras = !!String(g.reasoning || "").trim() || (Array.isArray(g.tools) && g.tools.some(Boolean)) || (Array.isArray(g.parts) && g.parts.length > 0);
      if (!partial.trim() && !hasExtras) continue;
      const content = partial.trim() ? partial : "（回复在此中断，未生成正文——思考与工具步骤已保留）";
      /* 同 _finishCancelledMcp：占位文案进 parts + running 工具收尾 */
      if (!partial.trim() && hasExtras && Array.isArray(g.parts)) {
        const _hasText = g.parts.some(n => n && n.type === "text" && String(n.text || "").trim());
        if (!_hasText) g.parts.push({ type: "text", text: content });
        g.parts.forEach(n => { if (n && n.type === "tool" && n.tool && n.tool.status === "running") { n.tool.status = "failed"; if (!n.tool.error) n.tool.error = "回复被中断"; } });
      }
      const _frid = g.replyMsgId || null;
      const timeline = loadTimeline(sid);
      const exists = timeline.some(m => m && !m.deleted && m.role === "assistant" && (_frid ? m.id === _frid : m.content === content));
      if (!exists) {
        appendMessages(sid, [{ role: "assistant", content: content, reasoning: g.reasoning || "", tools: g.tools || [], tokens: null, segments: content.split(/\n\s*\n/).map(function (s2) { return stripToolEchoBlocks(tagParser.stripTags(s2)); }).filter(Boolean), stream_timeline: (Array.isArray(g.parts) && g.parts.length) ? g.parts.slice() : undefined }]);
      }
      g.persisted = true; g.done = true; g.ts = Date.now();
      n++;
      console.warn("[shutdown] 强杀前落盘部分回复 (session=" + sid + ", chars=" + content.length + ")");
    } catch (e) { console.warn("[shutdown] 强杀前落盘失败 (session=" + sid + "):", e && e.message); }
  }
  return n;
}
const gracefulShutdown = require("./lib/graceful-shutdown").createGracefulShutdown({
  getBusy: busyWork,
  drainMs: Number(process.env.SHUTDOWN_DRAIN_MS) || 110000,
  flushPending: flushPendingGens,
  exit: (code) => process.exit(code),
});
app.addHook("onRequest", async (req, reply) => {
  if (gracefulShutdown.isShuttingDown() && req.method === "POST" && req.url && (req.url.startsWith("/v1/chat/completions") || req.url.startsWith("/v1/chat/"))) {
    reply.header("Retry-After", "8");
    return reply.code(503).send({ error: "服务正在重启，请几秒后重试" });
  }
});
app.get("/internal/busy", async () => ({ ok: true, shuttingDown: gracefulShutdown.isShuttingDown(), busy: busyWork() }));
process.on("SIGINT", () => { gracefulShutdown.handle("SIGINT"); });
process.on("SIGTERM", () => { gracefulShutdown.handle("SIGTERM"); });


// ================= [位置:server.js·工作流文件管理] [小手机「我的 → 工作流」文件管理接口] [2026-11-03 server.js 拆分批 1：整段（原 9014-9280 行，11 条 /admin/workflow/* 路由 + wf* 辅助函数）已拆到 routes/workflow-files.js，逻辑未改] [注释时间 2026-11-03]
require("./routes/workflow-files")(app, { basicAuth, atomicWriteFileSync, baseDir: __dirname });

app.listen({ port: PORT, host: process.env.LISTEN_HOST || "127.0.0.1" }, (err, address) => {
  if (err) {
    console.error(err);
    process.exit(1);
  }
  console.log(`✅ Gateway 运行在 ${address}`);
  // 批3收尾（2026-09-15）：wake-up 独立进程退役，唤醒调度器在 gateway 内启动。
  // 心跳不再 HTTP 自环自拍，直接置位（管理台在线状态同源）；调度器周期检查时持续刷新。
  setTimeout(() => {
    try {
      wakeScheduler.start();
      // 启动后先扫描一次；之后每 15 秒检查。调度只扫描落盘的 pending 提醒。
      setTimeout(() => { scanTodoReminders(); }, 1500);
      setInterval(() => { scanTodoReminders(); }, 15000).unref();
      wakeUpLastHeartbeat = Date.now();
      try { if (memoryDistill) memoryDistill.start(); } catch (e) { console.error("[memory-distill] 启动失败:", e && e.message); }
      /* 2026-11-28：两块总结与老数据重跑下线，不再启动定时调度 */
      // try { if (memorySummary) memorySummary.start(); } catch (e) {}
      // try { if (memoryBackfill) memoryBackfill.start(); } catch (e) {}
      console.log('心跳状态已恢复');
    } catch (e) {
      console.error("[wake-scheduler] 启动失败:", e && e.message);
    }
  }, 3000);
});
