import { it, expect } from 'vitest'
import { classifyTool } from './mcp-policy'
// @ts-ignore plain ESM module, no types
import { TOOLS } from '../tools/pi-connector/pi-core.mjs'
it('every PI tool is classified as a read and suggested allow', () => {
  for (const t of TOOLS as Array<{ name: string; description: string; inputSchema: unknown }>) {
    const c = classifyTool({ name: t.name, description: t.description, input_schema: t.inputSchema, annotations: { readOnlyHint: true } } as never)
    expect([t.name, c.suggested]).toEqual([t.name, 'allow'])
  }
})
