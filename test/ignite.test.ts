import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import http from "node:http"
import type { AddressInfo } from "node:net"
import path from "node:path"
import { text } from "node:stream/consumers"
import { afterEach, beforeEach, describe, it, type TestContext } from "node:test"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import * as Cause from "effect/Cause"
import * as Exit from "effect/Exit"
import * as ManagedRuntime from "effect/ManagedRuntime"
import * as Redacted from "effect/Redacted"
import docsEndpoint from "../api/docs.ts"
import mcpEndpoint, { createMcpHttpHandler } from "../api/mcp.ts"
import openapi from "../docs/openapi.json" with { type: "json" }
import {
  IgniteClient,
  type IgniteClientConfig,
  type IgniteClientError,
  configFromEnv
} from "../src/client.ts"
import { parseCheckInHtml } from "../src/checkin.ts"
import { createIgniteMcpServer } from "../src/server.ts"
import { parseNewsHtml } from "../src/news.ts"
import { ALL_TOOLS, READ_TOOLS, WRITE_TOOLS } from "./tools.ts"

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
  /** Runs before every route. Return true when the reply was sent. */
  readonly onRequest?: (
    req: RecordedRequest,
    res: http.ServerResponse,
    state: FakeServerState
  ) => boolean | Promise<boolean>
}

interface FakeServerState {
  readonly requests: Array<RecordedRequest>
  readonly validSessions: Set<string>
  readonly bookings: Array<{ id?: number; fecha: string; hora: string; extra?: string }>
}

const sendJson = (res: http.ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "content-type": "application/json" })
  res.end(JSON.stringify(body))
}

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

const studentLogin: IgniteClientConfig = {
  username: Redacted.make("student@example.com"),
  password: Redacted.make("s3cr3t! $pass")
}

const recordedCheckIn = {
  status: "ok",
  ok: true,
  title: "¡Ingreso registrado!",
  detail: "Tu asistencia quedó registrada.\nBuen entrenamiento.",
  studentName: "Juan Pérez",
  plan: "Plan Full"
}

const startFakeIgniteServer = async (t: TestContext, options: FakeServerOptions = {}) => {
  const validUsername = options.validUsername ?? "student@example.com"
  const validPassword = options.validPassword ?? "s3cr3t! $pass"
  const state: FakeServerState = {
    requests: [],
    validSessions: options.validSessions ?? new Set<string>(),
    bookings: [{ id: 101, fecha: "2026-12-21", hora: "18:00", extra: "keep-me" }]
  }
  let nextSessionNum = 1
  let nextBookingId = 200

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1")
    const body = await text(req)
    const recorded: RecordedRequest = {
      method: req.method ?? "GET",
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      cookie: req.headers.cookie,
      body
    }
    state.requests.push(recorded)

    if (await options.onRequest?.(recorded, res, state)) return

    if (recorded.method === "GET" && recorded.path === "/ignite/login") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
      res.end('<form action="/ignite/login" method="post"><input name="username"><input name="password"></form>')
      return
    }

    if (recorded.method === "POST" && recorded.path === "/ignite/login") {
      const params = new URLSearchParams(body)
      if (params.get("username") === validUsername && params.get("password") === validPassword) {
        const token = `sess-${nextSessionNum++}`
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
      sendJson(res, 200, [
        { fecha: recorded.query["inicio"], cupos: 4, extraDisponibilidad: true },
        { fecha: recorded.query["fin"], cupos: 2, extraDisponibilidad: false }
      ])
      return
    }

    if (recorded.method === "GET" && recorded.path === "/ignite/api/horarios") {
      sendJson(res, 200, [
        { id: 456, hora: "19:00", cupos: 3, fechaSolicitada: recorded.query["fecha"] }
      ])
      return
    }

    if (recorded.method === "GET" && recorded.path === "/ignite/api/turnos-a-favor") {
      sendJson(res, 200, { saldo: { disponibles: 1, hasta: "2026-12-31" }, extraCreditField: "v1" })
      return
    }

    if (recorded.method === "GET" && recorded.path === "/ignite/api/pagos/resumen") {
      sendJson(res, 200, {
        total: 50000,
        rechazado: null,
        detalle: [{ plan: "Full", periodo: "2026-12", precio: 50000, promo: null }]
      })
      return
    }

    if (recorded.method === "GET" && recorded.path === "/ignite/api/notificaciones") {
      sendJson(res, 200, {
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
        sendJson(res, 400, { error: "Missing idTurnoDisponibilidad" })
        return
      }
      const newId = nextBookingId++
      state.bookings.push({ id: newId, fecha: "2026-12-22", hora: "19:00" })
      sendJson(res, 200, { ok: true })
      return
    }

    if (recorded.method === "POST" && recorded.path === "/ignite/api/cancelar") {
      const payload = JSON.parse(body) as { idReservaTurno?: number }
      const bookingId = payload.idReservaTurno
      const index = state.bookings.findIndex((b) => b.id === bookingId)
      if (index === -1) {
        sendJson(res, 404, { error: "Reserva no encontrada" })
        return
      }
      state.bookings.splice(index, 1)
      sendJson(res, 200, { saldo: { disponibles: 2, hasta: "2026-12-31" } })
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

  t.after(() => new Promise<void>((resolve, reject) => {
    server.closeAllConnections()
    server.close((error) => (error ? reject(error) : resolve()))
  }))
  return {
    baseUrl,
    state,
    requestsTo: (method: string, path: string) =>
      state.requests.filter((r) => r.method === method && r.path === path),
    runtimeFor: (config = studentLogin) => {
      const runtime = ManagedRuntime.make(IgniteClient.makeLayer({ ...config, baseUrl }))
      t.after(() => runtime.dispose())
      return runtime
    }
  }
}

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
  it("logs in once via GET+POST /login, reuses gs_ignite cookie, and passes unknown fields through", async (t) => {
    const fake = await startFakeIgniteServer(t)
    const runtime = fake.runtimeFor()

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

    assert.equal(fake.requestsTo("GET", "/ignite/login").length, 1)
    assert.equal(fake.requestsTo("POST", "/ignite/login").length, 1)
  })

  it("re-logs in once and retries once after 302 expiry to /ignite/login", async (t) => {
    const fake = await startFakeIgniteServer(t)
    const runtime = fake.runtimeFor()

    await runtime.runPromise(IgniteClient.use((c) => c.listMyBookings))
    fake.state.validSessions.clear()

    const payments = await runtime.runPromise(IgniteClient.use((c) => c.getPaymentSummary))
    assert.equal((payments as { total: number }).total, 50000)

    const paymentGets = fake.requestsTo("GET", "/ignite/api/pagos/resumen")
    assert.equal(fake.requestsTo("POST", "/ignite/login").length, 2)
    assert.equal(paymentGets.length, 2)
    assert.equal(paymentGets[0]?.cookie, "gs_ignite=sess-1")
    assert.equal(paymentGets[1]?.cookie, "gs_ignite=sess-2")
  })

  it("does not hang when a 302 redirect stalls its response body", { timeout: 5_000 }, async (t) => {
    let stalledOnce = false
    const fake = await startFakeIgniteServer(t, {
      onRequest: (req, res) => {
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
    const runtime = fake.runtimeFor({ ...studentLogin, requestTimeoutMs: 500 })

    const payments = await runtime.runPromise(IgniteClient.use((c) => c.getPaymentSummary))
    assert.equal((payments as { total: number }).total, 50000)
  })

  it("fails cleanly after 1 re-login and 1 retry on persistent non-JSON responses", async (t) => {
    const fake = await startFakeIgniteServer(t, {
      onRequest: (req, res) => {
        if (req.path === "/ignite/api/mis-turnos") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
          res.end("<html><body>Login required</body></html>")
          return true
        }
        return false
      }
    })
    const runtime = fake.runtimeFor()

    const exit = await runtime.runPromiseExit(IgniteClient.use((c) => c.listMyBookings))
    const error = expectFailure(exit)
    assert.equal(error._tag, "IgniteApiError")
    assert.match(error.message, /JSON/i)
    assert.match(error.message, /text\/html/i)
    assert.doesNotMatch(error.message, /s3cr3t|sess-/)

    assert.equal(fake.requestsTo("POST", "/ignite/login").length, 2)
    assert.equal(fake.requestsTo("GET", "/ignite/api/mis-turnos").length, 2)
  })

  it("supports IGNITE_SESSION_COOKIE mode without login and fails clearly on 302 expiry", async (t) => {
    const fake = await startFakeIgniteServer(t, {
      validSessions: new Set(["manual-cookie-123"])
    })
    const runtime = fake.runtimeFor({ sessionCookie: Redacted.make("gs_ignite=manual-cookie-123") })

    const credits = await runtime.runPromise(IgniteClient.use((c) => c.getMakeupCredits))
    assert.equal((credits as { saldo: { disponibles: number } }).saldo.disponibles, 1)

    fake.state.validSessions.clear()

    const exit = await runtime.runPromiseExit(IgniteClient.use((c) => c.listMyBookings))
    const error = expectFailure(exit)
    assert.equal(error._tag, "IgniteAuthError")
    assert.match(error.message, /IGNITE_SESSION_COOKIE/)
    assert.doesNotMatch(error.message, /manual-cookie-123/)
    assert.equal(fake.state.requests.filter((r) => r.path === "/ignite/login").length, 0)
  })

  it("re-logs in once on /noticias 302 expiry", async (t) => {
    const fake = await startFakeIgniteServer(t)
    const runtime = fake.runtimeFor()

    await runtime.runPromise(IgniteClient.use((c) => c.listNews))
    fake.state.validSessions.clear()

    const newsAfterRelogin = await runtime.runPromise(IgniteClient.use((c) => c.listNews))
    assert.equal(newsAfterRelogin.length, 2)
    assert.equal(fake.requestsTo("POST", "/ignite/login").length, 2)
    assert.equal(fake.requestsTo("GET", "/ignite/noticias").length, 3)
  })

  it("recognizes an empty news page and ignores similarly named wrappers and labels", () => {
    assert.deepEqual(parseNewsHtml('<main><div class="ignite-page"><p>Sin noticias</p></div></main>', "https://gym.test/ignite/noticias"), [])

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
      "https://gym.test/ignite/noticias"
    )
    assert.deepEqual(edgeParsed, [
      {
        title: "Card &toString; 1",
        body: "Texto 1",
        tag: "Aviso",
        date: "06/12/2026",
        image: "https://gym.test/ignite/uploads/a.jpg",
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
  })

  it("reads nested, commented and punctuated news markup in full", () => {
    const news = parseNewsHtml(
      `<!-- <div class="news-card"><h5>Old</h5><p>Draft</p></div> -->
       <div class="news-card">
         <!-- </div> -->
         <div class="news-img" style="background-image:url('it&#39;s
 (1).jpg')"/></div>
         <span class="news-tag"><span class="icon"/><span>*</span> Aviso</span>
         <h5>&ldquo;Hola&rdquo; &mdash; 18&deg; &#8230; &#x2014;</h5>
         <p>Traer:</p><ul><li>Toalla</li><li>Agua<ul><li>Fr&iacute;a</li></ul></li><li><div>Uno</div> <div>Dos</div></li></ul>
         <div class="news-date"><span>06</span>/12</div>
       </div>`,
      "https://gym.test/ignite/noticias"
    )
    assert.deepEqual(news, [{
      title: "“Hola” — 18° … —",
      body: "Traer:\n\nToalla\n\nAgua\nFría\n\nUno\nDos",
      tag: "* Aviso",
      date: "06/12",
      image: "https://gym.test/ignite/it's%20(1).jpg",
      featured: false
    }])
  })

  it("cleans long runs of spaces quickly", () => {
    const started = performance.now()
    const news = parseNewsHtml(`<div class="news-card"><p>A${" ".repeat(100_000)}B</p></div>`, "https://gym.test/ignite/noticias")
    assert.equal(news?.[0]?.body, "A B")
    assert.ok(performance.now() - started < 2_000)
  })

  it("reports an unrelated page on /noticias as an error, not as no news", async (t) => {
    const fake = await startFakeIgniteServer(t, {
      onRequest: (req, res) => {
        if (req.path !== "/ignite/noticias") return false
        res.writeHead(200, { "content-type": "text/html" })
        res.end("<html><body><h1>En mantenimiento</h1></body></html>")
        return true
      }
    })
    const error = expectFailure(await fake.runtimeFor().runPromiseExit(IgniteClient.use((c) => c.listNews)))
    assert.equal(error._tag, "IgniteApiError")
    assert.equal(fake.requestsTo("GET", "/ignite/noticias").length, 1)
    assert.equal(fake.requestsTo("POST", "/ignite/login").length, 1)
  })

  it("treats 200 text/html login-form responses on /noticias as expired sessions", async (t) => {
    const loginHtml =
      '<div class="ignite-page-login"><form action="/ignite/login?next=/ignite/noticias" method="post"></form></div>'

    const fake = await startFakeIgniteServer(t, {
      onRequest: (req, res) => {
        // Only the session from the second login gets the news page.
        if (req.path !== "/ignite/noticias" || req.cookie === "gs_ignite=sess-2") return false
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
        res.end(loginHtml)
        return true
      }
    })

    const loginRuntime = fake.runtimeFor()
    const cookieRuntime = fake.runtimeFor({ sessionCookie: Redacted.make("gs_ignite=stale-cookie") })

    const news = await loginRuntime.runPromise(IgniteClient.use((c) => c.listNews))
    assert.equal(news.length, 2)
    assert.equal(fake.requestsTo("POST", "/ignite/login").length, 2)

    const cookieExit = await cookieRuntime.runPromiseExit(IgniteClient.use((c) => c.listNews))
    const cookieErr = expectFailure(cookieExit)
    assert.equal(cookieErr._tag, "IgniteAuthError")
    assert.match(cookieErr.message, /IGNITE_SESSION_COOKIE/)
  })

  it("fails clearly on /noticias expiry in cookie-only mode and on non-HTML responses", async (t) => {
    const fake = await startFakeIgniteServer(t, {
      onRequest: (req, res) => {
        if (req.path === "/ignite/noticias" && req.cookie === "gs_ignite=non-html") {
          res.writeHead(200, { "content-type": "text/plain" })
          res.end('<div class="news-card"><h5>Wrong media type</h5></div>')
          return true
        }
        return false
      }
    })
    const expiredRuntime = fake.runtimeFor({ sessionCookie: Redacted.make("gs_ignite=expired") })
    const nonHtmlRuntime = fake.runtimeFor({ sessionCookie: Redacted.make("gs_ignite=non-html") })

    const expiredExit = await expiredRuntime.runPromiseExit(IgniteClient.use((c) => c.listNews))
    const expiredErr = expectFailure(expiredExit)
    assert.equal(expiredErr._tag, "IgniteAuthError")
    assert.match(expiredErr.message, /IGNITE_SESSION_COOKIE/)

    const nonHtmlExit = await nonHtmlRuntime.runPromiseExit(IgniteClient.use((c) => c.listNews))
    const nonHtmlErr = expectFailure(nonHtmlExit)
    assert.equal(nonHtmlErr._tag, "IgniteApiError")
    assert.match(nonHtmlErr.message, /text\/plain/i)
  })

  it("rejects login when only GET /login sets gs_ignite and POST /login sets no cookie", async (t) => {
    const fake = await startFakeIgniteServer(t, {
      onRequest: (req, res) => {
        if (req.path !== "/ignite/login") return false
        if (req.method === "GET") {
          res.writeHead(200, {
            "content-type": "text/html; charset=utf-8",
            "set-cookie": "gs_ignite=pre-auth-cookie; Path=/ignite; HttpOnly"
          })
          res.end("<form></form>")
          return true
        }
        res.writeHead(302, { location: "/ignite/dashboard" })
        res.end()
        return true
      }
    })
    const runtime = fake.runtimeFor()

    const exit = await runtime.runPromiseExit(IgniteClient.use((c) => c.listMyBookings))
    const error = expectFailure(exit)
    assert.equal(error._tag, "IgniteAuthError")
    assert.equal(fake.requestsTo("POST", "/ignite/login").length, 1)
    assert.equal(fake.requestsTo("GET", "/ignite/api/mis-turnos").length, 0)
    assert.doesNotMatch(error.message, /pre-auth-cookie/)
  })
})

describe("IgniteClient write routes (book_slot and cancel_booking)", () => {
  it("books and cancels slots using real /api/mis-turnos shapes and confirms state", async (t) => {
    const fake = await startFakeIgniteServer(t)
    const runtime = fake.runtimeFor()

    const booked = await runtime.runPromise(IgniteClient.use((c) => c.bookSlot(456)))
    assert.equal(booked.confirmed, true)
    assert.deepEqual(booked.response, { ok: true })
    assert.deepEqual(booked.bookings, fake.state.bookings)
    assert.deepEqual(fake.state.bookings.map(b => b.id), [101, 200])

    const cancelled = await runtime.runPromise(IgniteClient.use((c) => c.cancelBooking(200)))
    assert.equal(cancelled.confirmed, true)
    assert.deepEqual(cancelled.response, { saldo: { disponibles: 2, hasta: "2026-12-31" } })
    assert.deepEqual(cancelled.bookings, fake.state.bookings)
    assert.deepEqual(fake.state.bookings.map(b => b.id), [101])
  })

  it("does not falsely confirm booking when an unrelated booking shares the slot ID, or cancelling an absent ID", async (t) => {
    const fake = await startFakeIgniteServer(t, {
      onRequest: (req, res, state) => {
        if (req.method === "POST" && (req.path === "/ignite/api/reservar" || req.path === "/ignite/api/cancelar")) {
          // Return 200 without booking or cancelling. Cancelling 101 only strips the ID from its row.
          if (JSON.parse(req.body).idReservaTurno === 101) delete state.bookings[0]?.id
          sendJson(res, 200, { ok: true })
          return true
        }
        return false
      }
    })
    const runtime = fake.runtimeFor()

    // Existing booking has id 101; requesting slotId 101 without a new booking appearing must NOT confirm.
    const bookNoop = await runtime.runPromise(IgniteClient.use((c) => c.bookSlot(101)))
    assert.equal(bookNoop.confirmed, false)
    assert.equal(bookNoop.ambiguous, undefined)

    // Cancelling an ID that was never booked (e.g. a slot ID 999) must NOT confirm.
    const cancelAbsent = await runtime.runPromise(IgniteClient.use((c) => c.cancelBooking(999)))
    assert.equal(cancelAbsent.confirmed, false)

    // Booking 101 is still listed, but its row lost the numeric ID after the POST.
    const lostId = await runtime.runPromise(IgniteClient.use((c) => c.cancelBooking(101)))
    assert.equal(lostId.confirmed, false)
    assert.equal(lostId.ambiguous, true)
    assert.match(lostId.error ?? "", /(?:inspect|check|verify).*booking/i)
    assert.deepEqual(lostId.bookings, [{ fecha: "2026-12-21", hora: "18:00", extra: "keep-me" }])

    // No row has an ID before or after the POST.
    const cancelNoIds = await runtime.runPromise(IgniteClient.use((c) => c.cancelBooking(101)))
    assert.equal(cancelNoIds.confirmed, false)
    assert.equal(cancelNoIds.ambiguous, true)
  })

  it("refuses an overlapping booking without sending it, so one result cannot confirm the other", async (t) => {
    let release = () => {}
    const firstArrived = new Promise<void>((arrived) => {
      release = arrived
    })
    let finishFirst = () => {}
    const fake = await startFakeIgniteServer(t, {
      onRequest: async (req, res) => {
        // Slot 1 is accepted but never booked. Other slots use the normal booking route.
        if (req.path !== "/ignite/api/reservar" || JSON.parse(req.body).idTurnoDisponibilidad !== 1) return false
        await new Promise<void>((finish) => {
          finishFirst = finish
          release()
        })
        sendJson(res, 200, { ok: true })
        return true
      }
    })
    const runtime = fake.runtimeFor()
    const first = runtime.runPromise(IgniteClient.use((c) => c.bookSlot(1)))
    await firstArrived
    const second = await runtime.runPromiseExit(IgniteClient.use((c) => c.bookSlot(2)))
    finishFirst()
    const refused = expectFailure(second)
    assert.equal(refused._tag, "IgniteApiError")
    assert.match(refused.message, /not sent|never sent|did not send/i)
    assert.equal((await first).confirmed, false)
    assert.equal(fake.requestsTo("POST", "/ignite/api/reservar").length, 1)

    const retried = await runtime.runPromise(IgniteClient.use((c) => c.bookSlot(2)))
    assert.equal(retried.confirmed, true)
  })

  it("does not retry POST after timeout and checks GET /api/mis-turnos for confirmation", { timeout: 5_000 }, async (t) => {
    const fake = await startFakeIgniteServer(t, {
      onRequest: (req, _res, state) => {
        if (req.method === "POST" && req.path === "/ignite/api/reservar") {
          // Server creates booking (real shape without idTurnoDisponibilidad) then stalls past timeout.
          state.bookings.push({ id: 300, fecha: "2026-12-23", hora: "19:00" })
          return true
        }
        return false
      }
    })
    const runtime = fake.runtimeFor({ ...studentLogin, requestTimeoutMs: 500 })

    const result = await runtime.runPromise(IgniteClient.use((c) => c.bookSlot(777)))
    assert.equal(fake.requestsTo("POST", "/ignite/api/reservar").length, 1, "POST must NOT be retried after timeout")
    assert.equal(result.ambiguous, true)
    assert.equal(result.confirmed, true)
    assert.equal(result.response, null)
    assert.match(result.error ?? "", /time(?:d out|out)/i)
    assert.deepEqual(result.bookings, fake.state.bookings)
    assert.equal(fake.requestsTo("GET", "/ignite/api/mis-turnos").length, 2)
  })

  it("preserves successful POST response when post-POST confirmation GET fails", async (t) => {
    let misTurnosCount = 0
    const fake = await startFakeIgniteServer(t, {
      onRequest: (req, res) => {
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
    const runtime = fake.runtimeFor()

    const result = await runtime.runPromise(IgniteClient.use((c) => c.bookSlot(456)))
    assert.equal(result.confirmed, false)
    assert.equal(result.ambiguous, true)
    assert.deepEqual(result.response, { ok: true })
    assert.equal(result.bookings, null)
    assert.match(result.error ?? "", /503/)
    assert.match(result.error ?? "", /(?:inspect|check|verify).*booking/i)
    assert.equal(misTurnosCount, 2)
    assert.equal(fake.requestsTo("POST", "/ignite/api/reservar").length, 1)
  })

  it("treats 5xx with JSON error as ambiguous, surfaces error, preserves response, and runs confirmation GET", async (t) => {
    const fake = await startFakeIgniteServer(t, {
      onRequest: (req, res, state) => {
        if (req.method === "POST" && req.path === "/ignite/api/reservar") {
          // Simulate mutation applied before server returned 500 JSON error.
          state.bookings.push({ id: 305, fecha: "2026-12-24", hora: "18:00" })
          sendJson(res, 500, { error: "Error interno al notificar" })
          return true
        }
        return false
      }
    })
    const runtime = fake.runtimeFor()

    const result = await runtime.runPromise(IgniteClient.use((c) => c.bookSlot(456)))
    assert.equal(result.ambiguous, true)
    assert.equal(result.confirmed, true)
    assert.deepEqual(result.response, { error: "Error interno al notificar" })
    assert.match(result.error ?? "", /Error interno al notificar/)

    assert.equal(fake.requestsTo("POST", "/ignite/api/reservar").length, 1)
  })

  it("re-logs in and retries POST once on exact same-origin 302 to /ignite/login", async (t) => {
    let expiredPostOnce = false
    const fake = await startFakeIgniteServer(t, {
      onRequest: (req, res, state) => {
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
    const runtime = fake.runtimeFor()

    const booked = await runtime.runPromise(IgniteClient.use((c) => c.bookSlot(456)))
    assert.equal(booked.confirmed, true)

    assert.equal(fake.requestsTo("POST", "/ignite/api/reservar").length, 2)
    assert.equal(fake.requestsTo("POST", "/ignite/login").length, 2)
  })

  it("gives up after one re-login when every booking POST redirects to login", async (t) => {
    const fake = await startFakeIgniteServer(t, {
      onRequest: (req, res) => {
        if (req.path !== "/ignite/api/reservar") return false
        res.writeHead(302, { location: "/ignite/login" })
        res.end()
        return true
      }
    })
    const exit = await fake.runtimeFor().runPromiseExit(IgniteClient.use((c) => c.bookSlot(456)))
    assert.equal(expectFailure(exit)._tag, "IgniteAuthError")
    assert.equal(fake.requestsTo("POST", "/ignite/api/reservar").length, 2)
  })

  it("never repeats a booking POST when its reply is lost, cut short, or broken JSON", async (t) => {
    const replies: Record<string, (res: http.ServerResponse) => void> = {
      lost: (res) => res.destroy(),
      "cut short": (res) => {
        res.writeHead(200, { "content-type": "application/json", "content-length": "100" })
        res.write('{"ok":', () => res.destroy())
      },
      "broken JSON": (res) => {
        res.writeHead(200, { "content-type": "application/json" })
        res.end('{"ok":')
      }
    }
    for (const [name, reply] of Object.entries(replies)) {
      const fake = await startFakeIgniteServer(t, {
        onRequest: (req, res) => {
          if (req.path !== "/ignite/api/reservar") return false
          reply(res)
          return true
        }
      })
      const result = await fake.runtimeFor().runPromise(IgniteClient.use((c) => c.bookSlot(456)))
      assert.equal(result.ambiguous, true, name)
      assert.equal(result.confirmed, false, name)
      assert.equal(fake.requestsTo("POST", "/ignite/api/reservar").length, 1, name)
    }
  })

  it("does not retry POST on 307 or cross-origin 302 redirects to /ignite/login", async (t) => {
    for (const redirectCase of [
      { status: 307, location: "/ignite/login" },
      { status: 302, location: "https://other.example/ignite/login" }
    ]) {
      const fake = await startFakeIgniteServer(t, {
        onRequest: (req, res) => {
          if (req.method === "POST" && req.path === "/ignite/api/reservar") {
            res.writeHead(redirectCase.status, { location: redirectCase.location })
            res.end()
            return true
          }
          return false
        }
      })
      const runtime = fake.runtimeFor()

      const result = await runtime.runPromise(IgniteClient.use((c) => c.bookSlot(456)))
      assert.equal(result.ambiguous, true)
      assert.equal(result.confirmed, false)
      assert.equal(fake.requestsTo("POST", "/ignite/api/reservar").length, 1)
    }
  })

  it("surfaces JSON error field from 4xx write error responses without retrying", async (t) => {
    const fake = await startFakeIgniteServer(t, {
      onRequest: (req, res) => {
        if (req.method === "POST" && req.path === "/ignite/api/reservar") {
          sendJson(res, 409, { error: "No hay cupos disponibles para este horario" })
          return true
        }
        return false
      }
    })
    const runtime = fake.runtimeFor()

    const exit = await runtime.runPromiseExit(IgniteClient.use((c) => c.bookSlot(456)))
    const error = expectFailure(exit)
    assert.equal(error._tag, "IgniteApiError")
    assert.match(error.message, /No hay cupos disponibles para este horario/)

    assert.equal(fake.requestsTo("POST", "/ignite/api/reservar").length, 1)
  })

  it("rejects invalid ids before making any HTTP call", async (t) => {
    const fake = await startFakeIgniteServer(t)
    const runtime = fake.runtimeFor()

    for (const bad of [0, -5, 1.5, Number.NaN]) {
      const bookExit = await runtime.runPromiseExit(IgniteClient.use((c) => c.bookSlot(bad)))
      assert.equal(expectFailure(bookExit)._tag, "IgniteValidationError")

      const cancelExit = await runtime.runPromiseExit(IgniteClient.use((c) => c.cancelBooking(bad)))
      assert.equal(expectFailure(cancelExit)._tag, "IgniteValidationError")
    }
    assert.equal(fake.state.requests.length, 0)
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
      detail: "Turno 18:00\n¡A entrenar!",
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

    // Commented-out cards must be ignored; whitespace around `=` in class attribute must parse.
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

    // A self-closing tag inside the card must not end it early.
    assert.deepEqual(
      parseCheckInHtml(`<div class="g-ingreso ok"><div/><div class="g-ingreso-titulo">OK</div></div>`),
      { status: "ok", ok: true, title: "OK", detail: "" }
    )
  })

  it("supports explicit code param, IGNITE_CHECKIN_CODE fallback, validation, and missing-both errors", async (t) => {
    const fake = await startFakeIgniteServer(t)
    const envRuntime = fake.runtimeFor(
      configFromEnv({
        IGNITE_BASE_URL: fake.baseUrl,
        IGNITE_USERNAME: "student@example.com",
        IGNITE_PASSWORD: "s3cr3t! $pass",
        IGNITE_CHECKIN_CODE: "  FAKE-OK-CODE  "
      })
    )
    const noCodeRuntime = fake.runtimeFor()

    // Uses IGNITE_CHECKIN_CODE fallback when code is omitted.
    const fromEnv = await envRuntime.runPromise(IgniteClient.use((c) => c.checkIn()))
    assert.deepEqual(fromEnv, recordedCheckIn)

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

    const ingresoReqs = fake.requestsTo("GET", "/ignite/ingreso")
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
  })

  it("handles 302 session expiry on /ingreso without following redirect silently", async (t) => {
    const fake = await startFakeIgniteServer(t)
    const loginRuntime = fake.runtimeFor({ ...studentLogin, checkInCode: Redacted.make("FAKE-OK-CODE") })
    const cookieRuntime = fake.runtimeFor({
      sessionCookie: Redacted.make("gs_ignite=expired-cookie"),
      checkInCode: Redacted.make("FAKE-OK-CODE")
    })

    await loginRuntime.runPromise(IgniteClient.use((c) => c.listMyBookings))
    fake.state.validSessions.clear()

    const res = await loginRuntime.runPromise(IgniteClient.use((c) => c.checkIn()))
    assert.equal(res.status, "ok")
    assert.equal(res.ok, true)

    assert.equal(fake.requestsTo("POST", "/ignite/login").length, 2)
    assert.equal(fake.requestsTo("GET", "/ignite/ingreso").length, 2)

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
  })

  it("redacts check-in codes and retries only on session expiry", { timeout: 5_000 }, async (t) => {
    const secretCode = "SECRET+FAKE/QR=98765"
    const encodedSecret = encodeURIComponent(secretCode)
    const secretLeakRe = /SECRET\+FAKE\/QR=98765|SECRET%2BFAKE%2FQR%3D98765|\?c=/
    const html = { "content-type": "text/html; charset=utf-8" }
    const replies = {
      "500": [500, { "content-type": "text/plain" }, `Internal error for ${secretCode}`],
      "non-html": [200, { "content-type": `application/json; url=/ignite/ingreso?c=${secretCode}` }, JSON.stringify({ code: secretCode })],
      "missing-card": [200, html, `<html><body><p>Unexpected page ${secretCode}</p></body></html>`],
      "card-with-login-form": [200, html, `<div class="g-ingreso ok"><div class="g-ingreso-titulo">OK</div><div class="g-ingreso-detalle">Registrado</div></div><form action="/ignite/login" method="post"></form>`],
      "echo-card": [200, html, `<div class="g-ingreso rechazado"><div class="g-ingreso-titulo">QR inválido</div><div class="g-ingreso-detalle">No válido: /ignite/ingreso?c=${secretCode} (${encodedSecret})</div></div>`],
      "expired-loop": [302, { location: `/ignite/login?next=/ignite/ingreso?c=${secretCode}` }, ""]
    } satisfies Record<string, [number, http.OutgoingHttpHeaders, string]>
    let mode: keyof typeof replies | "timeout" = "500"
    let ingresoAttempts = 0

    const fake = await startFakeIgniteServer(t, {
      onRequest: (req, res) => {
        if (req.path !== "/ignite/ingreso") return false
        ingresoAttempts++
        if (mode === "timeout") return true // Keep the request open until the client aborts.
        const [status, headers, body] = replies[mode]
        res.writeHead(status, headers).end(body)
        return true
      }
    })

    const runtime = fake.runtimeFor({ ...studentLogin, requestTimeoutMs: 500 })

    const attendanceWarning = /attendance.*(?:may|might|could|possibly).*recorded/i
    for (const nextMode of ["500", "timeout", "non-html", "missing-card"] as const) {
      mode = nextMode
      ingresoAttempts = 0
      const exit = await runtime.runPromiseExit(IgniteClient.use((c) => c.checkIn(secretCode)))
      const err = expectFailure(exit)
      assert.equal(err._tag, "IgniteApiError", nextMode)
      assert.equal(ingresoAttempts, 1, `must not retry /ingreso on ${nextMode}`)
      assert.doesNotMatch(err.message, secretLeakRe, nextMode)
      assert.match(err.message, attendanceWarning, nextMode)
    }

    mode = "card-with-login-form"
    ingresoAttempts = 0
    const cardWithForm = await runtime.runPromise(IgniteClient.use((c) => c.checkIn(secretCode)))
    assert.equal(cardWithForm.status, "ok")
    assert.equal(cardWithForm.ok, true)
    assert.equal(ingresoAttempts, 1, "must not retry when a valid .g-ingreso card is present")

    mode = "echo-card"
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
    assert.doesNotMatch(expiredErr.message, attendanceWarning)
  })
})

describe("MCP server tools and input validation", () => {
  const connect = async (t: TestContext) => {
    const fake = await startFakeIgniteServer(t)
    const runtime = fake.runtimeFor({ ...studentLogin, checkInCode: Redacted.make("FAKE-OK-CODE") })
    const server = createIgniteMcpServer((effect) => runtime.runPromiseExit(effect))
    const client = new Client({ name: "ignite-test-client", version: "0.1.0" })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()

    t.after(() => client.close())
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
    return { client, fake }
  }

  it("advertises each tool once and distinguishes destructive writes from reads", async (t) => {
    const { client } = await connect(t)
    const { tools } = await client.listTools()
    assert.deepEqual(tools.map(tool => tool.name).sort(), ALL_TOOLS)
    const byName = new Map(tools.map((t) => [t.name, t]))

    for (const ro of READ_TOOLS) {
      assert.equal(byName.get(ro)?.annotations?.readOnlyHint, true, ro)
      assert.equal(byName.get(ro)?.annotations?.destructiveHint, false, ro)
    }

    for (const rw of WRITE_TOOLS) {
      assert.equal(byName.get(rw)?.annotations?.readOnlyHint, false, rw)
      assert.equal(byName.get(rw)?.annotations?.destructiveHint, true, rw)
      assert.equal(byName.get(rw)?.annotations?.idempotentHint, false, rw)
    }
  })

  it("rejects invalid dates, IDs and explicit blank codes before any HTTP request", async (t) => {
    const { client, fake } = await connect(t)
    for (const [name, args] of [
      ["get_availability", { start: "2026-12-10", end: "2026-12-01" }],
      ["list_schedule", { date: "2026-02-30" }],
      ["list_schedule", { date: "0026-12-01" }],
      ["list_schedule", { date: "2026/12/01" }],
      ["book_slot", { idTurnoDisponibilidad: 0 }],
      ["cancel_booking", { idReservaTurno: -3 }],
      ["check_in", { code: "   " }]
    ] as const) {
      const result = await client.callTool({ name, arguments: args })
      assert.equal(result.isError, true, `${name} ${JSON.stringify(args)}`)
    }

    assert.equal(fake.state.requests.length, 0)
  })

  it("uses the configured code only when omitted and forwards explicit codes without echoing them", async (t) => {
    const { client, fake } = await connect(t)
    const checkInCall = await client.callTool({
      name: "check_in",
      arguments: {}
    })
    assert.notEqual(checkInCall.isError, true)
    assert.deepEqual(JSON.parse(firstTextContent(checkInCall)), recordedCheckIn)
    const override = await client.callTool({ name: "check_in", arguments: { code: "FAKE-AVISO-CODE" } })
    assert.notEqual(override.isError, true)
    assert.equal(JSON.parse(firstTextContent(override)).status, "aviso")
    assert.doesNotMatch(JSON.stringify([checkInCall, override]), /FAKE-OK-CODE|FAKE-AVISO-CODE/)
    assert.deepEqual(fake.requestsTo("GET", "/ignite/ingreso").map(r => r.query["c"]), ["FAKE-OK-CODE", "FAKE-AVISO-CODE"])
  })

  it("passes leap days and inclusive single-day ranges through to the requested routes", async (t) => {
    const { client } = await connect(t)
    const leapCall = await client.callTool({
      name: "list_schedule",
      arguments: { date: "2024-02-29" }
    })
    assert.notEqual(leapCall.isError, true)
    assert.deepEqual(JSON.parse(firstTextContent(leapCall)), [
      { id: 456, hora: "19:00", cupos: 3, fechaSolicitada: "2024-02-29" }
    ])

    const sameDayCall = await client.callTool({
      name: "get_availability",
      arguments: { start: "2026-12-15", end: "2026-12-15" }
    })
    assert.notEqual(sameDayCall.isError, true)
    assert.deepEqual(JSON.parse(firstTextContent(sameDayCall)), [
      { fecha: "2026-12-15", cupos: 4, extraDisponibilidad: true },
      { fecha: "2026-12-15", cupos: 2, extraDisponibilidad: false }
    ])
  })

  it("forwards private booking and cancellation IDs and surfaces a rejected cancellation as a tool error", async (t) => {
    const { client, fake } = await connect(t)
    const book = await client.callTool({ name: "book_slot", arguments: { idTurnoDisponibilidad: 456 } })
    assert.notEqual(book.isError, true)
    assert.equal(JSON.parse(firstTextContent(book)).confirmed, true)
    const cancel = (idReservaTurno: number) => client.callTool({ name: "cancel_booking", arguments: { idReservaTurno } })
    const absent = await cancel(456)
    assert.equal(absent.isError, true)
    assert.match(firstTextContent(absent), /Reserva no encontrada/)
    const cancelled = await cancel(200)
    assert.notEqual(cancelled.isError, true)
    assert.equal(JSON.parse(firstTextContent(cancelled)).confirmed, true)
    assert.deepEqual(fake.requestsTo("POST", "/ignite/api/reservar").map(r => JSON.parse(r.body)), [{ idTurnoDisponibilidad: 456 }])
    assert.deepEqual(fake.requestsTo("POST", "/ignite/api/cancelar").map(r => JSON.parse(r.body)), [
      { idReservaTurno: 456 }, { idReservaTurno: 200 }
    ])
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

const cliPath = path.resolve(import.meta.dirname, "../dist/cli.js")
const cli = (args: string[], env?: NodeJS.ProcessEnv) => runNode([cliPath, ...args], env)

describe("local CLI (dist/cli.js)", () => {
  it("handles help and argument errors before requiring a configured client", async () => {
    const help = await cli(["--help"])
    assert.equal(help.code, 0)
    assert.equal(help.stderr, "")
    for (const tool of READ_TOOLS) assert.match(help.stdout, new RegExp(`\\b${tool}\\b`))
    for (const tool of WRITE_TOOLS) assert.match(help.stdout, new RegExp(`\\b${tool}\\b.*--confirm`))
    const invalid = await cli(["unknown"])
    assert.equal(invalid.code, 1)
    assert.equal(invalid.stdout, "")
    assert.match(invalid.stderr, /--help/)
    assert.doesNotMatch(invalid.stderr, /IGNITE_/)
    const missing = await cli(["list_my_bookings"])
    assert.equal(missing.code, 1)
    assert.equal(missing.stdout, "")
    for (const name of ["IGNITE_USERNAME", "IGNITE_PASSWORD", "IGNITE_SESSION_COOKIE"]) assert.ok(missing.stderr.includes(name))
  })

  it("runs all ten operations with environment auth and one JSON result each", async (t) => {
    const code = crypto.randomUUID()
    const password = crypto.randomUUID()
    const fake = await startFakeIgniteServer(t, {
      validUsername: "1",
      validPassword: password,
      onRequest(req, res) {
        if (req.path !== "/ignite/ingreso" || req.query["c"] !== code) return false
        res.writeHead(200, { "content-type": "text/html" })
        res.end(`<div class="g-ingreso ok"><div class="g-ingreso-detalle">?c=${code}</div></div>`)
        return true
      }
    })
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
    const fake = await startFakeIgniteServer(t)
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
      assert.match(result.stderr, /--help/)
    }
    assert.equal(fake.state.requests.length, 0)
  })

  it("keeps reflected cookie data out of failures and ambiguous write results", async (t) => {
    const session = crypto.randomUUID()
    const password = crypto.randomUUID()
    const fake = await startFakeIgniteServer(t, {
      validUsername: "18",
      validPassword: password,
      validSessions: new Set([session]),
      onRequest(req, res) {
        if (req.method !== "POST" || req.path === "/ignite/login") return false
        sendJson(res, req.path === "/ignite/api/reservar" ? 400 : 500, {
          error: req.cookie,
          cookies: parseCookieHeader(req.cookie),
          [req.cookie ?? "missing"]: "reflected key",
          [req.cookie?.includes(session) ? session : `18:${password}`]: "reflected credential"
        })
        return true
      }
    })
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

  it("hides an all-digit password echoed by the gym", async (t) => {
    const fake = await startFakeIgniteServer(t, {
      validUsername: "18",
      validPassword: "1234",
      onRequest(req, res) {
        if (req.path !== "/ignite/api/cancelar") return false
        sendJson(res, 500, { error: "18:1234" })
        return true
      }
    })
    const result = await cli(["cancel_booking", "--booking-id", "101", "--confirm"], {
      IGNITE_BASE_URL: fake.baseUrl,
      IGNITE_USERNAME: "18",
      IGNITE_PASSWORD: "1234"
    })
    assert.equal(result.code, 0)
    assert.equal(JSON.parse(result.stdout).ambiguous, true)
    assert.ok(!result.stdout.includes("1234") && !result.stderr.includes("1234"))
  })
})

describe("stdio MCP entrypoint (dist/index.js)", () => {
  const entryPath = path.resolve(import.meta.dirname, "../dist/index.js")

  it("fails fast with a clear message when credentials are missing", async () => {
    const result = await runNode([entryPath], { PATH: process.env["PATH"] ?? "" })

    assert.equal(result.code, 1)
    assert.equal(result.stdout, "")
    for (const name of ["IGNITE_USERNAME", "IGNITE_PASSWORD", "IGNITE_SESSION_COOKIE"]) assert.ok(result.stderr.includes(name))
  })

  it("serves MCP over stdio using env credentials without leaking secrets", async (t) => {
    const secretUser = "stdio-user@example.com"
    const secretPass = "p@ss $with 'quotes' & spaces"
    const fake = await startFakeIgniteServer(t, {
      validUsername: secretUser,
      validPassword: secretPass
    })

    let stderr = ""
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [entryPath],
      env: {
        IGNITE_BASE_URL: fake.baseUrl,
        IGNITE_USERNAME: secretUser,
        IGNITE_PASSWORD: secretPass
      },
      stderr: "pipe"
    })
    transport.stderr?.on("data", (chunk) => { stderr += chunk })

    const client = new Client({ name: "ignite-stdio-test", version: "0.1.0" })
    t.after(() => client.close())
    await client.connect(transport)
    const res = await client.callTool({ name: "get_payment_summary", arguments: {} })
    assert.notEqual(res.isError, true)
    assert.equal((JSON.parse(firstTextContent(res)) as { total: number }).total, 50000)

    // Closing waits for the child to exit, so late output is included.
    await client.close()
    assert.doesNotMatch(stderr + JSON.stringify(res), /stdio-user|quotes|gs_ignite|sess-1/)
  })
})

describe("Vercel Streamable HTTP handler (api/mcp.ts)", () => {
  const mcpPost = (method: string, authHeader?: string, params?: unknown): Request =>
    new Request("https://ignite-mcp.vercel.app/api/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(authHeader !== undefined ? { authorization: authHeader } : {})
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
    })

  it("fails closed with 500 when MCP_AUTH_TOKEN is unset or blank", async () => {
    for (const token of [undefined, "", "   "]) {
      const handler = createMcpHttpHandler({ getAuthToken: () => token })
      const res = await handler(mcpPost("tools/list", "Bearer anything"))
      assert.equal(res.status, 500)
    }
  })

  it("returns 401 when Authorization header is missing, malformed, or wrong", async () => {
    const handler = createMcpHttpHandler({ getAuthToken: () => "expected-secret-token" })

    const cases = [undefined, "", "Basic dXNlcjpwYXNz", "Bearer wrong-token", "Bearer expected-secret-token extra"]
    for (const auth of cases) {
      const res = await handler(mcpPost("tools/list", auth))
      assert.equal(res.status, 401)
      assert.equal(res.headers.get("www-authenticate"), "Bearer")
      assert.doesNotMatch(await res.text(), /expected-secret-token/)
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
    assert.equal((await handler(new Request("https://ignite-mcp.vercel.app/api/mcp"))).status, 401)
  })

  it("handles initialize and tools/list with a valid Bearer token", async () => {
    const handler = createMcpHttpHandler({ getAuthToken: () => "expected-secret-token" })
    const auth = "Bearer expected-secret-token"
    const initRes = await handler(mcpPost("initialize", auth, {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "http-test-client", version: "0.1.0" }
    }))
    assert.equal(initRes.status, 200)
    assert.equal((await initRes.json()).result.serverInfo.name, "ignite-mcp")

    const listRes = await handler(mcpPost("tools/list", auth))
    assert.equal(listRes.status, 200)
    const { tools } = (await listRes.json()).result
    assert.deepEqual(tools.map((tool: { name: string }) => tool.name).sort(), ALL_TOOLS)
  })

  it("reuses the authenticated session across requests through the default fetch export", async (t) => {
    const fake = await startFakeIgniteServer(t)
    const env = process.env
    t.after(() => { process.env = env })
    process.env = {
      MCP_AUTH_TOKEN: "default-export-token",
      IGNITE_BASE_URL: fake.baseUrl,
      IGNITE_USERNAME: "student@example.com",
      IGNITE_PASSWORD: "s3cr3t! $pass"
    }
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const res = await mcpEndpoint.fetch(
        mcpPost("tools/call", "Bearer default-export-token", { name, arguments: args })
      )
      assert.equal(res.status, 200)
      const { result } = await res.json()
      assert.notEqual(result?.isError, true, JSON.stringify(result))
      return JSON.parse(firstTextContent(result))
    }
    assert.deepEqual(await call("list_schedule", { date: "2026-12-21" }), [
      { id: 456, hora: "19:00", cupos: 3, fechaSolicitada: "2026-12-21" }
    ])
    assert.equal((await call("get_payment_summary")).total, 50000)
    assert.equal(fake.requestsTo("POST", "/ignite/login").length, 1, "warm runtime must reuse the login")
  })
})

describe("Public docs endpoint (api/docs.ts)", () => {
  const ENV_NAMES = ["IGNITE_USERNAME", "IGNITE_PASSWORD", "IGNITE_SESSION_COOKIE", "MCP_AUTH_TOKEN", "IGNITE_CHECKIN_CODE"]
  const pageText = (html: string) => html.replace(/<!--.*?-->/gs, "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim()
  // The copy control reads this element's text, independently of the setup guide.
  const copyTarget = (html: string) => pageText(html.match(/<(\w+)\b[^>]*\bid="member-url"[^>]*>(.*?)<\/\1>/s)?.[2] ?? "")
  const originalOrigin = process.env["LINK_ORIGIN"]
  beforeEach(() => { delete process.env["LINK_ORIGIN"] })
  afterEach(() => {
    if (originalOrigin === undefined) delete process.env["LINK_ORIGIN"]
    else process.env["LINK_ORIGIN"] = originalOrigin
  })

  it("uses the configured HTTPS origin for member links on aliases", async () => {
    process.env["LINK_ORIGIN"] = "https://members.example"
    const html = await docsEndpoint.fetch(new Request("https://alias.example/")).text()
    assert.equal(copyTarget(html), "https://members.example/api/linked")
    assert.match(html, /href="https:\/\/members\.example\/api\/disconnect"/)
    assert.doesNotMatch(html, /alias\.example\/api\/(linked|disconnect)/)
    const docs = await docsEndpoint.fetch(new Request("https://alias.example/docs?format=json")).json()
    assert.equal(docs.endpoint, "https://members.example/api/linked")
    assert.equal(docs.privateHermes.endpoint, "https://alias.example/api/mcp")
    assert.match(docs.setup.members.join(" "), /members\.example\/api\/disconnect/)

    process.env["LINK_ORIGIN"] = "https://invalid.example/secret"
    const fallback = await docsEndpoint.fetch(new Request("https://alias.example/")).text()
    assert.doesNotMatch(fallback, /invalid\.example/)
    assert.equal(copyTarget(fallback), "https://alias.example/api/linked")
  })

  it("warns about sharing credentials before the copyable member URL and exposes a live copy status", async () => {
    const html = await docsEndpoint.fetch(new Request("https://gym.example/")).text()
    assert.equal(copyTarget(html), "https://gym.example/api/linked")
    const beforeCopy = pageText(html.split('id="member-url"')[0]!)
    assert.match(beforeCopy, /no oficial|independiente/i)
    assert.match(beforeCopy, /(?:clave|contraseña).*(?:nunca|no\b).*chat/i)
    assert.match(html, /<button\b[^>]*\bid="copy"[^>]*>/)
    const status = html.match(/<[^>]+\bid="copy-status"[^>]*>/)?.[0]
    assert.match(status ?? "", /\brole="status"/)
    assert.match(html, /<script\b[^>]*\bsrc="\/landing\.js"/)
  })

  it("pairs each demo control with a conversation showing consent before the write and its outcome", async () => {
    const html = await docsEndpoint.fetch(new Request("https://gym.example/")).text()
    const chats = Array.from(html.matchAll(/<ol\b[^>]*\bid="([^"]+)"[^>]*>(.*?)<\/ol>/gs),
      ([, id, body]) => ({ id, lines: Array.from(body!.matchAll(/<li\b[^>]*>(.*?)<\/li>/gs), m => pageText(m[1]!)) }))
    const controls = Array.from(html.matchAll(/<button\b[^>]*aria-controls="([^"]+)"/g), m => m[1])
    assert.equal(controls.length, WRITE_TOOLS.length)
    for (const [action, read, consent, outcome] of [
      ["book_slot", "list_schedule", /reserv/i, /confirm|reservad/i],
      ["cancel_booking", "list_my_bookings", /cancel/i, /cancelad/i],
      ["check_in", undefined, /ingreso|registr/i, /registrad/i]
    ] as const) {
      const chat = chats.find(c => c.lines.some(line => line.includes(action)))
      assert.ok(chat && controls.includes(chat.id), action)
      const { lines } = chat
      const write = lines.findIndex(line => line.includes(action))
      const approval = lines[write - 1] ?? ""
      assert.match(approval, /^Vos\s+(?:sí|confirmo|dale)(?:\s|,)/i, action)
      assert.match(approval, consent, action)
      if (read) assert.ok(lines.slice(0, write - 1).some(line => line.includes(read)), action)
      assert.match(lines[write + 1] ?? "", outcome, action)
      assert.deepEqual(lines.flatMap(line => WRITE_TOOLS.filter(name => line.includes(name))), [action])
    }
  })

  it("serves clear HTML docs at / and /docs with all tools, links, and E2E setup guide", async () => {
    const { setup } = await docsEndpoint.fetch(new Request("https://docs.example/docs?format=json")).json()
    const { vercelRemoteHttp, localCli } = setup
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
      const text = pageText(html)
      assert.ok(text.includes(`POST ${new URL("/api/mcp", url)}`))
      assert.equal(copyTarget(html), `${new URL("/api/linked", url)}`)
      assert.ok(html.includes(`href="${new URL("/openapi.json", url)}"`))
      assert.ok(html.includes('href="#setup-cli"') && html.includes('id="setup-cli"'))
      const rows = Array.from(html.matchAll(/<tr\b[^>]*>(.*?)<\/tr>/gs), m => pageText(m[1]!))
      for (const name of [...ALL_TOOLS, ...ENV_NAMES]) {
        assert.ok(rows.some(row => row.startsWith(`${name} `)), `missing ${name} at ${url}`)
      }
      const decoded = text.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&#39;", "'")
      for (const syntax of [
        "LINK_CLIENTS", vercelRemoteHttp.tokenCommand, vercelRemoteHttp.smokeTest.curl, "/ignite/ingreso?c=",
        "${env:IGNITE_MCP_TOKEN}", "mcp_servers:", "gs_ignite=<value>", "dist/index.js", "destructiveHint: true",
        ...localCli.commands, localCli.help
      ]) assert.ok(decoded.includes(syntax.replace(/\s+/g, " ")), `missing ${syntax} at ${url}`)
      assert.match(text, /gs_ignite.*(?:full access|full account access|equivalent to your password)/i)
      assert.match(text, /(?:without|avoid|do not)[^.]{0,60}gs_ignite=/i)
    }
  })

  it("serves machine-readable JSON docs matching all MCP tools and E2E setup metadata", async () => {
    const res = docsEndpoint.fetch(
      new Request("https://ignite-mcp.vercel.app/docs", { headers: { accept: "application/json" } })
    )
    assert.equal(res.status, 200)
    assert.match(res.headers.get("content-type") ?? "", /^application\/json/i)
    const json = await res.json()
    assert.equal(json.privateHermes.endpoint, "https://ignite-mcp.vercel.app/api/mcp")
    assert.equal(json.endpoint, "https://ignite-mcp.vercel.app/api/linked")
    assert.equal(json.auth.type, "oauth2")
    assert.equal(json.links.openapi, "https://ignite-mcp.vercel.app/openapi.json")
    const tools: Array<{ name: string; mutates: boolean; input: string }> = json.tools
    assert.deepEqual(tools.map((tool) => tool.name).sort(), ALL_TOOLS)
    assert.deepEqual(tools.filter((tool) => tool.mutates).map((tool) => tool.name).sort(), WRITE_TOOLS)
    for (const tool of tools) assert.equal(tool.input.includes("confirm: true"), tool.mutates, tool.name)
    assert.equal(tools.find(tool => tool.name === "check_in")?.input, "confirm: true")
    const envNames = json.envVars.map((envVar: { name: string }) => envVar.name)
    for (const name of ENV_NAMES) assert.ok(envNames.includes(name), `expected ${name} in JSON docs envVars`)
    const { vercelRemoteHttp, localStdio, localCli } = json.setup
    assert.equal(vercelRemoteHttp.tokenCommand, "openssl rand -hex 32")
    assert.ok(vercelRemoteHttp.sensitiveEnvVars.includes("IGNITE_CHECKIN_CODE"))
    const { smokeTest, clientConfigTemplate } = vercelRemoteHttp
    const remote = clientConfigTemplate.mcpServers.ignite
    assert.equal(remote.url, "https://<your-app>.vercel.app/api/mcp")
    assert.ok(smokeTest.curl.includes(remote.url))
    assert.ok(smokeTest.curl.includes(JSON.stringify(smokeTest.body)))
    assert.match(smokeTest.curl, /Authorization: Bearer %s/)
    assert.equal(smokeTest.body.method, "tools/list")
    assert.equal(remote.headers.Authorization, "Bearer ${IGNITE_MCP_TOKEN}")
    assert.match(vercelRemoteHttp.clientNotes.cursor, /\$\{env:IGNITE_MCP_TOKEN\}/)
    assert.match(vercelRemoteHttp.clientNotes.hermes, /mcp_servers:/)
    assert.equal(localStdio.optionalCheckInEnv, "IGNITE_CHECKIN_CODE")
    assert.equal("IGNITE_CHECKIN_CODE" in localStdio.clientConfigTemplate.mcpServers.ignite.env, false)
    assert.ok(localStdio.authOptions.some((o: string) => o.includes("IGNITE_SESSION_COOKIE") && o.includes("gs_ignite")))
    assert.ok(localCli.commands.includes("node dist/cli.js --help"))
    assert.ok(localCli.commands.includes("npm run build"))
    assert.match(localCli.writes, /--confirm/)
    assert.match(localCli.writes, /IGNITE_CHECKIN_CODE/)
    const help = await cli(["--help"])
    assert.equal(help.code, 0)
    assert.equal(localCli.help.trim(), help.stdout.trim())
    for (const command of ["book_slot --slot-id ID --confirm", "cancel_booking --booking-id ID --confirm", "check_in --confirm"]) {
      assert.ok(localCli.help.includes(command), command)
    }
    assert.match(json.security.join("\n"), /gs_ignite.*(?:full.*access|equivalent.*password)/i)
    const root = docsEndpoint.fetch(new Request("https://ignite-mcp.vercel.app/?format=json"))
    assert.deepEqual((await root.json()).setup.localCli, localCli)
  })

  it("serves the published OpenAPI document at both public entry points", async () => {
    for (const path of ["/api/docs?format=openapi", "/openapi.json"]) {
      const res = docsEndpoint.fetch(new Request(`https://docs.example${path}`))
      assert.equal(res.status, 200)
      assert.match(res.headers.get("content-type") ?? "", /^application\/json/i)
      const spec = await res.json()
      assert.deepEqual(spec, openapi)
      assert.equal(spec.openapi, "3.1.0")
      assert.ok(spec.paths["/api/mis-turnos"].get)
      assert.ok(spec.paths["/noticias"].get)
      // Attendance may change even on a GET. Keep it out of generated operations.
      const attendance = spec.paths["/ingreso"]
      assert.equal("get" in attendance, false)
      assert.equal(attendance["x-observed-navigation"].mayChangeAttendance, true)
      assert.equal(attendance["x-observed-navigation"].includeInGeneratedTools, false)
    }
  })

  it("supports HEAD without a body and rejects non-GET/HEAD with 405", async () => {
    const headRes = docsEndpoint.fetch(new Request("https://ignite-mcp.vercel.app/docs", { method: "HEAD" }))
    assert.equal(headRes.status, 200)
    assert.equal(await headRes.text(), "")
    assert.equal(headRes.headers.get("vary"), "Accept")

    const headSpec = docsEndpoint.fetch(new Request("https://ignite-mcp.vercel.app/openapi.json", { method: "HEAD" }))
    assert.equal(headSpec.status, 200)
    assert.match(headSpec.headers.get("content-type") ?? "", /^application\/json/i)
    assert.equal(headSpec.headers.has("vary"), false)
    assert.equal(await headSpec.text(), "")

    const postRes = docsEndpoint.fetch(new Request("https://ignite-mcp.vercel.app/docs", { method: "POST" }))
    assert.equal(postRes.status, 405)
    assert.equal(postRes.headers.get("allow"), "GET, HEAD")
  })

  it("negotiates JSON for explicit and wildcard Accept ranges when HTML is excluded", async () => {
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
