// lib/json-col.ts
// Read a JSON column the same way on both databases. The SQLite layer (lib/db.ts)
// auto-parses TEXT values that look like JSON into objects; Postgres returns the
// text. Code that did JSON.parse(String(value)) therefore broke on SQLite only:
// String() of an object is "[object Object]", the parse throws, and the fallback
// silently wins (this is how scheduled report emails lost every recipient).
export function jsonCol<T>(value: unknown, fallback: T): T {
  if (value === null || value === undefined || value === '') return fallback
  if (typeof value === 'object') return value as T
  try { return JSON.parse(String(value)) as T } catch { return fallback }
}
