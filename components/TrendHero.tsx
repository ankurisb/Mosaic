'use client'
// components/TrendHero.tsx
// ---------------------------------------------------------------------------
// New-chat hero animation: several process trends draw themselves inside a
// normal-operating band; one series per cycle drifts out of band and an anomaly
// marker flags it. Every cycle generates fresh random series (different shapes,
// which line misbehaves, where), so it never loops visibly.
//
// Pure SVG + CSS — no GIF/asset fetch (air-gap safe). Colours from tokens only.
// Honours prefers-reduced-motion (static frame, no redraw loop).
// ---------------------------------------------------------------------------

import { useEffect, useMemo, useState } from 'react'

const W = 240, H = 120, BAND_TOP = 40, BAND_BOT = 78, N = 9
const SERIES = [
  { stroke: 'var(--text)', width: 2.2 },
  { stroke: 'var(--text3)', width: 1.6 },
  { stroke: 'var(--border2)', width: 1.4 },
]
const CYCLE_MS = 4200

function rand(seed: number) { // small deterministic PRNG (mulberry32)
  let t = seed >>> 0
  return () => { t += 0x6d2b79f5; let r = Math.imul(t ^ (t >>> 15), 1 | t); r ^= r + Math.imul(r ^ (r >>> 7), 61 | r); return ((r ^ (r >>> 14)) >>> 0) / 4294967296 }
}

/** Catmull-Rom → cubic Bézier for a smooth path through the points. */
function smooth(pts: Array<[number, number]>): string {
  let d = `M${pts[0][0].toFixed(1)} ${pts[0][1].toFixed(1)}`
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i - 1] || pts[i], p1 = pts[i], p2 = pts[i + 1], p3 = pts[i + 2] || p2
    const c1x = p1[0] + (p2[0] - p0[0]) / 6, c1y = p1[1] + (p2[1] - p0[1]) / 6
    const c2x = p2[0] - (p3[0] - p1[0]) / 6, c2y = p2[1] - (p3[1] - p1[1]) / 6
    d += ` C${c1x.toFixed(1)} ${c1y.toFixed(1)},${c2x.toFixed(1)} ${c2y.toFixed(1)},${p2[0].toFixed(1)} ${p2[1].toFixed(1)}`
  }
  return d
}

function buildCycle(seed: number) {
  const r = rand(seed)
  const bad = Math.floor(r() * SERIES.length)          // which series goes out of band
  const at = 4 + Math.floor(r() * (N - 5))              // where it happens
  const up = r() < 0.5                                   // spike up or dip down
  let marker: [number, number] = [0, 0]
  const paths = SERIES.map((_, si) => {
    const mid = BAND_TOP + (BAND_BOT - BAND_TOP) * (0.3 + 0.4 * r())
    const pts: Array<[number, number]> = []
    for (let i = 0; i < N; i++) {
      const x = 6 + (i * (W - 12)) / (N - 1)
      let y = mid + (r() - 0.5) * 22
      y = Math.max(BAND_TOP + 3, Math.min(BAND_BOT - 3, y))
      if (si === bad && i === at) { y = up ? BAND_TOP - 16 - r() * 14 : BAND_BOT + 16 + r() * 14; marker = [x, y] }
      pts.push([x, y])
    }
    return smooth(pts)
  })
  return { paths, marker, bad }
}

export default function TrendHero() {
  const [cycle, setCycle] = useState(() => Math.floor(Math.random() * 1e6))
  const [still, setStill] = useState(false)
  useEffect(() => {
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)')
    setStill(mq.matches)
    if (mq.matches) return
    const t = setInterval(() => setCycle(c => c + 1), CYCLE_MS)
    return () => clearInterval(t)
  }, [])
  const { paths, marker, bad } = useMemo(() => buildCycle(cycle), [cycle])

  return (
    <svg viewBox={`0 0 ${W} ${H}`} width={W} height={H} aria-hidden="true" style={{ maxWidth: '100%', height: 'auto', display: 'block', margin: '0 auto' }}>
      <style>{`
        .th-line{fill:none;stroke-linecap:round;stroke-dasharray:520;stroke-dashoffset:520;animation:th-draw ${CYCLE_MS}ms cubic-bezier(.4,.1,.3,1) forwards}
        .th-dot{opacity:0;animation:th-blip ${CYCLE_MS}ms ease-out forwards}
        .th-halo{opacity:0;transform-box:fill-box;transform-origin:center;animation:th-halo ${CYCLE_MS}ms ease-out forwards}
        @keyframes th-draw{0%{stroke-dashoffset:520;opacity:1}62%{stroke-dashoffset:0;opacity:1}88%{stroke-dashoffset:0;opacity:1}100%{stroke-dashoffset:0;opacity:0}}
        @keyframes th-blip{0%,52%{opacity:0}60%,88%{opacity:1}100%{opacity:0}}
        @keyframes th-halo{0%,55%{opacity:0;transform:scale(.4)}66%{opacity:.35;transform:scale(1.6)}80%,100%{opacity:0;transform:scale(2.2)}}
        @media (prefers-reduced-motion: reduce){.th-line{animation:none;stroke-dashoffset:0}.th-dot{animation:none;opacity:1}.th-halo{display:none}}
      `}</style>
      {/* normal operating band + limits */}
      <rect x="0" y={BAND_TOP} width={W} height={BAND_BOT - BAND_TOP} rx="6" fill="var(--bg3)" />
      <line x1="0" x2={W} y1={BAND_TOP} y2={BAND_TOP} stroke="var(--border)" strokeDasharray="3 4" />
      <line x1="0" x2={W} y1={BAND_BOT} y2={BAND_BOT} stroke="var(--border)" strokeDasharray="3 4" />
      <g key={cycle}>
        {paths.map((d, i) => (
          <path key={i} d={d} className="th-line" stroke={i === bad ? 'var(--text)' : SERIES[i].stroke} strokeWidth={SERIES[i].width}
            style={still ? undefined : { animationDelay: `${i * 140}ms` }} />
        ))}
        <circle className="th-halo" cx={marker[0]} cy={marker[1]} r="6" fill="var(--red)" />
        <circle className="th-dot" cx={marker[0]} cy={marker[1]} r="4.5" fill="var(--red)" stroke="var(--surface)" strokeWidth="1.5" />
      </g>
    </svg>
  )
}
