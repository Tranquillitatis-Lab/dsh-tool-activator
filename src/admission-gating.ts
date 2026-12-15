import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import type { ToolCatalogItem } from './types'

/** What one sync did, so the caller can report it without a logger. */
export interface HidingResult {
  /** Inactive tools the host withholds from this agent. */
  deny: number
  total: number
  installed: boolean
}

export interface ToolHiding {
  completeCatalog: (agent: Agent, visible: readonly ToolSchema[], unscoped?: readonly ToolSchema[]) => ToolSchema[]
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

interface KnownToolState {
  /** Inactive schemas remembered for discovery, independent of the mask's lifetime. */
  hidden: Map<string, ToolSchema>
  /** Names the last successful unscoped read offered as global registrations. */
  globalNames: Set<string>
  /** Names seen in the agent's view under a definition the unscoped view does not carry. */
  scopedOnly: Set<string>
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
  const knownTools = new Map<Agent, KnownToolState>()
  const installed = supportsScopedRestriction(ctx)

  function stateFor(agent: Agent): KnownToolState {
    let state = knownTools.get(agent)
    if (state === undefined) {
      state = { hidden: new Map(), globalNames: new Set(), scopedOnly: new Set() }
      knownTools.set(agent, state)
    }
    return state
  }

  // A masked inherited entry can disappear from both registry views. Keep only
  // discovery metadata, never an executable definition or a dispatch fallback.
  function completeCatalog(agent: Agent, visible: readonly ToolSchema[], unscoped?: readonly ToolSchema[]): ToolSchema[] {
    const state = stateFor(agent)
    const known = new Map(unscoped?.map(tool => [tool.name, tool]))
    if (unscoped !== undefined) {
      // Our agent mask cannot hide a global registration from a successful
      // unscoped read, so its disappearance retires a purely global tool. A
      // tool a nearer scope defines under the same name stays installed.
      for (const name of state.globalNames) {
        if (!known.has(name) && !state.scopedOnly.has(name))
          state.hidden.delete(name)
      }
      state.globalNames = new Set(known.keys())
    }
    for (const tool of visible) {
      if (unscoped !== undefined && known.get(tool.name) !== tool)
        state.scopedOnly.add(tool.name)
      known.set(tool.name, tool)
    }
    for (const tool of state.hidden.values()) {
      if (!known.has(tool.name))
        known.set(tool.name, tool)
    }
    return [...known.values()]
  }

  function sync(agent: Agent, catalog: readonly ToolCatalogItem[], enabled: ReadonlySet<string>): HidingResult {
    const managed = completeCatalog(agent, catalog.flatMap(entry => entry.tools))
    const hidden = managed.filter(tool => !enabled.has(tool.name))
      .map(({ name, description, parameters }) => ({ name, description, parameters }))
    stateFor(agent).hidden = new Map(hidden.map(tool => [tool.name, tool]))
    const deny = hidden.map(tool => tool.name)
    const key = [...deny].sort().join('\n')
    const current = restrictions.get(agent)
    if (current !== undefined && current.key === key)
      return { deny: deny.length, total: managed.length, installed }
    current?.dispose()
    restrictions.delete(agent)
    if (!installed) {
      reportMissingRestriction()
      return { deny: deny.length, total: managed.length, installed }
    }
    if (deny.length > 0) {
      const dispose = agent.ctx.tools.restrict({ deny })
      restrictions.set(agent, { key, dispose })
    }
    return { deny: deny.length, total: managed.length, installed }
  }

  function forget(agent: Agent): void {
    knownTools.delete(agent)
    restrictions.get(agent)?.dispose()
    restrictions.delete(agent)
  }

  function restore(): void {
    for (const restriction of restrictions.values())
      restriction.dispose()
    restrictions.clear()
    knownTools.clear()
  }

  return { completeCatalog, sync, forget, restore, installed }
}
