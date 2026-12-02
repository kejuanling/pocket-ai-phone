'use strict';
// wake-subs.js（路由）—— 小手机唤醒设置开关、睡眠/位置唤醒设置，以及批 6a 并入的唤醒事件与多闹钟内部接口
const fs = require('fs-extra');
const path = require('path');
const wakeAlarms = require('../lib/wake-alarms');

module.exports = function (app, deps) {
  const { wakeScheduler, wakeEvents, wakeSchedule, parseWakeTarget, formatDateTimeInTimeZone, TIME_ZONE, baseDir } = deps || {};
  const ROOT_DIR = baseDir || path.join(__dirname, '..');
  const subs = () => require('../lib/wake-subs');
  app.get('/v1/wake-subs', async (req, reply) => {
    reply.send({ ok: true, items: subs().settings() });
  });
  // 2026-10-28：手机桌面「距下次唤醒」倒计时读这里（原来解析日志）：{ locked, next:{kind,at,sid,name,...}|null, items:[…] }
  app.get('/v1/wake-next', async (req, reply) => {
    try {
      const sch = deps && deps.wakeScheduler;
      if (!sch || typeof sch.describeNext !== 'function') return reply.send({ ok: false, error: 'scheduler not ready' });
      reply.send(Object.assign({ ok: true }, sch.describeNext()));
    } catch (e) { reply.code(500).send({ ok: false, error: e.message }); }
  });
  // 2026-11-09 睡眠唤醒的全局设置（lib/sleep-wake-config.js）：总开关/沉默多久/用户闹钟作废窗口/追加文字（概率已挪到她自己设的闹钟上）
  //   GET  /v1/sleep-wake → { ok, config }
  //   POST /v1/sleep-wake {enabled?,afterMin?,userAlarmQuietMin?,note?} → 只改传来的字段，返回完整 config
  app.get('/v1/sleep-wake', async (req, reply) => {
    reply.send({ ok: true, config: require('../lib/sleep-wake-config').read() });
  });
  app.post('/v1/sleep-wake', async (req, reply) => {
    try {
      const b = (req.body && typeof req.body === 'object') ? req.body : {};
      const bad = [];
      ['afterMin', 'userAlarmQuietMin'].forEach(function (k) { if (k in b && !Number.isFinite(Number(b[k]))) bad.push(k); });
      if ('enabled' in b && typeof b.enabled !== 'boolean') bad.push('enabled');
      if ('note' in b && typeof b.note !== 'string') bad.push('note');
      if (bad.length) { reply.code(400).send({ ok: false, error: '字段不合法: ' + bad.join('、') }); return; }
      const cfg = require('../lib/sleep-wake-config').write(b);
      try { if (deps && deps.wakeScheduler && deps.wakeScheduler.armTimedWake) deps.wakeScheduler.armTimedWake(); } catch (e) { /* 沉默阈值变了，重挂精确定时器 */ }
      reply.send({ ok: true, config: cfg });
    } catch (e) { reply.code(500).send({ ok: false, error: e.message }); }
  });
  // 2026-11-10 位置唤醒（lib/location-detect.js）：设置页读冷却分钟 + 最近一次的问题说明（读不到/隔太久没比较），只能改冷却
  //   GET  /v1/location-wake → { ok, config:{cooldownMin,maxGapMin}, problem:{msg,at}|null }
  //   POST /v1/location-wake {cooldownMin} → 1~1440 的整数，越界 400
  const LOC_BASE = require('path').join(__dirname, '..');
  app.get('/v1/location-wake', async (req, reply) => {
    const ld = require('../lib/location-detect');
    reply.send({ ok: true, config: ld.readConfig(LOC_BASE), problem: ld.readProblem(LOC_BASE) });
  });
  app.post('/v1/location-wake', async (req, reply) => {
    try {
      const b = (req.body && typeof req.body === 'object') ? req.body : {};
      const n = Number(b.cooldownMin);
      if (!Number.isInteger(n) || n < 1 || n > 1440) { reply.code(400).send({ ok: false, error: 'cooldownMin 要是 1~1440 的整数' }); return; }
      const ld = require('../lib/location-detect');
      reply.send({ ok: true, config: ld.writeConfig(LOC_BASE, { cooldownMin: n }), problem: ld.readProblem(LOC_BASE) });
    } catch (e) { reply.code(500).send({ ok: false, error: e.message }); }
  });
  app.post('/v1/wake-subs/switch', async (req, reply) => {
    const b = req.body || {};
    const r = subs().setSwitch(String(b.key || ''), !!b.on);
    if (!r.ok) reply.code(400);
    reply.send(r);
  });

  /* [位置:routes/wake-subs.js·/internal/wake-event & /internal/wake-alarms/*] [唤醒事件触发与多闹钟 CRUD 内部接口] [批 6a 自 server.js 并入，保持原逻辑与鉴权不变] [注释时间 2026-12-01] */
  app.post("/internal/wake-event", async (req, reply) => {
    const r = wakeEvents.notify(String((req.body && req.body.key) || ""));
    if (r && r.ok === false) reply.code(400);
    reply.send(r);
  });

  app.post("/internal/wake-alarms/set", async (req, reply) => {
    const b = (req.body && typeof req.body === "object") ? req.body : {};
    const sid = String(b.session_id || "").trim();
    if (!sid) { reply.code(400); return reply.send({ ok: false, error: "缺少 session_id" }); }
    const rep = String(b.repeat || "once").trim() || "once";
    const timeStr = String(b.time || "").trim();
    let intervalMin = b.interval_min !== undefined ? b.interval_min : b.intervalMin;
    let at = null;
    if (timeStr) {
      const target = parseWakeTarget(timeStr, TIME_ZONE);
      if (!target) { reply.code(400); return reply.send({ ok: false, error: "time 无法解析（支持 分钟数 / HH:MM / YYYY-MM-DD HH:MM）" }); }
      at = target.at || new Date(Date.now() + target.minutes * 60 * 1000);
      if (rep === "interval" && (intervalMin === undefined || intervalMin === null || intervalMin === "") && target.minutes) {
        intervalMin = target.minutes;
      }
    } else if (rep !== "interval" || !intervalMin) {
      reply.code(400); return reply.send({ ok: false, error: "缺少 time（分钟数 / HH:MM / YYYY-MM-DD HH:MM）" });
    }
    const r = wakeAlarms.setAlarm(sid, {
      at: at ? at.toISOString() : undefined,
      repeat: rep,
      days: b.days,
      intervalMin: intervalMin,
      quietStart: b.quiet_start !== undefined ? b.quiet_start : b.quietStart,
      quietEnd: b.quiet_end !== undefined ? b.quiet_end : b.quietEnd,
      label: b.label
    });
    if (!r.ok) { reply.code(400); return reply.send(r); }
    try { wakeScheduler.armTimedWake(); } catch (e) {}
    const finalAt = new Date(r.alarm.at);
    console.log(`[wake-alarms] ${sid} 设闹钟 ${r.alarm_id}：${formatDateTimeInTimeZone(finalAt, TIME_ZONE)}（${r.alarm.repeat}${b.label ? "，" + b.label : ""}）`);
    reply.send(Object.assign(r, { at_iso: r.alarm.at }));
  });

  app.post("/internal/wake-alarms/update", async (req, reply) => {
    const b = (req.body && typeof req.body === "object") ? req.body : {};
    const sid = String(b.session_id || "").trim();
    const aid = String(b.alarm_id || "").trim();
    if (!sid) { reply.code(400); return reply.send({ ok: false, error: "缺少 session_id" }); }
    if (!aid) { reply.code(400); return reply.send({ ok: false, error: "缺少 alarm_id" }); }
    const patch = { by: "ai" };
    if (b.repeat !== undefined && b.repeat !== "") patch.repeat = String(b.repeat).trim();
    if (b.days !== undefined) patch.days = b.days;
    if (b.interval_min !== undefined) patch.intervalMin = b.interval_min;
    else if (b.intervalMin !== undefined) patch.intervalMin = b.intervalMin;
    if (b.quiet_start !== undefined) patch.quietStart = b.quiet_start;
    else if (b.quietStart !== undefined) patch.quietStart = b.quietStart;
    if (b.quiet_end !== undefined) patch.quietEnd = b.quiet_end;
    else if (b.quietEnd !== undefined) patch.quietEnd = b.quietEnd;
    if (b.label !== undefined) patch.label = b.label;
    const timeStr = String(b.time || "").trim();
    if (timeStr) {
      const target = parseWakeTarget(timeStr, TIME_ZONE);
      if (!target) { reply.code(400); return reply.send({ ok: false, error: "time 无法解析（支持 分钟数 / HH:MM / YYYY-MM-DD HH:MM）" }); }
      const at = target.at || new Date(Date.now() + target.minutes * 60 * 1000);
      patch.at = at.toISOString();
      if (patch.repeat === "interval" && patch.intervalMin === undefined && target.minutes) {
        patch.intervalMin = target.minutes;
      }
    }
    const r = wakeAlarms.updateAlarm(sid, aid, patch);
    if (!r.ok) { reply.code(400); return reply.send(r); }
    try { wakeScheduler.armTimedWake(); } catch (e) {}
    reply.send(Object.assign(r, { alarm_id: r.alarm.id, at_iso: r.alarm.at }));
  });

  app.get("/internal/wake-alarms/list", async (req, reply) => {
    const sid = String((req.query || {}).session_id || "").trim();
    if (!sid) { reply.code(400); return reply.send({ ok: false, error: "缺少 session_id" }); }
    let legacy = null;
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "data", "wake_schedule.json"), "utf-8"));
      const e = raw && raw.sessions && raw.sessions[sid];
      if (e && e.next_wake_at) legacy = { at: e.next_wake_at, keep: !!e.keep, source: "旧 <wake> 标签（单槽）" };
    } catch (err) { /* 没有旧槽就 null */ }
    reply.send({ ok: true, alarms: wakeAlarms.listAlarms(sid), legacy_wake_slot: legacy });
  });

  app.post("/internal/wake-alarms/delete", async (req, reply) => {
    const b = (req.body && typeof req.body === "object") ? req.body : {};
    const r = wakeAlarms.deleteAlarm(String(b.session_id || "").trim(), b.alarm_id);
    if (!r.ok) { reply.code(400); return reply.send(r); }
    try { wakeScheduler.armTimedWake(); } catch (e) {}
    reply.send(r);
  });

  app.post("/internal/wake-alarms/clear", async (req, reply) => {
    const b = (req.body && typeof req.body === "object") ? req.body : {};
    const sid = String(b.session_id || "").trim();
    if (!sid) { reply.code(400); return reply.send({ ok: false, error: "缺少 session_id" }); }
    const r = wakeAlarms.clearAlarms(sid);
    try { wakeSchedule.clearSlot(sid); } catch (e) {}
    try { wakeScheduler.armTimedWake(); } catch (e) {}
    reply.send(r);
  });
};
