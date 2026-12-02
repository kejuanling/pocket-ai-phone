"use strict";

module.exports = function registerAdminServicesRoutes(app, deps) {
  const {
    basicAuth,
    MANAGED_SERVICES,
    runShellAsync,
    baseDir,
  } = deps;

  // 2026-10-29 修复（审查 P1）：serviceStatus / serviceControl 由同步 execSync 改为异步。
  // 原实现每个动作要**串行**跑多条 shell（执行动作 + 再查一次状态确认），单条最长 20s，
  // 期间整个 gateway 进程冻结——聊天、SSE 流、上游转发全部停摆。这一族接口就是管理台「服务」面板，
  // `restart nginx` 这类操作卡住时能冻结全站 20~40s。
  // 改用 runShellAsync 后逐条行为等价，只是不再阻塞事件循环。
  // ⚠ 调用方必须 await serviceControl(...)：漏掉会拿到 Promise 对象而不是结果。
  async function serviceStatus(svc) {
    if (svc.type === "systemd") {
      const r = await runShellAsync("systemctl is-active " + svc.name);
      return r.output || "unknown";
    }
    if (svc.type === "pm2") {
      const r = await runShellAsync("pm2 jlist");
      try {
        const list = JSON.parse(r.output || "[]");
        const app = list.find(function (a) { return a.name === svc.name; });
        if (!app) return "stopped";
        return app.pm2_env && app.pm2_env.status || "unknown";
      } catch (e) { return "unknown"; }
    }
    if (svc.type === "port") {
      const r = await runShellAsync("ss -ltn 2>/dev/null | grep -c ':" + svc.port + " ' || true");
      return Number(r.output || 0) > 0 ? "running" : "stopped";
    }
    return "unknown";
  }

  async function serviceControl(svc, action) {
    if (action === "status") return { ok: true, status: await serviceStatus(svc) };
    if (svc.type === "systemd") {
      const r = await runShellAsync("systemctl " + action + " " + svc.name);
      return { ok: r.ok, status: await serviceStatus(svc), output: r.output };
    }
    if (svc.type === "pm2") {
      if (action === "restart") {
        const r = await runShellAsync("pm2 restart " + svc.name + " --update-env");
        return { ok: r.ok, status: await serviceStatus(svc), output: r.output };
      }
      if (action === "start" || action === "stop") {
        const r = await runShellAsync("pm2 " + action + " " + svc.name);
        return { ok: r.ok, status: await serviceStatus(svc), output: r.output };
      }
      return { ok: false, error: "不支持的操作" };
    }
    if (svc.type === "port") {
      if (action === "start") {
        if ((await serviceStatus(svc)) === "running") return { ok: true, status: "running", output: "已在运行" };
        const r = await runShellAsync(svc.cmd + " ; sleep 1; echo started");
        return { ok: r.ok, status: await serviceStatus(svc), output: r.output };
      }
      if (action === "stop") {
        // pattern 首字符转字符类（如 pm2 → [p]m2）：pkill -f 按正则匹配整条命令行时不再命中执行中的 sh -c 自身
        const killPat = "[" + String(svc.pattern).slice(0, 1) + "]" + String(svc.pattern).slice(1);
        await runShellAsync("pkill -f " + killPat + " || true; sleep 1");
        return { ok: true, status: await serviceStatus(svc), output: "已发送停止信号" };
      }
      if (action === "restart") {
        const killPat = "[" + String(svc.pattern).slice(0, 1) + "]" + String(svc.pattern).slice(1);
        await runShellAsync("pkill -f " + killPat + " || true; sleep 1");
        const r = await runShellAsync(svc.cmd + " ; sleep 1; echo restarted");
        return { ok: true, status: await serviceStatus(svc), output: r.output };
      }
      return { ok: false, error: "不支持的操作" };
    }
    return { ok: false, error: "未知服务类型" };
  }

  app.get("/admin/services", { preHandler: basicAuth }, async (req, reply) => {
    try {
      // 并行查状态，直接复用注入的 runShellAsync（返回 { ok, output }，避免重复定义局部 exec 封装）
      const runAsync = (cmd) => runShellAsync(cmd).then((r) => (r && r.output) || "");
      // pm2 型服务只跑一次 jlist，从进程表 JSON 解析状态（pm2 jlist 输出整表，逐条跑太浪费）
      const hasPm2 = MANAGED_SERVICES.some(s => s.type === "pm2");
      const [pm2Raw, ...statuses] = await Promise.all([
        hasPm2 ? runAsync("pm2 jlist") : Promise.resolve("[]"),
        ...MANAGED_SERVICES.map(function (svc) {
          if (svc.type === "systemd") return runAsync("systemctl is-active " + svc.name);
          if (svc.type === "pm2") return Promise.resolve("");
          return runAsync("ss -ltn 2>/dev/null | grep -c ':" + svc.port + " ' || true");
        })
      ]);
      let pm2List = [];
      try { pm2List = JSON.parse(pm2Raw || "[]"); } catch (e) { console.error('[admin-services] pm2 jlist parse failed:', e.message || e); }
      const list = MANAGED_SERVICES.map(function (svc, i) {
        if (svc.type === "pm2") {
          const app = pm2List.find(p => p && p.name === svc.name);
          const status = app ? ((app.pm2_env && app.pm2_env.status) || "unknown") : "stopped";
          return { name: svc.name, label: svc.label, desc: svc.desc || "", type: svc.type, status: status };
        }
        if (svc.type === "port") {
          const n = Number(statuses[i] || 0);
          const status = n > 0 ? "running" : "stopped";
          return { name: svc.name, label: svc.label, desc: svc.desc || "", type: svc.type, status: status };
        }
        return { name: svc.name, label: svc.label, desc: svc.desc || "", type: svc.type, status: statuses[i] || "unknown" };
      });
      reply.send({ services: list });
    } catch (err) {
      console.error("[GET /admin/services] error:", err.message);
      reply.code(500).send({ error: err.message });
    }
  });

  /* [位置:server.js·POST /admin/terminal/exec] [后台页终端控制台命令执行接口] [2026-11-28：后台页服务列表下方新增终端控制台，走登录态鉴权执行 shell 命令（30 秒超时、512KB 输出上限）] [注释时间 2026-11-28] */
  app.post("/admin/terminal/exec", { preHandler: basicAuth }, async (req, reply) => {
    const b = req.body || {};
    const cmd = String(b.command || "").trim();
    if (!cmd) return reply.code(400).send({ error: "command 必填" });
    const cwd = String(b.cwd || "").trim() || baseDir;
    const timeout = Math.min(60000, Math.max(1000, Number(b.timeout_ms) || 30000));
    const t0 = Date.now();
    const { exec } = require("child_process");
    return new Promise((resolve) => {
      exec(cmd, { cwd, timeout, maxBuffer: 512 * 1024, shell: "/bin/bash", env: process.env }, (err, stdout, stderr) => {
        const code = err ? (typeof err.code === "number" ? err.code : 1) : 0;
        reply.send({
          ok: code === 0,
          exit_code: code,
          stdout: String(stdout || ""),
          stderr: String(stderr || (err && !stderr ? err.message : "")),
          duration_ms: Date.now() - t0,
        });
        resolve();
      });
    });
  });

  app.post("/admin/services/:name/:action", { preHandler: basicAuth }, async (req, reply) => {
    try {
      const name = String(req.params.name || "");
      const action = String(req.params.action || "");
      const svc = MANAGED_SERVICES.find(function (s) { return s.name === name; });
      if (!svc) return reply.code(404).send({ error: "未知服务: " + name });
      if (!["start", "stop", "restart", "status"].includes(action)) return reply.code(400).send({ error: "不支持的操作: " + action });
      // 1025：重启/停止的对象是 gateway 自己（本接口就跑在 gateway 里）时，serviceControl 的
      // execSync("pm2 restart gateway") 会先杀死正在处理本请求的进程，response 永远发不出去，
      // 前端必然拿到断连报「网络错误」——而 pm2 实际 1 秒就完成了（04:30 实锤：每次必报失败）。
      // 改为先回包，500ms 后 detached 执行：响应先飞出去，进程随后就义。start/status 不自杀，走原路径。
      if (svc.type === "pm2" && (action === "restart" || action === "stop") && svc.name === String(process.env.name || "")) {
        reply.send({ ok: true, status: action === "restart" ? "restarting" : "stopping", output: "指令已发送（" + svc.name + " " + action + " 中，状态几秒后刷新）" });
        setTimeout(function () {
          try {
            const { spawn } = require("child_process");
            const args = action === "restart" ? ["restart", svc.name, "--update-env"] : ["stop", svc.name];
            const child = spawn("pm2", args, { detached: true, stdio: "ignore" });
            child.unref();
            console.log("[services] 已 detached 执行 pm2 " + args.join(" "));
          } catch (e) { console.error("[services] detached 执行失败:", e.message); }
        }, 500);
        return;
      }
      reply.send(await serviceControl(svc, action));
    } catch (err) {
      console.error("[POST /admin/services] error:", err.message);
      reply.code(500).send({ error: err.message });
    }
  });
};
