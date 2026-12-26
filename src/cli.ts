#!/usr/bin/env node
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Regex from "effect/RegExp"
import { IgniteClient, type IgniteClientError, SESSION_COOKIE_NAME } from "./client.ts"
import { CLI_HELP } from "./cli-help.ts"

const commandEffect = (
  [command, ...args]: string[]
): Effect.Effect<unknown, IgniteClientError, IgniteClient> | undefined => {
  if (args.length === 0) {
    switch (command) {
      case "list_my_bookings": return IgniteClient.use((c) => c.listMyBookings)
      case "get_makeup_credits": return IgniteClient.use((c) => c.getMakeupCredits)
      case "get_payment_summary": return IgniteClient.use((c) => c.getPaymentSummary)
      case "list_notifications": return IgniteClient.use((c) => c.listNotifications)
      case "list_news": return IgniteClient.use((c) => c.listNews)
    }
  }

  const [first, second, third] = args
  if (command === "get_availability" && args.length === 2 && first && second) {
    return IgniteClient.use((c) => c.getAvailability(first, second))
  }
  if (command === "list_schedule" && args.length === 1 && first) {
    return IgniteClient.use((c) => c.listSchedule(first))
  }
  if (command === "check_in" && args.length === 1 && first === "--confirm") {
    return IgniteClient.use((c) => c.checkIn())
  }
  if (args.length !== 3 || third !== "--confirm" || !second || !/^[1-9]\d*$/.test(second)) return
  const id = Number(second)
  if (command === "book_slot" && first === "--slot-id") return IgniteClient.use((c) => c.bookSlot(id))
  if (command === "cancel_booking" && first === "--booking-id") return IgniteClient.use((c) => c.cancelBooking(id))
}

// Even a completed request can include upstream text, e.g. an ambiguous POST.
const resultJson = (result: unknown): string => {
  const env = process.env
  const cookie = env["IGNITE_SESSION_COOKIE"]
  const secrets = [
    env["IGNITE_USERNAME"], env["IGNITE_PASSWORD"], env["IGNITE_CHECKIN_CODE"]?.trim(),
    cookie, cookie?.match(/(?:^|;\s*)gs_ignite=([^;]+)/)?.[1]
  ].flatMap((value) => value ? [value, encodeURIComponent(value)] : [])
  // Match whole tokens so a short login cannot rewrite dates or times.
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
    if (!Array.isArray(this) && (key === SESSION_COOKIE_NAME || redact(key) !== key)) return undefined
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
  const effect = commandEffect(args)
  if (!effect) return fail("Invalid arguments. Writes require --confirm. See ignite --help.")

  const exit = await Effect.runPromiseExit(Effect.provide(effect, IgniteClient.layerFromEnv))
  if (Exit.isSuccess(exit)) {
    process.stdout.write(`${resultJson(exit.value)}\n`)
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
