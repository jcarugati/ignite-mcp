import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { globSync, readFileSync } from "node:fs"
import http from "node:http"
import type { AddressInfo } from "node:net"
import path from "node:path"
import { afterEach, beforeEach, describe, it } from "node:test"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import * as Cause from "effect/Cause"
import * as Exit from "effect/Exit"
import * as ManagedRuntime from "effect/ManagedRuntime"
import * as Redacted from "effect/Redacted"
import docsEndpoint from "../api/docs.ts"
import mcpEndpoint, { createMcpHttpHandler } from "../api/mcp.ts"
import {
  IgniteClient,
  type IgniteClientConfig,
  type IgniteClientError,
  configFromEnv
} from "../src/client.ts"
import { parseCheckInHtml } from "../src/checkin.ts"
import { createIgniteMcpServer } from "../src/server.ts"
import { isLoginFormHtml, parseNewsHtml } from "../src/news.ts"

interface RecordedRequest {
  readonly method: string
  readonly path: string
  readonly query: Record<string, string>
  readonly cookie: string | undefined
  readonly body: string
}

interface FakeServerOptions {
  readonly validUsername?: string
  readonly validPassword?: string
  readonly validSessions?: Set<string>
  readonly onLoginGet?: (
    req: RecordedRequest,
    res: http.ServerResponse,
    state: FakeServerState
  ) => boolean | Promise<boolean>
  readonly onApiRequest?: (
    req: RecordedRequest,
    res: http.ServerResponse,
    state: FakeServerState
  ) => boolean | Promise<boolean>
  readonly onLoginPost?: (
    req: RecordedRequest,
    res: http.ServerResponse,
    state: FakeServerState
  ) => boolean | Promise<boolean>
}

interface FakeServerState {
  readonly requests: Array<RecordedRequest>
  readonly validSessions: Set<string>
  readonly bookings: Array<{ id?: number; fecha: string; hora: string; extra?: string }>
  nextSessionNum: number
  nextBookingId: number
}

const readBody = (req: http.IncomingMessage): Promise<string> =>
  new Promise((resolve, reject) => {
    const chunks: Array<Buffer> = []
    req.on("data", (chunk: Buffer) => chunks.push(chunk))
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
    req.on("error", reject)
  })

const parseCookieHeader = (cookieHeader: string | undefined): Record<string, string> => {
  const result: Record<string, string> = {}
  if (!cookieHeader) return result
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=")
    if (eq > 0) {
      result[part.slice(0, eq).trim()] = part.slice(eq + 1).trim()
    }
  }
  return result
}

const startFakeIgniteServer = async (options: FakeServerOptions = {}) => {
  const validUsername = options.validUsername ?? "student@example.com"
  const validPassword = options.validPassword ?? "s3cr3t! $pass"
  const state: FakeServerState = {
    requests: [],
    validSessions: options.validSessions ?? new Set<string>(),
    bookings: [{ id: 101, fecha: "2026-12-21", hora: "18:00", extra: "keep-me" }],
    nextSessionNum: 1,
    nextBookingId: 200
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1")
    const body = await readBody(req)
    const query: Record<string, string> = {}
    for (const [key, value] of url.searchParams.entries()) {
      query[key] = value
    }
    const recorded: RecordedRequest = {
      method: req.method ?? "GET",
      path: url.pathname,
      query,
      cookie: req.headers.cookie,
      body
    }
    state.requests.push(recorded)

    if (recorded.method === "GET" && recorded.path === "/ignite/login") {
      if (options.onLoginGet && (await options.onLoginGet(recorded, res, state))) {
        return
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
      res.end('<form action="/ignite/login" method="post"><input name="username"><input name="password"></form>')
      return
    }

    if (recorded.method === "POST" && recorded.path === "/ignite/login") {
      if (options.onLoginPost && (await options.onLoginPost(recorded, res, state))) {
        return
      }
      const params = new URLSearchParams(body)
      if (params.get("username") === validUsername && params.get("password") === validPassword) {
        const token = `sess-${state.nextSessionNum++}`
        state.validSessions.add(token)
        res.writeHead(302, {
          location: "/ignite/dashboard",
          "set-cookie": `gs_ignite=${token}; Path=/ignite; HttpOnly`
        })
        res.end()
        return
      }
      res.writeHead(302, { location: "/ignite/login" })
      res.end()
      return
    }

    if (options.onApiRequest && (await options.onApiRequest(recorded, res, state))) {
      return
    }

    const cookies = parseCookieHeader(recorded.cookie)
    const session = cookies["gs_ignite"]
    if (!session || !state.validSessions.has(session)) {
      res.writeHead(302, { location: "/ignite/login" })
      res.end()
      return
    }

    if (recorded.method === "GET" && recorded.path === "/ignite/api/mis-turnos") {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" })
      res.end(JSON.stringify(state.bookings))
      return
    }

    if (recorded.method === "GET" && recorded.path === "/ignite/api/disponibilidad") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(
        JSON.stringify([
          { fecha: recorded.query["inicio"], cupos: 4, extraDisponibilidad: true },
          { fecha: recorded.query["fin"], cupos: 2, extraDisponibilidad: false }
        ])
      )
      return
    }

    if (recorded.method === "GET" && recorded.path === "/ignite/api/horarios") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(
        JSON.stringify([
          { id: 456, hora: "19:00", cupos: 3, fechaSolicitada: recorded.query["fecha"] }
        ])
      )
      return
    }

    if (recorded.method === "GET" && recorded.path === "/ignite/api/turnos-a-favor") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ saldo: { disponibles: 1, hasta: "2026-12-31" }, extraCreditField: "v1" }))
      return
    }

    if (recorded.method === "GET" && recorded.path === "/ignite/api/pagos/resumen") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(
        JSON.stringify({
          total: 50000,
          rechazado: null,
          detalle: [{ plan: "Full", periodo: "2026-12", precio: 50000, promo: null }]
        })
      )
      return
    }

    if (recorded.method === "GET" && recorded.path === "/ignite/api/notificaciones") {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" })
      res.end(
        JSON.stringify({
          noLeidas: 1,
          items: [
            {
              id_notificacion: 77,
              tipo: "noticia",
              titulo: "Horario de feriado",
              mensaje: "El viernes abrimos de 9 a 14.",
              icono: "📣",
              link: "/noticias",
              leida: 0,
              fecha_creacion: "2026-12-06 15:00:00",
              extraNotifField: true
            }
          ]
        })
      )
      return
    }

    if (recorded.method === "GET" && recorded.path === "/ignite/noticias") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
      res.end(`<!doctype html><html><body><main role="main"><div class="ignite-page">
        <div class="ignite-page-header"><div><h4>Noticias</h4><span class="subtitle">Novedades</span></div></div>
        <div class="news-hero">
          <div class="news-hero-img" style="background-image:url('/ignite/uploads/noticias/hero.jpg')"></div>
          <div class="news-hero-body">
            <span class="news-tag">Destacado</span>
            <h2>Feriado &amp; horarios</h2>
            <p>Abrimos de 9 a 14.<br>Reserv&aacute; tu lugar.</p>
            <div class="news-date mt-3">06/12/2026</div>
          </div>
        </div>
        <div class="news-grid">
          <div class="news-card">
            <div class="news-img" style="background-image:url('/img/logo.JPG')"><span class="news-tag">Evento</span></div>
            <div class="news-body">
              <h5>Torneo interno &#35;1</h5>
              <p>Inscripci&#xF3;n abierta toda la semana.</p>
              <div class="news-date">01/12/2026</div>
            </div>
          </div>
        </div>
      </div></main></body></html>`)
      return
    }

    if (recorded.method === "POST" && recorded.path === "/ignite/api/reservar") {
      const payload = JSON.parse(body) as { idTurnoDisponibilidad?: number }
      const slotId = payload.idTurnoDisponibilidad
      if (typeof slotId !== "number") {
        res.writeHead(400, { "content-type": "application/json" })
        res.end(JSON.stringify({ error: "Missing idTurnoDisponibilidad" }))
        return
      }
      const newId = state.nextBookingId++
      state.bookings.push({ id: newId, fecha: "2026-12-22", hora: "19:00" })
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ ok: true }))
      return
    }

    if (recorded.method === "POST" && recorded.path === "/ignite/api/cancelar") {
      const payload = JSON.parse(body) as { idReservaTurno?: number }
      const bookingId = payload.idReservaTurno
      const index = state.bookings.findIndex((b) => b.id === bookingId)
      if (index === -1) {
        res.writeHead(404, { "content-type": "application/json" })
        res.end(JSON.stringify({ error: "Reserva no encontrada" }))
        return
      }
      state.bookings.splice(index, 1)
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ saldo: { disponibles: 2, hasta: "2026-12-31" } }))
      return
    }

    if (recorded.method === "GET" && recorded.path === "/ignite/ingreso") {
      const code = recorded.query["c"]
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
      if (code === "FAKE-OK-CODE" || code === "FAKE+CODE/1&2=3") {
        res.end(`<!doctype html><html><body><div class="g-ingreso ok">
          <div class="g-ingreso-icono">&#10003;</div>
          <div class="g-ingreso-titulo">&iexcl;Ingreso registrado!</div>
          <div class="g-ingreso-nombre">Juan P&eacute;rez</div>
          <div class="g-ingreso-plan">Plan Full</div>
          <div class="g-ingreso-detalle">Tu asistencia qued&oacute; registrada.<br>Buen entrenamiento.</div>
        </div></body></html>`)
        return
      }
      if (code === "FAKE-AVISO-CODE") {
        res.end(`<!doctype html><html><body><div class="g-ingreso aviso">
          <div class="g-ingreso-icono">!</div>
          <div class="g-ingreso-titulo">Ya registraste tu ingreso</div>
          <div class="g-ingreso-nombre">Juan P&eacute;rez</div>
          <div class="g-ingreso-detalle">Ya ten&eacute;s un ingreso hoy.</div>
        </div></body></html>`)
        return
      }
      res.end(`<!doctype html><html><body><div class="g-ingreso rechazado">
        <div class="g-ingreso-icono">✕</div>
        <div class="g-ingreso-titulo">QR inv&aacute;lido</div>
        <div class="g-ingreso-detalle">Este QR no es el de la entrada del gimnasio. Ped&iacute; ayuda en recepci&oacute;n.</div>
      </div></body></html>`)
      return
    }

    res.writeHead(404, { "content-type": "text/plain" })
    res.end("Not Found")
  })

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address() as AddressInfo
  const baseUrl = `http://127.0.0.1:${address.port}/ignite`

  return {
    baseUrl,
    state,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections()
        server.close((error) => (error ? reject(error) : resolve()))
      })
  }
}

const makeRuntime = (config: IgniteClientConfig) => ManagedRuntime.make(IgniteClient.makeLayer(config))

const expectFailure = <A>(exit: Exit.Exit<A, IgniteClientError>): IgniteClientError => {
  assert.ok(Exit.isFailure(exit), "expected Effect to fail")
  const error = Cause.findErrorOption(exit.cause)
  assert.equal(error._tag, "Some", "expected typed IgniteClientError failure")
  return error.value
}

const firstTextContent = (result: unknown): string => {
  assert.ok(result !== null && typeof result === "object" && "content" in result)
  const content = (result as { content: unknown }).content
  assert.ok(Array.isArray(content), "expected tool result content array")
  const first = content[0] as { type?: unknown; text?: unknown } | undefined
  assert.ok(first && first.type === "text" && typeof first.text === "string")
  return first.text
}

describe("IgniteClient session and read routes", () => {
  it("logs in once via GET+POST /login, reuses gs_ignite cookie, and passes unknown fields through", async () => {
    const fake = await startFakeIgniteServer()
    const runtime = makeRuntime({
      baseUrl: fake.baseUrl,
      username: Redacted.make("student@example.com"),
      password: Redacted.make("s3cr3t! $pass")
    })

    try {
      const bookings = await runtime.runPromise(IgniteClient.use((c) => c.listMyBookings))
      assert.deepEqual(bookings, [
        { id: 101, fecha: "2026-12-21", hora: "18:00", extra: "keep-me" }
      ])

      const availability = await runtime.runPromise(
        IgniteClient.use((c) => c.getAvailability("2026-12-01", "2026-12-31"))
      )
      assert.deepEqual(availability, [
        { fecha: "2026-12-01", cupos: 4, extraDisponibilidad: true },
        { fecha: "2026-12-31", cupos: 2, extraDisponibilidad: false }
      ])

      const schedule = await runtime.runPromise(IgniteClient.use((c) => c.listSchedule("2026-12-21")))
      assert.deepEqual(schedule, [{ id: 456, hora: "19:00", cupos: 3, fechaSolicitada: "2026-12-21" }])

      const credits = await runtime.runPromise(IgniteClient.use((c) => c.getMakeupCredits))
      assert.deepEqual(credits, { saldo: { disponibles: 1, hasta: "2026-12-31" }, extraCreditField: "v1" })

      const payments = await runtime.runPromise(IgniteClient.use((c) => c.getPaymentSummary))
      assert.deepEqual(payments, {
        total: 50000,
        rechazado: null,
        detalle: [{ plan: "Full", periodo: "2026-12", precio: 50000, promo: null }]
      })

      const notifications = await runtime.runPromise(IgniteClient.use((c) => c.listNotifications))
      assert.deepEqual(notifications, {
        noLeidas: 1,
        items: [
          {
            id_notificacion: 77,
            tipo: "noticia",
            titulo: "Horario de feriado",
            mensaje: "El viernes abrimos de 9 a 14.",
            icono: "📣",
            link: "/noticias",
            leida: 0,
            fecha_creacion: "2026-12-06 15:00:00",
            extraNotifField: true
          }
        ]
      })

      const news = await runtime.runPromise(IgniteClient.use((c) => c.listNews))
      const origin = new URL(fake.baseUrl).origin
      assert.deepEqual(news, [
        {
          title: "Feriado & horarios",
          body: "Abrimos de 9 a 14.\nReservá tu lugar.",
          tag: "Destacado",
          date: "06/12/2026",
          image: `${origin}/ignite/uploads/noticias/hero.jpg`,
          featured: true
        },
        {
          title: "Torneo interno #1",
          body: "Inscripción abierta toda la semana.",
          tag: "Evento",
          date: "01/12/2026",
          image: `${origin}/img/logo.JPG`,
          featured: false
        }
      ])

      const loginGets = fake.state.requests.filter((r) => r.method === "GET" && r.path === "/ignite/login")
      const loginPosts = fake.state.requests.filter((r) => r.method === "POST" && r.path === "/ignite/login")
      assert.equal(loginGets.length, 1)
      assert.equal(loginPosts.length, 1)
    } finally {
      await runtime.dispose()
      await fake.close()
    }
  })

  it("re-logs in once and retries once after 302 expiry to /ignite/login", async () => {
    const fake = await startFakeIgniteServer()
    const runtime = makeRuntime({
      baseUrl: fake.baseUrl,
      username: Redacted.make("student@example.com"),
      password: Redacted.make("s3cr3t! $pass")
    })

    try {
      await runtime.runPromise(IgniteClient.use((c) => c.listMyBookings))
      fake.state.validSessions.clear()

      const payments = await runtime.runPromise(IgniteClient.use((c) => c.getPaymentSummary))
      assert.equal((payments as { total: number }).total, 50000)

      const loginPosts = fake.state.requests.filter((r) => r.method === "POST" && r.path === "/ignite/login")
      const paymentGets = fake.state.requests.filter((r) => r.path === "/ignite/api/pagos/resumen")
      assert.equal(loginPosts.length, 2)
      assert.equal(paymentGets.length, 2)
      assert.equal(paymentGets[0]?.cookie, "gs_ignite=sess-1")
      assert.equal(paymentGets[1]?.cookie, "gs_ignite=sess-2")
    } finally {
      await runtime.dispose()
      await fake.close()
    }
  })

  it("does not hang when a 302 redirect stalls its response body", async () => {
    let stalledOnce = false
    const fake = await startFakeIgniteServer({
      onApiRequest: (req, res) => {
        if (!stalledOnce && req.path === "/ignite/api/pagos/resumen") {
          stalledOnce = true
          res.writeHead(302, { location: "/ignite/login", "content-length": "100" })
          res.write("partial")
          // Intentionally keep the body open past client timeout.
          return true
        }
        return false
      }
    })
    const runtime = makeRuntime({
      baseUrl: fake.baseUrl,
      username: Redacted.make("student@example.com"),
      password: Redacted.make("s3cr3t! $pass"),
      requestTimeoutMs: 500
    })

    try {
      const payments = await runtime.runPromise(IgniteClient.use((c) => c.getPaymentSummary))
      assert.equal((payments as { total: number }).total, 50000)
    } finally {
      await runtime.dispose()
      await fake.close()
    }
  })

  it("fails cleanly after 1 re-login and 1 retry on persistent non-JSON responses", async () => {
    const fake = await startFakeIgniteServer({
      onApiRequest: (req, res) => {
        if (req.path === "/ignite/api/mis-turnos") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
          res.end("<html><body>Login required</body></html>")
          return true
        }
        return false
      }
    })
    const runtime = makeRuntime({
      baseUrl: fake.baseUrl,
      username: Redacted.make("student@example.com"),
      password: Redacted.make("s3cr3t! $pass")
    })

    try {
      const exit = await runtime.runPromiseExit(IgniteClient.use((c) => c.listMyBookings))
      const error = expectFailure(exit)
      assert.equal(error._tag, "IgniteApiError")
      assert.match(error.message, /Expected JSON response/i)
      assert.match(error.message, /text\/html/i)
      assert.doesNotMatch(error.message, /s3cr3t|sess-/)

      const loginPosts = fake.state.requests.filter((r) => r.method === "POST" && r.path === "/ignite/login")
      const apiCalls = fake.state.requests.filter((r) => r.path === "/ignite/api/mis-turnos")
      assert.equal(loginPosts.length, 2)
      assert.equal(apiCalls.length, 2)
    } finally {
      await runtime.dispose()
      await fake.close()
    }
  })

  it("supports IGNITE_SESSION_COOKIE mode without login and fails clearly on 302 expiry", async () => {
    const fake = await startFakeIgniteServer({
      validSessions: new Set(["manual-cookie-123"])
    })
    const runtime = makeRuntime({
      baseUrl: fake.baseUrl,
      sessionCookie: Redacted.make("gs_ignite=manual-cookie-123")
    })

    try {
      const credits = await runtime.runPromise(IgniteClient.use((c) => c.getMakeupCredits))
      assert.equal((credits as { saldo: { disponibles: number } }).saldo.disponibles, 1)

      assert.equal(fake.state.requests.filter((r) => r.path === "/ignite/login").length, 0)

      fake.state.validSessions.clear()

      const exit = await runtime.runPromiseExit(IgniteClient.use((c) => c.listMyBookings))
      const error = expectFailure(exit)
      assert.equal(error._tag, "IgniteAuthError")
      assert.match(error.message, /Session expired/i)
      assert.match(error.message, /IGNITE_SESSION_COOKIE/)
      assert.doesNotMatch(error.message, /manual-cookie-123/)
      assert.equal(fake.state.requests.filter((r) => r.path === "/ignite/login").length, 0)
    } finally {
      await runtime.dispose()
      await fake.close()
    }
  })

  it("re-logs in once on /noticias 302 expiry and handles empty news and non-HTML errors", async () => {
    const fake = await startFakeIgniteServer()
    const runtime = makeRuntime({
      baseUrl: fake.baseUrl,
      username: Redacted.make("student@example.com"),
      password: Redacted.make("s3cr3t! $pass")
    })

    try {
      await runtime.runPromise(IgniteClient.use((c) => c.listNews))
      fake.state.validSessions.clear()

      const newsAfterRelogin = await runtime.runPromise(IgniteClient.use((c) => c.listNews))
      assert.equal(newsAfterRelogin.length, 2)
      const loginPosts = fake.state.requests.filter((r) => r.method === "POST" && r.path === "/ignite/login")
      assert.equal(loginPosts.length, 2)

      assert.deepEqual(parseNewsHtml('<main><div class="ignite-page"><p>Sin noticias</p></div></main>'), [])

      // Hyphenated wrapper/sibling classes, Object.prototype entity names, encoded style quotes, and page-relative URLs.
      const edgeParsed = parseNewsHtml(
        `<div class="news-card-wrapper">
          <div class="news-card">
            <div class="news-img" style="background-image:url(&quot;uploads/a.jpg&quot;)">
              <span class="news-tag-icon">*</span>
              <span class="news-tag">Aviso</span>
            </div>
            <div class="news-body">
              <h5>Card &toString; 1</h5>
              <p>Texto 1</p>
              <div class="news-date-label">Fecha</div>
              <div class="news-date">06/12/2026</div>
            </div>
          </div>
          <div class="news-card">
            <div class="news-body">
              <h5>Card 2</h5>
              <p>Texto 2</p>
            </div>
          </div>
        </div>`,
        "https://gimnasys.com/ignite/noticias"
      )
      assert.deepEqual(edgeParsed, [
        {
          title: "Card &toString; 1",
          body: "Texto 1",
          tag: "Aviso",
          date: "06/12/2026",
          image: "https://gimnasys.com/ignite/uploads/a.jpg",
          featured: false
        },
        {
          title: "Card 2",
          body: "Texto 2",
          tag: null,
          date: null,
          image: null,
          featured: false
        }
      ])
    } finally {
      await runtime.dispose()
      await fake.close()
    }
  })

  it("treats 200 text/html login-form responses on /noticias as expired sessions", async () => {
    let returnedLoginHtmlOnce = false
    const loginHtml =
      '<div class="ignite-page-login"><form action="/ignite/login?next=/ignite/noticias" method="post"></form></div>'
    assert.equal(isLoginFormHtml(loginHtml), true)

    const fake = await startFakeIgniteServer({
      onApiRequest: (req, res) => {
        if (req.path === "/ignite/noticias") {
          if (req.cookie === "gs_ignite=stale-cookie") {
            res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
            res.end(loginHtml)
            return true
          }
          if (!returnedLoginHtmlOnce) {
            returnedLoginHtmlOnce = true
            res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
            res.end(loginHtml)
            return true
          }
        }
        return false
      }
    })

    const loginRuntime = makeRuntime({
      baseUrl: fake.baseUrl,
      username: Redacted.make("student@example.com"),
      password: Redacted.make("s3cr3t! $pass")
    })
    const cookieRuntime = makeRuntime({
      baseUrl: fake.baseUrl,
      sessionCookie: Redacted.make("gs_ignite=stale-cookie")
    })

    try {
      const news = await loginRuntime.runPromise(IgniteClient.use((c) => c.listNews))
      assert.equal(news.length, 2)
      const loginPosts = fake.state.requests.filter((r) => r.method === "POST" && r.path === "/ignite/login")
      assert.equal(loginPosts.length, 2)

      const cookieExit = await cookieRuntime.runPromiseExit(IgniteClient.use((c) => c.listNews))
      const cookieErr = expectFailure(cookieExit)
      assert.equal(cookieErr._tag, "IgniteAuthError")
      assert.match(cookieErr.message, /IGNITE_SESSION_COOKIE/)
    } finally {
      await loginRuntime.dispose()
      await cookieRuntime.dispose()
      await fake.close()
    }
  })

  it("fails clearly on /noticias expiry in cookie-only mode and on non-HTML responses", async () => {
    const fake = await startFakeIgniteServer({
      validSessions: new Set(["cookie-ok"]),
      onApiRequest: (req, res) => {
        if (req.path === "/ignite/noticias" && req.cookie === "gs_ignite=non-html") {
          res.writeHead(200, { "content-type": "text/plain" })
          res.end("plain text")
          return true
        }
        return false
      }
    })
    const expiredRuntime = makeRuntime({
      baseUrl: fake.baseUrl,
      sessionCookie: Redacted.make("gs_ignite=expired")
    })
    const nonHtmlRuntime = makeRuntime({
      baseUrl: fake.baseUrl,
      sessionCookie: Redacted.make("gs_ignite=non-html")
    })

    try {
      const expiredExit = await expiredRuntime.runPromiseExit(IgniteClient.use((c) => c.listNews))
      const expiredErr = expectFailure(expiredExit)
      assert.equal(expiredErr._tag, "IgniteAuthError")
      assert.match(expiredErr.message, /IGNITE_SESSION_COOKIE/)

      const nonHtmlExit = await nonHtmlRuntime.runPromiseExit(IgniteClient.use((c) => c.listNews))
      const nonHtmlErr = expectFailure(nonHtmlExit)
      assert.equal(nonHtmlErr._tag, "IgniteApiError")
      assert.match(nonHtmlErr.message, /Expected HTML response/i)
    } finally {
      await expiredRuntime.dispose()
      await nonHtmlRuntime.dispose()
      await fake.close()
    }
  })

  it("rejects login when only GET /login sets gs_ignite and POST /login sets no cookie", async () => {
    const fake = await startFakeIgniteServer({
      onLoginGet: (_req, res) => {
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "set-cookie": "gs_ignite=pre-auth-cookie; Path=/ignite; HttpOnly"
        })
        res.end("<form></form>")
        return true
      },
      onLoginPost: (_req, res) => {
        res.writeHead(302, { location: "/ignite/dashboard" })
        res.end()
        return true
      }
    })
    const runtime = makeRuntime({
      baseUrl: fake.baseUrl,
      username: Redacted.make("student@example.com"),
      password: Redacted.make("s3cr3t! $pass")
    })

    try {
      const exit = await runtime.runPromiseExit(IgniteClient.use((c) => c.listMyBookings))
      const error = expectFailure(exit)
      assert.equal(error._tag, "IgniteAuthError")
      assert.match(error.message, /gs_ignite/i)
    } finally {
      await runtime.dispose()
      await fake.close()
    }
  })
})

describe("IgniteClient write routes (book_slot and cancel_booking)", () => {
  it("books and cancels slots using real /api/mis-turnos shapes and confirms state", async () => {
    const fake = await startFakeIgniteServer()
    const runtime = makeRuntime({
      baseUrl: fake.baseUrl,
      username: Redacted.make("student@example.com"),
      password: Redacted.make("s3cr3t! $pass")
    })

    try {
      const booked = await runtime.runPromise(IgniteClient.use((c) => c.bookSlot(456)))
      assert.equal(booked.confirmed, true)
      assert.deepEqual(booked.response, { ok: true })
      assert.ok(Array.isArray(booked.bookings))
      assert.equal(booked.bookings.length, 2)

      const cancelled = await runtime.runPromise(IgniteClient.use((c) => c.cancelBooking(200)))
      assert.equal(cancelled.confirmed, true)
      assert.deepEqual(cancelled.response, { saldo: { disponibles: 2, hasta: "2026-12-31" } })
      assert.ok(Array.isArray(cancelled.bookings))
      assert.equal(cancelled.bookings.length, 1)
    } finally {
      await runtime.dispose()
      await fake.close()
    }
  })

  it("does not falsely confirm booking when an unrelated booking shares the slot ID, or cancelling an absent ID", async () => {
    const fake = await startFakeIgniteServer({
      onApiRequest: (req, res) => {
        if (req.method === "POST" && (req.path === "/ignite/api/reservar" || req.path === "/ignite/api/cancelar")) {
          // Return 200 without modifying state.bookings.
          res.writeHead(200, { "content-type": "application/json" })
          res.end(JSON.stringify({ ok: true }))
          return true
        }
        return false
      }
    })
    const runtime = makeRuntime({
      baseUrl: fake.baseUrl,
      username: Redacted.make("student@example.com"),
      password: Redacted.make("s3cr3t! $pass")
    })

    try {
      // Existing booking has id 101; requesting slotId 101 without a new booking appearing must NOT confirm.
      const bookNoop = await runtime.runPromise(IgniteClient.use((c) => c.bookSlot(101)))
      assert.equal(bookNoop.confirmed, false)

      // Cancelling an ID that was never booked (e.g. a slot ID 999) must NOT confirm.
      const cancelAbsent = await runtime.runPromise(IgniteClient.use((c) => c.cancelBooking(999)))
      assert.equal(cancelAbsent.confirmed, false)

      // Rows lacking numeric IDs cannot confirm cancellation.
      fake.state.bookings.length = 0
      fake.state.bookings.push({ fecha: "2026-12-21", hora: "18:00" })
      const cancelNoIds = await runtime.runPromise(IgniteClient.use((c) => c.cancelBooking(101)))
      assert.equal(cancelNoIds.confirmed, false)
    } finally {
      await runtime.dispose()
      await fake.close()
    }
  })

  it("does not retry POST after timeout and checks GET /api/mis-turnos for confirmation", async () => {
    let postCount = 0
    const fake = await startFakeIgniteServer({
      onApiRequest: async (req, res, state) => {
        if (req.method === "POST" && req.path === "/ignite/api/reservar") {
          postCount++
          // Server creates booking (real shape without idTurnoDisponibilidad) then stalls past timeout.
          state.bookings.push({ id: 300, fecha: "2026-12-23", hora: "19:00" })
          await new Promise((resolve) => setTimeout(resolve, 1000))
          if (!res.writableEnded) {
            res.writeHead(200, { "content-type": "application/json" })
            res.end(JSON.stringify({ ok: true }))
          }
          return true
        }
        return false
      }
    })
    const runtime = makeRuntime({
      baseUrl: fake.baseUrl,
      username: Redacted.make("student@example.com"),
      password: Redacted.make("s3cr3t! $pass"),
      requestTimeoutMs: 500
    })

    try {
      const result = await runtime.runPromise(IgniteClient.use((c) => c.bookSlot(777)))
      assert.equal(postCount, 1, "POST must NOT be retried after timeout")
      assert.equal(result.ambiguous, true)
      assert.equal(result.confirmed, true)
      assert.equal(result.response, null)
      assert.match(result.error ?? "", /timed out/i)
      const stateChecks = fake.state.requests.filter((r) => r.method === "GET" && r.path === "/ignite/api/mis-turnos")
      assert.equal(stateChecks.length, 2)
    } finally {
      await runtime.dispose()
      await fake.close()
    }
  })

  it("preserves successful POST response when post-POST confirmation GET fails", async () => {
    let misTurnosCount = 0
    const fake = await startFakeIgniteServer({
      onApiRequest: (req, res) => {
        if (req.method === "GET" && req.path === "/ignite/api/mis-turnos") {
          misTurnosCount++
          if (misTurnosCount === 2) {
            res.writeHead(503, { "content-type": "text/plain" })
            res.end("Service Unavailable")
            return true
          }
        }
        return false
      }
    })
    const runtime = makeRuntime({
      baseUrl: fake.baseUrl,
      username: Redacted.make("student@example.com"),
      password: Redacted.make("s3cr3t! $pass")
    })

    try {
      const result = await runtime.runPromise(IgniteClient.use((c) => c.bookSlot(456)))
      assert.equal(result.confirmed, false)
      assert.equal(result.ambiguous, true)
      assert.deepEqual(result.response, { ok: true })
      assert.equal(result.bookings, null)
      assert.match(result.error ?? "", /succeeded.*confirmation.*failed/i)
    } finally {
      await runtime.dispose()
      await fake.close()
    }
  })

  it("treats 5xx with JSON error as ambiguous, surfaces error, preserves response, and runs confirmation GET", async () => {
    const fake = await startFakeIgniteServer({
      onApiRequest: (req, res, state) => {
        if (req.method === "POST" && req.path === "/ignite/api/reservar") {
          // Simulate mutation applied before server returned 500 JSON error.
          state.bookings.push({ id: 305, fecha: "2026-12-24", hora: "18:00" })
          res.writeHead(500, { "content-type": "application/json" })
          res.end(JSON.stringify({ error: "Error interno al notificar" }))
          return true
        }
        return false
      }
    })
    const runtime = makeRuntime({
      baseUrl: fake.baseUrl,
      username: Redacted.make("student@example.com"),
      password: Redacted.make("s3cr3t! $pass")
    })

    try {
      const result = await runtime.runPromise(IgniteClient.use((c) => c.bookSlot(456)))
      assert.equal(result.ambiguous, true)
      assert.equal(result.confirmed, true)
      assert.deepEqual(result.response, { error: "Error interno al notificar" })
      assert.match(result.error ?? "", /Error interno al notificar/)

      const reservePosts = fake.state.requests.filter(
        (r) => r.method === "POST" && r.path === "/ignite/api/reservar"
      )
      assert.equal(reservePosts.length, 1)
    } finally {
      await runtime.dispose()
      await fake.close()
    }
  })

  it("re-logs in and retries POST once on exact same-origin 302 to /ignite/login", async () => {
    let expiredPostOnce = false
    const fake = await startFakeIgniteServer({
      onApiRequest: (req, res, state) => {
        if (!expiredPostOnce && req.method === "POST" && req.path === "/ignite/api/reservar") {
          expiredPostOnce = true
          state.validSessions.clear()
          res.writeHead(302, { location: "/ignite/login" })
          res.end()
          return true
        }
        return false
      }
    })
    const runtime = makeRuntime({
      baseUrl: fake.baseUrl,
      username: Redacted.make("student@example.com"),
      password: Redacted.make("s3cr3t! $pass")
    })

    try {
      const booked = await runtime.runPromise(IgniteClient.use((c) => c.bookSlot(456)))
      assert.equal(booked.confirmed, true)

      const reservePosts = fake.state.requests.filter(
        (r) => r.method === "POST" && r.path === "/ignite/api/reservar"
      )
      const loginPosts = fake.state.requests.filter(
        (r) => r.method === "POST" && r.path === "/ignite/login"
      )
      assert.equal(reservePosts.length, 2)
      assert.equal(loginPosts.length, 2)
    } finally {
      await runtime.dispose()
      await fake.close()
    }
  })

  it("does not retry POST on 307 or cross-origin 302 redirects to /ignite/login", async () => {
    for (const redirectCase of [
      { status: 307, location: "/ignite/login" },
      { status: 302, location: "https://other.example/ignite/login" }
    ]) {
      const fake = await startFakeIgniteServer({
        onApiRequest: (req, res) => {
          if (req.method === "POST" && req.path === "/ignite/api/reservar") {
            res.writeHead(redirectCase.status, { location: redirectCase.location })
            res.end()
            return true
          }
          return false
        }
      })
      const runtime = makeRuntime({
        baseUrl: fake.baseUrl,
        username: Redacted.make("student@example.com"),
        password: Redacted.make("s3cr3t! $pass")
      })

      try {
        const result = await runtime.runPromise(IgniteClient.use((c) => c.bookSlot(456)))
        assert.equal(result.ambiguous, true)
        assert.equal(result.confirmed, false)
        const reservePosts = fake.state.requests.filter(
          (r) => r.method === "POST" && r.path === "/ignite/api/reservar"
        )
        assert.equal(reservePosts.length, 1)
      } finally {
        await runtime.dispose()
        await fake.close()
      }
    }
  })

  it("surfaces JSON error field from 4xx write error responses without retrying", async () => {
    const fake = await startFakeIgniteServer({
      onApiRequest: (req, res) => {
        if (req.method === "POST" && req.path === "/ignite/api/reservar") {
          res.writeHead(409, { "content-type": "application/json" })
          res.end(JSON.stringify({ error: "No hay cupos disponibles para este horario" }))
          return true
        }
        return false
      }
    })
    const runtime = makeRuntime({
      baseUrl: fake.baseUrl,
      username: Redacted.make("student@example.com"),
      password: Redacted.make("s3cr3t! $pass")
    })

    try {
      const exit = await runtime.runPromiseExit(IgniteClient.use((c) => c.bookSlot(456)))
      const error = expectFailure(exit)
      assert.equal(error._tag, "IgniteApiError")
      assert.match(error.message, /No hay cupos disponibles para este horario/)

      const reservePosts = fake.state.requests.filter(
        (r) => r.method === "POST" && r.path === "/ignite/api/reservar"
      )
      assert.equal(reservePosts.length, 1)
    } finally {
      await runtime.dispose()
      await fake.close()
    }
  })

  it("rejects invalid ids before making any HTTP call", async () => {
    const fake = await startFakeIgniteServer()
    const runtime = makeRuntime({
      baseUrl: fake.baseUrl,
      username: Redacted.make("student@example.com"),
      password: Redacted.make("s3cr3t! $pass")
    })

    try {
      for (const bad of [0, -5, 1.5, Number.NaN]) {
        const bookExit = await runtime.runPromiseExit(IgniteClient.use((c) => c.bookSlot(bad)))
        assert.equal(expectFailure(bookExit)._tag, "IgniteValidationError")

        const cancelExit = await runtime.runPromiseExit(IgniteClient.use((c) => c.cancelBooking(bad)))
        assert.equal(expectFailure(cancelExit)._tag, "IgniteValidationError")
      }
      assert.equal(fake.state.requests.length, 0)
    } finally {
      await runtime.dispose()
      await fake.close()
    }
  })
})

describe("check_in HTML parser and client", () => {
  it("parses ok, aviso, rechazado, unknown, and missing .g-ingreso HTML cards", () => {
    const ok = parseCheckInHtml(`<main>
      <div class="g-ingreso ok" data-test="1">
        <div class="g-ingreso-icono">✓</div>
        <div class="g-ingreso-titulo">&iexcl;Ingreso registrado!</div>
        <div class="g-ingreso-nombre">Mar&iacute;a &amp; Jos&eacute;</div>
        <div class="g-ingreso-plan">Pase Libre</div>
        <div class="g-ingreso-detalle"><div>Turno 18:00</div><div>¡A entrenar!</div></div>
      </div>
    </main>`)
    assert.deepEqual(ok, {
      status: "ok",
      ok: true,
      title: "¡Ingreso registrado!",
      detail: "Turno 18:00¡A entrenar!",
      studentName: "María & José",
      plan: "Pase Libre"
    })

    const aviso = parseCheckInHtml(`<div class='card g-ingreso aviso'>
      <div class="g-ingreso-titulo">Aviso</div>
      <div class="g-ingreso-nombre">Juan</div>
      <div class="g-ingreso-detalle">Ingreso repetido.</div>
    </div>`)
    assert.deepEqual(aviso, {
      status: "aviso",
      ok: false,
      title: "Aviso",
      detail: "Ingreso repetido.",
      studentName: "Juan"
    })
    assert.equal("plan" in (aviso ?? {}), false)

    const rechazado = parseCheckInHtml(`<div class="g-ingreso rechazado">
      <div class="g-ingreso-icono">✕</div>
      <div class="g-ingreso-titulo">QR inválido</div>
      <div class="g-ingreso-detalle">Este QR no es el de la entrada del gimnasio. Pedí ayuda en recepción.</div>
    </div>`)
    assert.deepEqual(rechazado, {
      status: "rechazado",
      ok: false,
      title: "QR inválido",
      detail: "Este QR no es el de la entrada del gimnasio. Pedí ayuda en recepción."
    })
    assert.equal("studentName" in (rechazado ?? {}), false)
    assert.equal("plan" in (rechazado ?? {}), false)

    const unknown = parseCheckInHtml(`<div class="g-ingreso otro">
      <div class="g-ingreso-titulo">Estado nuevo</div>
      <div class="g-ingreso-detalle">Detalle</div>
    </div>`)
    assert.deepEqual(unknown, {
      status: "unknown",
      ok: false,
      title: "Estado nuevo",
      detail: "Detalle"
    })

    assert.equal(parseCheckInHtml("<html><body><div class='g-ingreso-wrapper'><p>Sin tarjeta</p></div></body></html>"), null)
    assert.equal(parseCheckInHtml("<html><body><h1>Error</h1></body></html>"), null)

    // Commented-out cards must be ignored; whitespace around `=` in class attribute must parse.
    assert.equal(
      parseCheckInHtml(`<!-- <div class="g-ingreso ok"><div class="g-ingreso-titulo">Fake</div></div> --><p>Nope</p>`),
      null
    )
    const spaced = parseCheckInHtml(
      `<!-- <div class="g-ingreso rechazado"><div class="g-ingreso-titulo">Old</div></div> -->
       <div class = "g-ingreso ok"><div class = "g-ingreso-titulo">OK</div><div class = "g-ingreso-detalle">Listo</div></div>`
    )
    assert.deepEqual(spaced, {
      status: "ok",
      ok: true,
      title: "OK",
      detail: "Listo"
    })
  })

  it("supports explicit code param, IGNITE_CHECKIN_CODE fallback, validation, and missing-both errors", async () => {
    const fake = await startFakeIgniteServer()
    const envRuntime = ManagedRuntime.make(
      IgniteClient.makeLayer(
        configFromEnv({
          IGNITE_BASE_URL: fake.baseUrl,
          IGNITE_USERNAME: "student@example.com",
          IGNITE_PASSWORD: "s3cr3t! $pass",
          IGNITE_CHECKIN_CODE: "  FAKE-OK-CODE  "
        })
      )
    )
    const noCodeRuntime = makeRuntime({
      baseUrl: fake.baseUrl,
      username: Redacted.make("student@example.com"),
      password: Redacted.make("s3cr3t! $pass")
    })

    try {
      // Uses IGNITE_CHECKIN_CODE fallback when code is omitted.
      const fromEnv = await envRuntime.runPromise(IgniteClient.use((c) => c.checkIn()))
      assert.deepEqual(fromEnv, {
        status: "ok",
        ok: true,
        title: "¡Ingreso registrado!",
        detail: "Tu asistencia quedó registrada.\nBuen entrenamiento.",
        studentName: "Juan Pérez",
        plan: "Plan Full"
      })
      assert.doesNotMatch(JSON.stringify(fromEnv), /FAKE-OK-CODE/)

      // Explicit code overrides IGNITE_CHECKIN_CODE and preserves special characters via URL encoding.
      const override = await envRuntime.runPromise(IgniteClient.use((c) => c.checkIn("  FAKE+CODE/1&2=3  ")))
      assert.equal(override.status, "ok")
      assert.equal(override.ok, true)

      const aviso = await envRuntime.runPromise(IgniteClient.use((c) => c.checkIn("FAKE-AVISO-CODE")))
      assert.equal(aviso.status, "aviso")
      assert.equal(aviso.ok, false)

      const rejected = await envRuntime.runPromise(IgniteClient.use((c) => c.checkIn("BAD-CODE")))
      assert.equal(rejected.status, "rechazado")
      assert.equal(rejected.ok, false)
      assert.equal(rejected.title, "QR inválido")

      const ingresoReqs = fake.state.requests.filter((r) => r.path === "/ignite/ingreso")
      assert.deepEqual(
        ingresoReqs.map((r) => r.query["c"]),
        ["FAKE-OK-CODE", "FAKE+CODE/1&2=3", "FAKE-AVISO-CODE", "BAD-CODE"]
      )

      const countBeforeInvalid = fake.state.requests.length

      // Explicit blank code fails validation and does NOT fall back to IGNITE_CHECKIN_CODE.
      for (const blank of ["", "   "]) {
        const blankExit = await envRuntime.runPromiseExit(IgniteClient.use((c) => c.checkIn(blank)))
        const blankErr = expectFailure(blankExit)
        assert.equal(blankErr._tag, "IgniteValidationError")
      }

      // Missing both code and IGNITE_CHECKIN_CODE fails cleanly before making any HTTP call.
      const missingExit = await noCodeRuntime.runPromiseExit(IgniteClient.use((c) => c.checkIn()))
      const missingErr = expectFailure(missingExit)
      assert.equal(missingErr._tag, "IgniteConfigError")
      assert.match(missingErr.message, /IGNITE_CHECKIN_CODE/)
      assert.equal(fake.state.requests.length, countBeforeInvalid)
    } finally {
      await envRuntime.dispose()
      await noCodeRuntime.dispose()
      await fake.close()
    }
  })

  it("handles 302 session expiry on /ingreso without following redirect silently", async () => {
    const fake = await startFakeIgniteServer({
      onApiRequest: (req, res, state) => {
        if (req.path === "/ignite/ingreso") {
          const cookies = parseCookieHeader(req.cookie)
          const session = cookies["gs_ignite"]
          if (!session || !state.validSessions.has(session)) {
            res.writeHead(302, { location: "/ignite/login?next=/ignite/ingreso" })
            res.end()
            return true
          }
        }
        return false
      }
    })
    const loginRuntime = makeRuntime({
      baseUrl: fake.baseUrl,
      username: Redacted.make("student@example.com"),
      password: Redacted.make("s3cr3t! $pass"),
      checkInCode: Redacted.make("FAKE-OK-CODE")
    })
    const cookieRuntime = makeRuntime({
      baseUrl: fake.baseUrl,
      sessionCookie: Redacted.make("gs_ignite=expired-cookie"),
      checkInCode: Redacted.make("FAKE-OK-CODE")
    })

    try {
      await loginRuntime.runPromise(IgniteClient.use((c) => c.listMyBookings))
      fake.state.validSessions.clear()

      const res = await loginRuntime.runPromise(IgniteClient.use((c) => c.checkIn()))
      assert.equal(res.status, "ok")
      assert.equal(res.ok, true)

      const loginPosts = fake.state.requests.filter((r) => r.method === "POST" && r.path === "/ignite/login")
      const ingresoCalls = fake.state.requests.filter((r) => r.path === "/ignite/ingreso")
      assert.equal(loginPosts.length, 2)
      assert.equal(ingresoCalls.length, 2)

      // Cookie-only mode fails with IgniteAuthError and never calls /login.
      const loginCountBeforeCookie = fake.state.requests.filter((r) => r.path === "/ignite/login").length
      const cookieExit = await cookieRuntime.runPromiseExit(IgniteClient.use((c) => c.checkIn()))
      const cookieErr = expectFailure(cookieExit)
      assert.equal(cookieErr._tag, "IgniteAuthError")
      assert.match(cookieErr.message, /IGNITE_SESSION_COOKIE/)
      assert.doesNotMatch(cookieErr.message, /FAKE-OK-CODE|\?c=/)
      assert.equal(
        fake.state.requests.filter((r) => r.path === "/ignite/login").length,
        loginCountBeforeCookie
      )
    } finally {
      await loginRuntime.dispose()
      await cookieRuntime.dispose()
      await fake.close()
    }
  })

  it("never leaks check-in code or query string in errors/responses and does not retry valid cards or non-auth failures", async () => {
    const secretCode = "SECRET+FAKE/QR=98765"
    const encodedSecret = encodeURIComponent(secretCode)
    const secretLeakRe = /SECRET\+FAKE\/QR=98765|SECRET%2BFAKE%2FQR%3D98765|\?c=/
    let mode:
      | "500"
      | "timeout"
      | "non-html"
      | "missing-card"
      | "expired-loop"
      | "card-with-login-form"
      | "echo-card" = "500"
    let ingresoAttempts = 0

    const fake = await startFakeIgniteServer({
      onApiRequest: async (req, res) => {
        if (req.path !== "/ignite/ingreso") return false
        ingresoAttempts++
        if (mode === "500") {
          res.writeHead(500, { "content-type": "text/plain" })
          res.end(`Internal error for ${secretCode}`)
          return true
        }
        if (mode === "timeout") {
          await new Promise((resolve) => setTimeout(resolve, 1000))
          if (!res.writableEnded) {
            res.writeHead(200, { "content-type": "text/html" })
            res.end(`<div class="g-ingreso ok"><div class="g-ingreso-titulo">OK</div></div>`)
          }
          return true
        }
        if (mode === "non-html") {
          res.writeHead(200, { "content-type": `application/json; url=/ignite/ingreso?c=${secretCode}` })
          res.end(JSON.stringify({ code: secretCode }))
          return true
        }
        if (mode === "missing-card") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
          res.end(`<html><body><p>Unexpected page ${secretCode}</p></body></html>`)
          return true
        }
        if (mode === "card-with-login-form") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
          res.end(
            `<div class="g-ingreso ok"><div class="g-ingreso-titulo">OK</div><div class="g-ingreso-detalle">Registrado</div></div><form action="/ignite/login" method="post"></form>`
          )
          return true
        }
        if (mode === "echo-card") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
          res.end(
            `<div class="g-ingreso rechazado"><div class="g-ingreso-titulo">QR inválido</div><div class="g-ingreso-detalle">No válido: /ignite/ingreso?c=${secretCode} (${encodedSecret})</div></div>`
          )
          return true
        }
        res.writeHead(302, { location: `/ignite/login?next=/ignite/ingreso?c=${secretCode}` })
        res.end()
        return true
      }
    })

    const runtime = makeRuntime({
      baseUrl: fake.baseUrl,
      username: Redacted.make("student@example.com"),
      password: Redacted.make("s3cr3t! $pass"),
      requestTimeoutMs: 500
    })

    try {
      for (const nextMode of ["500", "timeout", "non-html", "missing-card"] as const) {
        mode = nextMode
        ingresoAttempts = 0
        const exit = await runtime.runPromiseExit(IgniteClient.use((c) => c.checkIn(secretCode)))
        const err = expectFailure(exit)
        assert.equal(err._tag, "IgniteApiError")
        assert.equal(ingresoAttempts, 1, `must not retry /ingreso on ${nextMode}`)
        assert.doesNotMatch(err.message, secretLeakRe)
      }

      mode = "card-with-login-form"
      ingresoAttempts = 0
      const cardWithForm = await runtime.runPromise(IgniteClient.use((c) => c.checkIn(secretCode)))
      assert.equal(cardWithForm.status, "ok")
      assert.equal(cardWithForm.ok, true)
      assert.equal(ingresoAttempts, 1, "must not retry when a valid .g-ingreso card is present")

      mode = "echo-card"
      ingresoAttempts = 0
      const echoCard = await runtime.runPromise(IgniteClient.use((c) => c.checkIn(secretCode)))
      assert.equal(echoCard.status, "rechazado")
      assert.doesNotMatch(JSON.stringify(echoCard), secretLeakRe)

      mode = "expired-loop"
      ingresoAttempts = 0
      const expiredExit = await runtime.runPromiseExit(IgniteClient.use((c) => c.checkIn(secretCode)))
      const expiredErr = expectFailure(expiredExit)
      assert.equal(expiredErr._tag, "IgniteAuthError")
      assert.equal(ingresoAttempts, 2)
      assert.doesNotMatch(expiredErr.message, secretLeakRe)
    } finally {
      await runtime.dispose()
      await fake.close()
    }
  })
})

describe("MCP server tools and input validation", () => {
  it("exposes all 10 tools with expected annotations and validates date, id, and check_in inputs", async () => {
    const fake = await startFakeIgniteServer()
    const runtime = makeRuntime({
      baseUrl: fake.baseUrl,
      username: Redacted.make("student@example.com"),
      password: Redacted.make("s3cr3t! $pass"),
      checkInCode: Redacted.make("FAKE-OK-CODE")
    })
    const server = createIgniteMcpServer((effect) => runtime.runPromiseExit(effect))
    const client = new Client({ name: "ignite-test-client", version: "0.1.0" })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()

    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])

    try {
      const { tools } = await client.listTools()
      const byName = new Map(tools.map((t) => [t.name, t]))
      assert.deepEqual(Array.from(byName.keys()).sort(), [
        "book_slot",
        "cancel_booking",
        "check_in",
        "get_availability",
        "get_makeup_credits",
        "get_payment_summary",
        "list_my_bookings",
        "list_news",
        "list_notifications",
        "list_schedule"
      ])

      for (const ro of [
        "list_my_bookings",
        "get_availability",
        "list_schedule",
        "get_makeup_credits",
        "get_payment_summary",
        "list_notifications",
        "list_news"
      ]) {
        assert.equal(byName.get(ro)?.annotations?.readOnlyHint, true)
        assert.equal(byName.get(ro)?.annotations?.destructiveHint, false)
      }

      for (const rw of ["book_slot", "cancel_booking", "check_in"]) {
        assert.equal(byName.get(rw)?.annotations?.readOnlyHint, false)
        assert.equal(byName.get(rw)?.annotations?.destructiveHint, true)
        assert.equal(byName.get(rw)?.annotations?.idempotentHint, false)
      }

      // Invalid inputs rejected without hitting HTTP server.
      const reversedRange = await client.callTool({
        name: "get_availability",
        arguments: { start: "2026-12-10", end: "2026-12-01" }
      })
      assert.equal(reversedRange.isError, true)

      const badCalendarDate = await client.callTool({
        name: "list_schedule",
        arguments: { date: "2026-02-30" }
      })
      assert.equal(badCalendarDate.isError, true)

      const badFormat = await client.callTool({
        name: "list_schedule",
        arguments: { date: "2026/12/01" }
      })
      assert.equal(badFormat.isError, true)

      const badSlotId = await client.callTool({
        name: "book_slot",
        arguments: { idTurnoDisponibilidad: 0 }
      })
      assert.equal(badSlotId.isError, true)

      const badBookingId = await client.callTool({
        name: "cancel_booking",
        arguments: { idReservaTurno: -3 }
      })
      assert.equal(badBookingId.isError, true)

      const blankCheckIn = await client.callTool({
        name: "check_in",
        arguments: { code: "   " }
      })
      assert.equal(blankCheckIn.isError, true)

      assert.equal(fake.state.requests.length, 0)

      // check_in with omitted code falls back to configured checkInCode.
      const checkInCall = await client.callTool({
        name: "check_in",
        arguments: {}
      })
      assert.notEqual(checkInCall.isError, true)
      const checkInText = firstTextContent(checkInCall)
      assert.doesNotMatch(checkInText, /FAKE-OK-CODE/)
      assert.deepEqual(JSON.parse(checkInText), {
        status: "ok",
        ok: true,
        title: "¡Ingreso registrado!",
        detail: "Tu asistencia quedó registrada.\nBuen entrenamiento.",
        studentName: "Juan Pérez",
        plan: "Plan Full"
      })

      // Valid leap-day schedule call works.
      const leapCall = await client.callTool({
        name: "list_schedule",
        arguments: { date: "2024-02-29" }
      })
      assert.notEqual(leapCall.isError, true)
      assert.deepEqual(JSON.parse(firstTextContent(leapCall)), [
        { id: 456, hora: "19:00", cupos: 3, fechaSolicitada: "2024-02-29" }
      ])

      // Equal start/end range works.
      const sameDayCall = await client.callTool({
        name: "get_availability",
        arguments: { start: "2026-12-15", end: "2026-12-15" }
      })
      assert.notEqual(sameDayCall.isError, true)
    } finally {
      await client.close()
      await server.close()
      await runtime.dispose()
      await fake.close()
    }
  })
})

const runNode = (args: string[], env: NodeJS.ProcessEnv = {}) =>
  new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, args, { env, stdio: ["ignore", "pipe", "pipe"] })
    let stdout = ""
    let stderr = ""
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk })
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk })
    child.on("error", reject)
    child.on("close", (code) => resolve({ code, stdout, stderr }))
  })

it("imports single Effect modules, not the slow-loading barrels", () => {
  const root = path.resolve(import.meta.dirname, "..")
  const files = globSync("{src,api,test}/**/*.ts", { cwd: root })
  assert.ok(files.length > 0)
  for (const file of files) {
    assert.doesNotMatch(readFileSync(path.join(root, file), "utf8"), /(?:from |import ?\(?)"effect(?:\/http)?"/, file)
  }
})

describe("local CLI (dist/cli.js)", () => {
  const cliPath = path.resolve(import.meta.dirname, "../dist/cli.js")
  const cli = (args: string[], env?: NodeJS.ProcessEnv) => runNode([cliPath, ...args], env)

  it("shows help without credentials and fails cleanly without auth", async () => {
    const help = await cli(["--help"])
    assert.equal(help.code, 0)
    assert.equal(help.stderr, "")
    assert.match(help.stdout, /check_in --confirm/)
    const missing = await cli(["list_my_bookings"])
    assert.equal(missing.code, 1)
    assert.equal(missing.stdout, "")
    assert.match(missing.stderr, /IGNITE_SESSION_COOKIE/)
  })

  it("answers help and rejected arguments without loading the client", async () => {
    const hook = `import { registerHooks } from "node:module"
      registerHooks({ resolve(specifier, context, next) {
        if (/client\\.js$|^effect\\/(Cause|Effect|Exit)$/.test(specifier)) throw new Error("Loaded " + specifier)
        return next(specifier, context)
      } })`
    const run = (...args: string[]) =>
      runNode(["--import", `data:text/javascript,${encodeURIComponent(hook)}`, cliPath, ...args])
    assert.equal((await run("--help")).code, 0)
    assert.match((await run("unknown")).stderr, /Invalid arguments/)
    // A valid command does load the client, so the hook must stop it.
    assert.match((await run("list_news")).stderr, /Unexpected internal error/)
  })

  it("runs all ten operations with environment auth and one JSON result each", async (t) => {
    const code = crypto.randomUUID()
    const password = crypto.randomUUID()
    const fake = await startFakeIgniteServer({
      validUsername: "1",
      validPassword: password,
      onApiRequest(req, res) {
        if (req.path !== "/ignite/ingreso" || req.query["c"] !== code) return false
        res.writeHead(200, { "content-type": "text/html" })
        res.end(`<div class="g-ingreso ok"><div class="g-ingreso-detalle">?c=${code}</div></div>`)
        return true
      }
    })
    t.after(fake.close)
    const run = async (...args: string[]) => {
      const result = await cli(args, {
        IGNITE_BASE_URL: fake.baseUrl,
        IGNITE_USERNAME: "1",
        IGNITE_PASSWORD: password,
        IGNITE_CHECKIN_CODE: code
      })
      assert.equal(result.code, 0)
      assert.equal(result.stderr, "")
      assert.ok(!result.stdout.includes(code) && !result.stdout.includes(password))
      return JSON.parse(result.stdout)
    }
    assert.deepEqual(await run("list_my_bookings"), fake.state.bookings)
    const range = await run("get_availability", "2026-12-21", "2026-12-27")
    assert.equal(range[0].fecha, "2026-12-21")
    assert.equal(range[1].fecha, "2026-12-27")
    assert.equal((await run("list_schedule", "2026-12-22"))[0].fechaSolicitada, "2026-12-22")
    assert.equal((await run("get_makeup_credits")).saldo.disponibles, 1)
    assert.equal((await run("get_payment_summary")).total, 50000)
    assert.equal((await run("list_notifications")).noLeidas, 1)
    assert.equal((await run("list_news"))[0].title, "Feriado & horarios")
    assert.equal((await run("book_slot", "--slot-id", "456", "--confirm")).confirmed, true)
    assert.equal((await run("cancel_booking", "--booking-id", "101", "--confirm")).confirmed, true)
    assert.equal((await run("check_in", "--confirm")).ok, true)
    assert.deepEqual(
      fake.state.requests.filter((r) => r.method === "POST" && r.path !== "/ignite/login").map((r) => JSON.parse(r.body)),
      [{ idTurnoDisponibilidad: 456 }, { idReservaTurno: 101 }]
    )
  })

  it("rejects invalid input, unconfirmed or imprecise writes and code arguments before HTTP", async (t) => {
    const fake = await startFakeIgniteServer()
    t.after(fake.close)
    const env = { IGNITE_BASE_URL: fake.baseUrl, IGNITE_SESSION_COOKIE: `gs_ignite=${crypto.randomUUID()}` }
    const missingCode = await cli(["check_in", "--confirm"], env)
    assert.equal(missingCode.code, 1)
    assert.equal(missingCode.stdout, "")
    assert.match(missingCode.stderr, /IGNITE_CHECKIN_CODE/)
    for (const args of [
      ["unknown"], ["list_news", "--confirm"], ["get_availability", "2026-12-27", "2026-12-21"],
      ["list_schedule", "2026-02-30"], ["book_slot", "--slot-id", "456"], ["cancel_booking", "--booking-id", "101"],
      ["book_slot", "--booking-id", "101", "--confirm"], ["cancel_booking", "--slot-id", "456", "--confirm"],
      ["cancel_booking", "--booking-id", "1e2", "--confirm"], ["book_slot", "--slot-id", "0", "--confirm"],
      ["book_slot", "--slot-id", "9007199254740993", "--confirm"], ["book_slot", "--slot-id", "456", "--confirm", "extra"],
      ["check_in"], ["check_in", "--confirm", "--code"], ["check_in", "--confirm", "--confirm"]
    ]) {
      const result = await cli(args, { ...env, IGNITE_CHECKIN_CODE: crypto.randomUUID() })
      assert.equal(result.code, 1, args.join(" "))
      assert.equal(result.stdout, "")
      assert.match(result.stderr, /^ignite: /)
    }
    assert.equal(fake.state.requests.length, 0)
  })

  it("keeps reflected cookie data out of failures and ambiguous write results", async (t) => {
    const session = crypto.randomUUID()
    const password = crypto.randomUUID()
    const fake = await startFakeIgniteServer({
      validUsername: "18",
      validPassword: password,
      validSessions: new Set([session]),
      onApiRequest(req, res) {
        if (req.method !== "POST") return false
        res.writeHead(req.path === "/ignite/api/reservar" ? 400 : 500, { "content-type": "application/json" })
        res.end(JSON.stringify({
          error: req.cookie,
          cookies: parseCookieHeader(req.cookie),
          [req.cookie ?? "missing"]: "reflected key",
          [req.cookie?.includes(session) ? session : `18:${password}`]: "reflected credential"
        }))
        return true
      }
    })
    t.after(fake.close)
    const env = { IGNITE_BASE_URL: fake.baseUrl, IGNITE_SESSION_COOKIE: `gs_ignite=${session}` }
    const rejected = await cli(["book_slot", "--slot-id", "456", "--confirm"], env)
    assert.equal(rejected.code, 1)
    assert.equal(rejected.stdout, "")
    assert.ok(rejected.stderr && !rejected.stderr.includes(session))
    const uncertain = await cli(["cancel_booking", "--booking-id", "101", "--confirm"], env)
    assert.equal(uncertain.code, 0)
    assert.equal(uncertain.stderr, "")
    assert.ok(!uncertain.stdout.includes(session))
    assert.equal(JSON.parse(uncertain.stdout).ambiguous, true)
    const login = await cli(["cancel_booking", "--booking-id", "101", "--confirm"], {
      IGNITE_BASE_URL: fake.baseUrl,
      IGNITE_USERNAME: "18",
      IGNITE_PASSWORD: password
    })
    assert.equal(login.code, 0)
    assert.equal(login.stderr, "")
    assert.ok(!login.stdout.includes("sess-1") && !login.stdout.includes(password))
    const result = JSON.parse(login.stdout)
    assert.equal(result.ambiguous, true)
    assert.equal(result.bookings[0].hora, "18:00")
    assert.equal(fake.state.requests.filter((r) => r.method === "POST" && r.path !== "/ignite/login").length, 3)
  })
})

describe("stdio MCP entrypoint (dist/index.js)", () => {
  const entryPath = path.resolve(import.meta.dirname, "../dist/index.js")

  it("fails fast with a clear message when credentials are missing", async () => {
    const result = await runNode([entryPath], { PATH: process.env["PATH"] ?? "" })

    assert.notEqual(result.code, 0)
    assert.equal(result.stdout, "")
    assert.match(result.stderr, /IGNITE_USERNAME.*IGNITE_PASSWORD.*IGNITE_SESSION_COOKIE/i)
  })

  it("serves MCP over stdio using env credentials without leaking secrets", async () => {
    const secretUser = "stdio-user@example.com"
    const secretPass = "p@ss $with 'quotes' & spaces"
    const fake = await startFakeIgniteServer({
      validUsername: secretUser,
      validPassword: secretPass
    })

    const stderrChunks: Array<string> = []
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [entryPath],
      env: {
        PATH: process.env["PATH"] ?? "",
        IGNITE_BASE_URL: fake.baseUrl,
        IGNITE_USERNAME: secretUser,
        IGNITE_PASSWORD: secretPass
      },
      stderr: "pipe"
    })
    transport.stderr?.on("data", (chunk: Buffer) => {
      stderrChunks.push(chunk.toString("utf8"))
    })

    const client = new Client({ name: "ignite-stdio-test", version: "0.1.0" })
    try {
      await client.connect(transport)
      const res = await client.callTool({ name: "get_payment_summary", arguments: {} })
      assert.notEqual(res.isError, true)
      assert.equal((JSON.parse(firstTextContent(res)) as { total: number }).total, 50000)

      const stderrText = stderrChunks.join("")
      assert.doesNotMatch(stderrText, /stdio-user|quotes/)
    } finally {
      await client.close()
      await fake.close()
    }
  })
})

describe("Vercel Streamable HTTP handler (api/mcp.ts)", () => {
  const mcpPost = (body: unknown, authHeader?: string): Request =>
    new Request("https://ignite-mcp.vercel.app/api/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(authHeader !== undefined ? { authorization: authHeader } : {})
      },
      body: JSON.stringify(body)
    })

  it("fails closed with 500 when MCP_AUTH_TOKEN is unset or blank", async () => {
    for (const token of [undefined, "", "   "]) {
      const handler = createMcpHttpHandler({ getAuthToken: () => token })
      const res = await handler(
        mcpPost({ jsonrpc: "2.0", id: 1, method: "tools/list" }, "Bearer anything")
      )
      assert.equal(res.status, 500)
    }
  })

  it("returns 401 when Authorization header is missing, malformed, or wrong", async () => {
    const handler = createMcpHttpHandler({ getAuthToken: () => "expected-secret-token" })

    const cases = [undefined, "", "Basic dXNlcjpwYXNz", "Bearer wrong-token", "Bearer expected-secret-token extra"]
    for (const auth of cases) {
      const res = await handler(mcpPost({ jsonrpc: "2.0", id: 1, method: "tools/list" }, auth))
      assert.equal(res.status, 401)
      assert.equal(res.headers.get("www-authenticate"), "Bearer")
      const text = await res.text()
      assert.doesNotMatch(text, /expected-secret-token/)
    }
  })

  it("returns 405 for non-POST requests after authentication", async () => {
    const handler = createMcpHttpHandler({ getAuthToken: () => "expected-secret-token" })
    const res = await handler(
      new Request("https://ignite-mcp.vercel.app/api/mcp", {
        method: "GET",
        headers: {
          accept: "text/event-stream",
          authorization: "Bearer expected-secret-token"
        }
      })
    )
    assert.equal(res.status, 405)
    assert.equal(res.headers.get("allow"), "POST")
  })

  it("handles initialize, tools/list, and warm-session tool calls with valid Bearer token", async () => {
    const fake = await startFakeIgniteServer()
    const runtime = makeRuntime({
      baseUrl: fake.baseUrl,
      username: Redacted.make("student@example.com"),
      password: Redacted.make("s3cr3t! $pass")
    })
    const handler = createMcpHttpHandler({
      getAuthToken: () => "expected-secret-token",
      getRuntime: () => runtime
    })

    try {
      const initRes = await handler(
        mcpPost(
          {
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2025-03-26",
              capabilities: {},
              clientInfo: { name: "http-test-client", version: "0.1.0" }
            }
          },
          "Bearer expected-secret-token"
        )
      )
      assert.equal(initRes.status, 200)
      const initJson = (await initRes.json()) as { result?: { serverInfo?: { name?: string } } }
      assert.equal(initJson.result?.serverInfo?.name, "ignite-mcp")

      const listRes = await handler(
        mcpPost({ jsonrpc: "2.0", id: 2, method: "tools/list" }, "Bearer expected-secret-token")
      )
      assert.equal(listRes.status, 200)
      const listJson = (await listRes.json()) as { result?: { tools?: Array<{ name: string }> } }
      const toolNames = (listJson.result?.tools ?? []).map((t) => t.name).sort()
      assert.deepEqual(toolNames, [
        "book_slot",
        "cancel_booking",
        "check_in",
        "get_availability",
        "get_makeup_credits",
        "get_payment_summary",
        "list_my_bookings",
        "list_news",
        "list_notifications",
        "list_schedule"
      ])

      // Call two tools across separate stateless HTTP requests and confirm the warm runtime reuses gs_ignite.
      const call1 = await handler(
        mcpPost(
          {
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: { name: "list_schedule", arguments: { date: "2026-12-21" } }
          },
          "Bearer expected-secret-token"
        )
      )
      assert.equal(call1.status, 200)
      const call1Json = (await call1.json()) as { result?: unknown }
      assert.deepEqual(JSON.parse(firstTextContent(call1Json.result)), [
        { id: 456, hora: "19:00", cupos: 3, fechaSolicitada: "2026-12-21" }
      ])

      const call2 = await handler(
        mcpPost(
          {
            jsonrpc: "2.0",
            id: 4,
            method: "tools/call",
            params: { name: "get_payment_summary", arguments: {} }
          },
          "Bearer expected-secret-token"
        )
      )
      assert.equal(call2.status, 200)
      const call2Json = (await call2.json()) as { result?: unknown }
      assert.equal((JSON.parse(firstTextContent(call2Json.result)) as { total: number }).total, 50000)

      const loginPosts = fake.state.requests.filter((r) => r.method === "POST" && r.path === "/ignite/login")
      assert.equal(loginPosts.length, 1, "warm serverless runtime should reuse gs_ignite across requests")
    } finally {
      await runtime.dispose()
      await fake.close()
    }
  })

  it("reuses the module-scope runtime across requests through the default fetch export", async () => {
    const fake = await startFakeIgniteServer()
    const envKeys = [
      "MCP_AUTH_TOKEN",
      "IGNITE_BASE_URL",
      "IGNITE_USERNAME",
      "IGNITE_PASSWORD",
      "IGNITE_SESSION_COOKIE"
    ] as const
    const previous = new Map<string, string | undefined>(envKeys.map((k) => [k, process.env[k]]))

    process.env["MCP_AUTH_TOKEN"] = "default-export-token"
    process.env["IGNITE_BASE_URL"] = fake.baseUrl
    process.env["IGNITE_USERNAME"] = "student@example.com"
    process.env["IGNITE_PASSWORD"] = "s3cr3t! $pass"
    delete process.env["IGNITE_SESSION_COOKIE"]

    try {
      const first = await mcpEndpoint.fetch(
        mcpPost(
          {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "list_schedule", arguments: { date: "2026-12-21" } }
          },
          "Bearer default-export-token"
        )
      )
      assert.equal(first.status, 200)
      const firstJson = (await first.json()) as { result?: { isError?: boolean } }
      assert.notEqual(firstJson.result?.isError, true)
      assert.deepEqual(JSON.parse(firstTextContent(firstJson.result)), [
        { id: 456, hora: "19:00", cupos: 3, fechaSolicitada: "2026-12-21" }
      ])

      const second = await mcpEndpoint.fetch(
        mcpPost(
          {
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "get_payment_summary", arguments: {} }
          },
          "Bearer default-export-token"
        )
      )
      assert.equal(second.status, 200)
      const secondJson = (await second.json()) as { result?: { isError?: boolean } }
      assert.notEqual(secondJson.result?.isError, true)
      assert.equal((JSON.parse(firstTextContent(secondJson.result)) as { total: number }).total, 50000)

      const loginPosts = fake.state.requests.filter((r) => r.method === "POST" && r.path === "/ignite/login")
      assert.equal(loginPosts.length, 1)
    } finally {
      for (const key of envKeys) {
        const prev = previous.get(key)
        if (prev === undefined) {
          delete process.env[key]
        } else {
          process.env[key] = prev
        }
      }
      await fake.close()
    }
  })
})

describe("Public docs endpoint (api/docs.ts)", () => {
  const originalOrigin = process.env["LINK_ORIGIN"]
  beforeEach(() => { delete process.env["LINK_ORIGIN"] })
  afterEach(() => {
    if (originalOrigin === undefined) delete process.env["LINK_ORIGIN"]
    else process.env["LINK_ORIGIN"] = originalOrigin
  })

  it("uses the configured HTTPS origin for member links on aliases", async () => {
    process.env["LINK_ORIGIN"] = "https://members.example"
    const html = await docsEndpoint.fetch(new Request("https://alias.example/")).text()
    assert.match(html, /id="member-url">https:\/\/members\.example\/api\/linked</)
    assert.match(html, /href="https:\/\/members\.example\/api\/disconnect"/)
    assert.doesNotMatch(html, /alias\.example\/api\/(linked|disconnect)/)
    const docs = await docsEndpoint.fetch(new Request("https://alias.example/docs?format=json")).json()
    assert.equal(docs.endpoint, "https://members.example/api/linked")
    assert.equal(docs.privateHermes.endpoint, "https://alias.example/api/mcp")
    assert.match(docs.setup.members.join(" "), /members\.example\/api\/disconnect/)

    process.env["LINK_ORIGIN"] = "https://invalid.example/secret"
    const fallback = await docsEndpoint.fetch(new Request("https://alias.example/")).text()
    assert.doesNotMatch(fallback, /invalid\.example/)
    assert.match(fallback, /id="member-url">https:\/\/alias\.example\/api\/linked</)
  })

  it("shows the member URL and illustrates each write only after explicit confirmation", async () => {
    const html = await docsEndpoint.fetch(new Request("https://gym.example/")).text()
    assert.match(html, /id="member-url">https:\/\/gym\.example\/api\/linked</)
    assert.match(html, /integración no oficial.*?clave de Gimnasys.*?Nunca la envíes por chat.*?id="member-url"/s)
    assert.match(html, /<\/button>\s*<span id="copy-status" class="sr-only" role="status">/)
    assert.match(html, /src="\/landing\.js"/)
    assert.match(html, /href="\/landing\.css"/)
    const chats = new Map(Array.from(html.matchAll(/<ol id="(demo-\w+)".*?>(.*?)<\/ol>/gs),
      ([, id, body]) => [id, body] as const))
    assert.equal(chats.size, 3)
    for (const [action, steps] of [
      ["book_slot", ["list_schedule", "Sí, reservame a las 18.", "book_slot", "Reserva confirmada"]],
      ["cancel_booking", ["list_my_bookings", "Sí, cancelá el de las 18.", "cancel_booking", "Reserva cancelada"]],
      ["check_in", ["Sí, registrá mi ingreso.", "check_in", "Ingreso registrado"]]
    ] as const) {
      const chat = chats.get(`demo-${action}`)
      assert.ok(chat && html.includes(`aria-controls="demo-${action}"`))
      let position = -1
      for (const step of steps) {
        const next = chat.indexOf(step)
        assert.ok(next > position, `missing or out-of-order step in ${action}: ${step}`)
        position = next
      }
    }
  })

  it("serves clear HTML docs at / and /docs with all tools, links, and E2E setup guide", async () => {
    for (const url of ["https://ignite-mcp.vercel.app/", "https://ignite-mcp.vercel.app/docs"]) {
      const res = docsEndpoint.fetch(
        new Request(url, {
          method: "GET",
          headers: { accept: "text/html,application/xhtml+xml" }
        })
      )
      assert.equal(res.status, 200)
      assert.match(res.headers.get("content-type") ?? "", /^text\/html/i)
      const html = await res.text()
      assert.match(html, /https:\/\/ignite-mcp\.vercel\.app\/api\/mcp/)
      assert.match(html, /https:\/\/ignite-mcp\.vercel\.app\/api\/linked/)
      assert.match(html, /Sign in and allow access/)
      assert.match(html, /LINK_CLIENTS/)
      assert.match(html, /Authorization: Bearer/)
      assert.match(html, /\/openapi\.json/)
      assert.match(html, /list_my_bookings/)
      assert.match(html, /book_slot/)
      assert.match(html, /check_in/)
      assert.match(html, /list_news/)
      // Path 1 — Vercel Remote Streamable HTTP setup
      assert.match(html, /openssl rand -hex 32/)
      assert.match(html, /IGNITE_USERNAME/)
      assert.match(html, /IGNITE_PASSWORD/)
      assert.match(html, /MCP_AUTH_TOKEN/)
      assert.match(html, /IGNITE_CHECKIN_CODE/)
      assert.match(html, /\/ignite\/ingreso\?c=/)
      assert.match(html, /https:\/\/&lt;your-app&gt;\.vercel\.app\/api\/mcp/)
      assert.match(html, /tools\/list/)
      assert.match(html, /Claude.*Cursor.*Hermes/i)
      assert.match(html, /\$\{env:IGNITE_MCP_TOKEN\}/)
      assert.match(html, /mcp_servers:.*config\.yaml/i)
      // Path 2 — Local stdio + browser cookie extraction
      assert.match(html, /npm run build/)
      assert.match(html, /IGNITE_SESSION_COOKIE/)
      assert.match(html, /gs_ignite/)
      assert.match(html, /Chrome \/ Chromium.*Application.*Cookies/i)
      assert.match(html, /Firefox.*Storage.*Cookies/i)
      assert.match(html, /Network tab.*without adding.*gs_ignite=.*again/i)
      assert.match(html, /dist\/index\.js/)
      // Path 3 — Local CLI
      assert.match(html, /href="#setup-cli"/)
      assert.match(html, /node dist\/cli\.js --help/)
      assert.match(html, /book_slot --slot-id ID --confirm/)
      assert.match(html, /cancel_booking --booking-id ID --confirm/)
      assert.match(html, /check_in --confirm/)
      assert.match(html, /stderr with exit 1/)
      // Security warnings
      assert.match(html, /no JSON or Bearer token/i)
      assert.match(html, /full account access/i)
      assert.match(html, /destructiveHint: true/)
    }
  })

  it("serves machine-readable JSON docs matching all MCP tools and E2E setup metadata", async () => {
    const fake = await startFakeIgniteServer()
    const runtime = makeRuntime({
      baseUrl: fake.baseUrl,
      username: Redacted.make("student@example.com"),
      password: Redacted.make("s3cr3t! $pass")
    })
    const server = createIgniteMcpServer((effect) => runtime.runPromiseExit(effect))
    const client = new Client({ name: "docs-parity-client", version: "0.1.0" })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])

    try {
      const { tools: liveTools } = await client.listTools()
      const res = docsEndpoint.fetch(
        new Request("https://ignite-mcp.vercel.app/docs", {
          method: "GET",
          headers: { accept: "application/json" }
        })
      )
      assert.equal(res.status, 200)
      assert.match(res.headers.get("content-type") ?? "", /^application\/json/i)
      const json = (await res.json()) as {
        endpoint: string
        privateHermes: { endpoint: string }
        auth: { type: string }
        tools: Array<{ name: string; mutates: boolean }>
        envVars: Array<{ name: string; sensitive: boolean }>
        setup: {
          vercelRemoteHttp: {
            sensitiveEnvVars: Array<string>
            tokenCommand: string
            smokeTest: { body: { method: string }; curl: string; expected: string }
            clientNotes: { claudeCode: string; cursor: string; hermes: string }
          }
          localCli: { commands: string[]; help: string; auth: string; writes: string; output: string }
          localStdio: {
            authOptions: Array<string>
            optionalCheckInEnv: string
            clientConfigTemplate: { mcpServers: { ignite: { env: Record<string, string> } } }
          }
        }
        security: Array<string>
        links: { openapi: string }
      }
      assert.equal(json.privateHermes.endpoint, "https://ignite-mcp.vercel.app/api/mcp")
      assert.equal(json.endpoint, "https://ignite-mcp.vercel.app/api/linked")
      assert.equal(json.auth.type, "oauth2")
      assert.equal(json.links.openapi, "https://ignite-mcp.vercel.app/openapi.json")
      assert.deepEqual(
        json.tools.map((t) => t.name).sort(),
        liveTools.map((t) => t.name).sort()
      )
      const envNames = new Set(json.envVars.map((e) => e.name))
      for (const expected of [
        "IGNITE_USERNAME",
        "IGNITE_PASSWORD",
        "IGNITE_SESSION_COOKIE",
        "MCP_AUTH_TOKEN",
        "IGNITE_CHECKIN_CODE"
      ]) {
        assert.ok(envNames.has(expected), `expected ${expected} in JSON docs envVars`)
      }
      assert.equal(json.setup.vercelRemoteHttp.tokenCommand, "openssl rand -hex 32")
      assert.ok(json.setup.vercelRemoteHttp.sensitiveEnvVars.includes("IGNITE_CHECKIN_CODE"))
      assert.equal(json.setup.vercelRemoteHttp.smokeTest.body.method, "tools/list")
      assert.match(json.setup.vercelRemoteHttp.smokeTest.curl, /curl -sS https:\/\/<your-app>\.vercel\.app\/api\/mcp/)
      assert.match(json.setup.vercelRemoteHttp.smokeTest.expected, /check_in/)
      assert.match(json.setup.vercelRemoteHttp.clientNotes.cursor, /\$\{env:IGNITE_MCP_TOKEN\}/)
      assert.match(json.setup.vercelRemoteHttp.clientNotes.hermes, /mcp_servers:/i)
      assert.equal(json.setup.localStdio.optionalCheckInEnv, "IGNITE_CHECKIN_CODE")
      assert.equal("IGNITE_CHECKIN_CODE" in json.setup.localStdio.clientConfigTemplate.mcpServers.ignite.env, false)
      assert.ok(json.setup.localStdio.authOptions.some((o) => o.includes("IGNITE_SESSION_COOKIE") && o.includes("gs_ignite")))
      const cli = json.setup.localCli
      assert.ok(cli.commands.includes("node dist/cli.js --help"))
      assert.match(cli.auth, /IGNITE_SESSION_COOKIE/)
      assert.match(cli.writes, /--confirm.*IGNITE_CHECKIN_CODE/)
      assert.match(cli.output, /JSON.*stdout.*stderr/)
      for (const tool of liveTools) assert.ok(cli.help.includes(`  ${tool.name}`))
      const root = docsEndpoint.fetch(new Request("https://ignite-mcp.vercel.app/?format=json"))
      assert.deepEqual((await root.json()).setup.localCli, cli)
      assert.ok(json.security.length >= 3)
    } finally {
      await client.close()
      await server.close()
      await runtime.dispose()
      await fake.close()
    }
  })

  it("serves OpenAPI spec, supports HEAD, and rejects non-GET/HEAD with 405", async () => {
    const specRes = docsEndpoint.fetch(
      new Request("https://ignite-mcp.vercel.app/api/docs?format=openapi", { method: "GET" })
    )
    assert.equal(specRes.status, 200)
    assert.match(specRes.headers.get("content-type") ?? "", /^application\/json/i)
    const spec = (await specRes.json()) as { openapi: string; paths: Record<string, unknown> }
    assert.equal(spec.openapi, "3.1.0")
    assert.ok("/api/mis-turnos" in spec.paths)
    assert.ok("/noticias" in spec.paths)
    assert.ok("/ingreso" in spec.paths)

    const headRes = docsEndpoint.fetch(new Request("https://ignite-mcp.vercel.app/docs", { method: "HEAD" }))
    assert.equal(headRes.status, 200)
    assert.equal(await headRes.text(), "")

    const postRes = docsEndpoint.fetch(new Request("https://ignite-mcp.vercel.app/docs", { method: "POST" }))
    assert.equal(postRes.status, 405)
    assert.equal(postRes.headers.get("allow"), "GET, HEAD")

    for (const accept of ["application/json;q=1, text/html;q=0", "text/html;q=0, application/*;q=1"]) {
      const qRes = docsEndpoint.fetch(
        new Request("https://ignite-mcp.vercel.app/docs", {
          method: "GET",
          headers: { accept }
        })
      )
      assert.equal(qRes.status, 200)
      assert.match(qRes.headers.get("content-type") ?? "", /^application\/json/i)
    }
  })
})
