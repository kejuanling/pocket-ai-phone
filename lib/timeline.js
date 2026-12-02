'use strict';
/* [位置:lib/timeline.js] [时间线核心读写与写守卫] [从 server.js 批 7b 拆出的时间线读写、LRU 字节预算缓存、损坏/过期快照/墓碑三道写守卫、消息增量追加、重生成截断与版本存档、日记外键同步及特殊事件插位] [注释时间 2026-12-02] */

const defaultFs = require("fs-extra");
const defaultPath = require("path");
const defaultCrypto = require("crypto");
const { safeSessionToken } = require("./session-token");
const { writeJsonAtomic: defaultWriteJsonAtomic } = require("../utils/json_atomic");
const {
  parseTimestampLabel,
  extractTimestamp,
  extractTrailingTimestampLabel,
  extractCurrentTimeTagLabel,
} = require("../utils/time_utils");
const defaultTraceLib = require("./trace");
const defaultTraceNotes = require("./trace-notes");
const defaultPhoneTags = require("../workspace/phone-tags.js");

function createTimeline(deps) {
  const {
    baseDir = defaultPath.join(__dirname, ".."),
    fs = defaultFs,
    path = defaultPath,
    crypto = defaultCrypto,
    writeJsonAtomicBase = defaultWriteJsonAtomic,
    traceLib = defaultTraceLib,
    traceNotes = defaultTraceNotes,
    phoneTags = defaultPhoneTags,
    timelineFileFor,
    guardTimelineCopy = () => {},
    contextReplacements = { isSpecialEvent: () => false },
    normalizeContentToText = (c) => (typeof c === "string" ? c : JSON.stringify(c || "")),
    normalizeMessageForTimeline = (m) => m,
    isImageContentPart = () => false,
    sseNotify = () => {},
    resolveSessionSystemPrompt,
    sessionPromptBackupId = () => "",
    unarchiveSession = () => {},
    sendPushNotification = () => Promise.resolve(),
    enableMemLog = false,
  } = deps || {};

  const _writeJsonAtomicBase = writeJsonAtomicBase;

  const _timelineCache = new Map(); // sessionId -> { fp, data, cost }；Map 插入顺序即 LRU 顺序（最旧在前）
  const _TIMELINE_CACHE_MAX = 60;
  // 1111 内存治理：除条数外再按「文件字节」设预算。原先只限 60 条，时间线 JSON.parse 后堆占用约为文件的 2.1 倍，
  // top60 文件合计 129MB → 缓存写满可吃 ~270MB，是 gateway 反复顶到 900M 被 pm2 杀的主因之一。
  // 48MB 文件字节 ≈ 100MB 堆。单个文件超预算则不进缓存（每次直接读盘，慢一点但不占常驻）。
  const _TIMELINE_CACHE_MAX_BYTES = 48 * 1024 * 1024;
  let _timelineCacheBytes = 0;
  function _timelineCacheDrop(sessionId) {
    const old = _timelineCache.get(sessionId);
    if (old) { _timelineCacheBytes -= old.cost; _timelineCache.delete(sessionId); }
  }
  function _timelineCachePut(sessionId, fp, data) {
    _timelineCacheDrop(sessionId);
    const cost = parseInt(fp, 10) || 0;   // fp 形如 size:mtime:ctime:ino，首段即文件字节数，零额外 IO
    if (cost > _TIMELINE_CACHE_MAX_BYTES) return;
    _timelineCache.set(sessionId, { fp, data, cost });
    _timelineCacheBytes += cost;
    while (_timelineCache.size > _TIMELINE_CACHE_MAX || _timelineCacheBytes > _TIMELINE_CACHE_MAX_BYTES) {
      const firstKey = _timelineCache.keys().next().value;
      if (firstKey === undefined) break;
      _timelineCacheDrop(firstKey);
    }
  }
  // 1111：每 5 分钟记一行内存快照（RSS/堆/堆外/缓存），下次再顶内存时能直接看出是谁在涨。
  if (enableMemLog) {
    setInterval(() => {
    try {
      const m = process.memoryUsage(), mb = n => Math.round(n / 1048576);
      console.log("[mem] rss=" + mb(m.rss) + "MB heapUsed=" + mb(m.heapUsed) + "MB heapTotal=" + mb(m.heapTotal) +
        "MB external=" + mb(m.external) + "MB arrayBuffers=" + mb(m.arrayBuffers) +
        "MB timelineCache=" + _timelineCache.size + "条/" + mb(_timelineCacheBytes) + "MB(文件字节)");
    } catch (e) { /* 自检日志失败不影响主流程 */ }
    }, 5 * 60 * 1000).unref();
  }
  const _corruptBackupDone = new Set(); // 已做过 .corrupt-* 备份的文件：同一轮损坏只备份一次，防反复 load 堆积备份
  // 时间线文件指纹（size:mtime:ctime:ino）：读缓存失效与写守卫「过期快照拒写」共用。
  // 2026-09-22 审查 M8：原只用 size:mtimeMs，同毫秒内等长编辑指纹不变 → 读缓存返回陈旧数据、
  // 写守卫失效。补 ctimeMs 与 ino（同一次 statSync 拿，零额外 IO）。
  function timelineFingerprint(file) {
    try {
      const st = fs.statSync(file);
      return st.size + ":" + st.mtimeMs + ":" + st.ctimeMs + ":" + st.ino;
    } catch (e) { return ""; }
  }
  // 时间线深拷贝（structuredClone 优先，退 JSON 往返）
  function cloneTimeline(data) {
    try { return structuredClone(data); } catch (e) { return JSON.parse(JSON.stringify(data)); }
  }
  // 盘上是否已存在与该文件**内容相同**的 .corrupt-* 备份（2026-09-23 审查 M9）：
  // 内存去重集 _corruptBackupDone 在进程重启后清空，若文件仍损坏会再备份一份、逐次堆积；
  // 改为比对最近一份备份的内容哈希——同内容跳过，内容不同（新损坏）仍会新建备份。
  function hasSameCorruptBackup(file) {
    try {
      const dir = path.dirname(file);
      const prefix = path.basename(file) + ".corrupt-";
      const cands = fs.readdirSync(dir).filter(n => n.startsWith(prefix)).sort();   // 名字含 ISO 时间戳，字典序＝时间序
      if (!cands.length) return false;
      const last = path.join(dir, cands[cands.length - 1]);
      const h = f => crypto.createHash("md5").update(fs.readFileSync(f)).digest("hex");
      return h(file) === h(last);
    } catch (e) {
      return false;   // 异常按「没有同内容备份」处理——宁可多备一份，也不漏掉损坏现场
    }
  }
  // 守卫标记（2026-09-19 审查 P1-2 配套）：loadTimeline 返回的克隆统一在「clone 之后」挂 __fp
  // （load 时刻的盘上指纹），因此 structuredClone 与 JSON fallback 两条克隆路径拿到的快照都带
  // 标记。数组自定义属性不进 JSON.stringify，不会落盘污染文件；saveTimeline 据此识别过期快照。
  function tagTimelineSnapshot(cloned, fp) {
    try { cloned.__fp = fp; } catch (e) { /* client/stream cleanup */ }
    return cloned;
  }
  function loadTimeline(sessionId) {
    const file = timelineFileFor(sessionId);
    if (!fs.existsSync(file)) return [];
    const fp = timelineFingerprint(file);
    const hit = _timelineCache.get(sessionId);
    if (hit && hit.fp === fp) {
      _timelineCache.delete(sessionId); _timelineCache.set(sessionId, hit);   // 命中则挪到队尾（LRU）
      return tagTimelineSnapshot(cloneTimeline(hit.data), fp);
    }
    if (hit) _timelineCacheDrop(sessionId);   // 指纹变了：旧数据已过期，立即释放，别等淘汰
    try {
      const data = fs.readJsonSync(file);
      _corruptBackupDone.delete(file); // 文件能正常解析＝已从损坏中恢复，下次再损坏要重新备份
      _timelineCachePut(sessionId, fp, data);
      return tagTimelineSnapshot(cloneTimeline(data), fp);
    } catch (err) {
      /* [位置:server.js·loadTimeline 读取失败] [先落一条 warn 再按损坏处理] [11-15 护栏测试踩到：代码缺陷（ReferenceError/TypeError，例如 11-11 内存治理新增的缓存符号没同步进测试的 parts 清单）也会落进这个 catch，被当成「文件损坏」备一份再返回空时间线——整个错误静默成 return []，除了一条 13 个月没人看的日志没有任何信号。这里补一条 warn 把错误名带出来；损坏分支的判定与行为一律不动] [注释时间 2026-11-15] */
      console.warn("[timeline] 读取时间线失败（按损坏处理）: " + ((err && err.name) || "Error") + ": " + ((err && err.message) || String(err)) + " | file=" + file);
      // 文件损坏：先备份（同一文件只备一次），返回带 __corrupt 标记的空时间线——
      // saveTimeline 见标记且原文件仍在即拒写，绝不能用空数组覆盖损坏的历史文件。
      if (!_corruptBackupDone.has(file)) {
        try {
          // 2026-09-23 审查 M9：去重集只在内存，进程重启后清空 → 文件仍损坏时会重复备份、
          // .corrupt-* 逐次堆积。补一层「盘上已有同内容备份则跳过」（比对最近一份的 md5）。
          if (!hasSameCorruptBackup(file)) {
            const bak = file + ".corrupt-" + new Date().toISOString().replace(/[:.]/g, "-");
            fs.copySync(file, bak);
            console.error("[timeline] 时间线文件损坏，已备份到 " + bak + "，本次按空时间线处理；该文件的后续写入将被拒绝直至人工恢复:", err.message);
            notifyTimelineWriteRejected("时间线文件损坏已备份(.corrupt-*)，该会话后续写入将被拒", sessionId);
          } else {
            console.error("[timeline] 时间线文件损坏，盘上已有同内容 .corrupt-* 备份，跳过重复备份；本次按空时间线处理:", err.message);
          }
          _corruptBackupDone.add(file);   // 本轮已处理（同内容备份已存在时也标记，避免反复扫盘）
        } catch (bakErr) {
          console.error("[timeline] 时间线文件损坏且备份失败（写入守卫仍会拒绝覆盖）:", err.message, "|", bakErr.message);
        }
      }
      const empty = [];
      try { empty.__corrupt = true; } catch (e) { /* client/stream cleanup */ }
      return empty;
    }
  }

  // ── 会话删除墓碑（2026-09-20 审查 F-3 配套）──
  // 删除会话后，迟到的写入（生成中回复收尾/唤醒事件等）会用「空时间线+新消息」把已删会话
  // 以残骸文件复活。删除时在此记墓碑（相对路径，与 TIMELINE_FILE 同一 cwd 约定），saveTimeline
  // 见墓碑且文件不存在即拒写；TTL 过期自动失效（此后同 id 重建不再拦截）。单用户场景 cap 50 条。
  const TOMBSTONE_FILE = path.join("data", "deleted_sessions.json");
  const SESSION_TOMBSTONE_TTL_MS = 24 * 60 * 60 * 1000;
  function readDeletedSessionsMap() {
    try {
      const v = fs.readJsonSync(TOMBSTONE_FILE);
      return (v && typeof v === "object" && !Array.isArray(v)) ? v : {};
    } catch (e) { return {}; }
  }
  function writeDeletedSessionsMap(map) {
    try {
      fs.mkdirSync(path.dirname(TOMBSTONE_FILE), { recursive: true });
      atomicWriteJsonSync(TOMBSTONE_FILE, map);
    } catch (e) { console.warn("[timeline] 写会话删除墓碑失败:", e.message); }
  }
  function pruneDeletedSessions(map, now) {
    const out = {};
    for (const k of Object.keys(map)) {
      const t = Number(map[k]);
      if (Number.isFinite(t) && now - t < SESSION_TOMBSTONE_TTL_MS) out[k] = t;
    }
    return out;
  }
  function isSessionTombstoned(token, now) {
    if (!token || token === "default") return false;
    const map = readDeletedSessionsMap();
    const t = Number(map[token]);
    return Number.isFinite(t) && (now || Date.now()) - t < SESSION_TOMBSTONE_TTL_MS;
  }
  function markSessionDeleted(sessionId) {
    const token = safeSessionToken(sessionId);
    if (!token || token === "default") return false;
    const now = Date.now();
    const map = pruneDeletedSessions(readDeletedSessionsMap(), now);
    map[token] = now;
    const keys = Object.keys(map);
    if (keys.length > 50) {
      keys.sort((a, b) => map[a] - map[b]);
      for (let i = 0; i < keys.length - 50; i++) delete map[keys[i]];
    }
    writeDeletedSessionsMap(map);
    return true;
  }

  // 原子写入：先写临时文件再 rename，避免进程被杀/崩溃时把 JSON 写坏。
  // 2026-09-30 V10 收敛：实现统一委托 json_atomic.writeJsonAtomic（七份重复实现唯一来源），函数名保留。
  function atomicWriteJsonSync(file, data) {
    _writeJsonAtomicBase(file, data);
  }





  // ========================
  // 保存 timeline（保留 SP）
  // ========================
  // 2026-09-21 审查 H3②+H4：拒写/损坏对管理员必须可见——此前只有 console.error，
  // 调用方又不检查 saveTimeline 返回值，会话冻结/消息丢弃完全静默。Bark 推送 fire-and-forget。
  function notifyTimelineWriteRejected(reason, sessionId) {
    try {
      sendPushNotification({
        title: "⚠️ 时间线写入被拒",
        body: `会话 ${sessionId || "default"}：${reason}。该会话可能已冻结/消息未落盘，请尽快人工处理。`,
        channel: "bark"
      }).catch(e => console.error("[timeline] 拒写告警推送失败:", e.message));
    } catch (e) { console.error("[timeline] 拒写告警推送异常:", e.message); }
  }
  function saveTimeline(messages, sessionId) {
    const file = timelineFileFor(sessionId);
    // ── 写守卫（2026-09-19 审查 P1-2 配套）：两条拒写规则，先 corrupt 后过期快照。──
    // 1) 损坏守卫：loadTimeline 因文件损坏返回的空时间线（带 __corrupt）绝不能写回，
    //    否则一次普通 append 就把整份历史覆盖成「空 + 新消息」（原文件已有 .corrupt-* 备份）。
    if (messages && messages.__corrupt === true && fs.existsSync(file)) {
      console.error("[timeline] 拒绝写入：会话 " + (sessionId || "default") + " 的时间线文件此前读取损坏（.corrupt-* 已备份），本次写入已丢弃以保护原文件。请人工核对恢复后重试。");
      notifyTimelineWriteRejected("时间线文件损坏，写入被拒（会话冻结中）", sessionId);
      return false;
    }
    // 2) 过期快照守卫：克隆数组带 __fp（load 时刻的盘上指纹）。盘上指纹已变＝load 与 save
    //    之间发生过其他写入（跨 await 携带旧快照的调用方式），放行会覆盖掉那些新写入——
    //    拒写并要求重新 load。现有同步原语（load→改→save 无 await）指纹必然一致，不受影响。
    if (messages && messages.__fp !== undefined && fs.existsSync(file)) {
      const curFp = timelineFingerprint(file);
      if (curFp && curFp !== messages.__fp) {
        console.error("[timeline] 拒绝写入：会话 " + (sessionId || "default") + " 的快照已过期（load 时指纹 " + messages.__fp + " ≠ 盘上当前 " + curFp + "，期间有其他写入）。本次写入已丢弃以避免覆盖新消息，请重新 loadTimeline 后再修改。");
        notifyTimelineWriteRejected("快照过期冲突，写入被拒（本条修改未落盘）", sessionId);
        return false;
      }
    }
    // 3) 墓碑守卫：文件已删除且仍在墓碑期内 → 拒绝重建（防迟到写入复活已删会话，见 markSessionDeleted）
    if (!fs.existsSync(file)) {
      if (isSessionTombstoned(safeSessionToken(sessionId))) {
        console.error("[timeline] 拒绝写入：会话 " + (sessionId || "default") + " 已删除且在墓碑期内，本次写入已丢弃（防迟到写入复活已删会话）。");
        notifyTimelineWriteRejected("会话已删除（墓碑期），迟到写入被拒", sessionId);
        return false;
      }
    }
    // 稳定 id：任何写盘路径都保证每条消息有唯一 id（老数据首次被写时补齐），
    // 供「编辑/删除 diff 协议」按 id 定点 patch，position 不动、不再重排。system 也统一给 id。
    for (const m of messages) { if (m && !m.id) m.id = crypto.randomUUID(); }
    // 1007-17 日记版本化（gitid）：日记消息 id 稳定，但正文会经 /xie-diary 编辑后同步回时间线
    // （syncDiaryTimelineMessages 改 content、不动 id）。只按 id 认就察觉不到内容变了。
    // 统一放在写盘出口补：覆盖全部创建路径（对话/MCP/唤醒）+ 编辑同步路径，不会漏打。
    // 指纹是确定性的：内容没变时重算值不变，重复写盘不会产生假变更。
    for (const m of messages) {
      if (!m || m.kind !== "diary") continue;
      try {
        const _dt = (typeof m.content === "string") ? m.content : normalizeContentToText(m.content);
        const _dh = contextReplacements.contentRevHash ? contextReplacements.contentRevHash(_dt) : "";
        if (_dh) m.diaryRev = "diary:" + ((m.diary_id != null) ? String(m.diary_id) : "") + ":" + _dh;
      } catch (e) { /* 单条失败不阻断写盘 */ }
    }
    const sp = messages.find(m => m.role === "system");
    const nonSP = messages.filter(m => m.role !== "system");
    // 兜底：任何写入路径都补齐缺失的 time（system 除外），避免历史消息/特殊事件缺时间
    backfillMissingTimes(nonSP);
    // 不再截断：完全保留客户端发送的全部消息（仅将 SP 放在首位）
    const final = sp ? [sp, ...nonSP] : nonSP;
    // 1010-21 写时保护：同步副本到 data/timeline_guard/（watchdog 巡检自动恢复，防误删）
    try { guardTimelineCopy(file, JSON.stringify(final)); } catch (e) { console.warn("[timeline-guard] 写保护失败:", e.message); }
    atomicWriteJsonSync(file, final);
    return true;
  }

  // ========================
  // 提取时间戳（支持多种格式）
  // 2026-09-30 V4 收敛：以下四个解析函数的本地实现已删，统一从 time_utils 引入
  // （见顶部 require 的别名映射：parseTimestampLabel/extractTimestamp/extractTrailingTimestampLabel/
  // extractCurrentTimeTagLabel）。extractTimestampWithMemory 的调用链保持不变。
  // ========================

  // 消息时间解析：优先 time 字段（客户端已传）→ <current_time> 标签 → 末尾时间缀 → 开头时间戳（AI 抄的）
  function extractTimestampWithMemory(msg) {
    if (msg && msg.time) {
      const d = new Date(msg.time);
      if (!isNaN(d.getTime())) return d;
    }
    const text = normalizeContentToText(msg.content);
    // 特殊事件：优先取内容【开头】的墙上时间（事件发生时间），
    // 避免末尾「，且设定了主动唤醒时间：…」被误当成消息末尾的时间缀，导致事件被排到上下文最底部。
    if (typeof isSpecialEvent === "function" && isSpecialEvent(msg)) {
      const fromContent = extractTimestamp(text);
      if (fromContent) return fromContent;
    }
    const fromTag = extractCurrentTimeTagLabel(text);
    if (fromTag) return fromTag;
    const fromTrailing = extractTrailingTimestampLabel(text);
    if (fromTrailing) return fromTrailing;
    const fromContent = extractTimestamp(text);
    if (fromContent) return fromContent;
    return null;
  }

  // 共影记录是整段观影的合并消息，开头是「（共影）2026-08-14 23:31 一起看《…》」；
  // 用首行时间作为整段记录的起始时间，注入主上下文时按这个时间落位，避免被推到末尾
  function extractCoRecordEventTime(msg) {
    if (!msg || typeof msg.content !== "string") return null;
    const m = msg.content.match(/^（共影）\s*(\d{4}[-/]\d{1,2}[-/]\d{1,2}(?:[ T]?)\d{1,2}[:：]\d{2})/);
    return m ? parseTimestampLabel(m[1]) : null;
  }

  // ========================
  // 消息判断
  // ========================
  function isSpecialEvent(msg) {
    // 结构化识别：与 context-replacements / context-compactor 统一，避免把真实对话里提到“记忆碎片/自动写了日记/推送”等词误判成事件
    return contextReplacements.isSpecialEvent(msg);
  }

  // 特殊事件注入分类：一个事件可能命中多类，返回命中的所有分类 key
  // 「真实对话消息」判定（时间线写入/计数/搜索的统一口径）：排除 system、工具调用、
  // 特殊事件、<system> 开头的 user 伪装消息，只认 user/assistant
  function isRealMessageForTimeline(msg) {
    if (msg.role === "system") return false;
    // 1018：新建会话时从上一个会话原样复制来的对话（只给 AI 看）——不显示、不计数、不参与合并/分支下标
    if (msg.kind === "recent_inherit") return false;
    if (msg.tool_calls) return false;
    if (isSpecialEvent(msg)) return false;
    const contentText = normalizeContentToText(msg.content);
    if (msg.role === "user" && contentText.trim().startsWith("<system>")) return false;
    return msg.role === "user" || msg.role === "assistant";
  }

  // ========================
  // 补齐缺失 time 字段
  // 规则：优先取紧随其后的用户消息时间（末尾时间缀），没有就取前面最近一条用户消息时间，再兜底服务器当前时间。
  // 只补一次（此后由 oldByContent 保持稳定），保证所有消息（含特殊事件）都有时间，可按时间段定位与压缩。
  // ========================
  function backfillMissingTimes(messages) {
    const arr = Array.isArray(messages) ? messages : [];
    const n = arr.length;
    // 每条消息“后面最近一条用户消息的时间”
    const nextUserTime = new Array(n).fill(null);
    let pending = null;
    for (let i = n - 1; i >= 0; i--) {
      nextUserTime[i] = pending;
      const m = arr[i];
      if (m && m.role === "user" && m.time) {
        const d = new Date(m.time);
        if (!isNaN(d.getTime())) pending = d;
      }
    }
    let prevUserTime = null;
    for (let i = 0; i < n; i++) {
      const m = arr[i];
      if (!m) continue;
      if (m.time) {
        const d = new Date(m.time);
        if (m.role === "user" && !isNaN(d.getTime())) prevUserTime = d;
        continue;
      }
      const pick = nextUserTime[i] || prevUserTime || new Date();
      m.time = pick instanceof Date ? pick.toISOString() : String(pick);
    }
    return arr;
  }

  // ========================
  // 构建 Timeline
  // ========================
  function buildTimeline(kelivoMessages, sessionId) {
    const oldTimeline = loadTimeline(sessionId);
    // position → 旧时间线消息，用于找回已保存的 time，避免历史消息每次都回落为服务器时间
    // 按 role+content 匹配旧时间线找回已保存的 time（position 在客户端增删后会错位，内容匹配更鲁棒）
    const oldByContent = new Map();
    for (const m of oldTimeline) {
      if (!m.time) continue;
      const key = m.role + "\u0000" + cardCanon(normalizeContentToText(m.content));   /* 11-06：与 keyOf 同口径 */
      if (!oldByContent.has(key)) oldByContent.set(key, m);
    }
    // 本批最后一条实时 user 消息的下标（接收时刻≈真实时间，供唤醒判断使用）；
    // 用下标而不是对象引用：map 展开后是新对象，引用比较永远为 false
    let lastUserFallbackIdx = -1;
    function toValidDate(value) {
      if (!value) return null;
      const d = new Date(value);
      return isNaN(d.getTime()) ? null : d;
    }
    function resolveMessageTime(msg, idx) {
      const direct = toValidDate(msg.time);
      if (direct) return direct;
      const old = oldByContent.get(msg.role + "\u0000" + cardCanon(normalizeContentToText(msg.content)));
      const oldTime = toValidDate(old && old.time);
      if (oldTime) return oldTime;
      const fromContent = extractTimestampWithMemory(msg);
      if (fromContent) return fromContent;
      // 只有本批最后一条实时 user 消息才回填服务器接收时刻（Kelivo 实时推送≈真实时间）；
      // 其余消息不再盖伪时间，避免历史消息全部堆在同一时刻导致时间感失真
      if (idx != null && idx === lastUserFallbackIdx) return new Date();
      return null;
    }
    function timeIsoOrUndefined(msg) {
      const d = resolveMessageTime(msg);
      return d ? d.toISOString() : undefined;
    }
    const newSystemMessages = kelivoMessages
      .filter(msg => msg.role === "system")
      .map(normalizeMessageForTimeline);
    const latestSP = newSystemMessages.length > 0 ? newSystemMessages[newSystemMessages.length - 1] : null;
    const oldSP = oldTimeline.find(msg => msg.role === "system");

    // 时间线图片原样保留：不裁剪、不压 [图片] 占位（2026-09-08）
    const realForTimeline = kelivoMessages.filter(isRealMessageForTimeline);
    const hasAnyImagePart = function (msg) { return Array.isArray(msg && msg.content) && msg.content.some(p => p && isImageContentPart(p)); };
    // 提前算好"本批最后一条实时 user 消息"的下标：resolveMessageTime 在下面 map 时就要用它，
    // 原实现赋值晚于使用导致回填分支永不生效
    lastUserFallbackIdx = -1;
    for (let i = realForTimeline.length - 1; i >= 0; i--) {
      if (realForTimeline[i].role === "user") { lastUserFallbackIdx = i; break; }
    }
    // 2026-09-08：时间线图片原样保留，不做历史裁剪/占位（keep_recent_image_turns 已移除）
    const newRealMessages = realForTimeline
      .map(function (m) {
        if (hasAnyImagePart(m)) return { ...m, content: m.content };      // 保留真实 image_url
        return normalizeMessageForTimeline(m);
      })
      .map(function (m, i) { return { ...m, _t: resolveMessageTime(m, i) }; });

    const oldSpecialEvents = oldTimeline.filter(isSpecialEvent).sort((a, b) => {
      const timeA = extractTimestampWithMemory(a);
      const timeB = extractTimestampWithMemory(b);
      if (timeA && timeB) return timeA - timeB;
      return 0;
    });

    const merged = [...newRealMessages];
    for (const event of oldSpecialEvents) {
      const eventTime = extractTimestampWithMemory(event);
      if (!eventTime) { merged.push(event); continue; }
      let inserted = false;
      for (let i = 0; i < merged.length; i++) {
        const msgTime = merged[i]._t || extractTimestampWithMemory(merged[i]);
        if (msgTime && msgTime >= eventTime) {
          merged.splice(i, 0, event);
          inserted = true;
          break;
        }
      }
      if (!inserted) merged.push(event);
    }

    const seen = new Set();
    const unique = merged.filter(msg => {
      const key = JSON.stringify({ role: msg.role, content: msg.content });
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

    // lastUserFallback 已在上方（map 之前）提前计算，这里不再赋值（原赋值晚于使用，是死代码）

    const result = [];
    if (latestSP) result.push({ ...latestSP, position: 0, time: timeIsoOrUndefined(latestSP) });
    else if (oldSP) result.push({ ...oldSP, position: 0, time: timeIsoOrUndefined(oldSP) });

    let realPos = 1;
    const finalMessages = [];
    let pendingSpecial = [];
    for (const msg of unique) {
      if (isSpecialEvent(msg)) {
        pendingSpecial.push(msg);
      } else {
        if (pendingSpecial.length > 0) {
          const prevRealPos = realPos - 1;
          const step = 1 / (pendingSpecial.length + 1);
          for (let i = 0; i < pendingSpecial.length; i++) {
            const { _t: _t1, ...cleanEvent } = pendingSpecial[i];
        finalMessages.push({ ...cleanEvent, position: parseFloat((prevRealPos + step * (i + 1)).toFixed(4)), time: timeIsoOrUndefined(pendingSpecial[i]) });
          }
          pendingSpecial = [];
        }
        const { _t, ...cleanMsg } = msg;
        finalMessages.push({ ...cleanMsg, position: realPos, time: timeIsoOrUndefined(msg) });
        realPos++;
      }
    }
    if (pendingSpecial.length > 0) {
      const lastRealPos = realPos - 1;
      for (let i = 0; i < pendingSpecial.length; i++) {
        const { _t: _t3, ...cleanEventTail } = pendingSpecial[i];
        finalMessages.push({ ...cleanEventTail, position: parseFloat((lastRealPos + 0.3 * (i + 1)).toFixed(4)), time: timeIsoOrUndefined(pendingSpecial[i]) });
      }
    }

    result.push(...finalMessages);
    return backfillMissingTimes(result);
  }


  /* [位置:server.js·cardCanon] [卡片 JSON 归一（一切按正文比对的地方都过它）] [11-06选方案B：落库前把 AI 写坏的卡片 JSON 修好再存。改正文会牵动按内容比对的逻辑（重试防重 tailHasReply、请求对齐 appendRequestMessages 的 keyOf、buildTimeline 按 role+content 找回旧时间）——客户端手里可能还拿着没修的原文，不归一会「盘上修过的回复在请求里找不到」而被当成被换掉的旧回复清尾。统一口径：比对前两边都过 cardCanon] [注释时间 2026-11-06] */
  function cardCanon(s) {
    if (typeof s !== "string" || s.indexOf("<card") < 0) return s;
    const r = phoneTags.fixCardTags(s);
    return r ? r.text : s;
  }
  /* [位置:server.js·repairMessageCards] [落库前修正卡片 JSON] [11-06：AI 写卡片偶发漏最外层 }（全量历史 195 张卡里 17 张语法错），此前只有前端渲染时就地兜，正文与历史数据一直是坏的、还会回灌给 AI 自己看。落库处修一遍再存：只修能修好的、掩码（代码块/反引号讲解里的示例）不动；修不好原样保留（前端照旧在正文留提示）。content / segments / stream_timeline 文本节点同口径] [注释时间 2026-11-06] */
  function repairMessageCards(msg) {
    if (!msg || msg.role !== "assistant") return 0;   /* 只改 AI 回复：用户正文里的字不许动 */
    let n = 0;
    const fixOne = function (s) { const r = phoneTags.fixCardTags(s); if (!r) return s; n += r.fixed; return r.text; };
    if (typeof msg.content === "string") msg.content = fixOne(msg.content);
    if (Array.isArray(msg.segments)) msg.segments = msg.segments.map(function (s) { return typeof s === "string" ? fixOne(s) : s; });
    if (Array.isArray(msg.stream_timeline)) msg.stream_timeline = msg.stream_timeline.map(function (nd) { return (nd && nd.type === "text" && typeof nd.text === "string") ? Object.assign({}, nd, { text: fixOne(nd.text) }) : nd; });
    return n;
  }
  // ========================
  // 追加消息（增量原语）
  // ========================
  // 方案二核心：把「每次写时间线 = 整文件重建覆盖」拆成「只往后追加」。
  // 批量版一次读盘/写盘/通知；新消息 position 依次 maxPos+0.5+i，绝不改动已有消息的
  // position —— 增量写入后 position 单调稳定，可作后续 patch 定位键。
  // opts.silent=true 时不推送前端；任一非 hidden 消息落库才会 sseNotify（与特殊事件 hidden 语义一致）。
  function appendMessages(sessionId, msgs, opts) {
    opts = opts || {};
    const list = (Array.isArray(msgs) ? msgs : [msgs]).filter(Boolean);
    if (!list.length) return [];
    const timeline = loadTimeline(sessionId);
    let maxPos = 0;
    for (const m of timeline) {
      if (m && m.position && m.position > maxPos) maxPos = m.position;
    }
    const out = list.map(function (m, i) {
      const nm = { time: new Date().toISOString(), ...m, position: maxPos + 0.5 + i, id: m.id || crypto.randomUUID() };
      /* [位置:server.js·appendMessages·trace] [11-08 产品确定 trace 落盘保留（显示给 AI）：正文里的 <trace>…</trace> 原样留在时间线，AI 后续上下文看得到自己写过的此刻；提取照旧挂 nm.trace（前端气泡）+ 整句存 data/trace_notes.json 并带 msg_id（召回）。前端显示不变——流式 srv:drop 与历史渲染 fe:drop 照剥，只显 ✦ 气泡。keepBody 第三参在 lib/trace.js；回滚=去掉第三参（原版 data/backups/trace-keep-20261108/，git 上一个提交也可回）；失败不影响落盘] [注释时间 2026-11-08] */
      try { if (nm.role === "assistant" && typeof nm.content === "string" && nm.content.indexOf("<trace") >= 0) { if (traceLib.extractFromMessage(nm, sessionId, true) && nm.trace && nm.trace.content) { try { traceNotes.add({ content: nm.trace.content, session_id: sessionId, msg_id: nm.id, at: nm.trace.at || nm.time }); } catch (_) {} } } } catch (e) { console.warn("[trace] 剥离失败:", e.message); }
      /* [位置:server.js·appendMessages·card] [落库前修卡片 JSON] [11-06 方案B：实现见 repairMessageCards；只处理 assistant，修不好原样存] [注释时间 2026-11-06] */
      try { const _cf = repairMessageCards(nm); if (_cf) console.log("[card] 落库前修好 " + _cf + " 段卡片 JSON session=" + (sessionId || "default")); } catch (e) { console.warn("[card] 落库前修卡片失败:", e && e.message); }
      timeline.push(nm);
      return nm;
    });
    saveTimeline(timeline, sessionId);
    unarchiveSession(sessionId);   // 新消息落库 → 自动取消归档
    if (!opts.silent && out.some(m => !m.hidden)) sseNotify(sessionId);
    return out;
  }

  function appendMessage(sessionId, msg, opts) {
    return appendMessages(sessionId, [msg], opts)[0] || null;
  }

  // 按稳定 id 定点修改一条消息（编辑同步）——只改这一条，保留其余消息 position，不重排。
  // patch 只覆盖传入的键（前端 diff 只发 {op:'edit', id, newContent} 类，不传 position/id）。
  function patchMessage(sessionId, id, patch) {
    if (!id) return null;
    const timeline = loadTimeline(sessionId);
    const idx = timeline.findIndex(m => m && m.id === id);
    if (idx < 0) return null;
    timeline[idx] = { ...timeline[idx], ...patch, id };
    saveTimeline(timeline, sessionId);
    sseNotify(sessionId);
    return timeline[idx];
  }

  // 剥掉日记正文开头的「## 时间」头行（时间线 [DIARY] 消息从不带该头，见 lib/diary.js 落库格式）
  function diaryBodyOnly(content) {
    return String(content || "").replace(/^##[^\n]*\n+/, "").trim();
  }

  // 日记 ↔ 时间线同步（2026-10-19，替代恒返回 0 的 syncDiarySpecialEvents）：按 diary_id 外键
  // 定点更新时间线里的 kind=diary 消息正文。页面编辑/恢复日记后调用，保证「聊天上下文」面
  // 与「谢的日记页面」面一致（跨窗口注入面直接读 diary.json，天然同步；隐藏按拍板不动时间线）。
  // 时间线消息不存在（存量未回填/旧消息无外键）时返回 missing:true，由调用方决定是否提示。
  function syncDiaryTimelineMessages(sessionId, diaryId, newWrappedContent) {
    if (diaryId == null) return { patched: 0, missing: true };
    try {
      const sid = sessionId || "default";
      const timeline = _loadTimeline(sid);
      let patched = 0;
      const next = timeline.map(function (m) {
        if (m && m.kind === "diary" && m.diary_id === diaryId) {
          patched++;
          return Object.assign({}, m, { content: newWrappedContent });
        }
        return m;
      });
      if (!patched) return { patched: 0, missing: true };
      _saveTimeline(next, sid);
      sseNotify(sid);
      console.log("[diary] 已按 diary_id=" + diaryId + " 同步时间线 " + patched + " 条消息");
      return { patched: patched, missing: false };
    } catch (e) {
      console.warn("[diary] 时间线同步失败 (diary_id=" + diaryId + "):", e.message);
      return { patched: 0, missing: true, error: e.message };
    }
  }

  // 工具调用记录消息判定（服务器写入格式：assistant + 「【工具调用记录】」开头）
  function isToolNoteMessage(m) {
    return !!m && m.role === "assistant" && typeof m.content === "string" && m.content.startsWith("【工具调用记录】");
  }

  // 盘尾最后一条真实回复是否与新回复同内容（重试/断线重发防重：命中则跳过追加，不重复写）
  function tailHasReply(sessionId, content) {
    const timeline = loadTimeline(sessionId);
    for (let i = timeline.length - 1; i >= 0; i--) {
      const m = timeline[i];
      if (!m || m.role === "system") continue;
      if (isToolNoteMessage(m)) continue;
      if (isSpecialEvent(m)) continue;
      const _c0 = normalizeContentToText(content);
      const _c = cardCanon((typeof _c0 === "string" && _c0.indexOf("<trace") >= 0) ? traceLib.stripTrace(_c0).text : _c0);   /* 11-06：落库时卡片 JSON 已修，比对前两边都过 cardCanon，防重不失效 */
      return m.role === "assistant" && cardCanon(traceLib.stripTrace(normalizeContentToText(m.content)).text) === _c;   /* 11-08：trace 落盘保留原文（产品确定），库存新消息正文含 <trace>，比对前两边都剥（旧数据正文无 trace，剥=原样），重试防重不失效 */
    }
    return false;
  }

  // 剥离前端为「给上游模型看」而拼进 content 的工具记录段（buildMessages 加的「【本回复前调用工具记录】…」）。
  // 只应存在于转发给上游时，绝不落进时间线（否则刷新后会当正文显示、工具胶囊丢失）。
  function stripFrontendToolNote(content) {
    if (typeof content !== "string") return content;
    const idx = content.indexOf("\n\n【本回复前调用工具记录】");
    if (idx < 0) return content;
    return content.slice(0, idx);
  }

  // 以盘上为基同步「请求消息」：人设同步 + 去重补齐 + 尾部对齐，替代拿请求全量重建覆盖。
  // 用于发消息首保存 / MCP 写回：盘上永远是完整历史，请求里缺的补、多的（重生成换掉的旧回复）按覆盖语义清尾。
  function appendRequestMessages(sessionId, reqMsgs, opts) {
    opts = opts || {};
    const existing = _loadTimeline(sessionId);
    const reqList = Array.isArray(reqMsgs) ? reqMsgs : [];
    const keyOf = function (m) { return m.role + "\u0000" + cardCanon(normalizeContentToText(m.content)); };   /* 11-06：卡片 JSON 落库时已修，键也归一，客户端拿原文也能对上 */
    const reqReal = reqList.filter(function (m) {
      return m && !m.tool_calls && !m.tool_call_id && !isSpecialEvent(m) && (m.role === "user" || m.role === "assistant");
    }).map(function (m) {
      // 落盘前剥离前端拼段，避免污染时间线（content 保持干净，刷新靠 tools 富字段渲染胶囊）
      const c = stripFrontendToolNote(m.content);
      return c === m.content ? m : { ...m, content: c };
    });
    const reqKeys = new Set(reqReal.map(keyOf));
    const reqLastReal = reqReal.length ? reqReal[reqReal.length - 1] : null;
    let changed = false;

    // 0) 重生成锚点截断（2026-09-23 新增）
    //    语义：移除锚点 user 消息**之后的全部时间线内容**（含特殊事件，用户拍板），保留锚点本身。
    //    为什么必须新增：下方第 2 步的「尾部对齐」按内容键匹配且**遇到 user 就停**
    //    （原设计是为防止局部窗口请求误删历史——请求只带尾部 UPLOAD_WINDOW 条时，
    //     前面消息都不在 reqKeys 里，一路清到底会误删）。副作用是**从中间重生成清不干净**：
    //    盘上会残留被移除的旧回复及其后的 user 消息，刷新/SSE 补拉时它们会「复活」并插到新回复之后。
    //    改为由前端显式上报锚点 id、服务端按 id 硬截断：边界明确、与上传窗口无关、不会误删历史。
    //    防御：锚点须存在、须是 user（只删「该 user 之后的回复」）、且不能在盘尾（无内容可删则跳过）。
    //    不传该参数时行为与改动前**完全一致**（旧客户端/第三方客户端不受影响）。
    /* [位置:server.js·appendRequestMessages 步骤0·版本存档] [重新生成 / 编辑后重新生成：截断前把旧内容存成一个版本] [11-10：opts.regenVersion 为真（前端显式「重新生成」或「编辑后重新生成」才传；发送失败的重试不传，免得残缺回复被存成版本）时，截断前把「锚点用户消息内容 + 它之后的整段」记入 pendingArchive，等时间线落盘成功后再写 lib/timeline-versions；opts.regenEdit 是编辑后的新内容，存档后换到锚点上。锚点之后已有压缩块则不存档（照旧截断，避免版本里带着对不上的压缩区间）。同一次请求的第二次调用（MCP 写回）尾巴已空且内容已是新的，不会重复存档] [注释时间 2026-11-10] */
    const _anchorId = String(opts.regenAnchorId || "").trim();
    let _regenAnchorIdx = null;   // 2026-10-08 方案A：重生成锚点 index（清尾后快照处理用）
    let _regenRemoved = 0;
    let _regenEdited = false;
    let _pendingArchive = null;
    if (_anchorId) {
      const _ai = existing.findIndex(function (m) { return m && m.id === _anchorId; });
      const _anchorOk = _ai >= 0 && existing[_ai].role === "user";
      const _hasEdit = _anchorOk && opts.regenEdit !== undefined && opts.regenEdit !== null;
      const _editChanged = _hasEdit && JSON.stringify(opts.regenEdit) !== JSON.stringify(existing[_ai].content);
      if (_anchorOk && (_ai < existing.length - 1 || _editChanged)) {
        const _removed = existing.length - (_ai + 1);
        if (opts.regenVersion) {
          let _blocked = false;
          try {
            const _rg = contextReplacements.locateEnabledRanges ? contextReplacements.locateEnabledRanges(sessionId, existing) : [];
            _blocked = _rg.some(function (r) { return !r.hidden && r.e > _ai; });
          } catch (e) { _blocked = true; }
          if (!_blocked) _pendingArchive = { anchorId: _anchorId, content: existing[_ai].content, tail: existing.slice(_ai + 1), mode: _editChanged ? "user" : "ai" };
          else console.warn("[regen] 锚点之后有压缩块，本次不存版本: session=" + (sessionId || "default") + " anchor=" + _anchorId.slice(0, 8));
        }
        if (_editChanged) { existing[_ai] = Object.assign({}, existing[_ai], { content: opts.regenEdit }); _regenEdited = true; }
        existing.splice(_ai + 1);
        _regenAnchorIdx = _ai;
        _regenRemoved = _removed;
        changed = true;
        console.log("[regen] 按锚点 id 截断时间线: session=" + (sessionId || "default") +
          " anchor=" + _anchorId.slice(0, 8) + " 移除=" + _removed + (_regenEdited ? " 已换新内容" : "") + (_pendingArchive ? " 存版本" : ""));
      } else if (_ai >= 0) {
        console.warn("[regen] 锚点不合法，忽略截断（回退原尾部对齐）: idx=" + _ai +
          " role=" + (existing[_ai] && existing[_ai].role) + " len=" + existing.length);
      } else {
        console.warn("[regen] 锚点 id 未在盘上找到，忽略截断: " + _anchorId.slice(0, 8));
      }
    }

    // 1) 人设同步（2026-09-24 B 方案）：以服务端权威 system 为准写盘上，忽略请求里带的 system。
    //    旧逻辑拿前端拼的 system 覆盖盘上，前端异步加载/换设备/备份缺失时会把会话专属人设冲成全局。
    //    现在权威来源是 session-prompts.json -> prompt-backups.json -> chat-settings.json，前端带什么都不再改盘上。
    const authoritativeSP = (typeof resolveSessionSystemPrompt === "function")
      ? (resolveSessionSystemPrompt(sessionId) || "") : "";
    if (authoritativeSP.trim()) {
      // 1007-17 人设版本化（gitid）：人设是原地改 content、id 不变的（见下面 diskSP.content = ...），
      // 只按消息 id 认不出「人设换过了」。故打 spRev = 备份标识 + 内容指纹：
      // 换人设（backupId 变）/ 编辑同一份备份的正文（指纹变）都会落成不同版本。
      // 该字段在出口被 sanitizeForUpstream 剥掉，不进上游；只供内部识别版本。
      const _spGit = "sp:" + (sessionPromptBackupId(sessionId) || "global") + ":"
        + (contextReplacements.contentRevHash ? contextReplacements.contentRevHash(authoritativeSP) : "");
      const diskSP = existing.find(function (m) { return m && m.role === "system"; });
      if (!diskSP) {
        existing.unshift({ role: "system", content: authoritativeSP, position: 0, spRev: _spGit });
        changed = true;
      } else if (normalizeContentToText(diskSP.content) !== authoritativeSP) {
        diskSP.content = authoritativeSP;
        diskSP.spRev = _spGit;
        changed = true;
      } else if (diskSP.spRev !== _spGit) {
        // 内容一致但标识缺失或过期（存量数据 / 换了备份但正文恰好相同）→ 只补标识，不动内容
        diskSP.spRev = _spGit;
        changed = true;
      }
    }

    // 2) 尾部对齐（重生成覆盖语义）：仅当请求最后一条真实消息是 user（用户在等一条新回复）才做；
    //    连播/后台续写（请求尾是 assistant）不对齐，历史原样保留。
    //    从盘尾往前收集「不在请求键集的 assistant 真实回复」（【工具调用记录】视为附属一并入段），
    //    遇到请求内消息 / user / 特殊事件即停。收集到的整段只有在其前一条锚点消息属于请求键集
    //    （= 重生成：user 消息双方都在，仅回复被换掉）时才清除；锚点也不在请求集
    //    （= 跨设备/局部请求滞后，别端刚写的回复）则原样保留，绝不误删。
    let cut = existing.length;
    let anchor = -1;   // 1010-31 紧急修复：原 let 声明在内层块、下方 _tailAnchorIdx = anchor 外层引用
                       // → 尾部切割一旦发生必抛 ReferenceError: anchor is not defined → 聊天请求 500（消息"秒没了"）
    if (reqLastReal && reqLastReal.role === "user") {
      for (let i = existing.length - 1; i >= 0; i--) {
        const m = existing[i];
        if (!m || m.role === "system") continue;
        if (m.kind === "recent_inherit") break;   // 1018：承接来的原消息是边界，绝不当作「被换掉的旧回复」清掉
        if (isToolNoteMessage(m)) continue;
        if (m.role === "assistant" && !isSpecialEvent(m) && !reqKeys.has(keyOf(m))) { cut = i; continue; }
        break;
      }
      if (cut < existing.length) {
        anchor = -1;
        for (let i = cut - 1; i >= 0; i--) {
          const m = existing[i];
          if (!m || m.role === "system" || isToolNoteMessage(m) || isSpecialEvent(m)) continue;
          anchor = i;
          break;
        }
        const anchorInReq = anchor >= 0 && reqKeys.has(keyOf(existing[anchor]));
        if (!anchorInReq) cut = existing.length;
      }
    }
    let removedTail = 0;
    let _tailAnchorIdx = null;   // 2026-10-08 方案A：尾部对齐场景的锚点 index（清尾后快照处理用）
    if (cut < existing.length) {
      removedTail = existing.length - cut;
      _tailAnchorIdx = anchor;
      existing.splice(cut);
      changed = true;
    }

    // 3) 去重补齐：请求里盘上还缺的真实消息按序追加（user 与 assistant 都补，防旧缓存设备回补丢消息）。
    //    按 id 防重优先：有 id 的消息只按 id 判存在（真正重复消息跳过；连发同句两条不同 id 都保留，
    //    不再被 role+content 键并掉）；无 id 的请求消息（前端未赋 id）回退 role+content 键防重（保留旧行为）。
    const diskById = new Set(existing.filter(function (m) { return m && m.id; }).map(function (m) { return m.id; }));
    // 1018：承接来的原消息不参与内容键防重（新会话第一句恰好与它同文时不被吞）
    const diskKeys = new Set(existing.filter(function (m) { return m && m.content != null && m.kind !== "recent_inherit"; }).map(keyOf));
    const appended = [];
    for (const m of reqReal) {
      if (m.id && diskById.has(m.id)) continue;
      const k = keyOf(m);
      if (!m.id && diskKeys.has(k)) continue;
      if (m.id) diskById.add(m.id);
      diskKeys.add(k);
      appended.push(m);
    }
    if (appended.length) {
      let maxPos = 0;
      for (const m of existing) {
        if (m && m.position && m.position > maxPos) maxPos = m.position;
      }
      for (let i = 0; i < appended.length; i++) {
        existing.push({ time: new Date().toISOString(), ...appended[i], position: maxPos + 0.5 + i });
      }
      changed = true;
    }

    if (changed) {
      const _saved = _saveTimeline(existing, sessionId);
      /* 版本存档：时间线落盘成功才写（落盘被拒时版本文件保持原样，不会出现「存了版本但时间线没变」）；存档失败只记日志，不挡重新生成 */
      if (_pendingArchive && _saved !== false) {
        try {
          const _tv = require("./timeline-versions");
          const _store = _tv.load(baseDir, sessionId);
          const _r = _tv.archive(_store, _pendingArchive.anchorId, { content: _pendingArchive.content, tail: _pendingArchive.tail }, _pendingArchive.mode);
          _tv.save(baseDir, sessionId, _store);
          console.log("[regen] 版本已存档: session=" + (sessionId || "default") + " anchor=" + _pendingArchive.anchorId.slice(0, 8) + " level=" + _r.level + " 共" + _r.count + "个版本");
        } catch (e) { console.warn("[regen] 版本存档失败（不影响重新生成）:", e && e.message); }
      }
      unarchiveSession(sessionId);   // 新消息落库 → 自动取消归档
      sseNotify(sessionId);
      // 2026-10-08 方案A：清尾（重生成）后按锚点位置处理快照——
      // 尾部区 → 无操作（读取侧收缩自愈）；content 区且其后无 rep 块 → 截断；其后有 rep 块 → 全量重建。
      const _cutAnchor = (_regenAnchorIdx !== null) ? _regenAnchorIdx : _tailAnchorIdx;
      if ((_regenRemoved > 0 || _regenEdited || removedTail > 0) && _cutAnchor !== null) {
        _handleSnapshotAfterTailCut(sessionId, existing, _cutAnchor);
      }
    }
    return { appended: appended.length, removedTail: removedTail, changed: changed };
  }

  // 2026-10-08 方案A：清尾（重生成截断/尾部对齐）后的 v2 快照处理。
  // 语义：重生成删掉了锚点之后的消息。若锚点在 content 区 → 冻结内容里残留旧回复，必须截断/重建；
  // 若在尾部区 → 快照不含尾部，只需在时间线变短时收缩 snap_point（写回保持自洽）。
  function handleSnapshotAfterTailCut(sessionId, timeline, anchorIdx) {
    try {
      const sv2 = require("../context/context-snapshot-v2");
      const snap = sv2.loadSnapshot(baseDir, sessionId);
      if (!snap || !Array.isArray(snap.content) || !Number.isFinite(snap.snap_point)) return;
      const sp = Number(snap.snap_point);
      const tl = Array.isArray(timeline) ? timeline : [];
      if (anchorIdx === null || anchorIdx === undefined || anchorIdx < 0) {
        sv2.markStale(baseDir, sessionId, "tail-cut-no-anchor");
        return;
      }
      if (anchorIdx < sp) {
        // content 区：其后有 rep 块 → 全量重建（避免摘要丢失）；否则截断
        const ranges = (contextReplacements.locateEnabledRanges ? contextReplacements.locateEnabledRanges(sessionId, tl) : []);
        const hasRepAfter = ranges.some(function (r) { return !r.hidden && r.e > anchorIdx; });
        if (hasRepAfter) {
          sv2.markStale(baseDir, sessionId, "regen-content-rep");
          console.log("[ctx-snapshot-v2] 清尾后快照全量重建（锚点后仍有 rep 块） session=" + (sessionId || 'default') + " anchor=" + anchorIdx);
          return;
        }
        const keepIds = [];
        for (let i = 0; i < anchorIdx && i < tl.length; i++) { const m = tl[i]; if (m && m.id) keepIds.push(m.id); }
        const okT = sv2.truncateSnapshot(baseDir, sessionId, keepIds, anchorIdx);
        console.log(okT
          ? ("[ctx-snapshot-v2] 清尾快照已截断 session=" + (sessionId || 'default') + " snap_point=" + anchorIdx)
          : ("[ctx-snapshot-v2] 清尾快照截断失败（读取侧自愈兜底） session=" + (sessionId || 'default')));
      } else if (tl.length < sp) {
        // 尾部区删除且时间线变短 → 收缩 snap_point 写回（保持快照自洽，读取侧不再每次收缩）
        snap.snap_point = tl.length;
        sv2.saveSnapshot(baseDir, sessionId, snap);
        console.log("[ctx-snapshot-v2] 清尾后 snap_point 收缩 " + sp + "→" + tl.length + " session=" + (sessionId || 'default'));
      }
      // anchorIdx >= sp 且时间线未短于快照点 → 尾部区操作，无处理
    } catch (e) {
      console.warn("[ctx-snapshot-v2] 清尾快照处理失败:", e && e.message);
    }
  }

  // ========================
  // 追加特殊事件
  // ========================
  function appendSpecialEvent(content, extra, sessionId) {
    let newEvent;
    // 按事件内容自带的墙上时间戳插位（唤醒/日记/推送回显/共影首段时间），
    // 而不是一律追加到末尾——否则事件落库晚于其后消息时会被排到错误时间位置。
    // 容量提醒（（容量提醒）…）不带开段时间戳，解析失败回退原 appendMessage 行为。
    const evTime = extractTimestamp(content) || extractCoRecordEventTime({ content });
    if (evTime && !isNaN(evTime.getTime())) {
      const evMs = evTime.getTime();
      const timeline = loadTimeline(sessionId);
      let insertAt = timeline.length;
      for (let i = 0; i < timeline.length; i++) {
        const m = timeline[i];
        if (!m) continue;
        const mt = extractTimestampWithMemory(m) || extractCoRecordEventTime(m);
        if (mt && !isNaN(mt.getTime()) && mt.getTime() >= evMs) { insertAt = i; break; }
      }
      const prev = insertAt > 0 ? timeline[insertAt - 1] : null;
      const next = insertAt < timeline.length ? timeline[insertAt] : null;
      let pos;
      if (prev && next) pos = (Number(prev.position || 0) + Number(next.position || 0)) / 2;
      else if (prev) pos = Number(prev.position || 0) + 0.5;
      else if (next) pos = Math.max(0, Number(next.position || 0) - 0.5);
      else pos = 1;
      const msg = { time: evTime.toISOString(), role: "assistant", content, ...(extra || {}), position: pos, id: crypto.randomUUID ? crypto.randomUUID() : (String(Date.now()) + '-' + Math.random().toString(36).slice(2)) };
      timeline.splice(insertAt, 0, msg);
      saveTimeline(timeline, sessionId);
      newEvent = msg;
    } else {
      newEvent = appendMessage(sessionId, { role: "assistant", content, ...(extra || {}) });
    }
    // 插位分支已手动触发保存，此处需按 hidden 决定是否推前端刷新；
    // appendMessage 分支已在其内部处理过 sseNotify，不再重复。
    if (evTime && !(newEvent && newEvent.hidden)) sseNotify(sessionId);
    // 特殊事件（唤醒/日记/共影/推送）落库后只保留长度日志（可能含推送正文，避免泄漏）。
    console.log(`\n已记录特殊事件 (session ${sessionId || "default"}, position ${newEvent.position}, chars ${normalizeContentToText(content).length})\n`);
  }

  const _loadTimeline = (deps && deps._loadTimeline) || loadTimeline;
  const _saveTimeline = (deps && deps._saveTimeline) || saveTimeline;
  const _handleSnapshotAfterTailCut = (deps && deps._handleSnapshotAfterTailCut) || handleSnapshotAfterTailCut;

  return {
    timelineFingerprint,
    cloneTimeline,
    loadTimeline,
    saveTimeline,
    isSessionTombstoned,
    markSessionDeleted,
    extractTimestampWithMemory,
    isSpecialEvent,
    isRealMessageForTimeline,
    backfillMissingTimes,
    buildTimeline,
    cardCanon,
    repairMessageCards,
    appendMessages,
    appendMessage,
    patchMessage,
    diaryBodyOnly,
    syncDiaryTimelineMessages,
    isToolNoteMessage,
    tailHasReply,
    stripFrontendToolNote,
    appendRequestMessages,
    handleSnapshotAfterTailCut,
    appendSpecialEvent,
  };
}

module.exports = { createTimeline };
