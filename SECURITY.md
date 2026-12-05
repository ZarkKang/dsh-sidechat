# Security

## 报告问题

请通过 GitHub Security Advisories（仓库 Security → Report a vulnerability）私下报告，或在 Issues 中只描述影响范围、不要贴出凭据与完整复现数据。

## 边界

- 插件不接触、不保存、不下发任何 API Key 或账号凭据。模型调用完全发生在 DSH 宿主进程内（`ctx.llm`）。
- 本地 HTTP 路由只允许环回地址访问，并校验 `Host`、`Origin`、`Sec-Fetch-Site`；请求体上限 1MB，方法白名单。
- 上游错误详情只写宿主日志，页面只收到固定错误码。
- 会话内容保存在浏览器 `localStorage`（`dsh.sidechat.v1`），不会上传到插件作者控制的任何服务。
- 插件卸载时通过 `ctx.effect` 清理路由、样式与 DOM。

## 非目标

- 插件不提供跨设备同步、云端存储或多人共享。
- 插件不代理任意 URL，也不执行用户提供的代码。
