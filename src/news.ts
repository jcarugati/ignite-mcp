export interface NewsItem {
  readonly title: string
  readonly body: string
  readonly tag: string | null
  readonly date: string | null
  readonly image: string | null
  readonly featured: boolean
}

const NAMED_ENTITIES = new Map<string, string>([
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
  ["nbsp", " "],
  ["aacute", "á"],
  ["eacute", "é"],
  ["iacute", "í"],
  ["oacute", "ó"],
  ["uacute", "ú"],
  ["ntilde", "ñ"],
  ["uuml", "ü"],
  ["Aacute", "Á"],
  ["Eacute", "É"],
  ["Iacute", "Í"],
  ["Oacute", "Ó"],
  ["Uacute", "Ú"],
  ["Ntilde", "Ñ"],
  ["Uuml", "Ü"],
  ["iquest", "¿"],
  ["iexcl", "¡"],
  ["mdash", "—"],
  ["ndash", "–"],
  ["ldquo", "“"],
  ["rdquo", "”"],
  ["lsquo", "‘"],
  ["rsquo", "’"],
  ["hellip", "…"],
  ["bull", "•"],
  ["deg", "°"],
  ["ordm", "º"],
  ["ordf", "ª"]
])

const decodeHtmlEntities = (input: string): string =>
  input.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity: string) => {
    const lower = entity.toLowerCase()
    if (lower.startsWith("#")) {
      const hex = lower[1] === "x"
      const code = Number.parseInt(lower.slice(hex ? 2 : 1), hex ? 16 : 10)
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match
    }
    return NAMED_ENTITIES.get(entity) ?? NAMED_ENTITIES.get(lower) ?? match
  })

export const stripComments = (html: string): string => html.replace(/<!--[\s\S]*?-->/g, "")

// Block ends become line breaks so neighbouring texts are not glued together.
const stripTags = (html: string): string =>
  decodeHtmlEntities(
    html
      .replace(/<br\s*\/?>|(?<!\s)\s*<li\b[^>]*>|<\/(?:p|div|ul|ol)>(?![ \t\r]*(?:\n|$))/gi, "\n")
      .replace(/<[^>]+>/g, "")
  )
    .replace(/[ \t\r]+/g, " ")
    .replace(/ *\n */g, "\n")
    .trim()

const classAttrPattern = (className: string): string =>
  `\\sclass\\s*=\\s*(?:"(?:[^"]*\\s)?${className}(?:\\s[^"]*)?"|'(?:[^']*\\s)?${className}(?:\\s[^']*)?')`

export const hasClass = (html: string, className: string): boolean =>
  new RegExp(classAttrPattern(className), "i").test(html)

// Outermost elements carrying className. Tracks nested same-name tags so children do not truncate the element.
// Browsers read <div/> as an open tag; selfClosing reads it as an empty element.
export const elementsByClass = (
  html: string,
  className: string,
  selfClosing = false
): Array<{ attrs: string; inner: string }> => {
  const found: Array<{ attrs: string; inner: string }> = []
  const openRe = new RegExp(`<([a-z0-9]+)\\b([^>]*${classAttrPattern(className)}[^>]*)>`, "gi")
  let open: RegExpExecArray | null
  while ((open = openRe.exec(html)) !== null) {
    const start = openRe.lastIndex
    let depth = 1
    for (const tag of html.slice(start).matchAll(new RegExp(`<(/?)${open[1]}\\b[^>]*>`, "gi"))) {
      if (tag[1]) depth--
      else if (!selfClosing || !tag[0].endsWith("/>")) depth++
      if (depth > 0) continue
      found.push({ attrs: open[2] ?? "", inner: html.slice(start, start + tag.index) })
      openRe.lastIndex = start + tag.index
      break
    }
  }
  return found
}

export const textByClass = (html: string, className: string, selfClosing = false): string | null =>
  stripTags(elementsByClass(html, className, selfClosing)[0]?.inner ?? "") || null

const firstTagText = (html: string, tag: string): string | null =>
  stripTags(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, "i").exec(html)?.[1] ?? "") || null

const paragraphsText = (html: string): string =>
  [...html.matchAll(/<(p|li)\b[^>]*>([\s\S]*?)<\/\1>/gi)].map((p) => stripTags(p[2] ?? "")).filter(Boolean).join("\n\n")

const extractBackgroundImage = (html: string, pageUrl: string): string | null => {
  const rawUrl = /background-image\s*:\s*url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]+))\s*\)/i
    .exec(decodeHtmlEntities(html))?.slice(1).find(Boolean)?.trim()
  if (!rawUrl) return null
  try {
    return new URL(rawUrl, pageUrl).toString()
  } catch {
    return rawUrl
  }
}

export const isLoginFormHtml = (html: string): boolean => {
  const cleaned = stripComments(html)
  return (
    /<form\b[^>]*\saction\s*=\s*(?:"[^"]*\/login(?:[/?#][^"]*)?"|'[^']*\/login(?:[/?#][^']*)?')[^>]*>/i.test(
      cleaned
    ) && !hasClass(cleaned, "ignite-page")
  )
}

const NEWS_BLOCKS = [
  { className: "news-hero", headings: ["h2", "h3"], featured: true },
  { className: "news-card", headings: ["h5", "h4"], featured: false }
] as const

// Returns null when the page is not the news page.
// shortcut: parses server-rendered .news-hero / .news-card HTML from GET /noticias;
// upgrade to JSON if Gimnasys adds a /api/noticias endpoint.
export const parseNewsHtml = (html: string, pageUrl: string): ReadonlyArray<NewsItem> | null => {
  const cleaned = stripComments(html)
  const items = NEWS_BLOCKS.flatMap(({ className, headings, featured }) =>
    elementsByClass(cleaned, className).map(({ inner }) => ({
      title: firstTagText(inner, headings[0]) ?? firstTagText(inner, headings[1]) ?? "",
      body: paragraphsText(inner),
      tag: textByClass(inner, "news-tag"),
      date: textByClass(inner, "news-date"),
      image: extractBackgroundImage(inner, pageUrl),
      featured
    }))
  ).filter(({ title, body }) => title || body)
  return items.length > 0 || hasClass(cleaned, "ignite-page") ? items : null
}
