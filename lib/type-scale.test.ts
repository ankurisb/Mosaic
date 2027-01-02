// Every font size in the UI comes from the type scale (--fs-* in app/globals.css), so the same kind of text
// is the same size everywhere and phones step up together. Literal sizes are allowed only where CSS variables
// can't work: SVG presentation attributes / recharts tick objects (lines that set a fill) and the few logo-drawing
// cases listed here.
import { it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
const ALLOW = [/svc\.label\.startsWith\('SAP'\)/, /Math\.round\(/]
function walk(d: string, out: string[] = []) { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p, out); else if (p.endsWith('.tsx') && !p.endsWith('.test.tsx')) out.push(p) } return out }
it('components use the type scale, not literal font sizes', () => {
  const bad: string[] = []
  for (const f of [...walk('components'), ...walk('app')]) {
    fs.readFileSync(f, 'utf8').split('\n').forEach((line, i) => {
      if (/fill[:=]/.test(line) || ALLOW.some(r => r.test(line))) return
      if (/fontSize:\s*(isMobile\s*\?\s*)?[0-9]/.test(line) || /font-size:\s*[0-9.]+px/.test(line)) bad.push(`${f}:${i + 1}`)
    })
  }
  expect(bad).toEqual([])
})
it('the scale is defined for desktop and phones', () => {
  const css = fs.readFileSync('app/globals.css', 'utf8')
  for (const t of ['2xs', 'xs', 'sm', 'md', 'lg', 'xl', '2xl', '3xl', '4xl']) expect(css.match(new RegExp(`--fs-${t}:`, 'g'))?.length).toBe(2)
})
