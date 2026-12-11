import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-ptc-runtime'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type { SkillDefinition, SkillViewOptions } from '@deepseek-ai/dsh-skill'
import type { ToolDefinition, ToolExecution, ToolExecutionResult, ToolRunContext } from '@deepseek-ai/dsh-tools'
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

interface PtcReceipt {
  agent: Agent
  rootCallId: string
  receipt: ActivationReceipt
}

interface DirectoryCapability {
  ensure: (agent: Agent, signal?: AbortSignal) => Promise<string>
}

export async function installToolActivator(ctx: Context, config: ToolActivatorConfig): Promise<void> {
  const lifetime = new AbortController()
  const executions = new Map<symbol, ActivationExecution>()
  const receipts = new Map<string, PtcReceipt>()
  const hiding = createToolHiding(ctx)
  /**
   * The tools this plugin presents for one agent: every catalog name it manages,
   * and the subset the session may call. The guard reads both, so a tool the gate
   * only deferred is still refused at execution until its activation commits.
   */
  const gateState = new WeakMap<Agent, { managed: ReadonlySet<string>, enabled: ReadonlySet<string> }>()

  function syncGateState(agent: Agent, catalog: ToolCatalogItem[], enabled: ReadonlySet<string>): Set<string> {
    const current = new Set(enabled)
    gateState.set(agent, { managed: new Set(catalog.flatMap(entry => entry.tools.map(tool => tool.name))), enabled: current })
    return current
  }

  /**
   * Present exactly the enabled tools for one agent. The admission has to match
   * the configuration and the committed activation history, or a tool the policy
   * removed would stay visible.
   */
  function applyHiding(agent: Agent, catalog: ToolCatalogItem[], enabled: ReadonlySet<string>): Set<string> {
    const current = syncGateState(agent, catalog, enabled)
    hiding.sync(agent, catalog, current)
    return current
  }

  // A step resolves its tool set BEFORE it assembles, so an agent that already
  // existed when this plugin loaded (a restored session) would spend its first
  // step with every tool admitted — the assembly hook then narrows them, which is
  // the one-step-late "tools added, then removed" flicker. Resolving the
  // allow-list inside the admission makes the first resolution correct no matter
  // who created the agent or when this plugin loaded.
  hiding.setGateResolver((agent) => {
    const policy = policySnapshot()
    const catalog = catalogOf(agent, policy)
    // A PTC root exposes the activator only as a program binding, so an
    // undefined native registration means a restriction denied it: hiding the
    // rest would hand the model a directory it cannot act on.
    const registered = ctx.tools.get(ACTIVATOR_TOOL_NAME, agent)
    if (registered === undefined && ctx.get('ptcRuntime') === undefined) {
      hiding.reset(agent)
      return
    }
    applyHiding(agent, catalog, enabledToolNames(catalog, policy, activatedHistoryOf(agent).activatedToolIds))
  })
  // A deferred declaration is only offered to the model once its activation
  // commits. Until then the tool is still in the admission — that is what keeps
  // the head stable — so execution is where an inactive tool has to be refused.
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
    receipts.clear()
  })
  const projection = await ctx.sessionProjections.register<string, ActivationHistory>({
    key: ACTIVATION_PROJECTION_KEY,
    stateSchema: activationHistorySchema,
    stateVersion: ACTIVATION_VERSION,
    init: emptyActivationHistory,
    apply: foldActivationEvent,
  })
  ctx.tools.register(tool)
  provideToolActivatorRemote(ctx, policySnapshot, hiding)
  ctx.systemPrompt.variable('tool_activator_context', () => '')
  ctx.systemPrompt.context({
    name: ACTIVATION_CONTEXT_NAME,
    order: ACTIVATION_CONTEXT_ORDER,
    text: '{{tool_activator_context}}',
  })
  ctx.on('system-prompt/assemble', async (_assembly, context, next) => {
    const policy = policySnapshot()
    if (!context.agent)
      return next()
    const agent = requireAgent(context.agent)
    if (context.scope !== agent)
      throw new Error('dsh-tool-activator requires the exact agent scope for prompt assembly')
    context.signal?.throwIfAborted()
    const catalog = catalogOf(agent, policy)
    const history = historyOf(agent)
    const computed = enabledToolNames(catalog, policy, history.activatedToolIds)
    // A PTC root exposes the activator only as a program binding, so `get`
    // legitimately returns undefined there; only a native denial (no PTC runtime)
    // means the model has no activator to call.
    const activatorVisible = ctx.tools.get(ACTIVATOR_TOOL_NAME, agent) !== undefined || ctx.get('ptcRuntime') !== undefined
    // The admission is decided BEFORE the provider derives this step's
    // declarations, so an activation and a configuration removal both reach the
    // same assembly. Nothing named activate_tools visible in this scope means a
    // restriction denied it; hiding the discoverable tools would then hand the
    // model a directory it cannot act on.
    const enabled = activatorVisible ? applyHiding(agent, catalog, computed) : computed
    const assembly = await next()
    if (!activatorVisible)
      return assembly
    const instructions = enabled.has('skill') && ctx.tools.get('skill', agent)
      ? history.activatedSkills.flatMap(skill => skill.instructions === undefined ? [] : [skill.instructions])
      : []
    const sdk = ctx.get('ptcRuntime') === undefined
      ? undefined
      : await renderSdk(agent, definitionsOf(agent).filter(definition => definition.name !== 'run_code' && enabled.has(definition.name)))
    return filterPromptAssembly(assembly, catalog, policy, enabled, sdk, instructions)
  })
  ctx.on('tools/ptc-dispatch-log', async (dispatch, next) => {
    const content = await next()
    const record = receipts.get(dispatch.subCallId)
    if (!record)
      return content
    receipts.delete(dispatch.subCallId)
    if (dispatch.isError || dispatch.name !== ACTIVATOR_TOOL_NAME || dispatch.agent !== record.agent
      || dispatch.exec.rootCallId !== record.rootCallId
      || lifetime.signal.aborted || ctx.agents.get(record.agent.id) !== record.agent) {
      return content
    }
    return activationContent(record.receipt)
  }, { prepend: true })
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
    for (const [callId, value] of receipts) {
      if (value.agent.session === session)
        receipts.delete(callId)
    }
  })

  function policySnapshot(): ToolPolicy {
    const policy = config.get()
    validatePolicy(policy)
    return policy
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
   * Every tool this agent could activate.
   *
   * A PTC root exposes only its program entry through `getAll(agent)`; the
   * registrations the programs bind are not entries, so the unscoped root is
   * unioned in. The reverse keeps per-agent registrations visible on a native
   * root.
   */
  function definitionsOf(agent: Agent): readonly ToolDefinition[] {
    const byName = new Map<string, ToolDefinition>()
    // A PTC root exposes only its program entry through `getAll(agent)`; the
    // programs' bindings are not entries, so the unscoped root is unioned in.
    // A native root needs no union: `getAll(agent)` already applies the
    // scope's restrictions.
    if (ctx.get('ptcRuntime') !== undefined) {
      for (const definition of hiding.catalog())
        byName.set(definition.name, definition)
    }
    for (const definition of hiding.catalog(agent))
      byName.set(definition.name, definition)
    return [...byName.values()]
  }

  function catalogOf(agent: Agent, policy: ToolPolicy): ToolCatalogItem[] {
    return buildToolCatalog(definitionsOf(agent), policy)
  }

  async function renderSdk(agent: Agent, candidates: readonly ToolDefinition[]): Promise<string> {
    const { renderToolsSdk } = await loadToolSdkRenderers()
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
              const result = await ctx.tools.execute({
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
              const outcome = result.results[0]?.result
              if (outcome === undefined)
                return { content: `Skill ${name} did not produce a result.`, success: false }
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
      if (exec.rootCallId !== exec.callId)
        receipts.set(exec.callId, { agent, rootCallId: exec.rootCallId, receipt })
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
    for (const [callId, value] of receipts) {
      if (value.agent === agent)
        receipts.delete(callId)
    }
  }
}
