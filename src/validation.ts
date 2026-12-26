import * as Schema from "effect/Schema"

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/

export const isValidIsoDate = (value: string): boolean => {
  const match = ISO_DATE_RE.exec(value)
  if (match === null) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const date = new Date(Date.UTC(year, month - 1, day))
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  )
}

export const IsoDateSchema = Schema.String.check(
  Schema.makeFilter((value) =>
    isValidIsoDate(value) ? undefined : "Expected a valid calendar date in YYYY-MM-DD format"
  )
)

export const DateRangeSchema = Schema.Struct({
  start: IsoDateSchema,
  end: IsoDateSchema
}).check(
  Schema.makeFilter(({ start, end }) =>
    end >= start ? undefined : { path: ["end"], issue: "end must be on or after start" }
  )
)

export const PositiveIntSchema = Schema.Int.check(Schema.isGreaterThan(0))

export const NonEmptyCodeSchema = Schema.String.check(
  Schema.makeFilter((value) =>
    value.trim().length > 0 ? undefined : "code must be a non-empty string"
  )
)

export const decodeIsoDate = Schema.decodeUnknownEffect(IsoDateSchema)
export const decodeDateRange = Schema.decodeUnknownEffect(DateRangeSchema)
export const decodePositiveInt = Schema.decodeUnknownEffect(PositiveIntSchema)
export const decodeNonEmptyCode = Schema.decodeUnknownEffect(NonEmptyCodeSchema)
