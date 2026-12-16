# magpie-gemini-app

基于 [ShawTim/gemini-app2api](https://github.com/ShawTim/gemini-app2api)（v1.16.3）裁剪并适配的 **Magpie / OpenCode** 插件，通过原生 HTTP/2 + Google OAuth 直接使用 Google Gemini App，不依赖 Cookie 或浏览器自动化。

> 本项目是原项目的二开衍生版本，核心协议实现、工具调用解析、额度查询、网关与 MCP 代码均来自原项目。原项目地址：<https://github.com/ShawTim/gemini-app2api>。

## 功能

- Google Gemini App 原生 HTTP/2 OAuth 接入（支持 loopback 浏览器登录与远程粘贴回调 URL）。
- 模型：`gemini-auto`、`gemini-neon`、`gemini-carbon`、`gemini-hydrogen`，按账号订阅等级过滤。
- 5 小时 / 每周额度窗口查询（`auth.usage`）。
- Prompt 协议工具调用：严格的 ```tool_call JSON 校验、流式发布与恢复逻辑。
- 图片输入、图片生成、原生搜索、网关 prefix cache 等原项目能力保留在 `src/` 中。
- 保留 MCP 扩展 `extensions/mcp/`。

## 目录结构

```text
index.ts                 Magpie 插件入口（仅导出单个插件函数）
package.json              Magpie 插件清单与脚本
tsconfig.json             严格 TypeScript 配置
eslint.config.ts          严格 typescript-eslint 配置
extensions/
  opencode/               OpenCode/Magpie provider 核心（已做 Magpie 适配）
  mcp/                    MCP server 扩展
src/                      协议、网关、缓存、原生能力实现（来自原项目）
native-wire/              gRPC/HTTP2 线协议与 OAuth 底层（来自原项目）
scripts/                  构建、发布与离线测试脚本（来自原项目）
test/                     原项目测试（已移除依赖被裁剪组件的用例）
docs/ examples/           原项目文档与示例
LICENSE                   MIT 协议（原项目版权）
DISCLAIMER.md             免责声明与使用条款
```

## 安装与使用

在 Magpie 中加载本目录：

```bash
magpie plugin add .
magpie plugin --json
```

OAuth 登录通过 Magpie 的 provider 认证流程完成；如需自定义 OAuth 客户端，可设置环境变量 `GEMINI_OAUTH_CLIENT_ID` / `GEMINI_OAUTH_CLIENT_SECRET`。

## 测试

```bash
node --test test/*.test.ts
npm run typecheck
npm run lint
```

需要 Node.js >= 22。部分原项目测试依赖 `devDependencies`（如 `openai`），运行前请先执行 `npm install`。

## 致谢

- 原项目：[ShawTim/gemini-app2api](https://github.com/ShawTim/gemini-app2api)
- 原项目协议：[MIT License](LICENSE)（Copyright (c) 2026 shawtim）

## 协议与免责声明

- 本项目沿用原项目的 [MIT License](LICENSE)。
- 使用前请阅读 [DISCLAIMER.md](DISCLAIMER.md)。
- 本项目与 Google LLC 无任何关联；使用第三方客户端可能违反 Google 服务条款并导致账号限流或封禁，风险由使用者自行承担。
