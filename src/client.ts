import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as Redacted from "effect/Redacted"
import * as Ref from "effect/Ref"
import * as Schema from "effect/Schema"
import * as Semaphore from "effect/Semaphore"
import type * as Cookies from "effect/http/Cookies"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import type * as HttpClientResponse from "effect/http/HttpClientResponse"
import { type CheckInResult, parseCheckInHtml } from "./checkin.ts"
import { type NewsItem, isLoginFormHtml, parseNewsHtml } from "./news.ts"
import { isValidIsoDate } from "./validation.ts"

export const DEFAULT_BASE_URL = "https://gimnasys.com/ignite"
export const SESSION_COOKIE_NAME = "gs_ignite"
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000
export const BOOKING_BUSY = "Another booking is still running. This one was not sent; try again in a few minutes."
const CHECK_IN_WARNING = "Attendance may have been recorded; verify before trying again."

class IgniteConfigError extends Schema.TaggedError<IgniteConfigError>()("IgniteConfigError", {
  message: Schema.String
}) {}

class IgniteValidationError extends Schema.TaggedError<IgniteValidationError>()("IgniteValidationError", {
  message: Schema.String
}) {}

class IgniteAuthError extends Schema.TaggedError<IgniteAuthError>()("IgniteAuthError", {
  message: Schema.String
}) {}

export class IgniteApiError extends Schema.TaggedError<IgniteApiError>()("IgniteApiError", {
  message: Schema.String
}) {}

export type IgniteClientError =
  | IgniteConfigError
  | IgniteValidationError
  | IgniteAuthError
  | IgniteApiError

interface WriteResult {
  readonly confirmed: boolean
  readonly response: unknown
  readonly bookings: unknown
  readonly ambiguous?: true
  readonly error?: string
}

export interface IgniteClientConfig {
  readonly baseUrl?: string
  readonly username?: Redacted.Redacted<string>
  readonly password?: Redacted.Redacted<string>
  readonly sessionCookie?: Redacted.Redacted<string>
  readonly checkInCode?: Redacted.Redacted<string>
  readonly requestTimeoutMs?: number
  readonly linked?: {
    onExpiry(): void
    onWrite(): void
    // Runs one booking at a time per account, or gives None without running it.
    lockBooking<A, E, R>(book: Effect.Effect<A, E, R>): Effect.Effect<Option.Option<A>, E | IgniteApiError, R>
  }
}

export const configFromEnv = (env: NodeJS.ProcessEnv = process.env): IgniteClientConfig => {
  const baseUrl = env["IGNITE_BASE_URL"]?.trim()
  const username = env["IGNITE_USERNAME"]
  const password = env["IGNITE_PASSWORD"]
  const sessionCookie = env["IGNITE_SESSION_COOKIE"]
  const checkInCode = env["IGNITE_CHECKIN_CODE"]?.trim()
  return {
    ...(baseUrl ? { baseUrl } : {}),
    ...(username ? { username: Redacted.make(username) } : {}),
    ...(password ? { password: Redacted.make(password) } : {}),
    ...(sessionCookie ? { sessionCookie: Redacted.make(sessionCookie) } : {}),
    ...(checkInCode ? { checkInCode: Redacted.make(checkInCode) } : {})
  }
}

type SessionState =
  | { readonly mode: "cookie"; readonly generation: number; readonly cookie: Redacted.Redacted<string> }
  | { readonly mode: "login"; readonly generation: number; readonly authenticated: boolean }

type FetchAttempt<A> =
  | { readonly _tag: "ok"; readonly data: A }
  | { readonly _tag: "expired"; readonly reason: "session" }
  | { readonly _tag: "expired"; readonly reason: "non-json"; readonly contentType: string }
  | { readonly _tag: "expired"; readonly reason: "invalid-json" }

type PostAttempt =
  | { readonly _tag: "ok"; readonly response: unknown }
  | { readonly _tag: "expired" }
  | { readonly _tag: "ambiguous"; readonly response: unknown; readonly error: string }

const isJsonContentType = (contentType: string | undefined): boolean =>
  contentType !== undefined && /^application\/(?:[\w.+-]+\+)?json(?:\s*;|$)/i.test(contentType.trim())

const isHtmlContentType = (contentType: string | undefined): boolean =>
  contentType !== undefined && /^text\/html(?:\s*;|$)/i.test(contentType.trim())

export const codeForms = (code: string) =>
  [...new Set([encodeURIComponent(code), new URLSearchParams({ c: code }).toString().slice(2), code])]

const redactCheckInCode = (text: string, code: string): string => {
  let out = text
  for (const prefix of ["?c=", "c=", ""]) {
    for (const form of codeForms(code)) out = out.replaceAll(prefix + form, "[REDACTED]")
  }
  return out
}

const redactCheckInResult = (result: CheckInResult, code: string): CheckInResult => ({
  status: result.status,
  ok: result.ok,
  title: redactCheckInCode(result.title, code),
  detail: redactCheckInCode(result.detail, code),
  ...(result.studentName !== undefined ? { studentName: redactCheckInCode(result.studentName, code) } : {}),
  ...(result.plan !== undefined ? { plan: redactCheckInCode(result.plan, code) } : {})
})

const normalizeBaseUrl = (
  raw: string
): Effect.Effect<
  {
    readonly baseUrl: string
    readonly baseOrigin: string
    readonly loginPath: string
    readonly dashboardPath: string
  },
  IgniteConfigError
> => {
  const trimmed = raw.trim().replace(/\/+$/, "")
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return Effect.fail(new IgniteConfigError({ message: "IGNITE_BASE_URL must use http or https." }))
    }
    const basePath = parsed.pathname.replace(/\/+$/, "")
    return Effect.succeed({
      baseUrl: trimmed,
      baseOrigin: parsed.origin,
      loginPath: `${basePath}/login`,
      dashboardPath: `${basePath}/dashboard`
    })
  } catch {
    return Effect.fail(new IgniteConfigError({ message: "IGNITE_BASE_URL is not a valid URL." }))
  }
}

const isSameOrigin302ToPath = (
  status: number,
  location: string | undefined,
  baseUrl: string,
  baseOrigin: string,
  expectedPath: string,
  fallbackPath: string
): boolean => {
  if (status !== 302 || location === undefined) return false
  try {
    const resolved = new URL(location, `${baseUrl}/`)
    if (resolved.origin !== baseOrigin) return false
    const pathname = resolved.pathname.replace(/\/+$/, "") || "/"
    return pathname === expectedPath || pathname === fallbackPath
  } catch {
    return false
  }
}

const tryParseJsonBody = (text: string, contentType: string | undefined): unknown => {
  if (!isJsonContentType(contentType) || text.trim().length === 0) return null
  try {
    return JSON.parse(text) as unknown
  } catch {
    return null
  }
}

const extractJsonErrorField = (parsed: unknown): string | undefined =>
  Predicate.isObject(parsed) && Predicate.isString(parsed["error"]) && parsed["error"].trim().length > 0
    ? parsed["error"].trim()
    : undefined

const isPositiveSafeInt = (value: unknown): value is number =>
  Predicate.isNumber(value) && Number.isSafeInteger(value) && value > 0

const extractPositiveIntId = (value: unknown): number | undefined => {
  if (!Predicate.isObject(value)) return undefined
  const candidate = value["idReservaTurno"] ?? value["id"]
  return isPositiveSafeInt(candidate) ? candidate : undefined
}

const extractBookingIds = (bookings: unknown): ReadonlySet<number> | undefined => {
  if (!Array.isArray(bookings)) return undefined
  const ids = new Set<number>()
  for (const entry of bookings) {
    if (!Predicate.isObject(entry) || !isPositiveSafeInt(entry["id"])) {
      return undefined
    }
    ids.add(entry["id"])
  }
  return ids
}

const ambiguous = (error: string, response: unknown = null) =>
  ({ _tag: "ambiguous", response, error: `${error}; did not retry.` }) as const

const confirmBooked = (
  beforeIds: ReadonlySet<number> | undefined,
  afterBookings: unknown,
  postResponse: unknown
): boolean => {
  const afterIds = extractBookingIds(afterBookings)
  if (afterIds === undefined) return false

  const createdId = extractPositiveIntId(postResponse)
  if (createdId !== undefined) {
    return afterIds.has(createdId) && (beforeIds === undefined || !beforeIds.has(createdId))
  }

  if (beforeIds === undefined) return false
  for (const id of afterIds) {
    if (!beforeIds.has(id)) return true
  }
  return false
}

const confirmCancelled = (
  beforeIds: ReadonlySet<number> | undefined,
  afterBookings: unknown,
  bookingId: number
): boolean => {
  const afterIds = extractBookingIds(afterBookings)
  if (beforeIds === undefined || afterIds === undefined) return false
  return beforeIds.has(bookingId) && !afterIds.has(bookingId)
}

const manualFetchLayer = FetchHttpClient.layer.pipe(
  Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { redirect: "manual" }))
)

export class IgniteClient extends Context.Service<IgniteClient, {
  readonly loginSession: Effect.Effect<Redacted.Redacted<string>, IgniteAuthError>
  readonly listMyBookings: Effect.Effect<unknown, IgniteClientError>
  getAvailability(start: string, end: string): Effect.Effect<unknown, IgniteClientError>
  listSchedule(date: string): Effect.Effect<unknown, IgniteClientError>
  readonly getMakeupCredits: Effect.Effect<unknown, IgniteClientError>
  readonly getPaymentSummary: Effect.Effect<unknown, IgniteClientError>
  readonly listNotifications: Effect.Effect<unknown, IgniteClientError>
  readonly listNews: Effect.Effect<ReadonlyArray<NewsItem>, IgniteClientError>
  bookSlot(idTurnoDisponibilidad: number): Effect.Effect<WriteResult, IgniteClientError>
  cancelBooking(idReservaTurno: number): Effect.Effect<WriteResult, IgniteClientError>
  checkIn(code?: string): Effect.Effect<CheckInResult, IgniteClientError>
}>()("ignite-mcp/IgniteClient") {
  static readonly makeLayer = (config: IgniteClientConfig): Layer.Layer<IgniteClient, IgniteConfigError> =>
    Layer.effect(
      IgniteClient,
      Effect.gen(function*() {
        const { baseUrl, baseOrigin, loginPath, dashboardPath } = yield* normalizeBaseUrl(
          config.baseUrl ?? DEFAULT_BASE_URL
        )
        const requestTimeoutMs = config.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
        if (!Number.isFinite(requestTimeoutMs) || requestTimeoutMs <= 0) {
          return yield* new IgniteConfigError({ message: "requestTimeoutMs must be a positive number." })
        }

        const username = config.username
        const password = config.password
        const sessionCookie = config.sessionCookie
        const rawCheckInCode = config.checkInCode !== undefined ? Redacted.value(config.checkInCode).trim() : ""
        const defaultCheckInCode = rawCheckInCode.length > 0 ? Redacted.make(rawCheckInCode) : undefined

        const hasUsername = username !== undefined && Redacted.value(username).length > 0
        const hasPassword = password !== undefined && Redacted.value(password).length > 0
        const hasCredentials = hasUsername && hasPassword
        const hasCookie = sessionCookie !== undefined && Redacted.value(sessionCookie).length > 0

        if (!hasCookie && !hasCredentials) {
          const message = hasUsername || hasPassword
            ? "Both IGNITE_USERNAME and IGNITE_PASSWORD must be set (or provide IGNITE_SESSION_COOKIE)."
            : "Missing Ignite credentials: set IGNITE_USERNAME and IGNITE_PASSWORD, or set IGNITE_SESSION_COOKIE."
          return yield* new IgniteConfigError({ message })
        }

        const cookiesRef = yield* Ref.make<ReadonlyArray<Cookies.Cookie>>([])
        const sessionRef = yield* Ref.make<SessionState>(
          hasCookie && sessionCookie !== undefined
            ? { mode: "cookie", generation: 0, cookie: sessionCookie }
            : { mode: "login", generation: 0, authenticated: false }
        )
        const loginLock = yield* Semaphore.make(1)
        const lockBooking = config.linked?.lockBooking ?? (yield* Semaphore.make(1)).withPermitsIfAvailable(1)

        const baseHttp = (yield* HttpClient.HttpClient).pipe(
          HttpClient.mapRequest(HttpClientRequest.prependUrl(baseUrl))
        )
        const loginHttp = baseHttp.pipe(HttpClient.withCookiesRef(cookiesRef))

        const drainBody = (res: HttpClientResponse.HttpClientResponse): Effect.Effect<void> =>
          res.text.pipe(Effect.timeoutOption(requestTimeoutMs), Effect.ignore)

        const isLoginRedirect = (status: number, location: string | undefined): boolean =>
          isSameOrigin302ToPath(status, location, baseUrl, baseOrigin, loginPath, "/ignite/login")

        const isDashboardRedirect = (status: number, location: string | undefined): boolean =>
          isSameOrigin302ToPath(status, location, baseUrl, baseOrigin, dashboardPath, "/ignite/dashboard")

        const performLogin = (expectedGeneration: number): Effect.Effect<SessionState, IgniteAuthError> =>
          loginLock.withPermits(1)(
            Effect.gen(function*() {
              const current = yield* Ref.get(sessionRef)
              if (current.generation !== expectedGeneration && current.mode === "login" && current.authenticated) {
                return current
              }

              if (!hasCredentials || username === undefined || password === undefined) {
                return yield* new IgniteAuthError({
                  message: "Session expired; copy a fresh IGNITE_SESSION_COOKIE from your browser."
                })
              }

              yield* Ref.set(cookiesRef, [])

              const getRes = yield* loginHttp.execute(HttpClientRequest.get("/login")).pipe(
                Effect.mapError(() => new IgniteAuthError({ message: "Network error while loading login page." })),
                Effect.timeoutOrElse({
                  duration: requestTimeoutMs,
                  orElse: () => Effect.fail(new IgniteAuthError({ message: "Timed out while loading login page." }))
                })
              )
              yield* drainBody(getRes)
              if (getRes.status >= 400) {
                return yield* new IgniteAuthError({
                  message: `Failed to load login page (HTTP ${getRes.status}).`
                })
              }

              const postReq = HttpClientRequest.post("/login").pipe(
                HttpClientRequest.bodyUrlParams({
                  username: Redacted.value(username),
                  password: Redacted.value(password)
                })
              )
              const postRes = yield* loginHttp.execute(postReq).pipe(
                Effect.mapError(() => new IgniteAuthError({ message: "Network error while submitting login form." })),
                Effect.timeoutOrElse({
                  duration: requestTimeoutMs,
                  orElse: () => Effect.fail(new IgniteAuthError({ message: "Timed out while submitting login form." }))
                })
              )
              yield* drainBody(postRes)

              if (postRes.status >= 400) {
                return yield* new IgniteAuthError({
                  message: `Login failed (HTTP ${postRes.status}).`
                })
              }
              if (isLoginRedirect(postRes.status, postRes.headers["location"])) {
                return yield* new IgniteAuthError({
                  message: "Login failed: redirected back to login page."
                })
              }
              if (!isDashboardRedirect(postRes.status, postRes.headers["location"])) {
                return yield* new IgniteAuthError({
                  message: `Login failed: expected 302 redirect to dashboard, got HTTP ${postRes.status}.`
                })
              }

              const postSetSessionCookie = postRes.cookies.cookies.some(
                (cookie) => cookie.name === SESSION_COOKIE_NAME && cookie.value.length > 0
              )
              const storedCookies = yield* Ref.get(cookiesRef)
              const jarHasSessionCookie = storedCookies.some(
                (cookie) => cookie.name === SESSION_COOKIE_NAME && cookie.value.length > 0
              )
              if (!postSetSessionCookie || !jarHasSessionCookie) {
                return yield* new IgniteAuthError({
                  message: `Login failed: ${SESSION_COOKIE_NAME} session cookie was not set by login POST.`
                })
              }

              const nextState: SessionState = {
                mode: "login",
                generation: current.generation + 1,
                authenticated: true
              }
              yield* Ref.set(sessionRef, nextState)
              return nextState
            })
          )

        // Export only the cookie issued by the validated POST, never the browser or login jar.
        const loginSession = Effect.gen(function*() {
          yield* performLogin(0)
          const cookies = (yield* Ref.get(cookiesRef)).filter((c) => c.name === SESSION_COOKIE_NAME)
          const session = cookies[0]
          if (!session || cookies.length !== 1 || !session.valueEncoded) {
            return yield* new IgniteAuthError({ message: "Expected one login session." })
          }
          return Redacted.make(`${SESSION_COOKIE_NAME}=${session.valueEncoded}`)
        })

        const expired = (res: HttpClientResponse.HttpClientResponse) => {
          const denied = isLoginRedirect(res.status, res.headers["location"]) ||
            (config.linked !== undefined && (res.status === 401 || res.status === 403))
          if (denied) config.linked?.onExpiry()
          return denied
        }

        // Resolves to undefined when the session has expired.
        const sendGetOnce = (
          state: SessionState,
          path: string,
          accept: string,
          urlParams: Record<string, string | Redacted.Redacted<string>> = {}
        ): Effect.Effect<HttpClientResponse.HttpClientResponse | undefined, IgniteApiError> =>
          Effect.gen(function*() {
            let req = HttpClientRequest.get(path).pipe(
              HttpClientRequest.setHeader("accept", accept),
              HttpClientRequest.setUrlParams(urlParams)
            )
            if (state.mode === "cookie") {
              req = HttpClientRequest.setHeader(req, "cookie", Redacted.value(state.cookie))
            }

            const client = state.mode === "cookie" ? baseHttp : loginHttp
            const res = yield* client.execute(req).pipe(
              Effect.mapError(() => new IgniteApiError({ message: `Network error while requesting ${path}.` })),
              Effect.timeoutOrElse({
                duration: requestTimeoutMs,
                orElse: () => Effect.fail(new IgniteApiError({ message: `Timed out while requesting ${path}.` }))
              })
            )

            if (expired(res)) {
              yield* drainBody(res)
              return undefined
            }
            if (res.status < 200 || res.status >= 300) {
              yield* drainBody(res)
              return yield* new IgniteApiError({
                message: `Unexpected HTTP ${res.status} from ${path}.`
              })
            }
            return res
          })

        const readText = (res: HttpClientResponse.HttpClientResponse, path: string) =>
          res.text.pipe(
            Effect.mapError(() => new IgniteApiError({ message: `Failed to read response body from ${path}.` })),
            Effect.timeoutOrElse({
              duration: requestTimeoutMs,
              orElse: () => Effect.fail(new IgniteApiError({ message: `Timed out reading response from ${path}.` }))
            })
          )

        // Logs in again and repeats a read at most once.
        const readWithRelogin = Effect.fnUntraced(function*<A>(
          path: string,
          send: (state: SessionState) => Effect.Effect<FetchAttempt<A>, IgniteApiError>
        ): Effect.fn.Return<A, IgniteAuthError | IgniteApiError> {
          let state = yield* Ref.get(sessionRef)
          if (state.mode === "login" && !state.authenticated) {
            state = yield* performLogin(state.generation)
          }

          const first = yield* send(state)
          if (first._tag === "ok") {
            return first.data
          }

          if (!hasCredentials) {
            if (first.reason === "session") {
              return yield* new IgniteAuthError({
                message: "Session expired; copy a fresh IGNITE_SESSION_COOKIE from your browser."
              })
            }
            if (first.reason === "non-json") {
              return yield* new IgniteApiError({
                message: `Expected JSON response from ${path}, got ${first.contentType} (session may have expired; copy a fresh IGNITE_SESSION_COOKIE from your browser).`
              })
            }
            return yield* new IgniteApiError({
              message: `Invalid JSON response from ${path}.`
            })
          }

          const refreshedState = yield* performLogin(state.generation)
          const second = yield* send(refreshedState)
          if (second._tag === "ok") {
            return second.data
          }
          if (second.reason === "session") {
            return yield* new IgniteAuthError({
              message: `Session expired on ${path} after re-login.`
            })
          }
          if (second.reason === "non-json") {
            return yield* new IgniteApiError({
              message: `Expected JSON response from ${path} after re-login, got ${second.contentType}.`
            })
          }
          return yield* new IgniteApiError({
            message: `Invalid JSON response from ${path} after re-login.`
          })
        })

        const getJson = Effect.fn("IgniteClient.getJson")((path: string, urlParams?: Record<string, string>) =>
          readWithRelogin(path, (state) =>
            Effect.gen(function*(): Effect.fn.Return<FetchAttempt<unknown>, IgniteApiError> {
              const res = yield* sendGetOnce(state, path, "application/json", urlParams)
              if (res === undefined) return { _tag: "expired", reason: "session" }

              const contentType = res.headers["content-type"]
              if (!isJsonContentType(contentType)) {
                const body = yield* res.text.pipe(Effect.timeout(requestTimeoutMs), Effect.orElseSucceed(() => ""))
                if (isLoginFormHtml(body)) config.linked?.onExpiry()
                return { _tag: "expired", reason: "non-json", contentType: contentType ?? "missing" }
              }

              const text = yield* readText(res, path)
              try {
                return { _tag: "ok", data: JSON.parse(text) as unknown }
              } catch {
                return { _tag: "expired", reason: "invalid-json" }
              }
            })))

        const getHtml = Effect.fn("IgniteClient.getHtml")((
          path: string,
          urlParams?: Record<string, string | Redacted.Redacted<string>>,
          isExpectedHtml?: (html: string) => boolean
        ) =>
          readWithRelogin(path, (state) =>
            // Check-in uses this path: only a login response may be repeated.
            Effect.gen(function*(): Effect.fn.Return<
              Exclude<FetchAttempt<string>, { readonly reason: "non-json" | "invalid-json" }>,
              IgniteApiError
            > {
              const res = yield* sendGetOnce(state, path, "text/html", urlParams)
              if (res === undefined) return { _tag: "expired", reason: "session" }

              const contentType = res.headers["content-type"]
              if (!isHtmlContentType(contentType)) {
                yield* drainBody(res)
                return yield* new IgniteApiError({
                  message: `Expected HTML response from ${path}, got ${contentType ?? "missing"}.`
                })
              }

              const html = yield* readText(res, path)
              if (isExpectedHtml?.(html) !== true && isLoginFormHtml(html)) {
                config.linked?.onExpiry()
                return { _tag: "expired", reason: "session" }
              }
              return { _tag: "ok", data: html }
            })))

        const sendPostOnce = (
          state: SessionState,
          path: string,
          body: Record<string, number>
        ): Effect.Effect<PostAttempt, IgniteApiError> =>
          Effect.gen(function*() {
            let req = HttpClientRequest.post(path).pipe(
              HttpClientRequest.acceptJson,
              HttpClientRequest.bodyJsonUnsafe(body)
            )
            if (state.mode === "cookie") {
              req = HttpClientRequest.setHeader(req, "cookie", Redacted.value(state.cookie))
            }

            const client = state.mode === "cookie" ? baseHttp : loginHttp
            // Outer None: the request failed. Inner None: it timed out.
            const executed = yield* client.execute(req).pipe(Effect.timeoutOption(requestTimeoutMs), Effect.option)
            if (Option.isNone(executed)) return ambiguous(`Network error on POST ${path}`)
            if (Option.isNone(executed.value)) return ambiguous(`POST ${path} timed out`)

            const res = executed.value.value
            if (expired(res)) {
              yield* drainBody(res)
              return { _tag: "expired" } as const
            }

            const bodyRead = yield* res.text.pipe(Effect.timeout(requestTimeoutMs), Effect.option)
            if (Option.isNone(bodyRead)) return ambiguous(`Failed to read response body from POST ${path}`)

            const text = bodyRead.value
            const contentType = res.headers["content-type"]

            if (res.status >= 200 && res.status < 300) {
              if (text.trim().length === 0) {
                return { _tag: "ok", response: null } as const
              }
              if (!isJsonContentType(contentType)) {
                if (isLoginFormHtml(text)) config.linked?.onExpiry()
                return ambiguous(`Ambiguous non-JSON response (${contentType ?? "missing"}) from POST ${path}`)
              }
              try {
                return { _tag: "ok", response: JSON.parse(text) as unknown } as const
              } catch {
                return ambiguous(`Ambiguous invalid JSON response from POST ${path}`)
              }
            }
            if (res.status < 400) return ambiguous(`Unexpected HTTP ${res.status} from POST ${path}`)

            const parsed = tryParseJsonBody(text, contentType)
            const apiError = extractJsonErrorField(parsed)
            if (res.status >= 500) {
              return ambiguous(
                `Server returned HTTP ${res.status} from POST ${path}${apiError !== undefined ? ` (${apiError})` : ""}`,
                parsed
              )
            }
            return yield* new IgniteApiError({
              message: `POST ${path} failed (HTTP ${res.status})${apiError !== undefined ? `: ${apiError}` : "."}`
            })
          })

        const postBookingChange = Effect.fn("IgniteClient.postBookingChange")(function*(
          path: "/api/reservar" | "/api/cancelar",
          body: Record<string, number>,
          confirm: typeof confirmBooked
        ): Effect.fn.Return<WriteResult, IgniteAuthError | IgniteApiError> {
          // Snapshot current bookings before mutating so post-POST confirmation can detect the exact change.
          const beforeBookings = yield* getJson("/api/mis-turnos")
          const beforeIds = extractBookingIds(beforeBookings)

          const state = yield* Ref.get(sessionRef)
          if (config.linked && path === "/api/cancelar" && !beforeIds?.has(body["idReservaTurno"] ?? 0)) {
            return yield* new IgniteApiError({ message: "Booking is not in this account." })
          }
          config.linked?.onWrite()
          let outcome = yield* sendPostOnce(state, path, body)

          // Only retry a write when the server returned an exact same-origin 302 to login before running it.
          if (outcome._tag === "expired") {
            if (!hasCredentials) {
              return yield* new IgniteAuthError({
                message: "Session expired; copy a fresh IGNITE_SESSION_COOKIE from your browser."
              })
            }
            const refreshedState = yield* performLogin(state.generation)
            outcome = yield* sendPostOnce(refreshedState, path, body)
            if (outcome._tag === "expired") {
              return yield* new IgniteAuthError({
                message: `Session expired on ${path} after re-login.`
              })
            }
          }

          const confirmedCheck = yield* getJson("/api/mis-turnos").pipe(
            Effect.match({
              onFailure: (error) => ({ _tag: "failed" as const, message: error.message }),
              onSuccess: (bookings) => ({ _tag: "ok" as const, bookings })
            })
          )

          if (confirmedCheck._tag === "failed") {
            const error = outcome._tag === "ok"
              ? `POST ${path} succeeded, but confirmation via GET /api/mis-turnos failed (${confirmedCheck.message}); inspect bookings before retrying.`
              : `${outcome.error} State check via GET /api/mis-turnos also failed (${confirmedCheck.message}); inspect bookings before retrying.`
            return {
              confirmed: false,
              response: outcome.response,
              bookings: null,
              ambiguous: true,
              error: config.linked ? "Could not verify the change. Relink if needed and inspect bookings before retrying." : error
            }
          }

          const bookings = confirmedCheck.bookings
          const result = {
            confirmed: confirm(beforeIds, bookings, outcome.response),
            response: outcome.response,
            bookings
          }
          if (outcome._tag === "ok") {
            const checked = beforeIds !== undefined && extractBookingIds(bookings) !== undefined
            if (result.confirmed || checked) return result
            return {
              ...result,
              ambiguous: true,
              error: "Could not check the change; inspect bookings before retrying."
            }
          }
          return {
            ...result,
            ambiguous: true,
            error: config.linked ? "Uncertain result. Inspect bookings before retrying." : outcome.error
          }
        })

        const listMyBookings = getJson("/api/mis-turnos")

        const getAvailability = Effect.fn("IgniteClient.getAvailability")(function*(start: string, end: string) {
          if (!isValidIsoDate(start) || !isValidIsoDate(end) || end < start) {
            return yield* new IgniteValidationError({ message: "Use valid YYYY-MM-DD dates, with end on or after start." })
          }
          return yield* getJson("/api/disponibilidad", { inicio: start, fin: end })
        })

        const listSchedule = Effect.fn("IgniteClient.listSchedule")(function*(date: string) {
          if (!isValidIsoDate(date)) {
            return yield* new IgniteValidationError({ message: "Use a valid YYYY-MM-DD date." })
          }
          return yield* getJson("/api/horarios", { fecha: date })
        })

        const getMakeupCredits = getJson("/api/turnos-a-favor")
        const getPaymentSummary = getJson("/api/pagos/resumen")
        const listNotifications = getJson("/api/notificaciones")
        const listNews = getHtml("/noticias").pipe(
          Effect.flatMap((html) => {
            const news = parseNewsHtml(html, `${baseUrl}/noticias`)
            return news !== null
              ? Effect.succeed(news)
              : Effect.fail(new IgniteApiError({ message: "Unexpected HTML response from /noticias: not the news page." }))
          })
        )

        const bookSlot = Effect.fn("IgniteClient.bookSlot")(function*(idTurnoDisponibilidad: number) {
          if (!isPositiveSafeInt(idTurnoDisponibilidad)) {
            return yield* new IgniteValidationError({ message: "idTurnoDisponibilidad must be a positive integer." })
          }
          return yield* postBookingChange(
            "/api/reservar",
            { idTurnoDisponibilidad },
            confirmBooked
          )
        },
        // A second booking would make the "which ID is new" check ambiguous. Refuse it instead of sending it late.
        (book) =>
          lockBooking(book).pipe(
            Effect.flatMap(Option.match({
              onNone: () => Effect.fail(new IgniteApiError({ message: BOOKING_BUSY })),
              onSome: Effect.succeed
            }))
          ))

        const cancelBooking = Effect.fn("IgniteClient.cancelBooking")(function*(idReservaTurno: number) {
          if (!isPositiveSafeInt(idReservaTurno)) {
            return yield* new IgniteValidationError({ message: "idReservaTurno must be a positive integer." })
          }
          return yield* postBookingChange(
            "/api/cancelar",
            { idReservaTurno },
            (beforeIds, bookings) => confirmCancelled(beforeIds, bookings, idReservaTurno)
          )
        })

        const checkIn = Effect.fn("IgniteClient.checkIn")(function*(code?: string) {
          let resolvedCode: Redacted.Redacted<string>
          if (code !== undefined) {
            if (code.trim().length === 0) {
              return yield* new IgniteValidationError({ message: "code must be a non-empty string." })
            }
            resolvedCode = Redacted.make(code.trim())
          } else if (defaultCheckInCode !== undefined) {
            resolvedCode = defaultCheckInCode
          } else {
            return yield* new IgniteConfigError({
              message: "Missing check-in code: provide code or set IGNITE_CHECKIN_CODE."
            })
          }

          const rawCode = Redacted.value(resolvedCode)
          config.linked?.onWrite()
          const html = yield* getHtml(
            "/ingreso",
            { c: resolvedCode },
            (body) => parseCheckInHtml(body) !== null
          ).pipe(
            Effect.mapError((err) =>
              err._tag === "IgniteAuthError"
                ? new IgniteAuthError({ message: redactCheckInCode(err.message, rawCode) })
                : new IgniteApiError({ message: `${redactCheckInCode(err.message, rawCode)} ${CHECK_IN_WARNING}` })
            )
          )
          const parsed = parseCheckInHtml(html)
          if (parsed === null) {
            return yield* new IgniteApiError({
              message: `Unexpected HTML response from /ingreso: missing .g-ingreso card. ${CHECK_IN_WARNING}`
            })
          }
          return redactCheckInResult(parsed, rawCode)
        })

        return IgniteClient.of({
          loginSession,
          listMyBookings,
          getAvailability,
          listSchedule,
          getMakeupCredits,
          getPaymentSummary,
          listNotifications,
          listNews,
          bookSlot,
          cancelBooking,
          checkIn
        })
      })
    ).pipe(Layer.provide(manualFetchLayer))

  static readonly layerFromEnv: Layer.Layer<IgniteClient, IgniteConfigError> = Layer.unwrap(
    Effect.sync(() => IgniteClient.makeLayer(configFromEnv()))
  )
}
