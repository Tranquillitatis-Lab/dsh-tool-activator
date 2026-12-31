/**
 * The PTC SDK renderers have moved across host generations: older hosts
 * export them from `@deepseek-ai/dsh-tools` or `@deepseek-ai/dsh-tool-executor-ptc`,
 * and DSH 0.4 keeps them in `@deepseek-ai/dsh-tool-registry-ptc`.
 *
 * A static import cannot express that choice — a missing named export fails
 * the whole module — so probe the host at runtime and keep whichever one
 * provides the renderers.
 */

/** One tool schema as the SDK renderers accept it. */
export interface ToolSdkSchema {
  name: string
  description?: string
  parameters?: unknown
  output?: unknown
}

/** Renders the tool SDK for one language; newer hosts also select the program syntax. */
export type RenderToolsSdk = (schemas: ToolSdkSchema[], programFormat?: string) => string

export interface ToolSdkRenderers {
  renderToolsSdk: RenderToolsSdk
  /** Older hosts also render a Python SDK; DSH 0.4 supports TypeScript only. */
  renderToolsSdkPy?: RenderToolsSdk
}

interface CandidateModule {
  renderToolsSdk?: unknown
  renderToolsSdkPy?: unknown
}

function pick(module: CandidateModule | undefined): ToolSdkRenderers | undefined {
  if (!module)
    return undefined
  const { renderToolsSdk, renderToolsSdkPy } = module
  if (typeof renderToolsSdk !== 'function')
    return undefined
  return {
    renderToolsSdk: renderToolsSdk as RenderToolsSdk,
    ...(typeof renderToolsSdkPy === 'function' ? { renderToolsSdkPy: renderToolsSdkPy as RenderToolsSdk } : {}),
  }
}

// Kept out of the literal form so the bundler leaves it alone: the package
// only exists in some host generations, and hosts without it must not fail the build.
const REGISTRY_SPECIFIER = '@deepseek-ai/dsh-tool-registry-ptc'
const EXECUTOR_SPECIFIER = '@deepseek-ai/dsh-tool-executor-ptc'

let renderers: ToolSdkRenderers | undefined

/**
 * Resolve the host's SDK renderers.
 *
 * @returns The renderers the installed host provides.
 * @throws When no host package exposes them.
 */
export async function loadToolSdkRenderers(): Promise<ToolSdkRenderers> {
  if (renderers)
    return renderers
  const tools = pick(await import('@deepseek-ai/dsh-tools') as unknown as CandidateModule)
  if (tools) {
    renderers = tools
    return renderers
  }
  const registry = pick(await import(/* @vite-ignore */ REGISTRY_SPECIFIER).catch(() => undefined) as unknown as CandidateModule)
  if (registry) {
    renderers = registry
    return renderers
  }
  const executor = pick(await import(/* @vite-ignore */ EXECUTOR_SPECIFIER).catch(() => undefined) as unknown as CandidateModule)
  if (executor) {
    renderers = executor
    return renderers
  }
  throw new Error('dsh-tool-activator cannot find the PTC SDK renderer in @deepseek-ai/dsh-tool-registry-ptc, @deepseek-ai/dsh-tools, or @deepseek-ai/dsh-tool-executor-ptc')
}
