import { CLI_HELP } from "../src/cli-help.ts"
import openapi from "../docs/openapi.json" with { type: "json" }

const REPO_URL = "https://github.com/jcarugati/ignite-mcp"

interface DocTool {
  readonly name: string
  readonly route: string
  readonly input: string
  readonly mutates: boolean
  readonly summary: string
}

interface DocEnvVar {
  readonly name: string
  readonly required: string
  readonly sensitive: boolean
  readonly purpose: string
}

const TOOLS: ReadonlyArray<DocTool> = [
  {
    name: "list_my_bookings",
    route: "GET /api/mis-turnos",
    input: "none",
    mutates: false,
    summary: "List upcoming booked classes (America/Argentina/Buenos_Aires)."
  },
  {
    name: "get_availability",
    route: "GET /api/disponibilidad",
    input: "start, end (YYYY-MM-DD, end >= start)",
    mutates: false,
    summary: "Check daily class availability across a date range."
  },
  {
    name: "list_schedule",
    route: "GET /api/horarios",
    input: "date (YYYY-MM-DD)",
    mutates: false,
    summary: "List class time slots and remaining spots for one day."
  },
  {
    name: "get_makeup_credits",
    route: "GET /api/turnos-a-favor",
    input: "none",
    mutates: false,
    summary: "Check available make-up class credits and expiration date."
  },
  {
    name: "get_payment_summary",
    route: "GET /api/pagos/resumen",
    input: "none",
    mutates: false,
    summary: "Read the pending payment summary without paying."
  },
  {
    name: "list_notifications",
    route: "GET /api/notificaciones",
    input: "none",
    mutates: false,
    summary: "List account notifications and unread count (UTC timestamps)."
  },
  {
    name: "list_news",
    route: "GET /noticias (HTML)",
    input: "none",
    mutates: false,
    summary: "Read gym news and announcements parsed from /noticias."
  },
  {
    name: "book_slot",
    route: "POST /api/reservar",
    input: "idTurnoDisponibilidad (positive int from list_schedule)",
    mutates: true,
    summary: "Book a real class slot. Requires explicit user authorization."
  },
  {
    name: "cancel_booking",
    route: "POST /api/cancelar",
    input: "idReservaTurno (positive int from list_my_bookings)",
    mutates: true,
    summary: "Cancel a real booking. Requires explicit user authorization."
  },
  {
    name: "check_in",
    route: "GET /ingreso?c=<code> (HTML)",
    input: "code? (optional; defaults to IGNITE_CHECKIN_CODE)",
    mutates: true,
    summary: "Record real gym attendance check-in. Only call when the user asks to check in."
  }
]

const memberSteps = (origin: string) => [
  "On ChatGPT web, install your workspace plugin or, if authorized, choose Plugins → + → Add custom MCP server. Full support depends on plan and permissions (Business or Enterprise/Edu). Personal plans, mobile and Dot support are not guaranteed.",
  `Use ${origin}/api/linked with OAuth and ChatGPT client ID metadata (CIMD). Review the warning, create and install. Other clients need operator registration. No local install or static key.`,
  "Choose Connect or invoke a tool. Verify the HTTPS host, client and callback. Only proceed if you trust this independent operator. Their server receives your password and submits it to Gimnasys for validation. Gimnasys has no OAuth.",
  "Enter your own Gimnasys username and password on the form. Optionally enter only your own entrance code from the gym QR to enable attendance. Leave it blank to disable. Never send secrets in chat.",
  "Review access and select Sign in and allow access, or Cancel. The client handles the one-use code and token. The password is discarded. The session and optional code stay encrypted server-side.",
  "Select the plugin with @ in a new chat. Try “List my upcoming bookings using list_my_bookings. Do not change anything.” Authorize each exact write separately. Check uncertain outcomes before retrying.",
  "Reconnect after one hour or earlier gym expiry. Signing in again replaces this login’s previous link and code for the client. Refresh cached tools if check-in availability changes.",
  `To disconnect or switch accounts, open ${origin}/api/disconnect and sign in with the same login to remove all its links. Remove the connection in your client too. In-flight actions cannot be recalled.`
]
const operatorSteps = [
  "Use a stable HTTPS Vercel origin on Node 24+. Run docs/links.sql in a dedicated private Neon PostgreSQL database. Use the primary endpoint and a role with schema usage and table read/write access.",
  "Set LINK_ORIGIN to the exact origin without a trailing slash. Secure LINK_DATABASE_URL (Neon connection string) and LINK_KEY (32 random bytes in hex). Separate environments, rate-limit login routes and disable sensitive request and response logging.",
  'ChatGPT uses https://chatgpt.com/oauth/client.json with https://chatgpt.com/connector_platform_oauth_redirect. Optionally register another trusted public client via LINK_CLIENTS, e.g. [{"client_id":"my-client","redirect_uri":"https://client.example/callback"}]. Exact canonical HTTPS callbacks only, without query or fragment.',
  "Verify the 401 challenge and discovery. Send the member URL as resource in both OAuth requests, with state on authorization, scope ignite, S256 PKCE and an exact callback. The token request may omit the callback but cannot change it. Forms expire in five minutes, codes in 60 seconds. Tokens last one hour without refresh. Clients can POST to /api/revoke.",
  "Use the exact same gym login, including case, for relinking and disconnection. Aliases may be separate. Expired records are rejected immediately and swept on the next form. Gimnasys receives the code in its upstream HTTPS check-in query."
]
const memberTools = TOOLS.map(tool => {
  if (!tool.mutates) return tool
  if (tool.name === "check_in") return {
    ...tool, input: "confirm: true", summary: "Only available with your own entrance code supplied during linking. Confirm each check-in."
  }
  return { ...tool, input: tool.input + ", confirm: true" }
})

const ENV_VARS: ReadonlyArray<DocEnvVar> = [
  {
    name: "IGNITE_USERNAME",
    required: "Yes (login mode)",
    sensitive: true,
    purpose: "Ignite Barbell student account username."
  },
  {
    name: "IGNITE_PASSWORD",
    required: "Yes (login mode)",
    sensitive: true,
    purpose: "Ignite Barbell student account password."
  },
  {
    name: "IGNITE_SESSION_COOKIE",
    required: "Alternative to user/pass",
    sensitive: true,
    purpose: 'Full Cookie header ("gs_ignite=<value>") copied from a browser session; skips /login.'
  },
  {
    name: "MCP_AUTH_TOKEN",
    required: "Yes (Vercel HTTP)",
    sensitive: true,
    purpose: "High-entropy static Bearer token for POST /api/mcp (generate with openssl rand -hex 32)."
  },
  {
    name: "IGNITE_CHECKIN_CODE",
    required: "Required for CLI check_in, optional for MCP",
    sensitive: true,
    purpose:
      "Default gym entrance QR check-in code (the c query parameter from /ignite/ingreso?c=<code_placeholder>) used by check_in when code is omitted."
  },
  {
    name: "IGNITE_BASE_URL",
    required: "Optional",
    sensitive: false,
    purpose: "Overrides https://gimnasys.com/ignite (mainly for local testing)."
  }
]

const LOCAL_CLI = {
  runtime: "Node.js 24+",
  commands: [`git clone ${REPO_URL}.git`, "cd ignite-mcp", "npm ci", "npm run build", "node dist/cli.js --help"],
  usage: "Run node dist/cli.js in the built checkout, or run npm link once to use ignite. Help needs no credentials.",
  auth: "Inject IGNITE_USERNAME and IGNITE_PASSWORD or the full IGNITE_SESSION_COOKIE header through the environment. No MCP server or Bearer token is needed. Keep secrets out of command arguments and logs.",
  examples: [
    "node dist/cli.js list_my_bookings",
    "node dist/cli.js get_availability 2026-12-21 2026-12-27",
    "node dist/cli.js list_schedule 2026-12-22"
  ],
  help: CLI_HELP,
  writes: "Use the exact argument order shown. --confirm is noninteractive. Only supply it when the user explicitly authorizes that exact booking, cancellation or check-in. Pass the entrance code only through IGNITE_CHECKIN_CODE.",
  output: "A completed command prints one JSON value to stdout and exits 0. Exit 0 alone does not confirm a write. Verify uncertain outcomes before trying again. Errors go to stderr with exit 1 and empty stdout."
} as const

const HTTP_CLIENT_CONFIG = {
  mcpServers: {
    ignite: {
      type: "http",
      url: "https://<your-app>.vercel.app/api/mcp",
      headers: {
        Authorization: "Bearer ${IGNITE_MCP_TOKEN}"
      }
    }
  }
} as const

const STDIO_CLIENT_CONFIG = {
  mcpServers: {
    ignite: {
      command: "node",
      args: ["/path/to/ignite-mcp/dist/index.js"],
      env: {
        IGNITE_USERNAME: "<your-username>",
        IGNITE_PASSWORD: "<your-password>"
      }
    }
  }
} as const

const SMOKE_TEST_BODY = {
  jsonrpc: "2.0",
  id: 1,
  method: "tools/list"
} as const

const SMOKE_TEST_CURL = `printf 'Authorization: Bearer %s\\n' "$IGNITE_MCP_TOKEN" | curl -sS https://<your-app>.vercel.app/api/mcp \\
  -H @- \\
  -H "Content-Type: application/json" \\
  -H "Accept: application/json, text/event-stream" \\
  -d '${JSON.stringify(SMOKE_TEST_BODY)}'`

const HTTP_CLIENT_NOTES = {
  claudeCode:
    "In Claude Code (.mcp.json), uses ${IGNITE_MCP_TOKEN} header expansion as shown above (Claude Desktop uses the local stdio path below).",
  cursor: "Use ${env:IGNITE_MCP_TOKEN} inside headers instead of ${IGNITE_MCP_TOKEN}.",
  hermes: "Configure remote MCP servers under mcp_servers: in config.yaml (not mcpServers JSON)."
} as const

const escapeHtml = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;")

const HTTP_CLIENT_CONFIG_HTML = escapeHtml(JSON.stringify(HTTP_CLIENT_CONFIG, null, 2))
const STDIO_CLIENT_CONFIG_HTML = escapeHtml(JSON.stringify(STDIO_CLIENT_CONFIG, null, 2))
const SMOKE_TEST_CURL_HTML = escapeHtml(SMOKE_TEST_CURL)

const buildDocsJson = (origin: string) => ({
  name: "ignite-mcp",
  version: "0.1.0",
  description: "MCP server for the Ignite Barbell student panel on Gimnasys.",
  transport: "streamable-http",
  endpoint: `${origin}/api/linked`,
  auth: { type: "oauth2", grant: "authorization_code", pkce: "S256", scope: "ignite", expiresIn: 3600 },
  privateHermes: {
    endpoint: `${origin}/api/mcp`,
    tools: TOOLS,
    type: "bearer",
    mode: "single-user",
    oauth: false,
    header: "Authorization: Bearer <MCP_AUTH_TOKEN>",
    notes:
      "Fails closed with 500 if MCP_AUTH_TOKEN is unset; otherwise unauthenticated requests return 401 and authenticated non-POST requests return 405."
  },
  requiredHeaders: {
    Authorization: "Bearer <OAuth access token>",
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream"
  },
  envVars: ENV_VARS,
  setup: {
    members: memberSteps(origin),
    operator: operatorSteps,
    localCli: LOCAL_CLI,
    vercelRemoteHttp: {
      mode: "private single-user only",
      runtime: "Node.js 24+",
      repository: REPO_URL,
      tokenCommand: "openssl rand -hex 32",
      sensitiveEnvVars: ["IGNITE_USERNAME", "IGNITE_PASSWORD", "MCP_AUTH_TOKEN", "IGNITE_CHECKIN_CODE"],
      smokeTest: {
        body: SMOKE_TEST_BODY,
        curl: SMOKE_TEST_CURL,
        expected: `HTTP 200 listing all ${TOOLS.length} tools including check_in`
      },
      clientConfigTemplate: HTTP_CLIENT_CONFIG,
      clientNotes: HTTP_CLIENT_NOTES
    },
    localStdio: {
      runtime: "Node.js 24+",
      commands: [`git clone ${REPO_URL}.git`, "cd ignite-mcp", "npm install", "npm run build"],
      authOptions: [
        "IGNITE_USERNAME + IGNITE_PASSWORD (automatic login and in-memory gs_ignite cookie refresh)",
        'IGNITE_SESSION_COOKIE: copy the bare gs_ignite value from Chrome (Application -> Cookies) or Firefox (Storage -> Cookies) and pass "gs_ignite=<value>", OR copy the full Cookie header from the Network tab and pass it verbatim without repeating gs_ignite=. Gimnasys issues no JSON/Bearer token and gs_ignite grants full account access.'
      ],
      optionalCheckInEnv: "IGNITE_CHECKIN_CODE",
      clientConfigTemplate: STDIO_CLIENT_CONFIG,
      envNotes:
        "Replace placeholder values or reference your MCP client's secret/env expansion; only add IGNITE_CHECKIN_CODE if you have a real gym entrance QR code."
    }
  },
  security: [
    "Never paste or commit passwords, gs_ignite cookies, MCP_AUTH_TOKEN, or real gym QR check-in codes in git, chat, plaintext configs, or logs.",
    "book_slot, cancel_booking, and check_in mutate real gym state (bookings or attendance) and must only be invoked when explicitly requested by the user.",
    "Gimnasys issues no Bearer/JSON token; the gs_ignite session cookie grants full account access."
  ],
  tools: memberTools,
  links: {
    docsHtml: `${origin}/docs`,
    docsJson: `${origin}/docs?format=json`,
    openapi: `${origin}/openapi.json`,
    repository: REPO_URL
  }
})

const buildDocsHtml = (origin: string): string => {
  const mcpUrl = `${origin}/api/mcp`
  const safeMcpUrl = escapeHtml(mcpUrl)
  const safeOrigin = escapeHtml(origin)
  const toolRows = memberTools.map((tool) => {
    const badge = tool.mutates
      ? '<span class="badge write">Write</span>'
      : '<span class="badge read">Read</span>'
    return `<tr>
      <td><code>${escapeHtml(tool.name)}</code></td>
      <td>${badge}</td>
      <td><code>${escapeHtml(tool.route)}</code></td>
      <td><code>${escapeHtml(tool.input)}</code></td>
      <td>${escapeHtml(tool.summary)}</td>
    </tr>`
  }).join("\n")
  const envRows = ENV_VARS.map((envVar) => {
    const badge = envVar.sensitive
      ? '<span class="badge write">Sensitive</span>'
      : '<span class="badge read">Public</span>'
    return `<tr>
      <td><code>${escapeHtml(envVar.name)}</code></td>
      <td>${escapeHtml(envVar.required)}</td>
      <td>${badge}</td>
      <td>${escapeHtml(envVar.purpose)}</td>
    </tr>`
  }).join("\n")

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Ignite MCP — Setup &amp; Docs</title>
  <style>
    :root { color-scheme: light dark; --bg: #fff; --fg: #111; --muted: #555; --border: #e2e2e2; --card: #f7f7f8; --code: #f0f0f2; --link: #1a66d6; --warn-bg: #fff8eb; --warn-border: #e5a93c; }
    @media (prefers-color-scheme: dark) {
      :root { --bg: #0d0f12; --fg: #eef0f2; --muted: #9aa0a6; --border: #262a31; --card: #15181e; --code: #1d2129; --link: #7cb3ff; --warn-bg: #261e12; --warn-border: #c98b2b; }
    }
    * { box-sizing: border-box; }
    body { margin: 0; padding: 2rem 1.25rem 4rem; background: var(--bg); color: var(--fg); font: 15px/1.6 system-ui, -apple-system, sans-serif; }
    a { color: var(--link); }
    main { max-width: 900px; margin: 0 auto; }
    h1 { margin: 0 0 0.25rem; font-size: 1.75rem; }
    h2 { margin: 2.25rem 0 0.75rem; font-size: 1.2rem; border-bottom: 1px solid var(--border); padding-bottom: 0.35rem; }
    h3 { margin: 1.4rem 0 0.5rem; font-size: 1.02rem; }
    p, li { color: var(--fg); overflow-wrap: anywhere; }
    ol, ul { padding-left: 1.35rem; margin: 0.5rem 0 0.9rem; }
    li { margin: 0.35rem 0; }
    .subtitle { color: var(--muted); margin: 0 0 1.25rem; }
    .links { display: flex; flex-wrap: wrap; gap: 0.55rem; margin-bottom: 1.5rem; font-size: 0.9rem; }
    .links a { color: inherit; text-decoration: none; padding: 0.28rem 0.65rem; border: 1px solid var(--border); border-radius: 6px; background: var(--card); }
    .links a:hover { border-color: var(--muted); }
    .box { padding: 0.95rem 1.05rem; border: 1px solid var(--border); border-radius: 8px; background: var(--card); margin: 0.75rem 0; }
    .warn { padding: 0.95rem 1.05rem; border: 1px solid var(--warn-border); border-left-width: 4px; border-radius: 8px; background: var(--warn-bg); margin: 0.85rem 0; }
    code { font: 0.88em/1.45 ui-monospace, SFMono-Regular, Menlo, monospace; background: var(--code); padding: 0.12rem 0.35rem; border-radius: 4px; overflow-wrap: anywhere; }
    pre { margin: 0.65rem 0 0.9rem; padding: 0.9rem 1rem; border: 1px solid var(--border); border-radius: 8px; background: var(--card); overflow-x: auto; max-width: 100%; }
    pre code { background: none; padding: 0; overflow-wrap: normal; white-space: pre; }
    .table-wrap { overflow-x: auto; -webkit-overflow-scrolling: touch; margin: 0.5rem 0; }
    table { width: 100%; border-collapse: collapse; font-size: 0.92rem; min-width: 560px; }
    th, td { text-align: left; padding: 0.55rem 0.65rem; border-bottom: 1px solid var(--border); vertical-align: top; }
    th { color: var(--muted); font-weight: 600; white-space: nowrap; }
    td code { overflow-wrap: normal; }
    .badge { display: inline-block; font-size: 0.75rem; font-weight: 600; padding: 0.1rem 0.45rem; border-radius: 999px; white-space: nowrap; }
    .badge.read { background: #1e7e3422; color: #28a745; }
    .badge.write { background: #dc354522; color: #e55353; }
    @media (max-width: 640px) {
      body { padding: 1.25rem 0.9rem 3rem; font-size: 14.5px; }
      h1 { font-size: 1.45rem; }
      h2 { font-size: 1.1rem; }
    }
  </style>
</head>
<body>
  <main>
    <h1>Ignite MCP</h1>
    <p class="subtitle">MCP server (Streamable HTTP &amp; stdio) for the Ignite Barbell student panel on Gimnasys.</p>

    <div class="links">
      <a href="#members">Connect your account</a>
      <a href="#operator">Operator setup</a>
      <a href="#setup-vercel">Private Hermes</a>
      <a href="#setup-stdio">Run locally (stdio)</a>
      <a href="#setup-cli">Local CLI</a>
      <a href="#env-vars">Environment variables</a>
      <a href="#tools">Tools (${TOOLS.length})</a>
      <a href="#security">Security</a>
      <a href="${safeOrigin}/docs?format=json">JSON docs</a>
      <a href="${safeOrigin}/openapi.json">OpenAPI v${escapeHtml(openapi.info.version)}</a>
      <a href="${REPO_URL}">GitHub repo</a>
    </div>

    <h2 id="members">Connect your own account</h2>
    <div class="box"><strong>Member URL</strong> <code>${safeOrigin}/api/linked</code></div>
    <ol>${memberSteps(origin).map(step => `<li>${escapeHtml(step)}</li>`).join("")}</ol>
    <a href="${safeOrigin}/api/disconnect">Disconnect my account</a>

    <h2 id="operator">Operator setup for members</h2>
    <ol>${operatorSteps.map(step => `<li>${escapeHtml(step)}</li>`).join("")}</ol>
    <a href="${REPO_URL}/blob/HEAD/docs/links.sql">Database schema</a> ·
    <a href="https://developers.openai.com/plugins/build/auth">ChatGPT authentication</a>
    <h2>Private Hermes and local alternatives</h2>
    <div class="box">
      <p style="margin:0 0 0.5rem"><strong>MCP Endpoint:</strong> <code>POST ${safeMcpUrl}</code></p>
      <p style="margin:0"><strong>Auth:</strong> Single-user static Bearer token (<code>Authorization: Bearer &lt;MCP_AUTH_TOKEN&gt;</code>). Private operator account only. Never share this token with members. Fails closed with <code>500</code> if <code>MCP_AUTH_TOKEN</code> is unset; otherwise unauthenticated requests (including opening <code>/api/mcp</code> in a browser) return <code>401</code> and authenticated non-<code>POST</code> requests return <code>405</code>.</p>
    </div>

    <h2>End-to-End Setup</h2>
    <p>Use Vercel for remote MCP, stdio for local MCP, or the local CLI for agents without MCP support.</p>

    <h3 id="setup-vercel">Path 1 — Private Vercel deployment (single user)</h3>
    <ol>
      <li><strong>Fork or import the repo:</strong> import <a href="${REPO_URL}"><code>jcarugati/ignite-mcp</code></a> into Vercel using the <strong>Node.js 24+</strong> runtime. <code>vercel.json</code> runs <code>npm run typecheck &amp;&amp; npm run build</code> automatically.</li>
      <li><strong>Generate a strong Bearer token</strong> for <code>MCP_AUTH_TOKEN</code>:
        <pre><code>openssl rand -hex 32</code></pre>
      </li>
      <li><strong>Set Sensitive Environment Variables</strong> in Vercel only in your private environment:
        <ul>
          <li><code>IGNITE_USERNAME</code> — your Ignite Barbell student username.</li>
          <li><code>IGNITE_PASSWORD</code> — your Ignite Barbell student password.</li>
          <li><code>MCP_AUTH_TOKEN</code> — the random Bearer token generated above.</li>
          <li><code>IGNITE_CHECKIN_CODE</code> <em>(optional)</em> — the <code>c</code> query parameter from the gym entrance QR URL (<code>/ignite/ingreso?c=&lt;code_placeholder&gt;</code>), used as the default when <code>check_in</code> is called without <code>code</code>. Never commit real codes.</li>
        </ul>
        <p class="subtitle" style="margin:0.35rem 0 0">Warm Vercel instances reuse the in-memory <code>gs_ignite</code> cookie across requests; cold starts re-login automatically.</p>
      </li>
      <li><strong>Deploy and smoke-test your own deployment</strong> with <code>curl</code> (direct HTTP calls require <code>Authorization</code>, <code>Content-Type: application/json</code>, and <code>Accept: application/json, text/event-stream</code>):
        <pre><code>${SMOKE_TEST_CURL_HTML}</code></pre>
        <p class="subtitle" style="margin:0">Point the URL at your own Vercel deployment (never send your token to someone else's host). Expect HTTP <code>200</code> listing all ${TOOLS.length} tools including <code>check_in</code>.</p>
      </li>
      <li><strong>Configure your MCP client (Claude Code, Cursor, Hermes, etc.):</strong>
        <pre><code>${HTTP_CLIENT_CONFIG_HTML}</code></pre>
        <ul>
          <li><strong>Claude Code:</strong> ${escapeHtml(HTTP_CLIENT_NOTES.claudeCode)}</li>
          <li><strong>Cursor:</strong> ${escapeHtml(HTTP_CLIENT_NOTES.cursor)}</li>
          <li><strong>Hermes:</strong> ${escapeHtml(HTTP_CLIENT_NOTES.hermes)}</li>
        </ul>
      </li>
    </ol>

    <h3 id="setup-stdio">Path 2 — Run locally via stdio</h3>
    <ol>
      <li><strong>Clone, install, and build</strong> (requires Node.js 24+):
        <pre><code>git clone ${REPO_URL}.git
cd ignite-mcp
npm install
npm run build</code></pre>
      </li>
      <li><strong>Choose an Ignite authentication mode:</strong>
        <ul>
          <li><strong>Option A — Username &amp; password (recommended):</strong> set <code>IGNITE_USERNAME</code> and <code>IGNITE_PASSWORD</code>. The server logs in via <code>/ignite/login</code>, keeps <code>gs_ignite</code> in memory only, and automatically re-logs in once on session expiry.</li>
          <li><strong>Option B — Browser session cookie (<code>IGNITE_SESSION_COOKIE</code>):</strong> Gimnasys issues <strong>no JSON or Bearer token</strong>; authentication is the <code>gs_ignite</code> web cookie (which grants <strong>full account access</strong>, equivalent to your password):
            <ol>
              <li>Log in at <code>https://gimnasys.com/ignite</code> in a desktop browser.</li>
              <li>Copy your session cookie:
                <ul>
                  <li><strong>Chrome / Chromium:</strong> DevTools → <strong>Application</strong> → <strong>Cookies</strong> → <code>https://gimnasys.com</code> → copy the bare <code>gs_ignite</code> value, then pass <code>IGNITE_SESSION_COOKIE="gs_ignite=&lt;value&gt;"</code>.</li>
                  <li><strong>Firefox:</strong> DevTools → <strong>Storage</strong> → <strong>Cookies</strong> → <code>https://gimnasys.com</code> → copy the bare <code>gs_ignite</code> value, then pass <code>IGNITE_SESSION_COOKIE="gs_ignite=&lt;value&gt;"</code>.</li>
                  <li><strong>Network tab (any browser):</strong> click any <code>/ignite/api/</code> request and copy its full <code>Cookie</code> request header; it already starts with <code>gs_ignite=</code>, so pass it verbatim (<code>IGNITE_SESSION_COOKIE="&lt;copied-cookie-header&gt;"</code>) without adding <code>gs_ignite=</code> again.</li>
                </ul>
              </li>
              <li>When <code>IGNITE_SESSION_COOKIE</code> is set without username/password, <code>/login</code> is skipped and expired cookies fail with a clear prompt to copy a fresh cookie.</li>
            </ol>
          </li>
        </ul>
      </li>
      <li><strong>Optional check-in code:</strong> set <code>IGNITE_CHECKIN_CODE</code> to the <code>c</code> query parameter from <code>/ignite/ingreso?c=&lt;code_placeholder&gt;</code> so <code>check_in</code> can run without passing <code>code</code> each time.</li>
      <li><strong>Configure your stdio MCP client</strong> (replace placeholders or use your client's env/secret expansion rather than committing plaintext credentials):
        <pre><code>${STDIO_CLIENT_CONFIG_HTML}</code></pre>
        <p class="subtitle" style="margin:0">If your client inherits shell variables, omit the <code>env</code> block (or use your client's env-ref syntax) instead of leaving literal placeholders. For cookie mode, replace <code>IGNITE_USERNAME</code> and <code>IGNITE_PASSWORD</code> with <code>"IGNITE_SESSION_COOKIE": "gs_ignite=&lt;value&gt;"</code>. Only add <code>"IGNITE_CHECKIN_CODE": "&lt;code_placeholder&gt;"</code> if you have a real gym QR code.</p>
      </li>
    </ol>

    <h3 id="setup-cli">Path 3 — Local CLI for agents without MCP</h3>
    <ol>
      <li><strong>Install and build</strong> with ${LOCAL_CLI.runtime}. ${escapeHtml(LOCAL_CLI.usage)}
        <pre><code>${escapeHtml(LOCAL_CLI.commands.join("\n"))}</code></pre>
      </li>
      <li><strong>Authenticate and run a read.</strong> ${escapeHtml(LOCAL_CLI.auth)}
        <pre><code>${escapeHtml(LOCAL_CLI.examples.join("\n"))}</code></pre>
      </li>
      <li><strong>Check the result.</strong> ${escapeHtml(LOCAL_CLI.output)}</li>
    </ol>
    <div class="warn"><strong>Write safety.</strong> ${escapeHtml(LOCAL_CLI.writes)}</div>
    <pre><code>${escapeHtml(CLI_HELP)}</code></pre>

    <h2 id="env-vars">Private and local environment variables</h2>
    <div class="table-wrap">
      <table>
        <thead>
          <tr><th>Variable</th><th>Required</th><th>Sensitivity</th><th>Purpose</th></tr>
        </thead>
        <tbody>
          ${envRows}
        </tbody>
      </table>
    </div>

    <h2 id="tools">Member tools (${TOOLS.length})</h2>
    <p>Member inputs are shown below. Private MCP omits confirm and accepts an optional check-in code or its private default.</p>
    <div class="table-wrap">
      <table>
        <thead>
          <tr><th>Tool</th><th>Mode</th><th>Upstream route</th><th>Input</th><th>Description</th></tr>
        </thead>
        <tbody>
          ${toolRows}
        </tbody>
      </table>
    </div>
    <p class="subtitle" style="margin-top:0.75rem">Booking dates/times have no timezone (interpret as <code>America/Argentina/Buenos_Aires</code>); notification timestamps are UTC. Booking write tools confirm state via <code>GET /api/mis-turnos</code>; <code>check_in</code> parses the <code>.g-ingreso</code> card without logging or echoing the code. Write tools never auto-retry on timeout or ambiguous responses.</p>

    <h2 id="security">Security &amp; Write Safety</h2>
    <div class="warn">
      <ul style="margin:0">
        <li><strong>Protect secrets:</strong> never paste or commit Ignite passwords, <code>gs_ignite</code> session cookies, <code>MCP_AUTH_TOKEN</code>, or real gym entrance QR check-in codes in git, plaintext configs, chat messages, or logs.</li>
        <li><strong>Session cookie = password:</strong> Gimnasys has no Bearer/JSON API token; <code>gs_ignite</code> grants full access to your Ignite account.</li>
        <li><strong>Destructive write tools:</strong> <code>book_slot</code>, <code>cancel_booking</code>, and <code>check_in</code> mutate real gym bookings or attendance (<code>readOnlyHint: false</code>, <code>destructiveHint: true</code>). Only invoke them when explicitly requested by the user, and never run them against live <code>gimnasys.com</code> in automated tests.</li>
      </ul>
    </div>
  </main>
</body>
</html>`
}

const acceptQuality = (accept: string, target: string): number => {
  const [targetType] = target.split("/")
  let bestSpecificity = 0
  let bestQ = -1
  for (const part of accept.split(",")) {
    const [rawRange, ...params] = part.trim().toLowerCase().split(";")
    const range = rawRange?.trim()
    const specificity =
      range === target ? 3 : range === `${targetType}/*` ? 2 : range === "*/*" ? 1 : 0
    if (specificity === 0) continue
    let q = 1
    for (const param of params) {
      const [key, val] = param.trim().split("=")
      if (key === "q" && val !== undefined) {
        const parsed = Number.parseFloat(val)
        q = Number.isFinite(parsed) && parsed >= 0 && parsed <= 1 ? parsed : 0
      }
    }
    if (specificity > bestSpecificity || (specificity === bestSpecificity && q > bestQ)) {
      bestSpecificity = specificity
      bestQ = q
    }
  }
  return bestQ
}

const wantsJson = (request: Request, url: URL): boolean => {
  const format = url.searchParams.get("format")?.toLowerCase()
  if (format === "json") return true
  if (format === "html") return false
  const accept = request.headers.get("accept") ?? ""
  const jsonQ = acceptQuality(accept, "application/json")
  if (jsonQ <= 0) return false
  const htmlQ = acceptQuality(accept, "text/html")
  return jsonQ > htmlQ
}

export const handleDocsRequest = (request: Request): Response => {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return Response.json(
      { error: "Method not allowed." },
      { status: 405, headers: { allow: "GET, HEAD" } }
    )
  }

  const url = new URL(request.url)
  const format = url.searchParams.get("format")?.toLowerCase()
  const baseHeaders = {
    "cache-control": "public, max-age=300",
    "x-content-type-options": "nosniff"
  }

  if (format === "openapi" || url.pathname === "/openapi.json") {
    const body = request.method === "HEAD" ? null : JSON.stringify(openapi, null, 2)
    return new Response(body, {
      status: 200,
      headers: {
        ...baseHeaders,
        "content-type": "application/json; charset=utf-8"
      }
    })
  }

  if (wantsJson(request, url)) {
    const body = request.method === "HEAD" ? null : JSON.stringify(buildDocsJson(url.origin), null, 2)
    return new Response(body, {
      status: 200,
      headers: {
        ...baseHeaders,
        "content-type": "application/json; charset=utf-8",
        vary: "Accept"
      }
    })
  }

  const body = request.method === "HEAD" ? null : buildDocsHtml(url.origin)
  return new Response(body, {
    status: 200,
    headers: {
      ...baseHeaders,
      "content-type": "text/html; charset=utf-8",
      vary: "Accept"
    }
  })
}

export default {
  fetch: handleDocsRequest
}
