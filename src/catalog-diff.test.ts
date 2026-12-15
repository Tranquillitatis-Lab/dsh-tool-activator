import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import { describe, expect, it } from 'vitest'
import { buildToolCatalog } from './catalog'
import { catalogDiff, catalogSnapshot } from './catalog-diff'
import { DEFAULT_POLICY } from './shared'

function snapshot(...tools: ToolSchema[]): Map<string, string> {
  return catalogSnapshot(buildToolCatalog(tools, DEFAULT_POLICY))
}

describe('catalogDiff', () => {
  it('reports group membership and input changes by activation identifier, not raw schema', () => {
    const read = { name: 'mcp__mail__read', description: 'Private details', parameters: { type: 'object' } }
    const list = { ...read, name: 'mcp__mail__list' }
    const initial = snapshot(read)
    expect(catalogDiff(initial, snapshot(read, list))).toBe('Tool catalog changes - changed: mcp.mail.')
    read.parameters.type = 'string'
    expect(catalogDiff(initial, snapshot(read))).toBe('Tool catalog changes - changed: mcp.mail.')
  })

  it('ignores registry and parameter key order, and excludes the transport and activator', () => {
    const a = { name: 'a', description: 'a', parameters: { properties: { a: {}, b: {} } } }
    const b = { ...a, name: 'b' }
    const next = snapshot(b, { ...a, parameters: { properties: { b: {}, a: {} } } }, { ...a, name: 'run_code' }, { ...a, name: 'activate_tools' })
    expect(catalogDiff(snapshot(a, b), next)).toBe('')
  })
})
