'use strict';
// agy-cli-bridge.js —— 官方 Antigravity CLI (`agy`) 的无头模式桥接层。
//
// 设计目标（2026-11-27）：
//   1. 不碰 OAuth 密钥、不伪造请求头、不直打 v1internal：所有上游通信均由官方 `agy` 二进制完成。
//   2. 混合续聊（Hybrid Resume）：
//      - 正常连续对话时自动命中 `--conversation <id>` 续聊，只发新增尾消息，省额度且吃缓存；
//      - 一旦前端编辑消息、删除/撤回消息、重新生成、切换多版本、修改人设、压缩上下文或中途换模型，
//        前缀哈希自动失配 → 废弃旧会话、新开会话把最新 timeline 完整灌入，前端编辑/撤回/重生成 100% 有效。
//   3. 内存安全：全局串行队列（最多同时 1 个 agy 进程，实测峰值 ~250 MiB，退出即释放）。
//   4. 过滤/重试保护：按 step_index 缓冲 agent_response，等 state==="DONE" 才放行；检测到内容过滤/阻断时
//      丢弃未完成残片和自动重写，不把半截心声或重复片段拼成正常回复。
//   5. 权限隔离：固定在空工作区 $PROJECT_ROOT/data/agy-workspace 以默认 request-review 模式运行（不传 --mode plan，避免每轮注入 /plan 规划指令），
//      永不传 --dangerously-skip-permissions。

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const egressGuard = require('./egress-guard');
const outboundImages = require('./outbound-images');
let imageInline = null;
try { imageInline = require('./image-inline'); } catch (e) { imageInline = null; }

const DEFAULT_BIN = process.env.AGY_CLI_BIN || '/usr/local/bin/agy';
const DEFAULT_PROXY = process.env.EGRESS_PROXY || process.env.AIRPORT_PROXY || '';
const DEFAULT_WORKSPACE = process.env.AGY_CLI_WORKSPACE || path.join(__dirname, '..', 'data', 'agy-workspace');
const DEFAULT_SESSION_FILE = process.env.AGY_SESSION_FILE || path.join(__dirname, '..', 'data', 'agy-sessions.json');
const DEFAULT_TIMEOUT_SEC = Number(process.env.AGY_TIMEOUT_SEC) || 180;
const MAX_SESSIONS = 24;
const SESSION_TTL_MS = 7 * 24 * 3600 * 1000;
const MODELS_CACHE_TTL_MS = 5 * 60 * 1000;
const BRIDGE_VER = 4;
// 实测 agy CLI 对 GEMINI.md 约在 24 KB 处硬截断（<truncated ... bytes>），留 3 KB 安全余量防截断
const MAX_GEMINI_MD_BYTES = 21 * 1024;
// 实测 agy CLI 单条 stdin user 消息在 ~192 KB 处硬截断，留 22 KB 余量，超限拆多条 user 事件在单进程连续续灌
const MAX_PROMPT_BYTES = 170 * 1024;
const MEDIA_MAX_BYTES = 20 * 1024 * 1024;
const MEDIA_TTL_MS = 6 * 3600 * 1000;
const FROZEN_OVERFLOW_RE = /^(?:##\s+(?:Long-term Understanding|Core Identity|Notebook Index|Pinned Notes|Memory Keywords|Possibly Relevant Memories|Conversation State|Historical Summary)\b|\[跨窗口)/m;

const BASE_GEMINI_MD = [
  '# Pure Conversation Mode',
  '',
  'You are acting as a personal conversational assistant inside a chat bridge.',
  '',
  'Strict rules:',
  '- NEVER call any coding, shell, browser, search, write, or subagent tools.',
  '- NEVER inspect the workspace directory, code files, or server environment.',
  '- ONLY when the user message includes a media attachment like [Image](/path) or [Audio](/path), you may call read_file on that exact media path to view or listen to it; respond naturally in persona without mentioning read_file or file paths.',
  '- If <available_tools> is provided in the conversation context and you need to call one of those external tools, emit <tool_call>{"name":"...","arguments":{...}}</tool_call> as instructed there instead of calling any built-in CLI tools.',
  '- Follow the persona, instructions, and frozen context below faithfully.',
  '- Reply directly in plain natural language matching the requested persona and tone, without coding-assistant meta commentary.',
].join('\n');

const BLOCKED_RE = /your previous response was blocked|response was blocked|content_filter|safety_block|blocked by safety|prohibited_content/i;
const STALE_CONV_RE = /conversation.*not found|invalid conversation|no such conversation|unknown conversation|session.*not found/i;
const AUTH_ERROR_RE = /please sign in|not signed in|authentication required|unauthenticated|login required|token expired|invalid_grant/i;

// ---- 工具函数 ----

function sha256(str) {
  return crypto.createHash('sha256').update(String(str || ''), 'utf8').digest('hex');
}

function normalizeForCompare(text) {
  return String(text || '').replace(/\r\n/g, '\n').trim();
}

function extractPartText(part) {
  if (!part) return '';
  if (typeof part === 'string') return part;
  if (part.type === 'text' && typeof part.text === 'string') return part.text;
  if (part.type === 'image_url' || part.type === 'image' || part.type === 'input_image') {
    const raw = part.image_url !== undefined ? part.image_url : part.url;
    const url = typeof raw === 'string' ? raw : (raw && typeof raw === 'object' ? raw.url : '');
    const id = outboundImages && typeof outboundImages.imgIdOfUrl === 'function' ? outboundImages.imgIdOfUrl(url) : '';
    return id ? ('（图片 id:' + id + '）') : '（图片）';
  }
  if (part.type === 'input_audio') return '（语音）';
  if (typeof part.text === 'string') return part.text;
  return '';
}

function normalizeToolCallArgs(rawArgs) {
  const s = typeof rawArgs === 'string' ? rawArgs.trim() : (rawArgs != null ? String(rawArgs) : '');
  if (!s) return '';
  try {
    const parsed = JSON.parse(s);
    if (parsed && typeof parsed === 'object') return JSON.stringify(parsed);
  } catch (e) { /* 非标准 JSON 原样保留 */ }
  return s;
}

function messageContentToText(msg) {
  if (!msg) return '';
  const c = msg.content;
  let text = '';
  if (typeof c === 'string') {
    text = c;
  } else if (Array.isArray(c)) {
    text = c.map(extractPartText).filter(Boolean).join('\n');
  } else if (c != null) {
    text = String(c);
  }
  // 历史里可能残留 OpenAI tool_calls（如切自其他模型）：保留简明文本，不丢上下文也不让上游崩
  if (Array.isArray(msg.tool_calls) && msg.tool_calls.length) {
    const calls = msg.tool_calls.map(function (tc) {
      const fn = (tc && tc.function) || {};
      return '[工具调用 ' + (fn.name || 'tool') + ': ' + normalizeToolCallArgs(fn.arguments).slice(0, 400) + ']';
    }).join('\n');
    text = text ? (text + '\n' + calls) : calls;
  }
  return text.replace(/\r\n/g, '\n').trim();
}

/* [位置:lib/agy-cli-bridge.js·isTransientDynamicInjection] [识别不落盘的瞬态动态注入块] [世界书 <dynamic_injection> 与记忆/日记动态召回 ## Possibly Relevant Memories 仅在出站当轮存在、不落盘时间线；发给 agy 的 delta 照常携带，但写入 sentHashes 与 planRun 前缀比对时跳过，避免下一轮因临时块消失触发 mode=fresh] [注释时间 2026-11-30] */
const TRANSIENT_DYNAMIC_RE = /^(?:\[系统消息\]\s*)?(?:<dynamic_injection>(?:\s|$)|##\s+Possibly Relevant Memories\b)/i;

function isTransientDynamicInjection(role, text) {
  if (role !== 'user' && role !== 'developer' && role !== 'system') return false;
  return TRANSIENT_DYNAMIC_RE.test(String(text || '').trim());
}

function normalizeMessages(messages) {
  const arr = Array.isArray(messages) ? messages : [];
  const out = [];
  for (let i = 0; i < arr.length; i++) {
    const m = arr[i];
    if (!m || typeof m !== 'object') continue;
    const role = String(m.role || 'user').trim().toLowerCase();
    const text = messageContentToText(m);
    if (!text) continue;
    out.push({
      role: role,
      text: text,
      name: typeof m.name === 'string' ? m.name.trim() : '',
      transient: isTransientDynamicInjection(role, text),
      hash: sha256(role + '\0' + text),
    });
  }
  return out;
}

// ---- 原生多模态媒体落盘（仅最新一条 user 消息，供 agy 受限 read_file 原生读取） ----

const ALLOWED_IMG_EXT = { png: 'png', jpg: 'jpg', jpeg: 'jpg', webp: 'webp', gif: 'gif' };
const ALLOWED_AUDIO_EXT = { wav: 'wav', mp3: 'mp3', mpeg: 'mp3', ogg: 'ogg', m4a: 'm4a', mp4: 'm4a', aac: 'aac', flac: 'flac', webm: 'webm' };

function pruneOldMedia(mediaDir) {
  try {
    if (!fs.existsSync(mediaDir)) return;
    const now = Date.now();
    const entries = fs.readdirSync(mediaDir);
    for (let i = 0; i < entries.length; i++) {
      const fp = path.join(mediaDir, entries[i]);
      try {
        const st = fs.statSync(fp);
        if (st.isFile() && (now - st.mtimeMs > MEDIA_TTL_MS)) fs.unlinkSync(fp);
      } catch (e) { /* ignore */ }
    }
  } catch (e) { /* ignore */ }
}

function writeMediaBuffer(mediaDir, buf, ext) {
  if (!buf || !buf.length || buf.length > MEDIA_MAX_BYTES) return '';
  fs.mkdirSync(mediaDir, { recursive: true });
  const hash = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16);
  const fp = path.join(mediaDir, 'm_' + hash + '.' + ext);
  if (!fs.existsSync(fp)) {
    const tmp = path.join(mediaDir, '.m_' + hash + '.' + process.pid + '.' + Date.now() + '.tmp');
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, fp);
  }
  return fp;
}

function parseDataUrlMedia(dataUrl, allowedMap, fallbackExt) {
  const m = String(dataUrl || '').match(/^data:([a-z0-9.+-]+)\/([a-z0-9.+-]+);base64,([\s\S]+)$/i);
  if (!m) return null;
  const sub = m[2].toLowerCase().replace(/^x-/, '');
  const ext = allowedMap[sub] || fallbackExt;
  if (!ext || !allowedMap[ext]) return null;
  try {
    const buf = Buffer.from(m[3].replace(/\s+/g, ''), 'base64');
    if (!buf.length || buf.length > MEDIA_MAX_BYTES) return null;
    return { buf: buf, ext: ext };
  } catch (e) { return null; }
}

/* [位置:lib/agy-cli-bridge.js·materializeLatestMedia] [最新轮图片/音频落盘隔离目录] [仅对最后一条 user 消息中的图片（全模型）与音频（gemini-*）解码或复制至 data/agy-workspace/media/，供 agy 受限 read_file 原生读取，不改变历史 sentHashes] [注释时间 2026-11-28] */
function materializeLatestMedia(rawMessages, workspace, model) {
  const dir = workspace || DEFAULT_WORKSPACE;
  const mediaDir = path.join(dir, 'media');
  const arr = Array.isArray(rawMessages) ? rawMessages : [];
  let lastUser = null;
  for (let i = arr.length - 1; i >= 0; i--) {
    const m = arr[i];
    if (m && String(m.role || '').trim().toLowerCase() === 'user') {
      lastUser = m;
      break;
    }
  }
  if (!lastUser || !Array.isArray(lastUser.content)) {
    return { mediaDir: mediaDir, attachments: [] };
  }

  const allowAudio = /^gemini/i.test(String(model || '').trim());
  const attachments = [];
  let pruned = false;

  for (let i = 0; i < lastUser.content.length; i++) {
    const p = lastUser.content[i];
    if (!p || typeof p !== 'object') continue;

    if (p.type === 'image_url' || p.type === 'image' || p.type === 'input_image') {
      const raw = p.image_url !== undefined ? p.image_url : p.url;
      const url = typeof raw === 'string' ? raw : (raw && typeof raw === 'object' ? raw.url : '');
      if (!url) continue;
      const imgId = outboundImages && typeof outboundImages.imgIdOfUrl === 'function' ? outboundImages.imgIdOfUrl(url) : '';
      let savedPath = '';

      if (/^data:image\//i.test(url)) {
        const parsed = parseDataUrlMedia(url, ALLOWED_IMG_EXT, 'png');
        if (parsed) {
          if (!pruned) { pruneOldMedia(mediaDir); pruned = true; }
          savedPath = writeMediaBuffer(mediaDir, parsed.buf, parsed.ext);
        }
      } else if (imageInline && typeof imageInline.parseLocalAsset === 'function') {
        const asset = imageInline.parseLocalAsset(url);
        if (asset && asset.file && fs.existsSync(asset.file)) {
          try {
            const st = fs.statSync(asset.file);
            const rawExt = path.extname(asset.file).replace(/^\./, '').toLowerCase();
            const ext = ALLOWED_IMG_EXT[rawExt] || 'jpg';
            if (st.isFile() && st.size > 0 && st.size <= MEDIA_MAX_BYTES) {
              if (!pruned) { pruneOldMedia(mediaDir); pruned = true; }
              savedPath = writeMediaBuffer(mediaDir, fs.readFileSync(asset.file), ext);
            }
          } catch (e) { /* ignore */ }
        }
      }

      if (savedPath) attachments.push({ kind: 'image', path: savedPath, id: imgId || '' });
      continue;
    }

    if (p.type === 'input_audio' && allowAudio) {
      const ia = (p.input_audio && typeof p.input_audio === 'object') ? p.input_audio : {};
      let savedPath = '';
      if (typeof ia.data === 'string' && ia.data.trim()) {
        const fmt = String(ia.format || 'wav').toLowerCase();
        const ext = ALLOWED_AUDIO_EXT[fmt] || 'wav';
        if (/^data:audio\//i.test(ia.data)) {
          const parsed = parseDataUrlMedia(ia.data, ALLOWED_AUDIO_EXT, ext);
          if (parsed) {
            if (!pruned) { pruneOldMedia(mediaDir); pruned = true; }
            savedPath = writeMediaBuffer(mediaDir, parsed.buf, parsed.ext);
          }
        } else {
          try {
            const buf = Buffer.from(ia.data.replace(/\s+/g, ''), 'base64');
            if (buf.length > 0 && buf.length <= MEDIA_MAX_BYTES) {
              if (!pruned) { pruneOldMedia(mediaDir); pruned = true; }
              savedPath = writeMediaBuffer(mediaDir, buf, ext);
            }
          } catch (e) { /* ignore */ }
        }
      } else if (typeof ia.url === 'string' && ia.url && imageInline && typeof imageInline.parseLocalAsset === 'function') {
        const asset = imageInline.parseLocalAsset(ia.url);
        if (asset && asset.file && fs.existsSync(asset.file)) {
          try {
            const st = fs.statSync(asset.file);
            const rawExt = path.extname(asset.file).replace(/^\./, '').toLowerCase();
            const ext = ALLOWED_AUDIO_EXT[rawExt] || 'wav';
            if (st.isFile() && st.size > 0 && st.size <= MEDIA_MAX_BYTES) {
              if (!pruned) { pruneOldMedia(mediaDir); pruned = true; }
              savedPath = writeMediaBuffer(mediaDir, fs.readFileSync(asset.file), ext);
            }
          } catch (e) { /* ignore */ }
        }
      }
      if (savedPath) attachments.push({ kind: 'audio', path: savedPath, id: '' });
    }
  }

  return { mediaDir: mediaDir, attachments: attachments };
}

/* [位置:lib/agy-cli-bridge.js·appendMediaToPrompt] [将本轮媒体附件注入末尾 prompt] [在最后一条提示词中附带 [Image]/[Audio] 本地路径，引导 agy 用受限 read_file 原生查看且回复自然不提文件路径] [注释时间 2026-11-28] */
function appendMediaToPrompt(promptText, attachments) {
  const list = Array.isArray(attachments) ? attachments : [];
  if (!list.length) return promptText;
  const lines = list.map(function (a) {
    if (a.kind === 'audio') return '[Audio](' + a.path + ')';
    return '[Image](' + a.path + ')' + (a.id ? (' (id:' + a.id + ')') : '');
  });
  const block = '\n\n[本轮附带媒体，请直接用 read_file 查看以下附件后再自然回复，回复中不要提及 read_file 或文件路径]\n' + lines.join('\n');
  const s = String(promptText || '');
  if (s.endsWith('</latest_message>\n</history_part>')) {
    return s.slice(0, -'</latest_message>\n</history_part>'.length) + block + '\n</latest_message>\n</history_part>';
  }
  if (s.endsWith('</latest_message>')) {
    return s.slice(0, -'</latest_message>'.length) + block + '\n</latest_message>';
  }
  return s + block;
}

// ---- 路线一：MCP 工具协议桥接（OpenAI tools <-> <tool_call> 标签） ----

/* [位置:lib/agy-cli-bridge.js·formatToolsProtocol] [工具定义序列化为文本协议] [将小手机按会话勾选的 OpenAI tools 封装为 <available_tools> 协议段并生成 toolsHash，不占 GEMINI.md 空间；按需加载动态展开的 lazyLoadedNames 仅加入 allowedNames 白名单而不写入 <available_tools> 与 toolsHash，避免触发 mode=fresh 缓存失效] [注释时间 2026-11-30；改动：支持 lazyLoadedNames 排除出 toolsHash 保持前缀稳定] */
function formatToolsProtocol(tools, lazyLoadedNames) {
  const arr = Array.isArray(tools) ? tools : [];
  const lazySet = new Set(Array.isArray(lazyLoadedNames) ? lazyLoadedNames.map(function (n) { return String(n || '').trim(); }).filter(Boolean) : []);
  const allowedNames = new Set();
  const defs = [];
  for (let i = 0; i < arr.length; i++) {
    const t = arr[i];
    if (!t || typeof t !== 'object') continue;
    const fn = (t.type === 'function' && t.function) ? t.function : (t.name ? t : null);
    if (!fn || typeof fn.name !== 'string' || !fn.name.trim()) continue;
    const name = fn.name.trim();
    if (allowedNames.has(name)) continue;
    allowedNames.add(name);
    if (lazySet.has(name)) continue;
    const rawDesc = typeof fn.description === 'string'
      ? fn.description.replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
      : '';
    const desc = rawDesc ? rawDesc.replace(/\n/g, '\n  ') : '';
    let paramsStr = '{}';
    if (fn.parameters && typeof fn.parameters === 'object') {
      try { paramsStr = JSON.stringify(fn.parameters); } catch (e) { paramsStr = '{}'; }
    }
    defs.push('- ' + name + (desc ? (': ' + desc) : '') + '\n  params: ' + paramsStr);
  }
  if (!defs.length) {
    return { block: '', hash: '', allowedNames: allowedNames };
  }
  const block = [
    '<available_tools>',
    '以下是本会话可用的外部工具。需要调用时，请输出一个或多个如下格式的标签（可并行输出多个；不要调用 CLI 自带的编程/终端工具）：',
    '<tool_call>{"name":"工具名","arguments":{...}}</tool_call>',
    '如果调用了工具，等待系统返回 [Tool Result] 后再给最终回复；不需要调工具时直接正常回复即可。',
    '',
    defs.join('\n'),
    '</available_tools>',
  ].join('\n');
  return { block: block, hash: sha256(block), allowedNames: allowedNames };
}

/* [位置:lib/agy-cli-bridge.js·parseToolCalls] [提取并校验 <tool_call> 为标准 OpenAI tool_calls] [支持单轮并行多个工具调用与 JSON 容错，校验工具名白名单，返回剥离标签后的 cleanText 与 tool_calls 数组] [注释时间 2026-11-28] */
function parseToolCalls(text, allowedNames) {
  const raw = String(text || '');
  if (!allowedNames || !allowedNames.size || raw.indexOf('tool_call') < 0) {
    return { cleanText: raw, tool_calls: [] };
  }
  const re = /<\s*tool_call\s*>([\s\S]*?)<\s*\/\s*tool_call\s*>/gi;
  const calls = [];
  const ts = Date.now().toString(36);
  const cleanText = raw.replace(re, function (full, inner) {
    let body = String(inner || '').trim();
    body = body.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
    let parsed = null;
    try { parsed = JSON.parse(body); } catch (e) { parsed = null; }
    if (!parsed || typeof parsed !== 'object') return full;
    const name = typeof parsed.name === 'string' ? parsed.name.trim() : '';
    if (!name || !allowedNames.has(name)) return full;
    let argsStr = '{}';
    if (parsed.arguments !== undefined && parsed.arguments !== null) {
      if (typeof parsed.arguments === 'string') {
        argsStr = parsed.arguments.trim() || '{}';
      } else {
        try { argsStr = JSON.stringify(parsed.arguments); } catch (e) { argsStr = '{}'; }
      }
    }
    calls.push({
      id: 'call_agy_' + ts + '_' + calls.length,
      type: 'function',
      function: { name: name, arguments: argsStr },
    });
    return '';
  }).replace(/\n{3,}/g, '\n\n').trim();
  return { cleanText: cleanText, tool_calls: calls };
}

// ---- 会话持久化（原子写入 + LRU） ----

let _sessionsMem = null;

function loadSessions(filePath) {
  const fp = filePath || DEFAULT_SESSION_FILE;
  if (_sessionsMem && _sessionsMem._file === fp) return _sessionsMem.list;
  let list = [];
  try {
    if (fs.existsSync(fp)) {
      const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
      if (Array.isArray(parsed)) list = parsed;
      else if (parsed && Array.isArray(parsed.sessions)) list = parsed.sessions;
    }
  } catch (e) { list = []; }
  const now = Date.now();
  list = list.filter(function (s) {
    return s && s.conversationId && s.model && Array.isArray(s.sentHashes) && (now - (Number(s.updatedAt) || 0) < SESSION_TTL_MS);
  });
  _sessionsMem = { _file: fp, list: list };
  return list;
}

function saveSessions(list, filePath) {
  const fp = filePath || DEFAULT_SESSION_FILE;
  const trimmed = (list || [])
    .slice()
    .sort(function (a, b) { return (b.updatedAt || 0) - (a.updatedAt || 0); })
    .slice(0, MAX_SESSIONS);
  _sessionsMem = { _file: fp, list: trimmed };
  try {
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    const tmp = fp + '.tmp.' + process.pid + '.' + Date.now();
    fs.writeFileSync(tmp, JSON.stringify({ sessions: trimmed }, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, fp);
  } catch (e) {
    console.warn('[agy-cli-bridge] 写会话缓存失败:', e && e.message);
  }
}

function upsertSession(record, filePath) {
  const list = loadSessions(filePath).filter(function (s) {
    return s && s.conversationId !== record.conversationId;
  });
  list.unshift(record);
  saveSessions(list, filePath);
}

function removeSession(conversationId, filePath) {
  if (!conversationId) return;
  const list = loadSessions(filePath).filter(function (s) {
    return s && s.conversationId !== conversationId;
  });
  saveSessions(list, filePath);
}

// ---- 混合续聊决策（核心纯函数，便于单测） ----

function looseAssistantMatch(candidateText, savedNorm) {
  const a = normalizeForCompare(candidateText);
  const b = normalizeForCompare(savedNorm);
  if (!a || !b) return false;
  return a === b;
}

/* [位置:lib/agy-cli-bridge.js·buildSettledHashes] [工具轮落盘同构哈希生成] [工具循环结束后，时间线将本轮多步 assistant(tool_calls)+role:tool 合并为单条 assistant.tools，下一轮由 convertToolsFieldToToolRole 还原为「单条合并 assistant(正文+全部 tool_calls) + 全部 role:tool」；提前计算该落盘形态的哈希序列，避免下一轮对话或唤醒因结构差异强制 mode=fresh] [注释时间 2026-11-30] */
function buildSettledHashes(rawMessages, finalAssistantText) {
  const arr = Array.isArray(rawMessages) ? rawMessages : [];
  if (!arr.length) return null;
  let lastUserIdx = -1;
  for (let i = arr.length - 1; i >= 0; i--) {
    const r = arr[i] && String(arr[i].role || '').trim().toLowerCase();
    if (r === 'user' || r === 'developer' || r === 'system') {
      lastUserIdx = i;
      break;
    }
  }
  if (lastUserIdx < 0 || lastUserIdx >= arr.length - 1) return null;

  const tail = arr.slice(lastUserIdx + 1);
  let hasTool = false;
  const bodyParts = [];
  const allToolCalls = [];
  const allToolMsgs = [];
  for (let i = 0; i < tail.length; i++) {
    const m = tail[i];
    if (!m || typeof m !== 'object') continue;
    const r = String(m.role || '').trim().toLowerCase();
    if (r === 'tool') {
      hasTool = true;
      allToolMsgs.push(m);
    } else if (r === 'assistant') {
      const plain = messageContentToText({ content: m.content });
      if (plain) bodyParts.push(plain);
      if (Array.isArray(m.tool_calls) && m.tool_calls.length) {
        for (let k = 0; k < m.tool_calls.length; k++) allToolCalls.push(m.tool_calls[k]);
      }
    } else {
      // 尾部夹杂非 assistant/tool 角色（如排队插入的 user）时不做合并
      return null;
    }
  }
  if (!hasTool || !allToolCalls.length) return null;

  const finalPlain = normalizeForCompare(finalAssistantText);
  if (finalPlain) bodyParts.push(finalPlain);
  const mergedBody = bodyParts.join('\n\n').trim() || '（工具调用）';
  const mergedAssistant = {
    role: 'assistant',
    content: mergedBody,
    tool_calls: allToolCalls,
  };
  const settledMsgs = arr.slice(0, lastUserIdx + 1).concat([mergedAssistant], allToolMsgs);
  return normalizeMessages(settledMsgs).filter(function (m) { return !m.transient; }).map(function (m) { return m.hash; });
}

function planRun(rawMessages, model, sessions, tools, lazyLoadedNames) {
  const norm = normalizeMessages(rawMessages);
  // 非瞬态消息下标映射：跳过不落盘的动态注入块（<dynamic_injection> / Possibly Relevant Memories）做前缀比对，
  // 命中 resume 后 delta 仍从原始 norm 切片，确保本轮动态注入照常发给 agy
  const persistedIndices = [];
  for (let i = 0; i < norm.length; i++) {
    if (!norm[i].transient) persistedIndices.push(i);
  }
  const list = Array.isArray(sessions) ? sessions : [];
  const wantModel = String(model || '').trim();
  const tp = formatToolsProtocol(tools, lazyLoadedNames);

  // 按最近使用倒序匹配：前缀完全一致 + 工具清单一致 + 上一轮 AI 回复未被编辑/重生成/换版本 + 尾巴无外部 assistant 插队
  const sorted = list.slice().sort(function (a, b) { return (b.updatedAt || 0) - (a.updatedAt || 0); });
  let missReason = 'no_session';
  let sawSameModel = false;

  for (let s = 0; s < sorted.length; s++) {
    const sess = sorted[s];
    if (!sess || sess.model !== wantModel || sess.bridgeVer !== BRIDGE_VER) continue;
    const isLatestSameModel = !sawSameModel;
    sawSameModel = true;

    if ((sess.toolsHash || '') !== tp.hash) {
      if (isLatestSameModel) missReason = 'toolsHash_mismatch';
      continue;
    }

    // 路径 1：精确匹配 sentHashes + lastAssistantNorm（覆盖普通无工具轮与工具循环内部子轮）
    const k = Array.isArray(sess.sentHashes) ? sess.sentHashes.length : 0;
    let exactReason = 'len_mismatch';
    if (k > 0 && persistedIndices.length > k + 1) {
      let diffIdx = -1;
      for (let i = 0; i < k; i++) {
        if (norm[persistedIndices[i]].hash !== sess.sentHashes[i]) { diffIdx = i; break; }
      }
      if (diffIdx >= 0) {
        exactReason = 'prefix_diff@' + diffIdx;
      } else {
        const prevReplyOrigIdx = persistedIndices[k];
        const prevReply = norm[prevReplyOrigIdx];
        if (!prevReply || prevReply.role !== 'assistant' || !looseAssistantMatch(prevReply.text, sess.lastAssistantNorm)) {
          exactReason = 'last_assistant_mismatch';
        } else {
          const delta = norm.slice(prevReplyOrigIdx + 1);
          const hasExternalAssistant = delta.some(function (m) { return m.role === 'assistant'; });
          if (hasExternalAssistant) {
            exactReason = 'external_assistant';
          } else if (delta.length) {
            const dp = formatDeltaPrompt(delta);
            return {
              mode: 'resume',
              reason: 'exact',
              conversationId: sess.conversationId,
              norm: norm,
              prompt: dp,
              prompts: [dp],
              toolsProtocol: tp,
            };
          }
        }
      }
    }

    // 路径 2：工具轮落盘还原匹配 settledHashes（覆盖上一轮调过工具、本轮从时间线回放）
    const sh = Array.isArray(sess.settledHashes) ? sess.settledHashes : null;
    if (sh && sh.length > 0 && persistedIndices.length > sh.length) {
      let settledOk = true;
      for (let i = 0; i < sh.length; i++) {
        if (norm[persistedIndices[i]].hash !== sh[i]) { settledOk = false; break; }
      }
      if (settledOk) {
        const lastSettledOrigIdx = persistedIndices[sh.length - 1];
        const delta = norm.slice(lastSettledOrigIdx + 1);
        const hasExternalAssistant = delta.some(function (m) { return m.role === 'assistant'; });
        if (delta.length && !hasExternalAssistant) {
          const dp = formatDeltaPrompt(delta);
          return {
            mode: 'resume',
            reason: 'settled_tools',
            conversationId: sess.conversationId,
            norm: norm,
            prompt: dp,
            prompts: [dp],
            toolsProtocol: tp,
          };
        }
      }
    }

    if (isLatestSameModel) missReason = exactReason;
  }

  const fpList = formatFreshPrompts(norm, undefined, tp.block);
  return {
    mode: 'fresh',
    reason: missReason,
    conversationId: '',
    norm: norm,
    prompt: fpList[fpList.length - 1],
    prompts: fpList,
    toolsProtocol: tp,
  };
}

function escapeLeadingSlash(text) {
  // 避免用户消息恰好以 "/" 开头被 CLI 当成斜杠命令（如 /clear /help）
  return /^\s*\//.test(text) ? ('\u200B' + text) : text;
}

/* [位置:lib/agy-cli-bridge.js·splitLeadingSystem] [前置冻结区切分] [只截取第一条 user/assistant 之前连续的 system/developer 作为 GEMINI.md 输入，对话内穿插的唤醒和记忆注入留在 chatTurns 映射为 user] [注释时间 2026-11-27] */
function splitLeadingSystem(norm) {
  const arr = Array.isArray(norm) ? norm : [];
  const leadingSys = [];
  let idx = 0;
  while (idx < arr.length) {
    const r = arr[idx].role;
    if (r === 'system' || r === 'developer') {
      leadingSys.push(arr[idx]);
      idx++;
    } else {
      break;
    }
  }
  const chatTurns = arr.slice(idx);
  return { leadingSys: leadingSys, chatTurns: chatTurns };
}

/* [位置:lib/agy-cli-bridge.js·partitionLeadingSystem] [前置冻结区分流防截断] [只将人设与 System Instructions 永久上下文放入 GEMINI.md 并施加 21KB 字节安全阀避开 agy 24KB 截断上限，其余跨窗口与记忆块及溢出段走 formatFreshPrompt] [注释时间 2026-11-27] */
function partitionLeadingSystem(leadingSys) {
  const fullText = (Array.isArray(leadingSys)
    ? leadingSys.map(function (m) { return m && m.text ? String(m.text) : ''; }).filter(Boolean)
    : []).join('\n\n').trim();
  if (!fullText) return { mdBody: '', promptFrozen: '' };

  let mdBody = fullText;
  let promptFrozen = '';
  const m = FROZEN_OVERFLOW_RE.exec(fullText);
  if (m && typeof m.index === 'number') {
    mdBody = fullText.slice(0, m.index).trim();
    promptFrozen = fullText.slice(m.index).trim();
  }

  // 安全阀：确保 BASE_GEMINI_MD + 标题 + mdBody 总字节严格不超过 MAX_GEMINI_MD_BYTES
  const headerOverhead = Buffer.byteLength(BASE_GEMINI_MD + '\n\n# Persona & Permanent Context\n\n\n', 'utf8');
  const maxBodyBytes = Math.max(1024, MAX_GEMINI_MD_BYTES - headerOverhead);
  if (Buffer.byteLength(mdBody, 'utf8') > maxBodyBytes) {
    const paras = mdBody.split('\n\n');
    const kept = [];
    const overflow = [];
    let used = 0;
    let overflowing = false;
    for (let i = 0; i < paras.length; i++) {
      const p = paras[i];
      const addBytes = Buffer.byteLength((kept.length ? '\n\n' : '') + p, 'utf8');
      if (!overflowing && used + addBytes <= maxBodyBytes) {
        kept.push(p);
        used += addBytes;
      } else {
        overflowing = true;
        overflow.push(p);
      }
    }
    mdBody = kept.join('\n\n').trim();
    const overflowText = overflow.join('\n\n').trim();
    if (overflowText) {
      promptFrozen = promptFrozen ? (overflowText + '\n\n' + promptFrozen) : overflowText;
    }
  }

  return { mdBody: mdBody, promptFrozen: promptFrozen };
}

/* [位置:lib/agy-cli-bridge.js·buildGeminiMd] [组装动态 GEMINI.md] [合并防代码助手串戏底线规则与分流后的人设及永久上下文] [注释时间 2026-11-27；改动：只写入 partitionLeadingSystem 的 mdBody] */
function buildGeminiMd(leadingSys) {
  const part = partitionLeadingSystem(leadingSys);
  if (!part.mdBody) return BASE_GEMINI_MD + '\n';
  return BASE_GEMINI_MD + '\n\n# Persona & Permanent Context\n\n' + part.mdBody + '\n';
}

/* [位置:lib/agy-cli-bridge.js·syncWorkspaceGeminiMd] [按变更同步工作区 GEMINI.md] [严格尊重快照冻结原则：内容哈希未变时不写盘，仅在快照重建或切换不同人设会话时原子更新] [注释时间 2026-11-27] */
function syncWorkspaceGeminiMd(workspace, leadingSys) {
  const dir = workspace || DEFAULT_WORKSPACE;
  const mdPath = path.join(dir, 'GEMINI.md');
  const nextContent = buildGeminiMd(leadingSys);
  const nextHash = sha256(nextContent);
  try {
    if (fs.existsSync(mdPath)) {
      const cur = fs.readFileSync(mdPath, 'utf8');
      if (cur === nextContent) {
        return { changed: false, hash: nextHash, bytes: Buffer.byteLength(nextContent, 'utf8'), path: mdPath };
      }
    }
  } catch (e) { /* 读失败则尝试重写 */ }
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, '.GEMINI.md.tmp.' + process.pid + '.' + Date.now());
  fs.writeFileSync(tmp, nextContent, 'utf8');
  fs.renameSync(tmp, mdPath);
  return { changed: true, hash: nextHash, bytes: Buffer.byteLength(nextContent, 'utf8'), path: mdPath };
}

/* [位置:lib/agy-cli-bridge.js·formatFreshPrompt] [新会话提示词打包] [人设与永久上下文已进 GEMINI.md，其余跨窗口与记忆冻结块走 frozen_context；对话流内穿插的 developer/system（唤醒、记忆注入等）统一映射为 user 角色保留原时序] [注释时间 2026-11-27；改动：将分流出的跨窗口与记忆冻结块放回 formatFreshPrompt 避免 GEMINI.md 24KB 截断] */
function formatFreshPrompt(norm, toolsBlock) {
  const split = splitLeadingSystem(norm);
  const part = partitionLeadingSystem(split.leadingSys);
  const chatTurns = split.chatTurns;

  const sections = [];
  if (toolsBlock) {
    sections.push(toolsBlock);
  }
  if (part.promptFrozen) {
    sections.push('<frozen_context>\n' + part.promptFrozen + '\n</frozen_context>');
  }

  if (!chatTurns.length) {
    sections.push('请根据工作区 GEMINI.md 与上下文设定自然回复。');
    return escapeLeadingSlash(sections.join('\n\n'));
  }

  if (chatTurns.length === 1) {
    sections.push('<latest_message role="user">\n' + chatTurns[0].text + '\n</latest_message>');
  } else {
    const hist = chatTurns.slice(0, -1).map(function (m) {
      const tag = m.role === 'assistant' ? 'Assistant' : (m.role === 'tool' ? 'ToolResult' : 'User');
      return '[' + tag + ']\n' + m.text;
    }).join('\n\n');
    const last = chatTurns[chatTurns.length - 1];
    const lastRole = last.role === 'assistant' ? 'assistant' : 'user';
    sections.push('<conversation_history>\n' + hist + '\n</conversation_history>');
    sections.push('<latest_message role="' + lastRole + '">\n' + last.text + '\n</latest_message>');
  }

  return escapeLeadingSlash(sections.join('\n\n'));
}

/* [位置:lib/agy-cli-bridge.js·splitOversizedPiece] [超大单段切分] [单条消息（如超大状态机摘要）本身超过字节上限时按段落/行/字符切块，确保每块严格不超限] [注释时间 2026-11-27] */
function splitOversizedPiece(text, maxBytes) {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return [text];
  const out = [];
  const paras = text.split('\n\n');
  let cur = '';
  function pushChunk(str) {
    if (!str) return;
    if (Buffer.byteLength(str, 'utf8') <= maxBytes) {
      out.push(str);
      return;
    }
    const lines = str.split('\n');
    let buf = '';
    for (let j = 0; j < lines.length; j++) {
      const ln = lines[j];
      const cand = buf ? (buf + '\n' + ln) : ln;
      if (Buffer.byteLength(cand, 'utf8') <= maxBytes) {
        buf = cand;
      } else {
        if (buf) out.push(buf);
        if (Buffer.byteLength(ln, 'utf8') <= maxBytes) {
          buf = ln;
        } else {
          // 单行超限按字符安全切分
          let sliceStart = 0;
          while (sliceStart < ln.length) {
            let end = Math.min(ln.length, sliceStart + Math.floor(maxBytes / 3));
            while (end > sliceStart + 1 && Buffer.byteLength(ln.slice(sliceStart, end), 'utf8') > maxBytes) {
              end = Math.max(sliceStart + 1, end - 256);
            }
            out.push(ln.slice(sliceStart, end));
            sliceStart = end;
          }
          buf = '';
        }
      }
    }
    if (buf) out.push(buf);
  }
  for (let i = 0; i < paras.length; i++) {
    const p = paras[i];
    const cand = cur ? (cur + '\n\n' + p) : p;
    if (Buffer.byteLength(cand, 'utf8') <= maxBytes) {
      cur = cand;
    } else {
      if (cur) pushChunk(cur);
      if (Buffer.byteLength(p, 'utf8') <= maxBytes) cur = p;
      else { pushChunk(p); cur = ''; }
    }
  }
  if (cur) pushChunk(cur);
  return out;
}

/* [位置:lib/agy-cli-bridge.js·formatFreshPrompts] [超长 fresh 单进程分块续灌] [小于 MAX_PROMPT_BYTES(170KB) 时返回单条与原版一致；超限时按消息/段落边界拆成多条 user 事件在单进程连续发送，前 N-1 条仅回复 OK，最后一条带最新消息获取正式回复，避免 agy 192KB 硬截断] [注释时间 2026-11-27] */
function formatFreshPrompts(norm, maxBytesOpt, toolsBlock) {
  const maxBytes = Number(maxBytesOpt) > 2048 ? Number(maxBytesOpt) : MAX_PROMPT_BYTES;
  const single = formatFreshPrompt(norm, toolsBlock);
  if (Buffer.byteLength(single, 'utf8') <= maxBytes) return [single];

  const split = splitLeadingSystem(norm);
  const part = partitionLeadingSystem(split.leadingSys);
  const chatTurns = split.chatTurns;

  // 预留标签与铺垫提示开销（~512B）
  const chunkLimit = Math.max(1024, maxBytes - 512);
  const pieces = [];
  if (toolsBlock) {
    const toolPieces = splitOversizedPiece(toolsBlock, chunkLimit);
    for (let i = 0; i < toolPieces.length; i++) pieces.push(toolPieces[i]);
  }
  if (part.promptFrozen) {
    const frozenPieces = splitOversizedPiece('<frozen_context>\n' + part.promptFrozen + '\n</frozen_context>', chunkLimit);
    for (let i = 0; i < frozenPieces.length; i++) pieces.push(frozenPieces[i]);
  }

  let latestBlock = '';
  if (!chatTurns.length) {
    latestBlock = '请根据工作区 GEMINI.md 与上下文设定自然回复。';
  } else if (chatTurns.length === 1) {
    latestBlock = '<latest_message role="user">\n' + chatTurns[0].text + '\n</latest_message>';
  } else {
    for (let i = 0; i < chatTurns.length - 1; i++) {
      const m = chatTurns[i];
      const tag = m.role === 'assistant' ? 'Assistant' : (m.role === 'tool' ? 'ToolResult' : 'User');
      const itemText = '[' + tag + ']\n' + m.text;
      const sub = splitOversizedPiece(itemText, chunkLimit);
      for (let j = 0; j < sub.length; j++) pieces.push(sub[j]);
    }
    const last = chatTurns[chatTurns.length - 1];
    const lastRole = last.role === 'assistant' ? 'assistant' : 'user';
    latestBlock = '<latest_message role="' + lastRole + '">\n' + last.text + '\n</latest_message>';
  }

  // 将前置与历史片段按 chunkLimit 贪心打包
  const buckets = [];
  let cur = '';
  for (let i = 0; i < pieces.length; i++) {
    const p = pieces[i];
    const cand = cur ? (cur + '\n\n' + p) : p;
    if (Buffer.byteLength(cand, 'utf8') <= chunkLimit) {
      cur = cand;
    } else {
      if (cur) buckets.push(cur);
      cur = p;
    }
  }
  if (cur) buckets.push(cur);

  // 尝试把 latestBlock 拼进最后一个 bucket；放不下则单独作为最后一轮
  const latestPieces = splitOversizedPiece(latestBlock, chunkLimit);
  if (latestPieces.length === 1 && buckets.length) {
    const lastBucket = buckets[buckets.length - 1];
    const merged = lastBucket + '\n\n' + latestPieces[0];
    if (Buffer.byteLength(merged, 'utf8') <= chunkLimit) {
      buckets[buckets.length - 1] = merged;
    } else {
      buckets.push(latestPieces[0]);
    }
  } else {
    for (let i = 0; i < latestPieces.length; i++) buckets.push(latestPieces[i]);
  }

  if (buckets.length <= 1) return [escapeLeadingSlash(buckets[0] || single)];

  const total = buckets.length;
  return buckets.map(function (b, idx) {
    if (idx < total - 1) {
      return escapeLeadingSlash(
        '<history_part index="' + (idx + 1) + '" total="' + total + '">\n' +
        b +
        '\n</history_part>\n\n[历史上下文第 ' + (idx + 1) + '/' + total + ' 段，尚未发完。请仅回复 OK 二字，不要展开，等待下一段。]'
      );
    }
    return escapeLeadingSlash(
      '<history_part index="' + total + '" total="' + total + '">\n' +
      b +
      '\n</history_part>'
    );
  });
}

/* [位置:lib/agy-cli-bridge.js·formatDeltaPrompt] [续聊增量提示词打包] [续聊增量中的唤醒块、记忆命中注入等 developer/system 统一映射为 user 纯文本；tool 回执标明 [Tool Result] 便于模型接续] [注释时间 2026-11-28；改动：支持 role=tool 回执格式] */
function formatDeltaPrompt(delta) {
  if (!Array.isArray(delta) || !delta.length) return '';
  const body = delta.map(function (m) {
    if (m.role === 'tool') {
      return '[Tool Result' + (m.name ? (' (' + m.name + ')') : '') + ']\n' + m.text;
    }
    return m.text;
  }).filter(Boolean).join('\n\n');
  return escapeLeadingSlash(body);
}

// ---- 全局串行队列（同一时间只跑 1 个 agy 进程，防止 1.8G 内存机器并发 OOM） ----

let _queueTail = Promise.resolve();

function enqueueSerial(taskFn, abortSignal) {
  const run = _queueTail.then(function () {
    if (abortSignal && abortSignal.aborted) {
      const e = new Error('请求已取消');
      e.code = 'ABORTED';
      throw e;
    }
    return taskFn();
  });
  _queueTail = run.then(function () {}, function () {});
  return run;
}

// ---- 用量换算（按本轮 step_update 累加，避免把多轮累计值误算成本轮） ----

function toOpenAIUsage(u) {
  if (!u || typeof u !== 'object') return null;
  const prompt = Number(u.input_tokens) || 0;
  const completion = Number(u.output_tokens) || 0;
  const thinking = Number(u.thinking_tokens) || 0;
  const cached = Number(u.cache_read_tokens) || 0;
  const total = Number(u.total_tokens) || (prompt + completion + thinking);
  return {
    prompt_tokens: prompt,
    completion_tokens: completion + thinking,
    total_tokens: total,
    completion_tokens_details: { reasoning_tokens: thinking },
    prompt_tokens_details: { cached_tokens: cached },
  };
}

function addUsage(acc, u) {
  if (!u || typeof u !== 'object') return acc;
  if (!acc) acc = { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 };
  acc.input_tokens += Number(u.input_tokens) || 0;
  acc.output_tokens += Number(u.output_tokens) || 0;
  acc.thinking_tokens += Number(u.thinking_tokens) || 0;
  acc.cache_read_tokens += Number(u.cache_read_tokens) || 0;
  acc.total_tokens += Number(u.total_tokens) || 0;
  return acc;
}

// ---- 单次 agy 子进程执行（含 step DONE 缓冲与内容过滤防护） ----

function execAgyOnce(opts) {
  const bin = opts.bin || DEFAULT_BIN;
  const workspace = opts.workspace || DEFAULT_WORKSPACE;
  const proxy = opts.proxy !== undefined ? opts.proxy : DEFAULT_PROXY;
  const timeoutSec = Number(opts.timeoutSec) || DEFAULT_TIMEOUT_SEC;
  const model = String(opts.model || '').trim();
  const conversationId = String(opts.conversationId || '').trim();
  const promptList = (Array.isArray(opts.prompts) && opts.prompts.length)
    ? opts.prompts.map(function (p) { return String(p || ''); })
    : [String(opts.prompt || '')];
  const totalTurns = promptList.length;
  const allowReadMediaDir = typeof opts.allowReadMediaDir === 'string' ? opts.allowReadMediaDir.trim() : '';
  const onStepText = typeof opts.onStepText === 'function' ? opts.onStepText : null;
  const abortSignal = opts.abortSignal || null;

  return new Promise(function (resolve, reject) {
    if (abortSignal && abortSignal.aborted) {
      const e = new Error('请求已取消');
      e.code = 'ABORTED';
      return reject(e);
    }

    try { fs.mkdirSync(workspace, { recursive: true }); } catch (e) { /* ignore */ }

    /* [位置:lib/agy-cli-bridge.js·execAgyOnce args] [移除 --mode plan 并禁用斜杠命令展开] [避免 CLI 每轮注入 /plan 规划指令或误展开聊天文本里的 /命令，改走默认 request-review 模式配合空工作区与 GEMINI.md 约束] [注释时间 2026-11-29] */
    const args = [
      '--model', model,
      '--disable-slash-commands',
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--print-timeout', timeoutSec + 's',
    ];
    if (conversationId) {
      args.push('--conversation', conversationId);
    }
    if (allowReadMediaDir) {
      args.push('--settings', JSON.stringify({
        permissions: { allow: ['read_file(' + allowReadMediaDir + '/*)'] },
      }));
    }

    const env = Object.assign({}, process.env, {
      HOME: process.env.HOME || '/root',
    });
    if (proxy) {
      env.HTTPS_PROXY = proxy;
      env.HTTP_PROXY = proxy;
      env.https_proxy = proxy;
      env.http_proxy = proxy;
    }

    const child = spawn(bin, args, {
      cwd: workspace,
      env: env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let settled = false;
    let killTimer = null;
    let hardTimer = null;
    let stdoutBuf = '';
    let stderrText = '';
    let outConvId = conversationId;
    let finalResult = null;
    let blockedDetected = false;
    let blockedReason = '';

    // step_index -> 正在流式累积的缓冲文本；只有该 step 收到 DONE 且未被拦截才放行
    const stepBuffers = new Map();
    const emittedSteps = [];
    let turnUsageRaw = null;
    let warmupUsageRaw = null;

    function killChild() {
      if (!child || child.killed) return;
      try { child.kill('SIGTERM'); } catch (e) { /* ignore */ }
      killTimer = setTimeout(function () {
        try { child.kill('SIGKILL'); } catch (e) { /* ignore */ }
      }, 2000);
      if (killTimer.unref) killTimer.unref();
    }

    function cleanup() {
      if (killTimer) { clearTimeout(killTimer); killTimer = null; }
      if (hardTimer) { clearTimeout(hardTimer); hardTimer = null; }
      if (abortSignal) abortSignal.removeEventListener('abort', onAbort);
    }

    function finishErr(err) {
      if (settled) return;
      settled = true;
      cleanup();
      killChild();
      reject(err);
    }

    function finishOk(res) {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(res);
    }

    function onAbort() {
      const e = new Error('请求已取消');
      e.code = 'ABORTED';
      finishErr(e);
    }
    if (abortSignal) abortSignal.addEventListener('abort', onAbort, { once: true });

    // 硬超时保护（比 --print-timeout 多 15s 兜底，防进程卡死占内存）
    hardTimer = setTimeout(function () {
      const e = new Error('agy CLI 响应超时（' + timeoutSec + 's）');
      e.code = 'ETIMEDOUT';
      finishErr(e);
    }, (timeoutSec + 15) * 1000);
    if (hardTimer.unref) hardTimer.unref();

    let completedTurns = 0;

    function handleEvent(evt) {
      if (!evt || typeof evt !== 'object') return;
      if (evt.conversation_id) outConvId = String(evt.conversation_id);
      const isFinalTurn = completedTurns >= totalTurns - 1;

      if (evt.event === 'step_update' && evt.step_update) {
        const su = evt.step_update;
        if (su.conversation_id) outConvId = String(su.conversation_id);
        const sType = String(su.step_type || '');
        const state = String(su.state || '');
        const idx = su.step_index != null ? su.step_index : -1;

        // 铺垫轮（前 N-1 轮仅回复 OK）：静默吞掉正文，但累加铺垫轮用量供日志可观测
        if (!isFinalTurn) {
          if (sType === 'agent_response' && state === 'DONE' && su.usage) {
            warmupUsageRaw = addUsage(warmupUsageRaw, su.usage);
          }
          return;
        }

        // 检查 step 中是否出现过滤提示
        const rawDelta = typeof su.text_delta === 'string' ? su.text_delta : '';
        const errMsg = (su.error && (su.error.message || String(su.error))) || '';
        if (BLOCKED_RE.test(rawDelta) || BLOCKED_RE.test(errMsg)) {
          blockedDetected = true;
          blockedReason = errMsg || rawDelta.trim();
          stepBuffers.clear();
          return;
        }

        if (sType === 'agent_response') {
          if (blockedDetected) return; // 已被过滤后丢弃后续自动重写片段，防拼接错乱
          const prev = stepBuffers.get(idx) || '';
          const next = prev + rawDelta;
          stepBuffers.set(idx, next);

          if (state === 'DONE') {
            stepBuffers.delete(idx);
            if (su.usage) turnUsageRaw = addUsage(turnUsageRaw, su.usage);
            if (next) {
              emittedSteps.push(next);
              if (onStepText) {
                try { onStepText(next); } catch (e) { /* ignore */ }
              }
            }
          }
        }
        return;
      }

      if (evt.event === 'result' && evt.result) {
        const r = evt.result;
        if (r.conversation_id) outConvId = String(r.conversation_id);
        if (!isFinalTurn) {
          // 铺垫轮结束：记录错误态（若铺垫轮就失败）并清场迎接下一轮
          finalResult = r;
          stepBuffers.clear();
          emittedSteps.length = 0;
          turnUsageRaw = null;
          blockedDetected = false;
          blockedReason = '';
          completedTurns++;
          return;
        }
        finalResult = r;
        completedTurns++;
        const st = String(finalResult.status || '');
        const err = String(finalResult.error || '');
        const resp = String(finalResult.response || '');
        if (BLOCKED_RE.test(err) || BLOCKED_RE.test(resp) || /BLOCKED|FILTER/i.test(st)) {
          blockedDetected = true;
          blockedReason = err || st || 'response blocked';
        }
      }
    }

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', function (chunk) {
      stdoutBuf += chunk;
      let nl;
      while ((nl = stdoutBuf.indexOf('\n')) >= 0) {
        const line = stdoutBuf.slice(0, nl).trim();
        stdoutBuf = stdoutBuf.slice(nl + 1);
        if (!line) continue;
        let evt = null;
        try { evt = JSON.parse(line); } catch (e) { continue; }
        handleEvent(evt);
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', function (chunk) {
      if (stderrText.length < 4000) stderrText += chunk;
      if (BLOCKED_RE.test(chunk)) {
        blockedDetected = true;
        blockedReason = chunk.trim().slice(0, 200);
        stepBuffers.clear();
      }
    });

    child.on('error', function (err) {
      finishErr(new Error('启动 agy CLI 失败: ' + (err && err.message || err)));
    });

    child.on('close', function (code) {
      // 处理 stdout 最后一行（无换行符结尾的情况）
      if (stdoutBuf.trim()) {
        try { handleEvent(JSON.parse(stdoutBuf.trim())); } catch (e) { /* ignore */ }
        stdoutBuf = '';
      }

      const fullErr = ((finalResult && finalResult.error) || '') + '\n' + stderrText;

      if (AUTH_ERROR_RE.test(fullErr)) {
        const e = new Error('Antigravity CLI 登录已失效，需要在服务器上重新登录 agy');
        e.code = 'AGY_AUTH_REQUIRED';
        e.statusCode = 401;
        return finishErr(e);
      }

      if (conversationId && STALE_CONV_RE.test(fullErr)) {
        const e = new Error('agy 会话已失效: ' + fullErr.trim().slice(0, 200));
        e.code = 'AGY_STALE_CONVERSATION';
        return finishErr(e);
      }

      const combinedEmitted = emittedSteps.join('');
      if (blockedDetected && !combinedEmitted.trim()) {
        const e = new Error('本轮回复触发 Google 内容过滤被拦截，未生成可用正文（' + (blockedReason || 'blocked').slice(0, 120) + '）');
        e.code = 'AGY_CONTENT_BLOCKED';
        e.statusCode = 400;
        return finishErr(e);
      }

      const status = finalResult ? String(finalResult.status || '') : '';
      if (finalResult && status && status !== 'SUCCESS' && !combinedEmitted.trim()) {
        const msg = String(finalResult.error || ('agy 返回状态 ' + status));
        const e = new Error(msg.slice(0, 300));
        e.code = /429|quota|exhausted|rate/i.test(msg) ? 'AGY_RATE_LIMIT' : 'AGY_FAILED';
        e.statusCode = e.code === 'AGY_RATE_LIMIT' ? 429 : 502;
        return finishErr(e);
      }

      let finalText = combinedEmitted;
      if (!finalText && finalResult && typeof finalResult.response === 'string' && !blockedDetected) {
        finalText = finalResult.response;
        if (finalText && onStepText) {
          try { onStepText(finalText); } catch (e) { /* ignore */ }
        }
      }

      if (!finalText.trim()) {
        const detail = (fullErr.trim() || ('exit code ' + code)).slice(0, 240);
        const e = new Error('agy 未返回正文：' + detail);
        e.code = /429|quota|exhausted|rate/i.test(detail) ? 'AGY_RATE_LIMIT' : 'AGY_EMPTY';
        e.statusCode = e.code === 'AGY_RATE_LIMIT' ? 429 : 502;
        return finishErr(e);
      }

      // 用量优先取本轮 step_update 累加值；首轮若无 step 用量再兜底取 result.usage
      const usageRaw = turnUsageRaw || (finalResult && finalResult.num_turns === 1 ? finalResult.usage : null);
      finishOk({
        conversationId: outConvId,
        text: finalText.replace(/\n$/, ''),
        usage: toOpenAIUsage(usageRaw),
        warmupUsage: toOpenAIUsage(warmupUsageRaw),
        blockedPartial: blockedDetected,
      });
    });

    // 通过 stdin 发送一条或多条 stream-json user 事件并关闭 stdin（超长 fresh 单进程分块续灌）
    const inputLines = promptList.map(function (p) {
      return JSON.stringify({
        event: 'user',
        message: { role: 'user', content: p },
      });
    }).join('\n') + '\n';
    try {
      child.stdin.write(inputLines, 'utf8');
      child.stdin.end();
    } catch (e) {
      finishErr(new Error('写入 agy stdin 失败: ' + (e && e.message || e)));
    }
  });
}

// ---- 对外主入口：带串行队列 + 混合续聊 + 失效自动回退 fresh ----

async function runChat(opts) {
  const messages = Array.isArray(opts.messages) ? opts.messages : [];
  const tools = Array.isArray(opts.tools) ? opts.tools : [];
  const lazyLoadedNames = Array.isArray(opts.lazyLoadedNames) ? opts.lazyLoadedNames : [];
  const model = String(opts.model || '').trim();
  const sessionFile = opts.sessionFile || DEFAULT_SESSION_FILE;
  const abortSignal = opts.abortSignal || null;
  const onStepText = opts.onStepText || null;
  const skipEgressGuard = opts.skipEgressGuard === true;

  if (!model) throw new Error('缺少模型名');
  if (!messages.length) throw new Error('缺少 messages');

  return enqueueSerial(async function () {
    if (!skipEgressGuard) await egressGuard.assertOk();

    const sessions = loadSessions(sessionFile);
    let plan = planRun(messages, model, sessions, tools, lazyLoadedNames);
    const tp = plan.toolsProtocol || formatToolsProtocol(tools, lazyLoadedNames);
    const hasTools = tp.allowedNames && tp.allowedNames.size > 0;
    const workspace = opts.workspace || DEFAULT_WORKSPACE;
    const split = splitLeadingSystem(plan.norm);
    const mdSync = syncWorkspaceGeminiMd(workspace, split.leadingSys);
    const media = materializeLatestMedia(messages, workspace, model);
    const allowReadMediaDir = media.attachments.length ? media.mediaDir : '';
    const attachMedia = function (list) {
      if (!media.attachments.length || !Array.isArray(list) || !list.length) return list;
      const copy = list.slice();
      copy[copy.length - 1] = appendMediaToPrompt(copy[copy.length - 1], media.attachments);
      return copy;
    };
    // 本轮带 tools 时不在 step 期间直吐原文，避免 <tool_call> 标签闪现进前端气泡
    const stepCb = hasTools ? null : onStepText;
    let res;

    try {
      res = await execAgyOnce({
        bin: opts.bin,
        workspace: workspace,
        proxy: opts.proxy,
        timeoutSec: opts.timeoutSec,
        model: model,
        conversationId: plan.mode === 'resume' ? plan.conversationId : '',
        prompts: attachMedia(plan.prompts),
        allowReadMediaDir: allowReadMediaDir,
        onStepText: stepCb,
        abortSignal: abortSignal,
      });
    } catch (err) {
      // 如果续聊的 conversation_id 在 agy 侧已过期/丢失，自动退回 fresh 重试一次
      if (plan.mode === 'resume' && err && err.code === 'AGY_STALE_CONVERSATION') {
        removeSession(plan.conversationId, sessionFile);
        const fpList = formatFreshPrompts(plan.norm, undefined, tp.block);
        plan = {
          mode: 'fresh',
          reason: 'stale_conv_retry',
          conversationId: '',
          norm: plan.norm,
          prompt: fpList[fpList.length - 1],
          prompts: fpList,
          toolsProtocol: tp,
        };
        res = await execAgyOnce({
          bin: opts.bin,
          workspace: workspace,
          proxy: opts.proxy,
          timeoutSec: opts.timeoutSec,
          model: model,
          conversationId: '',
          prompts: attachMedia(plan.prompts),
          allowReadMediaDir: allowReadMediaDir,
          onStepText: stepCb,
          abortSignal: abortSignal,
        });
      } else {
        throw err;
      }
    }

    const parsedTools = hasTools ? parseToolCalls(res.text, tp.allowedNames) : { cleanText: res.text, tool_calls: [] };
    const cleanText = parsedTools.cleanText;
    const toolCalls = parsedTools.tool_calls;

    if (hasTools && onStepText && cleanText) {
      try { onStepText(cleanText); } catch (e) { /* ignore */ }
    }

    if (res && res.conversationId && (cleanText || toolCalls.length) && !res.blockedPartial) {
      // 用与 messageContentToText 同一口径计算 lastAssistantNorm，保证下一轮带 tool 回执回来时 100% 命中 resume
      const assistantCacheText = toolCalls.length
        ? messageContentToText({ content: cleanText, tool_calls: toolCalls })
        : cleanText;
      const settledHashes = toolCalls.length ? null : buildSettledHashes(messages, cleanText);
      const sessRec = {
        conversationId: res.conversationId,
        model: model,
        bridgeVer: BRIDGE_VER,
        toolsHash: tp.hash,
        sentHashes: plan.norm.filter(function (m) { return !m.transient; }).map(function (m) { return m.hash; }),
        lastAssistantNorm: normalizeForCompare(assistantCacheText),
        updatedAt: Date.now(),
      };
      if (settledHashes && settledHashes.length) sessRec.settledHashes = settledHashes;
      upsertSession(sessRec, sessionFile);
    }

    const uIn = res && res.usage ? res.usage.prompt_tokens : '-';
    const uCached = (res && res.usage && res.usage.prompt_tokens_details) ? res.usage.prompt_tokens_details.cached_tokens : '-';
    const uWarm = (res && res.warmupUsage && res.warmupUsage.prompt_tokens) ? (' warmupIn=' + res.warmupUsage.prompt_tokens) : '';
    console.log('[agy-cli-bridge] mode=' + plan.mode + ' reason=' + (plan.reason || '-') + ' model=' + model + ' cid=' + String(res.conversationId || '').slice(0, 8) + ' mdChanged=' + (mdSync.changed ? 1 : 0) + ' chunks=' + (plan.prompts ? plan.prompts.length : 1) + ' media=' + media.attachments.length + ' toolCalls=' + toolCalls.length + ' chars=' + cleanText.length + ' in=' + uIn + ' cached=' + uCached + uWarm);
    return {
      mode: plan.mode,
      conversationId: res.conversationId,
      text: cleanText,
      tool_calls: toolCalls,
      usage: res.usage,
    };
  }, abortSignal);
}

// ---- 模型列表（通过官方 `agy models`，不碰 v1internal） ----

let _modelsCache = { at: 0, models: [] };

async function listModels(opts) {
  const o = opts || {};
  const force = o.force === true;
  if (!force && _modelsCache.models.length && (Date.now() - _modelsCache.at < MODELS_CACHE_TTL_MS)) {
    return _modelsCache.models.slice();
  }
  if (!o.skipEgressGuard) await egressGuard.assertOk();

  const bin = o.bin || DEFAULT_BIN;
  const proxy = o.proxy !== undefined ? o.proxy : DEFAULT_PROXY;
  const env = Object.assign({}, process.env, { HOME: process.env.HOME || '/root' });
  if (proxy) {
    env.HTTPS_PROXY = proxy;
    env.HTTP_PROXY = proxy;
    env.https_proxy = proxy;
    env.http_proxy = proxy;
  }

  return new Promise(function (resolve, reject) {
    const child = spawn(bin, ['models'], { env: env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(function () {
      try { child.kill('SIGKILL'); } catch (e) { /* ignore */ }
      reject(new Error('agy models 超时'));
    }, 30000);
    if (timer.unref) timer.unref();

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', function (d) { out += d; });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', function (d) { err += d; });
    child.on('error', function (e) { clearTimeout(timer); reject(e); });
    child.on('close', function (code) {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error('agy models 失败: ' + (err || out || code).trim().slice(0, 200)));
      const ids = [];
      const lines = out.split('\n');
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line || /^fetching\b/i.test(line)) continue;
        const id = line.split(/\s+/)[0];
        if (id && /^[a-z0-9._-]+$/i.test(id)) ids.push(id);
      }
      if (!ids.length) return reject(new Error('agy models 未返回模型列表'));
      _modelsCache = { at: Date.now(), models: ids };
      resolve(ids.slice());
    });
  });
}

// ---- 官方 agy CLI 登录态检测与手机设置页「订阅登录」复用 ----

function tokenFilePath() {
  const home = process.env.HOME || '/root';
  return path.join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
}

function hasAuth() {
  try {
    const st = fs.statSync(tokenFilePath());
    return st.isFile() && st.size > 20;
  } catch (e) {
    return false;
  }
}

function authStatus() {
  const ok = hasAuth();
  return {
    connected: ok,
    account: 'default',
    email: ok ? '官方 agy CLI' : '',
    needs_reauth: false,
    expired: false,
    mode: 'agy_cli',
  };
}

let _pendingLogin = null;

function cleanupPendingLogin(restoreBackup) {
  const cur = _pendingLogin;
  _pendingLogin = null;
  if (!cur) return;
  if (cur.timer) { clearTimeout(cur.timer); cur.timer = null; }
  try {
    if (cur.child && !cur.child.killed) cur.child.kill('SIGTERM');
  } catch (e) { /* ignore */ }
  if (restoreBackup && cur.backupPath && fs.existsSync(cur.backupPath)) {
    try {
      if (!hasAuth()) fs.renameSync(cur.backupPath, tokenFilePath());
      else fs.unlinkSync(cur.backupPath);
    } catch (e) { /* ignore */ }
  } else if (cur.backupPath && fs.existsSync(cur.backupPath)) {
    try { fs.unlinkSync(cur.backupPath); } catch (e) { /* ignore */ }
  }
}

function extractAuthCode(rawInput) {
  const s = String(rawInput || '').trim();
  if (!s) return '';
  const m = s.match(/[?&]code=([^&\s#]+)/);
  if (m && m[1]) {
    try { return decodeURIComponent(m[1]).trim(); } catch (e) { return m[1].trim(); }
  }
  return s;
}

function startLogin(opts) {
  const o = opts || {};
  const bin = o.bin || DEFAULT_BIN;
  const workspace = o.workspace || DEFAULT_WORKSPACE;
  const proxy = o.proxy !== undefined ? o.proxy : DEFAULT_PROXY;

  cleanupPendingLogin(true);
  try { fs.mkdirSync(workspace, { recursive: true }); } catch (e) { /* ignore */ }

  // 重登/换号时先备份现有令牌，若用户中途放弃可自动恢复
  const tf = tokenFilePath();
  let backupPath = '';
  if (fs.existsSync(tf)) {
    backupPath = tf + '.relogin-bak.' + Date.now();
    try { fs.renameSync(tf, backupPath); } catch (e) { backupPath = ''; }
  }

  const pyCode = [
    'import os, pty, select, sys, fcntl, termios, struct, signal',
    'bin_path, ws = sys.argv[1], sys.argv[2]',
    'pid, fd = pty.fork()',
    'if pid == 0:',
    '    os.chdir(ws)',
    '    env = os.environ.copy()',
    '    env["SSH_CONNECTION"] = "1.2.3.4 12345 5.6.7.8 22"',
    '    env["TERM"] = "xterm-256color"',
    '    os.execvpe(bin_path, ["agy"], env)',
    'fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 140, 0, 0))',
    'def on_term(*_):',
    '    try: os.kill(pid, signal.SIGTERM)',
    '    except Exception: pass',
    '    sys.exit(0)',
    'signal.signal(signal.SIGTERM, on_term)',
    'while True:',
    '    r, _, _ = select.select([fd, 0], [], [], 1.0)',
    '    if fd in r:',
    '        try:',
    '            d = os.read(fd, 4096)',
    '            if not d: break',
    '            os.write(1, d)',
    '        except OSError: break',
    '    if 0 in r:',
    '        try:',
    '            d = os.read(0, 4096)',
    '            if not d: break',
    '            os.write(fd, d)',
    '        except OSError: break',
  ].join('\n');

  const env = Object.assign({}, process.env, { HOME: process.env.HOME || '/root' });
  if (proxy) {
    env.HTTPS_PROXY = proxy;
    env.HTTP_PROXY = proxy;
    env.https_proxy = proxy;
    env.http_proxy = proxy;
  }

  return new Promise(function (resolve, reject) {
    const child = spawn('python3', ['-u', '-c', pyCode, bin, workspace], {
      env: env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const state = {
      child: child,
      backupPath: backupPath,
      output: '',
      timer: null,
    };
    _pendingLogin = state;

    let done = false;
    let sentSelect = false;
    const urlRe = /https:\/\/accounts\.google\.com\/o\/oauth2\/auth\?[^\s\x1b\x07"'<>]+/;

    const startTimer = setTimeout(function () {
      if (done) return;
      done = true;
      cleanupPendingLogin(true);
      reject(new Error('等待官方 agy 生成登录链接超时'));
    }, 20000);

    // 整体登录窗口保留 10 分钟，超时自动收尾并恢复备份
    state.timer = setTimeout(function () {
      cleanupPendingLogin(true);
    }, 10 * 60 * 1000);
    if (state.timer.unref) state.timer.unref();

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', function (chunk) {
      state.output += chunk;
      if (state.output.length > 60000) state.output = state.output.slice(-40000);
      const clean = state.output.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');

      if (!sentSelect && /Select login method|Google OAuth/i.test(clean)) {
        sentSelect = true;
        setTimeout(function () {
          try { child.stdin.write('\r'); } catch (e) { /* ignore */ }
        }, 300);
      }

      if (!done) {
        const m = clean.match(urlRe);
        if (m && m[0]) {
          done = true;
          clearTimeout(startTimer);
          resolve({
            authUrl: m[0],
            redirectUri: 'https://antigravity.google/oauth-callback',
            label: 'Antigravity CLI（贴授权码）',
          });
        }
      }
    });

    child.on('error', function (e) {
      if (!done) {
        done = true;
        clearTimeout(startTimer);
        cleanupPendingLogin(true);
        reject(new Error('启动官方 agy 登录失败: ' + (e && e.message || e)));
      }
    });

    child.on('close', function () {
      if (!done) {
        done = true;
        clearTimeout(startTimer);
        cleanupPendingLogin(true);
        reject(new Error('官方 agy 登录进程提前退出'));
      }
    });
  });
}

function finishLogin(rawCodeOrUrl) {
  const code = extractAuthCode(rawCodeOrUrl);
  if (!code) return Promise.reject(new Error('请粘贴浏览器显示的授权码'));
  const cur = _pendingLogin;
  if (!cur || !cur.child || cur.child.killed) {
    return Promise.reject(new Error('没有等待中的 agy 登录会话，请重新点一次登录获取新链接'));
  }

  return new Promise(function (resolve, reject) {
    try { cur.child.stdin.write(code + '\r'); } catch (e) {
      cleanupPendingLogin(true);
      return reject(new Error('写入授权码失败: ' + (e && e.message || e)));
    }

    const deadline = Date.now() + 25000;
    const poll = setInterval(function () {
      if (hasAuth()) {
        clearInterval(poll);
        // 清理备份与旧会话缓存，结束临时 PTY 进程
        cleanupPendingLogin(false);
        saveSessions([]);
        _modelsCache = { at: 0, models: [] };
        resolve(authStatus());
        return;
      }
      if (Date.now() > deadline || !_pendingLogin || _pendingLogin !== cur) {
        clearInterval(poll);
        cleanupPendingLogin(true);
        reject(new Error('官方 agy 换取令牌超时或授权码无效，请重新获取链接再试'));
      }
    }, 500);
  });
}

function logout() {
  cleanupPendingLogin(false);
  let removed = false;
  try {
    const tf = tokenFilePath();
    if (fs.existsSync(tf)) {
      fs.unlinkSync(tf);
      removed = true;
    }
  } catch (e) { /* ignore */ }
  saveSessions([]);
  _modelsCache = { at: 0, models: [] };
  return removed || !hasAuth();
}

module.exports = {
  runChat: runChat,
  listModels: listModels,
  hasAuth: hasAuth,
  authStatus: authStatus,
  startLogin: startLogin,
  finishLogin: finishLogin,
  logout: logout,
  _internal: {
    BRIDGE_VER: BRIDGE_VER,
    MAX_GEMINI_MD_BYTES: MAX_GEMINI_MD_BYTES,
    MAX_PROMPT_BYTES: MAX_PROMPT_BYTES,
    normalizeMessages: normalizeMessages,
    isTransientDynamicInjection: isTransientDynamicInjection,
    normalizeToolCallArgs: normalizeToolCallArgs,
    buildSettledHashes: buildSettledHashes,
    splitLeadingSystem: splitLeadingSystem,
    partitionLeadingSystem: partitionLeadingSystem,
    buildGeminiMd: buildGeminiMd,
    syncWorkspaceGeminiMd: syncWorkspaceGeminiMd,
    planRun: planRun,
    formatFreshPrompt: formatFreshPrompt,
    formatFreshPrompts: formatFreshPrompts,
    formatDeltaPrompt: formatDeltaPrompt,
    formatToolsProtocol: formatToolsProtocol,
    parseToolCalls: parseToolCalls,
    materializeLatestMedia: materializeLatestMedia,
    appendMediaToPrompt: appendMediaToPrompt,
    execAgyOnce: execAgyOnce,
    toOpenAIUsage: toOpenAIUsage,
    escapeLeadingSlash: escapeLeadingSlash,
    extractAuthCode: extractAuthCode,
    loadSessions: loadSessions,
    saveSessions: saveSessions,
    upsertSession: upsertSession,
    removeSession: removeSession,
  },
};
