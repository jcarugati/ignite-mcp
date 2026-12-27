import { neon } from "@neondatabase/serverless"
import { OAuthClientInformationFullSchema, type OAuthMetadata, type OAuthProtectedResourceMetadata } from "@modelcontextprotocol/sdk/shared/auth.js"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as ManagedRuntime from "effect/ManagedRuntime"
import * as Redacted from "effect/Redacted"
import { z } from "zod"
import { BOOKING_BUSY, codeForms, DEFAULT_BASE_URL, IgniteClient, IgniteApiError } from "./client.ts"
import { serveMcp } from "./http.ts"
import { lifetime, links, scope, type Authorization, type Client, type Query } from "./links.ts"
import { loginPage, page } from "./link-page.ts"

const chat = "https://chatgpt.com/oauth/client.json"
const callback = "https://chatgpt.com/connector_platform_oauth_redirect"
const cookieName = (csrf: string) => `__Host-ignite-${csrf}`
const redirects = z.array(z.object({
  client_id: z.string().min(1).max(256).regex(/^[!-~]+$/).refine(id => id !== chat),
  redirect_uri: z.url({ protocol: /^https$/ }).refine(uri => {
    const url = new URL(uri)
    return !url.username && !url.password && !/[?#*]/.test(uri) && url.href === uri
  })
}))

async function verifyChat(fetchMetadata: typeof fetch) {
  const res = await fetchMetadata(chat, { redirect: "error", signal: AbortSignal.timeout(5000) })
  if (!res.ok) return false
  const info = OAuthClientInformationFullSchema.extend({
    token_endpoint_auth_methods_supported: z.array(z.string())
  }).parse(await res.json())
  return info.client_id === chat && info.redirect_uris.includes(callback) &&
    info.token_endpoint_auth_methods_supported.includes("none") &&
    info.grant_types?.includes("authorization_code") && info.response_types?.includes("code")
}

// The sign-in form is opened by people, so its errors are pages.
const startAgain = () => page("Form not accepted", "<p>It expired, was already used, or a field was not valid. Start again from your client or the disconnect page. For the entrance code, enter only the code, not the full link.</p>", 400)
const tooMany = () => page("Too many attempts", "<p>Wait a few minutes, then start again from your client or the disconnect page.</p>", 429)
const failure = (error = "invalid_request", status = 400) => Response.json({ error }, { status })
const unique = (params: URLSearchParams) => params.size === new Set(params.keys()).size
const randomId = /^[A-Za-z0-9_-]{43}$/
const fields = (params: URLSearchParams): Client => ({
  client_id: params.get("client_id") ?? "", redirect_uri: params.get("redirect_uri") ?? ""
})

interface Options {
  issuer: string
  key: Buffer
  query: Query
  clients?: unknown
  gym?: string
  fetchMetadata?: typeof fetch
}

export function hosted({ issuer, key, query, clients = [], gym = DEFAULT_BASE_URL, fetchMetadata = fetch }: Options) {
  if (key.length !== 32 || new URL(issuer).origin !== issuer || !issuer.startsWith("https://")) throw Error()
  const registered = [{ client_id: chat, redirect_uri: callback }, ...redirects.parse(clients)]
  const allowed = (client: Client) => registered.some(c =>
    c.client_id === client.client_id && c.redirect_uri === client.redirect_uri)
  const resource = issuer + "/api/linked"
  const store = links(query, key, resource)
  const challenge = `Bearer resource_metadata="${issuer}/.well-known/oauth-protected-resource/api/linked", scope="${scope}"`
  const unauthorized = (invalid: boolean) => Response.json({ error: "Link your Ignite account again." }, {
    status: 401, headers: { "www-authenticate": challenge + (invalid ? ', error="invalid_token"' : "") }
  })
  const redirect = (auth: Authorization, result: { error: string } | { code: string }) => {
    const params = new URLSearchParams({ ...result, state: auth.state, iss: issuer })
    return new Response(null, { status: 303, headers: { location: auth.redirect_uri + "?" + params } })
  }

  async function authorize(p: URLSearchParams, disconnect: boolean) {
    let auth: Authorization | null = null
    if (!disconnect) {
      const client = fields(p)
      const state = p.get("state")
      const code_challenge = p.get("code_challenge")
      if (!allowed(client) || !state || state.length > 2048 || !code_challenge ||
          !randomId.test(code_challenge) || p.get("code_challenge_method") !== "S256" ||
          p.get("response_type") !== "code" || p.get("resource") !== resource ||
          (p.get("scope") ?? scope) !== scope) return failure()
      if (client.client_id === chat && !await verifyChat(fetchMetadata)) return failure("invalid_client")
      auth = { ...client, state, code_challenge }
    }
    const { csrf, cookie } = await store.start(auth)
    const label = auth?.client_id === chat ? "ChatGPT" : auth?.client_id
    const res = loginPage(csrf, label, auth ? new URL(auth.redirect_uri).origin : "")
    res.headers.set("set-cookie", `${cookieName(csrf)}=${cookie}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=300`)
    return res
  }

  async function submit(req: Request, p: URLSearchParams, csrf: string) {
    const prefix = cookieName(csrf) + "="
    const cookie = req.headers.get("cookie")?.split(/;\s*/).find(c => c.startsWith(prefix))?.slice(prefix.length)
    if (!cookie) return startAgain()
    const auth = await store.consume(csrf, cookie)
    if (auth === undefined || (auth && !allowed(auth))) return startAgain()
    if (p.get("decision") === "deny") return auth ? redirect(auth, { error: "access_denied" }) : page("Cancelled", "")
    const username = p.get("username")?.trim()
    const password = p.get("password")
    const entrance = p.get("entrance")?.trim() ?? ""
    if (entrance.length > 512 || /[\r\n]|:\/\//.test(entrance)) return startAgain()
    if (p.get("decision") !== "approve" || !username || username.length > 254 || !password || password.length > 1024) return startAgain()
    if (!await store.allowAttempt("login", username.toLowerCase(), 8)) return tooMany()
    const result = await Effect.runPromiseExit(IgniteClient.use(c => c.loginSession).pipe(
      Effect.provide(IgniteClient.makeLayer({ baseUrl: gym, username: Redacted.make(username), password: Redacted.make(password) }))
    ))
    if (Exit.isFailure(result)) return page("Sign-in failed", "<p>Check your Gimnasys login. The gym site may also be unavailable. Start again from your client or the disconnect page.</p>", 400)
    if (!auth) {
      await store.disconnect(username)
      return page("Account disconnected", "<p>Remove the connection in your client too. You can close this window.</p>")
    }
    const code = await store.issue(username, auth, { cookie: Redacted.value(result.value), entrance })
    return redirect(auth, { code })
  }

  async function token(p: URLSearchParams) {
    const client = fields(p)
    const code = p.get("code")
    const verifier = p.get("code_verifier")
    if (p.get("grant_type") !== "authorization_code") return failure("unsupported_grant_type")
    if (!code || !randomId.test(code) || !verifier || !/^[a-zA-Z0-9._~-]{43,128}$/.test(verifier) ||
        p.get("resource") !== resource || (p.get("scope") ?? scope) !== scope) return failure("invalid_grant")
    // OAuth 2.1 omits redirect_uri here. Only the callback bound into the grant can match.
    for (const registeredClient of registered) {
      if (registeredClient.client_id !== client.client_id ||
          (p.has("redirect_uri") && registeredClient.redirect_uri !== client.redirect_uri)) continue
      const access_token = await store.exchange(registeredClient, code, verifier)
      if (access_token) return Response.json({ access_token, token_type: "Bearer", expires_in: lifetime, scope, resource })
    }
    return failure("invalid_grant")
  }

  async function linked(req: Request) {
    const origin = req.headers.get("origin")
    if (origin && origin !== issuer && !registered.some(c => new URL(c.redirect_uri).origin === origin)) {
      return failure("invalid_origin", 403)
    }
    const header = req.headers.get("authorization")
    const bearer = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(header ?? "")?.[1]
    const session = bearer && await store.session(bearer, allowed)
    if (!session || !bearer) return unauthorized(!!header)
    let expired = false
    let attempted = false
    let busy = false
    const raw = session.cookie.slice(session.cookie.indexOf("=") + 1)
    const secrets = [raw, decodeURIComponent(raw), encodeURIComponent(raw), bearer, "gs_ignite"]
    const codes = codeForms(session.entrance).filter(Boolean)
    const sensitive = (text: string) => secrets.some(secret => text.includes(secret))
    const containsCode = (text: string) => codes.some(code => text === code ||
      (text.includes(code) && !/^(?:\d{4}-\d{2}-\d{2}(?:[T ][\d:.+Z-]+)?|\d{2}:\d{2}(?::\d{2})?)$/.test(text)))
    const runtime = ManagedRuntime.make(IgniteClient.makeLayer({
      baseUrl: gym, sessionCookie: Redacted.make(session.cookie), checkInCode: Redacted.make(session.entrance),
      linked: {
        onExpiry: () => { expired = true },
        onWrite: () => { attempted = true },
        // Requests can run in separate processes, so the database holds the lock. It expires after 5 minutes.
        lockBooking: book => Effect.acquireUseRelease(
          Effect.tryPromise({
            try: () => store.allowAttempt("booking", session.account, 1),
            catch: () => new IgniteApiError({ message: "Booking lock unavailable." })
          }),
          free => {
            busy = !free
            return free ? Effect.asSome(book) : Effect.succeedNone
          },
          free => free ? Effect.ignore(Effect.tryPromise(() => store.clearAttempts("booking", session.account))) : Effect.void
        )
      }
    }))
    try {
      const response = await serveMcp(req, effect => runtime.runPromiseExit(effect.pipe(
        Effect.flatMap(value => {
          // Preserve typed IDs and write status even if the gym reflects a secret.
          let reflectedSession = false
          let redacted = false
          const safe = JSON.stringify(value, function(key, field: unknown) {
            if (sensitive(key)) {
              reflectedSession = true
              return undefined
            }
            if (typeof field !== "string") return field
            if (sensitive(field)) reflectedSession = true
            else if (!containsCode(field)) return field
            redacted = true
            return "[REDACTED]"
          })
          if (reflectedSession && !attempted) return Effect.fail(new IgniteApiError({ message: "Sensitive upstream response." }))
          return Effect.succeed(redacted || reflectedSession ? JSON.parse(safe) as typeof value : value)
        }),
        Effect.mapError(() => new IgniteApiError({
          message: (expired ? "Relink your account." : busy ? BOOKING_BUSY : "Request failed.") +
            (attempted ? " Verify any booking or attendance change before retrying." : "")
        }))
      )), session.entrance ? "memberWithCheckIn" : "member")
      if (expired) {
        // Never turn an attempted write into a retryable HTTP failure, even if cleanup fails.
        if (attempted) await store.revoke(bearer).catch(() => {})
        else {
          await store.revoke(bearer)
          return unauthorized(true)
        }
      }
      return response
    } finally {
      await runtime.dispose()
    }
  }

  async function route(req: Request): Promise<Response> {
    const url = new URL(req.url)
    const p = url.searchParams
    if (url.origin !== issuer || !unique(p)) return failure()
    const path = url.pathname
    if (path === "/api/linked") return p.size ? failure() : linked(req)
    if (req.method === "GET") {
      if (path === "/.well-known/oauth-protected-resource" ||
          path === "/.well-known/oauth-protected-resource/api/linked" || path === "/api/resource") {
        return Response.json({ resource, authorization_servers: [issuer], scopes_supported: [scope],
          bearer_methods_supported: ["header"] } satisfies OAuthProtectedResourceMetadata)
      }
      if (path === "/.well-known/oauth-authorization-server" || path === "/api/issuer") {
        return Response.json({
          issuer, authorization_endpoint: issuer + "/api/authorize", token_endpoint: issuer + "/api/token",
          revocation_endpoint: issuer + "/api/revoke", token_endpoint_auth_methods_supported: ["none"],
          revocation_endpoint_auth_methods_supported: ["none"], authorization_response_iss_parameter_supported: true,
          client_id_metadata_document_supported: true, scopes_supported: [scope], grant_types_supported: ["authorization_code"],
          response_types_supported: ["code"], code_challenge_methods_supported: ["S256"]
        } satisfies OAuthMetadata)
      }
      if (path === "/api/authorize" || path === "/api/disconnect") {
        const ip = req.headers.get("x-vercel-forwarded-for") ?? "local"
        if (!await store.allowAttempt("ip", ip, 60)) return tooMany()
        return authorize(p, path === "/api/disconnect")
      }
    }
    if (req.method !== "POST" || p.size || req.headers.has("authorization") ||
        req.headers.get("content-type")?.split(";")[0]?.trim() !== "application/x-www-form-urlencoded") return failure()
    const body = await req.text()
    if (body.length > 16384) return failure()
    const form = new URLSearchParams(body)
    if (!unique(form) || form.has("client_secret") || form.has("client_assertion")) return failure()
    if (path === "/api/authorize") {
      const csrf = form.get("csrf")
      if (req.headers.get("origin") !== issuer || !csrf || !randomId.test(csrf)) return failure()
      const res = await submit(req, form, csrf)
      res.headers.set("set-cookie", `${cookieName(csrf)}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`)
      return res
    }
    if (path === "/api/token") return token(form)
    if (path === "/api/revoke") {
      const id = form.get("client_id")
      const value = form.get("token")
      if (!id || !registered.some(c => c.client_id === id) || !value) return failure()
      await store.revoke(value, id)
      return new Response(null)
    }
    return failure()
  }
  return async (req: Request) => {
    let res: Response
    try {
      res = await route(req)
    } catch {
      res = failure("temporarily_unavailable", 503)
    }
    res.headers.set("cache-control", "no-store")
    res.headers.set("referrer-policy", "same-origin")
    res.headers.set("x-content-type-options", "nosniff")
    const origins = registered.map(c => new URL(c.redirect_uri).origin).join(" ")
    res.headers.set("content-security-policy", `default-src 'none'; frame-ancestors 'none'; base-uri 'none'; style-src 'unsafe-inline'; form-action 'self' ${origins}`)
    return res
  }
}

function production() {
  const env = process.env
  if (!/^[a-fA-F0-9]{64}$/.test(env["LINK_KEY"] ?? "")) throw Error()
  const sql = neon(env["LINK_DATABASE_URL"]!)
  return hosted({
    issuer: env["LINK_ORIGIN"]!, key: Buffer.from(env["LINK_KEY"]!, "hex"),
    query: async (query, params) => sql.query(query, params),
    clients: JSON.parse(env["LINK_CLIENTS"] ?? "[]")
  })
}

export const endpoint = {
  async fetch(req: Request) {
    try {
      return await production()(req)
    } catch {
      console.error("Linked endpoint setup failed: check the LINK_ settings.")
      return failure("temporarily_unavailable", 503)
    }
  }
}
