'use strict';
// [位置:tests/jotter/test_jotter.js] [随手记 JSON 真源、历史迁移清洗、仅未完成导出与接口单测] [11-28 重构] [注释时间 2026-11-28]
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const J = require('../../routes/jotter');

// 1. 畸形历史行清洗（缺 HH:mm、双层 ~~~~、带 11-28 已完成备注）
const c1 = J.cleanDoneLine('~~那个task的复制目录地址~~ ✅已完成 11-02', true);
assert.strictEqual(c1.done, true);
assert.strictEqual(c1.doneAt, '11-02');
assert.strictEqual(c1.text, '那个task的复制目录地址');

const c2 = J.cleanDoneLine('~~~~工作流页面返回一层又一层~~ ✅已完成 10-29~~ ✅已完成 10-31 23:57', true);
assert.strictEqual(c2.done, true);
assert.strictEqual(c2.text, '工作流页面返回一层又一层');
assert.ok(!c2.text.includes('~~') && !c2.text.includes('已完成'));

const c3 = J.cleanDoneLine('随手记长按加复制。（11-28 已完成：已加复制）', false);
assert.strictEqual(c3.done, true);
assert.strictEqual(c3.doneAt, '11-28');

const c4 = J.cleanDoneLine('普通未完成条目', false);
assert.strictEqual(c4.done, false);
assert.strictEqual(c4.text, '普通未完成条目');

// 2. 真实 00用户随手记 + 归档文件试迁（隔离在内存中，不改盘）
const realMain = fs.readFileSync(path.join(__dirname, '../../工作流/00用户随手记'), 'utf8');
const realArch = fs.readFileSync(path.join(__dirname, '../../工作流/归档/00用户随手记_已完成.md'), 'utf8');
const mig = J.migrateFromText(realMain, realArch);
const mv = J.viewStore(mig);
assert.ok(mv.items.every(x => !x.done && !x.text.includes('✅已完成') && !x.text.startsWith('~~')), '未完成列表不得混入任何已完成或波浪线');
assert.ok(mv.done.every(x => x.done && !x.text.includes('✅已完成') && !x.text.startsWith('~~')), '已完成列表全部清洗干净');
const exported = J.renderActiveText(mig);
assert.ok(!exported.includes('✅已完成') && !exported.includes('~~'), '导出的 00用户随手记 仅含未完成项，AI 阅读天然排除已完成');

// 3. 路由层全链路测试（临时目录隔离）
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jot2-'));
const fMain = path.join(tmp, '00');
const fArch = path.join(tmp, 'arch.md');
const fJson = path.join(tmp, 'jotter.json');
fs.writeFileSync(fMain, '优先级从高到低：☁️🔖🌱🍃\n☁️待做甲\n🔖待做乙（11-28 已完成：ok）\n');
fs.writeFileSync(fArch, '归档说明\n☁️~~历史旧项~~ ✅已完成 11-02\n');

const routes = {};
const app = { get: (p, o, h) => routes['GET ' + p] = h, post: (p, o, h) => routes['POST ' + p] = h };
J(app, { basicAuth: () => {}, baseDir: tmp, file: fMain, archiveFile: fArch, jsonFile: fJson, backupDir: path.join(tmp, 'bak') });
const call = async (k, body) => {
  let out, code = 200;
  await routes[k]({ body }, { send: x => out = x, code: c => ({ send: x => { code = c; out = x; } }) });
  return { code, out };
};

(async () => {
  let r = await call('GET /admin/jotter');
  assert.strictEqual(r.out.items.length, 1);
  assert.strictEqual(r.out.items[0].text, '待做甲');
  assert.strictEqual(r.out.done.length, 2);
  assert.ok(fs.existsSync(fJson), '自动生成 data/jotter.json');
  assert.ok(!fs.readFileSync(fMain, 'utf8').includes('待做乙') && !fs.readFileSync(fMain, 'utf8').includes('历史旧项'), '00 文件只留未完成');

  // 新增
  r = await call('POST /admin/jotter/add', { text: '新条目', pri: '🍃' });
  assert.ok(r.out.ok && r.out.items.length === 2);
  const newId = r.out.added;
  assert.strictEqual((await call('POST /admin/jotter/add', { text: '  ' })).code, 400);

  // 编辑
  r = await call('POST /admin/jotter/edit', { id: newId, text: '改好了', pri: '☁️' });
  assert.ok(r.out.ok && r.out.items.find(x => x.id === newId && x.text === '改好了' && x.pri === '☁️'));
  assert.strictEqual((await call('POST /admin/jotter/edit', { id: 'nope', text: 'x' })).code, 404);

  // 划掉完成 → 从 items 进 done，同时从 00 文本文件移除
  r = await call('POST /admin/jotter/toggle', { id: newId, done: true });
  assert.ok(!r.out.items.find(x => x.id === newId) && r.out.done.find(x => x.id === newId && x.done));
  assert.ok(!fs.readFileSync(fMain, 'utf8').includes('改好了'), '划掉后 00 文本立即移除');

  // 撤回 → 回到 items 并写回 00 文本
  r = await call('POST /admin/jotter/toggle', { id: newId, done: false });
  assert.ok(r.out.items.find(x => x.id === newId && !x.done));
  assert.ok(fs.readFileSync(fMain, 'utf8').includes('☁️改好了'), '撤回后写回 00 文本');

  // 删除
  r = await call('POST /admin/jotter/delete', { id: newId });
  assert.ok(r.out.ok && !r.out.items.find(x => x.id === newId));
  assert.strictEqual((await call('POST /admin/jotter/delete', { id: 'nope' })).code, 404);

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('jotter v2: all ok');
})().catch(e => { console.error(e); process.exit(1); });
