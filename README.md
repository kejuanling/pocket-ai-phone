# 小手机 · AI 个人助手（pocket-ai-phone）

一个可独立部署的 AI 个人助手与移动端 Web 工作台，集成了多模型对话网关、事件化记忆系统、定时唤醒、Web Push / Bark 推送、主题与界面定制，以及可扩展的 MCP 工具链。

---

## 核心功能

### 1. 移动端双布局工作台

- **小手机布局**：提供锁屏、桌面图标、毛玻璃卡片与可开关的 WebGL 桌面动态水波焦散效果（水面涟漪、焦散光网、实时星月与流云倒影）。
- **极简布局**：提供纯净纸面外壳、侧栏会话抽屉、项目与已归档二级视图，以及可搜索与拖拽排序的 Pocket 快捷应用抽屉。
- **日夜自适应**：全套页面、卡片、弹窗与字体支持日间与夜间双模式切换。

### 2. 高度可定制的聊天体验

- **外观与输入框 DIY**：支持气泡与极简双聊天样式、自定义主题色与中英文字体、气泡背景与输入框材质/透明度/线框/图标独立 DIY 渲染。
- **消息交互与版本分支**：支持长按引用、互动卡片、内置图片编辑器，以及同会话内「用户编辑」与「AI 重生成」双层消息版本锚点切换。
- **会话与预设管理**：支持会话分组、归档、导入导出、按预设绑定独立人设/模型/头像，以及开盒中性默认称呼（`用户` / `助手`，可在主题页实时修改并自动同步前后端）。

### 3. 长期记忆与上下文系统

- **事件化记忆池**：支持全库混合检索、月份折叠浏览、按天记忆蒸馏与待审队列，以及可选的独立记忆工作服务（`memory-worker-mcp`）用于门卫评分与离线蒸馏。
- **上下文压缩与永久记忆**：内置独立状态机后台进程（`state-worker`）负责会话压缩，支持标星原话去重注入、预设级独立永久上下文，以及按关键词触发的世界书。

### 4. 日常记录与小应用

- **多本笔记本**：支持创建与管理多本独立笔记本、与预设绑定、目录置顶、标签筛选及手动触发 AI 整理生成。
- **日记、待办与月历**：提供朋友圈样式的图文日记与评论、支持日期时间与到点 WebPush 提醒的待办清单、月历快捷打卡与时间线联动。
- **相册、随手记与小世界**：支持聊天存图与相册批注、JSON 真源的随手记待办，以及在前端直接新建、编辑、预览和长按删除小世界页面。

### 5. 多模型网关与可扩展 MCP 工具链

- **多供应商与桥接**：统一接入多家模型供应商及 CLI 桥接（支持图片/音频多模态输入与工具调用），支持定时唤醒与主动推送。
- **出口保护**：海外模型请求内置 fail-closed 代理出口保护，未配置代理或出口 IP 不符时自动拒绝，不静默回退直连。
- **MCP 按需加载**：内置通用 MCP 客户端框架，支持在预设与会话维度配置「常驻工具」与「按需加载工具」，减少首轮上下文开销；附带可选的 Python 工具集服务、后台服务状态页与终端控制台。

---

## 环境要求

- Node.js >= 20（建议 20 / 22 / 24）
- Python >= 3.11（仅在启用可选 Python 伴随服务时需要）
- 可选：PM2（`npm i -g pm2`）用于进程守护

---

## 快速开始

### 1. 安装依赖

```bash
npm install
```

如需启用 Python 伴随服务（日记 / 待办 / 月历 / 工具集），建议在虚拟环境中安装依赖：

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
```

### 2. 初始化配置

复制环境变量模板并按需填写本地值（`.env` 已列入 `.gitignore`，请勿提交到仓库）：

```bash
cp .env.example .env
```

如需预先提供主题称呼与空白人设配置，可复制示例文件：

```bash
mkdir -p config data
cp config.example/chat-settings.example.json config/chat-settings.json
```

常用环境变量（完整说明见 `.env.example`）：

| 变量名 | 说明 |
| --- | --- |
| `LISTEN_HOST` | HTTP 监听地址，默认 `127.0.0.1` |
| `PROJECT_ROOT` | 项目根目录，留空时自动向上查找 `package.json` |
| `USER_DISPLAY_NAME` / `AI_DISPLAY_NAME` | 上下文与推送显示称呼；留空时自动回退到 `config/chat-settings.json` 的主题设置，再默认 `用户` / `助手` |
| `EGRESS_PROXY` / `EGRESS_EXPECT_IP` | 海外模型代理地址与预期出口 IP；缺配置时海外请求按 fail-closed 拒绝 |
| `PUBLIC_BASE_URL` | 若通过反向代理对外访问，可填写公开站点地址 |

### 3. 启动服务

直接前台启动主网关：

```bash
npm start
```

或使用 PM2 启动（`ecosystem.config.js` 默认拉起 `gateway` 与 `state-worker`，并在检测到本地存在 `memory-worker-mcp/server.js` 或 `embed-server/embed-server.js` 时按需一并拉起）：

```bash
pm2 start ecosystem.config.js
```

启动后访问本地地址（默认 `http://127.0.0.1:3000`），移动端工作台入口为 `workspace/phone-new.html`。

---

## 无凭据冷启动与隐私边界

- 本仓库仅包含纯净源码与静态资源，**不包含任何私人提示词、日记、笔记、记忆、聊天记录、数据库或密钥**。
- 首次无凭据冷启动时会自动在本地 `data/` 按需初始化，管理接口默认鉴权保护，未配置的模型供应商或 OAuth 通道自动不可用并返回明确提示。
- 未配置海外代理或预期出口 IP 时，出口保护保持 fail-closed，不会回退到直连或硬编码节点。

---

## 目录结构

- `server.js` / `state-worker.js`：主网关与后台状态机压缩进程
- `routes/`、`lib/`、`context/`、`memory/`、`utils/`、`mcp/`：路由、上下文、记忆池、世界书、笔记本与 MCP 客户端封装
- `memory-worker-mcp/`：可选的独立记忆外包工 MCP 服务
- `workspace/`：小手机移动端工作台前端页面、样式、脚本与静态字体
- `admin/`：管理台前端资源
- `little-world/`、`ai-toolbox/`、`yun-mcp-v2/`、`ds-mcp/`：可选配套伴随服务源码
- `config.example/`：不含私人内容的配置示例
- `docs/COMMENT_STYLE.md`：公开代码注释规范
- `tests/`：隔离单元测试与回归验证脚本

---

## 测试

```bash
npm test
```

## 许可证与第三方声明

- 本项目采用 **PolyForm Noncommercial License 1.0.0**，详见 [LICENSE](LICENSE)。
- 前端引用的第三方开源与免费字体许可说明详见 [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md)。
