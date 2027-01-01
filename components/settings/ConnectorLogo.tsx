'use client'
// A connector's vendor logo, self-hosted (Mosaic can run air-gapped: no CDN or vendor URLs).
// Looks for public/connectors/logos/<id>.svg, then .png; until one is added it shows the
// connector's initials. Logos sit on a light tile in both themes (--logo-tile), because most
// vendor marks are drawn for light backgrounds.
import { useState } from 'react'
import { initialsOf } from '@/lib/connector-initials'

const EXTS = ['svg', 'png'] as const


export default function ConnectorLogo({ id, name, size = 36 }: { id: string; name: string; size?: number }) {
  const [i, setI] = useState(0)
  const tile: React.CSSProperties = {
    width: size, height: size, flex: 'none', borderRadius: 'var(--radius-sm)',
    background: 'var(--logo-tile)', border: '1px solid var(--logo-tile-border)',
    display: 'inline-flex', alignItems: 'center', justifyContent: 'center', overflow: 'hidden',
  }
  if (i >= EXTS.length) {
    return (
      <span aria-hidden style={{ ...tile, background: 'var(--surface2)', border: '1px solid var(--border)', color: 'var(--text2)', fontSize: Math.round(size * 0.36), fontWeight: 600, letterSpacing: '.02em' }}>
        {initialsOf(name)}
      </span>
    )
  }
  return (
    <span style={tile}>
      {/* eslint-disable-next-line @next/next/no-img-element -- static self-hosted asset, no optimisation needed */}
      <img src={`/connectors/logos/${id}.${EXTS[i]}`} alt={`${name} logo`} onError={() => setI(n => n + 1)}
        style={{ maxWidth: '78%', maxHeight: '78%', objectFit: 'contain', display: 'block' }} />
    </span>
  )
}
