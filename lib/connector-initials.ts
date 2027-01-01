// Initials for a connector without a logo file: "IBM Maximo" → "MA", "AVEVA PI System" → "PI" (vendor names skipped;
// a short acronym such as PI or OPC is used as it is).
export function initialsOf(name: string): string {
  const words = name.replace(/[^A-Za-z0-9 ]/g, ' ').split(/\s+/).filter(Boolean)
  const skip = new Set(['ibm', 'ptc', 'microsoft', 'aveva', 'inductive', 'automation', 'the'])
  const main = words.filter(w => !skip.has(w.toLowerCase()))
  const src = main.length ? main : words
  if (/^[A-Z0-9]{2,3}$/.test(src[0] || '')) return src[0]
  return (src.length > 1 ? src[0][0] + src[1][0] : (src[0] || '?').slice(0, 2)).toUpperCase()
}
