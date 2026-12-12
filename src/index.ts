import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tools'
import type { ToolActivatorConfig } from './config'
import { validatePolicy } from './config'
import { installToolActivator } from './host'
import { MINIMUM_CORE_VERSION } from './shared'

export { Config } from './config'
export const name = 'tool-activator'
export const inject = ['tools', 'systemPrompt', 'agents', 'sessionProjections']

export async function apply(ctx: Context, config: ToolActivatorConfig): Promise<void> {
  validatePolicy(config.get())
  if (
    typeof ctx.tools.getAll !== 'function'
    || typeof ctx.tools.get !== 'function'
    || typeof ctx.tools.register !== 'function'
    || typeof ctx.tools.execute !== 'function'
    || typeof ctx.tools.guard !== 'function'
    || typeof ctx.systemPrompt.context !== 'function'
    || typeof ctx.systemPrompt.variable !== 'function'
    || typeof ctx.agents.get !== 'function'
    || typeof ctx.sessionProjections.register !== 'function'
  ) {
    throw new TypeError(`dsh-tool-activator requires core >=${MINIMUM_CORE_VERSION} and its public tool catalog, prompt, agent, and session-projection APIs`)
  }
  // Registration of this plugin's session projection is asynchronous since 0.3.0,
  // and the first assembly must already read it: the plugin finishes composing
  // before the loader publishes it.
  await installToolActivator(ctx, config)
}
