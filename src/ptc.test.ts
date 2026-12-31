import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import type { PromptPresentation } from '@deepseek-ai/dsh-system-prompt'
import type { ToolSdkSchema } from '@deepseek-ai/dsh-tool-registry-ptc'
import type { ToolDefinition, ToolExecution, ToolExecutionResult, ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { ToolActivatorConfig } from './config'
import type { ActivationReceipt } from './types'
import { renderToolsSdk } from '@deepseek-ai/dsh-tool-registry-ptc'
import { describe, expect, it } from 'vitest'
import { receiptFromContent } from './activation'
import { ACTIVATION_CONTEXT_NAME } from './constants'
import { emptyActivationHistory } from './history'
import { installToolActivator } from './host'
import { filterPtcSdkText, parsePtcSdkBindings } from './ptc'
import { DEFAULT_POLICY } from './shared'

const SDK_MARKER = '## Writing code for run_code'

function sdkSchemas(): ToolSdkSchema[] {
  return [
    {
      name: 'read',
      description: 'Read a file',
      parameters: { type: 'object', properties: { file_path: { type: 'string', description: 'The file path' } }, required: ['file_path'] },
      output: { type: 'object', properties: { content: { type: 'string' } }, required: ['content'] },
    },
    {
      name: 'write',
      description: 'Write a file',
      parameters: { type: 'object', properties: { file_path: { type: 'string' }, content: { type: 'string' } }, required: ['file_path', 'content'] },
      output: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
    },
    {
      name: 'activate_tools',
      description: 'Activate tools',
      parameters: { type: 'object', properties: { identifiers: { type: 'array', items: { type: 'string' } }, reason: { type: 'string' } }, required: ['identifiers', 'reason'] },
      output: { type: 'object', additionalProperties: true, properties: { success: { type: 'boolean' } } },
    },
  ]
}

describe('pTC SDK text parsing', () => {
  it('extracts binding names and top-level JSDoc descriptions', () => {
    const sdk = renderToolsSdk(sdkSchemas())
    const parsed = parsePtcSdkBindings(sdk)
    expect(parsed.names).toEqual(['activate_tools', 'read', 'write'])
    expect(parsed.descriptions.get('read')).toBe('Read a file')
    expect(parsed.descriptions.get('write')).toBe('Write a file')
    expect(parsed.descriptions.get('read')).not.toContain('The file path')
  })

  it('filters both interface maps to enabled bindings without inventing schemas', () => {
    const sdk = renderToolsSdk(sdkSchemas())
    const filtered = filterPtcSdkText(sdk, new Set(['activate_tools', 'read']))
    expect(parsePtcSdkBindings(filtered).names).toEqual(['activate_tools', 'read'])
    expect(filtered).toContain('Read a file')
    expect(filtered).not.toContain('Write a file')
    expect(filtered).not.toContain('tool `write`')
    expect(filtered).toContain('## Writing code for run_code')
    expect(filtered).toContain('tools.read:')

    const empty = filterPtcSdkText(sdk, new Set(['activate_tools']))
    expect(parsePtcSdkBindings(empty).names).toEqual(['activate_tools'])
  })

  it('leaves unknown interface shapes untouched', () => {
    const text = 'no interfaces here'
    expect(parsePtcSdkBindings(text).names).toEqual([])
    expect(filterPtcSdkText(text, new Set(['read']))).toBe(text)
  })

  it('parses and filters the 0.4.1-alpha.1 interface format', () => {
    const sdk = [
      '## Writing code for run_code',
      '```ts',
      'interface ToolArgsMap {',
      '  /** Read a file */',
      '  read: {',
      '    /** The file path */',
      '    file_path: string;',
      '  } & Record<string, JsonValue>;',
      '  /** Write a file */',
      '  write: {',
      '    content: string;',
      '  } & Record<string, JsonValue>;',
      '}',
      '',
      'interface ToolOutputMap {',
      '  read: string;',
      '  write: boolean;',
      '}',
      '```',
    ].join('\n')
    const parsed = parsePtcSdkBindings(sdk)
    expect(parsed.names).toEqual(['read', 'write'])
    expect(parsed.descriptions.get('read')).toBe('Read a file')
    expect(parsed.descriptions.get('read')).not.toContain('The file path')
    const filtered = filterPtcSdkText(sdk, new Set(['read']))
    expect(parsePtcSdkBindings(filtered).names).toEqual(['read'])
    expect(filtered).not.toContain('  write:')
    expect(filtered).toContain('  read: string;')
  })
})

async function ptcHost(options: { registrationReader: boolean, activated?: string[] }) {
  const policy = { ...DEFAULT_POLICY, requireApproval: false }
  const bindings = new Map<string, ToolDefinition>()
  const agents = new Map<string, Agent>()
  const masks = new Map<Agent, ReadonlySet<string>>()
  const guards: Array<(exec: ToolExecution) => string | undefined> = []
  const provided = new Map<string, unknown>()
  let tool: ToolDefinition
  let assemble: (input: PromptPresentation, context: { agent: Agent, scope: Agent }, next: () => Promise<PromptPresentation>) => Promise<PromptPresentation>
  const runCode: ToolSchema = { name: 'run_code', description: 'Program entry', parameters: {} }

  const readBinding = (name: string, agent?: Agent): ToolDefinition | undefined => {
    const binding = bindings.get(name)
    if (binding === undefined)
      return undefined
    if (agent !== undefined && masks.get(agent)?.has(name))
      return undefined
    return binding
  }

  const ctx = {
    agents: {
      get: (id: string) => agents.get(id),
      list: () => [...agents.values()],
    },
    tools: {
      getAll: () => [runCode],
      get: (name: string) => name === 'run_code' ? runCode : undefined,
      ...(options.registrationReader ? { getRegistration: readBinding } : {}),
      register: (definition: ToolDefinition) => {
        tool = definition
        bindings.set(definition.name, definition)
      },
      restrict: () => {},
      guard: (guard: (exec: ToolExecution) => string | undefined) => {
        guards.push(guard)
        return () => {}
      },
    },
    sessionProjections: {
      register: async () => ({
        stateOf: () => ({ ...emptyActivationHistory(), activatedToolIds: [...(options.activated ?? [])] }),
      }),
    },
    systemPrompt: { context: () => {}, variable: () => {} },
    on: (event: string, listener: typeof assemble) => {
      if (event === 'system-prompt/assemble')
        assemble = listener
    },
    inject: () => {},
    get: (name: string) => name === 'ptcRuntime' ? { language: 'typescript', programFormat: 'function-body' } : undefined,
    provide: (key: string, value: unknown) => {
      provided.set(key, value)
    },
    effect: (install: () => void) => install(),
  }
  await installToolActivator(ctx as unknown as Context, { get: () => policy } as ToolActivatorConfig)

  function agent(id: string): Agent {
    const owner = { id, ctx: {} } as unknown as Agent
    const restrict = ({ deny }: { deny: string[] }): (() => void) => {
      masks.set(owner, new Set(deny))
      return () => masks.delete(owner)
    }
    ;(owner.ctx as { tools: { restrict: typeof restrict } }).tools = { restrict }
    agents.set(id, owner)
    return owner
  }

  function add(name: string, description = `${name} description`): void {
    const definition = {
      name,
      description,
      parameters: { type: 'object', properties: {}, required: [] },
      output: { schema: { type: 'string' }, render: (_args: unknown, value: unknown) => [{ type: 'text', text: String(value) }] },
      execute: async () => 'ok',
    } as unknown as ToolDefinition
    bindings.set(name, definition)
  }

  function hostSdk(owner: Agent): string {
    const visible = [...bindings.values()].filter(binding => !masks.get(owner)?.has(binding.name) && binding.name !== 'run_code')
    return renderToolsSdk(visible.map(binding => ({
      name: binding.name,
      description: binding.description,
      parameters: binding.parameters,
      output: binding.output.schema,
    })))
  }

  async function prompt(owner: Agent): Promise<string> {
    const input: PromptPresentation = {
      sections: [
        { name: 'identity', order: 0, text: 'identity' },
        { name: 'tools:sdk', order: 5000, text: hostSdk(owner) },
      ],
      variables: {},
      contexts: [{ name: ACTIVATION_CONTEXT_NAME, text: '' }],
    }
    const output = await assemble(input, { agent: owner, scope: owner }, async () => input)
    return String(output.variables.tool_activator_context)
  }

  function sdkFromPrompt(text: string): string {
    const index = text.indexOf(SDK_MARKER)
    return index === -1 ? '' : text.slice(index)
  }

  function checkGuard(owner: Agent, name: string): string | undefined {
    for (const guard of guards) {
      const denial = guard({ agent: owner, name } as ToolExecution)
      if (denial !== undefined)
        return denial
    }
    return undefined
  }

  function catalog() {
    const remote = provided.get('toolActivator') as { catalog: () => { entries: Array<{ identifier: string, tools: string[] }> } } | undefined
    if (remote === undefined)
      throw new Error('tool activator remote was not provided')
    return remote.catalog()
  }

  let call = 0
  async function activate(owner: Agent, ...identifiers: string[]) {
    const signal = new AbortController().signal
    const exec = { agent: owner, signal, token: Symbol('execution'), callId: `call-${++call}` } as ToolRunContext
    const value = await tool.execute({ identifiers, reason: 'test' }, exec)
    const result = { isError: false, value, content: [] } as ToolExecutionResult
    const content = tool.finalizeContent!(exec as unknown as ToolExecution, result) ?? []
    return receiptFromContent(content) as ActivationReceipt | undefined
  }

  return { add, agent, activate, bindings, catalog, checkGuard, maskOf: (owner: Agent) => masks.get(owner), prompt, sdkFromPrompt }
}

describe.each([
  { label: 'with getRegistration (DSH 0.4.1)', registrationReader: true },
  { label: 'with SDK-text fallback (DSH 0.4.0)', registrationReader: false },
])('pTC root activation ($label)', ({ registrationReader }) => {
  it('hides inactive bindings from the first SDK, activates on activate_tools, and rejects unactivated calls', async () => {
    const host = await ptcHost({ registrationReader })
    host.add('read')
    host.add('write')
    host.add('glob')
    const owner = host.agent('owner')
    host.add('later')

    const first = await host.prompt(owner)
    const firstSdk = host.sdkFromPrompt(first)
    expect(firstSdk).toContain('activate_tools')
    expect(firstSdk).toContain('read')
    expect(firstSdk).toContain('write')
    expect(firstSdk).not.toContain('later')
    expect(first).toContain('<tool identifier="later"')
    expect(first).not.toContain('identifier="activate_tools"')
    expect(host.maskOf(owner)?.has('later')).toBe(true)
    expect(host.maskOf(owner)?.has('read')).toBe(false)
    expect(host.maskOf(owner)?.has('activate_tools')).toBe(false)
    expect(host.checkGuard(owner, 'later')).toContain('not activated')
    expect(host.checkGuard(owner, 'activate_tools')).toBeUndefined()

    const receipt = await host.activate(owner, 'later')
    expect(receipt?.success).toBe(true)
    expect(receipt?.state.activatedTools.map(item => item.identifier)).toEqual(['later'])
    expect(host.maskOf(owner)?.has('later') ?? false).toBe(false)
    expect(host.checkGuard(owner, 'later')).toBeUndefined()

    const second = await host.prompt(owner)
    const secondSdk = host.sdkFromPrompt(second)
    expect(secondSdk).toContain('activate_tools')
    expect(secondSdk).toContain('read')
    expect(secondSdk).toContain('later')
    expect(second).not.toContain('<tool identifier="later"')
    expect(second).toContain('<activated_tool identifier="later">')
  })

  it('restores activated bindings from projection history and lists bindings in the settings catalog', async () => {
    const host = await ptcHost({ registrationReader, activated: ['later'] })
    host.add('read')
    host.add('write')
    host.add('search')
    host.add('later')
    const owner = host.agent('owner')

    const first = await host.prompt(owner)
    const firstSdk = host.sdkFromPrompt(first)
    expect(firstSdk).toContain('tools.later')
    expect(firstSdk).toContain('tools.write')
    expect(firstSdk).not.toContain('tools.search')
    expect(host.maskOf(owner)?.has('search')).toBe(true)
    expect(host.maskOf(owner)?.has('later') ?? false).toBe(false)

    const settings = host.catalog()
    expect(settings.entries.map(entry => entry.identifier)).toEqual(expect.arrayContaining(['later', 'read', 'search', 'write']))
  })
})
