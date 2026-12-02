# Architecture & Layout

## Overview

Use this file when you need to locate behavior quickly or decide where new code
belongs.

## Project Structure

- `src/app.ts`: Express app and `/sse` transport/session handling
- `src/bw/`: `bw` CLI runner plus session/unlock management
- `src/sdk/`: high-level vault operations and redaction behavior
- `src/tools/registerTools.ts`: MCP tool definitions and tool metadata
- `src/codemode/`: Code Mode (`execute` and `api` tools), the QuickJS sandbox
  runner and the JSON Schema to TypeScript generator
- `src/integration/`: compose-backed integration and end-to-end tests
- `scripts/vaultwarden-bootstrap.mjs`: Playwright bootstrap for the local test
  account

## Placement Rules

- Put transport/session behavior in `src/app.ts` or `src/bw/`
- Put Bitwarden business behavior in `src/sdk/`
- Keep tool registration and user-facing tool contracts in
  `src/tools/registerTools.ts`
- Keep Code Mode generic: it wraps the tools registered in `registerTools.ts`
  and must call their handlers, never the SDK directly, so policies stay in one
  place
- Add integration coverage under `src/integration/` when behavior depends on a
  real Vaultwarden or `bw` runtime
