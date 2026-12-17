# magpie-gemini-app

A trimmed and adapted **Magpie** plugin based on [ShawTim/gemini-app2api](https://github.com/ShawTim/gemini-app2api) (v1.16.3). The plugin provides the `gemini-app` provider over native HTTP/2 + Google OAuth and a tool hook exposing MCP-style tools to agents.

> This is a derivative work. The protocol implementation, tool-call parser, quota queries and media code come from the original project: <https://github.com/ShawTim/gemini-app2api>.

## Features

- `gemini-app` provider with native Gemini App HTTP/2 OAuth (loopback browser login and callback URL).
- Models: `gemini-auto`, `gemini-neon`, `gemini-carbon`, `gemini-hydrogen`, `gemini-flash-lite`, filtered by account subscription tier.
- 5-hour / weekly quota windows (`auth.usage`).
- Prompt tool protocol with strict JSON validation, streaming and recovery.
- Image input/generation, music/video generation, and native search.
- Tool hook: `ask_gemini`, `gemini_search`, `gemini_generate_image`, `gemini_generate_music`, `gemini_generate_video`, and opt-in `gemini_youtube` gated by `native_youtube`.
- Magpie GUI settings: Provider editor → **Plugin options** exposes boolean switches `accept_terms`, `image_tools`, `music_tools`, `video_tools`, `search_tools`, `native_youtube` (first five default on, YouTube default off, applied live).
- Default model: **Plugins → Installed → Options** JSON editor sets `defaultModel` (`auto` / `gemini-neon` / `gemini-carbon` / `gemini-hydrogen` / `gemini-flash-lite`, default `auto`); `package.json` `magpie.options` seeds the GUI editor.

## Usage

```bash
magpie plugin add .
magpie plugin --json
```

Complete OAuth through the Magpie provider flow. Optional environment variables: `GEMINI_OAUTH_CLIENT_ID`, `GEMINI_OAUTH_CLIENT_SECRET`.

In the Magpie GUI:

- **Tool and terms switches**: open the `gemini-app` provider editor → **Plugin options** and toggle `accept_terms`, `image_tools`, `music_tools`, `video_tools`, `search_tools`, `native_youtube`; changes apply live.
- **Default model**: open **Plugins → Installed** → this plugin's **Options** JSON editor and set `{"defaultModel":"gemini-hydrogen"}`; allowed values are `auto`, `gemini-neon`, `gemini-carbon`, `gemini-hydrogen`, `gemini-flash-lite`. Saving restarts the plugin host.

CLI equivalents:

```bash
magpie plugin options . '{"accept_terms": true, "image_tools": true}'
magpie plugin options . '{"defaultModel": "gemini-hydrogen"}'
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
