// Every Settings page belongs to exactly one menu section (components/settings/SettingsPage.tsx).
import { it, expect } from 'vitest'
import fs from 'node:fs'
it('each settings tab is in exactly one section', () => {
  const src = fs.readFileSync('components/settings/SettingsPage.tsx', 'utf8')
  const all = [...src.slice(src.indexOf('const ALL_TABS'), src.indexOf(']', src.indexOf('const ALL_TABS'))).matchAll(/id: '([^']+)'/g)].map(m => m[1])
  const groupsSrc = src.slice(src.indexOf('const TAB_GROUPS'), src.indexOf('const GROUP_OF'))
  const placed = [...groupsSrc.matchAll(/tabs: \[([^\]]*)\]/g)].flatMap(m => [...m[1].matchAll(/'([^']+)'/g)].map(x => x[1]))
  expect(all.length).toBeGreaterThan(20)
  expect([...placed].sort()).toEqual([...all].sort())
})
