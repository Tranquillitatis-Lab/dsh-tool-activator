import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolCatalogItem } from './types'

/** What one sync did, so the caller can report it without a logger. */
export interface HidingResult {
  /** Inactive tools the host withholds from this agent. */
  deny: number
  total: number
  installed: boolean
}

export interface ToolHiding {
  /**
   * Present the tools this plugin enabled for one agent.
   *
   * dsh 0.3.0 owns the declarations: the model step captures
   * `ctx.tools.getAll(agent)` and the root registry projects those entries into
   * the prompt, so a presentation waterfall can no longer filter a schema list.
   * The sanctioned per-agent control is the scoped mask — `ctx.tools.restrict()`
   * on the agent's own context — and every reader of that scope then answers as
   * if the tool were never installed: declarations, dispatch, and the tool's own
   * guidance section.
   */
  sync: (agent: Agent, catalog: readonly ToolCatalogItem[], enabled: ReadonlySet<string>) => HidingResult
  /** Forget one agent and lift only this plugin's mask. */
  forget: (agent: Agent) => void
  /** Lift every mask this plugin installed. */
  restore: () => void
  /** Whether the host exposes the scoped mask this gate narrows. */
  readonly installed: boolean
}

interface AgentRestriction {
  /** The deny list the mask was built from, to skip rewriting an unchanged one. */
  key: string
  dispose: () => void
}

let reportedMissingRestriction = false

/**
 * A host that owns the declarations but exposes no scoped mask leaves this
 * plugin nowhere to withhold a tool: the model would see every installed tool.
 */
function reportMissingRestriction(): void {
  if (reportedMissingRestriction)
    return
  reportedMissingRestriction = true
  console.warn('[dsh-tool-activator] this host exposes no scoped tool restriction (ctx.tools.restrict); installed but inactive tools cannot be hidden from the model')
}

/**
 * Whether the tool service resolves a scope at all.
 *
 * `restrict()` is defined by the service, so its presence on this plugin's
 * proxy answers for every agent before the first one exists; the per-agent call
 * is still guarded because a host may load this plugin without the matching
 * service version.
 */
function supportsScopedRestriction(ctx: Context): boolean {
  return typeof (ctx.tools as { restrict?: unknown }).restrict === 'function'
}

/**
 * Narrows each agent's tool scope to the tools this plugin enabled.
 *
 * The mask is registered on the agent's context, so it unwinds with the agent and
 * never leaks into another session: a context-global mask would hide the tool
 * from every agent at once.
 */
export function createToolHiding(ctx: Context): ToolHiding {
  const restrictions = new Map<Agent, AgentRestriction>()
  /**
   * Every managed tool this gate has ever seen for one agent.
   *
   * The catalog is read through the agent's own scope, which is the view this
   * gate itself masks: an inactive tool vanishes from the next read and would
   * drop out of the deny list, and rewriting the mask without it would unmask it
   * for one step before the following read hides it again — a flip on every
   * prompt assembly. Keeping the names is what makes the mask monotone; a name
   * the host later retires stays behind as a deny entry that matches nothing,
   * which costs less than the flip.
   */
  const managedSeen = new Map<Agent, Set<string>>()
  const installed = supportsScopedRestriction(ctx)

  function sync(agent: Agent, catalog: readonly ToolCatalogItem[], enabled: ReadonlySet<string>): HidingResult {
    let managed = managedSeen.get(agent)
    if (managed === undefined) {
      managed = new Set()
      managedSeen.set(agent, managed)
    }
    for (const entry of catalog) {
      for (const tool of entry.tools)
        managed.add(tool.name)
    }
    const deny = [...managed].filter(name => !enabled.has(name))
    const key = [...deny].sort().join('\n')
    const current = restrictions.get(agent)
    if (current !== undefined && current.key === key)
      return { deny: deny.length, total: managed.size, installed }
    current?.dispose()
    restrictions.delete(agent)
    if (!installed) {
      reportMissingRestriction()
      return { deny: deny.length, total: managed.size, installed }
    }
    if (deny.length > 0) {
      const dispose = agent.ctx.tools.restrict({ deny })
      restrictions.set(agent, { key, dispose })
    }
    return { deny: deny.length, total: managed.size, installed }
  }

  function forget(agent: Agent): void {
    restrictions.get(agent)?.dispose()
    restrictions.delete(agent)
    managedSeen.delete(agent)
  }

  function restore(): void {
    for (const restriction of restrictions.values())
      restriction.dispose()
    restrictions.clear()
    managedSeen.clear()
  }

  return { sync, forget, restore, installed }
}
