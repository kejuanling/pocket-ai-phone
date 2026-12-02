"use strict";
const fs = require("fs-extra");
const path = require("path");

module.exports = function registerVoiceAdminRoutes(app, deps) {
  const {
    mcpManageAuth,
    baseDir,
    writeJsonFileAtomic,
  } = deps;

  // ---- 语音服务（TTS 文字转语音：豆包 / MiniMax / OpenAI 兼容 / Gemini）----
  const VOICE_CONFIG = path.join(baseDir, "config", "voice-config.json");
  function loadVoiceConfig() {
    let c = {};
    try {
      c = JSON.parse(fs.readFileSync(VOICE_CONFIG, "utf-8"));
      if (!c || typeof c !== "object") c = {};
    } catch (e) { c = {}; }
    return migrateVoiceConfig(c);
  }
  // 旧版单供应商扁平结构 -> 新版 providers[] 结构（兼容历史配置，迁移一次即稳定）
  /* [位置:server.js·TTS_DEFAULT_MODELS/ttsDefaultModel] [四类语音服务的默认模型表] [11-15：保存语音配置时 tts_model 被一刀切成了 MiniMax 的 speech-2.6-turbo，Gemini 清空模型再保存就存进错名字，之后每次清空保存又写回同一个错值、自己走不出来。默认值收敛成一张表，保存兜底与三条合成分支共用。OpenAI 兼容一类各家模型名不通用（mosi.cn 只认 moss-tts-1.5-flash，OpenAI 官方只认 gpt-4o-mini-tts），按基址域名自动选，认不出用官方通用值] [注释时间 2026-11-15] */
  const TTS_DEFAULT_MODELS = { doubao: "", minimax: "speech-2.8-turbo", openai: "gpt-4o-mini-tts", gemini: "gemini-2.5-flash-preview-tts" };
  /* OpenAI 兼容按基址认服务商：键是域名片段，命中取对应模型（具体的在前） */
  const TTS_OPENAI_MODEL_BY_BASE = [["mosi.cn", "moss-tts-1.5-flash"]];
  function ttsDefaultModel(type, apiBase) {
    const t = String(type || "");
    if (t === "openai") {
      const base = String(apiBase || "").toLowerCase();
      for (let i = 0; i < TTS_OPENAI_MODEL_BY_BASE.length; i++) {
        if (base.indexOf(TTS_OPENAI_MODEL_BY_BASE[i][0]) >= 0) return TTS_OPENAI_MODEL_BY_BASE[i][1];
      }
      return TTS_DEFAULT_MODELS.openai;
    }
    return Object.prototype.hasOwnProperty.call(TTS_DEFAULT_MODELS, t) ? TTS_DEFAULT_MODELS[t] : "";
  }
  function migrateVoiceConfig(c) {
    if (c && Array.isArray(c.providers) && c.providers.length) return c;
    const v = c || {};
    const prov = {
      id: "vp_doubao",
      type: "doubao",
      name: v.name || "豆包",
      enabled: v.enabled !== false,
      api_key: v.api_key || "",
      api_base: v.api_base || "https://openspeech.bytedance.com/api/v3/plan/tts/unidirectional",
      resource_id: v.resource_id || "seed-tts-2.0",
      asr_resource_id: v.asr_resource_id || "volc.seedasr.sauc.duration",
      sample_rate: Number(v.sample_rate || 24000),
      audio_format: v.audio_format || "mp3",
      speed: Number(v.speed != null ? v.speed : 0),
      active_voice: v.speaker || v.voice_id || "",
      voices: Array.isArray(v.speakers) && v.speakers.length ? v.speakers.map(function (s) {
        return (typeof s === "string") ? { value: s, label: s } : s;
      }) : []
    };
    // 若旧配置明显是 MiniMax（api_base 指向 minimaxi 且无豆包 resource_id），转成 minimax 类型
    if (prov.api_base && /minimaxi\.com/i.test(prov.api_base) && !v.resource_id) {
      prov.type = "minimax";
      prov.tts_model = v.tts_model || ttsDefaultModel("minimax", prov.api_base);
      prov.emotion = v.emotion || "calm";
      prov.vol = Number(v.vol != null ? v.vol : 1.0);
      prov.pitch = Number(v.pitch != null ? v.pitch : 0);
      prov.bitrate = Number(v.bitrate || 128000);
      prov.channels = Number(v.channels || 1);
      prov.sample_rate = Number(v.sample_rate || 32000);
    }
    return { enabled: v.enabled !== false, active_provider: v.active_provider || prov.id, providers: [prov] };
  }
  function saveVoiceConfig(cfg) { writeJsonFileAtomic(VOICE_CONFIG, cfg); }
  // 取当前生效的语音供应商（活动且启用 -> 否则首个启用 -> 否则首个）
  function resolveActiveVoiceProvider(cfg) {
    const ps = (cfg && Array.isArray(cfg.providers)) ? cfg.providers : [];
    let active = ps.find(function (p) { return p.id === cfg.active_provider && p.enabled !== false; });
    if (!active) active = ps.find(function (p) { return p.enabled !== false; });
    return active || (ps[0] || null);
  }

  app.get("/admin/voice-config", { preHandler: mcpManageAuth }, async (req, reply) => {
    try {
      // 批注 2026-09-13（审查 S1）：api_key 不回明文，只回 api_key_set 布尔；PUT 端空值按 id 保留旧值。
      const cfg = loadVoiceConfig();
      if (Array.isArray(cfg.providers)) {
        cfg.providers = cfg.providers.map(function (p) {
          if (!p || typeof p !== "object") return p;
          const has = !!(p.api_key && String(p.api_key).trim());
          return Object.assign({}, p, { api_key: "", api_key_set: has });
        });
      }
      if (cfg.asr_api_key) { cfg.asr_api_key_set = true; delete cfg.asr_api_key; }
      reply.send({ ok: true, config: cfg });
    }
    catch (err) { reply.code(500).send({ error: err.message }); }
  });

  app.put("/admin/voice-config", { preHandler: mcpManageAuth }, async (req, reply) => {
    try {
      const b = req.body || {};
      // 批注 2026-09-13（审查 S1）：GET 已不回明文 api_key，客户端回传空值视为「未改动」，
      // 按 id 从旧配置恢复，避免脱敏回写抹掉真实凭据。
      const prevCfg = loadVoiceConfig();
      const prevProviders = Array.isArray(prevCfg.providers) ? prevCfg.providers : [];
      const clean = {
        enabled: b.enabled !== false,
        active_provider: String(b.active_provider || ""),
        providers: Array.isArray(b.providers) ? b.providers.map(function (p) {
          const pid = String(p.id || "");
          const old = prevProviders.find(function (x) { return x && String(x.id || "") === pid; });
          let apiKey = String(p.api_key || "").trim();
          if (!apiKey && old && old.api_key) apiKey = String(old.api_key);
          const _vtype = (p.type === "minimax" || p.type === "openai" || p.type === "gemini") ? p.type : "doubao";
          const item = {
            id: String(p.id || ("vp_" + Date.now().toString(36) + Math.floor(Math.random() * 1e4).toString(36))),
            type: _vtype,
            name: String(p.name || (p.type === "minimax" ? "MiniMax" : (p.type === "openai" ? "OpenAI 兼容" : (p.type === "gemini" ? "Gemini" : "豆包")))),
            enabled: p.enabled !== false,
            api_key: apiKey,
            api_base: String(p.api_base || ""),
            resource_id: String(p.resource_id || "seed-tts-2.0"),
            asr_resource_id: String(p.asr_resource_id || "volc.seedasr.sauc.duration"),
            sample_rate: Number(p.sample_rate || 24000),
            audio_format: String(p.audio_format || "mp3"),
            speed: Number(p.speed != null ? p.speed : 0),
            active_voice: String(p.active_voice || ""),
            voices: Array.isArray(p.voices) ? p.voices.map(function (v) {
              return { value: String(v.value || ""), label: String(v.label || v.value || "") };
            }) : [],
            tts_model: String(p.tts_model || ttsDefaultModel(_vtype, p.api_base)),
            style_prompt: String(p.style_prompt || ""),
            emotion: String(p.emotion || "calm"),
            vol: Number(p.vol != null ? p.vol : 1.0),
            pitch: Number(p.pitch != null ? p.pitch : 0),
            bitrate: Number(p.bitrate || 128000),
            channels: Number(p.channels || 1)
          };
          if (Array.isArray(p.pronunciation_tone)) item.pronunciation_tone = p.pronunciation_tone;
          else if (old && Array.isArray(old.pronunciation_tone)) item.pronunciation_tone = old.pronunciation_tone;
          return item;
        }) : []
      };
      if (!clean.active_provider && clean.providers.length) clean.active_provider = clean.providers[0].id;
      // 保留独立的 ASR 配置字段（前端只回传 providers，复用上方 prevCfg 避免重复读盘）
      if (!clean.asr_api_key && prevCfg.asr_api_key) clean.asr_api_key = prevCfg.asr_api_key;
      if (!clean.asr_resource_id && prevCfg.asr_resource_id) clean.asr_resource_id = prevCfg.asr_resource_id;
      saveVoiceConfig(clean);
      reply.send({ ok: true });
    } catch (err) { reply.code(500).send({ error: err.message }); }
  });

  // 裸 PCM（s16le 单声道）包 44 字节 WAV 头：Gemini TTS 只回裸流，包成 WAV 前端 data:audio/wav 才能直接播
  function pcmToWav(pcm, sampleRate) {
    const h = Buffer.alloc(44);
    h.write("RIFF", 0); h.writeUInt32LE(36 + pcm.length, 4); h.write("WAVE", 8);
    h.write("fmt ", 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
    h.writeUInt32LE(sampleRate, 24); h.writeUInt32LE(sampleRate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
    h.write("data", 36); h.writeUInt32LE(pcm.length, 40);
    return Buffer.concat([h, pcm]);
  }
  // Gemini TTS 出海：官方域名国内直连不通（2026-11-13 实测 12s 超时），同 lib/oauth-login.js 口径走火种代理（AIRPORT_PROXY）；
  // 用户填的中转等其他地址直连不动。响应拼成 fetch 形状（ok/status/json），与下面 gemini 分支的处理逻辑兼容。
  async function geminiPost(url, headers, bodyStr) {
    if (!/generativelanguage\.googleapis\.com/i.test(url)) return fetch(url, { method: "POST", headers: headers, body: bodyStr });
    await require("../lib/egress-guard").assertOk();
    return new Promise(function (resolve, reject) {
      const u = new (require("url").URL)(url);
      const buf = Buffer.from(bodyStr, "utf8");
      const rq = require("https").request({
        hostname: u.hostname, path: u.pathname + (u.search || ""), method: "POST",
        agent: new (require("https-proxy-agent").HttpsProxyAgent)(require("../lib/egress-guard").proxyUrl()),
        headers: Object.assign({ "content-length": buf.length }, headers)
      }, function (rs) {
        const chunks = [];
        rs.on("data", function (c) { chunks.push(c); });
        rs.on("end", function () {
          const body = Buffer.concat(chunks);
          resolve({
            ok: rs.statusCode >= 200 && rs.statusCode < 300, status: rs.statusCode,
            json: function () { try { return Promise.resolve(JSON.parse(body.toString("utf8"))); } catch (e) { return Promise.reject(e); } }
          });
        });
      });
      rq.setTimeout(30000, function () { rq.destroy(new Error("Gemini TTS 上游超时（30s）")); });
      rq.on("error", reject);
      rq.end(buf);
    });
  }
  // 文字 → 语音（base64 mp3）。前端 POST JSON { text, speaker?, resource_id? }，返回 { ok, audio(base64), format }
  // 供应商四支持：doubao=火山豆包（seed-tts，X-Api-Key）；minimax=t2a_v2；openai=OpenAI 兼容 /audio/speech（Bearer）；gemini=Google generateContent（x-goog-api-key，裸 PCM 包 WAV 返回）。
  app.post("/admin/tts", { preHandler: mcpManageAuth }, async (req, reply) => {
    try {
      const cfg = loadVoiceConfig();
      let p = resolveActiveVoiceProvider(cfg);
      // 试听覆盖：请求带 provider_id 时用指定供应商（编辑表单里试听非当前生效供应商的音色），
      // 找不到或已停用则忽略，回落当前生效。
      const reqPid = String((req.body && req.body.provider_id) || "");
      if (reqPid) {
        const ovP = (Array.isArray(cfg.providers) ? cfg.providers : []).find(function (x) { return x && x.id === reqPid && x.enabled !== false; });
        if (ovP) p = ovP;
      }
      if (!p || !p.api_key) return reply.code(400).send({ error: "未配置语音供应商 API Key" });
      const text = String((req.body && req.body.text) || "").trim();
      if (!text) return reply.code(400).send({ error: "内容为空" });
      const speaker = String((req.body && req.body.speaker) || p.active_voice || "").trim();
      const isDoubao = p.type === "doubao"; // 只按类型判定，避免 MiniMax 带 seed-* 资源ID被误判成豆包

      if (isDoubao) {
        // ---- 火山豆包 语音合成（seed-tts-2.0 / seed-icl-2.0）----
        const url = String(p.api_base || "https://openspeech.bytedance.com/api/v3/tts/unidirectional").replace(/\/$/, "");
        const sampleRate = Number(p.sample_rate || 24000);
        const enc = String(p.audio_format || "mp3");
        const speechRate = Number(p.speed != null ? p.speed : 0);
        const payload = {
          user: { uid: "dylan-heartbeat" },
          req_params: {
            text: text.slice(0, 1500),
            speaker: speaker || "zh_female_vv_uranus_bigtts",
            sample_rate: sampleRate,
            audio_params: { format: enc, speech_rate: speechRate }
          }
        };
        const r = await fetch(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Api-Key": p.api_key,
            "X-Api-Resource-Id": String(p.resource_id || "seed-tts-2.0"),
            "X-Api-Request-Id": (require("crypto").randomUUID ? require("crypto").randomUUID() : String(Date.now()))
          },
          body: JSON.stringify(payload)
        });
        const txt = await r.text();
        // 豆包 seed-tts 返回的是「分块流式」：多个 {"code":0,...,"data":"<base64片段>"} 拼接，最后 {"code":20000000,...,"data":null} 结束。
        // 需把所有 code==0 的 data 片段(base64)按顺序拼接成完整音频。
        let audio = "";
        if (!r.ok) {
          return reply.code(502).send({ error: "豆包TTS失败: HTTP " + r.status + " " + String(txt).slice(0, 200) });
        }
        const dataPat = /\{"code":0,"message":"[^"]*","data":"([^"]*)"\}/g;
        let mm;
        while ((mm = dataPat.exec(txt))) {
          audio += mm[1] || "";
        }
        if (!audio) {
          const errM = /"message":"([^"]*)"/.exec(txt);
          return reply.code(502).send({ error: "豆包TTS失败: " + String((errM && errM[1]) || "无音频返回").slice(0, 200) });
        }
        // audio 已是拼接好的 base64
        reply.send({ ok: true, audio: audio, format: enc || "mp3", sample_rate: sampleRate, extra: null, provider: p.name });
        return;
      }

      // ---- OpenAI 兼容 TTS（如 api.mosi.cn：POST {api_base}，Bearer 鉴权，体 {model,input,voice}，返回音频二进制）----
      if (p.type === "openai") {
        const url = String(p.api_base || "").replace(/\/$/, "");
        if (!/^https?:\/\//.test(url)) return reply.code(400).send({ error: "OpenAI 兼容供应商未配置接口地址（api_base 应为完整 /audio/speech 地址）" });
        const r = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json", "Authorization": "Bearer " + p.api_key },
          body: JSON.stringify({
            model: p.tts_model || ttsDefaultModel("openai", p.api_base),
            input: text.slice(0, 1500),
            voice: speaker,
            response_format: p.audio_format || "mp3"
          })
        });
        if (!r.ok) {
          const errTxt = await r.text();
          return reply.code(502).send({ error: "TTS失败: HTTP " + r.status + " " + String(errTxt).slice(0, 200) });
        }
        const buf = Buffer.from(await r.arrayBuffer());
        if (!buf.length) return reply.code(502).send({ error: "TTS 失败: 无音频返回" });
        reply.send({ ok: true, audio: buf.toString("base64"), format: p.audio_format || "mp3", sample_rate: p.sample_rate || 24000, extra: null, provider: p.name });
        return;
      }

      // ---- Gemini TTS（Google 官方 generateContent + responseModalities=AUDIO；2026-11-13）----
      // preview 模型偶发回文字而非音频（官方文档明确）：ok-但-无音频 / 5xx 时自动重试一次；401/400 类配置错不重试直接报。
      if (p.type === "gemini") {
        const base = String(p.api_base || "https://generativelanguage.googleapis.com/v1beta").replace(/\/$/, "");
        const model = p.tts_model || ttsDefaultModel("gemini", p.api_base);
        // 语气指令（可选）：Gemini 特色，非空时前缀到文本前让它照着念；空则原样念
        const style = String(p.style_prompt || "").trim();
        const sayText = (style ? style + "：" : "") + text;
        const payload = {
          contents: [{ parts: [{ text: sayText.slice(0, 1500) }] }],
          generationConfig: {
            responseModalities: ["AUDIO"],
            speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: speaker || "Kore" } } }
          }
        };
        async function geminiOnce() {
          return geminiPost(base + "/models/" + model + ":generateContent", {
            "Content-Type": "application/json", "x-goog-api-key": p.api_key
          }, JSON.stringify(payload));
        }
        function pickPart(rj) {
          const parts = rj && rj.candidates && rj.candidates[0] && rj.candidates[0].content && rj.candidates[0].content.parts;
          return Array.isArray(parts) ? parts.find(function (x) { return x && x.inlineData && x.inlineData.data; }) : null;
        }
        let r = await geminiOnce();
        let j = null;
        try { j = await r.json(); } catch (e) { j = null; }
        let part = pickPart(j);
        if (!part && (r.ok || r.status >= 500)) {
          r = await geminiOnce();
          try { j = await r.json(); } catch (e) { j = null; }
          part = pickPart(j);
        }
        if (!part) {
          const msg = (j && j.error && j.error.message) || ("HTTP " + r.status);
          return reply.code(502).send({ error: "Gemini TTS失败: " + String(msg).slice(0, 200) });
        }
        const rm = /rate=(\d+)/.exec(String((part.inlineData && part.inlineData.mimeType) || ""));
        const rate = rm ? Number(rm[1]) : 24000;
        // 返回裸 PCM：包 WAV 头再回（format=wav），试听 / 语音气泡 / 长按朗读三处播放链零改动
        const wav = pcmToWav(Buffer.from(part.inlineData.data, "base64"), rate);
        reply.send({ ok: true, audio: wav.toString("base64"), format: "wav", sample_rate: rate, extra: null, provider: p.name });
        return;
      }

      // ---- MiniMax t2a_v2 ----
      const payload = {
        model: p.tts_model || ttsDefaultModel("minimax", p.api_base),
        text: text.slice(0, 1200),
        stream: false,
        voice_setting: {
          voice_id: speaker || "ttv-voice-2026070919184726-re9oBNKY",
          speed: p.speed != null ? p.speed : 0.8,
          vol: p.vol != null ? p.vol : 1.0,
          pitch: p.pitch != null ? p.pitch : 0
          // 不带 emotion：用户实测该情感参数效果假，情绪走文本内标记
        },
        audio_setting: {
          format: p.audio_format || "mp3",
          sample_rate: p.sample_rate || 32000,
          bitrate: p.bitrate || 128000,
          channel: p.channels != null ? p.channels : 1
        },
        pronunciation_dict: { tone: Array.isArray(p.pronunciation_tone) ? p.pronunciation_tone : [] },
        subtitle_enable: false
      };
      const base = (p.api_base || "https://api.minimaxi.com/v1").replace(/\/$/, "");
      const r = await fetch(base + "/t2a_v2", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": "Bearer " + p.api_key },
        body: JSON.stringify(payload)
      });
      const j = await r.json();
      let audio = (j && j.data && j.data.audio) || "";
      if (!audio) return reply.code(502).send({ error: "TTS 失败: " + ((j && j.base_resp && j.base_resp.status_msg) || "unknown") });
      if (/^[0-9a-fA-F]+$/.test(audio) && audio.length % 2 === 0) {
        try { audio = Buffer.from(audio, "hex").toString("base64"); } catch (e) { /* client/stream cleanup */ }
      }
      reply.send({ ok: true, audio: audio, format: p.audio_format || "mp3", sample_rate: p.sample_rate || 32000, extra: (j && j.data && j.data.extra_info) || null, provider: p.name });
    } catch (err) { reply.code(500).send({ error: err.message }); }
  });

  // 文字 → 语音已在上方；这里是 语音 → 文字（统一走千问 Omni，见 lib/voice-msg）
  app.post("/admin/asr", { preHandler: mcpManageAuth }, async (req, reply) => {
    // 2026-10-23 豆包识别下线：统一走千问 Omni（用途 voice_desc），旧调用方接口不变
    try {
      const b64 = String((req.body && (req.body.audio || req.body.data)) || "").trim();
      if (!b64) return reply.code(400).send({ error: "缺少音频数据" });
      const text = await require("../lib/voice-msg").describe(b64, "plain");
      reply.send({ ok: true, text: text || "" });
    } catch (err) { reply.code(500).send({ error: err.message }); }
  });
};
