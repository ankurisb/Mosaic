'use client'
import React from 'react'
import { createContext, useContext, useEffect, useState } from 'react'

// Two independent axes:
//   mode    — 'light' | 'dark'   (per device)
//   palette — colour family       (per device). The DEFAULT is 'console'
//             (ink-on-white, Inter). 'classic' is the Atlassian-style base theme
//             and is the ONLY palette with no data-palette attribute (it IS the
//             base :root); every other palette is a [data-palette="…"] block in
//             app/globals.css. Legacy values migrate: 'default'→'classic',
//             'ramp'→'graphite'.
export type Mode = 'light' | 'dark'
export type Palette = 'console' | 'classic' | 'editorial' | 'graphite'
export const PALETTES: Palette[] = ['console', 'classic', 'editorial', 'graphite']

// Normalise a stored/attribute value (incl. legacy names) to a Palette. A missing
// value is the default, 'console'.
function normPalette(raw: string | null | undefined): Palette {
  if (!raw) return 'console'
  if (raw === 'ramp') return 'graphite'
  if (raw === 'default') return 'classic'
  return raw === 'console' || raw === 'classic' || raw === 'editorial' || raw === 'graphite' ? raw : 'console'
}

interface ThemeState {
  theme: Mode
  palette: Palette
  toggle: () => void
  setMode: (m: Mode) => void
  setPalette: (p: Palette) => void
}

const ThemeCtx = createContext<ThemeState>({
  theme: 'light', palette: 'console', toggle: () => {}, setMode: () => {}, setPalette: () => {},
})

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  // Default to the SSR value; the inline script in app/layout.tsx has already set
  // <html data-theme> / data-palette on the client before hydration runs.
  const [theme, setThemeState] = useState<Mode>('light')
  const [palette, setPaletteState] = useState<Palette>('console')

  useEffect(() => {
    const el = document.documentElement
    const mode = (el.getAttribute('data-theme') as Mode | null)
      || (localStorage.getItem('theme') as Mode | null)
      || (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
    if (mode !== theme) setThemeState(mode)
    el.setAttribute('data-theme', mode)

    // Mirror the saved palette into React state (the inline script already applied
    // the attribute pre-hydration, so there is no flash). 'classic' is the base
    // :root and carries no attribute; every other palette sets one.
    let raw = el.getAttribute('data-palette') as string | null
    if (!raw) { try { raw = localStorage.getItem('palette') } catch { raw = null } }
    const p = normPalette(raw)
    if (p !== 'classic') el.setAttribute('data-palette', p); else el.removeAttribute('data-palette')
    if (p !== palette) setPaletteState(p)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  function setMode(next: Mode) {
    try { localStorage.setItem('theme', next) } catch { /* private mode */ }
    document.documentElement.setAttribute('data-theme', next)
    setThemeState(next)
  }
  function toggle() { setMode(theme === 'light' ? 'dark' : 'light') }

  function setPalette(next: Palette) {
    const el = document.documentElement
    // Always persist the explicit choice — unset now means the 'console' default,
    // so 'classic' must be stored, not cleared, or it would revert to console.
    try { localStorage.setItem('palette', next) } catch { /* private mode */ }
    if (next === 'classic') el.removeAttribute('data-palette')
    else el.setAttribute('data-palette', next)
    setPaletteState(next)
  }

  return <ThemeCtx.Provider value={{ theme, palette, toggle, setMode, setPalette }}>{children}</ThemeCtx.Provider>
}

export const useTheme = () => useContext(ThemeCtx)
