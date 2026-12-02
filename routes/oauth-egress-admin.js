"use strict";

module.exports = function registerOauthEgressAdminRoutes(app, deps) {
  const {
    basicAuth,
    mcpManageAuth,
    isAgyCliConfigured,
    readSendAllowlist,
  } = deps;

  // 1021：Gemini / ChatGPT 的 OAuth 登录（前端点一下就出授权链接，粘贴回调链接自动解析）。
  // 令牌只存服务端 /root/oauth/<provider>.json，前端永远拿不到。
  app.get("/admin/oauth/:provider/start", { preHandler: basicAuth }, async (req, reply) => {
    try {
      const _p = String(req.params.provider);
      if (_p === "antigravity" && isAgyCliConfigured()) {
        const r = await require("../lib/agy-cli-bridge").startLogin();
        return reply.send({ ok: true, auth_url: r.authUrl, redirect_uri: r.redirectUri, label: r.label });
      }
      const r = require("../lib/oauth-login").start(_p, {
        account: String((req.query && req.query.account) || "default"),
      });
      reply.send({ ok: true, auth_url: r.authUrl, redirect_uri: r.redirectUri, label: r.label });
    } catch (err) {
      reply.code(400).send({ error: err.message });
    }
  });

  app.post("/admin/oauth/:provider/exchange", { preHandler: basicAuth }, async (req, reply) => {
    try {
      const _p = String(req.params.provider);
      const url = String((req.body && (req.body.url || req.body.code)) || "").trim();
      if (!url) return reply.code(400).send({ error: "缺少回调链接或授权码" });
      if (_p === "antigravity" && isAgyCliConfigured()) {
        const r = await require("../lib/agy-cli-bridge").finishLogin(url);
        return reply.send({ ok: true, status: r });
      }
      const r = await require("../lib/oauth-login").exchange(_p, url, {
        account: String((req.body && req.body.account) || "default"),
      });
      reply.send({ ok: true, status: r });
    } catch (err) {
      reply.code(400).send({ error: err.message });
    }
  });

  app.get("/admin/oauth/:provider/status", { preHandler: basicAuth }, async (req, reply) => {
    try {
      const _p = String(req.params.provider);
      if (_p === "antigravity" && isAgyCliConfigured()) {
        const st = require("../lib/agy-cli-bridge").authStatus();
        return reply.send({ ok: true, status: st, accounts: [st] });
      }
      const _pool = require("../lib/oauth-pool");
      const _acct = String((req.query && req.query.account) || "default");
      reply.send({ ok: true, status: _pool.statusOf(_p, _acct), accounts: _pool.list(_p) });
    } catch (err) {
      reply.code(500).send({ error: err.message });
    }
  });

  app.post("/admin/oauth/:provider/logout", { preHandler: basicAuth }, async (req, reply) => {
    try {
      const _p = String(req.params.provider);
      if (_p === "antigravity" && isAgyCliConfigured()) {
        const ok = require("../lib/agy-cli-bridge").logout();
        return reply.send({ ok: ok });
      }
      const ok = require("../lib/oauth-login").logout(_p, {
        account: String((req.body && req.body.account) || "default"),
      });
      reply.send({ ok: ok });
    } catch (err) {
      reply.code(500).send({ error: err.message });
    }
  });

  // 1021：出口线路状态（只读）。前端/我自己排查用，不返回任何凭证。
  app.get("/admin/claude-egress", { preHandler: basicAuth }, async (req, reply) => {
    try {
      const keeper = require("../lib/egress-keeper");
      const guard = require("../lib/egress-guard");
      reply.send({ ok: true, guard: guard.status(), keeper: keeper.status() });
    } catch (err) {
      reply.code(500).send({ error: err.message });
    }
  });

  // 手动触发一次「探测 + 必要重连」，给小手机后台页的按钮用。
  app.post("/admin/claude-egress/check", { preHandler: basicAuth }, async (req, reply) => {
    try {
      const keeper = require("../lib/egress-keeper");
      const guard = require("../lib/egress-guard");
      const r = await keeper.tick();
      reply.send({ ok: true, result: r, guard: guard.status(), keeper: keeper.status() });
    } catch (err) {
      reply.code(500).send({ error: err.message });
    }
  });

  app.get("/admin/client-ip", { preHandler: mcpManageAuth }, async (req, reply) => {
    try {
      const raw = req.ip || req.connection.remoteAddress || "";
      let ip = String(raw).replace(/^::ffff:/i, "");
      const isLocalPeer = ip === "127.0.0.1" || ip === "::1" || ip === "localhost" || /^(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.)/.test(ip);
      if (isLocalPeer) {
        const real = String(req.headers["x-real-ip"] || "").trim();
        if (real) ip = String(real).replace(/^::ffff:/i, "");
      }
      const allow = readSendAllowlist();
      reply.send({ ok: true, ip: ip, allowlist: allow, allowed: !allow.length || require("../lib/ip-allow").isAllowed(ip, allow) });
    } catch (err) {
      reply.code(500).send({ error: err.message });
    }
  });
};
