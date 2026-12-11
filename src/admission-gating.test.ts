import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { describe, expect, it, vi } from 'vitest'
import { installAdmissionGating } from './admission-gating'

function definition(name: string): ToolDefinition {
  return {
    name,
    description: `${name} description`,
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: () => [] },
    execute: async () => name,
  } as ToolDefinition
}

/**
 * The host keeps `getAll` on the prototype (a plain class method), so the
 * patch has to climb to it. `extra` models a scope-local tool that registers
 * AFTER the gate is installed — the hashline tools arrive exactly that way.
 */
class FakeTools {
  extra: string[] = []

  getAll(scope?: unknown): readonly ToolDefinition[] {
    const names = ['read', 'bash', 'ast_grep', 'write', ...this.extra]
    return scope === undefined ? names.map(definition) : names.map(definition)
  }
}

function agent(id: string): Agent {
  return { id } as unknown as Agent
}

describe('installAdmissionGating', () => {
  it('narrows the step admission to the enabled tools', () => {
    const tools = new FakeTools()
    const gate = installAdmissionGating(tools)!
    const owner = agent('owner')
    gate.setGateResolver(() => gate.sync(owner, [], new Set(['read', 'write'])))

    expect(tools.getAll(owner).map(entry => entry.name)).toEqual(['read', 'write'])
  })

  it('lists every registered tool through the catalog, before restrictions apply', () => {
    const tools = new FakeTools()
    const gate = installAdmissionGating(tools)!
    const owner = agent('owner')
    gate.setGateResolver(() => gate.sync(owner, [], new Set(['read'])))

    expect(tools.getAll(owner).map(entry => entry.name)).toEqual(['read'])
    // The settings page and every plugin that probes its own registration read
    // the original method; activation must never hide a registered tool there.
    expect(gate.catalog(owner).map(entry => entry.name)).toEqual(['read', 'bash', 'ast_grep', 'write'])
    expect(gate.catalog().map(entry => entry.name)).toEqual(['read', 'bash', 'ast_grep', 'write'])
  })

  it('leaves the unscoped view untouched', () => {
    const tools = new FakeTools()
    const gate = installAdmissionGating(tools)!
    gate.setGateResolver(() => gate.sync(agent('owner'), [], new Set(['read'])))

    expect(tools.getAll().map(entry => entry.name)).toEqual(['read', 'bash', 'ast_grep', 'write'])
  })

  it('resolves a missing allow-list on the very first resolution, before any assembly', () => {
    const tools = new FakeTools()
    const gate = installAdmissionGating(tools)!
    const owner = agent('restored')
    const resolve = vi.fn(() => gate.sync(owner, [], new Set(['read'])))
    gate.setGateResolver(resolve)

    // A step resolves its tool set before it assembles, so the allow-list has to
    // exist on this first resolution — not after an assembly that would install it.
    expect(tools.getAll(owner).map(entry => entry.name)).toEqual(['read'])
    expect(resolve).toHaveBeenCalledTimes(1)
  })

  it('re-resolves on every read, so a later activation or policy change reaches the next step', () => {
    const tools = new FakeTools()
    const gate = installAdmissionGating(tools)!
    const owner = agent('settled')
    let enabled = new Set(['read'])
    gate.setGateResolver(() => gate.sync(owner, [], enabled))

    expect(tools.getAll(owner).map(entry => entry.name)).toEqual(['read'])
    enabled = new Set(['read', 'write'])
    expect(tools.getAll(owner).map(entry => entry.name)).toEqual(['read', 'write'])
  })

  it('leaves an agent it does not manage alone', () => {
    const tools = new FakeTools()
    const gate = installAdmissionGating(tools)!
    const owner = agent('owner')
    const other = agent('other')
    gate.sync(owner, [], new Set(['read']))

    expect(tools.getAll(other).map(entry => entry.name)).toEqual(['read', 'bash', 'ast_grep', 'write'])
  })

  it('hides a tool that registers after the gate was installed', () => {
    const tools = new FakeTools()
    const gate = installAdmissionGating(tools)!
    const owner = agent('owner')
    gate.sync(owner, [], new Set(['read', 'write']))
    // Registered by another plugin a moment later: the gate is an allow-list
    // read on every resolution, so no re-install and no second turn is needed.
    tools.extra = ['ast_edit', 'undo_last_edit']

    const admitted = tools.getAll(owner).map(entry => entry.name)
    expect(admitted).not.toContain('ast_edit')
    expect(admitted).not.toContain('undo_last_edit')
  })

  it('forgets one agent', () => {
    const tools = new FakeTools()
    const gate = installAdmissionGating(tools)!
    const owner = agent('owner')
    const resolve = vi.fn(() => gate.sync(owner, [], new Set(['read'])))
    gate.setGateResolver(resolve)
    gate.sync(owner, [], new Set(['read']))

    gate.forget(owner)
    expect(tools.getAll(owner).map(entry => entry.name)).toEqual(['read'])
    expect(resolve).toHaveBeenCalledTimes(1)
  })

  it('restores the host own getAll', () => {
    const tools = new FakeTools()
    const original = tools.getAll
    const gate = installAdmissionGating(tools)!
    expect(tools.getAll).not.toBe(original)

    gate.restore()
    expect(tools.getAll).toBe(original)
  })

  it('fails closed when the host exposes no admission', () => {
    expect(installAdmissionGating({ register: () => () => { } })).toBeUndefined()
  })
})
