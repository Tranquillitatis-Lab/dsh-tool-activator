import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { ApprovalOutcome } from '@deepseek-ai/dsh-user-approval/types'
import type { ActivatedSkillInfo, ActivationEnvelope, ActivationHistory, ActivationReceipt } from './types'
import { MessageId, ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionSeq } from '@deepseek-ai/dsh-session/types'
import { ApprovalRequestId } from '@deepseek-ai/dsh-user-approval/types'
import { describe, expect, it } from 'vitest'
import { activationHistorySchema } from './activation'
import { emptyActivationHistory, foldActivationEvent, mergeActivation } from './history'

function skill(id: string, title = id): ActivatedSkillInfo {
  return { id, name: id, title, source: 'user', description: `${title} description`, hasResources: false }
}

function envelope(identifiers: readonly string[] = ['files'], skills: ActivatedSkillInfo[] = []): ActivationEnvelope {
  return {
    producer: 'dsh-tool-activator',
    version: 1,
    content: 'Successfully activated tools: real_api.',
    success: true,
    state: {
      activatedTools: identifiers.map(identifier => ({ identifier, name: identifier, apiCount: 1 })),
      activatedSkills: skills,
      alreadyActive: [],
      notFound: [],
    },
  }
}

function receipt(callId: string, identifiers: readonly string[] = ['files'], skills: ActivatedSkillInfo[] = [], approvalRequired = false): ActivationReceipt {
  return {
    ...envelope(identifiers, skills),
    authorized: true,
    approvalRequired,
    commit: {
      producer: 'dsh-tool-activator',
      version: 1,
      callId,
      activatedToolIds: [...identifiers],
      activatedSkills: skills,
    },
  }
}

function callEvent(callId: string, name = 'activate_tools', argumentsValue = '{"identifiers":["files"],"reason":"Read files"}'): SessionEvent<'tool/call'> {
  return {
    type: 'tool/call',
    seq: SessionSeq(0),
    time: 1000,
    data: { turn: 1, step: 1, callId: ToolCallId(callId), name, arguments: argumentsValue },
  }
}

function requestedCall(callId: string, identifiers: readonly string[], reason = 'Activate requested capabilities'): SessionEvent<'tool/call'> {
  return callEvent(callId, 'activate_tools', JSON.stringify({ identifiers, reason }))
}

function resultEvent(callId: string, content: ContentBlock[], options: { isError?: boolean, meta?: unknown } = {}): SessionEvent<'tool/result'> {
  return {
    type: 'tool/result',
    seq: SessionSeq(1),
    time: 1001,
    surfaceOp: 'append',
    data: {
      turn: 1,
      step: 1,
      message: {
        id: MessageId(`result:${callId}`),
        role: 'tool',
        source: { kind: 'tool', callId: ToolCallId(callId) },
        toolCallId: ToolCallId(callId),
        content,
        isError: options.isError ?? false,
      },
      ...(options.meta === undefined ? {} : { meta: JSON.parse(JSON.stringify(options.meta)) }),
    },
  }
}

function approvalAsked(id: string, callId?: string, toolName = 'activate_tools'): SessionEvent<'approval/asked'> {
  return {
    type: 'approval/asked',
    seq: SessionSeq(3),
    time: 1003,
    data: { id: ApprovalRequestId(id), toolName, ...(callId === undefined ? {} : { callId: ToolCallId(callId) }) },
  }
}

function approvalDecided(id: string, outcome: ApprovalOutcome = 'allowed-once'): SessionEvent<'approval/decided'> {
  return {
    type: 'approval/decided',
    seq: SessionSeq(4),
    time: 1004,
    data: { id: ApprovalRequestId(id), outcome },
  }
}

function userEvent(text: string): SessionEvent<'user/message'> {
  return {
    type: 'user/message',
    seq: SessionSeq(4),
    time: 1004,
    surfaceOp: 'append',
    data: { id: MessageId('user:1'), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] },
  }
}

function turnEnd(): SessionEvent<'turn/end'> {
  return { type: 'turn/end', seq: SessionSeq(6), time: 1006, data: { turn: 1, reason: { kind: 'completed' } } }
}

function text(value: unknown): ContentBlock[] {
  return [{ type: 'text', text: JSON.stringify(value) }]
}

function fold(events: readonly SessionEvent[], initial = emptyActivationHistory()): ActivationHistory {
  return events.reduce(foldActivationEvent, initial)
}

function expectHistory(actual: ActivationHistory, expected: ActivationHistory): void {
  expect(actual.activatedToolIds).toEqual(expected.activatedToolIds)
  expect(actual.activatedSkills).toEqual(expected.activatedSkills)
  expect(actual.pendingCalls).toEqual(expected.pendingCalls)
  expect(actual.pendingRequests ?? []).toEqual(expected.pendingRequests ?? [])
  expect(actual.approvalRequests ?? []).toEqual(expected.approvalRequests ?? [])
  expect(actual.approvedCalls ?? []).toEqual(expected.approvedCalls ?? [])
}

describe('emptyActivationHistory', () => {
  it('creates independent empty state for each session', () => {
    const first = emptyActivationHistory()
    const second = emptyActivationHistory()

    expectHistory(first, { activatedToolIds: [], activatedSkills: [], pendingCalls: [] })
    expectHistory(second, { activatedToolIds: [], activatedSkills: [], pendingCalls: [] })
    first.activatedToolIds.push('files')
    first.pendingCalls.push('call:1')
    expectHistory(second, { activatedToolIds: [], activatedSkills: [], pendingCalls: [] })
  })
})

describe('mergeActivation', () => {
  it('accumulates and deduplicates tool identifiers without treating diagnostics as activations', () => {
    const state: ActivationHistory = { activatedToolIds: ['read'], activatedSkills: [], pendingCalls: ['call:pending'] }
    const result = envelope(['files', 'files', 'read', 'web'])
    result.state.alreadyActive = ['not_previously_activated']
    result.state.notFound = ['missing']
    const next = mergeActivation(state, result)

    expectHistory(next, { activatedToolIds: ['read', 'files', 'web'], activatedSkills: [], pendingCalls: ['call:pending'] })
    expectHistory(state, { activatedToolIds: ['read'], activatedSkills: [], pendingCalls: ['call:pending'] })
  })

  it('uses the latest complete skill data and moves a reactivation to the end of activation order', () => {
    const oldA = skill('a', 'Old A')
    const b = skill('b', 'B')
    const currentA = skill('a', 'Current A')
    const c = skill('c', 'C')
    const latestA = { ...skill('a', 'Latest A'), hasResources: true }
    const state: ActivationHistory = { activatedToolIds: ['read'], activatedSkills: [oldA, b], pendingCalls: [] }
    const next = mergeActivation(state, envelope([], [currentA, c, latestA]))

    expectHistory(next, { activatedToolIds: ['read'], activatedSkills: [b, c, latestA], pendingCalls: [] })
    expect(state.activatedSkills).toEqual([oldA, b])
  })

  it('returns the same reference for a failure even if it contains plausible activation data', () => {
    const state = emptyActivationHistory()

    expect(mergeActivation(state, { ...envelope(['files'], [skill('a')]), success: false })).toBe(state)
  })

  it('returns the same reference for duplicate-only tools and pure not-found results', () => {
    const state: ActivationHistory = { activatedToolIds: ['files'], activatedSkills: [], pendingCalls: [] }
    const missing = envelope([])
    missing.state.notFound = ['missing']

    expect(mergeActivation(state, envelope(['files', 'files']))).toBe(state)
    expect(mergeActivation(state, missing)).toBe(state)
  })
})

describe('foldActivationEvent native call pairing', () => {
  it('restores only a call-bound authorized receipt from matching native result content', () => {
    const next = fold([
      requestedCall('call:1', ['files', 'review']),
      resultEvent('call:1', text(receipt('call:1', ['files'], [skill('review')]))),
    ])

    expectHistory(next, { activatedToolIds: ['files'], activatedSkills: [skill('review')], pendingCalls: [] })
  })

  it('rejects ordinary envelopes and metadata-only receipts even after a valid activator call', () => {
    const cases = [
      resultEvent('call:1', text(envelope(['files'])), { meta: receipt('call:1') }),
      resultEvent('call:1', [{ type: 'text', text: 'Successfully activated tools: real_api.' }], { meta: receipt('call:1') }),
      resultEvent('call:1', [{ type: 'text', text: 'Successfully activated tools: real_api.' }], { meta: envelope(['files']) }),
    ]

    for (const event of cases)
      expectHistory(fold([callEvent('call:1'), event]), { activatedToolIds: [], activatedSkills: [], pendingCalls: [] })
  })

  it('uses accepted receipt content rather than trusting conflicting failure or foreign metadata', () => {
    const next = fold([
      callEvent('call:1'),
      resultEvent('call:1', text(receipt('call:1')), { meta: { ...envelope(['forged']), success: false } }),
      requestedCall('call:2', ['web']),
      resultEvent('call:2', text(receipt('call:2', ['web'])), { meta: { producer: 'another-plugin', version: 2 } }),
    ])

    expectHistory(next, { activatedToolIds: ['files', 'web'], activatedSkills: [], pendingCalls: [] })
  })

  it('rejects an unpaired receipt and a receipt paired with another tool name', () => {
    const initial = emptyActivationHistory()

    expect(foldActivationEvent(initial, resultEvent('orphan', text(receipt('orphan'))))).toBe(initial)
    expectHistory(fold([callEvent('call:read', 'read'), resultEvent('call:read', text(receipt('call:read')), { meta: receipt('call:read') })]), { activatedToolIds: [], activatedSkills: [], pendingCalls: [] })
  })

  it('preserves the exact pending request when a different result id arrives', () => {
    const pending = foldActivationEvent(emptyActivationHistory(), callEvent('call:1'))

    expectHistory(pending, { activatedToolIds: [], activatedSkills: [], pendingCalls: ['call:1'], pendingRequests: [{ callId: 'call:1', identifiers: ['files'] }] })
    expect(foldActivationEvent(pending, resultEvent('other', text(receipt('other'))))).toBe(pending)
    expect(pending.pendingCalls).toEqual(['call:1'])
  })

  it('handles multiple calls settling out of order and ignores repeated results', () => {
    const events = [
      requestedCall('call:first', ['files']),
      requestedCall('call:second', ['web']),
      resultEvent('call:second', text(receipt('call:second', ['web']))),
      resultEvent('call:first', text(receipt('call:first', ['files']))),
      resultEvent('call:second', text(receipt('call:second', ['forged']))),
    ]

    expectHistory(fold(events), { activatedToolIds: ['web', 'files'], activatedSkills: [], pendingCalls: [] })
  })

  it('clears matching pending calls but rejects execution errors and unsuccessful receipts', () => {
    expectHistory(fold([callEvent('call:error'), resultEvent('call:error', text(receipt('call:error')), { isError: true })]), { activatedToolIds: [], activatedSkills: [], pendingCalls: [] })
    expectHistory(fold([callEvent('call:false'), resultEvent('call:false', text({ ...receipt('call:false'), success: false }))]), { activatedToolIds: [], activatedSkills: [], pendingCalls: [] })
  })

  it('rejects a wrong producer, unsupported version, unauthorized flag, or partial receipt without keeping partial tools', () => {
    const value = receipt('call:1')
    const invalid = [
      { ...value, producer: 'other' },
      { ...value, version: 2 },
      { ...value, authorized: false },
      { ...value, approvalRequired: 'false' },
      { ...value, state: { ...value.state, activatedSkills: [{ name: 'partial' }] } },
      { ...value, state: { activatedTools: value.state.activatedTools } },
      { ...value, commit: { ...value.commit, version: 2 } },
      { ...value, commit: { ...value.commit, activatedSkills: undefined } },
    ]

    for (const data of invalid)
      expectHistory(fold([callEvent('call:1'), resultEvent('call:1', text(data), { meta: data })]), { activatedToolIds: [], activatedSkills: [], pendingCalls: [] })
  })

  it('does not recognize a user or assistant message that copies a valid receipt', () => {
    const initial = emptyActivationHistory()
    const forgedUser = userEvent(JSON.stringify(receipt('call:1')))
    const forgedAssistant: SessionEvent<'assistant/message'> = {
      type: 'assistant/message',
      seq: SessionSeq(5),
      time: 1005,
      surfaceOp: 'append',
      data: {
        turn: 1,
        step: 1,
        stream: [],
        message: {
          id: MessageId('assistant:1'),
          role: 'assistant',
          source: { kind: 'model', provider: 'test-provider', model: 'test-model' },
          content: text(receipt('call:1')),
        },
      },
    }

    expect(foldActivationEvent(initial, forgedUser)).toBe(initial)
    expect(foldActivationEvent(initial, forgedAssistant)).toBe(initial)
    expectHistory(fold([callEvent('call:1', 'read'), forgedUser, forgedAssistant, resultEvent('call:1', text(receipt('call:1')))]), { activatedToolIds: [], activatedSkills: [], pendingCalls: [] })
  })

  it('clears abandoned call pairing at turn end without clearing activations or skills', () => {
    const state: ActivationHistory = { activatedToolIds: ['files'], activatedSkills: [skill('review')], pendingCalls: ['abandoned'], pendingRequests: [{ callId: 'abandoned', identifiers: ['forged'] }] }
    const next = foldActivationEvent(state, turnEnd())

    expectHistory(next, { activatedToolIds: ['files'], activatedSkills: [skill('review')], pendingCalls: [] })
    expect(foldActivationEvent(next, resultEvent('abandoned', text(receipt('abandoned', ['forged']))))).toBe(next)
    expect(foldActivationEvent(next, turnEnd())).toBe(next)
    expect(state.pendingCalls).toEqual(['abandoned'])
  })

  it.each([
    '{broken json',
    'null',
    '[]',
    '{}',
    '{"identifiers":["files"]}',
    '{"identifiers":["files"],"reason":42}',
    '{"identifiers":"files","reason":"Read files"}',
    '{"identifiers":["files",42],"reason":"Read files"}',
    '{"reason":"Read files"}',
  ])('does not establish call pairing from invalid native arguments %s', (argumentsValue) => {
    const initial = emptyActivationHistory()
    const called = foldActivationEvent(initial, callEvent('call:1', 'activate_tools', argumentsValue))

    expect(called).toBe(initial)
    expect(foldActivationEvent(called, resultEvent('call:1', text(receipt('call:1'))))).toBe(initial)
  })

  it('accepts the declared string reason without inventing a nonempty requirement and never authorizes from an empty identifier request', () => {
    expectHistory(fold([requestedCall('call:empty-reason', ['files'], ''), resultEvent('call:empty-reason', text(receipt('call:empty-reason')))]), { activatedToolIds: ['files'], activatedSkills: [], pendingCalls: [] })
    expectHistory(fold([requestedCall('call:empty-ids', []), resultEvent('call:empty-ids', text(receipt('call:empty-ids')))]), { activatedToolIds: [], activatedSkills: [], pendingCalls: [] })
  })

  it('rejects a receipt whose whole-state commit binds a different native call id', () => {
    expectHistory(fold([callEvent('call:1'), resultEvent('call:1', text(receipt('call:other')))]), { activatedToolIds: [], activatedSkills: [], pendingCalls: [] })
  })

  it('rejects an entire mixed delta when any tool or skill was not in the actual native request', () => {
    const initial: ActivationHistory = { activatedToolIds: ['existing'], activatedSkills: [skill('old')], pendingCalls: [] }
    const mixedTools = receipt('call:1', ['files', 'unrequested'])
    const mixedSkills = receipt('call:1', ['files'], [skill('unrequested-skill')])

    expectHistory(fold([callEvent('call:1'), resultEvent('call:1', text(mixedTools))], initial), { activatedToolIds: ['existing'], activatedSkills: [skill('old')], pendingCalls: [] })
    expectHistory(fold([callEvent('call:1'), resultEvent('call:1', text(mixedSkills))], initial), { activatedToolIds: ['existing'], activatedSkills: [skill('old')], pendingCalls: [] })
  })

  it('requires every requested delta item to be represented in the same whole-state declaration', () => {
    const tools = receipt('call:1', ['files', 'web'])
    tools.commit.activatedToolIds = ['files']
    const skills = receipt('call:1', ['files'], [skill('review')])
    skills.commit.activatedSkills = [skill('unrelated')]

    expectHistory(fold([requestedCall('call:1', ['files', 'web']), resultEvent('call:1', text(tools))]), { activatedToolIds: [], activatedSkills: [], pendingCalls: [] })
    expectHistory(fold([requestedCall('call:1', ['files', 'review']), resultEvent('call:1', text(skills))]), { activatedToolIds: [], activatedSkills: [], pendingCalls: [] })
  })

  it('uses a skill request name rather than its stable state id to prove requested membership', () => {
    const activated = { id: 'skill:review', name: 'review', title: 'Review', source: 'user', description: 'Review code', hasResources: true, provider: 'workspace', instructions: 'FINAL ACCEPTED REVIEW CONTENT' }

    expectHistory(fold([requestedCall('call:1', ['review']), resultEvent('call:1', text(receipt('call:1', [], [activated])))]), {
      activatedToolIds: [],
      activatedSkills: [{ id: 'skill:review', name: 'review', title: 'Review', source: 'user', description: 'Review code', hasResources: true, provider: 'workspace', instructions: 'FINAL ACCEPTED REVIEW CONTENT' }],
      pendingCalls: [],
    })
    expectHistory(fold([requestedCall('call:2', ['skill:review']), resultEvent('call:2', text(receipt('call:2', [], [activated])))]), { activatedToolIds: [], activatedSkills: [], pendingCalls: [] })
  })

  it('deduplicates call ids while replacing their pending request with the last actual arguments', () => {
    const pending = fold([callEvent('call:1'), requestedCall('call:1', ['web'])])

    expectHistory(pending, { activatedToolIds: [], activatedSkills: [], pendingCalls: ['call:1'], pendingRequests: [{ callId: 'call:1', identifiers: ['web'] }] })
    expectHistory(fold([resultEvent('call:1', text(receipt('call:1', ['web'])))], pending), { activatedToolIds: ['web'], activatedSkills: [], pendingCalls: [] })
    expectHistory(fold([resultEvent('call:1', text(receipt('call:1', ['files'])))], pending), { activatedToolIds: [], activatedSkills: [], pendingCalls: [] })
  })
})

describe('foldActivationEvent same-session approval', () => {
  it('requires a matching activator ask and allowed-once decision before accepting an approval-required native receipt', () => {
    const activation = receipt('call:1', ['files'], [], true)
    const next = fold([
      callEvent('call:1'),
      approvalAsked('approval:1', 'call:1'),
      approvalDecided('approval:1'),
      resultEvent('call:1', text(activation)),
    ])

    expectHistory(next, { activatedToolIds: ['files'], activatedSkills: [], pendingCalls: [] })
    expectHistory(fold([callEvent('call:1'), resultEvent('call:1', text(activation))]), { activatedToolIds: [], activatedSkills: [], pendingCalls: [] })
  })

  it.each(['rejected', 'cancelled', 'unavailable'] as const)('fails closed on a non-grant approval decision %s', (outcome) => {
    const next = fold([
      callEvent('call:1'),
      approvalAsked('approval:1', 'call:1'),
      approvalDecided('approval:1', outcome),
      resultEvent('call:1', text(receipt('call:1', ['files'], [], true))),
    ])

    expectHistory(next, { activatedToolIds: [], activatedSkills: [], pendingCalls: [] })
  })

  it('rejects an unanswered ask and an allowed decision whose request id was never asked', () => {
    const activation = receipt('call:1', ['files'], [], true)

    expectHistory(fold([callEvent('call:1'), approvalAsked('approval:1', 'call:1'), resultEvent('call:1', text(activation)), turnEnd()]), { activatedToolIds: [], activatedSkills: [], pendingCalls: [] })
    expectHistory(fold([callEvent('call:1'), approvalDecided('approval:orphan'), resultEvent('call:1', text(activation))]), { activatedToolIds: [], activatedSkills: [], pendingCalls: [] })
  })

  it('does not use a decision for a different request id as an answer to the matching call ask', () => {
    const next = fold([
      callEvent('call:1'),
      approvalAsked('approval:1', 'call:1'),
      approvalDecided('approval:other'),
      resultEvent('call:1', text(receipt('call:1', ['files'], [], true))),
      turnEnd(),
    ])

    expectHistory(next, { activatedToolIds: [], activatedSkills: [], pendingCalls: [] })
  })

  it('does not transfer a grant from another tool, another call, or an ask without a call id', () => {
    const cases = [
      approvalAsked('approval:1', 'call:1', 'write'),
      approvalAsked('approval:1', 'call:other'),
      approvalAsked('approval:1'),
    ]

    for (const asked of cases) {
      expectHistory(fold([callEvent('call:1'), asked, approvalDecided('approval:1'), resultEvent('call:1', text(receipt('call:1', ['files'], [], true))), turnEnd()]), {
        activatedToolIds: [],
        activatedSkills: [],
        pendingCalls: [],
      })
    }
  })

  it('does not leak an approval grant or receipt across independent session history states even when call ids match', () => {
    const activation = receipt('call:same', ['files'], [], true)
    const allowedInA = fold([callEvent('call:same'), approvalAsked('approval:same', 'call:same'), approvalDecided('approval:same')])
    const pendingInB = fold([callEvent('call:same')])

    expectHistory(fold([resultEvent('call:same', text(activation))], allowedInA), { activatedToolIds: ['files'], activatedSkills: [], pendingCalls: [] })
    expectHistory(fold([resultEvent('call:same', text(activation))], pendingInB), { activatedToolIds: [], activatedSkills: [], pendingCalls: [] })
    expect(pendingInB.approvedCalls ?? []).toEqual([])
    expect(allowedInA.approvedCalls).toEqual(['call:same'])
  })

  it('consumes the native one-shot grant on a failed result and never lets a later successful duplicate retroactively activate', () => {
    const activation = receipt('call:1', ['files'], [], true)
    const failed = fold([
      callEvent('call:1'),
      approvalAsked('approval:1', 'call:1'),
      approvalDecided('approval:1'),
      resultEvent('call:1', text(activation), { isError: true }),
    ])

    expectHistory(failed, { activatedToolIds: [], activatedSkills: [], pendingCalls: [] })
    expect(foldActivationEvent(failed, resultEvent('call:1', text(activation)))).toBe(failed)
  })

  it('does not let a late approval decision retroactively authorize an already consumed receipt', () => {
    const next = fold([
      callEvent('call:1'),
      approvalAsked('approval:1', 'call:1'),
      resultEvent('call:1', text(receipt('call:1', ['files'], [], true))),
      approvalDecided('approval:1'),
      resultEvent('call:1', text(receipt('call:1', ['files'], [], true))),
      turnEnd(),
    ])

    expectHistory(next, { activatedToolIds: [], activatedSkills: [], pendingCalls: [] })
  })

  it('forgets pending asks and grants at turn end so neither can authorize a new request in the next turn', () => {
    const next = fold([
      approvalAsked('approval:old', 'call:1'),
      approvalDecided('approval:old'),
      approvalAsked('approval:pending', 'call:2'),
      turnEnd(),
      callEvent('call:1'),
      approvalDecided('approval:pending'),
      resultEvent('call:1', text(receipt('call:1', ['files'], [], true))),
    ])

    expectHistory(next, { activatedToolIds: [], activatedSkills: [], pendingCalls: [] })
  })
})

describe('foldActivationEvent declared snapshots and replay', () => {
  it('merges only the accepted native delta and never authorizes unrequested whole-state tools or skills', () => {
    const activation = receipt('call:1')
    activation.commit.activatedToolIds = ['snapshot-only', 'files', 'snapshot-only']
    activation.commit.activatedSkills = [skill('snapshot-skill')]
    const next = fold([callEvent('call:1'), resultEvent('call:1', text(activation))])

    expectHistory(next, { activatedToolIds: ['files'], activatedSkills: [], pendingCalls: [] })
  })

  it('preserves prior authorization when a later valid declaration omits older tools or skills', () => {
    const initial: ActivationHistory = { activatedToolIds: ['existing'], activatedSkills: [skill('old')], pendingCalls: [] }
    const next = fold([callEvent('call:1'), resultEvent('call:1', text(receipt('call:1')))], initial)

    expectHistory(next, { activatedToolIds: ['existing', 'files'], activatedSkills: [skill('old')], pendingCalls: [] })
    expectHistory(initial, { activatedToolIds: ['existing'], activatedSkills: [skill('old')], pendingCalls: [] })
  })

  it('does not clear or expand committed authorization from an empty accepted delta even if its declaration suggests replacement', () => {
    const initial: ActivationHistory = { activatedToolIds: ['existing'], activatedSkills: [skill('old')], pendingCalls: [] }
    const empty = receipt('call:1', [])
    const extra = receipt('call:2', [])
    extra.commit.activatedToolIds = ['unrequested']
    extra.commit.activatedSkills = [skill('unrequested-skill')]
    const next = fold([
      requestedCall('call:1', []),
      resultEvent('call:1', text(empty)),
      requestedCall('call:2', []),
      resultEvent('call:2', text(extra)),
    ], initial)

    expectHistory(next, { activatedToolIds: ['existing'], activatedSkills: [skill('old')], pendingCalls: [] })
  })

  it('stores final accepted skill instructions from the delta rather than conflicting whole-state declaration metadata', () => {
    const accepted = { id: 'skill:review', name: 'review', title: 'Accepted review', source: 'user', description: 'Review current code', hasResources: false, provider: 'workspace', instructions: 'FINAL ACCEPTED CONTENT' }
    const activation = receipt('call:1', [], [accepted])
    activation.commit.activatedSkills = [{ ...accepted, title: 'Stale review', provider: 'stale-provider', instructions: 'DO NOT INJECT THIS SNAPSHOT CONTENT' }]
    const next = fold([requestedCall('call:1', ['review']), resultEvent('call:1', text(activation))])

    expectHistory(next, {
      activatedToolIds: [],
      activatedSkills: [{ id: 'skill:review', name: 'review', title: 'Accepted review', source: 'user', description: 'Review current code', hasResources: false, provider: 'workspace', instructions: 'FINAL ACCEPTED CONTENT' }],
      pendingCalls: [],
    })
  })

  it('ignores raw legacy custom events without declaring them part of the supported SessionEvent vocabulary', () => {
    const initial: ActivationHistory = { activatedToolIds: ['files'], activatedSkills: [skill('review')], pendingCalls: [] }
    const legacy = {
      type: 'tool-activator/activated',
      seq: 3,
      time: 1003,
      data: { producer: 'dsh-tool-activator', version: 1, callId: 'legacy:commit', activatedToolIds: ['forged'], activatedSkills: [skill('forged')] },
    }

    expect(Reflect.apply(foldActivationEvent, undefined, [initial, legacy])).toBe(initial)
  })

  it('does not treat a standalone declared snapshot in native content or metadata as an authorized receipt', () => {
    const declaration = { producer: 'dsh-tool-activator', version: 1, callId: 'call:1', activatedToolIds: ['files'], activatedSkills: [] }
    const next = fold([callEvent('call:1'), resultEvent('call:1', text(declaration), { meta: declaration })])

    expectHistory(next, { activatedToolIds: [], activatedSkills: [], pendingCalls: [] })
  })

  it('retains durable accepted deltas across compacted user surface replacements and a seed boundary', () => {
    const compacted = userEvent(JSON.stringify(receipt('call:forged', ['forged'])))
    compacted.surfaceOp = { op: 'replace', startSeq: SessionSeq(0), endSeq: SessionSeq(1) }
    const seed: SessionEvent<'session/end-seed'> = { type: 'session/end-seed', seq: SessionSeq(5), time: 1005, data: { inherited: true } }
    const next = fold([
      callEvent('call:1'),
      resultEvent('call:1', text(receipt('call:1'))),
      compacted,
      seed,
      requestedCall('call:2', ['web']),
      resultEvent('call:2', text(receipt('call:2', ['web']))),
    ])

    expectHistory(next, { activatedToolIds: ['files', 'web'], activatedSkills: [], pendingCalls: [] })
  })

  it('resumes pending native request and approval state from a validated checkpoint with the same accepted result as full replay', () => {
    const prefix = [
      requestedCall('call:1', ['files', 'review']),
      resultEvent('call:1', text(receipt('call:1', ['files'], [skill('review', 'Old review')]))),
      requestedCall('call:2', ['web', 'review']),
      approvalAsked('approval:2', 'call:2'),
    ]
    const tail = [approvalDecided('approval:2'), resultEvent('call:2', text(receipt('call:2', ['web'], [skill('review', 'Current review')], true)))]
    const checkpoint = activationHistorySchema.parse(JSON.parse(JSON.stringify(fold(prefix))))
    const restored = fold(tail, checkpoint)

    expectHistory(checkpoint, {
      activatedToolIds: ['files'],
      activatedSkills: [skill('review', 'Old review')],
      pendingCalls: ['call:2'],
      pendingRequests: [{ callId: 'call:2', identifiers: ['web', 'review'] }],
      approvalRequests: [{ id: 'approval:2', callId: 'call:2' }],
    })
    expectHistory(restored, { activatedToolIds: ['files', 'web'], activatedSkills: [skill('review', 'Current review')], pendingCalls: [] })
    expect(restored).toEqual(fold([...prefix, ...tail]))
    expect(checkpoint.pendingCalls).toEqual(['call:2'])
  })

  it('replays an already-approved checkpoint without creating a new grant or allowing an unrequested snapshot entry', () => {
    const activation = receipt('call:1', ['files'], [], true)
    activation.commit.activatedToolIds = ['files', 'unrequested']
    const prefix = [callEvent('call:1'), approvalAsked('approval:1', 'call:1'), approvalDecided('approval:1')]
    const checkpoint = activationHistorySchema.parse(JSON.parse(JSON.stringify(fold(prefix))))
    const tail = [resultEvent('call:1', text(activation))]

    expectHistory(fold(tail, checkpoint), { activatedToolIds: ['files'], activatedSkills: [], pendingCalls: [] })
    expect(fold(tail, checkpoint)).toEqual(fold([...prefix, ...tail]))
    expect(checkpoint.approvedCalls).toEqual(['call:1'])
  })
})
