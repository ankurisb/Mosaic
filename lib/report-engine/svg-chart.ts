// lib/report-engine/svg-chart.ts
// Server-side SVG bar charts for PDF reports: stacked or grouped, horizontal or
// vertical, with data labels on segments and totals. Pure string output, so the
// same markup renders in the browser and in headless-Chromium PDFs, with no
// client-side charting library and no network access (air-gap safe).
import type { ChartModel } from './template'

// Report palette (printed output, not app UI): distinct, colour-blind-aware hues.
export const PALETTE = ['#4E79A7', '#59A14F', '#F28E2B', '#E15759', '#76B7B2', '#EDC948', '#B07AA1', '#FF9DA7', '#9C755F', '#BAB0AC', '#2F4B7C', '#A05195']

const esc = (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

export function fmtNum(v: number, decimals: number): string {
  if (!Number.isFinite(v)) return ''
  return v.toLocaleString('en-IN', { minimumFractionDigits: decimals, maximumFractionDigits: decimals })
}

/** A tidy axis maximum (1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8 × 10^k) at or above v. */
export function niceMax(v: number): number {
  if (!(v > 0)) return 1
  const p = Math.pow(10, Math.floor(Math.log10(v)))
  for (const m of [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) if (m * p >= v - 1e-9) return m * p
  return 10 * p
}

function truncate(s: string, n: number): string { return s.length > n ? s.slice(0, n - 1) + '…' : s }

export function renderBarChart(c: ChartModel, opts: { width?: number; height?: number } = {}): string {
  const W = opts.width ?? (c.width === 'half' ? 520 : 1060)
  const nonEmpty = c.series.filter(s => s.values.some(v => v > 0))
  const series = nonEmpty.length ? nonEmpty : c.series
  if (!c.categories.length || !series.length || series.every(s => s.values.every(v => !v))) {
    return `<div class="chart-empty">No data for ${esc(c.title)} on this day.</div>`
  }
  const totals = c.categories.map((_, i) => series.reduce((a, s) => a + (s.values[i] || 0), 0))
  const peak = c.stacked ? Math.max(...totals) : Math.max(...series.flatMap(s => s.values))
  const max = niceMax(peak * 1.08)
  const legendH = 16 * Math.ceil(series.length / Math.max(1, Math.floor((W - 40) / 150)))
  const horizontal = c.orientation === 'horizontal'
  const catLabelW = horizontal ? Math.min(150, 12 + 6.2 * Math.max(...c.categories.map(x => x.length))) : 0
  const barBand = horizontal ? 34 : 0
  const H = opts.height ?? (horizontal ? Math.max(180, 50 + legendH + barBand * c.categories.length) : 320 + legendH)
  const m = horizontal ? { l: catLabelW, r: 40, t: 8, b: 36 + legendH } : { l: 54, r: 12, t: 22, b: 78 + legendH }
  const pw = W - m.l - m.r, ph = H - m.t - m.b
  const out: string[] = []
  out.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="100%" style="max-width:${W}px;font-family:Inter,Segoe UI,Helvetica,Arial,sans-serif" role="img" aria-label="${esc(c.title)}">`)
  // grid + value axis
  const ticks = 5
  // Enough decimals that every tick label differs (0.04 steps need two).
  const step = max / ticks
  const tickDec = step >= 1 ? 0 : Math.min(4, Math.ceil(-Math.log10(step) - 1e-9) + (Math.abs(step * Math.pow(10, Math.ceil(-Math.log10(step) - 1e-9)) % 1) > 1e-6 ? 1 : 0))
  for (let t = 0; t <= ticks; t++) {
    const v = (max * t) / ticks
    if (horizontal) {
      const x = m.l + (pw * t) / ticks
      out.push(`<line x1="${x}" y1="${m.t}" x2="${x}" y2="${m.t + ph}" stroke="#E5E7EB"/>`)
      out.push(`<text x="${x}" y="${m.t + ph + 14}" font-size="10" fill="#6B7280" text-anchor="middle">${fmtNum(v, tickDec)}</text>`)
    } else {
      const y = m.t + ph - (ph * t) / ticks
      out.push(`<line x1="${m.l}" y1="${y}" x2="${m.l + pw}" y2="${y}" stroke="#E5E7EB"/>`)
      out.push(`<text x="${m.l - 6}" y="${y + 3}" font-size="10" fill="#6B7280" text-anchor="end">${fmtNum(v, tickDec)}</text>`)
    }
  }
  if (c.axisLabel) {
    out.push(horizontal
      ? `<text x="${m.l + pw / 2}" y="${m.t + ph + 28}" font-size="11" fill="#374151" text-anchor="middle" font-weight="600">${esc(c.axisLabel)}</text>`
      : `<text transform="translate(12 ${m.t + ph / 2}) rotate(-90)" font-size="11" fill="#374151" text-anchor="middle" font-weight="600">${esc(c.axisLabel)}</text>`)
  }
  const n = c.categories.length
  const band = (horizontal ? ph : pw) / n
  const groupW = band * 0.68
  const k = c.stacked ? 1 : series.length
  const barW = groupW / k
  const scale = (v: number) => ((horizontal ? pw : ph) * v) / max
  // Tilt category labels when the longest would not fit its band.
  const tilt = !horizontal && Math.max(...c.categories.map(x => Math.min(26, x.length))) * 6 > band
  c.categories.forEach((cat, i) => {
    const b0 = (horizontal ? m.t : m.l) + band * i + (band - groupW) / 2
    let acc = 0
    series.forEach((s, si) => {
      const v = s.values[i] || 0
      if (v <= 0) return
      const len = scale(v)
      const off = c.stacked ? scale(acc) : 0
      const pos = c.stacked ? b0 : b0 + barW * si
      const color = PALETTE[c.series.indexOf(s) % PALETTE.length]
      const label = fmtNum(v, c.decimals)
      if (horizontal) {
        const x = m.l + off, y = pos
        out.push(`<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${len.toFixed(1)}" height="${barW.toFixed(1)}" fill="${color}"><title>${esc(cat)} · ${esc(s.name)}: ${label}</title></rect>`)
        if (len > label.length * 6 + 6) out.push(`<text x="${(x + len / 2).toFixed(1)}" y="${(y + barW / 2 + 3.5).toFixed(1)}" font-size="10" fill="#fff" text-anchor="middle" font-weight="600">${label}</text>`)
      } else {
        const x = pos, y = m.t + ph - off - len
        out.push(`<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${len.toFixed(1)}" fill="${color}"><title>${esc(cat)} · ${esc(s.name)}: ${label}</title></rect>`)
        if (len > 13 && barW > label.length * 5.6) out.push(`<text x="${(x + barW / 2).toFixed(1)}" y="${(y + len / 2 + 3.5).toFixed(1)}" font-size="10" fill="#fff" text-anchor="middle" font-weight="600">${label}</text>`)
      }
      acc += v
    })
    // total at the end of each stack (or of the tallest grouped bar)
    const tot = c.stacked ? totals[i] : Math.max(...series.map(s => s.values[i] || 0))
    if (tot > 0) {
      const tl = fmtNum(tot, c.decimals)
      out.push(horizontal
        ? `<text x="${(m.l + scale(tot) + 4).toFixed(1)}" y="${(b0 + groupW / 2 + 3.5).toFixed(1)}" font-size="10" fill="#111827" font-weight="700">${tl}</text>`
        : `<text x="${(b0 + groupW / 2).toFixed(1)}" y="${(m.t + ph - scale(tot) - 4).toFixed(1)}" font-size="10" fill="#111827" text-anchor="middle" font-weight="700">${tl}</text>`)
    }
    // category label
    if (horizontal) {
      out.push(`<text x="${m.l - 6}" y="${(b0 + groupW / 2 + 3.5).toFixed(1)}" font-size="10.5" fill="#111827" text-anchor="end">${esc(truncate(cat, 24))}</text>`)
    } else {
      const cx = b0 + groupW / 2, cy = m.t + ph + 12
      out.push(`<text transform="translate(${cx.toFixed(1)} ${cy}) rotate(${tilt ? -30 : 0})" font-size="10.5" fill="#111827" text-anchor="${tilt ? 'end' : 'middle'}">${esc(truncate(cat, tilt ? 26 : Math.max(6, Math.floor(band / 6))))}</text>`)
    }
  })
  // axis line
  out.push(horizontal
    ? `<line x1="${m.l}" y1="${m.t}" x2="${m.l}" y2="${m.t + ph}" stroke="#9CA3AF"/>`
    : `<line x1="${m.l}" y1="${m.t + ph}" x2="${m.l + pw}" y2="${m.t + ph}" stroke="#9CA3AF"/>`)
  // legend
  const perRow = Math.max(1, Math.floor((W - 40) / 150))
  series.forEach((s, i) => {
    const lx = 20 + (i % perRow) * 150, ly = H - legendH + 4 + Math.floor(i / perRow) * 16
    out.push(`<rect x="${lx}" y="${ly}" width="10" height="10" fill="${PALETTE[c.series.indexOf(s) % PALETTE.length]}"/><text x="${lx + 14}" y="${ly + 9}" font-size="10.5" fill="#374151">${esc(truncate(s.name, 22))}</text>`)
  })
  out.push('</svg>')
  return out.join('')
}
