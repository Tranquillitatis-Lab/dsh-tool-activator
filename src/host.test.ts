import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import type { PromptPresentation } from '@deepseek-ai/dsh-system-prompt'
import type { ToolDefinition, ToolExecutionResult, ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { ToolActivatorConfig } from './config'
import type { ActivationReceipt } from './types'
import { describe, expect, it } from 'vitest'
import { receiptFromContent } from './activation'
import { ACTIVATION_CONTEXT_NAME } from './constants'
import { emptyActivationHistory } from './history'
import { installToolActivator } from './host'
import { DEFAULT_POLICY } from './shared'

async function host() {
  const registry = new Map<string, ToolSchema>()
  const presetRegistry = new Map<string, ToolSchema>()
  const agents = new Map<string, Agent>()
  const masks = new Map<Agent, readonly string[]>()
  let tool: ToolDefinition
  let assemble: (input: PromptPresentation, context: { agent: Agent, scope: Agent }, next: () => Promise<PromptPresentation>) => Promise<PromptPresentation>
  const ctx = {
    agents: { get: (id: string) => agents.get(id) },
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
    provide: () => {},
    effect: (install: () => void) => install(),
  }
  await installToolActivator(ctx as unknown as Context, { get: () => ({ ...DEFAULT_POLICY, requireApproval: false }) } as ToolActivatorConfig)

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

  return { add, addPreset, agent, prompt, registry, start }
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
