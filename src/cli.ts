#!/usr/bin/env node
import type * as Effect from "effect/Effect"
import * as Regex from "effect/RegExp"
import type { IgniteClient, IgniteClientError } from "./client.ts"
import { CLI_HELP } from "./cli-help.ts"

const commandCall = (
  [command, ...args]: string[]
): ((c: IgniteClient["Service"]) => Effect.Effect<unknown, IgniteClientError>) | undefined => {
  if (args.length === 0) {
    switch (command) {
      case "list_my_bookings": return (c) => c.listMyBookings
      case "get_makeup_credits": return (c) => c.getMakeupCredits
      case "get_payment_summary": return (c) => c.getPaymentSummary
      case "list_notifications": return (c) => c.listNotifications
      case "list_news": return (c) => c.listNews
    }
  }

  const [first, second, third] = args
  if (command === "get_availability" && args.length === 2 && first && second) {
    return (c) => c.getAvailability(first, second)
  }
  if (command === "list_schedule" && args.length === 1 && first) {
    return (c) => c.listSchedule(first)
  }
  if (command === "check_in" && args.length === 1 && first === "--confirm") {
    return (c) => c.checkIn()
  }
  if (args.length !== 3 || third !== "--confirm" || !second || !/^[1-9]\d*$/.test(second)) return
  const id = Number(second)
  if (command === "book_slot" && first === "--slot-id") return (c) => c.bookSlot(id)
  if (command === "cancel_booking" && first === "--booking-id") return (c) => c.cancelBooking(id)
}

// Even a completed request can include upstream text, e.g. an ambiguous POST.
const resultJson = (result: unknown, sessionCookieName: string): string => {
  const env = process.env
  const cookie = env["IGNITE_SESSION_COOKIE"]
  const secrets = [
    env["IGNITE_USERNAME"], env["IGNITE_PASSWORD"], env["IGNITE_CHECKIN_CODE"]?.trim(),
    cookie, cookie?.match(/(?:^|;\s*)gs_ignite=([^;]+)/)?.[1]
  ].flatMap((value) => value ? [value, encodeURIComponent(value)] : [])
  // Match whole tokens so a short login cannot rewrite ISO dates or HH:MM times.
  const tokens = [...new Set(secrets)]
    .sort((a, b) => b.length - a.length)
    .map((value) => /^\d{2}$/.test(value) ? String.raw`(?<!\d\d:)${value}(?!:\d\d\b)` : Regex.escape(value))
    .join("|")
  const pattern = new RegExp(
    String.raw`(?<![\p{L}\p{N}-])(?:${tokens})(?![\p{L}\p{N}-])|gs_ignite(?:=|%3[Dd])[^;\s]+`,
    "gu"
  )
  const redact = (text: string) => text.replace(pattern, "[REDACTED]")
  return JSON.stringify(result, function(key, value: unknown) {
    if (!Array.isArray(this) && (key === sessionCookieName || redact(key) !== key)) return undefined
    return typeof value === "string" ? redact(value) : value
  })
}

const fail = (message: string): void => {
  process.stderr.write(`ignite: ${message}\n`)
  process.exitCode = 1
}

const main = async (args: string[]): Promise<void> => {
  if (args.length === 1 && args[0] === "--help") {
    process.stdout.write(`${CLI_HELP}\n`)
    return
  }
  const call = commandCall(args)
  if (!call) return fail("Invalid arguments. Writes require --confirm. See ignite --help.")

  // Loaded here so help and rejected arguments skip the client's startup cost.
  const [Cause, Effect, Exit, { IgniteClient, SESSION_COOKIE_NAME }] = await Promise.all([
    import("effect/Cause"), import("effect/Effect"), import("effect/Exit"), import("./client.ts")
  ])
  const exit = await Effect.runPromiseExit(Effect.provide(IgniteClient.use(call), IgniteClient.layerFromEnv))
  if (Exit.isSuccess(exit)) {
    process.stdout.write(`${resultJson(exit.value, SESSION_COOKIE_NAME)}\n`)
    return
  }

  // Validation and API failures can contain raw arguments or upstream text.
  const error = Cause.findErrorOption(exit.cause)
  if (error._tag === "None") return fail("Unexpected internal error.")
  switch (error.value._tag) {
    case "IgniteConfigError":
      return fail(error.value.message.includes("IGNITE_CHECKIN_CODE")
        ? "Set IGNITE_CHECKIN_CODE in the environment."
        : error.value.message)
    case "IgniteValidationError":
      return fail("Invalid input. Check dates and IDs with ignite --help.")
    case "IgniteAuthError":
      return fail("Authentication failed. Check your credentials or refresh IGNITE_SESSION_COOKIE.")
    case "IgniteApiError":
      return fail("Ignite request failed. Verify state before retrying any write.")
  }
}

main(process.argv.slice(2)).catch(() => fail("Unexpected internal error."))
