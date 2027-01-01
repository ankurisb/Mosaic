// Initials for a connector without a logo file: "IBM Maximo" → "MA" (vendor prefixes skipped).
export function initialsOf(name: string): string {
  const words = name.replace(/[^A-Za-z0-9 ]/g, ' ').split(/\s+/).filter(Boolean)
  const skip = new Set(['ibm', 'ptc', 'microsoft', 'the'])
  const main = words.filter(w => !skip.has(w.toLowerCase()))
  const src = main.length ? main : words
  return (src.length > 1 ? src[0][0] + src[1][0] : (src[0] || '?').slice(0, 2)).toUpperCase()
}
