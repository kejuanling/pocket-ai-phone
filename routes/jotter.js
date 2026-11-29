'use strict';
// jotter.js —— 随手记：data/jotter.json 结构化真源 + 自动导出仅未完成项到 工作流/00用户随手记。
// [位置:routes/jotter.js] [GET /admin/jotter · POST /admin/jotter/add · toggle · edit · delete] [11-28：彻底告别纯文本正则解析历史格式变体导致的错乱；升级为 data/jotter.json 结构化真源，首次启动无损迁移 00用户随手记 与 归档/00用户随手记_已完成.md；每次写入同步导出仅未完成条目到 工作流/00用户随手记，AI 阅读随手记天然排除已完成项] [注释时间 2026-11-28]

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PRIS = ['☁️', '🔖', '🌱', '🍃'];
const FE0F = '\uFE0F';
const DEFAULT_HEAD = '优先级从高到低：☁️🔖🌱🍃';

function priOf(line) {
  for (const p of PRIS) {
    if (line.startsWith(p)) return { pri: p, rest: line.slice(p.length) };
    const bare = p.replace(FE0F, '');
    if (bare !== p && line.startsWith(bare)) return { pri: p, rest: line.slice(bare.length).replace(/^\uFE0F/, '') };
  }
  return null;
}

function normPri(pri, dflt) {
  if (PRIS.indexOf(pri) >= 0) return pri;
  return PRIS.find(x => x.replace(FE0F, '') === String(pri || '').replace(FE0F, '')) || dflt;
}

function cleanText(text) {
  return String(text || '').replace(/[\r\n]+/g, ' ').trim();
}

function stamp(d) {
  const p = n => String(n).padStart(2, '0');
  d = d || new Date();
  return p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}

function makeId(seed, seen) {
  const base = 'j_' + crypto.createHash('sha1').update(String(seed)).digest('hex').slice(0, 10);
  if (!seen) return base;
  seen[base] = (seen[base] || 0) + 1;
  return seen[base] > 1 ? base + '_' + seen[base] : base;
}

/* [位置:routes/jotter.js·cleanDoneLine] [宽松清洗历史归档行的波浪线与已完成后缀] [11-28：修复旧 DONE_RE 写死 MM-DD HH:mm 导致 54 条仅带 11-02 或双层 ~~~~ 的归档条目被误判未完成的 bug] [注释时间 2026-11-28] */
function cleanDoneLine(rest, forceDone) {
  let s = String(rest || '').trim();
  let done = !!forceDone;
  let doneAt = '';
  const midRe = /\s*~*\s*✅已完成(?:\s+(\d{1,2}-\d{1,2}(?:\s+\d{1,2}:\d{2})?))?\s*/;
  for (let guard = 0; guard < 6; guard++) {
    let changed = false;
    const m = midRe.exec(s);
    if (m) {
      done = true;
      if (m[1]) doneAt = m[1].trim();
      s = (s.slice(0, m.index) + s.slice(m.index + m[0].length)).trim();
      changed = true;
    }
    if (s.startsWith('~~') && s.endsWith('~~') && s.length >= 4) {
      done = true;
      s = s.slice(2, -2).trim();
      changed = true;
    } else if (done && (/^~+/.test(s) || /~+$/.test(s))) {
      s = s.replace(/^~+/, '').replace(/~+$/, '').trim();
      changed = true;
    }
    if (!changed) break;
  }
  if (!done) {
    const noteDone = /（(\d{1,2}-\d{1,2})\s*(?:已完成|已随第\d+条去掉|涵确认已正常)[^）]*）\s*$/.exec(s);
    if (noteDone) {
      done = true;
      doneAt = noteDone[1];
    }
  }
  return { text: cleanText(s), done, doneAt };
}

/* [位置:routes/jotter.js·migrateFromText] [从旧纯文本 00用户随手记 与 归档文件无损迁移为结构化 JSON] [11-28：归档文件条目强制 done=true；主文件条目保留未完成，已标注 11-28 已完成的顺手归入 done=true] [注释时间 2026-11-28] */
function migrateFromText(mainRaw, archRaw, nowIso) {
  const iso = nowIso || new Date().toISOString();
  const seen = {};
  let head = '';
  const items = [];

  const parseBlock = (raw, forceDone) => {
    const lines = String(raw || '').replace(/\r\n/g, '\n').split('\n');
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      const po = priOf(line);
      if (!po) {
        if (!forceDone && !head) head = line;
        continue;
      }
      const parsed = cleanDoneLine(po.rest, forceDone);
      if (!parsed.text) continue;
      const id = makeId(po.pri + '|' + parsed.text + '|' + (parsed.done ? '1' : '0'), seen);
      items.push({
        id,
        pri: po.pri,
        text: parsed.text,
        done: parsed.done,
        doneAt: parsed.done ? (parsed.doneAt || '') : '',
        createdAt: iso,
        updatedAt: iso
      });
    }
  };

  parseBlock(mainRaw, false);
  parseBlock(archRaw, true);
  return { version: 2, head: head || DEFAULT_HEAD, items };
}

function viewStore(store) {
  const all = Array.isArray(store.items) ? store.items : [];
  const items = [];
  const done = [];
  for (const x of all) {
    if (!x || !x.id || !x.text) continue;
    const row = {
      id: String(x.id),
      pri: normPri(x.pri, PRIS[0]),
      text: String(x.text),
      done: !!x.done,
      doneAt: x.done ? String(x.doneAt || '') : ''
    };
    if (row.done) done.push(row);
    else items.push(row);
  }
  return { head: store.head || DEFAULT_HEAD, items, done };
}

function renderActiveText(store) {
  const v = viewStore(store);
  const lines = [v.head || DEFAULT_HEAD];
  for (const x of v.items) lines.push(x.pri + x.text);
  return lines.join('\n') + '\n';
}

function renderArchiveText(store) {
  const v = viewStore(store);
  const lines = ['00用户随手记 的已完成条目归档（自动由 data/jotter.json 同步生成），格式同 00。'];
  for (const x of v.done) {
    lines.push(x.pri + '~~' + x.text + '~~ ✅已完成' + (x.doneAt ? ' ' + x.doneAt : ''));
  }
  return lines.join('\n') + '\n';
}

function atomicWrite(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = filePath + '.tmp-' + process.pid + '-' + Date.now();
  fs.writeFileSync(tmp, content, 'utf8');
  fs.renameSync(tmp, filePath);
}

module.exports = function (app, deps) {
  const basicAuth = deps.basicAuth;
  const FILE = deps.file || path.join(deps.baseDir, '工作流', '00用户随手记');
  const ARCH_FILE = deps.archiveFile || path.join(deps.baseDir, '工作流', '归档', '00用户随手记_已完成.md');
  const JSON_FILE = deps.jsonFile || path.join(deps.baseDir, 'data', 'jotter.json');
  const BAK_DIR = deps.backupDir || path.join(deps.baseDir, '工作流', '备份', 'jot');

  function backupOnce(srcFile, prefix) {
    try {
      if (!fs.existsSync(srcFile)) return;
      fs.mkdirSync(BAK_DIR, { recursive: true });
      const day = stamp().slice(0, 5);
      const bak = path.join(BAK_DIR, prefix + '.' + new Date().getFullYear() + '-' + day + '.bak');
      if (!fs.existsSync(bak)) fs.copyFileSync(srcFile, bak);
    } catch (e) { /* 备份失败不挡写入 */ }
  }

  function saveStore(store) {
    backupOnce(JSON_FILE, 'jotter.json');
    backupOnce(FILE, '00用户随手记');
    atomicWrite(JSON_FILE, JSON.stringify(store, null, 2) + '\n');
    atomicWrite(FILE, renderActiveText(store));
    atomicWrite(ARCH_FILE, renderArchiveText(store));
  }

  function loadStore() {
    if (fs.existsSync(JSON_FILE)) {
      try {
        const raw = JSON.parse(fs.readFileSync(JSON_FILE, 'utf8'));
        if (raw && Array.isArray(raw.items)) return raw;
      } catch (e) { /* JSON 损坏时回退重迁 */ }
    }
    const mainRaw = fs.existsSync(FILE) ? fs.readFileSync(FILE, 'utf8') : '';
    const archRaw = fs.existsSync(ARCH_FILE) ? fs.readFileSync(ARCH_FILE, 'utf8') : '';
    const migrated = migrateFromText(mainRaw, archRaw);
    saveStore(migrated);
    return migrated;
  }

  app.get('/admin/jotter', { preHandler: basicAuth }, async (req, reply) => {
    try { reply.send(Object.assign({ ok: true, pris: PRIS }, viewStore(loadStore()))); }
    catch (err) { reply.code(500).send({ ok: false, msg: err.message }); }
  });

  app.post('/admin/jotter/add', { preHandler: basicAuth }, async (req, reply) => {
    try {
      const b = (req.body && typeof req.body === 'object') ? req.body : {};
      const text = cleanText(b.text);
      if (!text) return reply.code(400).send({ ok: false, msg: '写点什么再加' });
      const pri = normPri(b.pri, PRIS[0]);
      const store = loadStore();
      const nowIso = new Date().toISOString();
      const id = 'j_' + crypto.randomBytes(5).toString('hex');
      store.items.push({ id, pri, text, done: false, doneAt: '', createdAt: nowIso, updatedAt: nowIso });
      saveStore(store);
      reply.send(Object.assign({ ok: true, added: id }, viewStore(store)));
    } catch (err) { reply.code(500).send({ ok: false, msg: err.message }); }
  });

  app.post('/admin/jotter/edit', { preHandler: basicAuth }, async (req, reply) => {
    try {
      const b = (req.body && typeof req.body === 'object') ? req.body : {};
      const id = String(b.id || '');
      const store = loadStore();
      const it = store.items.find(x => x && x.id === id);
      if (!it) return reply.code(404).send({ ok: false, msg: '这条找不到了，刷新看看' });
      if (b.text != null) {
        const text = cleanText(b.text);
        if (!text) return reply.code(400).send({ ok: false, msg: '写点什么再保存' });
        it.text = text;
      }
      if (b.pri != null) it.pri = normPri(b.pri, it.pri);
      it.updatedAt = new Date().toISOString();
      saveStore(store);
      reply.send(Object.assign({ ok: true, edited: it.id }, viewStore(store)));
    } catch (err) { reply.code(500).send({ ok: false, msg: err.message }); }
  });

  app.post('/admin/jotter/delete', { preHandler: basicAuth }, async (req, reply) => {
    try {
      const b = (req.body && typeof req.body === 'object') ? req.body : {};
      const id = String(b.id || '');
      const store = loadStore();
      const idx = store.items.findIndex(x => x && x.id === id);
      if (idx < 0) return reply.code(404).send({ ok: false, msg: '这条找不到了，刷新看看' });
      store.items.splice(idx, 1);
      saveStore(store);
      reply.send(Object.assign({ ok: true }, viewStore(store)));
    } catch (err) { reply.code(500).send({ ok: false, msg: err.message }); }
  });

  app.post('/admin/jotter/toggle', { preHandler: basicAuth }, async (req, reply) => {
    try {
      const b = (req.body && typeof req.body === 'object') ? req.body : {};
      const id = String(b.id || '');
      const store = loadStore();
      const idx = store.items.findIndex(x => x && x.id === id);
      if (idx < 0) return reply.code(404).send({ ok: false, msg: '这条找不到了，刷新看看' });
      const it = store.items[idx];
      const to = typeof b.done === 'boolean' ? b.done : !it.done;
      it.done = to;
      it.doneAt = to ? stamp(new Date()) : '';
      it.updatedAt = new Date().toISOString();
      // 划掉或撤回时挪到对应状态末尾，保持时间顺序自然
      store.items.splice(idx, 1);
      store.items.push(it);
      saveStore(store);
      reply.send(Object.assign({ ok: true }, viewStore(store)));
    } catch (err) { reply.code(500).send({ ok: false, msg: err.message }); }
  });
};

module.exports.PRIS = PRIS;
module.exports.cleanDoneLine = cleanDoneLine;
module.exports.migrateFromText = migrateFromText;
module.exports.viewStore = viewStore;
module.exports.renderActiveText = renderActiveText;
module.exports.renderArchiveText = renderArchiveText;
