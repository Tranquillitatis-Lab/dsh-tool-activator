import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { ToolCatalogItem } from './types'

/** The tools service as this gate needs it; `getAll` is the step admission since dsh 0.2.3. */
interface ToolsHost {
  getAll?: (scope?: unknown) => readonly ToolDefinition[]
  [key: string]: unknown
}

/**
 * The admitted tool face: the entries one step declares.
 *
 * dsh 0.2.3 derives model declarations from `tools.getAll(scope)`, so
 * narrowing that view hides an inactive tool from both the prompt and
 * dispatch. There is no separate registry face to preserve any more: the
 * catalog reads the original method directly, so the settings page and any
 * plugin probing its own registration still see what is really registered.
 */
export interface ToolHiding {
  /**
   * Present the tools this plugin enabled for one agent, never re-hiding what
   * it already saw.
   *
   * `sync` is called from the first resolution of a step and from every
   * assembly, so the allow-list exists before the host derives declarations.
   */
  sync: (agent: Agent, catalog: readonly ToolCatalogItem[], enabled: ReadonlySet<string>) => HidingResult
  /** Resolve the allow-list for an agent that has none yet. */
  setGateResolver: (resolve: (agent: Agent) => void) => void
  /** The tools this agent could see without this plugin's admission. */
  catalog: (agent?: Agent) => readonly ToolDefinition[]
  /** Drop this plugin's allow-list, leaving the host's own admission. */
  reset: (agent: Agent) => void
  /** Forget one agent. */
  forget: (agent: Agent) => void
  /** Put the host's own `getAll` back. */
  restore: () => void
  /** Whether the host exposes the step admission this gate narrows. */
  readonly installed: boolean
}

/** What one sync did, so the caller can report it without a logger. */
export interface HidingResult {
  /** Inactive tools the gate keeps out of the model's reach. */
  deny: number
  total: number
  installed: boolean
}

/**
 * Narrows the host's step admission to the tools this plugin enabled.
 *
 * Returns `undefined` on hosts without the admission contract (before dsh
 * 0.2.3): those hosts hand the tool declarations to the prompt assembly, and
 * the assembly is where the hiding happens there.
 */
export function installAdmissionGating(tools: unknown): ToolHiding | undefined {
  const service = tools as ToolsHost
  let owner: ToolsHost | undefined = service
  while (owner !== undefined && owner !== null && Object.hasOwn(owner, 'getAll') === false)
    owner = Object.getPrototypeOf(owner) as ToolsHost | undefined
  if (owner === undefined || owner === null || typeof owner.getAll !== 'function')
    return undefined

  const original = owner.getAll
  const descriptor = Object.getOwnPropertyDescriptor(owner, 'getAll')
  const allowed = new WeakMap<Agent, ReadonlySet<string>>()
  let resolver: ((agent: Agent) => void) | undefined

  const gate: ToolHiding = {
    get installed() {
      return true
    },
    sync(agent, catalog, enabled) {
      allowed.set(agent, enabled)
      const managed = new Set(catalog.flatMap(entry => entry.tools.map(tool => tool.name)))
      return {
        deny: [...managed].filter(name => !enabled.has(name)).length,
        total: managed.size,
        installed: true,
      }
    },
    setGateResolver(next) {
      resolver = next
    },
    catalog(agent?: Agent) {
      return original.call(service, agent) as readonly ToolDefinition[]
    },
    reset(agent) {
      allowed.delete(agent)
    },
    forget(agent) {
      allowed.delete(agent)
    },
    restore() {
      if (descriptor === undefined)
        Reflect.deleteProperty(owner as ToolsHost, 'getAll')
      else
        Object.defineProperty(owner as ToolsHost, 'getAll', descriptor)
    },
  }

  Object.defineProperty(owner, 'getAll', {
    configurable: true,
    enumerable: descriptor?.enumerable ?? false,
    writable: true,
    value(this: unknown, scope?: unknown): readonly ToolDefinition[] {
      const all = original.call(this, scope) as readonly ToolDefinition[]
      if (scope === undefined)
        return all
      const agent = scope as Agent
      // Resolve on every read, never only on the first: activation and a
      // configuration change both have to reach the very next resolution, or an
      // inactive tool stays callable for a whole step.
      resolver?.(agent)
      const allow = allowed.get(agent)
      return allow === undefined ? all : all.filter(definition => allow.has(definition.name))
    },
  })

  return gate
}

const EMPTY_HIDING: ToolHiding = {
  installed: false,
  sync: (_agent, catalog) => ({ deny: 0, total: catalog.length, installed: false }),
  setGateResolver: () => {},
  catalog: () => [],
  reset: () => {},
  forget: () => {},
  restore: () => {},
}

/**
 * The plugin's hiding: present the step admission, never rewrite registrations.
 *
 * The catalog, the settings page and every other reader of the original method
 * keep seeing the real tool face, so a tool that another plugin registers into
 * an agent stays visible to whoever reads it back.
 */
export function createToolHiding(ctx: Context): ToolHiding {
  const gate = installAdmissionGating(ctx.tools)
  if (gate === undefined)
    return EMPTY_HIDING
  ctx.effect(() => () => gate.restore())
  return gate
}
