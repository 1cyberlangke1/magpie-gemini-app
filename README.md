# magpie-gemini-app

基于 [ShawTim/gemini-app2api](https://github.com/ShawTim/gemini-app2api)（v1.16.3）裁剪并适配的 **Magpie** 纯 provider 插件：提供 `gemini-app` provider（原生 HTTP/2 + Google OAuth），不再包含独立工具 hook/MCP 工具。

> 本项目是原项目的二开衍生版本，核心协议实现、工具调用解析、额度查询等代码来自原项目。原项目地址：<https://github.com/ShawTim/gemini-app2api>。

## 功能

- `gemini-app` provider：Google Gemini App 原生 HTTP/2 OAuth 接入（单浏览器登录方式，自动打开浏览器并支持回调地址兜底）。
- 模型：`gemini-auto`、`gemini-neon`、`gemini-carbon`、`gemini-hydrogen`、`gemini-flash-lite`，按账号订阅等级过滤。
- 5 小时 / 每周额度窗口查询（`auth.usage`）。
- 模型工具调用协议（tool_calls）：严格 JSON 校验、流式发布与恢复逻辑（属于 provider 能力，不是插件工具）。
- 图片输入与多模态请求。
- Prefix cache（RAM-only）：对完全匹配的多轮对话前缀复用临时对话 continuation 句柄，只发送新增 delta（默认开启，`GATEWAY_PREFIX_CACHE=0` 可关闭；`store:false`、图片、结构化输出、原生搜索/YouTube、`gemini-auto` 自动 bypass，失效句柄在首字输出前自动回退完整重播，响应头 `X-Gemini-Prefix-Cache: seed|hit|miss|bypass|fallback`）。
- Magpie GUI 设置：Provider 编辑器 → Plugin options 提供 `accept_terms`（登录后自动接受 Gemini 原生服务条款，默认开启）与 `prefix_cache`（启用 prefix cache 续接缓存，默认开启，实时生效）。

## 目录结构

```text
index.ts                 Magpie 插件入口
package.json             Magpie 插件清单与脚本
extensions/
  opencode/              provider 钩子（config/auth/provider）
src/                     协议、模型与工具调用解析实现
native-wire/             线协议与 OAuth 底层
test/                    自动化测试（含 native-wire/test）
LICENSE                  MIT 开源协议（原项目版权）
```

## 安装与使用

在 Magpie 中加载本目录：

```bash
magpie plugin add .
magpie plugin --json
```

OAuth 登录通过 Magpie 的 provider 认证流程完成；如需自定义 OAuth 客户端，可设置环境变量 `GEMINI_OAUTH_CLIENT_ID` / `GEMINI_OAUTH_CLIENT_SECRET`。

在 Magpie GUI 中设置：

- **服务条款与缓存开关**：打开 `gemini-app` 的 Provider 编辑器 → **Plugin options**，切换 `accept_terms`（默认开启）和 `prefix_cache`（默认开启），保存后实时生效。

也支持命令行查看/修改：

```bash
magpie plugin options . '{"accept_terms": true, "prefix_cache": true}'
```

## 测试

```bash
npm test
npm run typecheck
npm run lint
```

需要 Node.js >= 22。运行测试前请先执行 `npm install`；`npm test` 会运行 `test/` 与 `native-wire/test/` 下的测试。

## 致谢与协议

- 原项目：[ShawTim/gemini-app2api](https://github.com/ShawTim/gemini-app2api)
- 本项目沿用原项目的 [MIT License](LICENSE)（Copyright (c) 2026 shawtim）。
- 本项目与 Google LLC 无任何关联；使用第三方客户端可能违反 Google 服务条款并导致账号限流或封禁，风险由使用者自行承担。
