# Changelog

## 0.1.0 — 2026-12-05

- 首个版本：DSH 右侧栏 `sidechat` tab，复用宿主 `ctx.llm` 与已登录账号。
- 全局划词浮层：选中文字后可「插入」到输入框或「直接问」。
- 对话面板对齐官方 `deepseek-ai/chat-demo` 输入区视觉（24px 卡片、34px 圆形发送键、药丸开关）。
- 模型目录暴露推理档位时支持「深度思考」开关，自动选择最高档。
- 宿主路由：`/api/models`、`/api/chat`（SSE）、`/api/logo.svg`；环回 / Host / Origin / Sec-Fetch-Site 校验与 1MB 请求上限。
- 单测覆盖路由、SSE、错误事件、消息构造、tab 注册与划词流程。
