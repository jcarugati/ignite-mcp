export const CLI_HELP = `Usage: ignite COMMAND [arguments]
       ignite --help

Reads (YYYY-MM-DD in America/Argentina/Buenos_Aires, END >= START)
  list_my_bookings
  get_availability START END
  list_schedule DATE
  get_makeup_credits
  get_payment_summary
  list_notifications
  list_news

Writes change real bookings or attendance. Only use --confirm after
explicit user authorization for that exact action. Never retry blindly.
  book_slot --slot-id ID --confirm          (ID from list_schedule)
  cancel_booking --booking-id ID --confirm  (ID from list_my_bookings)
  check_in --confirm                        (requires IGNITE_CHECKIN_CODE)

Use positive decimal IDs. Supply secrets only through the environment.
Set IGNITE_USERNAME and IGNITE_PASSWORD or IGNITE_SESSION_COOKIE (gs_ignite=<value>).

Exit 0 prints one JSON result to stdout. Check confirmed and ambiguous
for bookings, and ok and status for check-in. Errors go to stderr and exit 1.`
