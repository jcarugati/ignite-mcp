import openapi from "../docs/openapi.json" with { type: "json" }

const REPO_URL = "https://github.com/jcarugati/ignite-mcp"

interface DocTool {
  readonly name: string
  readonly route: string
  readonly input: string
  readonly mutates: boolean
  readonly summary: string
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

const escapeHtml = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;")

const buildDocsJson = (origin: string) => ({
  name: "ignite-mcp",
  version: "0.1.0",
  description: "MCP server for the Ignite Barbell student panel on Gimnasys.",
  transport: "streamable-http",
  endpoint: `${origin}/api/mcp`,
  auth: {
    type: "bearer",
    mode: "single-user",
    oauth: false,
    header: "Authorization: Bearer <MCP_AUTH_TOKEN>",
    notes:
      "Fails closed with 500 if MCP_AUTH_TOKEN is unset; otherwise unauthenticated requests return 401 and authenticated non-POST requests return 405. Deploy your own copy or run locally over stdio to use your own Ignite account."
  },
  requiredHeaders: {
    Authorization: "Bearer <MCP_AUTH_TOKEN>",
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream"
  },
  tools: TOOLS,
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
  const clientConfig = escapeHtml(
    JSON.stringify(
      {
        mcpServers: {
          ignite: {
            type: "http",
            url: mcpUrl,
            headers: {
              Authorization: "Bearer ${IGNITE_MCP_TOKEN}"
            }
          }
        }
      },
      null,
      2
    )
  )
  const rows = TOOLS.map((tool) => {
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

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Ignite MCP — Docs</title>
  <style>
    :root { color-scheme: light dark; --bg: #fff; --fg: #111; --muted: #555; --border: #e2e2e2; --card: #f7f7f8; --code: #f0f0f2; }
    @media (prefers-color-scheme: dark) {
      :root { --bg: #0d0f12; --fg: #eef0f2; --muted: #9aa0a6; --border: #262a31; --card: #15181e; --code: #1d2129; }
    }
    * { box-sizing: border-box; }
    body { margin: 0; padding: 2rem 1.25rem 4rem; background: var(--bg); color: var(--fg); font: 15px/1.6 system-ui, -apple-system, sans-serif; }
    main { max-width: 880px; margin: 0 auto; }
    h1 { margin: 0 0 0.25rem; font-size: 1.75rem; }
    h2 { margin: 2rem 0 0.75rem; font-size: 1.15rem; border-bottom: 1px solid var(--border); padding-bottom: 0.35rem; }
    p, li { color: var(--fg); }
    .subtitle { color: var(--muted); margin: 0 0 1.25rem; }
    .links { display: flex; flex-wrap: wrap; gap: 0.75rem; margin-bottom: 1.5rem; font-size: 0.9rem; }
    .links a { color: inherit; text-decoration: none; padding: 0.25rem 0.6rem; border: 1px solid var(--border); border-radius: 6px; background: var(--card); }
    .links a:hover { border-color: var(--muted); }
    .box { padding: 0.9rem 1rem; border: 1px solid var(--border); border-radius: 8px; background: var(--card); margin: 0.75rem 0; }
    code { font: 0.88em/1.4 ui-monospace, SFMono-Regular, Menlo, monospace; background: var(--code); padding: 0.12rem 0.35rem; border-radius: 4px; }
    pre { margin: 0.75rem 0; padding: 0.9rem 1rem; border: 1px solid var(--border); border-radius: 8px; background: var(--card); overflow-x: auto; }
    pre code { background: none; padding: 0; }
    .table-wrap { overflow-x: auto; }
    table { width: 100%; border-collapse: collapse; font-size: 0.92rem; }
    th, td { text-align: left; padding: 0.55rem 0.65rem; border-bottom: 1px solid var(--border); vertical-align: top; }
    th { color: var(--muted); font-weight: 600; }
    .badge { display: inline-block; font-size: 0.75rem; font-weight: 600; padding: 0.1rem 0.45rem; border-radius: 999px; }
    .badge.read { background: #1e7e3422; color: #28a745; }
    .badge.write { background: #dc354522; color: #e55353; }
  </style>
</head>
<body>
  <main>
    <h1>Ignite MCP</h1>
    <p class="subtitle">Streamable HTTP MCP server for the Ignite Barbell student panel on Gimnasys.</p>

    <div class="links">
      <a href="${safeOrigin}/docs?format=json">JSON docs</a>
      <a href="${safeOrigin}/openapi.json">OpenAPI v${escapeHtml(openapi.info.version)}</a>
      <a href="${REPO_URL}">GitHub repo</a>
    </div>

    <h2>Endpoint &amp; Authentication</h2>
    <div class="box">
      <p style="margin:0 0 0.5rem"><strong>MCP Endpoint:</strong> <code>POST ${safeMcpUrl}</code></p>
      <p style="margin:0"><strong>Auth:</strong> Single-user static Bearer token (<code>Authorization: Bearer &lt;MCP_AUTH_TOKEN&gt;</code>). No interactive OAuth flow. Fails closed with <code>500</code> if <code>MCP_AUTH_TOKEN</code> is unset; otherwise unauthenticated requests (including opening <code>/api/mcp</code> in a browser) return <code>401</code> and authenticated non-<code>POST</code> requests return <code>405</code>. To connect your own Ignite account, deploy your own copy or run locally via stdio.</p>
    </div>

    <h2>MCP Client Config</h2>
    <pre><code>${clientConfig}</code></pre>

    <h2>Quick Test (curl)</h2>
    <p>Direct HTTP calls require <code>Authorization</code>, <code>Content-Type: application/json</code>, and <code>Accept: application/json, text/event-stream</code>:</p>
    <pre><code>curl -sS ${safeMcpUrl} \\
  -H "Authorization: Bearer \${IGNITE_MCP_TOKEN}" \\
  -H "Content-Type: application/json" \\
  -H "Accept: application/json, text/event-stream" \\
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'</code></pre>

    <h2>Tools (${TOOLS.length})</h2>
    <div class="table-wrap">
      <table>
        <thead>
          <tr><th>Tool</th><th>Mode</th><th>Upstream route</th><th>Input</th><th>Description</th></tr>
        </thead>
        <tbody>
          ${rows}
        </tbody>
      </table>
    </div>
    <p class="subtitle" style="margin-top:0.75rem">Booking dates/times have no timezone (interpret as <code>America/Argentina/Buenos_Aires</code>); notification timestamps are UTC. Booking write tools confirm state via <code>GET /api/mis-turnos</code>; <code>check_in</code> parses the <code>.g-ingreso</code> card without logging or echoing the code. Write tools never auto-retry on timeout or ambiguous responses.</p>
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
