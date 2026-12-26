export const isValidIsoDate = (value: string): boolean => {
  const date = new Date(`${value}T00:00:00Z`)
  return /^(?!00)\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value)
}
