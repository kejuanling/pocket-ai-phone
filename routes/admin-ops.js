'use strict';
/* [位置:routes/admin-ops.js] [运维杂项管理路由] [从 server.js 批 6a 拆出的 3 条路由：/admin/restart、/admin/alerts、/admin/backup/status] [注释时间 2026-12-01] */
const fs = require('fs-extra');
const path = require('path');

module.exports = function (app, deps) {
  const {
    basicAuth,
    baseDir,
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
  } = deps;

  // 管理页一键重启
  app.post("/admin/restart", { preHandler: basicAuth }, async (req, reply) => {
    const restartCommand = readRestartCommand();
    reply.send({ success: true, output: `重启指令已发送：${restartCommand}` });

    const ALLOWED_RESTART_DIRS = [baseDir];
    const ALLOWED_RESTART_CMDS = ["pm2 restart ", "pm2 reload ", "systemctl restart ", "service restart ", "supervisorctl restart "];
    const trimmedCmd = String(restartCommand || "").trim();
    const cdMatch = trimmedCmd.match(/^cd\s+([^\s&]+)\s*&&\s*(.+)$/);
    if (cdMatch) {
      const dir = cdMatch[1];
      const rest = cdMatch[2].trim();
      if (!ALLOWED_RESTART_DIRS.includes(dir) || !ALLOWED_RESTART_CMDS.some(prefix => rest.startsWith(prefix))) {
        console.error("重启命令不在白名单内，已拒绝:", trimmedCmd);
        return;
      }
    } else if (!ALLOWED_RESTART_CMDS.some(prefix => trimmedCmd.startsWith(prefix))) {
      console.error("重启命令不在白名单内，已拒绝:", trimmedCmd);
      return;
    }
    const execPart = (cdMatch ? cdMatch[2] : trimmedCmd).replace(/2>&1/g, "");
    if (/[;&|`]|\$\(/.test(execPart)) {
      console.error("重启命令含拼接/管道等非法片段，已拒绝:", trimmedCmd);
      return;
    }
    const { spawn } = require("child_process");
    const child = spawn("sh", ["-c", trimmedCmd], { cwd: baseDir });
    let out = "", errOut = "";
    child.stdout.on("data", d => out += d);
    child.stderr.on("data", d => errOut += d);
    child.on("close", code => {
      if (code !== 0) console.error("重启失败:", errOut || String(code));
      else console.log("服务已重启:", out);
    });
  });

  // 后台提醒数据源：网易云 Cookie / 会话上下文达提醒上限 / 日志哨兵 / 上游 402 / 服务状态
  app.get("/admin/alerts", { preHandler: basicAuth }, async (req, reply) => {
    const alerts = [];
    try {
      const session = readNeteaseSession();
      if (session && session.musicU) {
        const cookieHeader = "MUSIC_U=" + session.musicU + (session.csrf ? "; __csrf=" + session.csrf : "");
        const account = await fetchNeteaseAccount(cookieHeader);
        if (!account || !account.nickname) {
          alerts.push({ type: "netease", level: "warn", title: "网易云 Cookie 失效", desc: "登录会话已失效，需重新设置 MUSIC_U" });
        }
      }
    } catch (e) { console.warn("[alerts] netease:", e.message); }
    const sessNames = {};
    try { Object.assign(sessNames, readJsonFileSafe(SESSION_NAMES_FILE, {})); } catch (e) { console.warn('[routes/admin-ops.js:alerts] optional read failed:', e.message || e); }
    try {
      const limit = Number(contextCompactor.loadConfig().ctx_limit_alert_tokens) || 0;
      if (limit) {
        const files = [];
        try { files.push({ f: "enhanced_messages.json", m: fs.statSync(TIMELINE_FILE).mtimeMs }); } catch (e) { console.warn('[routes/admin-ops.js:alerts] optional read failed:', e.message || e); }
        for (const f of fs.readdirSync(path.join(baseDir, TIMELINE_DIR_NAME))) {
          if (/^enhanced_messages_s_.*\.json$/.test(f)) {
            try { files.push({ f: f, m: fs.statSync(path.join(baseDir, TIMELINE_DIR_NAME, f)).mtimeMs }); } catch (e) { console.warn('[routes/admin-ops.js:alerts] optional read failed:', e.message || e); }
          }
        }
        files.sort(function (a, b) { return b.m - a.m; });
        const recent = files.slice(0, 9);
        for (const { f } of recent) {
          try {
            const tl = JSON.parse(fs.readFileSync(path.join(baseDir, TIMELINE_DIR_NAME, f), "utf-8"));
            if (!Array.isArray(tl)) continue;
            const actual = latestActualPromptTokens(tl);
            const used = actual != null ? actual : estimateAlertTokens(tl);
            if (used < limit) continue;
            const sid = f === "enhanced_messages.json" ? "default" : f.replace(/^enhanced_messages_/, "").replace(/\.json$/, "");
            alerts.push({ type: "capacity", level: "warn", title: "会话 token 达提醒上限", session_id: sid, session_name: sessNames[sid] || null, token_used: used, token_limit: limit, token_source: actual != null ? "actual" : "estimate", desc: actual != null ? "最近一轮上游实际 prompt_tokens" : "估算（无最近 usage 记录）" });
          } catch (e) { console.error('[routes/admin-ops.js:alerts]', e.message || e); }
        }
      }
    } catch (e) { console.warn("[alerts] capacity:", e.message); }
    try {
      const sentEv = readJsonFileSafe(path.join(baseDir, "data", "sentinel_events.json"), null);
      const evList = sentEv && Array.isArray(sentEv.events) ? sentEv.events : [];
      const cutoff = Date.now() - 24 * 3600 * 1000;
      const fresh = evList.filter(function (ev) { return ev && typeof ev.ts === "number" && ev.ts >= cutoff; });
      fresh.slice(-10).forEach(function (ev) {
        const d = new Date(ev.ts);
        const when = (d.getMonth() + 1) + "月" + d.getDate() + "日 " + String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
        alerts.push({ type: "sentinel", level: "warn", title: ev.title || "哨兵事件", desc: when + " · " + (ev.body || "") });
      });
    } catch (e) { console.warn("[alerts] sentinel:", e.message); }
    try {
      const ua = upstreamAlert.snapshot();
      if (ua.last402At && (Date.now() - ua.last402At) < 24 * 3600 * 1000) {
        const d = new Date(ua.last402At);
        const when = (d.getMonth() + 1) + "月" + d.getDate() + "日 " + String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
        alerts.push({ type: "balance", level: "warn", title: "上游模型余额不足", desc: when + " · " + (ua.lastModel || "模型未知") + "（24h 内累计 " + (ua.count || 0) + " 次 402）" });
      }
    } catch (e) { console.warn("[alerts] balance:", e.message); }
    const services = [];
    try {
      const systemdSvcs = MANAGED_SERVICES.filter(function (s) { return s.type === "systemd"; });
      const [pm2Res, ssRes, ...enabledRes] = await Promise.all([
        runShellAsync("pm2 jlist"),
        runShellAsync("ss -ltn 2>/dev/null"),
        ...systemdSvcs.map(function (s) { return runShellAsync("systemctl is-enabled " + s.name + " 2>/dev/null"); })
      ]);
      const pm2ByName = {};
      try { JSON.parse(pm2Res.output || "[]").forEach(function (a) { pm2ByName[a.name] = a.pm2_env && a.pm2_env.status; }); } catch (e) { console.error("[alerts] pm2 jlist 解析失败:", e.message || e); }
      const ports = new Set();
      const mm = String(ssRes.output || "").match(/:(\d{2,5})\s/g) || [];
      mm.forEach(function (s) { ports.add(s.replace(/[:\s]/g, "")); });
      const existIdx = [];
      systemdSvcs.forEach(function (s, i) {
        const en = String((enabledRes[i] && enabledRes[i].output) || "").trim();
        if (en === "enabled" || en === "disabled") existIdx.push(i);
      });
      const activeRes = await Promise.all(existIdx.map(function (i) {
        return runShellAsync("systemctl is-active " + systemdSvcs[i].name);
      }));
      const statusBySvc = {};
      existIdx.forEach(function (i, k) {
        statusBySvc[systemdSvcs[i].name] = String((activeRes[k] && activeRes[k].output) || "").trim() || "unknown";
      });
      for (const svc of MANAGED_SERVICES) {
        let ok = true, status = "unknown";
        if (svc.type === "pm2") {
          if (!(svc.name in pm2ByName)) continue;
          status = pm2ByName[svc.name] || "unknown";
          ok = status === "online";
        } else if (svc.type === "port") {
          status = ports.has(String(svc.port)) ? "running" : "stopped";
          ok = status === "running";
        } else if (svc.type === "systemd") {
          if (!(svc.name in statusBySvc)) continue;
          status = statusBySvc[svc.name];
          ok = status === "active";
        }
        services.push({ name: svc.name, label: svc.label || svc.name, status: status, ok: ok });
      }
    } catch (e) { console.warn("[alerts] services:", e.message); }
    reply.send({ ok: true, alerts: alerts, services: services, ts: Date.now() });
  });

  // 备份状态
  app.get("/admin/backup/status", { preHandler: basicAuth }, async (req, reply) => {
    try {
      const dir = path.join(baseDir, "important-chat-system-backup");
      let files = [];
      try {
        files = fs.readdirSync(dir)
          .filter(function (f) { return /^ops_\d{8}_\d{6}\.tar\.gz$/.test(f); })
          .map(function (f) {
            const st = fs.statSync(path.join(dir, f));
            return { file: f, ymd: f.slice(4, 12), mtime: st.mtimeMs, size: st.size };
          })
          .sort(function (a, b) { return b.mtime - a.mtime; });
      } catch (e) { console.warn("[backup-status] scan:", e.message); }
      const latest = files[0] || null;
      let stale_days = null;
      if (latest) {
        const y = Number(latest.ymd.slice(0, 4)), mo = Number(latest.ymd.slice(4, 6)) - 1, d = Number(latest.ymd.slice(6, 8));
        const d1 = new Date(y, mo, d); d1.setHours(0, 0, 0, 0);
        const now = new Date(); now.setHours(0, 0, 0, 0);
        stale_days = Math.round((now - d1) / 86400000);
      }
      const nowd = new Date();
      const today = "" + nowd.getFullYear() + String(nowd.getMonth() + 1).padStart(2, "0") + String(nowd.getDate()).padStart(2, "0");
      reply.send({ ok: true, latest: latest, count: files.length, stale_days: stale_days, today: today, is_today: latest ? latest.ymd === today : false });
    } catch (e) { reply.send({ ok: false, error: e.message }); }
  });
};
