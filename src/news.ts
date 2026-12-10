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
  ["iexcl", "¡"]
])

const decodeHtmlEntities = (input: string): string =>
  input.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity: string) => {
    const lower = entity.toLowerCase()
    if (lower.startsWith("#x")) {
      const code = Number.parseInt(lower.slice(2), 16)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match
    }
    if (lower.startsWith("#")) {
      const code = Number.parseInt(lower.slice(1), 10)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match
    }
    return NAMED_ENTITIES.get(entity) ?? NAMED_ENTITIES.get(lower) ?? match
  })

export const stripTags = (html: string): string =>
  decodeHtmlEntities(
    html
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<[^>]+>/g, "")
  )
    .replace(/[ \t\r]+/g, " ")
    .replace(/ *\n */g, "\n")
    .trim()

export const classAttrPattern = (className: string): string =>
  `\\sclass\\s*=\\s*(?:"(?:[^"]*\\s)?${className}(?:\\s[^"]*)?"|'(?:[^']*\\s)?${className}(?:\\s[^']*)?')`

// Extract inner HTML of every <div> whose class attribute contains targetClass,
// tracking nested <div> tags so child containers do not truncate the block.
const extractDivBlocksByClass = (html: string, targetClass: string): ReadonlyArray<string> => {
  const blocks: Array<string> = []
  const openRe = new RegExp(`<div\\b[^>]*${classAttrPattern(targetClass)}[^>]*>`, "gi")
  const tagRe = /<\/?div\b[^>]*>/gi

  let openMatch: RegExpExecArray | null
  while ((openMatch = openRe.exec(html)) !== null) {
    const contentStart = openMatch.index + openMatch[0].length
    tagRe.lastIndex = contentStart
    let depth = 1
    let tagMatch: RegExpExecArray | null
    while ((tagMatch = tagRe.exec(html)) !== null) {
      if (tagMatch[0].startsWith("</")) {
        depth--
        if (depth === 0) {
          blocks.push(html.slice(contentStart, tagMatch.index))
          openRe.lastIndex = tagRe.lastIndex
          break
        }
      } else {
        depth++
      }
    }
  }
  return blocks
}

const extractFirstTagText = (html: string, tag: string): string | null => {
  const re = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i")
  const match = re.exec(html)
  if (match === null || match[1] === undefined) return null
  const text = stripTags(match[1])
  return text.length > 0 ? text : null
}

const extractParagraphsText = (html: string): string => {
  const parts: Array<string> = []
  const re = /<p\b[^>]*>([\s\S]*?)<\/p>/gi
  let match: RegExpExecArray | null
  while ((match = re.exec(html)) !== null) {
    if (match[1] !== undefined) {
      const text = stripTags(match[1])
      if (text.length > 0) parts.push(text)
    }
  }
  return parts.join("\n\n")
}

const extractElementByClassText = (html: string, className: string): string | null => {
  const re = new RegExp(
    `<([a-z0-9]+)\\b[^>]*${classAttrPattern(className)}[^>]*>([\\s\\S]*?)<\\/\\1>`,
    "i"
  )
  const match = re.exec(html)
  if (match === null || match[2] === undefined) return null
  const text = stripTags(match[2])
  return text.length > 0 ? text : null
}

const extractBackgroundImage = (html: string, pageUrl?: string): string | null => {
  const match = /background-image\s*:\s*url\(\s*([^)]+)\s*\)/i.exec(html)
  if (match === null || match[1] === undefined) return null
  let rawUrl = decodeHtmlEntities(match[1].trim())
  const quoted = /^(['"])([\s\S]*)\1$/.exec(rawUrl)
  if (quoted !== null && quoted[2] !== undefined) {
    rawUrl = quoted[2].trim()
  }
  if (rawUrl.length === 0) return null
  if (pageUrl === undefined) return rawUrl
  try {
    return new URL(rawUrl, pageUrl).toString()
  } catch {
    return rawUrl
  }
}

const IGNITE_PAGE_CLASS_RE = new RegExp(classAttrPattern("ignite-page"), "i")

export const isLoginFormHtml = (html: string): boolean => {
  const cleaned = html.replace(/<!--[\s\S]*?-->/g, "")
  return (
    /<form\b[^>]*\saction\s*=\s*(?:"[^"]*\/login(?:[/?#][^"]*)?"|'[^']*\/login(?:[/?#][^']*)?')[^>]*>/i.test(
      cleaned
    ) && !IGNITE_PAGE_CLASS_RE.test(cleaned)
  )
}

// shortcut: parses server-rendered .news-hero / .news-card HTML from GET /noticias;
// upgrade to JSON if Gimnasys adds a /api/noticias endpoint.
export const parseNewsHtml = (html: string, pageUrl?: string): ReadonlyArray<NewsItem> => {
  const items: Array<NewsItem> = []

  for (const block of extractDivBlocksByClass(html, "news-hero")) {
    const title = extractFirstTagText(block, "h2") ?? extractFirstTagText(block, "h3") ?? ""
    const body = extractParagraphsText(block)
    if (title.length === 0 && body.length === 0) continue
    items.push({
      title,
      body,
      tag: extractElementByClassText(block, "news-tag"),
      date: extractElementByClassText(block, "news-date"),
      image: extractBackgroundImage(block, pageUrl),
      featured: true
    })
  }

  for (const block of extractDivBlocksByClass(html, "news-card")) {
    const title = extractFirstTagText(block, "h5") ?? extractFirstTagText(block, "h4") ?? ""
    const body = extractParagraphsText(block)
    if (title.length === 0 && body.length === 0) continue
    items.push({
      title,
      body,
      tag: extractElementByClassText(block, "news-tag"),
      date: extractElementByClassText(block, "news-date"),
      image: extractBackgroundImage(block, pageUrl),
      featured: false
    })
  }

  return items
}
