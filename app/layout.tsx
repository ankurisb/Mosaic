import type { Metadata, Viewport } from 'next'
// Self-hosted Inter (air-gap safe — @fontsource bundles the woff2 into the build,
// no runtime CDN). Backs --font-sans for the default "Console" palette; other
// palettes keep their own system stacks.
import '@fontsource/inter/400.css'
import '@fontsource/inter/500.css'
import '@fontsource/inter/600.css'
import '@fontsource/inter/700.css'
import './globals.css'
import { ThemeProvider } from '@/lib/theme'
import { getLocaleSettings } from '@/lib/locale'
import CopilotRoot from '@/components/CopilotRoot'
import { copilotPanelEnabled } from '@/lib/ui-actions'

// The layout reads deployment appearance/locale settings so font, text size,
// formatting locale and timezone are baked into the initial HTML (no flash, and
// available to every user without client storage). getKey caches in process.env
// after the first read, so this is near-free on subsequent renders. A statically
// rendered page (docs/login) simply gets the defaults, which is fine for those.

export const metadata: Metadata = {
  title: 'Mosaic',
  description: 'Industrial AI platform by UGX Systems',
  manifest: '/manifest.webmanifest',
  appleWebApp: { capable: true, title: 'Mosaic', statusBarStyle: 'black-translucent' },
  icons: {
    icon: [{ url: '/icons/favicon-32.png', sizes: '32x32', type: 'image/png' }, { url: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' }],
    apple: [{ url: '/icons/apple-touch-icon.png', sizes: '180x180' }],
  },
}

// width=device-width is critical — without it the app renders desktop-zoomed on
// phones. viewport-fit=cover lets us pad for notches/home indicators via the
// safe-area env() vars. themeColor tints the mobile browser/status bar per mode.
export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
  themeColor: [
    { media: '(prefers-color-scheme: light)', color: '#f5f5f5' },
    { media: '(prefers-color-scheme: dark)', color: '#0a0a0a' },
  ],
}

// Register the service worker (installability + offline shell). Kept out of the
// theme script so a SW failure can never block first paint.
// iOS Safari auto-zooms (and pans) the page whenever a text field is focused with
// an effective font under 16px — including 16px fields under the "small" display
// size (body zoom 0.9). On iOS only, maximum-scale=1 stops that auto-zoom while
// iOS still lets the user pinch-zoom (it ignores scale limits for accessibility).
// Not applied elsewhere: Android would honour it and block pinch-zoom.
const iosNoFocusZoom = `(function(){try{var ua=navigator.userAgent;var ios=/iPad|iPhone|iPod/.test(ua)||(ua.indexOf('Macintosh')>-1&&navigator.maxTouchPoints>1);if(!ios)return;var m=document.querySelector('meta[name=viewport]');if(m&&m.content.indexOf('maximum-scale')<0)m.content+=', maximum-scale=1';}catch(e){}})()`

// Keyboard-aware app shell (touch devices). iOS doesn't shrink the layout viewport
// when the on-screen keyboard opens; it scrolls the whole page up instead, so the
// header slid off-screen and the composer floated in a blank band. Size the shell
// to the VISUAL viewport (--app-vh, divided by any display-size body zoom) and keep
// the page pinned at the top — the header stays put and the composer sits right
// above the keyboard, the way native chat apps behave. Updates are batched per
// frame; when the keyboard is dismissed (Done/tick) the shell grows straight away
// with a short ease that tracks the keyboard sliding down, instead of snapping
// once iOS reports the final size.
const keyboardAwareShell = `(function(){try{var vv=window.visualViewport;if(!vv||!window.matchMedia('(pointer: coarse)').matches)return;var d=document.documentElement,raf=0,t=0;function z(){var b=document.body;return b?(parseFloat(getComputedStyle(b).zoom)||1):1}function set(h){d.style.setProperty('--app-vh',(h/z())+'px');if(window.scrollY||window.scrollX)window.scrollTo(0,0)}function fit(){if(raf)return;raf=requestAnimationFrame(function(){raf=0;set(vv.height)})}function field(e){return e&&(e.tagName==='INPUT'||e.tagName==='TEXTAREA'||e.isContentEditable)}document.addEventListener('focusout',function(){setTimeout(function(){if(field(document.activeElement))return;d.classList.add('kb-closing');clearTimeout(t);t=setTimeout(function(){d.classList.remove('kb-closing')},400);set(window.innerHeight)},0)});vv.addEventListener('resize',fit);vv.addEventListener('scroll',fit);window.addEventListener('orientationchange',function(){setTimeout(fit,300)});document.addEventListener('DOMContentLoaded',fit);fit()}catch(e){}})()`

const swRegister = `(function(){if('serviceWorker'in navigator){window.addEventListener('load',function(){navigator.serviceWorker.register('/sw.js').catch(function(){});});}})();`

// Bug 4.3: blocking inline script that sets data-theme before React hydrates.
// Without it, useState defaults to 'light' on both server and client, then a
// useEffect reads localStorage and switches to 'dark' — producing a hydration
// mismatch (#418) and a flash of light content on every load.
// Palette default is now "console" (ink-on-white, Inter). Resolution: unset →
// console; legacy 'default'→classic (base :root) and 'ramp'→graphite are migrated
// so anyone who explicitly chose Classic/Graphite keeps it. 'classic' carries no
// data-palette attribute (it IS the base :root), every other value sets one.
const themeInitScript = `(function(){try{var d=document.documentElement;var s=localStorage.getItem('theme');var p=window.matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light';d.setAttribute('data-theme',s||p);var pl=localStorage.getItem('palette');if(!pl)pl='console';if(pl==='ramp')pl='graphite';if(pl==='default')pl='classic';if(pl==='console'||pl==='editorial'||pl==='graphite'){d.setAttribute('data-palette',pl);}else{d.removeAttribute('data-palette');}}catch(e){}})();`

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const loc = await getLocaleSettings()
  const htmlAttrs: Record<string, string> = {
    lang: (loc.locale || 'en-GB').split('-')[0] || 'en',
    'data-font-size': loc.fontSize || 'medium',
    'data-locale': loc.locale || 'en-GB',
  }
  if (loc.fontFamily && loc.fontFamily !== 'default') htmlAttrs['data-font'] = loc.fontFamily
  if (loc.timezone) htmlAttrs['data-timezone'] = loc.timezone

  return (
    <html {...htmlAttrs} suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeInitScript }} />
        <script dangerouslySetInnerHTML={{ __html: swRegister }} />
        <script dangerouslySetInnerHTML={{ __html: iosNoFocusZoom }} />
        <script dangerouslySetInnerHTML={{ __html: keyboardAwareShell }} />
      </head>
      <body>
        <ThemeProvider>
          <CopilotRoot enabled={copilotPanelEnabled()}>
            {children}
          </CopilotRoot>
        </ThemeProvider>
      </body>
    </html>
  )
}
