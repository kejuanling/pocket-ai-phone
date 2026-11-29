# [位置:tests/ui/test_mcp_lazy_ui.py] [MCP 按需加载常驻标签 UI 自动化验收] [11-28：覆盖预设编辑页与聊天页抽屉的发现性、加载态守卫、全关提示、整行热区及日夜截图] [注释时间 2026-11-28]
import json, time, sys, threading
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from playwright.sync_api import sync_playwright

PORT = 8928
WORK_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))), 'workspace')

SESS = [{'id': 's_lazy_test', 'name': '按需测试会话', 'real': 2, 'total': 2, 'last_time': '2026-11-28T10:00:00', 'last_text': 'hi'}]
HIST = [
    {'id': 'u1', 'role': 'user', 'content': '你好', 'time': '2026-11-28T10:00:00'},
    {'id': 'a1', 'role': 'assistant', 'content': '在呢。', 'time': '2026-11-28T10:00:05'}
]
SERVERS = [
    {
        'id': 'srv_empty', 'name': '空闲服务', 'probed': True, 'connected': True, 'enabled_global': False,
        'tools': [
            {'key': 'srv_empty::noop', 'name': 'noop', 'disabled_server': False, 'blocked': False, 'on': False, 'global_on': False}
        ]
    },
    {
        'id': 'srv_cloud', 'name': '云服务器', 'probed': True, 'connected': True, 'enabled_global': True,
        'tools': [
            {'key': 'srv_cloud::list_dir', 'name': 'list_dir', 'disabled_server': False, 'blocked': False, 'on': True, 'global_on': True},
            {'key': 'srv_cloud::read_file', 'name': 'read_file', 'disabled_server': False, 'blocked': False, 'on': True, 'global_on': True}
        ]
    }
]
PRESETS = [
    {'id': 'p_work', 'name': '干活的', 'mcp_mode': 'g', 'mcp_lazy': False, 'mcp_pinned': []},
    {
        'id': 'p_off', 'name': '测试专用', 'mcp_mode': 's', 'mcp_lazy': False, 'mcp_pinned': [],
        'mcp_rules': {'v': 1, 'rest': 'off', 'servers': {'srv_empty': {'def': 'off', 'except': []}, 'srv_cloud': {'def': 'off', 'except': []}}}
    }
]

delay_mcp = {'on': False}
chat_state = {'rules': None, 'mcp_lazy': False, 'mcp_pinned': []}

class MockHandler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=WORK_DIR, **kwargs)
    def log_message(self, format, *args):
        pass
    def _send_json(self, obj):
        body = json.dumps(obj).encode('utf-8')
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def _is_api(self):
        p = self.path.split('?')[0]
        return p.startswith('/v1/') or p.startswith('/heartbeat/')
    def do_GET(self):
        if not self._is_api():
            return super().do_GET()
        p = self.path.split('?')[0]
        qs = self.path.split('?')[1] if '?' in self.path else ''
        if p == '/v1/sessions': return self._send_json({'sessions': SESS})
        if p == '/v1/history': return self._send_json({'items': HIST, 'has_more': False})
        if p.endswith('/chat-settings'): return self._send_json({'ok': True, 'data': {'cfg': {'sess_presets': PRESETS}}})
        if p.endswith('/session-mcp'):
            if delay_mcp['on'] and 'session_id=sp_preview' in qs:
                time.sleep(1.5)
            if 'light=1' in qs:
                return self._send_json({'ok': True, 'follow_global': chat_state['rules'] is None, 'rules': chat_state['rules'], 'mcp_lazy': chat_state['mcp_lazy'], 'mcp_pinned': chat_state['mcp_pinned']})
            return self._send_json({'ok': True, 'follow_global': chat_state['rules'] is None, 'rules': chat_state['rules'], 'mcp_lazy': chat_state['mcp_lazy'], 'mcp_pinned': chat_state['mcp_pinned'], 'servers': SERVERS})
        if p.endswith('/session-archive'): return self._send_json({'archived': []})
        if p.endswith('/session-pins'): return self._send_json({'pins': []})
        if p.endswith('/wake-locked'): return self._send_json({'sessions': []})
        if p.endswith('/session-names'): return self._send_json({'names': {}})
        if p.endswith('/session-status'): return self._send_json({'ok': True, 'status': {}})
        if p.endswith('/notebooks'): return self._send_json({'notebooks': [{'id': 'default', 'name': '默认', 'builtin': True, 'count': 0}]})
        return self._send_json({})
    def do_PUT(self):
        n = int(self.headers.get('Content-Length', 0))
        raw = self.rfile.read(n).decode('utf-8') if n else '{}'
        if self.path.split('?')[0].endswith('/session-mcp'):
            body = json.loads(raw or '{}')
            if 'rules' in body: chat_state['rules'] = body['rules']
            if 'mcp_lazy' in body: chat_state['mcp_lazy'] = bool(body['mcp_lazy'])
            if 'mcp_pinned' in body: chat_state['mcp_pinned'] = list(body['mcp_pinned'] or [])
        return self._send_json({'ok': True})
    def do_POST(self):
        n = int(self.headers.get('Content-Length', 0))
        if n: self.rfile.read(n)
        return self._send_json({'ok': True})

srv = ThreadingHTTPServer(('127.0.0.1', PORT), MockHandler)
t_srv = threading.Thread(target=srv.serve_forever, daemon=True)
t_srv.start()

bad = []
def check(cond, msg):
    print(('PASS ' if cond else 'FAIL ') + msg)
    if not cond:
        bad.append(msg)

try:
    with sync_playwright() as p:
        b = p.chromium.launch()

        for theme in ['light', 'dark']:
            ctx = b.new_context(viewport={'width': 390, 'height': 844})
            pg = ctx.new_page()
            errs = []
            pg.on('pageerror', lambda e: errs.append(str(e)))
            pg.goto(f'http://127.0.0.1:{PORT}/phone-new.html')
            pg.wait_for_timeout(900)
            pg.evaluate(f"""() => {{
                var d = document.getElementById('device');
                if (d) d.setAttribute('data-theme', '{theme}');
                var l = document.getElementById('lock');
                if (l) l.style.display = 'none';
            }}""")

            # --- 1. 预设编辑页测试 ---
            delay_mcp['on'] = True
            pg.evaluate("""() => {
                var P = window.PH;
                var app = P.app('cfg') || P.app('set');
                var w = document.createElement('div');
                w.className = 'win'; w.dataset.win = 'cfg'; w.style.zIndex = 30;
                w.innerHTML = app.html(); P.D.appendChild(w); app.setup(w);
            }""")
            pg.wait_for_timeout(400)
            pg.locator('[data-go="spreset"]').first.click()
            pg.wait_for_timeout(400)
            pg.locator('.pg-sub .pg-r', has_text='干活的').first.click()
            pg.wait_for_timeout(120)

            # 清单未返回前点击开关行文字（非滑块）
            pg.evaluate("() => { var b = document.querySelector('.pg-sub [data-tg=\"splazy\"] .rt b'); if (b) { b.scrollIntoView(); b.click(); } }")
            pg.wait_for_timeout(60)
            loading_txt = pg.locator('#spMcp').inner_text()
            check('读取工具清单' in loading_txt and '没有配置' not in loading_txt, f'[{theme}] 预设加载中点文字切开关不误报空态 ({loading_txt})')
            check(pg.locator('.pg-sub [data-tg="splazy"].on').count() == 1, f'[{theme}] 预设开关行点文字区域生效')

            # 等待清单返回 -> 自动展开「云服务器」且露出常驻标签 + 胶囊显示常驻 0
            pg.wait_for_timeout(1700)
            delay_mcp['on'] = False
            pin_cnt = pg.locator('#spMcp .sp-pin').count()
            check(pin_cnt == 2, f'[{theme}] 预设开按需自动展开首个可用服务器并显示常驻标签 (count={pin_cnt})')
            pill_txt = pg.locator('#spMcp .sp-mcg:nth-child(2) .sp-pill').inner_text()
            check(pill_txt == '常驻 0 · 2/2', f'[{theme}] 预设胶囊常显常驻计数 ({pill_txt})')

            # 点击常驻标签 -> 胶囊更新为 常驻 1 · 2/2
            pg.locator('#spMcp .sp-pin').first.click()
            pg.wait_for_timeout(150)
            pill_txt2 = pg.locator('#spMcp .sp-mcg:nth-child(2) .sp-pill').inner_text()
            check(pill_txt2 == '常驻 1 · 2/2', f'[{theme}] 预设点常驻后胶囊更新 ({pill_txt2})')
            pg.locator('#spMcp').scroll_into_view_if_needed()
            pg.wait_for_timeout(200)
            pg.screenshot(path=f'/tmp/mcp_lazy_preset_{theme}.png')

            # 测试全关预设「测试专用」的零反馈提示
            if theme == 'light':
                pg.evaluate("() => { var subs = document.querySelectorAll('.win[data-win=\"cfg\"] .pg-sub'); if(subs.length) subs[subs.length-1].remove(); }")
                pg.wait_for_timeout(200)
                pg.locator('.pg-sub .pg-r', has_text='测试专用').first.click()
                pg.wait_for_timeout(400)
                pg.locator('.pg-sub [data-tg="splazy"] .rt b').first.click()
                pg.wait_for_timeout(200)
                tip_txt = pg.locator('#spMcp .sp-lazy-tip').inner_text() if pg.locator('#spMcp .sp-lazy-tip').count() else ''
                check('打开工具后可点「常驻」' in tip_txt, f'[{theme}] 预设工具全关时显示提示 ({tip_txt})')
                pg.locator('#spMcp').scroll_into_view_if_needed()
                pg.screenshot(path='/tmp/mcp_lazy_preset_alloff.png')

            # --- 2. 聊天页 MCP 抽屉测试 ---
            chat_state['rules'] = None
            chat_state['mcp_lazy'] = False
            chat_state['mcp_pinned'] = []
            pg.evaluate("""() => {
                document.querySelectorAll('.win').forEach(w => w.remove());
                var P = window.PH, app = P.app('chats');
                var w = document.createElement('div');
                w.className = 'win'; w.dataset.win = 'chats'; w.style.zIndex = 30;
                w.innerHTML = app.html(); P.D.appendChild(w); app.setup(w);
            }""")
            pg.wait_for_timeout(700)
            pg.click('#csLs .cs-it[data-id="s_lazy_test"]')
            pg.wait_for_timeout(900)
            pg.evaluate("() => { var cw = document.querySelector('.win[data-win=\"chats\"]'); if (cw) cw.style.display = 'none'; }")
            pg.wait_for_timeout(200)
            pg.click('#tkPlusBtn')
            pg.wait_for_timeout(300)
            pg.locator('.tk-plus button', has_text='MCP').first.click()
            pg.wait_for_timeout(600)

            # 点抽屉里的按需加载 -> 自动展开并露出常驻标签 + 胶囊常显 常驻 0 · 2/2
            pg.locator('.ses-pop [data-mclazy]').first.click()
            pg.wait_for_timeout(200)
            mc_pin_cnt = pg.locator('.ses-pop .mc-pin').count()
            check(mc_pin_cnt == 2, f'[{theme}] 聊天抽屉开按需自动展开并露出常驻标签 (count={mc_pin_cnt})')
            mc_pill = pg.locator('.ses-pop .mcg:nth-child(3) .mcp').inner_text()
            check(mc_pill == '常驻 0 · 2/2', f'[{theme}] 聊天抽屉胶囊常显常驻计数 ({mc_pill})')

            pg.locator('.ses-pop .mc-pin').first.click()
            pg.wait_for_timeout(200)
            mc_pill2 = pg.locator('.ses-pop .mcg:nth-child(3) .mcp').inner_text()
            check(mc_pill2 == '常驻 1 · 2/2', f'[{theme}] 聊天抽屉点常驻后胶囊更新 ({mc_pill2})')
            pg.screenshot(path=f'/tmp/mcp_lazy_drawer_{theme}.png')

            # 关掉云服务器整组开关 -> 工具全关时显示提示
            if theme == 'light':
                pg.locator('.ses-pop .mcg:nth-child(3) .mcs .sw').first.click()
                pg.wait_for_timeout(200)
                mc_tip = pg.locator('.ses-pop .mc-lazy-tip').inner_text() if pg.locator('.ses-pop .mc-lazy-tip').count() else ''
                check('打开工具后可点「常驻」' in mc_tip, f'[{theme}] 聊天抽屉工具全关时显示提示 ({mc_tip})')

            check(not errs, f'[{theme}] 无页面报错 {errs}')
            ctx.close()
        b.close()
finally:
    srv.shutdown()

print('FAILED' if bad else 'ALL PASS')
sys.exit(1 if bad else 0)
