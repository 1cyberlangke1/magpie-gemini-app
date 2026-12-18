# magpie-gemini-app

[简体中文](README.md) | English

[![CI](https://github.com/1cyberlangke1/magpie-gemini-app/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/1cyberlangke1/magpie-gemini-app/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/magpie-gemini-app.svg)](https://www.npmjs.com/package/magpie-gemini-app)
[![npm downloads](https://img.shields.io/npm/dm/magpie-gemini-app.svg)](https://www.npmjs.com/package/magpie-gemini-app)
[![Last commit](https://img.shields.io/github/last-commit/1cyberlangke1/magpie-gemini-app.svg)](https://github.com/1cyberlangke1/magpie-gemini-app/commits/main)
[![Node](https://img.shields.io/node/v/magpie-gemini-app.svg)](https://www.npmjs.com/package/magpie-gemini-app)
[![License](https://img.shields.io/github/license/1cyberlangke1/magpie-gemini-app.svg)](LICENSE)
[![GitHub stars](https://img.shields.io/github/stars/1cyberlangke1/magpie-gemini-app.svg)](https://github.com/1cyberlangke1/magpie-gemini-app)

A **Magpie** plugin based on [ShawTim/gemini-app2api](https://github.com/ShawTim/gemini-app2api). The same package provides the `gemini-app` provider over native HTTP/2 + Google OAuth and a tool hook (`ask_gemini`, `gemini_search`, image/music/video generation, `gemini_youtube`) that reuses the same Magpie sign-in.

> This is a derivative work. The protocol implementation, tool-call parser, quota queries and media code come from the original project: <https://github.com/ShawTim/gemini-app2api>.

> [!WARNING]
> This project is built with Vibe Coding. It is not necessarily maintained regularly, and stability or availability is not guaranteed. Google may change the Gemini App API or trigger risk controls at any time; evaluate the risks yourself and do not rely on it for important or critical use.

## Features

- `gemini-app` provider with native Gemini App HTTP/2 OAuth (single browser login flow, automatic browser open with callback URL fallback).
- Models: `gemini-auto`, `gemini-neon`, `gemini-carbon`, `gemini-hydrogen`, `gemini-flash-lite`, filtered by account subscription tier.
- 5-hour / weekly quota windows (`auth.usage`).
- Model tool-calling protocol (tool_calls) with strict JSON validation, streaming and recovery.
- Image input and multimodal requests.
- Prefix cache (pure-LRU continuation cache): reuses `temporaryChat: true` continuation handles for exact-matching multi-turn prefixes and sends only the delta (enabled by default with no time-based expiry and LRU eviction; set `GATEWAY_PREFIX_CACHE=0` to disable; supports `store: false` requests; structured output, native search/YouTube and `gemini-auto` bypass automatically; images/audio/video/files are hashed by content and attached to delta turns instead of bypassing; stale handles fall back to full replay before output; response headers `X-Gemini-Prefix-Cache: seed|hit|miss|bypass|fallback` and `X-Gemini-Prefix-Cache-Reason`).
- Tool hook: `ask_gemini`, `gemini_search`, `gemini_generate_image`, `gemini_generate_music`, `gemini_generate_video`, `gemini_youtube`. Tools read/refresh the same sign-in through Magpie's injected `client.auth.lock` and are exposed via Magpie's Plugin tools (`/mcp/magpie/tools`) and per-plugin Library MCP server.
- Tool switches: the plugin settings page exposes six tool switches; a disabled tool is not exposed to Magpie. Per-agent visibility is still managed in Library → MCP.
- Dedicated settings page: the sidebar **Gemini App** page provides a GUI for the default model (`auto` / `gemini-auto` / `gemini-neon` / `gemini-carbon` / `gemini-hydrogen` / `gemini-flash-lite`), six tool switches, `acceptTerms` (accept native Gemini Terms of Service after sign-in) and `prefixCache` (enable prefix cache continuation). Saving reloads the plugin host so the new settings take effect. Settings are no longer placed in the provider editor's Plugin options.

## Usage

```bash
magpie plugin add .
magpie plugin --json
```

Complete OAuth through the Magpie provider flow. Optional environment variables: `GEMINI_OAUTH_CLIENT_ID`, `GEMINI_OAUTH_CLIENT_SECRET`.

In the Magpie GUI:

- **Plugin settings page**: open the sidebar **Gemini App** page to set the default model, six tool switches, `acceptTerms` and `prefixCache`. Saving reloads the plugin host and applies the settings from the next request.
- **Per-agent tool visibility**: still managed by Magpie under **Plugins → Installed** (Tools for agents / hidden) and **Library → MCP** (per-agent / per-tool switches).

CLI equivalent (same plugin options as the settings page):

```bash
magpie plugin options . '{"defaultModel":"gemini-hydrogen","acceptTerms":true,"prefixCache":true,"tools":{"gemini_youtube":false}}'
```

## Tests

```bash
npm test
npm run typecheck
npm run lint
```

Requires Node.js >= 22. Run `npm install` first; `npm test` runs the suites under `test/` and `native-wire/test/`.

## Credits & License

- Upstream: [ShawTim/gemini-app2api](https://github.com/ShawTim/gemini-app2api)
- License: [MIT](LICENSE) (Copyright (c) 2026 shawtim)
- Not affiliated with Google LLC. Use at your own risk.
