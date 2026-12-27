import assert from "node:assert/strict"
import { createHash, randomBytes } from "node:crypto"
import { readFile } from "node:fs/promises"
import { createServer } from "node:http"
import { after, before, it } from "node:test"
import { PGlite } from "@electric-sql/pglite"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import type { OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js"
import { hosted } from "../src/hosted.ts"
import endpoint from "../api/linked.ts"
import { createMcpHttpHandler } from "../api/mcp.ts"

const db = new PGlite()
const issuer = "https://members.example"
const resource = issuer + "/api/linked"
const chat = { client_id: "https://chatgpt.com/oauth/client.json", redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect" }
const extra = { client_id: "test-client", redirect_uri: "https://client.example/callback" }
const verifier = randomBytes(32).toString("base64url")
const params = {
  ...chat, resource, response_type: "code", scope: "ignite", state: "state + /",
  code_challenge_method: "S256", code_challenge: createHash("sha256").update(verifier).digest("base64url")
}
const sessions = new Map<string, string>()
const checkIns: string[] = []
let requests = 0
let posts = 0
let logins = 0
let gym = ""
let holdBooking: (() => Promise<number>) | undefined
const fake = createServer(async (req, res) => {
  requests++
  const url = new URL(req.url!, "http://localhost")
  if (url.pathname === "/ignite/login") {
    if (req.method === "GET") {
      assert.equal(req.headers.cookie, undefined)
      res.setHeader("set-cookie", "initial=guest; Path=/ignite")
      return res.end()
    }
    logins++
    assert.equal(req.headers.cookie, "initial=guest")
    let text = ""
    for await (const chunk of req) text += chunk
    const form = new URLSearchParams(text)
    const name = form.get("username")!
    if (form.get("password") !== "fake-" + name) {
      res.writeHead(302, { location: "/ignite/login" })
    } else {
      const cookie = "gs_ignite=fakeSession-" + randomBytes(18).toString("hex")
      sessions.set(cookie, name)
      res.writeHead(302, { location: "/ignite/dashboard", "set-cookie": cookie + "; Path=/ignite; HttpOnly" })
    }
    return res.end()
  }
  const name = sessions.get(req.headers.cookie!)
  if (!name) {
    res.writeHead(302, { location: "/ignite/login" })
    return res.end()
  }
  if (name === "maintenance" || name === "signedOut") {
    res.writeHead(200, { "content-type": "text/html" })
    return res.end(name === "signedOut" ? '<form action="/ignite/login" method="post"></form>' : "<h1>Back soon</h1>")
  }
  if (url.pathname === "/ignite/ingreso") {
    const code = url.searchParams.get("c")!
    checkIns.push(name + "/" + code)
    res.writeHead(200, { "content-type": "text/html" })
    return res.end(`<div class="g-ingreso ok"><p class="g-ingreso-titulo">${name} ${code}</p></div>`)
  }
  if (req.method === "POST") {
    posts++
    if (name === "busy") {
      res.writeHead(await holdBooking?.() ?? 200, { "content-type": "application/json" })
      return res.end('{"ok":true}')
    }
    sessions.delete(req.headers.cookie!)
    res.writeHead(name === "cleanup" ? 200 : 502)
    return res.end()
  }
  res.writeHead(200, { "content-type": "application/json" })
  res.end(JSON.stringify([{ id: 42, date: "2026-12-11", name: name === "echo" ? req.headers.cookie : name }]))
})
before(async () => {
  await db.exec(await readFile(new URL("../docs/links.sql", import.meta.url), "utf8"))
  await new Promise<void>(resolve => fake.listen(0, "127.0.0.1", resolve))
  const address = fake.address()
  assert.ok(address && typeof address === "object")
  gym = `http://127.0.0.1:${address.port}/ignite`
})
after(async () => {
  fake.close()
  await db.close()
})

const key = randomBytes(32)
const instance = (clients = [extra]) => hosted({
  issuer, key, clients, gym,
  fetchMetadata: async (url, init) => {
    assert.equal(url, chat.client_id)
    assert.equal(init?.redirect, "error")
    return Response.json({
      client_id: chat.client_id, redirect_uris: [chat.redirect_uri],
      token_endpoint_auth_method: "private_key_jwt", token_endpoint_auth_methods_supported: ["none", "private_key_jwt"],
      grant_types: ["authorization_code"], response_types: ["code"]
    })
  },
  query: async (q, values) => (await db.query<Record<string, unknown>>(q, values)).rows
})
// A fresh handler for each request, sharing only PostgreSQL.
const get = (path: string) => instance()(new Request(issuer + path))
const post = (path: string, fields: Record<string, string>, headers = {}) =>
  instance()(new Request(issuer + path, { method: "POST", headers, body: new URLSearchParams(fields) }))
const start = async (url = "/api/authorize?" + new URLSearchParams(params)) => {
  const res = await get(url)
  assert.equal(res.status, 200)
  assert.equal(res.headers.get("cache-control"), "no-store")
  const cookie = res.headers.get("set-cookie")!
  assert.match(cookie, /^__Host-ignite-[\w-]+=.*HttpOnly; Secure; SameSite=Strict/)
  const html = await res.text()
  assert.match(html, /autocomplete="current-password"/)
  const csrf = html.match(/name="csrf" value="([^"]+)"/)![1]!
  return { csrf, html, headers: { origin: issuer, cookie: cookie.split(";")[0]! } }
}
const sign = async (name: string, entrance = "", url?: string) => {
  const { csrf, headers } = await start(url)
  return post("/api/authorize", { decision: "approve", csrf, username: name, password: "fake-" + name, entrance }, headers)
}
const grant = async (name: string, entrance = "", client = chat) => {
  const res = await sign(name, entrance, "/api/authorize?" + new URLSearchParams({ ...params, ...client }))
  assert.equal(res.status, 303)
  const url = new URL(res.headers.get("location")!)
  assert.equal(url.origin + url.pathname, client.redirect_uri)
  assert.equal(url.searchParams.get("iss"), issuer)
  assert.equal(url.searchParams.get("state"), params.state)
  const code = url.searchParams.get("code")!
  return { ...client, grant_type: "authorization_code", code, code_verifier: verifier, resource }
}
const login = async (name: string, entrance = "", client = chat): Promise<string> => {
  const res = await post("/api/token", await grant(name, entrance, client))
  assert.equal(res.status, 200)
  const json = await res.json()
  assert.equal(json.expires_in, 3600)
  assert.equal(json.scope, "ignite")
  return json.access_token
}
const mcp = (token: string, name?: string, args = {}) => new Request(resource, {
  method: "POST", headers: {
    authorization: "Bearer " + token, "content-type": "application/json", accept: "application/json, text/event-stream"
  },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: name ? "tools/call" : "tools/list",
    ...(name ? { params: { name, arguments: args } } : {}) })
})
const call = async (token: string, name?: string, args = {}) => {
  const res = await instance()(mcp(token, name, args))
  assert.equal(res.status, 200)
  const text = await res.text()
  assert.doesNotMatch(text, /fakeSession|gs_ignite|privateQR|operator-default|IGNITE_/)
  return JSON.parse(text).result
}

it("advertises the scoped challenge, authorization server and no static-token fallback", async () => {
  const denied = await get("/api/linked")
  assert.equal(denied.status, 401)
  assert.match(denied.headers.get("www-authenticate")!, /oauth-protected-resource\/api\/linked", scope="ignite"/)
  const metadata = await (await get("/.well-known/oauth-protected-resource/api/linked")).json()
  assert.equal(metadata.resource, resource)
  assert.deepEqual(metadata.authorization_servers, [issuer])
  const discovery = await (await get("/.well-known/oauth-authorization-server")).json()
  assert.equal(discovery.issuer, issuer)
  assert.equal(discovery.client_id_metadata_document_supported, true)
  assert.deepEqual(discovery.code_challenge_methods_supported, ["S256"])
  assert.deepEqual(discovery.token_endpoint_auth_methods_supported, ["none"])
  const operator = randomBytes(32).toString("base64url")
  process.env["MCP_AUTH_TOKEN"] = operator
  assert.equal((await instance()(mcp(operator))).status, 401)
  delete process.env["MCP_AUTH_TOKEN"]
  assert.equal((await instance()(mcp("bad"))).status, 401)
  const privateHandler = createMcpHttpHandler({ getAuthToken: () => operator })
  assert.equal((await privateHandler(mcp(await login("outside")))).status, 401)
  const invalidOrigin = mcp(operator)
  invalidOrigin.headers.set("origin", "https://untrusted.example")
  assert.equal((await instance()(invalidOrigin)).status, 403)
})

it("runs SDK discovery, PKCE, token exchange and authenticated Streamable HTTP calls", async () => {
  let authUrl!: URL
  let proof!: string
  let tokens: OAuthTokens | undefined
  const transport = () => new StreamableHTTPClientTransport(new URL(resource), {
    fetch: async (url, init) => instance()(new Request(url, init)),
    authProvider: {
      redirectUrl: extra.redirect_uri, clientMetadata: { redirect_uris: [extra.redirect_uri] },
      clientInformation: () => ({ client_id: extra.client_id, issuer }), state: () => "sdk",
      tokens: () => tokens, saveTokens: value => { tokens = value },
      redirectToAuthorization: url => { authUrl = url },
      saveCodeVerifier: value => { proof = value }, codeVerifier: () => proof
    }
  })
  const client = new Client({ name: "member", version: "1" })
  const initial = transport()
  await assert.rejects(client.connect(initial), /Unauthorized/)
  assert.equal(authUrl.origin, issuer)
  const approved = await sign("sdk", "", authUrl.pathname + authUrl.search)
  const callback = new URL(approved.headers.get("location")!)
  assert.equal(callback.searchParams.get("state"), "sdk")
  await initial.finishAuth(callback.searchParams.get("code")!)
  await client.connect(transport())
  assert.equal((await client.listTools()).tools.length, 9)
  const result = await client.callTool({ name: "list_my_bookings", arguments: {} })
  assert.match(JSON.stringify(result), /sdk/)
  await client.close()
})

it("rejects client, redirect, scope, resource, CSRF, login and PKCE failures, consumes forms and codes once", async () => {
  for (const change of [{ client_id: "unknown" }, { redirect_uri: chat.redirect_uri + "/" }, { resource: issuer },
    { scope: "admin" }, { code_challenge_method: "plain" }, { code_challenge: "" }, { state: "" }]) {
    assert.equal((await get("/api/authorize?" + new URLSearchParams({ ...params, ...change }))).status, 400)
  }
  assert.equal((await get("/api/authorize?" + new URLSearchParams(params) + "&scope=ignite")).status, 400)
  const { csrf, headers } = await start()
  const before = logins
  const deny = { csrf, decision: "deny" }
  for (const bad of [{ ...headers, origin: "https://elsewhere.example" }, { ...headers, cookie: "" }]) {
    const refused = await post("/api/authorize", deny, bad)
    assert.equal(refused.status, 400)
    if (bad.origin === issuer) assert.match(await refused.text(), /Form not accepted/)
  }
  const denial = await post("/api/authorize", deny, headers)
  assert.match(denial.headers.get("location")!, /error=access_denied.*iss=/)
  assert.equal((await post("/api/authorize", deny, headers)).status, 400)
  assert.equal(logins, before)
  const form = await start()
  const failed = await post("/api/authorize", {
    csrf: form.csrf, decision: "approve", username: "member", password: "bad-secret"
  }, form.headers)
  assert.equal(failed.status, 400)
  const failedPage = await failed.text()
  assert.doesNotMatch(failedPage, /bad-secret|gs_ignite/)
  assert.match(failedPage, /The gym site may also be unavailable/)
  const pasted = await start()
  // The browser applies the pattern the same way, so a pasted link is refused before the form is used up.
  const entrance = new RegExp(`^(?:${pasted.html.match(/ pattern="([^"]+)"/)![1]})$`, "v")
  assert.deepEqual(["abc123", "a+b/c", "https://gym.example/?c=1"].map(value => entrance.test(value)), [true, true, false])
  const linkAsCode = await post("/api/authorize", {
    csrf: pasted.csrf, decision: "approve", username: "member", password: "fake-member", entrance: "https://gym.example/?c=1"
  }, pasted.headers)
  assert.equal(linkAsCode.status, 400)
  assert.match(linkAsCode.headers.get("content-type")!, /text\/html/)
  assert.match(await linkAsCode.text(), /enter only the code, not the full link/)
  const valid = await grant("member")
  for (const change of [{ ...extra }, { code_verifier: "a".repeat(43) }, { redirect_uri: chat.redirect_uri + "#" },
    { scope: "other" }, { resource: issuer }, { code: "incorrect" }]) {
    assert.equal((await post("/api/token", { ...valid, ...change })).status, 400)
  }
  const race = await Promise.all([post("/api/token", valid), post("/api/token", valid)])
  assert.deepEqual(race.map(r => r.status).sort(), [200, 400])
})

it("isolates simultaneous members, protects encrypted sessions, and never accepts an entrance code via MCP", async () => {
  process.env["IGNITE_CHECKIN_CODE"] = "operator-default"
  const [a, b, c] = await Promise.all([login("alice", "privateQR+1"), login("bob", "privateQR+2"), login("eve")])
  const [one, two] = await Promise.all([a, b].map(t => call(t, "list_my_bookings")))
  assert.deepEqual([one, two].map(r => JSON.parse(r.content[0].text)[0].name), ["alice", "bob"])
  assert.equal((await call(c)).tools.some((t: { name: string }) => t.name === "check_in"), false)
  assert.equal((await call(c, "check_in", { confirm: true })).isError, true)
  const tools = (await call(a)).tools
  assert.equal(tools.length, 10)
  for (const tool of tools) assert.deepEqual(tool._meta.securitySchemes, [{ type: "oauth2", scopes: ["ignite"] }])
  assert.deepEqual(Object.keys(tools.find((t: { name: string }) => t.name === "check_in").inputSchema.properties), ["confirm"])
  assert.equal((await call(a, "check_in", { confirm: true, code: "override" })).isError, true)
  assert.equal((await call(a, "check_in")).isError, true)
  assert.equal(checkIns.length, 0)
  await Promise.all([a, b].map(t => call(t, "check_in", { confirm: true })))
  assert.deepEqual(checkIns.sort(), ["alice/privateQR+1", "bob/privateQR+2"])
  const rows = JSON.stringify((await db.query("SELECT * FROM ignite_links")).rows)
  for (const secret of [a, b, c, "alice", "fakeSession", "privateQR", "fake-bob"]) assert.ok(!rows.includes(secret))
  const echoed = await login("echo")
  assert.equal((await call(echoed, "list_my_bookings")).isError, true)
})

it("replaces grants safely, honors allowlist removal, revokes by client and disconnects by verified login", async () => {
  const old = await login("renew", "privateQR")
  const stale = await grant("renew")
  const fresh = await login("renew")
  const second = await login("renew", "", extra)
  assert.equal((await instance()(mcp(old))).status, 401)
  assert.equal((await post("/api/token", stale)).status, 400)
  assert.equal((await call(fresh)).tools.length, 9)
  assert.equal((await instance([])(mcp(second))).status, 401)
  assert.equal((await post("/api/revoke", { token: fresh, client_id: extra.client_id })).status, 200)
  assert.equal((await instance()(mcp(fresh))).status, 200)
  assert.equal((await post("/api/revoke", { token: fresh, client_id: chat.client_id })).status, 200)
  assert.equal((await instance()(mcp(fresh))).status, 401)
  assert.equal((await instance()(mcp(second))).status, 200)
  const wrong = await start("/api/disconnect")
  assert.equal((await post("/api/authorize", {
    csrf: wrong.csrf, decision: "approve", username: "renew", password: "wrong"
  }, wrong.headers)).status, 400)
  assert.equal((await instance()(mcp(second))).status, 200)
  const pending = await grant("renew")
  assert.equal((await sign("renew", "", "/api/disconnect")).status, 200)
  assert.equal((await instance()(mcp(second))).status, 401)
  assert.equal((await post("/api/token", pending)).status, 400)
})

it("requires confirmation and ownership, keeps ambiguous POSTs single-shot and revokes on expiry", async () => {
  const token = await login("write")
  assert.equal((await call(token, "book_slot", { idTurnoDisponibilidad: 1 })).isError, true)
  assert.equal((await call(token, "cancel_booking", { idReservaTurno: 1, confirm: true })).isError, true)
  assert.equal(posts, 0)
  const result = await call(token, "book_slot", { idTurnoDisponibilidad: 1, confirm: true })
  assert.equal(JSON.parse(result.content[0].text).ambiguous, true)
  assert.equal(posts, 1)
  assert.equal((await instance()(mcp(token))).status, 401)
  const read = await login("expired")
  const before = logins
  sessions.clear()
  assert.equal((await instance()(mcp(read, "list_my_bookings"))).status, 401)
  assert.equal((await instance()(mcp(read))).status, 401)
  assert.equal(logins, before)
  const active = await login("active")
  const code = await grant("pending")
  await db.exec("UPDATE ignite_links SET expires_at = now()")
  assert.equal((await post("/api/token", code)).status, 400)
  assert.equal((await instance()(mcp(active))).status, 401)
})

it("shows a readable page after too many form requests", async () => {
  const open = () => instance()(new Request(issuer + "/api/disconnect", { headers: { "x-vercel-forwarded-for": "203.0.113.9" } }))
  for (let i = 0; i < 60; i++) assert.equal((await open()).status, 200)
  const limited = await open()
  assert.equal(limited.status, 429)
  assert.match(limited.headers.get("content-type")!, /text\/html/)
  assert.match(await limited.text(), /Too many attempts/)
})

it("refuses an overlapping booking for the same member from any client, without sending it", async () => {
  const [one, two] = [await login("busy"), await login("busy", "", extra)]
  const book = (token: string) => call(token, "book_slot", { idTurnoDisponibilidad: 1, confirm: true })
  let finish = () => {}
  const arrived = new Promise<void>(started => {
    holdBooking = () => new Promise<number>(done => { finish = () => done(200); started() })
  })
  const before = posts
  const first = book(one)
  await arrived
  holdBooking = undefined
  const refused = await book(two)
  assert.equal(refused.isError, true)
  assert.match(refused.content[0].text, /This one was not sent; try again in a few minutes\.$/)
  assert.equal(posts, before + 1)
  assert.notEqual((await call(await login("maintenance"), "book_slot", { idTurnoDisponibilidad: 1, confirm: true })).content[0].text, refused.content[0].text)
  finish()
  assert.notEqual((await first).isError, true)
  assert.notEqual((await book(two)).isError, true)
  assert.equal(posts, before + 2)
})

it("says which booking of a batch was not sent, and frees the lock after a refusal by the gym", async () => {
  const token = await login("busy")
  let refused = () => {}
  const secondRefused = new Promise<void>(done => { refused = done })
  holdBooking = async () => { await secondRefused; return 409 }
  const handle = hosted({ issuer, key, gym, query: async (q, values) => {
    const { rows } = await db.query<Record<string, unknown>>(q, values)
    if (q.includes("INSERT INTO ignite_attempts") && Number(rows[0]?.attempts) > 1) refused()
    return rows
  } })
  const before = posts
  const single = mcp(token, "book_slot", { idTurnoDisponibilidad: 1, confirm: true })
  const message = await single.json()
  const res = await handle(new Request(resource, {
    method: "POST", headers: single.headers, body: JSON.stringify([message, { ...message, id: 2 }])
  }))
  const texts = (await res.json()).map((r: { result: { content: { text: string }[] } }) => r.result.content[0]!.text).sort()
  assert.match(texts[0], /This one was not sent; try again in a few minutes\.$/)
  assert.match(texts[1], /Request failed\. Verify any booking/)
  assert.equal(posts, before + 1)
  holdBooking = undefined
  assert.notEqual((await call(token, "book_slot", { idTurnoDisponibilidad: 1, confirm: true })).isError, true)
})

it("ends a link only when a read shows the login page, and warns about writes only after one was sent", async () => {
  const kept = await login("maintenance")
  const read = await call(kept, "list_my_bookings")
  assert.equal(read.isError, true)
  assert.match(read.content[0].text, /Request failed\.$/)
  assert.equal((await instance()(mcp(kept))).status, 200)

  const ended = await login("signedOut")
  assert.equal((await instance()(mcp(ended, "list_my_bookings"))).status, 401)
  assert.equal((await instance()(mcp(ended))).status, 401)
  const checkIn = await call(await login("maintenance", "privateQR"), "check_in", { confirm: true })
  assert.match(checkIn.content[0].text, /Verify any booking or attendance change/)
})

it("uses the production fetch signature even when a platform passes a second argument", async (t) => {
  process.env["LINK_ORIGIN"] = issuer
  process.env["LINK_KEY"] = key.toString("hex")
  process.env["LINK_DATABASE_URL"] = "postgresql://example:example@db.invalid/test"
  const request = new Request(resource)
  const res = await Reflect.apply(endpoint.fetch, endpoint, [request, { waitUntil: () => {} }])
  assert.equal(res.status, 401)
  delete process.env["LINK_KEY"]
  const log = t.mock.method(console, "error", () => {})
  assert.equal((await endpoint.fetch(request)).status, 503)
  assert.deepEqual(log.mock.calls.map(c => c.arguments), [["Linked endpoint setup failed: check the LINK_ settings."]])
})

it("does not let a distinct case-sensitive login revoke another member", async () => {
  const original = await login("CaseSensitive")
  const other = await login("casesensitive")
  assert.equal((await sign("casesensitive", "", "/api/disconnect")).status, 200)
  assert.equal((await instance()(mcp(other))).status, 401)
  assert.equal((await instance()(mcp(original))).status, 200)
})

it("rejects expired consent, bad configuration and tampered ciphertext without calling the gym", async () => {
  assert.throws(() => instance([{ ...extra, redirect_uri: "https://client.example/*" }]))
  assert.throws(() => instance([{ ...extra, redirect_uri: "http://client.example/callback" }]))
  assert.throws(() => instance([{ ...extra, client_id: chat.client_id }]))
  const token = await login("tamper")
  const before = requests
  const form = await start()
  await db.exec("UPDATE ignite_forms SET expires_at = now()")
  const expired = await post("/api/authorize", {
    csrf: form.csrf, decision: "approve", username: "expiredForm", password: "fake-expiredForm"
  }, form.headers)
  assert.equal(expired.status, 400)
  // Change only the tag at the end: the text would still decrypt if nothing checked it.
  await db.exec("UPDATE ignite_links SET session_box = overlay(session_box placing 'AAAA' from length(session_box) - 7)")
  const res = await instance()(mcp(token, "list_my_bookings"))
  assert.equal(res.status, 503)
  assert.deepEqual(await res.json(), { error: "temporarily_unavailable" })
  assert.equal(requests, before)
})

it("retains the authorized callback for OAuth 2.1 exchanges that omit redirect_uri", async () => {
  const { redirect_uri, ...request } = await grant("callback", "", extra)
  const another = { ...extra, redirect_uri: redirect_uri + "2" }
  const handle = instance([another, extra])
  const exchange = (data: Record<string, string>) => handle(new Request(issuer + "/api/token", {
    method: "POST", body: new URLSearchParams(data)
  }))
  assert.equal((await exchange({ ...request, ...another })).status, 400)
  assert.equal((await exchange({ ...request, redirect_uri: "" })).status, 400)
  assert.equal((await exchange(request)).status, 200)
  assert.equal((await exchange(request)).status, 400)
})

it("accepts overlapping tabs in a shared browser without accepting the other form's cookie", async () => {
  const first = await start()
  const second = await start("/api/disconnect")
  const deny = { decision: "deny", csrf: first.csrf }
  assert.equal((await post("/api/authorize", deny, second.headers)).status, 400)
  const headers = { origin: issuer, cookie: first.headers.cookie + "; " + second.headers.cookie }
  assert.equal((await post("/api/authorize", deny, headers)).status, 303)
  assert.equal((await post("/api/authorize", { ...deny, csrf: second.csrf }, headers)).status, 200)
})

it("preserves dates and numeric booking IDs that overlap a private entrance code", async () => {
  for (const code of ["2026", "42"]) {
    const token = await login("calendar", code)
    const result = await call(token, "list_my_bookings")
    assert.deepEqual(JSON.parse(result.content[0].text), [{ id: 42, date: "2026-12-11", name: "calendar" }])
  }
})

it("preserves an ambiguous booking if upstream expiry and revocation failure follow a successful POST", async () => {
  const token = await login("cleanup")
  const before = posts
  let attempted = false
  const handle = hosted({ issuer, key, gym, query: async (q, params) => {
    if (q.startsWith("DELETE FROM ignite_links WHERE digest")) {
      attempted = true
      throw new Error("offline")
    }
    return (await db.query<Record<string, unknown>>(q, params)).rows
  } })
  const res = await handle(mcp(token, "book_slot", { idTurnoDisponibilidad: 1, confirm: true }))
  assert.ok(attempted)
  assert.equal(posts, before + 1)
  assert.equal(res.status, 200)
  const result = JSON.parse((await res.json()).result.content[0].text)
  assert.equal(result.ambiguous, true)
  assert.equal(result.confirmed, false)
  assert.match(result.error, /inspect bookings/)
  assert.equal((await instance()(mcp(token, "list_my_bookings"))).status, 401)
})
