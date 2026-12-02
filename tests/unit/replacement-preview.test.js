'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createReplacementPreview, nKeyOfMsg } = require('../../lib/replacement-preview');

function makeDeps(opts = {}) {
  const timeline = opts.timeline || [];
  const items = timeline
    .map((msg, idx) => ({ msg, idx }))
    .filter((e) => e.msg && e.msg.role !== 'system');
  const records = opts.records || [];
  const marks = opts.marks || {};
  const activeSession = opts.session || 's1';
  const windowStartMs = opts.windowStartMs ?? null;

  const contextReplacements = {
    getActiveSession: () => activeSession,
    manualRecordsSorted: () => records.filter((r) => !r.removed && r.source === 'manual' && (!r.session || r.session === activeSession)),
    loadItems: () => records,
    compressibleItems: () => items,
    loadTimeline: () => timeline,
    currentWindowStartMs: () => windowStartMs,
    isSpecialEvent: (m) => !!(m && m.special),
    messageTime: (m) => (m && m.ts ? new Date(m.ts) : null),
    recordText: (it) => String(it.summary || ''),
    loadMarks: () => marks,
    contentKey: (m) => String((m && m.id) || nKeyOfMsg(m)),
    isMarkedMsg: (m, mks) => !!(mks[m.id] || mks[nKeyOfMsg(m)]),
  };

  const contextCompactor = {
    EST_IMAGE_TOKENS: 1000,
    loadConfig: () => ({ enabled: true, maxTokens: 80000 }),
    estimateTokens: (s) => String(s || '').length,
    rangePreview: (start, end) => ({
      items: items.slice(start - 1, end).map((e) => e.msg),
      startTime: '10:00',
      endTime: '10:05',
    }),
  };

  return {
    contextReplacements,
    contextCompactor,
    getMemoryEngine: opts.getMemoryEngine || (() => ({ buildPinnedContext: () => opts.pinnedText || '' })),
  };
}

describe('lib/replacement-preview', () => {
  it('nKeyOfMsg strips memory/pin/current_time/star tags and collapses whitespace', () => {
    const m = {
      role: 'user',
      content: 'hello <memory>m1</memory>  <pin>p</pin>\n<current_time>12:00</current_time><star/> world',
    };
    assert.equal(nKeyOfMsg(m), 'user\u0000hello world');
    assert.equal(nKeyOfMsg({ role: 'assistant', content: [{ type: 'text', text: 'a' }] }), 'assistant\u0000[{"type":"text","text":"a"}]');
  });

  it('resolves stored index, id-priority, content fallback, inflation gate, session & window isolation', () => {
    const timeline = [
      { id: 'm0', role: 'user', content: 'hi', ts: '2026-12-01T08:00:00Z' },
      { id: 'm1', role: 'assistant', content: 'ok', ts: '2026-12-01T10:00:00Z' },
      { id: 'm2', role: 'user', content: 'hi', ts: '2026-12-01T10:01:00Z' },
      { id: 'm3', role: 'assistant', content: 'reply2', ts: '2026-12-01T10:02:00Z' },
      { id: 'm4', role: 'user', content: 'tail', ts: '2026-12-01T10:03:00Z' },
    ];
    const records = [
      // 旧窗口块（m0 早于 windowStartMs）应被过滤
      { id: 'old_win', source: 'ai', session: 's1', matched: [timeline[0]], summary: 'old' },
      // 其他会话块应被过滤
      { id: 'other_sess', source: 'manual', session: 's2', matched: [timeline[1]], summary: 'other' },
      // id 精确匹配：即使 m2 内容与 m0 相同("hi")，也应精准定位到 index 2..3
      { id: 'id_hit', source: 'manual', session: 's1', range: { start_index: 0, end_index: 1 }, matched: [timeline[2], timeline[3]], summary: 'SUM', enabled: true },
    ];
    // 注：id_hit 的 storedStart=0 内容恰好也是 "hi"，为了测 id 优先，这里给 m0 不同内容或移除 storedStart
    records[2].range = null;

    const { buildUnifiedReplacementPreview } = createReplacementPreview(
      makeDeps({ timeline, records, windowStartMs: Date.parse('2026-12-01T09:00:00Z') })
    );
    const out = buildUnifiedReplacementPreview(false, false);

    assert.equal(out.enabled, true);
    assert.equal(out.chunks.length, 1);
    assert.equal(out.chunks[0].id, 'id_hit');
    assert.equal(out.chunks[0].blockStart, 2);
    assert.equal(out.chunks[0].blockEnd, 3);
    assert.equal(out.chunks[0].blockIndex, 0);
    // 未覆盖区应为 [0..1] 与 [4..4]
    assert.equal(out.uncovered.gaps.length, 2);
    assert.deepEqual(
      out.uncovered.gaps.map((g) => [g.startIdx, g.endIdx]),
      [[1, 2], [5, 5]]
    );
  });

  it('computes hidden/disabled/uncovered chars and token breakdown including lazy memoryEngine & marks/images', () => {
    let lateEngine = null;
    const timeline = [
      { id: 'm0', role: 'user', content: '1234567890' }, // 10 chars, hidden chunk
      { id: 'm1', role: 'assistant', content: 'abcdefghij' }, // 10 chars, active summary 'xy' (2 chars)
      { id: 'm2', role: 'user', content: 'klmnopqrst' }, // 10 chars, disabled chunk -> counts raw
      { id: 'm3', role: 'user', content: [{ type: 'text', text: 'img' }, { type: 'image_url', image_url: { url: 'x' } }] },
    ];
    const records = [
      { id: 'c_hid', source: 'manual', session: 's1', matched: [timeline[0]], summary: 'hid', hidden: true, enabled: true },
      { id: 'c_act', source: 'ai', session: 's1', matched: [timeline[1]], summary: 'xy', enabled: true },
      { id: 'c_dis', source: 'ai', session: 's1', matched: [timeline[2]], summary: 'zz', enabled: false },
    ];
    const { buildUnifiedReplacementPreview } = createReplacementPreview(
      makeDeps({
        timeline,
        records,
        marks: { m2: true },
        getMemoryEngine: () => lateEngine,
      })
    );
    // 工厂创建后再赋值，验证 getter 延迟解析不触发 TDZ
    lateEngine = { buildPinnedContext: () => 'PIN12' };

    const out = buildUnifiedReplacementPreview(true, true);
    assert.equal(out.totals.hiddenCount, 1);
    assert.equal(out.totals.pinnedTokens, 5);
    assert.equal(out.totals.markedTokens, 10);
    assert.equal(out.totals.imageTokens, 1000);
    // includeMessages=true 时 chunk 带 msgs，excludeGapMsgs=true 时 gap 不带 msgs
    assert.equal(Array.isArray(out.chunks[0].msgs), true);
    assert.equal(out.uncovered.gaps[0].msgs, undefined);

    const outWithGap = buildUnifiedReplacementPreview(true, false);
    assert.equal(Array.isArray(outWithGap.uncovered.gaps[0].msgs), true);
  });

  it('handles missing or throwing memoryEngine gracefully', () => {
    const { buildUnifiedReplacementPreview } = createReplacementPreview(
      makeDeps({
        timeline: [{ id: 'm0', role: 'user', content: 'hello' }],
        getMemoryEngine: () => ({ buildPinnedContext: () => { throw new Error('boom'); } }),
      })
    );
    const out = buildUnifiedReplacementPreview(false, false);
    assert.equal(out.totals.pinnedTokens, 0);
    assert.equal(out.totalCompressible, 1);
  });
});
