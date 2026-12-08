# copilot-proxy

Lightweight local OpenAI-compatible proxy for GitHub Copilot (TypeScript / Bun), tailored for coding agents like `tinker` using `gemini-4-neon` and other Copilot models.

## Features

- **Independent GitHub Device Flow login** (`bun run login`) with automatic fallback to `~/.config/github-copilot/apps.json` or `GITHUB_COPILOT_TOKEN`
- **Automatic Copilot Session Token caching & refresh** (refreshes 2 minutes before expiry + auto-retry on 401)
- **Smart `X-Initiator` (`user` vs `agent`)**: marks tool-call follow-up turns as `agent` so Copilot Pro+ doesn't burn extra premium requests
- **Gemini 4 compatibility**:
  - Tool JSON Schema sanitization (dedup tool names, prune invalid `required`, fix empty `object`/`array`, `prefixItems`, root unions)
  - `reasoning_opaque` capture & auto-injection across multi-turn tool calls (persisted under `~/.config/copilot-proxy/reasoning-opaque/`)
  - Maps Copilot's `reasoning_text` to OpenAI-compatible `reasoning_content`
  - Fixes SSE chunks missing `"object": "chat.completion.chunk"`
  - Automatic model policy acceptance (`POST /models/<id>/policy`)

## Usage

```bash
# 1. Sign in to GitHub Copilot (one-time)
bun run login

# 2. Check available models & quota
bun run models
bun run quota

# 3. Start local OpenAI-compatible proxy (default: http://127.0.0.1:4141)
bun run serve
# or specify a custom port:
bun run src/main.ts serve --port 4141
```

## Background Daemon (macOS LaunchAgent)

Run `copilot-proxy` as a persistent background service with auto-start on login and automatic restart on crash:

```bash
# Install & start daemon (writes ~/Library/LaunchAgents/com.copilot-proxy.agent.plist)
bun run service:install

# Manage daemon
bun run service:status
bun run service:restart
bun run service:stop
bun run service:start
bun run service:uninstall

# Tail persistent logs
bun run logs -- -f
```

## Endpoints

- `GET  /v1/models`
- `POST /v1/chat/completions` (streaming SSE & non-streaming)
- `POST /v1/responses`
- `GET  /quota`
- `GET  /health`

## Using with `tinker`

Point your OpenAI-compatible base URL to:

- **Base URL**: `http://127.0.0.1:4141/v1`
- **API Key**: any non-empty string (e.g. `copilot-proxy`)
- **Model**: `gemini-4-neon` (or `copilot/gemini-4-neon`)

## Build Standalone Binary

```bash
bun run build
./dist/copilot-proxy serve
```
