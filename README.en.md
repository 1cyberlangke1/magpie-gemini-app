# magpie-gemini-app

A trimmed and adapted **Magpie** provider-only plugin based on [ShawTim/gemini-app2api](https://github.com/ShawTim/gemini-app2api) (v1.16.3). It provides the `gemini-app` provider over native HTTP/2 + Google OAuth and no longer exposes a separate tool hook/MCP tools.

> This is a derivative work. The protocol implementation, tool-call parser, quota queries and media code come from the original project: <https://github.com/ShawTim/gemini-app2api>.

## Features

- `gemini-app` provider with native Gemini App HTTP/2 OAuth (single browser login flow, automatic browser open with callback URL fallback).
- Models: `gemini-auto`, `gemini-neon`, `gemini-carbon`, `gemini-hydrogen`, `gemini-flash-lite`, filtered by account subscription tier.
- 5-hour / weekly quota windows (`auth.usage`).
- Model tool-calling protocol (tool_calls) with strict JSON validation, streaming and recovery.
- Image input and multimodal requests.
- RAM-only prefix cache: reuses `temporaryChat: true` continuation handles for exact-matching multi-turn prefixes and sends only the delta (enabled by default; set `GATEWAY_PREFIX_CACHE=0` to disable; `store:false`, images, structured output, native search/YouTube and `gemini-auto` bypass automatically; stale handles fall back to full replay before output; response header `X-Gemini-Prefix-Cache: seed|hit|miss|bypass|fallback`).
- Magpie GUI settings: Provider editor → **Plugin options** exposes `accept_terms` (accept native Gemini Terms of Service after sign-in, default on) and `prefix_cache` (enable prefix cache continuation, default on, applied live).

## Usage

```bash
magpie plugin add .
magpie plugin --json
```

Complete OAuth through the Magpie provider flow. Optional environment variables: `GEMINI_OAUTH_CLIENT_ID`, `GEMINI_OAUTH_CLIENT_SECRET`.

In the Magpie GUI:

- **Terms and cache switches**: open the `gemini-app` provider editor → **Plugin options** and toggle `accept_terms` (default on) and `prefix_cache` (default on); changes apply live.

CLI equivalent:

```bash
magpie plugin options . '{"accept_terms": true, "prefix_cache": true}'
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
