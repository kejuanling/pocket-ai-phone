"use strict";
const path = require("path");

module.exports = function registerAdminEnvCrossRoutes(app, deps) {
  const {
    basicAuth,
    mobileAuth,
    baseDir,
    ctxV2Shadow,
    loadTimeline,
    normalizeContentToText,
    buildContextBlocks,
    readCrossInjectConfig,
    saveCrossInjectConfig,
    readDiaryEntries,
    formatDateTimeInTimeZone,
    TIME_ZONE,
    readEnvValue,
    readEnvValueOrDefault,
    getWakeUpLastHeartbeat,
  } = deps;

  // 2026-10-06 1006-03 恢复：df1b765 误删 /admin/cross-window-inject，前端后台活动「跨窗口注入」卡仍在调用，
  // 原实现自 df1b765^ 恢复。生产恒为 V2：与主聊天同源（assembleInput + buildContextBlocks 实时拼注入内容），
  // Relevant 块依赖当轮用户消息，预览不含；mode 恒为 v2，前端仅用于一行 tip 文案。
  app.get("/admin/cross-window-inject", { preHandler: basicAuth }, async (req, reply) => {
    try {
      const sid = String(req.query && req.query.session_id ? req.query.session_id : "").trim() || "default";
      let v2Text = "";
      try {
        const v2Input = ctxV2Shadow.assembleInput({
          baseDir: baseDir,
          sessionId: sid,
          llmMessages: [],
          loadTimeline: loadTimeline,
          normalizeContentToText: normalizeContentToText,
        });
        const built = buildContextBlocks(v2Input);
        v2Text = (built.blocks || [])
          .filter(function (b) { return b && !b.empty && b.key !== "relevant_memories"; })
          .map(function (b) { return b.content; }).join("\n\n");
      } catch (cx) { console.warn("[cross-inject] V2 预览失败:", cx.message); }
      reply.send({ text: v2Text, session_id: sid, mode: "v2" });
    } catch (err) { reply.code(500).send({ error: err.message }); }
  });
  app.get("/admin/cross-inject/config", { preHandler: basicAuth }, async (req, reply) => {
    try {
      const c = readCrossInjectConfig();
      reply.send({ cross_inject_diary_count: c.cross_inject_diary_count, default_count: 3 });
    } catch (err) { reply.code(500).send({ error: err.message }); }
  });
  app.post("/admin/cross-inject/config", { preHandler: basicAuth }, async (req, reply) => {
    try {
      const c = saveCrossInjectConfig((req.body || {}));
      reply.send({ ok: true, cross_inject_diary_count: c.cross_inject_diary_count });
    } catch (err) { reply.code(500).send({ error: err.message }); }
  });

  // 环境变量获取
  app.get("/admin/env", { preHandler: basicAuth }, async (req, reply) => {
    try {
      const diaryEntries = readDiaryEntries();
      // 2026-10-03：日记改 data/diary.json，字段 id/session/hidden/created_at/content
      const diaryData = diaryEntries.map(e => ({
        id: e.id, session: e.session,
        time: formatDateTimeInTimeZone(new Date(e.created_at), TIME_ZONE),
        content: e.content, hidden: e.hidden
      }));
      reply.send({
        uptime: Math.floor(process.uptime()),
        wakeStatus: getWakeUpLastHeartbeat() ? "在线（上次心跳: " + formatDateTimeInTimeZone(new Date(getWakeUpLastHeartbeat()), TIME_ZONE) + "）" : "离线或未启动",
        apiUrl: readEnvValue("TARGET_API_URL"),
        model: readEnvValue("MODEL_NAME"),
        icon: readEnvValue("CUSTOM_ICON_URL"),
        gatewayKey: !!readEnvValue("GATEWAY_API_KEY"),
        wake: {
          dayWakeAfter: readEnvValueOrDefault("DAY_WAKE_AFTER_MINUTES", "60"),
          nightWakeAfter: readEnvValueOrDefault("NIGHT_WAKE_AFTER_MINUTES", "180"),
          dayCheckInterval: readEnvValueOrDefault("DAY_CHECK_INTERVAL_MINUTES", "60"),
          nightCheckInterval: readEnvValueOrDefault("NIGHT_CHECK_INTERVAL_MINUTES", "180"),
          dayStartHour: readEnvValueOrDefault("WAKE_DAY_START_HOUR", "10"),
          dayEndHour: readEnvValueOrDefault("WAKE_DAY_END_HOUR", "24")
        },
        weather: {
          enabled: readEnvValueOrDefault("WEATHER_ENABLED", "false"),
          locationName: readEnvValue("WEATHER_LOCATION_NAME"),
          lat: readEnvValue("WEATHER_LAT"),
          lon: readEnvValue("WEATHER_LON"),
          units: readEnvValueOrDefault("WEATHER_UNITS", "metric")
        },
        env: {
          // 非敏感字段明文返回；密钥类只回传是否已配置，避免把凭据发给前端（表单留空=保存时保留原值）
          TARGET_API_URL: readEnvValue("TARGET_API_URL"),
          TARGET_API_KEY: "",
          TARGET_API_KEY_SET: Boolean(readEnvValue("TARGET_API_KEY")),
          MODEL_NAME: readEnvValue("MODEL_NAME"),
          BARK_KEY: "",
          BARK_KEY_SET: Boolean(readEnvValue("BARK_KEY")),
          GATEWAY_API_KEY: "",
          GATEWAY_API_KEY_SET: Boolean(readEnvValue("GATEWAY_API_KEY")),
          CUSTOM_ICON_URL: readEnvValue("CUSTOM_ICON_URL"),
          DAY_WAKE_AFTER_MINUTES: readEnvValueOrDefault("DAY_WAKE_AFTER_MINUTES", "60"),
          NIGHT_WAKE_AFTER_MINUTES: readEnvValueOrDefault("NIGHT_WAKE_AFTER_MINUTES", "180"),
          DAY_CHECK_INTERVAL_MINUTES: readEnvValueOrDefault("DAY_CHECK_INTERVAL_MINUTES", "60"),
          NIGHT_CHECK_INTERVAL_MINUTES: readEnvValueOrDefault("NIGHT_CHECK_INTERVAL_MINUTES", "180"),
          WAKE_DAY_START_HOUR: readEnvValueOrDefault("WAKE_DAY_START_HOUR", "10"),
          WAKE_DAY_END_HOUR: readEnvValueOrDefault("WAKE_DAY_END_HOUR", "24"),
          WEATHER_ENABLED: readEnvValueOrDefault("WEATHER_ENABLED", "false"),
          WEATHER_LOCATION_NAME: readEnvValue("WEATHER_LOCATION_NAME"),
          WEATHER_LAT: readEnvValue("WEATHER_LAT"),
          WEATHER_LON: readEnvValue("WEATHER_LON"),
          WEATHER_UNITS: readEnvValueOrDefault("WEATHER_UNITS", "metric"),
          ALLOW_PUBLIC_API: readEnvValueOrDefault("ALLOW_PUBLIC_API", "false"),
          PUSH_PROVIDER: readEnvValueOrDefault("PUSH_PROVIDER", "bark"),
          USER_DISPLAY_NAME: readEnvValue("USER_DISPLAY_NAME"),
          AI_DISPLAY_NAME: readEnvValue("AI_DISPLAY_NAME"),
          DIARY_ENABLED: readEnvValueOrDefault("DIARY_ENABLED", "true"),
          DIARY_DIR: readEnvValueOrDefault("DIARY_DIR", "diary"),
          PORT: readEnvValueOrDefault("PORT", "3000")
        },
        diary: diaryData
      });
    } catch (err) {
      reply.code(500).send({ error: err.message });
    }
  });
  // 注：旧移动端管理台（/admin/mobile、/admin/mobile.css、/admin/mobile.js）已于 2026-12-02 退役清理
};
