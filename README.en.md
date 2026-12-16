# magpie-gemini-app

A trimmed and adapted **Magpie / OpenCode** plugin based on [ShawTim/gemini-app2api](https://github.com/ShawTim/gemini-app2api) (v1.16.3). It talks to Google Gemini App over native HTTP/2 with Google OAuth — no cookies and no browser automation.

> This is a derivative work. The protocol implementation, tool-call parser, quota queries, gateway and MCP code come from the original project: <https://github.com/ShawTim/gemini-app2api>.

## Usage

```bash
magpie plugin add .
magpie plugin --json
```

Complete OAuth through the Magpie provider flow. Optional environment variables: `GEMINI_OAUTH_CLIENT_ID`, `GEMINI_OAUTH_CLIENT_SECRET`.

## Tests

```bash
node --test test/*.test.ts
npm run typecheck
npm run lint
```

Requires Node.js >= 22. Some upstream tests depend on `devDependencies` (e.g. `openai`); run `npm install` first.

## Credits & License

- Upstream: [ShawTim/gemini-app2api](https://github.com/ShawTim/gemini-app2api)
- License: [MIT](LICENSE) (Copyright (c) 2026 shawtim)
- Terms & disclaimer: [DISCLAIMER.md](DISCLAIMER.md)
- Not affiliated with Google LLC. Use at your own risk.
