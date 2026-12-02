# -*- coding: utf-8 -*-
"""[位置:ai-toolbox/vision_tools.py] [截图 / 看图 / 子智能体：从 yun-mcp-v2 复制进工具集] [11-04：想把 yun 的这几个给聊天里的 AI 用，这样可以关掉 yun 工具；实现照搬 yun-mcp-v2/mcp_server.py 的 screenshot / view_image / subagent，截图 worker 复制成同目录 shot_worker.py（用 mcp_env 的 python 跑，那里装了 playwright）。路径只放行项目目录和 /tmp 下的图片/页面，不给读别的] [11-13：screenshot 支持 local_storage 预置、随图返回页面信息；worker 同步；只回显键名不回显值] [注释时间 2026-11-13]"""

def _project_root():
    import os
    from pathlib import Path
    env = os.environ.get("PROJECT_ROOT", "").strip()
    if env:
        return Path(env)
    here = Path(__file__).resolve().parent
    for cand in [here, *here.parents]:
        if (cand / "package.json").exists():
            return cand
    raise RuntimeError("PROJECT_ROOT not found")
_ROOT = _project_root()
PROJECT_ROOT = str(_ROOT)
import base64, json, os, re, struct, subprocess, tempfile, urllib.parse
from pathlib import Path

HERE = Path(__file__).resolve().parent
SHOT_WORKER = HERE / "shot_worker.py"
SHOT_PY = os.path.join(PROJECT_ROOT, "mcp_env/bin/python3")
IMG_EXTS = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp"}
IMG_RAW_LIMIT = 1_200_000
ROOTS = (PROJECT_ROOT, "/tmp/")
GATEWAY_BASE = "http://127.0.0.1:3000"


def _allowed(path):
    p = os.path.realpath(str(path))
    if not any(p.startswith(r) for r in ROOTS):
        raise ValueError("只能访问项目目录（${PROJECT_ROOT}）或 /tmp 下的文件")
    return Path(p)


def _raw_image(data, mime, note=""):
    # [位置:vision_tools.py·_raw_image] [图片结果可附一行文字] [11-13：截图只回图，AI 分不清日夜两版、不知道截自哪页；text+image 混合 content 由 mcp-service.js _flattenToolResult 消费] [注释时间 2026-11-13]
    content = []
    if note:
        content.append({"type": "text", "text": note})
    content.append({"type": "image", "data": base64.b64encode(data).decode(), "mimeType": mime})
    return {"__mcp_raw_result__": {"content": content}}


def _run_shot_meta(args, timeout):
    # [位置:vision_tools.py·_run_shot_meta] [解析 worker stdout 元数据] [11-13：worker 成功时 stdout 为「OK {json}」，仍以 OK 判定；解析失败静默降级为无文字，兼容旧 worker] [注释时间 2026-11-13]
    out = tempfile.NamedTemporaryFile(prefix="tool_shot_", suffix=".jpg", delete=False)
    out.close()
    args = dict(args, out=out.name)
    try:
        r = subprocess.run([SHOT_PY, str(SHOT_WORKER), json.dumps(args, ensure_ascii=False)],
                           stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True, timeout=timeout)
        if r.returncode != 0 or "OK" not in r.stdout:
            tail = (r.stderr or r.stdout or "").strip().splitlines()[-6:]
            raise RuntimeError("截图失败：" + " | ".join(tail))
        with open(out.name, "rb") as f:
            data = f.read()
        meta = {}
        for line in r.stdout.splitlines():
            if line.startswith("OK "):
                try:
                    meta = json.loads(line[3:].strip())
                except Exception:
                    meta = {}
                break
        return data, meta
    finally:
        try: os.unlink(out.name)
        except OSError: pass


def _run_shot(args, timeout):
    # [位置:vision_tools.py·_run_shot] [view_image 沿用旧出口] [11-13：看图不需要元数据，包装一层避免动它] [注释时间 2026-11-13]
    data, _ = _run_shot_meta(args, timeout)
    return data


def tool_screenshot(args):
    u = str(args.get("url") or "").strip()
    if not u:
        return {"error": "url 必填"}
    if not re.match(r"^(https?|file)://", u):
        u = _allowed(u).as_uri()
    elif u.startswith("file://"):
        _allowed(urllib.parse.unquote(u[7:]))
    width = max(200, min(int(args.get("width") or 390), 1600))
    height = max(200, min(int(args.get("height") or 844), 3000))
    scale = max(1.0, min(float(args.get("scale") or 1.0), 2.0))
    click = args.get("click") or []
    if isinstance(click, str): click = [click]
    ls = args.get("local_storage")
    # [位置:vision_tools.py·tool_screenshot local_storage] [预置页面本地状态并回传页面信息] [11-13：通用注入代替写死的主题开关；值可能含敏感信息，只有键名进上下文；空/超长/类型不对直接拒绝] [注释时间 2026-11-13]
    if ls is not None and not isinstance(ls, dict):
        return {"error": "local_storage 必须是键值对象"}
    ls = {str(k): str(v) for k, v in (ls or {}).items()}
    if len(ls) > 30 or any(len(k) > 200 or len(v) > 8000 for k, v in ls.items()):
        return {"error": "local_storage 最多 30 个键，键长 ≤200、值长 ≤8000"}
    data, meta = _run_shot_meta({"mode": "page", "url": u, "width": width, "height": height, "scale": scale, "dark": bool(args.get("dark")),
                                "wait_ms": max(0, min(int(args.get("wait_ms") or 800), 15000)), "click": click,
                                "selector": str(args.get("selector") or ""), "full_page": bool(args.get("full_page")),
                                "auth": args.get("auth") is not False, "unlock": args.get("unlock") is not False,
                                "local_storage": ls}, timeout=60)
    return _raw_image(data, "image/jpeg", meta.get("note", ""))


def _img_size(p):
    try:
        with open(p, "rb") as f:
            head = f.read(64)
            if head[:8] == b"\x89PNG\r\n\x1a\n":
                return struct.unpack(">II", head[16:24])
            if head[:6] in (b"GIF87a", b"GIF89a"):
                return struct.unpack("<HH", head[6:10])
            if head[:4] == b"RIFF" and head[8:12] == b"WEBP":
                kind = head[12:16]
                if kind == b"VP8X":
                    return (int.from_bytes(head[24:27], "little") + 1, int.from_bytes(head[27:30], "little") + 1)
                if kind == b"VP8L":
                    b = int.from_bytes(head[21:25], "little")
                    return ((b & 0x3FFF) + 1, ((b >> 14) & 0x3FFF) + 1)
                if kind == b"VP8 ":
                    w, h = struct.unpack("<HH", head[26:30])
                    return (w & 0x3FFF, h & 0x3FFF)
                return None
            if head[:2] == b"\xff\xd8":
                f.seek(2)
                while True:
                    b = f.read(1)
                    if not b: return None
                    if b != b"\xff": continue
                    m = f.read(1)
                    while m == b"\xff": m = f.read(1)
                    if not m or m in (b"\x01",) or b"\xd0" <= m <= b"\xd9": continue
                    seg = f.read(2)
                    if len(seg) < 2: return None
                    n = struct.unpack(">H", seg)[0]
                    if m[0] in (0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF):
                        d = f.read(5)
                        h, w = struct.unpack(">HH", d[1:5])
                        return (w, h)
                    f.seek(n - 2, 1)
    except Exception:
        return None
    return None


def tool_view_image(args):
    path = str(args.get("path") or "").strip()
    if not path:
        return {"error": "path 必填"}
    p = _allowed(path)
    if not p.is_file():
        return {"error": "不是文件: %s" % p}
    ext = p.suffix.lower()
    if ext not in IMG_EXTS:
        return {"error": "只支持 png / jpg / jpeg / gif / webp"}
    mw = max(200, min(int(args.get("max_width") or 1280), 2400))
    mh = max(200, min(int(args.get("max_height") or 2400), 4000))
    size = _img_size(p)
    over = bool(size) and (size[0] > mw or size[1] > mh)
    if p.stat().st_size <= IMG_RAW_LIMIT and not over:
        return _raw_image(p.read_bytes(), IMG_EXTS[ext])
    html = tempfile.NamedTemporaryFile(prefix="tool_img_", suffix=".html", delete=False, mode="w", encoding="utf-8")
    html.write('<body style="margin:0"><img src="%s" style="display:block;width:auto;height:auto;max-width:%dpx;max-height:%dpx"></body>' % (p.as_uri(), mw, mh))
    html.close()
    try:
        data = _run_shot({"mode": "image", "url": "file://" + html.name, "width": mw, "height": min(mh, 1200), "wait_ms": 300,
                          "selector": "img", "quality": 80}, timeout=60)
    finally:
        try: os.unlink(html.name)
        except OSError: pass
    return _raw_image(data, "image/jpeg")


def _internal_key():
    try:
        with open(os.path.join(PROJECT_ROOT, ".env"), encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if line.startswith("INTERNAL_API_KEY="):
                    return line.split("=", 1)[1].strip().strip('"').strip("'")
    except Exception:
        pass
    return ""


def _gateway(method, path, params=None, body=None, timeout=15):
    import urllib.request
    key = _internal_key()
    if not key:
        return {"ok": False, "error": "网关内部密钥缺失"}
    url = GATEWAY_BASE + path + ("?" + urllib.parse.urlencode(params) if params else "")
    data = json.dumps(body or {}).encode() if method == "POST" else None
    req = urllib.request.Request(url, data=data, method=method, headers={"x-internal-key": key, "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return json.loads(r.read().decode())
    except Exception as e:
        return {"ok": False, "error": "调网关失败：%s" % e}


# [位置:vision_tools.py·subagent 原子工具拆解] [拆为 subagent_run/report/log/stop 并透传 model 与 parent_session] [未出报告时自动附运行状态，保留旧 subagent 进 _LEGACY_TOOLS] [注释时间 2026-12-01]
def tool_subagent_run(args):
    a = args or {}
    t = str(a.get("task") or "").strip()
    if not t:
        return {"ok": False, "error": "缺少 task（任务提示词）"}
    body = {"task": t, "parent_session": str(a.get("session_id") or a.get("parent_session") or "").strip()}
    sid = str(a.get("subagent_id") or "").strip()
    if sid:
        body["session_id"] = sid
    preset = str(a.get("preset") or "").strip()
    if preset:
        body["preset"] = preset
    model = str(a.get("model") or "").strip()
    if model:
        body["model"] = model
    r = _gateway("POST", "/internal/subagent/start", body=body, timeout=60)
    if isinstance(r, dict) and r.get("ok"):
        return {"ok": True, "subagent_id": r.get("subagent_id")}
    return r


def tool_subagent_report(args):
    a = args or {}
    sid = str(a.get("subagent_id") or "").strip()
    if not sid:
        return {"ok": False, "error": "缺少 subagent_id"}
    r = _gateway("GET", "/internal/subagent/report", params={"session_id": sid, "tag": str(a.get("tag") or "").strip()})
    if isinstance(r, dict) and not r.get("ok"):
        st = _gateway("GET", "/internal/subagent/status", params={"session_id": sid})
        if isinstance(st, dict) and st.get("ok") and st.get("status") is not None:
            r = dict(r)
            r["status"] = st.get("status")
    return r


def tool_subagent_log(args):
    a = args or {}
    sid = str(a.get("subagent_id") or "").strip()
    if not sid:
        return {"ok": False, "error": "缺少 subagent_id"}
    params = {"session_id": sid, "start_line": int(a.get("start_line") or 1)}
    if int(a.get("end_line") or 0) > 0:
        params["end_line"] = int(a.get("end_line"))
    r = _gateway("GET", "/internal/subagent/log", params=params)
    if isinstance(r, dict) and r.get("ok"):
        return {k: v for k, v in r.items() if k not in ("subagent_id", "range")}
    return r


def tool_subagent_stop(args):
    a = args or {}
    sid = str(a.get("subagent_id") or "").strip()
    if not sid:
        return {"ok": False, "error": "缺少 subagent_id"}
    return _gateway("POST", "/internal/subagent/stop", body={"session_id": sid})


def tool_subagent(args):
    a = args or {}
    act = str(a.get("action") or "").strip().lower()
    if act == "run":
        return tool_subagent_run(a)
    if act == "report":
        return tool_subagent_report(a)
    if act == "log":
        return tool_subagent_log(a)
    if act == "stop":
        return tool_subagent_stop(a)
    if act == "status":
        sid = str(a.get("subagent_id") or "").strip()
        return _gateway("GET", "/internal/subagent/status", params={"session_id": sid} if sid else None)
    return {"ok": False, "error": "action 只支持 run / report / log / stop / status"}


SCREENSHOT_DESC = "截取网页图片并附一行页面信息。支持 http(s) 或项目/tmp 路径，默认 390x844 自动带登录态与解锁；切本站日夜用 local_storage={\"ph_appear\":\"day\"|\"night\"}。"
VIEW_IMAGE_DESC = "查看服务器本地图片（png/jpg/gif/webp，限项目目录或 /tmp），超限时按 max_width/max_height 等比缩小。"
SUBAGENT_RUN_DESC = "派子智能体在独立会话后台执行任务（立刻返回 subagent_id，不等待；可配合 wake 到点取报告）。禁止重启网关。"
SUBAGENT_REPORT_DESC = "获取子智能体报告（默认最新一份 report_NN）；未完成时自动附带当前运行状态。"
SUBAGENT_LOG_DESC = "按行号分段查看子智能体执行过程记录（AI 正文与工具调用）。"
SUBAGENT_STOP_DESC = "终止正在运行的子智能体任务。"

SCHEMAS = {
    "screenshot": {"type": "object", "properties": {
        "url": {"type": "string", "description": "http(s):// 地址或本地文件路径"},
        "width": {"type": "integer", "description": "视口宽，默认 390"},
        "height": {"type": "integer", "description": "视口高，默认 844"},
        "full_page": {"type": "boolean", "description": "截整页长图"},
        "dark": {"type": "boolean", "description": "浏览器系统深色偏好（本站日夜用 local_storage）"},
        "wait_ms": {"type": "integer", "description": "加载后等待毫秒，默认 800"},
        "click": {"type": "array", "items": {"type": "string"}, "description": "依次点击的 CSS 选择器"},
        "selector": {"type": "string", "description": "只截指定元素"},
        "scale": {"type": "number", "description": "1~2，默认 1"},
        "auth": {"type": "boolean", "description": "本站自动登录态，默认 true"},
        "unlock": {"type": "boolean", "description": "自动解开锁屏，默认 true"},
        "local_storage": {"type": "object", "description": "页面脚本前注入的 localStorage 键值"}
    }, "required": ["url"]},
    "view_image": {"type": "object", "properties": {
        "path": {"type": "string", "description": "本地图片路径"},
        "max_width": {"type": "integer", "description": "最大宽，默认 1280"},
        "max_height": {"type": "integer", "description": "最大高，默认 2400"}
    }, "required": ["path"]},
    "subagent_run": {"type": "object", "properties": {
        "task": {"type": "string", "description": "任务说明（写清目标，并交代不可重启网关）"},
        "subagent_id": {"type": "string", "description": "可选：续用已有子会话 ID，不传则新建"},
        "preset": {"type": "string", "description": "可选：预设名，默认「子会话」"},
        "model": {"type": "string", "description": "可选：覆盖本次任务模型名"}
    }, "required": ["task"]},
    "subagent_report": {"type": "object", "properties": {
        "subagent_id": {"type": "string", "description": "子智能体 ID"},
        "tag": {"type": "string", "description": "可选：指定旧报告标签如 report_02，默认最新"}
    }, "required": ["subagent_id"]},
    "subagent_log": {"type": "object", "properties": {
        "subagent_id": {"type": "string", "description": "子智能体 ID"},
        "start_line": {"type": "integer", "description": "起始序号（从 1 起）"},
        "end_line": {"type": "integer", "description": "可选：结束序号，默认 start_line+39"}
    }, "required": ["subagent_id", "start_line"]},
    "subagent_stop": {"type": "object", "properties": {
        "subagent_id": {"type": "string", "description": "要终止的子智能体 ID"}
    }, "required": ["subagent_id"]},
}


def register(TOOLS, LEGACY=None):
    TOOLS["screenshot"] = {"description": SCREENSHOT_DESC, "inputSchema": SCHEMAS["screenshot"], "handler": tool_screenshot}
    TOOLS["view_image"] = {"description": VIEW_IMAGE_DESC, "inputSchema": SCHEMAS["view_image"], "handler": tool_view_image}
    TOOLS["subagent_run"] = {"description": SUBAGENT_RUN_DESC, "inputSchema": SCHEMAS["subagent_run"], "handler": tool_subagent_run}
    TOOLS["subagent_report"] = {"description": SUBAGENT_REPORT_DESC, "inputSchema": SCHEMAS["subagent_report"], "handler": tool_subagent_report}
    TOOLS["subagent_log"] = {"description": SUBAGENT_LOG_DESC, "inputSchema": SCHEMAS["subagent_log"], "handler": tool_subagent_log}
    TOOLS["subagent_stop"] = {"description": SUBAGENT_STOP_DESC, "inputSchema": SCHEMAS["subagent_stop"], "handler": tool_subagent_stop}
    if isinstance(LEGACY, dict):
        LEGACY["subagent"] = {
            "description": "（已拆分为 subagent_run/report/log/stop，此为旧名兜底入口）",
            "inputSchema": {"type": "object", "properties": {}},
            "handler": tool_subagent,
        }
