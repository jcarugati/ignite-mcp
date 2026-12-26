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
import { decodeDateRange, decodeIsoDate, decodeNonEmptyCode, decodePositiveInt } from "./validation.ts"

export const DEFAULT_BASE_URL = "https://gimnasys.com/ignite"
export const SESSION_COOKIE_NAME = "gs_ignite"
export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000

export class IgniteConfigError extends Schema.TaggedError<IgniteConfigError>()("IgniteConfigError", {
  message: Schema.String
}) {}

export class IgniteValidationError extends Schema.TaggedError<IgniteValidationError>()("IgniteValidationError", {
  message: Schema.String
}) {}

export class IgniteAuthError extends Schema.TaggedError<IgniteAuthError>()("IgniteAuthError", {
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

export interface WriteResult {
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
  readonly linked?: { onExpiry(): void; onWrite(): void }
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

type FetchAttempt =
  | { readonly _tag: "ok"; readonly data: unknown }
  | { readonly _tag: "expired"; readonly reason: "redirect" }
  | { readonly _tag: "expired"; readonly reason: "non-json"; readonly contentType: string }
  | { readonly _tag: "expired"; readonly reason: "invalid-json" }

type PostAttempt =
  | { readonly _tag: "ok"; readonly response: unknown }
  | { readonly _tag: "expired" }
  | { readonly _tag: "rejected"; readonly message: string }
  | { readonly _tag: "ambiguous"; readonly response: unknown; readonly error: string }

const isJsonContentType = (contentType: string | undefined): boolean =>
  contentType !== undefined && /^application\/(?:[\w.+-]+\+)?json(?:\s*;|$)/i.test(contentType.trim())

const isHtmlContentType = (contentType: string | undefined): boolean =>
  contentType !== undefined && /^text\/html(?:\s*;|$)/i.test(contentType.trim())

const redactCheckInCode = (text: string, code: string): string => {
  const encoded = encodeURIComponent(code)
  const formEncoded = new URLSearchParams({ c: code }).toString().slice(2)
  let out = text
  for (
    const needle of new Set([
      `?c=${encoded}`,
      `?c=${formEncoded}`,
      `?c=${code}`,
      `c=${encoded}`,
      `c=${formEncoded}`,
      `c=${code}`,
      encoded,
      formEncoded,
      code
    ])
  ) {
    if (needle.length > 0) {
      out = out.replaceAll(needle, "[REDACTED]")
    }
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
                Effect.timeoutOption(requestTimeoutMs),
                Effect.mapError(() => new IgniteAuthError({ message: "Network error while loading login page." })),
                Effect.flatMap(
                  Option.match({
                    onNone: () => Effect.fail(new IgniteAuthError({ message: "Timed out while loading login page." })),
                    onSome: Effect.succeed
                  })
                )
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
                Effect.timeoutOption(requestTimeoutMs),
                Effect.mapError(() => new IgniteAuthError({ message: "Network error while submitting login form." })),
                Effect.flatMap(
                  Option.match({
                    onNone: () => Effect.fail(new IgniteAuthError({ message: "Timed out while submitting login form." })),
                    onSome: Effect.succeed
                  })
                )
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

        const sendGetOnce = (
          state: SessionState,
          path: string,
          urlParams?: Record<string, string>
        ): Effect.Effect<FetchAttempt, IgniteApiError> =>
          Effect.gen(function*() {
            let req = HttpClientRequest.get(path).pipe(HttpClientRequest.acceptJson)
            if (urlParams !== undefined) {
              req = HttpClientRequest.setUrlParams(req, urlParams)
            }
            if (state.mode === "cookie") {
              req = HttpClientRequest.setHeader(req, "cookie", Redacted.value(state.cookie))
            }

            const client = state.mode === "cookie" ? baseHttp : loginHttp
            const res = yield* client.execute(req).pipe(
              Effect.timeoutOption(requestTimeoutMs),
              Effect.mapError(() => new IgniteApiError({ message: `Network error while requesting ${path}.` })),
              Effect.flatMap(
                Option.match({
                  onNone: () => Effect.fail(new IgniteApiError({ message: `Timed out while requesting ${path}.` })),
                  onSome: Effect.succeed
                })
              )
            )

            if (expired(res)) {
              yield* drainBody(res)
              return { _tag: "expired", reason: "redirect" } as const
            }

            if (res.status < 200 || res.status >= 300) {
              yield* drainBody(res)
              return yield* new IgniteApiError({
                message: `Unexpected HTTP ${res.status} from ${path}.`
              })
            }

            const contentType = res.headers["content-type"]
            if (!isJsonContentType(contentType)) {
              config.linked?.onExpiry()
              yield* drainBody(res)
              return {
                _tag: "expired",
                reason: "non-json",
                contentType: contentType ?? "missing"
              } as const
            }

            const text = yield* res.text.pipe(
              Effect.timeoutOption(requestTimeoutMs),
              Effect.mapError(() => new IgniteApiError({ message: `Failed to read response body from ${path}.` })),
              Effect.flatMap(
                Option.match({
                  onNone: () => Effect.fail(new IgniteApiError({ message: `Timed out reading response from ${path}.` })),
                  onSome: Effect.succeed
                })
              )
            )
            try {
              return { _tag: "ok", data: JSON.parse(text) as unknown } as const
            } catch {
              return { _tag: "expired", reason: "invalid-json" } as const
            }
          })

        const getJson = Effect.fn("IgniteClient.getJson")(function*(
          path: string,
          urlParams?: Record<string, string>
        ): Effect.fn.Return<unknown, IgniteAuthError | IgniteApiError> {
          let state = yield* Ref.get(sessionRef)
          if (state.mode === "login" && !state.authenticated) {
            state = yield* performLogin(state.generation)
          }

          const first = yield* sendGetOnce(state, path, urlParams)
          if (first._tag === "ok") {
            return first.data
          }

          if (!hasCredentials) {
            if (first.reason === "redirect") {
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
          const second = yield* sendGetOnce(refreshedState, path, urlParams)
          if (second._tag === "ok") {
            return second.data
          }
          if (second.reason === "redirect") {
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

        const sendHtmlOnce = (
          state: SessionState,
          path: string,
          urlParams?: Record<string, string | Redacted.Redacted<string>>,
          isExpectedHtml?: (html: string) => boolean
        ): Effect.Effect<
          | { readonly _tag: "ok"; readonly html: string }
          | { readonly _tag: "expired"; readonly reason: "redirect" | "login-page" },
          IgniteApiError
        > =>
          Effect.gen(function*() {
            let req = HttpClientRequest.get(path).pipe(HttpClientRequest.setHeader("accept", "text/html"))
            if (urlParams !== undefined) {
              req = HttpClientRequest.setUrlParams(req, urlParams)
            }
            if (state.mode === "cookie") {
              req = HttpClientRequest.setHeader(req, "cookie", Redacted.value(state.cookie))
            }

            const client = state.mode === "cookie" ? baseHttp : loginHttp
            const res = yield* client.execute(req).pipe(
              Effect.timeoutOption(requestTimeoutMs),
              Effect.mapError(() => new IgniteApiError({ message: `Network error while requesting ${path}.` })),
              Effect.flatMap(
                Option.match({
                  onNone: () => Effect.fail(new IgniteApiError({ message: `Timed out while requesting ${path}.` })),
                  onSome: Effect.succeed
                })
              )
            )

            if (expired(res)) {
              yield* drainBody(res)
              return { _tag: "expired", reason: "redirect" } as const
            }

            if (res.status < 200 || res.status >= 300) {
              yield* drainBody(res)
              return yield* new IgniteApiError({
                message: `Unexpected HTTP ${res.status} from ${path}.`
              })
            }

            const contentType = res.headers["content-type"]
            if (!isHtmlContentType(contentType)) {
              yield* drainBody(res)
              return yield* new IgniteApiError({
                message: `Expected HTML response from ${path}, got ${contentType ?? "missing"}.`
              })
            }

            const html = yield* res.text.pipe(
              Effect.timeoutOption(requestTimeoutMs),
              Effect.mapError(() => new IgniteApiError({ message: `Failed to read response body from ${path}.` })),
              Effect.flatMap(
                Option.match({
                  onNone: () => Effect.fail(new IgniteApiError({ message: `Timed out reading response from ${path}.` })),
                  onSome: Effect.succeed
                })
              )
            )

            if (isExpectedHtml?.(html) !== true && isLoginFormHtml(html)) {
              config.linked?.onExpiry()
              return { _tag: "expired", reason: "login-page" } as const
            }

            return { _tag: "ok", html } as const
          })

        const getHtml = Effect.fn("IgniteClient.getHtml")(function*(
          path: string,
          urlParams?: Record<string, string | Redacted.Redacted<string>>,
          isExpectedHtml?: (html: string) => boolean
        ): Effect.fn.Return<string, IgniteAuthError | IgniteApiError> {
          let state = yield* Ref.get(sessionRef)
          if (state.mode === "login" && !state.authenticated) {
            state = yield* performLogin(state.generation)
          }

          const first = yield* sendHtmlOnce(state, path, urlParams, isExpectedHtml)
          if (first._tag === "ok") {
            return first.html
          }

          if (!hasCredentials) {
            return yield* new IgniteAuthError({
              message: "Session expired; copy a fresh IGNITE_SESSION_COOKIE from your browser."
            })
          }

          const refreshedState = yield* performLogin(state.generation)
          const second = yield* sendHtmlOnce(refreshedState, path, urlParams, isExpectedHtml)
          if (second._tag === "ok") {
            return second.html
          }
          return yield* new IgniteAuthError({
            message: `Session expired on ${path} after re-login.`
          })
        })

        const sendPostOnce = (
          state: SessionState,
          path: string,
          body: Record<string, number>
        ): Effect.Effect<PostAttempt> =>
          Effect.gen(function*() {
            let req = HttpClientRequest.post(path).pipe(
              HttpClientRequest.acceptJson,
              HttpClientRequest.bodyJsonUnsafe(body)
            )
            if (state.mode === "cookie") {
              req = HttpClientRequest.setHeader(req, "cookie", Redacted.value(state.cookie))
            }

            const client = state.mode === "cookie" ? baseHttp : loginHttp
            const executed = yield* client.execute(req).pipe(
              Effect.timeoutOption(requestTimeoutMs),
              Effect.match({
                onFailure: () => ({ _tag: "network-error" as const }),
                onSuccess: (maybeRes) =>
                  Option.isSome(maybeRes)
                    ? { _tag: "response" as const, res: maybeRes.value }
                    : { _tag: "timeout" as const }
              })
            )

            if (executed._tag === "timeout") {
              return {
                _tag: "ambiguous",
                response: null,
                error: `POST ${path} timed out; did not retry.`
              } as const
            }
            if (executed._tag === "network-error") {
              return {
                _tag: "ambiguous",
                response: null,
                error: `Network error on POST ${path}; did not retry.`
              } as const
            }

            const res = executed.res
            if (expired(res)) {
              yield* drainBody(res)
              return { _tag: "expired" } as const
            }

            const bodyRead = yield* res.text.pipe(
              Effect.timeoutOption(requestTimeoutMs),
              Effect.match({
                onFailure: () => ({ _tag: "error" as const }),
                onSuccess: (maybeText) =>
                  Option.isSome(maybeText)
                    ? { _tag: "ok" as const, text: maybeText.value }
                    : { _tag: "timeout" as const }
              })
            )
            if (bodyRead._tag !== "ok") {
              return {
                _tag: "ambiguous",
                response: null,
                error: `Failed to read response body from POST ${path}; did not retry.`
              } as const
            }

            const text = bodyRead.text
            const contentType = res.headers["content-type"]

            if (res.status >= 200 && res.status < 300) {
              if (text.trim().length === 0) {
                return { _tag: "ok", response: null } as const
              }
              if (!isJsonContentType(contentType)) {
                if (isLoginFormHtml(text)) config.linked?.onExpiry()
                return {
                  _tag: "ambiguous",
                  response: null,
                  error: `Ambiguous non-JSON response (${contentType ?? "missing"}) from POST ${path}; did not retry.`
                } as const
              }
              try {
                return { _tag: "ok", response: JSON.parse(text) as unknown } as const
              } catch {
                return {
                  _tag: "ambiguous",
                  response: null,
                  error: `Ambiguous invalid JSON response from POST ${path}; did not retry.`
                } as const
              }
            }

            if (res.status >= 500) {
              const parsed = tryParseJsonBody(text, contentType)
              const apiError = extractJsonErrorField(parsed)
              return {
                _tag: "ambiguous",
                response: parsed,
                error: apiError !== undefined
                  ? `Server returned HTTP ${res.status} from POST ${path} (${apiError}); did not retry.`
                  : `Server returned HTTP ${res.status} from POST ${path}; did not retry.`
              } as const
            }

            if (res.status >= 400) {
              const parsed = tryParseJsonBody(text, contentType)
              const apiError = extractJsonErrorField(parsed)
              return {
                _tag: "rejected",
                message: apiError !== undefined
                  ? `POST ${path} failed (HTTP ${res.status}): ${apiError}`
                  : `POST ${path} failed (HTTP ${res.status}).`
              } as const
            }

            return {
              _tag: "ambiguous",
              response: null,
              error: `Unexpected HTTP ${res.status} from POST ${path}; did not retry.`
            } as const
          })

        const postBookingChange = Effect.fn("IgniteClient.postBookingChange")(function*(
          path: "/api/reservar" | "/api/cancelar",
          body: Record<string, number>,
          confirm: (
            beforeIds: ReadonlySet<number> | undefined,
            afterBookings: unknown,
            postResponse: unknown
          ) => boolean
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

          if (outcome._tag === "rejected") {
            return yield* new IgniteApiError({ message: outcome.message })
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
          if (outcome._tag === "ambiguous") {
            return {
              confirmed: confirm(beforeIds, bookings, outcome.response),
              response: outcome.response,
              bookings,
              ambiguous: true,
              error: config.linked ? "Uncertain result. Inspect bookings before retrying." : outcome.error
            }
          }

          return {
            confirmed: confirm(beforeIds, bookings, outcome.response),
            response: outcome.response,
            bookings
          }
        })

        const listMyBookings = getJson("/api/mis-turnos")

        const getAvailability = Effect.fn("IgniteClient.getAvailability")(function*(start: string, end: string) {
          const range = yield* decodeDateRange({ start, end }).pipe(
            Effect.mapError((error) => new IgniteValidationError({ message: error.message }))
          )
          return yield* getJson("/api/disponibilidad", { inicio: range.start, fin: range.end })
        })

        const listSchedule = Effect.fn("IgniteClient.listSchedule")(function*(date: string) {
          const validDate = yield* decodeIsoDate(date).pipe(
            Effect.mapError((error) => new IgniteValidationError({ message: error.message }))
          )
          return yield* getJson("/api/horarios", { fecha: validDate })
        })

        const getMakeupCredits = getJson("/api/turnos-a-favor")
        const getPaymentSummary = getJson("/api/pagos/resumen")
        const listNotifications = getJson("/api/notificaciones")
        const listNews = getHtml("/noticias").pipe(
          Effect.map((html) => parseNewsHtml(html, `${baseUrl}/noticias`))
        )

        const bookSlot = Effect.fn("IgniteClient.bookSlot")(function*(idTurnoDisponibilidad: number) {
          const id = yield* decodePositiveInt(idTurnoDisponibilidad).pipe(
            Effect.mapError(() =>
              new IgniteValidationError({ message: "idTurnoDisponibilidad must be a positive integer." })
            )
          )
          return yield* postBookingChange(
            "/api/reservar",
            { idTurnoDisponibilidad: id },
            (beforeIds, bookings, response) => confirmBooked(beforeIds, bookings, response)
          )
        })

        const cancelBooking = Effect.fn("IgniteClient.cancelBooking")(function*(idReservaTurno: number) {
          const id = yield* decodePositiveInt(idReservaTurno).pipe(
            Effect.mapError(() =>
              new IgniteValidationError({ message: "idReservaTurno must be a positive integer." })
            )
          )
          return yield* postBookingChange(
            "/api/cancelar",
            { idReservaTurno: id },
            (beforeIds, bookings) => confirmCancelled(beforeIds, bookings, id)
          )
        })

        const checkIn = Effect.fn("IgniteClient.checkIn")(function*(code?: string) {
          let resolvedCode: Redacted.Redacted<string>
          if (code !== undefined) {
            const validCode = yield* decodeNonEmptyCode(code).pipe(
              Effect.mapError(() =>
                new IgniteValidationError({ message: "code must be a non-empty string." })
              )
            )
            resolvedCode = Redacted.make(validCode.trim())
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
                : new IgniteApiError({ message: redactCheckInCode(err.message, rawCode) })
            )
          )
          const parsed = parseCheckInHtml(html)
          if (parsed === null) {
            return yield* new IgniteApiError({
              message: "Unexpected HTML response from /ingreso: missing .g-ingreso card."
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
