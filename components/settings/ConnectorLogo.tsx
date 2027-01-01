'use client'
// A connector's vendor logo, self-hosted (Mosaic can run air-gapped: no CDN or vendor URLs).
// public/connectors/logos/<id>.png is the light-theme logo; <id>-dark.png the same logo for dark backgrounds
// (dark lettering turned light, brand colours kept). The theme picks one by CSS, so switching themes needs no
// reload. Without a logo file the tile shows the connector's initials.
import { useState } from 'react'
import { initialsOf } from '@/lib/connector-initials'

export default function ConnectorLogo({ id, name, height = 28, slot }: { id: string; name: string; height?: number; slot?: number }) {
  // slot: a fixed width for the logo area, so titles next to logos of different widths line up.
  const [missing, setMissing] = useState(false)
  const [darkMissing, setDarkMissing] = useState(false)
  if (missing) {
    const tile = (
      <span aria-hidden style={{ width: height + 8, height: height + 8, flex: 'none', borderRadius: 'var(--radius-sm)', background: 'var(--surface2)', border: '1px solid var(--border)', color: 'var(--text2)', fontSize: Math.round(height * 0.42), fontWeight: 600, letterSpacing: '.02em', display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}>
        {initialsOf(name)}
      </span>
    )
    return slot ? <span style={{ width: slot, flex: 'none', display: 'inline-flex', alignItems: 'center' }}>{tile}</span> : tile
  }
  const maxW = slot ?? height * 4.2
  const img: React.CSSProperties = { maxHeight: height, maxWidth: maxW, width: 'auto', height: 'auto', objectFit: 'contain', display: 'block' }
  return (
    <span className="cnl" style={{ flex: 'none', display: 'inline-flex', alignItems: 'center', minHeight: height, ...(slot ? { width: slot } : {}) }}>
      {/* eslint-disable-next-line @next/next/no-img-element -- static self-hosted asset */}
      <img className={darkMissing ? '' : 'cnl-light'} src={`/connectors/logos/${id}.png`} alt={`${name} logo`} style={img} onError={() => setMissing(true)} />
      {!darkMissing && (
        // eslint-disable-next-line @next/next/no-img-element -- static self-hosted asset
        <img className="cnl-dark" src={`/connectors/logos/${id}-dark.png`} alt="" aria-hidden style={img} onError={() => setDarkMissing(true)} />
      )}
      <style>{`.cnl-dark{display:none!important}[data-theme="dark"] .cnl-light{display:none!important}[data-theme="dark"] .cnl-dark{display:block!important}`}</style>
    </span>
  )
}
