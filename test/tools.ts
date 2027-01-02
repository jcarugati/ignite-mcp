// Public MCP contract, shared by transport, discovery and documentation tests.
export const READ_TOOLS = [
  "get_availability", "get_makeup_credits", "get_payment_summary", "list_my_bookings",
  "list_news", "list_notifications", "list_schedule"
]
export const WRITE_TOOLS = ["book_slot", "cancel_booking", "check_in"]
export const ALL_TOOLS = [...WRITE_TOOLS, ...READ_TOOLS].sort()
