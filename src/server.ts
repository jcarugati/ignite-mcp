import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js"
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import { z } from "zod"
import { IgniteClient, type IgniteClientError } from "./client.ts"
import { scope } from "./links.ts"
import { isValidIsoDate } from "./validation.ts"

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true
} as const

const WRITE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true
} as const

const isoDateField = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Expected date in YYYY-MM-DD format")
  .refine(isValidIsoDate, "Expected a valid calendar date in YYYY-MM-DD format")

const availabilityInputSchema = z
  .object({
    start: isoDateField.describe("First day of the range (YYYY-MM-DD, America/Argentina/Buenos_Aires)."),
    end: isoDateField.describe("Last day of the range (YYYY-MM-DD, must be >= start).")
  })
  .refine(({ start, end }) => end >= start, {
    message: "end must be on or after start",
    path: ["end"]
  })

const scheduleInputSchema = z.object({
  date: isoDateField.describe("Day to inspect (YYYY-MM-DD, America/Argentina/Buenos_Aires).")
})

const bookSlotInputSchema = z.object({
  idTurnoDisponibilidad: z
    .number()
    .int()
    .positive()
    .describe("Slot ID from list_schedule (positive integer).")
})

const cancelBookingInputSchema = z.object({
  idReservaTurno: z
    .number()
    .int()
    .positive()
    .describe("Booking ID from list_my_bookings, NOT the slot ID from list_schedule (positive integer).")
})

const checkInInputSchema = z.object({
  code: z
    .string()
    .trim()
    .min(1, "code must be a non-empty string when provided")
    .optional()
    .describe(
      "Optional gym entrance QR check-in code. If omitted, uses the server's IGNITE_CHECKIN_CODE environment variable."
    )
})

export type IgniteEffectRunner = <A>(
  effect: Effect.Effect<A, IgniteClientError, IgniteClient>
) => Promise<Exit.Exit<A, IgniteClientError>>

const runTool = async (
  runEffect: IgniteEffectRunner,
  effect: Effect.Effect<unknown, IgniteClientError, IgniteClient>
): Promise<CallToolResult> => {
  const exit = await runEffect(effect)
  if (Exit.isSuccess(exit)) {
    return {
      content: [{ type: "text", text: JSON.stringify(exit.value) }]
    }
  }
  const failure = Cause.findErrorOption(exit.cause)
  const message = failure._tag === "Some"
    ? failure.value.message
    : "Unexpected internal error while querying Ignite."
  return {
    isError: true,
    content: [{ type: "text", text: message }]
  }
}

export type ToolMode = "private" | "member" | "memberWithCheckIn"

export const createIgniteMcpServer = (runEffect: IgniteEffectRunner, mode: ToolMode = "private"): McpServer => {
  const linked = mode !== "private"
  const auth = linked ? { _meta: { securitySchemes: [{ type: "oauth2", scopes: [scope] }] } } : {}
  const read = { annotations: READ_ONLY_ANNOTATIONS, ...auth }
  const write = { annotations: WRITE_ANNOTATIONS, ...auth }
  const server = new McpServer({
    name: "ignite-mcp",
    version: "0.1.0"
  })

  server.registerTool(
    "list_my_bookings",
    {
      description:
        "List upcoming booked classes for the authenticated Ignite Barbell student. Dates and times have no zone and use America/Argentina/Buenos_Aires.",
      ...read
    },
    () => runTool(runEffect, IgniteClient.use((client) => client.listMyBookings))
  )

  server.registerTool(
    "get_availability",
    {
      description:
        "Check daily class slot availability across a YYYY-MM-DD date range (America/Argentina/Buenos_Aires).",
      inputSchema: availabilityInputSchema,
      ...read
    },
    ({ start, end }) => runTool(runEffect, IgniteClient.use((client) => client.getAvailability(start, end)))
  )

  server.registerTool(
    "list_schedule",
    {
      description:
        "List class time slots and remaining spots for a single YYYY-MM-DD date (America/Argentina/Buenos_Aires).",
      inputSchema: scheduleInputSchema,
      ...read
    },
    ({ date }) => runTool(runEffect, IgniteClient.use((client) => client.listSchedule(date)))
  )

  server.registerTool(
    "get_makeup_credits",
    {
      description:
        "Check available make-up class credits (turnos a favor) and their expiration date (America/Argentina/Buenos_Aires).",
      ...read
    },
    () => runTool(runEffect, IgniteClient.use((client) => client.getMakeupCredits))
  )

  server.registerTool(
    "get_payment_summary",
    {
      description:
        "Read the pending payment summary without initiating any payment.",
      ...read
    },
    () => runTool(runEffect, IgniteClient.use((client) => client.getPaymentSummary))
  )

  server.registerTool(
    "list_notifications",
    {
      description:
        "List account notifications and announcements (GET /api/notificaciones), including unread count (noLeidas) and items. Timestamps (fecha_creacion) are UTC.",
      ...read
    },
    () => runTool(runEffect, IgniteClient.use((client) => client.listNotifications))
  )

  server.registerTool(
    "list_news",
    {
      description:
        "Read gym news and announcements parsed from the server-rendered /noticias page (title, body, tag, date, image, featured).",
      ...read
    },
    () => runTool(runEffect, IgniteClient.use((client) => client.listNews))
  )

  const confirmation = z.literal(true).describe("Only after the user explicitly authorizes this exact action.")
  server.registerTool(
    "book_slot",
    {
      description:
        "Book an available class slot (POST /api/reservar). Changes a real booking and requires explicit user authorization for that exact slot. Pass idTurnoDisponibilidad from list_schedule. Confirms state via GET /api/mis-turnos and never auto-retries after timeout or ambiguous responses.",
      inputSchema: linked ? bookSlotInputSchema.extend({ confirm: confirmation }) : bookSlotInputSchema,
      ...write
    },
    ({ idTurnoDisponibilidad }) =>
      runTool(runEffect, IgniteClient.use((client) => client.bookSlot(idTurnoDisponibilidad)))
  )

  server.registerTool(
    "cancel_booking",
    {
      description:
        "Cancel an existing booked class (POST /api/cancelar). Changes a real booking and requires explicit user authorization for that exact booking. Pass idReservaTurno from list_my_bookings (NOT the slot ID from list_schedule). Confirms state via GET /api/mis-turnos and never auto-retries after timeout or ambiguous responses.",
      inputSchema: linked ? cancelBookingInputSchema.extend({ confirm: confirmation }) : cancelBookingInputSchema,
      ...write
    },
    ({ idReservaTurno }) =>
      runTool(runEffect, IgniteClient.use((client) => client.cancelBooking(idReservaTurno)))
  )

  if (mode === "memberWithCheckIn") {
    server.registerTool("check_in", {
      description: "Record real gym attendance only after an explicit request to check in. Never ask for a code or retry automatically.",
      inputSchema: z.strictObject({ confirm: confirmation }),
      ...write
    }, () => runTool(runEffect, IgniteClient.use(client => client.checkIn())))
  }
  if (linked) return server

  server.registerTool(
    "check_in",
    {
      description:
        "Record real gym attendance check-in (GET /ingreso?c=<code>). Mutates real gym attendance and must ONLY be called when the user explicitly asks to check in. Pass an optional QR code or omit it to use the server's IGNITE_CHECKIN_CODE environment variable. Never logs or echoes the code and never retries after timeout or non-auth errors.",
      inputSchema: checkInInputSchema,
      ...write
    },
    ({ code }) => runTool(runEffect, IgniteClient.use((client) => client.checkIn(code)))
  )

  return server
}
