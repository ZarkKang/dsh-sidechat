# dsh-sidechat

[![CI](https://github.com/ZarkKang/dsh-sidechat/actions/workflows/ci.yml/badge.svg)](https://github.com/ZarkKang/dsh-sidechat/actions/workflows/ci.yml)

给 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）加一个「侧边对话」页面与右侧栏常驻对话，并在页面任意位置支持“选中文字 → 引用原文 / 侧边对话”。

- **不配置 API Key**：宿主侧用 `ctx.llm` 复用你已登录的 DeepSeek 账号与当前默认模型，浏览器侧拿不到任何凭据。
- **可用 DSH 自带预设**：默认用「聊天（chat）」预设，输入卡的「预设」胶囊里还可切到设置页里的其他 Agent 预设（标准 / PTC / 极简 / 创造或自定义），选中后按该预设的工具与提示词运行；「不使用预设」保持轻量纯对话。
- **侧边对话**：注册到 `sidebar.panellist` + `main` 的原生全局面板，左侧栏顶部一个入口；页面内是完整布局——会话历史（新建 / 切换 / 重命名 / 删除 / 搜索）+ 对话区。
- **右侧停靠**：作为官方 `sidebar.right.pane.tab` 扩展点注册，与主对话同屏并存，与侧边对话共用同一份会话数据。
- **划词双动作**：选中文字后浮出同一块「引用原文 / 侧边对话」浮层；引用原文走主对话自带的引用能力写进主输入框，侧边对话直接以选中内容发起提问。浮层固定深色底，深浅色主题下都清晰可见。
- **界面参照官方**：输入卡片、圆形发送键、药丸开关与配色对齐官方开源前端 [`deepseek-ai/chat-demo`](https://github.com/deepseek-ai/chat-demo)（MIT），颜色全部走 DSH 设计令牌，自动适配深浅色。

## 安装

从 GitHub 安装（需要 DSH `0.2.2-rc.5` 或兼容版本）：

```bash
dsh plugin --profile desktop add github:ZarkKang/dsh-sidechat
```

或从本地目录安装：

```bash
dsh plugin --profile desktop add /absolute/path/to/dsh-sidechat
```

安装后**重启 DSH**。左侧栏顶部会出现「侧边对话」图标，点击进入完整页面；右侧栏仍可在引导页点「侧边对话」打开。

## 使用

1. **侧边对话**：点左侧栏顶部的「侧边对话」图标。左列是历史（新对话、搜索、重命名、删除），右列是对话区。
2. **右侧栏**：主对话右上角右侧栏 →「侧边对话」。与整页视图是同一份会话。
3. **直接提问**：输入框回车发送，`Shift+Enter` 换行；流式输出，可随时停止。
4. **划词（两个动作放在同一块浮层）**：
   - 选中文字 →「引用原文」：调用主对话自带的引用按钮，把选中内容写进主对话输入框。
   - 选中文字 →「侧边对话」：直接以选中内容发起侧边提问（侧边对话页已打开时不会再弹右侧栏）。
5. **深度思考**：模型目录暴露推理档位时开关可用，自动选最高档；未暴露时禁用并给出提示。
6. **模型切换**：顶部药丸默认跟随 DSH 当前默认模型，可手动切换；目录加载失败会显示原因和「重试」。
7. **Agent 预设**：默认使用「聊天（chat）」预设；点输入卡左侧的「预设」胶囊可换成标准 / PTC / 极简 / 创造或自定义（会加载该预设的工具与提示词，可能读写当前工作目录），也可选「不使用预设」回到普通模型对话。预设按会话记忆，换预设或删会话会重建背后的 Agent。

会话、草稿与模型选择存在 `localStorage`（键 `dsh.sidechat.v2`，自动迁移 0.1.x 的 `v1` 数据），重启 DSH 不会丢失。

## 工作方式

两个半边，共享前缀 `/plugins/dsh-sidechat`：

| 半边 | 文件 | 职责 |
| --- | --- | --- |
| 宿主 | `index.js` | 注册 `GET /api/models`、`GET /api/presets`、`POST /api/chat`（SSE）、`POST /api/close`、`GET /api/logo.svg`；默认用 `ctx.llm.stream()`，选了预设时改用 `ctx.agents` + `ctx.agentPresets` |
| 客户端 | `client.js` | 注册 `web-qa` 主区面板（`main` + `sidebar.panellist`）、`sidechat` 右侧栏 tab；多会话历史、预设选择与「引用原文 / 侧边对话」浮层 |

安全边界：

- 所有路由校验环回地址 + `Host` + `Origin` / `Sec-Fetch-Site`，请求体上限 1MB，方法白名单。
- 上游错误细节只写宿主日志，页面只收到固定错误码（`AUTH` / `RATE_LIMIT` / `ABORTED` / `UPSTREAM`）。
- 消息由插件按纯数据形状构造后交给 `ctx.llm`，不注入任何系统提示以外的内容。
- 划词浮层、样式、路由都由 `ctx.effect` 持有，插件卸载即清理。

## 兼容性

- DSH Desktop `0.2.2-rc.5`（`dsh.compatibility.dshReleases` 已声明）。
- 依赖的宿主服务：`webServer`、`llm`；可选读取 `agentDefaultModel` 作为默认模型，`agents` + `agentPresets` 用于按预设运行（缺失时预设药丸只显示「不使用预设」）。
- 在右侧栏不可用（没有打开的会话）时，「侧边对话」只能在已有面板内工作，控制台会给出提示。
- 「引用原文」优先点击主对话自带的「引用文本」按钮；找不到时回退到主输入框插入，仍失败则只写控制台日志。

## 文件

```
index.js              宿主半边（路由 + ctx.llm + SSE）
client.js             客户端半边（侧边对话页 + 右侧栏 tab + 多会话历史 + 划词浮层）
cordis.patch.yml      bundle patch（insert dsh-sidechat）
assets/logo.svg       品牌标记（取自 DSH 前端，MIT）
scripts/verify.mjs    发布前静态检查
tests/                宿主与客户端单测（node:test）
```

## 开发

```bash
npm test        # node --test，宿主路由 + 客户端注册/划词
npm run verify  # 包名一致性、产物存在、patch 形状、安全静态项
npm pack --dry-run
```

CI 与 `engines.node` 均为 Node 22。

## 已知限制

- 侧边对话的会话是插件自己的本地历史，不携带主对话上下文，也不会写入 DSH 的会话列表（选预设时背后的 Agent 会话是 `origin: side`，同样不占会话列表）。
- 选预设时该预设的工具会按 DSH 的默认工作目录执行，可能读写文件；需要审批的工具在侧边对话里无法确认，单轮 120 秒后会被取消。
- 历史只存在本机 `localStorage`，不跨设备同步；超限时会优先保留最近 50 个会话。
- 只支持文本；附件、语音、联网搜索不在本插件范围内（按钮会给出明确提示，不会静默失败）。
- “深度思考”开关只在模型目录声明了推理档位时可用。

## 许可与第三方

本项目以 [MIT](LICENSE) 发布。

- `assets/logo.svg` 取自 DeepSeek Harness 前端资源（MIT）。
- 输入区视觉参数参考 [`deepseek-ai/chat-demo`](https://github.com/deepseek-ai/chat-demo)（MIT），未复制其代码；详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
