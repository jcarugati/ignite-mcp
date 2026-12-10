import { classAttrPattern, stripTags } from "./news.ts"

export type CheckInStatus = "ok" | "aviso" | "rechazado" | "unknown"

export interface CheckInResult {
  readonly status: CheckInStatus
  readonly ok: boolean
  readonly title: string
  readonly detail: string
  readonly studentName?: string
  readonly plan?: string
}

const extractClassList = (attrs: string): ReadonlySet<string> => {
  const match = /\sclass\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs)
  const raw = match?.[1] ?? match?.[2] ?? ""
  return new Set(
    raw
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter((token) => token.length > 0)
  )
}

const extractFirstElementByClass = (
  html: string,
  targetClass: string
): { readonly classList: ReadonlySet<string>; readonly innerHtml: string } | null => {
  const openRe = new RegExp(`<([a-z0-9]+)\\b([^>]*${classAttrPattern(targetClass)}[^>]*)>`, "i")
  const openMatch = openRe.exec(html)
  if (openMatch === null || openMatch[1] === undefined || openMatch[2] === undefined) return null

  const tag = openMatch[1]
  const contentStart = openMatch.index + openMatch[0].length
  const tagRe = new RegExp(`<(\\/?)${tag}\\b[^>]*>`, "gi")
  tagRe.lastIndex = contentStart

  let depth = 1
  let tagMatch: RegExpExecArray | null
  while ((tagMatch = tagRe.exec(html)) !== null) {
    if (tagMatch[1] === "/") {
      depth--
      if (depth === 0) {
        return {
          classList: extractClassList(openMatch[2]),
          innerHtml: html.slice(contentStart, tagMatch.index)
        }
      }
    } else if (!tagMatch[0].endsWith("/>")) {
      depth++
    }
  }
  return null
}

const extractTextByClass = (html: string, targetClass: string): string | null => {
  const element = extractFirstElementByClass(html, targetClass)
  if (element === null) return null
  const text = stripTags(element.innerHtml)
  return text.length > 0 ? text : null
}

const parseCheckInStatus = (classList: ReadonlySet<string>): CheckInStatus => {
  if (classList.has("rechazado")) return "rechazado"
  if (classList.has("aviso")) return "aviso"
  if (classList.has("ok")) return "ok"
  return "unknown"
}

// shortcut: parses server-rendered .g-ingreso HTML card from GET /ingreso;
// upgrade to JSON if Gimnasys adds a check-in JSON endpoint.
export const parseCheckInHtml = (html: string): CheckInResult | null => {
  const cleaned = html.replace(/<!--[\s\S]*?-->/g, "")
  const card = extractFirstElementByClass(cleaned, "g-ingreso")
  if (card === null) return null

  const status = parseCheckInStatus(card.classList)
  const title = extractTextByClass(card.innerHtml, "g-ingreso-titulo") ?? ""
  const detail = extractTextByClass(card.innerHtml, "g-ingreso-detalle") ?? ""
  const studentName = extractTextByClass(card.innerHtml, "g-ingreso-nombre")
  const plan = extractTextByClass(card.innerHtml, "g-ingreso-plan")

  return {
    status,
    ok: status === "ok",
    title,
    detail,
    ...(studentName !== null ? { studentName } : {}),
    ...(plan !== null ? { plan } : {})
  }
}
