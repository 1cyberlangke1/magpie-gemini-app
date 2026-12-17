# magpie-gemini-app

基于 [ShawTim/gemini-app2api](https://github.com/ShawTim/gemini-app2api)（v1.16.3）裁剪并适配的 **Magpie** 插件：同一插件同时提供 `gemini-app` provider（原生 HTTP/2 + Google OAuth）与工具 hook（MCP 工具）。

> 本项目是原项目的二开衍生版本，核心协议实现、工具调用解析、额度查询等代码来自原项目。原项目地址：<https://github.com/ShawTim/gemini-app2api>。

## 功能

- `gemini-app` provider：Google Gemini App 原生 HTTP/2 OAuth 接入（支持 loopback 浏览器登录与回调链接）。
- 模型：`gemini-auto`、`gemini-neon`、`gemini-carbon`、`gemini-hydrogen`、`gemini-flash-lite`，按账号订阅等级过滤。
- 5 小时 / 每周额度窗口查询（`auth.usage`）。
- Prompt 协议工具调用：严格 JSON 校验、流式发布与恢复逻辑。
- 图片输入与生成、音乐/视频生成、原生搜索。
- 插件工具 hook：`ask_gemini`、`gemini_search`、`gemini_generate_image`、`gemini_generate_music`、`gemini_generate_video`，以及通过 `native_youtube` 开关启用的 `gemini_youtube`。
- Magpie GUI 设置：Provider 编辑器 → Plugin options 提供 `accept_terms`、`image_tools`、`music_tools`、`video_tools`、`search_tools`、`native_youtube` 六个布尔开关（前五个默认开启，YouTube 默认关闭，实时生效）。
- 默认模型：Plugins → Installed → Options JSON 编辑器配置 `defaultModel`（`auto` / `gemini-neon` / `gemini-carbon` / `gemini-hydrogen` / `gemini-flash-lite`，默认 `auto`），`package.json` 的 `magpie.options` 提供 GUI 示例。

## 目录结构

```text
index.ts                 Magpie 插件入口
package.json             Magpie 插件清单与脚本
extensions/
  opencode/              provider 钩子（config/auth/provider/tool）
  mcp/                   插件工具运行时
src/                     协议、模型、工具解析与媒体能力实现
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

- **工具与服务条款开关**：打开 `gemini-app` 的 Provider 编辑器 → **Plugin options**，切换 `accept_terms`、`image_tools`、`music_tools`、`video_tools`、`search_tools`、`native_youtube`，保存后实时生效。
- **默认模型**：打开 **Plugins → Installed** 中本插件的 **Options** JSON 编辑器，设置 `{"defaultModel":"gemini-hydrogen"}`；支持 `auto`、`gemini-neon`、`gemini-carbon`、`gemini-hydrogen`、`gemini-flash-lite`，保存后宿主会重新加载插件。

也支持命令行查看/修改：

```bash
magpie plugin options . '{"accept_terms": true, "image_tools": true}'
magpie plugin options . '{"defaultModel": "gemini-hydrogen"}'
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
