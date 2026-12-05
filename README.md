# dsh-sidechat

[![CI](https://github.com/ZarkKang/dsh-sidechat/actions/workflows/ci.yml/badge.svg)](https://github.com/ZarkKang/dsh-sidechat/actions/workflows/ci.yml)

给 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）右侧栏加一个常驻对话面板，并在页面任意位置支持“选中文字 → 插入 / 直接问”。

- **不配置 API Key**：宿主侧用 `ctx.llm` 复用你已登录的 DeepSeek 账号与当前默认模型，浏览器侧拿不到任何凭据。
- **右侧停靠**：作为官方 `sidebar.right.pane.tab` 扩展点注册，与主对话同屏并存，可随时收起。
- **左侧入口**：在左侧栏底部新增「侧栏对话」按钮（`sidebar.footer.action`），展开和收起两种宽度都能一键进入。
- **划词直达**：选中文字后浮出「插入」「直接问」；插入写成引用块并聚焦输入框，直接问会自动展开面板并发送。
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

安装后**重启 DSH**。打开主对话右上角的右侧栏按钮，在引导页点「侧栏对话」即可；之后它会作为普通 tab 保留。

## 使用

1. **打开面板**：点左侧栏底部的「侧栏对话」按钮，或右侧栏引导页 →「侧栏对话」。
2. **直接提问**：输入框回车发送，`Shift+Enter` 换行；流式输出，可随时停止。
3. **划词**：
   - 选中文字 →「插入」：以 `>` 引用块追加到输入框，可继续补充问题。
   - 选中文字 →「直接问」：自动展开右侧栏并把选中内容作为问题发送。
4. **深度思考**：模型目录暴露推理档位时，开关可用；自动选择最高档，未暴露时开关禁用（不会向上游发送未知参数）。
5. **模型切换**：顶部下拉默认跟随 DSH 当前默认模型，可手动切换。

侧栏对话与草稿存在 `localStorage`（键 `dsh.sidechat.v1`），切换主对话或重启 DSH 不会丢失。

## 工作方式

两个半边，共享前缀 `/plugins/dsh-sidechat`：

| 半边 | 文件 | 职责 |
| --- | --- | --- |
| 宿主 | `index.js` | 注册 `GET /api/models`、`POST /api/chat`（SSE）、`GET /api/logo.svg`；用 `ctx.llm.stream()` 调模型 |
| 客户端 | `client.js` | 注册 `sidechat` tab 类型与 `sidebar.right.pane.tab` 面板；全局划词浮层 |

安全边界：

- 所有路由校验环回地址 + `Host` + `Origin` / `Sec-Fetch-Site`，请求体上限 1MB，方法白名单。
- 上游错误细节只写宿主日志，页面只收到固定错误码（`AUTH` / `RATE_LIMIT` / `ABORTED` / `UPSTREAM`）。
- 消息由插件按纯数据形状构造后交给 `ctx.llm`，不注入任何系统提示以外的内容。
- 划词浮层、样式、路由都由 `ctx.effect` 持有，插件卸载即清理。

## 兼容性

- DSH Desktop `0.2.2-rc.5`（`dsh.compatibility.dshReleases` 已声明）。
- 依赖的宿主服务：`webServer`、`llm`；可选读取 `agentDefaultModel` 作为默认模型。
- 在右侧栏不可用（没有打开的会话）时，「直接问 / 插入」只能在已有面板内工作，控制台会给出提示。

## 文件

```
index.js              宿主半边（路由 + ctx.llm + SSE）
client.js             客户端半边（右侧栏 tab + 划词浮层）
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

- 侧栏对话是独立的轻量会话，不携带主对话上下文，也不会写入主对话历史。
- 只支持文本；附件、语音、联网搜索不在本插件范围内。
- 标记为“深度思考”的开关只在模型目录声明了推理档位时可用。

## 许可与第三方

本项目以 [MIT](LICENSE) 发布。

- `assets/logo.svg` 取自 DeepSeek Harness 前端资源（MIT）。
- 输入区视觉参数参考 [`deepseek-ai/chat-demo`](https://github.com/deepseek-ai/chat-demo)（MIT），未复制其代码；详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
