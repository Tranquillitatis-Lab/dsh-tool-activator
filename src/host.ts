import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ContentBlock, ToolSchema } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-ptc-runtime'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import type { SkillDefinition, SkillViewOptions } from '@deepseek-ai/dsh-skill'
import type { ToolDefinition, ToolExecution, ToolExecutionResult, ToolExecutionToken, ToolRunContext } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-user-approval'
import type { ToolActivatorConfig } from './config'
import type { ToolPolicy } from './shared'
import type { ActivateToolsParams, ActivationEnvelope, ActivationHistory, ActivationReceipt, ActivationResult, ToolCatalogItem } from './types'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { activationContent, activationEnvelope, activationHistorySchema, parseActivation } from './activation'
import { createToolHiding } from './admission-gating'
import { buildToolCatalog, enabledToolNames } from './catalog'
import { validatePolicy } from './config'
import { ACTIVATION_CONTEXT_NAME, ACTIVATION_CONTEXT_ORDER, ACTIVATION_PRODUCER, ACTIVATION_PROJECTION_KEY, ACTIVATION_VERSION, ACTIVATOR_TOOL_NAME } from './constants'
import { emptyActivationHistory, foldActivationEvent, mergeActivation } from './history'
import { filterPromptAssembly } from './prompt'
import { provideToolActivatorRemote } from './remote'
import { ActivatorExecutionRuntime } from './runtime'
import { loadToolSdkRenderers } from './sdk-render'
import { createActivatorTool } from './tool'

interface ActivationExecution {
  agent: Agent
  identifiers: ReadonlySet<string>
  approved: boolean
}

interface DirectoryCapability {
  ensure: (agent: Agent, signal?: AbortSignal) => Promise<string>
}

export async function installToolActivator(ctx: Context, config: ToolActivatorConfig): Promise<void> {
  const lifetime = new AbortController()
  const executions = new Map<ToolExecutionToken, ActivationExecution>()
  const hiding = createToolHiding(ctx)
  // Registration is asynchronous in 0.3.0: the host validates the state schema and
  // prepares the drive before the handle answers, so the plugin waits for it rather
  // than presenting a step from a unit that does not exist yet.
  const projection: ProjectionHandle<ActivationHistory> = await ctx.sessionProjections.register({
    key: ACTIVATION_PROJECTION_KEY,
    stateSchema: activationHistorySchema,
    stateVersion: ACTIVATION_VERSION,
    init: emptyActivationHistory,
    apply: foldActivationEvent,
  })
  // An agent's enabled set only grows: activations are permanent, and the catalog
  // that feeds this reads a projection the commit folds on its own schedule. Without
  // the union, an assembly that runs before that fold would re-hide the tool the
  // commit just declared — visible as "I activated it and it disappeared".
  const enabledSeen = new WeakMap<Agent, Set<string>>()
  /**
   * The tools this plugin presents for one agent: every catalog name it manages,
   * and the subset the session may call. The guard reads both, so an inactive name
   * that is still installed answers with its activation hint instead of the host's
   * generic unknown-tool failure.
   */
  const gateState = new WeakMap<Agent, { managed: ReadonlySet<string>, enabled: ReadonlySet<string> }>()

  function syncGateState(agent: Agent, catalog: ToolCatalogItem[], enabled: ReadonlySet<string>): Set<string> {
    const previous = enabledSeen.get(agent)
    const merged = new Set(enabled)
    if (previous !== undefined) {
      for (const name of previous)
        merged.add(name)
    }
    enabledSeen.set(agent, merged)
    gateState.set(agent, { managed: new Set(catalog.flatMap(entry => entry.tools.map(tool => tool.name))), enabled: merged })
    return merged
  }

  /**
   * Present the enabled tools for one agent, never re-hiding what it already saw.
   * The merged set is returned: the discovery catalog has to present exactly what
   * the gate lets the model call, or a tool the gate keeps would be offered as
   * inactive.
   *
   * The mask is registered on the agent's own context, so the model step that
   * captures declarations and every later dispatch read the same answer.
   */
  function applyHiding(agent: Agent, catalog: ToolCatalogItem[], enabled: ReadonlySet<string>): Set<string> {
    const merged = syncGateState(agent, catalog, enabled)
    hiding.sync(agent, catalog, merged)
    return merged
  }

  function presentAgent(agent: Agent): void {
    const policy = policySnapshot()
    const catalog = catalogOf(agent, policy)
    applyHiding(agent, catalog, enabledToolNames(catalog, policy, activatedHistoryOf(agent).activatedToolIds))
  }

  // The mask removes the tool from the agent's scope, so execution is the place an
  // inactive name still arrives: the model can call a schema it saw before the
  // activation that never happened, and the host would answer "unknown tool".
  ctx.effect(() => ctx.tools.guard((exec) => {
    const agent = exec.agent
    if (agent === undefined)
      return undefined
    const state = gateState.get(agent)
    if (state === undefined || !state.managed.has(exec.name) || state.enabled.has(exec.name))
      return undefined
    return `Tool "${exec.name}" is installed but not activated in this session. Call ${ACTIVATOR_TOOL_NAME} with its identifier first, then call it again.`
  }))
  let approval: Context['approval'] | undefined
  let skills: Context['skills'] | undefined
  ctx.inject(['approval'], (owner) => {
    const service = owner.approval
    approval = service
    owner.effect(() => () => {
      if (approval === service)
        approval = undefined
    })
  })
  ctx.inject(['skills'], (owner) => {
    const service = owner.skills
    skills = service
    owner.effect(() => () => {
      if (skills === service)
        skills = undefined
    })
  })
  const tool = createActivatorTool(execute)
  tool.finalizeContent = finalize

  ctx.effect(() => () => {
    lifetime.abort()
    executions.clear()
    hiding.restore()
  })
  // An agent that already existed when this plugin loaded (a restored session) has
  // to be masked from its recovered history before its next step captures
  // declarations, and a new agent has to be masked before its first one. Both run
  // after registration so a restored session never spends a step with only the
  // basic tools visible.
  for (const agent of liveAgents())
    presentAgent(agent)
  ctx.on('agent/created', ({ agent }) => {
    presentAgent(agent)
    return undefined
  })
  ctx.tools.register(tool)
  provideToolActivatorRemote(ctx, policySnapshot, hiding)
  ctx.systemPrompt.variable('tool_activator_context', () => '')
  ctx.systemPrompt.context({
    name: ACTIVATION_CONTEXT_NAME,
    order: ACTIVATION_CONTEXT_ORDER,
    text: '{{tool_activator_context}}',
  })
  ctx.on('system-prompt/assemble', async (_presentation, context, next) => {
    const assembly = await next()
    const policy = policySnapshot()
    if (!context.agent)
      return next()
    const agent = requireAgent(context.agent)
    if (context.scope !== agent)
      throw new Error('dsh-tool-activator requires the exact agent scope for prompt assembly')
    context.signal?.throwIfAborted()
    const catalog = catalogOf(agent, policy)
    const history = historyOf(agent)
    if (ctx.tools.get(ACTIVATOR_TOOL_NAME, agent) === undefined) {
      // Nothing named activate_tools is visible in this scope — a restriction
      // denied it or the host never exposed it. Hiding the discoverable tools
      // would then hand the model a directory it cannot act on, so present the
      // untouched assembly instead.
      return assembly
    }
    // The declarations themselves are provider-owned in 0.3.0; the mask this
    // applies is what withholds an inactive tool from the next captured step.
    const enabled = applyHiding(agent, catalog, enabledToolNames(catalog, policy, history.activatedToolIds))
    const instructions = enabled.has('skill') && ctx.tools.get('skill', agent)
      ? history.activatedSkills.flatMap(skill => skill.instructions === undefined ? [] : [skill.instructions])
      : []
    const sdk = assembly.sections.some(section => section.name === 'tools:sdk' && section.text.length > 0)
      ? await renderSdk(ctx.tools.getAll(agent).filter(definition => definition.name !== 'run_code' && enabled.has(definition.name)))
      : undefined
    return filterPromptAssembly(assembly, catalog, policy, enabled, sdk, instructions)
  })
  ctx.on('tools/result', (exec) => {
    executions.delete(exec.token)
    return undefined
  })
  ctx.on('agent/disposed', ({ agent }) => {
    hiding.forget(agent)
    clearAgent(agent)
  })
  ctx.on('session/event', (session, event) => {
    if (event.type !== 'turn/end')
      return
    for (const [token, value] of executions) {
      if (value.agent.session === session)
        executions.delete(token)
    }
  })

  function policySnapshot(): ToolPolicy {
    const policy = config.get()
    validatePolicy(policy)
    return policy
  }

  /** The agents this host already published, so a restored session is masked before its next step. */
  function liveAgents(): Agent[] {
    const registry = ctx.agents as { list?: unknown }
    if (typeof registry.list === 'function')
      return (registry.list as () => Agent[]).call(ctx.agents)
    return Array.isArray(registry.list) ? registry.list as Agent[] : []
  }

  function requireAgent(agent: Agent | undefined): Agent {
    if (lifetime.signal.aborted || !agent || ctx.agents.get(agent.id) !== agent)
      throw new Error('dsh-tool-activator requires an exact live agent')
    return agent
  }

  function requiresApproval(agent: Agent, policy: ToolPolicy): boolean {
    return policy.requireApproval && ctx.get('sandboxPolicy')?.resolve({ session: agent.session }).mode !== 'danger-full-access'
  }

  function requireExecution(agent: Agent, record: ActivationExecution, signal: AbortSignal): ToolPolicy {
    signal.throwIfAborted()
    requireAgent(agent)
    const policy = policySnapshot()
    const registered = ctx.tools.get(ACTIVATOR_TOOL_NAME, agent)
    if ((requiresApproval(agent, policy) && !record.approved)
      || (registered !== undefined && registered !== tool)
      || (registered === undefined && ctx.get('ptcRuntime') === undefined)) {
      throw new Error('Tool activation is disabled or its configuration changed before the request could commit')
    }
    return policy
  }

  function historyOf(agent: Agent): ActivationHistory {
    if (projection === undefined)
      throw new Error('dsh-tool-activator activation projection is unavailable')
    return projection.stateOf(agent.session)
  }

  /**
   * The activation history this session recovered. An empty history is the safe
   * answer: the gate then hides what was never activated, and the next assembly
   * widens it from the recovered history.
   */
  function activatedHistoryOf(agent: Agent): ActivationHistory {
    try {
      return historyOf(agent)
    }
    catch {
      return emptyActivationHistory()
    }
  }

  /**
   * Every tool this plugin may offer one agent, including the ones the gate keeps
   * out of its scope.
   *
   * The agent's own view is masked, so it only answers for the enabled tools; the
   * unscoped view carries the host's own registrations, and the agent view adds
   * what a per-agent provider offered that agent. The union is what the discovery
   * catalog and the settings page list.
   */
  function knownSchemas(agent: Agent): ToolSchema[] {
    const byName = new Map<string, ToolSchema>()
    for (const definition of scopedSchemas(undefined))
      byName.set(definition.name, definition)
    for (const definition of scopedSchemas(agent))
      byName.set(definition.name, definition)
    return [...byName.values()]
  }

  function scopedSchemas(scope: Agent | undefined): readonly ToolDefinition[] {
    try {
      return scope === undefined ? ctx.tools.getAll() : ctx.tools.getAll(scope)
    }
    catch {
      // A view without a selected root answers nothing, which contributes the same
      // empty catalog as a registry that offers no tools.
      return []
    }
  }

  function catalogOf(agent: Agent, policy: ToolPolicy): ToolCatalogItem[] {
    return buildToolCatalog(knownSchemas(agent), policy)
  }

  async function renderSdk(candidates: readonly ToolDefinition[]): Promise<string> {
    const { renderToolsSdk, renderToolsSdkPy } = await loadToolSdkRenderers()
    const schemas: Parameters<typeof renderToolsSdk>[0] = []
    for (const definition of candidates) {
      if (definition.name === 'run_code')
        continue
      schemas.push({ name: definition.name, description: definition.description, parameters: definition.parameters, output: definition.output.schema })
    }
    const language = ctx.get('ptcRuntime')?.language
    if (language === 'typescript')
      return renderToolsSdk(schemas)
    throw new Error(`dsh-tool-activator cannot present the PTC SDK for language ${String(language)}`)
  }

  async function lookupOptions(agent: Agent, signal: AbortSignal): Promise<SkillViewOptions> {
    const directory = ctx.get('workingDirectory') as DirectoryCapability | undefined
    const cwd = directory && typeof directory.ensure === 'function'
      ? await directory.ensure(agent, signal)
      : agent.session.header.cwd
    signal.throwIfAborted()
    requireAgent(agent)
    return { scope: agent, signal, ...(cwd === undefined ? {} : { cwd }) }
  }

  async function loadSkill(service: Context['skills'], name: string, options: SkillViewOptions): Promise<SkillDefinition | undefined> {
    const summary = (await service.list(options)).find(skill => skill.name === name && skill.invocation.modelInvocable)
    if (!summary || skills !== service)
      return undefined
    const definition = await service.get(name, options)
    return definition?.invocation.modelInvocable ? definition : undefined
  }

  async function execute(args: ActivateToolsParams, exec: ToolRunContext): Promise<ActivationEnvelope> {
    const agent = requireAgent(exec.agent)
    const signal = AbortSignal.any([exec.signal, lifetime.signal])
    signal.throwIfAborted()
    const initialPolicy = policySnapshot()
    const registered = ctx.tools.get(ACTIVATOR_TOOL_NAME, agent)
    if ((registered !== undefined && registered !== tool) || (registered === undefined && ctx.get('ptcRuntime') === undefined))
      throw new Error('Tool activation is disabled by the current plugin configuration or scope')
    const record: ActivationExecution = { agent, identifiers: new Set(args.identifiers), approved: false }
    executions.set(exec.token, record)
    if (requiresApproval(agent, initialPolicy)) {
      const approver = approval
      if (!approver)
        throw new Error('Tool activation requires approval, but the approval service is unavailable')
      const outcome = await approver.request({ agent, toolName: ACTIVATOR_TOOL_NAME, callId: exec.callId, reason: args.reason, signal })
      signal.throwIfAborted()
      if (outcome !== 'allowed-once' || approval !== approver)
        throw new Error(`Tool activation was not approved (${outcome})`)
      record.approved = true
    }
    const policy = requireExecution(agent, record, signal)
    const catalog = catalogOf(agent, policy)
    const history = historyOf(agent)
    const enabled = enabledToolNames(catalog, policy, history.activatedToolIds)
    const active = catalog.filter(entry => entry.tools.every(schema => enabled.has(schema.name))).map(entry => entry.identifier)
    const skillDefinition = ctx.tools.get('skill', agent)
    const skillService = skills
    let skillCall = 0
    const runtime = new ActivatorExecutionRuntime({
      getActivatedToolIds: () => active,
      getToolManifests: async identifiers => catalog.filter(entry => identifiers.includes(entry.identifier)),
      markActivated: () => {},
      ...(enabled.has('skill') && skillDefinition && skillService
        ? {
            activateSkill: async ({ name }: { name: string }): Promise<ActivationResult> => {
              const options = await lookupOptions(agent, signal)
              const skill = await loadSkill(skillService, name, options)
              const current = requireExecution(agent, record, signal)
              const currentEnabled = enabledToolNames(catalogOf(agent, current), current, historyOf(agent).activatedToolIds)
              if (!skill || !currentEnabled.has('skill') || ctx.tools.get('skill', agent) !== skillDefinition || skills !== skillService)
                return { content: `Skill ${name} is not available.`, success: false }
              const batch = await ctx.tools.execute({
                agent,
                signal,
                calls: [{
                  type: 'tool-call',
                  id: ToolCallId(`${exec.callId}:skill:${++skillCall}`),
                  name: 'skill',
                  arguments: JSON.stringify({ name }),
                }],
              })
              requireExecution(agent, record, signal)
              const outcome = batch.results[0]?.result
              if (outcome === undefined)
                return { content: `Skill ${name} is not available.`, success: false }
              if (outcome.isError)
                return { content: outcome.error.message, success: false }
              const instructions = outcome.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n\n')
              return {
                content: `Skill ${name} activated. Usage instructions for the activated items are in the system prompt.`,
                success: true,
                state: {
                  id: skill.name,
                  name: skill.name,
                  description: skill.description,
                  source: skill.source,
                  title: skill.name,
                  hasResources: skill.resourceBase !== undefined,
                  provider: skill.provider,
                  instructions,
                },
              }
            },
          }
        : {}),
    })
    const result = activationEnvelope(await runtime.activateTools(args))
    requireExecution(agent, record, signal)
    return result
  }

  function finalize(exec: Readonly<ToolExecution>, result: Readonly<ToolExecutionResult>): ContentBlock[] | undefined {
    if (result.isError)
      return undefined
    try {
      const issued = executions.get(exec.token)
      const agent = requireAgent(exec.agent)
      const policy = policySnapshot()
      const registered = ctx.tools.get(ACTIVATOR_TOOL_NAME, agent)
      if (!issued || issued.agent !== agent || exec.signal.aborted
        || (requiresApproval(agent, policy) && !issued.approved)
        || (registered !== undefined && registered !== tool)
        || (registered === undefined && ctx.get('ptcRuntime') === undefined)) {
        return [{ type: 'text', text: 'Tool activation was not committed because the live scope, approval, or configuration changed. Retry after checking the current tool catalog.' }]
      }
      const activation = parseActivation(result.value)
      if (!activation?.success)
        return undefined
      const catalog = catalogOf(agent, policy)
      const available = new Set(catalog.map(item => item.identifier))
      const enabled = enabledToolNames(catalog, policy, historyOf(agent).activatedToolIds)
      const accepted: ActivationEnvelope = {
        ...activation,
        state: {
          ...activation.state,
          activatedTools: activation.state.activatedTools.filter(item => issued.identifiers.has(item.identifier) && available.has(item.identifier)),
          activatedSkills: activation.state.activatedSkills.filter(item => issued.identifiers.has(item.name) && enabled.has('skill') && ctx.tools.get('skill', agent)),
        },
      }
      const history = mergeActivation(historyOf(agent), accepted)
      const receipt: ActivationReceipt = {
        ...accepted,
        authorized: true,
        approvalRequired: requiresApproval(agent, policy),
        commit: {
          producer: ACTIVATION_PRODUCER,
          version: ACTIVATION_VERSION,
          callId: exec.callId,
          activatedToolIds: history.activatedToolIds.filter(id => available.has(id)),
          activatedSkills: history.activatedSkills,
        },
      }
      // The commit is what this session may now call, and the next step captures its
      // declarations before assembling: mask from the merged history here instead of
      // waiting for a fold that has not happened yet.
      applyHiding(agent, catalog, enabledToolNames(catalog, policy, history.activatedToolIds))
      return activationContent(receipt)
    }
    catch {
      return [{ type: 'text', text: 'Tool activation was not committed because its final state could not be validated. Retry after checking the current tool catalog.' }]
    }
  }

  function clearAgent(agent: Agent): void {
    for (const [token, value] of executions) {
      if (value.agent === agent)
        executions.delete(token)
    }
  }
}
