import { elementsByClass, hasClass, stripComments, textByClass } from "./news.ts"

type CheckInStatus = "ok" | "aviso" | "rechazado" | "unknown"

export interface CheckInResult {
  readonly status: CheckInStatus
  readonly ok: boolean
  readonly title: string
  readonly detail: string
  readonly studentName?: string
  readonly plan?: string
}

// shortcut: parses server-rendered .g-ingreso HTML card from GET /ingreso;
// upgrade to JSON if Gimnasys adds a check-in JSON endpoint.
export const parseCheckInHtml = (html: string): CheckInResult | null => {
  const card = elementsByClass(stripComments(html), "g-ingreso", true)[0]
  if (card === undefined) return null
  const text = (className: string) => textByClass(card.inner, className, true)

  const status = (["rechazado", "aviso", "ok"] as const).find((name) => hasClass(card.attrs, name)) ?? "unknown"
  const title = text("g-ingreso-titulo") ?? ""
  const detail = text("g-ingreso-detalle") ?? ""
  const studentName = text("g-ingreso-nombre")
  const plan = text("g-ingreso-plan")

  return {
    status,
    ok: status === "ok",
    title,
    detail,
    ...(studentName !== null ? { studentName } : {}),
    ...(plan !== null ? { plan } : {})
  }
}
