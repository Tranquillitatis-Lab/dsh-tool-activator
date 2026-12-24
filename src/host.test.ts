import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import type { PromptPresentation } from '@deepseek-ai/dsh-system-prompt'
import type { ToolDefinition, ToolExecutionResult, ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { ToolActivatorConfig } from './config'
import type { ToolPolicy } from './shared'
import type { ActivationCatalog, ActivationReceipt } from './types'
import { describe, expect, it } from 'vitest'
import { receiptFromContent } from './activation'
import { ACTIVATION_CONTEXT_NAME, SETTINGS_REMOTE_NAMESPACE } from './constants'
import { emptyActivationHistory } from './history'
import { installToolActivator } from './host'
import { DEFAULT_POLICY } from './shared'

async function host(overrides: Partial<ToolPolicy> = {}) {
  let policy: ToolPolicy = { ...DEFAULT_POLICY, requireApproval: false, ...overrides }
  const registry = new Map<string, ToolSchema>()
  const presetRegistry = new Map<string, ToolSchema>()
  const agents = new Map<string, Agent>()
  const masks = new Map<Agent, readonly string[]>()
  const provided = new Map<string, unknown>()
  let tool: ToolDefinition
  let assemble: (input: PromptPresentation, context: { agent: Agent, scope: Agent }, next: () => Promise<PromptPresentation>) => Promise<PromptPresentation>
  const ctx = {
    agents: {
      get: (id: string) => agents.get(id),
      list: () => [...agents.values()],
    },
    tools: {
      getAll: (agent?: Agent) => [...agent === undefined ? registry.values() : [...presetRegistry.values(), ...registry.values()]]
        .filter(entry => !agent || !masks.get(agent)?.includes(entry.name)),
      get: (name: string, agent?: Agent) => agent && masks.get(agent)?.includes(name)
        ? undefined
        : presetRegistry.get(name) ?? registry.get(name),
      register: (definition: ToolDefinition) => {
        tool = definition
        registry.set(tool.name, tool)
      },
      restrict: () => {},
      guard: () => {},
    },
    sessionProjections: { register: async () => ({ stateOf: emptyActivationHistory }) },
    systemPrompt: { context: () => {}, variable: () => {} },
    on: (event: string, listener: typeof assemble) => {
      if (event === 'system-prompt/assemble')
        assemble = listener
    },
    inject: () => {},
    provide: (key: string, value: unknown) => {
      provided.set(key, value)
    },
    effect: (install: () => void) => install(),
  }
  await installToolActivator(ctx as unknown as Context, { get: () => policy } as ToolActivatorConfig)

  function agent(id: string): Agent {
    const owner = { id, ctx: {} } as unknown as Agent
    const restrict = ({ deny }: { deny: string[] }): (() => void) => {
      masks.set(owner, deny)
      return () => masks.delete(owner)
    }
    ;(owner.ctx as { tools: { restrict: typeof restrict } }).tools = { restrict }
    agents.set(id, owner)
    return owner
  }

  function add(name: string): void {
    registry.set(name, { name, description: `${name} description`, parameters: {} })
  }

  function addPreset(name: string): void {
    presetRegistry.set(name, { name, description: `${name} description`, parameters: {} })
  }

  async function prompt(agent: Agent): Promise<string> {
    const input = { sections: [], variables: {}, contexts: [{ name: ACTIVATION_CONTEXT_NAME, text: '' }] }
    const output = await assemble(input, { agent, scope: agent }, async () => input)
    return String(output.variables.tool_activator_context)
  }

  function catalog(): ActivationCatalog {
    const remote = provided.get(SETTINGS_REMOTE_NAMESPACE) as { catalog: () => ActivationCatalog } | undefined
    if (remote === undefined)
      throw new Error('tool activator remote was not provided')
    return remote.catalog()
  }

  function visible(agent: Agent): string[] {
    return ctx.tools.getAll(agent).map(entry => entry.name)
  }

  function setPolicy(next: Partial<ToolPolicy>): void {
    policy = { ...policy, ...next }
  }

  let call = 0
  async function start(agent: Agent, ...identifiers: string[]) {
    const signal = new AbortController().signal
    const exec = { agent, signal, token: Symbol('execution'), callId: `call-${++call}` } as ToolRunContext
    const value = await tool.execute({ identifiers, reason: 'test' }, exec)
    return (): ActivationReceipt | undefined => {
      const result = { isError: false, value, content: [] } as ToolExecutionResult
      return receiptFromContent(tool.finalizeContent!(exec, result) ?? [])
    }
  }

  return { add, addPreset, agent, catalog, prompt, registry, setPolicy, start, visible }
}

describe('activate_tools catalog notifications', () => {
  it('reports the net changes since discovery once per agent, including a removed masked tool', async () => {
    const { add, agent, prompt, registry, start } = await host()
    const a = agent('a')
    const b = agent('b')
    add('old')
    add('read')
    await prompt(a)
    await prompt(b)
    add('temporary')
    await prompt(a)
    registry.delete('temporary')
    registry.delete('old')
    add('search')
    registry.get('read')!.description = 'Updated description'
    expect(await prompt(a)).not.toContain('identifier="old"')
    expect(await prompt(a)).not.toContain('Tool catalog changes')

    const diff = 'Tool catalog changes - added: search; removed: old; changed: read.'
    const receipt = (await start(a, 'old'))()!
    expect(receipt.content).toBe(`\nNot found: old\n${diff}`)
    expect(receipt.state.notFound).toEqual(['old'])
    expect(receipt.commit.activatedToolIds).toEqual([])
    expect((await start(a, 'search'))()?.content).not.toContain('Tool catalog changes')
    expect((await start(b, 'read'))()?.content).toContain(diff)
    registry.delete('search')
    expect((await start(a, 'read'))()?.content).toContain('Tool catalog changes - removed: search.')
  })

  it('does not consume changes on failure or double-report them for overlapping calls', async () => {
    const { add, agent, start } = await host()
    const owner = agent('owner')
    add('read')
    expect((await start(owner, 'read'))()?.content).not.toContain('Tool catalog changes')
    add('search')
    expect((await start(owner))()).toBeUndefined()
    const first = await start(owner, 'read')
    const second = await start(owner, 'read')
    add('write')
    expect(second()?.content).toContain('Tool catalog changes - added: search, write.')
    expect(first()?.content).not.toContain('Tool catalog changes')
  })
})

describe('activate_tools prompt catalog', () => {
  it('keeps the discovery catalog stable across prompt assemblies when preset tools are masked', async () => {
    const { add, addPreset, agent, prompt } = await host()
    for (const name of ['read', 'glob', 'grep', 'write', 'edit', 'skill', 'ask_user_question', 'todo_write'])
      addPreset(name)
    add('team_task_list')
    for (const name of ['apply_patch', 'job_kill', 'schedule_create'])
      addPreset(name)
    const owner = agent('owner')

    const snapshots = [await prompt(owner), await prompt(owner), await prompt(owner)]
    for (const snapshot of snapshots) {
      expect(snapshot).toContain('identifier="apply_patch"')
      expect(snapshot).toContain('identifier="job_kill"')
      expect(snapshot).toContain('identifier="schedule_create"')
      expect(snapshot).toContain('identifier="team_task_list"')
    }
    expect(snapshots[1]).toBe(snapshots[0])
    expect(snapshots[2]).toBe(snapshots[0])
  })
})

describe('settings tool catalog', () => {
  it('still lists global inactive tools when no agent is live', async () => {
    const { add, catalog } = await host()
    add('read')
    add('apply_patch')

    expect(catalog().entries.find(entry => entry.identifier === 'apply_patch')).toMatchObject({
      name: 'apply_patch',
      tools: ['apply_patch'],
    })
  })

  it('keeps preset-only inactive tools listed after the agent mask hides them', async () => {
    const { add, addPreset, agent, catalog, prompt, visible } = await host()
    add('read')
    addPreset('history_list')
    addPreset('context_compact')
    const owner = agent('owner')

    const discovery = await prompt(owner)
    expect(discovery).toContain('identifier="history_list"')
    expect(discovery).toContain('identifier="context_compact"')
    expect(visible(owner)).not.toContain('history_list')
    expect(visible(owner)).not.toContain('context_compact')

    const settings = catalog()
    expect(settings.entries.find(entry => entry.identifier === 'history_list')).toMatchObject({
      name: 'history_list',
      tools: ['history_list'],
    })
    expect(settings.entries.find(entry => entry.identifier === 'context_compact')).toMatchObject({
      name: 'context_compact',
      tools: ['context_compact'],
    })
    expect(settings.basicTools).toEqual(DEFAULT_POLICY.basicTools)
    expect(visible(owner)).not.toContain('history_list')
    expect(visible(owner)).not.toContain('context_compact')
  })

  it('exposes grouped preset-only tools as pending until their group is activated', async () => {
    const { add, addPreset, agent, catalog, prompt, setPolicy, start, visible } = await host()
    add('read')
    addPreset('history_list')
    addPreset('context_compact')
    const owner = agent('owner')
    await prompt(owner)
    setPolicy({
      groups: [{ identifier: 'weave', name: 'Weave', description: '', tools: ['history_list', 'context_compact'], sections: [] }],
    })

    const pending = catalog()
    expect(pending.entries.find(entry => entry.identifier === 'weave')).toMatchObject({
      name: 'Weave',
      tools: ['context_compact', 'history_list'],
    })
    expect(pending.entries.some(entry => entry.tools.includes('history_list') && entry.identifier !== 'weave')).toBe(false)
    expect(pending.basicTools).not.toContain('history_list')
    expect(pending.basicTools).not.toContain('context_compact')
    expect(visible(owner)).not.toContain('history_list')
    expect(visible(owner)).not.toContain('context_compact')
    const discovery = await prompt(owner)
    expect(discovery).toContain('identifier="weave"')
    expect(discovery).not.toContain('identifier="history_list"')
    expect(discovery).not.toContain('identifier="context_compact"')

    const receipt = (await start(owner, 'weave'))()!
    expect(receipt.state.activatedTools.map(tool => tool.identifier)).toEqual(['weave'])
    expect(receipt.commit.activatedToolIds).toEqual(['weave'])
    expect(visible(owner)).toContain('history_list')
    expect(visible(owner)).toContain('context_compact')
    expect(catalog().basicTools).not.toContain('history_list')
    expect(catalog().basicTools).not.toContain('context_compact')
  })
})
