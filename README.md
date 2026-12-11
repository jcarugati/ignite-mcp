# Ignite MCP

MCP server and [local CLI](#local-cli-for-agents-without-mcp) for the Ignite Barbell student panel on Gimnasys (`https://gimnasys.com/ignite`), exposing read-only queries (bookings, availability, schedules, make-up credits, payment summary, notifications, gym news) and three explicit state-changing tools (`book_slot`, `cancel_booking`, `check_in`).

## Problem

The gym panel has no public API. Its frontend calls session-protected JSON routes. An unofficial spec of those routes lives in [`docs/openapi.json`](docs/openapi.json).

## Tools

One stdio MCP server exposing seven read-only tools and three state-changing tools:

| Tool | Route | Input | Mutates state |
|------|-------|-------|---------------|
| `list_my_bookings` | `GET /api/mis-turnos` | none | No |
| `get_availability` | `GET /api/disponibilidad` | `start`, `end` (`YYYY-MM-DD`, `end >= start`) | No |
| `list_schedule` | `GET /api/horarios` | `date` (`YYYY-MM-DD`) | No |
| `get_makeup_credits` | `GET /api/turnos-a-favor` | none | No |
| `get_payment_summary` | `GET /api/pagos/resumen` | none | No |
| `list_notifications` | `GET /api/notificaciones` | none | No |
| `list_news` | `GET /noticias` (HTML) | none | No |
| `book_slot` | `POST /api/reservar` | `idTurnoDisponibilidad` (positive integer from `list_schedule`) | Yes |
| `cancel_booking` | `POST /api/cancelar` | `idReservaTurno` (positive integer from `list_my_bookings`, **not** the slot ID) | Yes |
| `check_in` | `GET /ingreso?c=<code>` (HTML) | `code?` (optional trimmed non-empty string; defaults to `IGNITE_CHECKIN_CODE`) | Yes |

### Warning: write tools (`book_slot`, `cancel_booking`, and `check_in`)

- `book_slot`, `cancel_booking`, and `check_in` modify real gym state (class bookings or gym attendance) and are annotated as destructive (`destructiveHint: true`, `readOnlyHint: false`).
- **Only call them when the user explicitly asks to perform that action** (booking/cancelling that exact slot, or checking in to the gym). Automated tests and unattended runs must never invoke them against the live `gimnasys.com` site.
- `book_slot` and `cancel_booking` are **not** an atomic reschedule: cancelling one class does not guarantee the replacement slot can be booked.
- Safety policy:
  - Never auto-retried after a timeout, network error, or ambiguous response (an exact same-origin `302` to `/ignite/login` before the request ran may re-login and retry once).
  - After every booking `POST` (success or ambiguous), the server calls `GET /api/mis-turnos` and returns `{ confirmed, response, bookings }` (plus `ambiguous: true` and `error` if the write outcome was ambiguous).
  - `check_in` validates the code server-side on `GET /ingreso?c=<code>` (no confirmation POST), parses the `.g-ingreso` HTML card into `{ status, ok, title, detail, studentName?, plan? }`, and never logs or echoes the check-in code or query string.
  - If an error response is JSON with an `error` field, that message is surfaced directly.
- Note: neither booking `POST` route nor a real check-in code has been executed against the live Gimnasys server; booking payloads/responses are inferred from the frontend and verified against the local fake server, and `/ingreso` HTML states were verified via a read-only probe without a code (`docs/openapi.json` v0.4.0 predates that read-only probe and keeps `/ingreso` documented as unvisited navigation).

## Out of scope

- Payments, profile edits, and admin functions.
- Persisting sessions or credentials to disk.

## Session handling

- Login flow: `GET /ignite/login` followed by `POST /ignite/login` (`application/x-www-form-urlencoded` with `username` and `password`). A live read-only probe verified that a successful login returns `302` with `Location: /ignite/dashboard` and sets the `gs_ignite` cookie, which is kept in memory only. (`docs/openapi.json` v0.4.0 leaves `/login` POST details marked unverified; failed login behavior also remains unverified and is assumed to redirect back to `/ignite/login`.)
- Requests use `redirect: "manual"`. On API calls, a same-origin `302` to `/ignite/login` (or a non-JSON response on GETs) triggers one re-login and one retry, then fails with a clear error.
- `Content-Type` must be JSON before parsing JSON GET responses (`list_news` checks `text/html` and parses the `.news-hero` / `.news-card` blocks from `/noticias` because Gimnasys has no `/api/noticias` JSON route). Parsed JSON is passed through with unknown fields preserved (live verification observed `total` as an integer and an extra `rechazado` field on `/api/pagos/resumen`).
- Booking dates and times carry no timezone (interpret as `America/Argentina/Buenos_Aires`); `list_notifications` timestamps (`fecha_creacion`) are UTC.
- Credentials, cookies, and check-in codes are never written to config files, argv, logs, or tool output.

## Install

1. **Prerequisites**: Node.js 24+ (tested with Node.js 26) and npm.
2. **Clone, install, build, and test**:
   ```bash
   git clone https://github.com/jcarugati/ignite-mcp.git
   cd ignite-mcp
   npm ci
   npm run build
   npm run typecheck
   npm test
   ```

## Local CLI for agents without MCP

After [installing and building](#install), run `node dist/cli.js --help` without credentials. The CLI calls Ignite directly. It needs no MCP client, server, or Bearer token. For the shorter `ignite` command, optionally run `npm link` from the built checkout.

Inject `IGNITE_USERNAME` and `IGNITE_PASSWORD` or the full `IGNITE_SESSION_COOKIE` header through the environment. Keep all secrets out of command arguments, logs, and git. Each invocation starts a fresh process.

Use the [tool names](#tools) as commands. The five reads without inputs take no arguments. Dates use `America/Argentina/Buenos_Aires`.

```bash
node dist/cli.js list_my_bookings
node dist/cli.js get_availability 2026-12-21 2026-12-27
node dist/cli.js list_schedule 2026-12-22
```

**Writes change real bookings or attendance.** Require explicit user authorization for that exact action before adding `--confirm`. There is no prompt. Use the exact argument order shown.

| Command after `node dist/cli.js` | Required input |
|---|---|
| `book_slot --slot-id ID --confirm` | Positive decimal slot ID from `list_schedule` |
| `cancel_booking --booking-id ID --confirm` | Positive decimal booking ID from `list_my_bookings` |
| `check_in --confirm` | Entrance code in `IGNITE_CHECKIN_CODE` only |

A completed command prints one JSON value to stdout and exits 0. Check `confirmed` and `ambiguous` for bookings, or `ok` and `status` for check-in. Exit 0 alone does not confirm a write. Errors go to stderr with exit 1 and empty stdout. Verify uncertain outcomes before trying again.

## Configure

### Environment variables

| Variable | Required | Purpose |
|----------|----------|---------|
| `IGNITE_USERNAME` | Yes (login mode) | Ignite Barbell account username. |
| `IGNITE_PASSWORD` | Yes (login mode) | Ignite Barbell account password. |
| `IGNITE_SESSION_COOKIE` | Alternative to user/pass | Full `Cookie` header value (`gs_ignite=<value>`) used directly without calling `/login`. |
| `IGNITE_CHECKIN_CODE` | Required for CLI `check_in`, optional for MCP | Gym entrance QR check-in code. MCP uses it when `code` is omitted. Treat as sensitive (never commit real values). |
| `IGNITE_BASE_URL` | No | Overrides `https://gimnasys.com/ignite` (mainly for local testing). |

### Generic MCP client configuration (stdio)

Configure your MCP client to spawn `node /path/to/ignite-mcp/dist/index.js` over stdio and inject the environment variables from your shell or secret manager of choice (avoid committing credentials in plaintext config files):

```json
{
  "mcpServers": {
    "ignite": {
      "command": "node",
      "args": ["/path/to/ignite-mcp/dist/index.js"],
      "env": {
        "IGNITE_USERNAME": "<your-username>",
        "IGNITE_PASSWORD": "<your-password>"
      }
    }
  }
}
```

## Deploy on Vercel

The repository includes a stateless Streamable HTTP endpoint at `api/mcp.ts` for hosting on Vercel Functions (Node.js runtime) while keeping the local stdio entrypoint (`dist/index.js`) working.

- **Single-user / static Bearer auth (no OAuth)**: each Vercel deployment serves the single Ignite account configured in its environment variables and does not implement interactive OAuth login. Opening `/api/mcp` in a browser returns `401 Unauthorized` by design; other users should deploy their own Vercel instance or run the server locally over stdio.
- **Public docs endpoints**: `GET /` and `GET /docs` serve HTML docs (or JSON with `Accept: application/json` / `?format=json`), and `GET /openapi.json` serves [`docs/openapi.json`](docs/openapi.json).

1. **Import the repository** in Vercel (Node.js 24+/26 runtime; `vercel.json` runs `npm run typecheck && npm run build`).
2. **Set sensitive environment variables** (Production and Preview):
   - `IGNITE_USERNAME` — Ignite Barbell username
   - `IGNITE_PASSWORD` — Ignite Barbell password
   - `MCP_AUTH_TOKEN` — high-entropy Bearer token required by `/api/mcp` (fails closed with HTTP `500` if unset; requests without a matching `Authorization: Bearer <token>` receive HTTP `401`)
   - `IGNITE_CHECKIN_CODE` *(optional)* — default gym entrance QR check-in code used by `check_in` when `code` is omitted (configure as sensitive; placeholder only in docs)
3. **Session behavior**: warm instances keep the in-memory `gs_ignite` cookie at module scope and reuse it across requests; cold starts re-login automatically.

### Remote MCP client configuration (Streamable HTTP)

Export your Bearer token into `IGNITE_MCP_TOKEN` (from your shell or secret manager; never commit it in plaintext config files) and point your MCP client at the remote URL:

```json
{
  "mcpServers": {
    "ignite": {
      "type": "http",
      "url": "https://ignite-mcp.vercel.app/api/mcp",
      "headers": {
        "Authorization": "Bearer ${IGNITE_MCP_TOKEN}"
      }
    }
  }
}
```

(If you deploy your own copy, replace `https://ignite-mcp.vercel.app/api/mcp` with your deployment URL.)

Direct HTTP requests to `POST /api/mcp` require `Authorization: Bearer <token>`, `Content-Type: application/json`, and `Accept: application/json, text/event-stream` (authenticated non-`POST` methods return `405`):

```bash
curl -sS https://ignite-mcp.vercel.app/api/mcp \
  -H "Authorization: Bearer ${IGNITE_MCP_TOKEN}" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

## Getting the session cookie (`IGNITE_SESSION_COOKIE`)

Gimnasys issues **no Bearer or JSON token**; the authenticated session is the `gs_ignite` cookie set by the web login form.

If you want to run the server directly with a copied browser session instead of username/password login:

1. Log in at `https://gimnasys.com/ignite` in a desktop browser.
2. Open DevTools:
   - **Chrome / Chromium**: **Application** → **Cookies** → `https://gimnasys.com` → copy the `gs_ignite` cookie value.
   - **Firefox**: **Storage** → **Cookies** → `https://gimnasys.com` → copy the `gs_ignite` cookie value.
   - Alternatively, open the **Network** tab, click any `/ignite/api/` request, and copy its `Cookie` request header.
3. Pass it in `IGNITE_SESSION_COOKIE`:
   ```bash
   IGNITE_SESSION_COOKIE="gs_ignite=<value>" node dist/index.js
   ```
   When `IGNITE_SESSION_COOKIE` is set without `IGNITE_USERNAME`/`IGNITE_PASSWORD`, the server skips `/login`. If the cookie expires (`302` to `/ignite/login`), tool calls fail with a clear `"Session expired; copy a fresh IGNITE_SESSION_COOKIE from your browser."` error.

> **Security warning**: The `gs_ignite` cookie grants the same account access as your password. Store it only in a password manager or ephemeral local environment, and **never** paste it in chat messages, git-tracked configs, or logs.

## Verification gates

```bash
npm run typecheck   # tsc --noEmit (strict, exactOptionalPropertyTypes, noUncheckedIndexedAccess)
npm run build       # tsc -p tsconfig.build.json -> dist/
npm test            # node --test test/*.test.ts (local fake HTTP server, CLI and stdio MCP tests)
```

## Stack

Node.js, TypeScript (`strict`, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`), Effect, Zod, and the official MCP TypeScript SDK (`@modelcontextprotocol/sdk`).
