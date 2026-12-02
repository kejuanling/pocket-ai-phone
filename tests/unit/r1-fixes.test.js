'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const mcp = require('../../mcp/mcp-tool-loop');

function makeSseStream(chunks) {
  const enc = new TextEncoder();
  let i = 0;
  return {
    getReader() {
      return {
        async read() {
          if (i >= chunks.length) return { done: true, value: undefined };
          return { done: false, value: enc.encode(chunks[i++]) };
        },
      };
    },
  };
}

function makeTrackedSignal() {
  let added = 0;
  let removed = 0;
  const listeners = new Set();
  return {
    aborted: false,
    addEventListener(ev, fn) { if (ev === 'abort') { added++; listeners.add(fn); } },
    removeEventListener(ev, fn) { if (ev === 'abort' && listeners.delete(fn)) removed++; },
    stats() { return { added, removed, active: listeners.size }; },
  };
}

describe('R1 聊天主链路与代理修复单测', () => {
  it('streamToolLoop tolerates tool_calls chunk without .function and detaches abort listener every round', async () => {
    const signal = makeTrackedSignal();
    let round = 0;
    const mockClient = {
      name: 'mock',
      async listTools() {
        return [{ name: 'ping', description: 'ping', inputSchema: { type: 'object', properties: {} } }];
      },
      async callTool() {
        return { content: [{ type: 'text', text: 'pong' }] };
      },
    };
    const fetchFn = async () => {
      round++;
      if (round === 1) {
        // 第 1 帧故意不带 function 键，验证不再抛 TypeError
        return {
          ok: true,
          status: 200,
          body: makeSseStream([
            'data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function' }] } }] }) + '\n\n',
            'data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'ping', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] }) + '\n\n',
            'data: [DONE]\n\n',
          ]),
        };
      }
      return {
        ok: true,
        status: 200,
        body: makeSseStream([
          'data: ' + JSON.stringify({ choices: [{ delta: { content: 'done!' }, finish_reason: 'stop' }] }) + '\n\n',
          'data: [DONE]\n\n',
        ]),
      };
    };

    const res = await mcp.streamToolLoop({
      upstreamUrl: 'http://127.0.0.1:9999/v1/chat/completions',
      upstreamKey: 'k',
      model: 'test-model',
      messages: [{ role: 'user', content: 'hi' }],
      serverClients: [mockClient],
      fetchFn,
      signal,
    });

    assert.equal(res.text, 'done!');
    assert.equal(round, 2);
    assert.deepEqual(signal.stats(), { added: 2, removed: 2, active: 0 });
  });

  it('runWithTools detaches abort listener cleanly', async () => {
    const signal = makeTrackedSignal();
    const fetchFn = async () => ({
      ok: true,
      status: 200,
      async json() {
        return { choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] };
      },
    });
    const res = await mcp.runWithTools({
      upstreamUrl: 'http://127.0.0.1:9999/v1/chat/completions',
      upstreamKey: 'k',
      model: 'test-model',
      messages: [{ role: 'user', content: 'hi' }],
      serverClients: [],
      fetchFn,
      signal,
    });
    assert.equal(res.text, 'ok');
    assert.deepEqual(signal.stats(), { added: 1, removed: 1, active: 0 });
  });
});
