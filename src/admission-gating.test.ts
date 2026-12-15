import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolCatalogItem } from './types'
import { describe, expect, it, vi } from 'vitest'
import { createToolHiding } from './admission-gating'

interface Restriction {
  deny: readonly string[]
  disposed: boolean
  dispose: () => void
}

function catalog(names: readonly string[]): ToolCatalogItem[] {
  return names.map(name => ({
    apiDescriptions: [{ description: `${name} description`, name }],
    description: `${name} description`,
    identifier: name,
    name,
    sections: [],
    tools: [{ description: `${name} description`, name, parameters: {} }],
  }))
}

interface FakeHost {
  ctx: Context
  restrictions: Restriction[]
}

/** A host that exposes the scoped mask this gate narrows. */
function host(scoped = true): FakeHost {
  const restrictions: Restriction[] = []
  const restrict = (filter: { deny: readonly string[] }): (() => void) => {
    const restriction: Restriction = {
      deny: filter.deny,
      disposed: false,
      dispose: (): void => {
        restriction.disposed = true
        restrictions.splice(restrictions.indexOf(restriction), 1)
      },
    }
    restrictions.push(restriction)
    return restriction.dispose
  }
  const ctx = { tools: scoped ? { restrict } : {} } as unknown as Context
  return { ctx, restrictions }
}

function agent(host: FakeHost, id: string): Agent {
  const scoped = host.ctx.tools as { restrict?: (filter: { deny: readonly string[] }) => () => void }
  return {
    id,
    ctx: { tools: typeof scoped.restrict === 'function' ? { restrict: scoped.restrict } : {} },
  } as unknown as Agent
}

describe('createToolHiding', () => {
  it('only retires cached global tools after a successful unscoped read', () => {
    const fake = host()
    const hiding = createToolHiding(fake.ctx)
    const owner = agent(fake, 'owner')
    const entries = catalog(['global', 'inherited'])
    const global = entries[0]!.tools
    const scoped = entries[1]!.tools
    hiding.completeCatalog(owner, scoped, global)
    hiding.sync(owner, entries, new Set())

    expect(hiding.completeCatalog(owner, [], undefined)).toEqual([...global, ...scoped])
    expect(hiding.completeCatalog(owner, [], [])).toEqual(scoped)
    hiding.sync(owner, [entries[1]!], new Set())
    expect(fake.restrictions[0]!.deny).toEqual(['inherited'])
    expect(hiding.completeCatalog(owner, [], global)).toEqual([...global, ...scoped])
  })

  it('keeps inherited tools discoverable across 20 masked reads and an activation', () => {
    const fake = host()
    const hiding = createToolHiding(fake.ctx)
    const owner = agent(fake, 'owner')
    const names = ['read', 'web_search', 'web_fetch']
    const enabled = new Set(['read'])
    const visible = (): string[] => names.filter(name => !fake.restrictions.some(mask => mask.deny.includes(name)))
    for (let step = 0; step < 20; step++) {
      const schemas = catalog(visible()).flatMap(entry => entry.tools)
      const known = hiding.completeCatalog(owner, schemas).map(tool => tool.name)
      expect(new Set(known)).toEqual(new Set(names))
      if (step === 10)
        enabled.add('web_search')
      hiding.sync(owner, catalog(known), enabled)
      expect(visible()).toEqual([...enabled])
      expect(hiding.completeCatalog(agent(fake, 'other'), [])).toEqual([])
    }
    hiding.forget(owner)
    expect(hiding.completeCatalog(owner, [])).toEqual([])
  })

  it('keeps a masked scoped tool when a same-named global registration is retired', () => {
    const fake = host()
    const hiding = createToolHiding(fake.ctx)
    const owner = agent(fake, 'owner')
    const global = { description: 'global description', name: 'apply_patch', parameters: {} }
    const scoped = { description: 'scoped description', name: 'apply_patch', parameters: {} }

    expect(hiding.completeCatalog(owner, [scoped], [global])).toEqual([scoped])
    hiding.sync(owner, [...catalog(['read']), {
      apiDescriptions: [{ description: scoped.description, name: scoped.name }],
      description: scoped.description,
      identifier: 'apply_patch',
      name: 'apply_patch',
      sections: [],
      tools: [scoped],
    }], new Set(['read']))

    expect(hiding.completeCatalog(owner, [], [])).toEqual([scoped])
    expect(fake.restrictions[0]!.deny).toEqual(['apply_patch'])
  })

  it('withholds every managed tool the session may not call', () => {
    const fake = host()
    const hiding = createToolHiding(fake.ctx)
    const owner = agent(fake, 'owner')

    const result = hiding.sync(owner, catalog(['read', 'bash', 'web_search']), new Set(['read']))

    expect(result).toEqual({ deny: 2, total: 3, installed: true })
    expect(fake.restrictions).toHaveLength(1)
    expect(fake.restrictions[0]!.deny).toEqual(['bash', 'web_search'])
  })

  it('rewrites the mask when an activation widens the enabled set', () => {
    const fake = host()
    const hiding = createToolHiding(fake.ctx)
    const owner = agent(fake, 'owner')

    hiding.sync(owner, catalog(['read', 'bash', 'web_search']), new Set(['read']))
    hiding.sync(owner, catalog(['read', 'bash', 'web_search']), new Set(['read', 'bash']))

    expect(fake.restrictions).toHaveLength(1)
    expect(fake.restrictions[0]!.deny).toEqual(['web_search'])
  })

  it('leaves an unchanged mask in place instead of re-registering it', () => {
    const fake = host()
    const hiding = createToolHiding(fake.ctx)
    const owner = agent(fake, 'owner')

    hiding.sync(owner, catalog(['read', 'bash']), new Set(['read']))
    const first = fake.restrictions[0]!
    hiding.sync(owner, catalog(['read', 'bash']), new Set(['read']))

    expect(fake.restrictions).toHaveLength(1)
    expect(fake.restrictions[0]).toBe(first)
    expect(first.disposed).toBe(false)
  })

  it('lifts the mask once every tool is enabled', () => {
    const fake = host()
    const hiding = createToolHiding(fake.ctx)
    const owner = agent(fake, 'owner')

    hiding.sync(owner, catalog(['read', 'bash']), new Set(['read']))
    const registered = fake.restrictions[0]!
    hiding.sync(owner, catalog(['read', 'bash']), new Set(['read', 'bash']))

    expect(registered.disposed).toBe(true)
    expect(fake.restrictions).toHaveLength(0)
  })

  // The catalog is read through the agent's masked scope, so an inactive tool is
  // absent from the next read. Rebuilding the deny list from that read would
  // unmask it for one step and hide it again on the step after — the flip this
  // memory exists to stop.
  it('keeps withholding a tool the masked catalog no longer lists', () => {
    const fake = host()
    const hiding = createToolHiding(fake.ctx)
    const owner = agent(fake, 'owner')

    hiding.sync(owner, catalog(['read', 'bash']), new Set(['read']))
    const first = fake.restrictions[0]!
    const result = hiding.sync(owner, catalog(['read']), new Set(['read']))

    expect(result).toEqual({ deny: 1, total: 2, installed: true })
    expect(fake.restrictions).toHaveLength(1)
    expect(fake.restrictions[0]).toBe(first)
    expect(first.deny).toEqual(['bash'])
  })

  it('forgets the remembered catalog with the agent', () => {
    const fake = host()
    const hiding = createToolHiding(fake.ctx)
    const owner = agent(fake, 'owner')

    hiding.sync(owner, catalog(['read', 'bash']), new Set(['read']))
    hiding.forget(owner)
    hiding.sync(owner, catalog(['read']), new Set(['read']))

    expect(fake.restrictions).toHaveLength(0)
  })

  it('keeps the mask of one agent off every other agent', () => {
    const fake = host()
    const hiding = createToolHiding(fake.ctx)
    const owner = agent(fake, 'owner')
    const other = agent(fake, 'other')

    hiding.sync(owner, catalog(['read', 'bash']), new Set(['read']))
    hiding.sync(other, catalog(['read', 'bash']), new Set(['read', 'bash']))

    expect(fake.restrictions).toHaveLength(1)
    expect(fake.restrictions[0]!.deny).toEqual(['bash'])
  })

  it('forgets one agent and restores every mask', () => {
    const fake = host()
    const hiding = createToolHiding(fake.ctx)
    const owner = agent(fake, 'owner')
    const other = agent(fake, 'other')

    hiding.sync(owner, catalog(['read', 'bash']), new Set(['read']))
    hiding.sync(other, catalog(['read', 'bash']), new Set(['read']))
    hiding.forget(owner)
    expect(fake.restrictions.map(restriction => restriction.deny)).toEqual([['bash']])

    hiding.restore()
    expect(fake.restrictions).toHaveLength(0)
  })

  it('reports a host without the scoped mask and hides nothing', () => {
    const fake = host(false)
    const hiding = createToolHiding(fake.ctx)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const owner = agent(fake, 'owner')

    const result = hiding.sync(owner, catalog(['read', 'bash']), new Set(['read']))

    expect(result.installed).toBe(false)
    expect(hiding.installed).toBe(false)
    expect(fake.restrictions).toHaveLength(0)
    expect(warn).toHaveBeenCalledTimes(1)
    warn.mockRestore()
  })
})
