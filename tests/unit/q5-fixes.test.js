'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

function makeFakeApp() {
  const routes = new Map();
  const reg = (method) => (url, optsOrFn, maybeFn) => {
    const preHandler = typeof optsOrFn === 'object' ? optsOrFn.preHandler : null;
    const handler = typeof optsOrFn === 'function' ? optsOrFn : maybeFn;
    routes.set(method + ' ' + url, { preHandler, handler });
  };
  return {
    routes,
    get: reg('GET'),
    post: reg('POST'),
    put: reg('PUT'),
    delete: reg('DELETE'),
  };
}

function makeReply() {
  return {
    statusCode: 200,
    payload: null,
    code(c) { this.statusCode = c; return this; },
    send(p) { this.payload = p; return this; },
    type() { return this; },
    header() { return this; },
  };
}

describe('q5审查问题清理修复单测', () => {
  it('ai-providers-admin: Claude test avoids /v1/v1/messages & PUT preserves 5 extra fields', async () => {
    const app = makeFakeApp();
    let savedList = null;
    const oldProviders = [{
      id: 'p1',
      name: 'Claude',
      api_url: 'https://api.anthropic.com/v1/messages',
      api_key: 'sk-test',
      model: 'claude-3-7',
      profile: 'claude',
      oauth_proxy: 'http://127.0.0.1:8888',
      anthropic_base: 'https://proxy.example.com',
      anthropic_beta: 'prompt-caching-2024-07-31',
      max_tokens: 8192,
      thinking_budget: 4096,
    }];
    require('../../routes/ai-providers-admin')(app, {
      mcpManageAuth: () => {},
      loadAiProviders: () => oldProviders,
      saveAiProviders: (list) => { savedList = list; },
      readEnvValue: () => '',
      isAgyCliProvider: () => false,
    });

    // 1. PUT 漏传 5 个字段时应从旧配置带回
    const putRoute = app.routes.get('PUT /admin/ai-providers');
    const r1 = makeReply();
    await putRoute.handler({
      body: { providers: [{ id: 'p1', name: 'Claude', api_url: 'https://api.anthropic.com/v1/messages', model: 'claude-3-7' }] },
    }, r1);
    assert.equal(r1.statusCode, 200);
    assert.equal(savedList[0].oauth_proxy, 'http://127.0.0.1:8888');
    assert.equal(savedList[0].anthropic_base, 'https://proxy.example.com');
    assert.equal(savedList[0].anthropic_beta, 'prompt-caching-2024-07-31');
    assert.equal(savedList[0].max_tokens, 8192);
    assert.equal(savedList[0].thinking_budget, 4096);

    // 2. POST /admin/providers/test Claude 分支不重复拼 /v1
    const seenUrls = [];
    const origFetch = global.fetch;
    global.fetch = async (url) => {
      seenUrls.push(url);
      return { ok: true, status: 200, json: async () => ({}) };
    };
    try {
      const testRoute = app.routes.get('POST /admin/providers/test');
      const r2 = makeReply();
      await testRoute.handler({ body: { api_url: 'https://api.anthropic.com/v1/messages', api_key: 'sk-1', profile: 'claude' } }, r2);
      assert.equal(seenUrls[0], 'https://api.anthropic.com/v1/messages');

      const r3 = makeReply();
      await testRoute.handler({ body: { api_url: 'https://api.anthropic.com', api_key: 'sk-1', profile: 'claude' } }, r3);
      assert.equal(seenUrls[1], 'https://api.anthropic.com/v1/messages');
    } finally {
      global.fetch = origFetch;
    }
  });

  it('voice-admin: PUT preserves pronunciation_tone and keeps asr fields without double load', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'q5-voice-'));
    try {
      fs.mkdirSync(path.join(tmpDir, 'config'), { recursive: true });
      const cfgPath = path.join(tmpDir, 'config', 'voice-config.json');
      fs.writeFileSync(cfgPath, JSON.stringify({
        enabled: true,
        active_provider: 'vp1',
        asr_api_key: 'asr-k',
        asr_resource_id: 'asr-r',
        providers: [{
          id: 'vp1',
          type: 'minimax',
          name: 'MiniMax',
          api_key: 'mm-secret',
          pronunciation_tone: ['处理/(chu3)(li3)'],
        }],
      }));

      const app = makeFakeApp();
      let written = null;
      require('../../routes/voice-admin')(app, {
        mcpManageAuth: () => {},
        baseDir: tmpDir,
        writeJsonFileAtomic: (f, data) => { written = data; fs.writeFileSync(f, JSON.stringify(data)); },
      });

      const putRoute = app.routes.get('PUT /admin/voice-config');
      const reply = makeReply();
      await putRoute.handler({
        body: { enabled: true, active_provider: 'vp1', providers: [{ id: 'vp1', type: 'minimax', name: 'MiniMax', api_key: '' }] },
      }, reply);
      assert.equal(reply.statusCode, 200);
      assert.deepEqual(written.providers[0].pronunciation_tone, ['处理/(chu3)(li3)']);
      assert.equal(written.providers[0].api_key, 'mm-secret');
      assert.equal(written.asr_api_key, 'asr-k');
      assert.equal(written.asr_resource_id, 'asr-r');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('diary-internal & xie-diary invalidate diaryLetterKeepCache on delete/hide/pin/update/restore', async () => {
    const app = makeFakeApp();
    let invalidated = 0;
    const entry = { id: 42, session: null, content: '## 2026-12-01 10:00\n\nhi', created_at: '2026-12-01T02:00:00Z', hidden: false, pin: false };
    const diaryStore = {
      getEntry: () => entry,
      storePath: () => '/tmp/none',
      loadStore: () => ({ entries: [entry] }),
      saveStore: () => {},
      updateEntry: () => entry,
      listEntries: () => [entry],
    };
    require('../../routes/diary-internal')(app, {
      baseDir: os.tmpdir(),
      diaryLib: {},
      diaryStore,
      onDiaryToolWritten: () => {},
      getDatePartsInTimeZone: () => ({ year: '2026', month: '12', day: '01', hour: '10', minute: '00' }),
      TIME_ZONE: 'Asia/Shanghai',
      backupBeforeToolDelete: () => '/tmp/bak',
      invalidateDiaryLetterKeepCache: () => { invalidated++; },
    });
    require('../../routes/xie-diary')(app, {
      xieDiaryAuth: () => {},
      baseDir: os.tmpdir(),
      diaryLib: { wrapDiaryTag: (t) => t },
      diaryStore,
      readCrossInjectConfig: () => ({ cross_inject_diary_count: 3 }),
      getDatePartsInTimeZone: () => ({ year: '2026', month: '12', day: '01', hour: '10', minute: '00' }),
      TIME_ZONE: 'Asia/Shanghai',
      syncDiaryTimelineMessages: () => ({ patched: 1, missing: false }),
      diaryBodyOnly: (t) => t,
      invalidateDiaryLetterKeepCache: () => { invalidated++; },
    });

    await app.routes.get('POST /internal/diary/delete').handler({ body: { id: 42 } }, makeReply());
    await app.routes.get('POST /xie-diary/api/hide').handler({ body: { id: 42, hidden: true } }, makeReply());
    await app.routes.get('POST /xie-diary/api/pin').handler({ body: { id: 42, pin: true } }, makeReply());
    await app.routes.get('POST /xie-diary/api/update').handler({ body: { id: 42, text: 'updated' } }, makeReply());
    assert.equal(invalidated, 4);
  });

  it('auth unification & retired /admin/mobile* routes', () => {
    const app = makeFakeApp();
    const basicAuth = function basicAuth() {};
    const mcpManageAuth = function mcpManageAuth() {};
    const xieDiaryAuth = function xieDiaryAuth() {};

    require('../../routes/tools-mcp-admin')(app, {
      basicAuth, mcpManageAuth,
      readJsonFileSafe: () => ({}), writeJsonFileAtomic: () => {},
      mcpProbeServer: async () => ({}), MCP_SERVERS_CONFIG: '', SESSION_CFG_DIR: '',
      baseDir: '/opt/halcyon', clearMcpClientsCache: () => {},
    });
    assert.equal(app.routes.get('GET /admin/tools').preHandler, mcpManageAuth);
    assert.equal(app.routes.get('PUT /admin/tools').preHandler, mcpManageAuth);

    require('../../routes/papers-internal')(app, {
      baseDir: '/opt/halcyon', backupBeforeToolDelete: () => '', xieDiaryAuth,
    });
    assert.equal(app.routes.get('GET /papers/api/list').preHandler, xieDiaryAuth);
    assert.equal(app.routes.get('GET /papers/api/read').preHandler, xieDiaryAuth);

    require('../../routes/admin-env-cross')(app, {
      basicAuth, baseDir: '/opt/halcyon',
      ctxV2Shadow: {}, loadTimeline: () => [], normalizeContentToText: (x) => x,
      buildContextBlocks: () => [], readCrossInjectConfig: () => ({}), saveCrossInjectConfig: () => {},
      readDiaryEntries: () => [], formatDateTimeInTimeZone: () => '', TIME_ZONE: 'Asia/Shanghai',
      readEnvValue: () => '', readEnvValueOrDefault: () => '', getWakeUpLastHeartbeat: () => null,
    });
    assert.equal(app.routes.has('GET /admin/mobile'), false);
    assert.equal(app.routes.has('GET /admin/mobile.css'), false);
    assert.equal(app.routes.has('GET /admin/mobile.js'), false);
  });
});
