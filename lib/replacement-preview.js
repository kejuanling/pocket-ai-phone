'use strict';
/* [位置:lib/replacement-preview.js] [上下文压缩统一替换预览] [从 server.js 批 7a 拆出的统一替换预览逻辑，合并 AI 与手工替换块并计算未覆盖区与容量 token 分解] [注释时间 2026-12-02] */

// 归一化内容键：去 memory/pin/current_time 块 + 压缩空白（与发送侧 applyReplacements 同口径）
function nKeyOfMsg(m) {
  const c = typeof (m && m.content) === "string" ? m.content : JSON.stringify((m && m.content) || "");
  const stripped = c
    .replace(/<memory>[\s\S]*?<\/memory>/gi, "")
    .replace(/<pin>[\s\S]*?<\/pin>/gi, "")
    .replace(/<current_time>[\s\S]*?<\/current_time>/gi, "")
    .replace(/<star\b[^>]*>(?:\s*<\/star\s*>)?/gi, "")
    .replace(/\s+/g, " ")
    .trim();
  return String((m && m.role) || "") + "\u0000" + stripped;
}

function createReplacementPreview(deps) {
  const {
    contextReplacements,
    contextCompactor,
    getMemoryEngine,
    memoryEngine,
  } = deps;

  // 压缩索引位置表：非特殊事件的可压缩消息 -> 压缩空间下标（0 起）
  function compressiblePosMap() {
    const items = contextReplacements.compressibleItems();
    const map = new Map();
    items.forEach(function (e, idx) {
      if (contextReplacements.isSpecialEvent(e.msg)) return;
      const k = nKeyOfMsg(e.msg);
      if (!map.has(k)) map.set(k, idx);
    });
    return map;
  }

  function buildUnifiedReplacementPreview(includeMessages, excludeGapMsgs) {
    // 多会话：记录显式按当前会话过滤（与 applyReplacements 套用、blocks 路由 manualRecordsSorted 同口径），
    // 不再只靠"锚点锚不到就跳过"的软隔离——跨会话内容撞键时其他会话的块会被误显示/误操作。
    const curSession = contextReplacements.getActiveSession() || "default";
    // 手工块序号单一来源：manualRecordsSorted()（按会话过滤+排序）的下标，
    // 预览中因锚点/窗口被跳过的块不占序号，避免后续块 blockIndex 漂移导致 blocks 路由错位。
    const manualOrdinals = new Map();
    contextReplacements.manualRecordsSorted().forEach(function (rec, i) { manualOrdinals.set(rec.id, i); });
    const records = contextReplacements.loadItems().filter(it => !it.removed && (!it.session || it.session === curSession));
    const items = contextReplacements.compressibleItems();
    const totalCompressible = items.length;
    const compactCount = totalCompressible;
    const timeline = contextReplacements.loadTimeline() || [];
    const nonSys = timeline.filter(m => m && m.role !== "system");
    // 当前窗口起点：旧窗口块不显示（首条锚点消息早于窗口起点的块视为不在当前时间线）
    const windowStartMs = contextReplacements.currentWindowStartMs(timeline);

    function keyOf(m) {
      return String(m.role || "") + "\u0000" + String(m.content || "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    }
    // 与发送侧 applyReplacements 同口径的归一化键，用于锚点定位（见模块级 nKeyOfMsg）
    const nKeyOf = nKeyOfMsg;
    // 压缩索引位置表：非特殊事件消息按归一化键定位（与发送侧 tlKeyToPos 同口径）
    const itemPosByKey = compressiblePosMap();
    // 消息 id -> 压缩下标：与发送侧同口径的 id 优先定位（id 唯一，不受内容编辑/位置漂移/短消息撞键影响）
    const idPosByKey = new Map();
    items.forEach(function (e, idx) {
      if (e && e.msg && e.msg.id != null && e.msg.id !== "") idPosByKey.set(String(e.msg.id), idx);
    });

    const chunks = [];
    let totalChars = 0;
    items.forEach(function (e) { totalChars += String(e.msg.content || "").length; });

    records.forEach(function (it) {
      const matched = (Array.isArray(it.matched) && it.matched.length > 0) ? it.matched : [];
      if (matched.length === 0) return;
      // 锚点定位（与发送侧一致）：取首/末条非特殊压缩消息在时间线中的实际位置作为块边界。
      // 命中则显示为“已覆盖”，未命中则视为“未覆盖”（此时发送侧同样不会替换）。
      let aStart = null;
      for (let i = 0; i < matched.length; i++) {
        const m = matched[i];
        if (m && m.role !== "system" && !contextReplacements.isSpecialEvent(m)) { aStart = m; break; }
      }
      let aEnd = null;
      for (let i = matched.length - 1; i >= 0; i--) {
        const m = matched[i];
        if (m && m.role !== "system" && !contextReplacements.isSpecialEvent(m)) { aEnd = m; break; }
      }
      if (!aStart || !aEnd) return;
      // 手工块：优先信任创建时落库的精确压缩索引（0 起）。锚点定位在块首尾含特殊事件、
      // 或短消息归一化后撞键时会漂移，导致块被削头尾或整块丢弃。
      // 但存储编号只在时间线未重建/未换窗口时有效：首条 matched 与同编号消息内容一致才信任，
      // 否则退回内容锚点定位，避免旧窗口块的编号漂移到新窗口消息上（与发送侧 recordCompRange 同口径）。
      const storedStart = it.range && it.range.start_index;
      const storedEnd = it.range && it.range.end_index;
      const hasStoredIdx = Number.isInteger(storedStart) && Number.isInteger(storedEnd);
      let storedValid = false;
      if (hasStoredIdx) {
        const m0 = matched[0];
        const atStart = items[storedStart];
        storedValid = !!(m0 && atStart && nKeyOf(m0) === nKeyOf(atStart.msg));
      }
      let compStart = -1;
      let compEnd = -1;
      if (hasStoredIdx && storedValid) {
        compStart = Math.max(0, storedStart);
        compEnd = Math.min(storedEnd, items.length - 1);
        if (compStart >= items.length || compEnd < compStart) return;
      } else {
        // id 精确匹配优先（与发送侧 applyReplacements 同口径）：matched 首尾带 id 且时间线可查时
        // 直接定位区间，内容搜索跳过——高频短语内容撞键从根上消失。
        const sId = aStart && aStart.id != null && aStart.id !== "" ? String(aStart.id) : "";
        const eId = aEnd && aEnd.id != null && aEnd.id !== "" ? String(aEnd.id) : "";
        const kIdStart = sId ? idPosByKey.get(sId) : undefined;
        const kIdEnd = eId ? idPosByKey.get(eId) : undefined;
        if (kIdStart !== undefined && kIdEnd !== undefined && kIdEnd >= kIdStart) {
          compStart = kIdStart;
          compEnd = kIdEnd;
        } else {
          // id 查不到（第三方导入/旧记录未迁移）才回退内容锚点匹配。
          // 与发送侧 applyReplacements 同口径：用首/末条非特殊事件 matched 定位块边界。
          // 不整段扫描 matched，避免短消息归一化撞键把旧窗口块错配到新窗口。
          const kStart = itemPosByKey.get(nKeyOf(aStart));
          if (kStart === undefined) return;
          compStart = kStart;
          let kEnd = itemPosByKey.get(nKeyOf(aEnd));
          if (kEnd === undefined) {
            for (let i = matched.length - 2; i >= 0; i--) {
              const m = matched[i];
              if (!m || m.role === "system" || contextReplacements.isSpecialEvent(m)) continue;
              kEnd = itemPosByKey.get(nKeyOf(m));
              if (kEnd !== undefined) break;
            }
          }
          if (kEnd === undefined || kEnd < compStart) return;
          compEnd = kEnd;
        }
        // 区间膨胀闸（与发送侧同口径）：首尾之一误匹配到远处重复内容时整块拒绝（发送侧同样不注入），
        // 显示为未覆盖区而不是假范围。
        if (matched.length > 0 && (compEnd - compStart + 1) > matched.length * 1.5 + 20) return;
      }
      // 窗口隔离：块首条消息的实际时间早于当前窗口起点 → 旧窗口块，不显示（发送侧同样不注入）
      if (windowStartMs !== null) {
        const firstMsg = items[compStart] && items[compStart].msg;
        const t = firstMsg ? contextReplacements.messageTime(firstMsg) : null;
        if (t && t.getTime() < windowStartMs) return;
      }
      const headK = keyOf(aStart);
      const tailK = keyOf(aEnd);
      let nsHi = -1, nsTi = -1;
      for (let i = 0; i < nonSys.length; i++) if (keyOf(nonSys[i]) === headK) { nsHi = i; break; }
      for (let i = (nsHi >= 0 ? nsHi : 0); i < nonSys.length; i++) if (keyOf(nonSys[i]) === tailK) { nsTi = i; break; }
      const text = contextReplacements.recordText(it);
      const tl = String(it.range_label || "").split(" ~ ");
      const manual = it.source === "manual";
      chunks.push({
        aiRep: !manual,
        repId: manual ? undefined : it.id,
        id: it.id,
        source: it.source || "ai",
        index: 0,
        blockStart: compStart,
        blockEnd: compEnd,
        firstIdx: nsHi,
        lastIdx: nsTi,
        count: compEnd - compStart + 1,
        chars: text.length,
        startTime: tl[0] || "",
        endTime: tl[1] || "",
        head: text.slice(0, 40),
        tail: "",
        signature: "ctxrep_" + it.id,
        cached: !!text,
        summary: text,
        generatedAt: it.created_at || null,
        mode: manual ? "manual" : "ai",
        manual: manual,
        enabled: it.enabled !== false,
        manualHidden: it.hidden === true,
        range_label: it.range_label || "",
        // 消息 id 边界（批量导入识别用）：首/尾非特殊压缩消息的自带 id，id 稳定不受内容编辑/位置漂移影响
        first_id: (aStart && aStart.id) ? String(aStart.id) : undefined,
        last_id: (aEnd && aEnd.id) ? String(aEnd.id) : undefined,
        original_preview: matched.slice(0, 2).map(m => ({ role: m.role, content: String(m.content || "").slice(0, 150) })),
        history: (Array.isArray(it.history) ? it.history : []).map(function (h, i) { return { index: i, summary: h.summary, generatedAt: h.generatedAt, mode: h.mode || (manual ? "edited" : "ai"), manual: h.manual === true || manual }; }).slice(0, 8),
        msgs: includeMessages ? matched.map((function () {
          // loadMarks 提到循环外：matched 数百条时逐条调用会放大读盘（现走缓存，仍省每条的重复调用）
          const _marks = contextReplacements.loadMarks ? contextReplacements.loadMarks() : {};
          return function (m, i) {
            const _key = contextReplacements.contentKey(m);
            // 手工块：编号=存储起点+块内序号（matched 与压缩切片一一对应），避免锚点撞键漂移；
            // 存储编号失效（换窗口）时退回内容锚点编号
            const _num = (hasStoredIdx && storedValid) ? (storedStart + i) : (itemPosByKey.has(nKeyOf(m)) ? itemPosByKey.get(nKeyOf(m)) : null);
            // 标星判定双查（先 msgid 后内容键），兼容存量条目
            const _mk = contextReplacements.isMarkedMsg ? contextReplacements.isMarkedMsg(m, _marks) : !!_marks[_key];
            return { role: m.role, content: typeof m.content === "string" ? m.content : "", key: _key, marked: _mk, num: _num, id: m && m.id ? String(m.id) : undefined };
          };
        })()) : undefined,
        pos: compStart
      });
    });

    chunks.sort(function (a, b) { return a.pos - b.pos; });
    chunks.forEach(function (c, i) { c.index = i + 1; c.pos = undefined; });

    // 隐藏块：与发送侧 applyReplacements 同口径——手动隐藏块标记 hidden，摘要与区间原文都不进上下文。
    // 只剩手动隐藏这一条用户可控路径。
    let hiddenCount = 0;
    chunks.forEach(function (c) {
      if (c.manualHidden) { c.hidden = true; hiddenCount++; }
    });

    // 手工块序号：直接用 manualRecordsSorted()（按会话过滤+排序）的下标，与 blocks 路由同源；
    // 服务端保证每个通过会话过滤的手工 chunk 都能查到序号（records 与 manualRecordsSorted 过滤口径一致）
    chunks.forEach(function (c) {
      if (c.source === "manual") {
        const ord = manualOrdinals.get(c.id);
        if (ord !== undefined) c.blockIndex = ord;
      }
    });

    // 未覆盖区：union 覆盖范围取补集
    const ranges = chunks.map(function (c) { return { start: c.blockStart, end: c.blockEnd }; }).sort(function (a, b) { return a.start - b.start; });
    const merged = [];
    for (const r of ranges) {
      const last = merged[merged.length - 1];
      if (last && r.start <= last.end + 1) last.end = Math.max(last.end, r.end);
      else merged.push({ start: r.start, end: r.end });
    }
    const gapRanges = [];
    let prevEnd = -1;
    for (const m of merged) {
      if (m.start > prevEnd + 1) gapRanges.push({ start: prevEnd + 1, end: m.start - 1 });
      prevEnd = Math.max(prevEnd, m.end);
    }
    if (prevEnd < compactCount - 1) gapRanges.push({ start: prevEnd + 1, end: compactCount - 1 });

    let uncovered = null;
    if (gapRanges.length > 0) {
      uncovered = {
        startIdx: gapRanges[0].start + 1,
        endIdx: gapRanges[0].end + 1,
        count: gapRanges[0].end - gapRanges[0].start + 1,
        gaps: gapRanges.map(function (g) {
          const gInfo = {
            startIdx: g.start + 1,
            endIdx: g.end + 1,
            count: g.end - g.start + 1
          };
          if (includeMessages && !excludeGapMsgs) {
            try {
              const rp = contextCompactor.rangePreview(g.start + 1, g.end + 1);
              if (rp) {
                gInfo.msgs = rp.items || [];
                gInfo.startTime = rp.startTime || "";
                gInfo.endTime = rp.endTime || "";
              }
            } catch (e) {
              console.warn("[preview] 未覆盖区预览失败:", e.message);
            }
          }
          return gInfo;
        })
      };
    }

    // 「实际约」口径：已启用且有摘要的块计摘要字数；取消替换/未生成摘要的块与未覆盖区计原文
    // （与发送侧 applyReplacements「enabled!==false 且有摘要才套用」一致）；隐藏块不进上下文不计入
    const rangeChars = function (s, e) {
      let n = 0;
      for (let i = Math.max(0, s); i <= Math.min(items.length - 1, e); i++) n += String(items[i].msg.content || "").length;
      return n;
    };
    const estCompressedChars = chunks.reduce(function (s, c) {
      if (c.hidden) return s;
      if (c.enabled !== false && c.summary) return s + String(c.summary).length;
      return s + rangeChars(c.blockStart, c.blockEnd);
    }, 0) + gapRanges.reduce(function (s, g) { return s + rangeChars(g.start, g.end); }, 0);

    // 容量提醒 token 分解（管理台展示用）：展示未覆盖积压 / 标星原句 / 置顶记忆（永久上下文）/ 图片 各占多少。
    // 均为估算（estimateTokens：中文≈1字/token，其余≈4字符/token；图片每张 EST_IMAGE_TOKENS）。
    const textToken = function (t) { return contextCompactor.estimateTokens(String(t || '')); };
    const rangeText = function (s, e) {
      let out = '';
      for (let i = Math.max(0, s); i <= Math.min(items.length - 1, e); i++) {
        const c = items[i] && items[i].msg && items[i].msg.content;
        if (typeof c === 'string') out += c;
      }
      return out;
    };
    const msgTextTokens = function (m) {
      if (!m) return 0;
      if (typeof m.content === 'string') return textToken(m.content);
      if (Array.isArray(m.content)) {
        let n = 0;
        for (const p of m.content) if (p && p.type === 'text') n += textToken(p.text);
        return n;
      }
      return 0;
    };
    const msgImageCount = function (m) {
      if (!Array.isArray(m.content)) return 0;
      return m.content.filter(function (p) { return p && (p.type === 'image' || p.type === 'image_url'); }).length;
    };
    let _previewMarks = {};
    try { _previewMarks = (contextReplacements.loadMarks && contextReplacements.loadMarks()) || {}; } catch (e) { _previewMarks = {}; }
    let markedTokens = 0, imageTokens = 0;
    (nonSys || []).forEach(function (m) {
      if (!m) return;
      try { if (contextReplacements.isMarkedMsg ? contextReplacements.isMarkedMsg(m, _previewMarks) : !!_previewMarks[contextReplacements.contentKey(m)]) markedTokens += msgTextTokens(m); } catch (e) { /* 单条失败忽略 */ }
      imageTokens += msgImageCount(m) * contextCompactor.EST_IMAGE_TOKENS;
    });
    let pinnedTokens = 0;
    const _memEngine = typeof getMemoryEngine === "function" ? getMemoryEngine() : memoryEngine;
    try { pinnedTokens = textToken(_memEngine && _memEngine.buildPinnedContext ? _memEngine.buildPinnedContext() : ''); } catch (e) { pinnedTokens = 0; }
    const uncoveredTokens = gapRanges.reduce(function (s, g) { return s + textToken(rangeText(g.start, g.end)); }, 0)
      + chunks.filter(function (c) { return !c.hidden && !(c.enabled !== false && c.summary); })
          .reduce(function (s, c) { return s + textToken(rangeText(c.blockStart, c.blockEnd)); }, 0);
    const activeSummaryTokens = chunks.filter(function (c) { return !c.hidden && c.enabled !== false && c.summary; })
      .reduce(function (s, c) { return s + textToken(c.summary); }, 0);
    const estTotalTokens = uncoveredTokens + activeSummaryTokens + markedTokens + imageTokens + pinnedTokens;
    return {
      enabled: chunks.length > 0,
      config: contextCompactor.loadConfig(),
      totalCompressible: totalCompressible,
      compactCount: compactCount,
      keptRawCount: totalCompressible - chunks.reduce(function (s, c) { return s + (c.blockEnd - c.blockStart + 1); }, 0),
      cutPointsActive: chunks.some(function (c) { return c.source === "manual"; }),
      cutPointConfig: { id: null, matched: 0, configCount: 0 },
      uncovered: uncovered,
      chunks: chunks,
      totals: {
        chunkCount: chunks.length,
        aiCount: chunks.filter(function (c) { return c.source === "ai"; }).length,
        cachedCount: chunks.filter(function (c) { return c.cached; }).length,
        totalChars: totalChars,
        estCompressedChars: estCompressedChars,
        hiddenCount: hiddenCount,
        manualHiddenCount: chunks.filter(function (c) { return c.manualHidden; }).length,
        estSavedChars: Math.max(0, totalChars - estCompressedChars),
        estUncoveredTokens: uncoveredTokens,
        markedTokens: markedTokens,
        imageTokens: imageTokens,
        pinnedTokens: pinnedTokens,
        estTotalTokens: estTotalTokens
      }
    };
  }

  return {
    nKeyOfMsg,
    compressiblePosMap,
    buildUnifiedReplacementPreview,
  };
}

module.exports = {
  createReplacementPreview,
  nKeyOfMsg,
};
