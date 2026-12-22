/** Turn continuation: empty and cut-off messages, the per-turn bound, and the logged notice. */

import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { countedTurnEnd } from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId, type SessionEvent, type TurnEndReason } from '@deepseek-ai/dsh-session'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tools'
import { MockAdapter, maxTokensResponse, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import * as TurnContinuation from '../src/index.ts'
import { Config, EARLIER_CUT_OFF_NOTICE, EMPTY_TURN_NOTICE, MALFORMED_TOOL_CALL_ADVICE, MALFORMED_TOOL_CALL_NOTICE, MAX_TOKENS_NOTICE } from '../src/index.ts'

/** A reply whose only block is reasoning: nothing to act on and nothing to print. */
function reasoningOnly(text: string): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    { type: 'reasoning-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'reasoning', text } },
    { type: 'usage', usage: { inputTokens: 10, outputTokens: text.length } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

/**
 * A reply the serving engine returned as plain text because its tool-call block
 * failed the engine's JSON parse: the block reaches the harness as text and no
 * tool call is attached.
 */
function droppedToolCall(payload: string): StreamChunk[] {
  const text = `Let me test that.\n\n<tool_call>\n${payload}\n</tool_call>`
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'usage', usage: { inputTokens: 10, outputTokens: text.length } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

async function harness(script: ConstructorParameters<typeof MockAdapter>[0], config: TurnContinuation.Config) {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(TurnContinuation, config)
  ctx.tools.register(defineContentToolFixture({ name: 'probe', description: 'p', parameters: {}, async execute() { return [{ type: 'text', text: 'ok' }] } }))
  const adapter = new MockAdapter(script)
  ctx.llm.registerAdapter(['mock'], adapter)
  const agent = await ctx.agentLoop.create(SessionId('a1'), { provider: 'mock', model: 'mock' })
  const reasons: TurnEndReason[] = []
  ctx.on('session/event', (_session, event) => { if (event.type === 'turn/end') reasons.push(event.data.reason) })
  const run = async (text: string) => {
    const idle = new Promise<void>((resolve) => {
      const dispose = ctx.on('agent/status', ({ agent: subject, status }) => {
        if (subject === agent && status === 'idle') { dispose(); resolve() }
      })
    })
    agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
    await idle
  }
  return { ctx, adapter, agent, reasons, run }
}

/** Every continuation notice in the log: text plus its source. */
function notices(agent: Agent): { text: string; source: unknown }[] {
  return agent.session.snapshotEvents()
    .filter((event): event is SessionEvent<'user/message'> => event.type === 'user/message' && event.data.source.kind === 'turn-continuation')
    .map(event => ({
      text: event.data.content.map(block => block.type === 'text' ? block.text : '').join(''),
      source: event.data.source,
    }))
}

describe('turn-continuation', () => {
  it('requires both bounds', () => {
    expect(() => new Config({} as never)).toThrow()
    expect(() => new Config({ maxContinuations: 0, onMaxTokens: true })).toThrow()
    expect(new Config({ maxContinuations: 2, onMaxTokens: false }))
      .toEqual({ maxContinuations: 2, onMaxTokens: false, onMalformedToolCall: false })
  })

  it('continues a reasoning-only turn with a logged notice until the model acts', async () => {
    const { adapter, agent, reasons, run } = await harness([
      reasoningOnly('let me get started with probes'),
      toolCallResponse('c1', 'probe', {}),
      textResponse('done'),
    ], { maxContinuations: 2, onMaxTokens: false })
    await run('go')
    expect(adapter.requests).toHaveLength(3)
    expect(notices(agent)).toEqual([{
      text: EMPTY_TURN_NOTICE,
      source: { kind: 'turn-continuation', reason: 'empty', attempt: 1, form: 'notice', summary: 'continued after an empty message (1/2)' },
    }])
    expect(reasons).toEqual([{ kind: 'completed' }])
  })

  it('stops nudging at the bound and lets the turn end empty', async () => {
    const { adapter, agent, reasons, run } = await harness([
      reasoningOnly('thinking'),
      reasoningOnly('still thinking'),
      reasoningOnly('and again'),
      textResponse('next turn'),
    ], { maxContinuations: 2, onMaxTokens: false })
    await run('go')
    expect(adapter.requests).toHaveLength(3)
    expect(notices(agent).map(notice => notice.source)).toMatchObject([{ attempt: 1 }, { attempt: 2 }])
    expect(reasons).toEqual([{ kind: 'completed' }])
    // The bound is per turn: a later turn gets its own budget.
    await run('again')
    expect(adapter.requests).toHaveLength(4)
    expect(notices(agent)).toHaveLength(2)
  })

  it('continues a message cut off at the output limit only when opted in, and keeps the max-tokens end reason', async () => {
    const opted = await harness([maxTokensResponse('partial'), textResponse('finished')], { maxContinuations: 1, onMaxTokens: true })
    await opted.run('go')
    expect(opted.adapter.requests).toHaveLength(2)
    expect(notices(opted.agent)).toEqual([{
      text: MAX_TOKENS_NOTICE,
      source: { kind: 'turn-continuation', reason: 'max-tokens', attempt: 1, form: 'notice', summary: 'continued after the output limit (1/1)' },
    }])
    expect(opted.reasons).toEqual([{ kind: 'max-tokens' }])

    const declined = await harness([maxTokensResponse('partial'), textResponse('unused')], { maxContinuations: 1, onMaxTokens: false })
    await declined.run('go')
    expect(declined.adapter.requests).toHaveLength(1)
    expect(notices(declined.agent)).toEqual([])
    expect(declined.reasons).toEqual([{ kind: 'max-tokens' }])
  })

  it('asks again for a message that was cut off while another message was waiting', async () => {
    // The loop asks at a turn's stop boundary only when no message is waiting. One that arrives while the
    // cut-off message is being written sends the loop straight into the next step, so the plugin first
    // sees the cut-off message when the turn is about to end on the whole message after it.
    const script = () => [maxTokensResponse('partial'), textResponse('read the other message'), textResponse('finished')]
    const waiting = (test: Awaited<ReturnType<typeof harness>>): void => {
      let sent = false
      // While the first message streams: by the time it ends, cut off, the other message is waiting.
      test.ctx.on('agent/assistant-stream', () => {
        if (sent) return
        sent = true
        test.agent.steer(createUserMessage({ content: [{ type: 'text', text: 'meanwhile' }], source: { kind: 'user' } }))
      })
    }
    const opted = await harness(script(), { maxContinuations: 1, onMaxTokens: true })
    waiting(opted)
    await opted.run('go')
    expect(opted.adapter.requests).toHaveLength(3)
    expect(notices(opted.agent)).toEqual([{
      text: EARLIER_CUT_OFF_NOTICE,
      source: { kind: 'turn-continuation', reason: 'max-tokens', attempt: 1, form: 'notice', summary: 'continued after an earlier message hit the output limit (1/1)' },
    }])
    // The notice follows the message the model wrote for the other one, not the cut-off message.
    const order = opted.agent.session.snapshotEvents().flatMap(event =>
      event.type === 'assistant/message' ? ['assistant'] : event.type === 'user/message' ? [event.data.source.kind] : [])
    expect(order).toEqual(['user', 'assistant', 'user', 'assistant', 'turn-continuation', 'assistant'])
    expect(opted.reasons).toEqual([{ kind: 'max-tokens' }])

    const declined = await harness(script(), { maxContinuations: 1, onMaxTokens: false })
    waiting(declined)
    await declined.run('go')
    expect(declined.adapter.requests).toHaveLength(2)
    expect(notices(declined.agent)).toEqual([])
  })

  it('lets a continued turn that calls a tool read the result before it ends', async () => {
    // The notice tells the model to call a tool or answer. A turn that called one used to end as soon
    // as the tool had run, the result unread, and still counted as completed.
    const { adapter, agent, reasons, run } = await harness([
      maxTokensResponse('partial'), toolCallResponse('c1', 'probe', {}), textResponse('read the result'),
    ], { maxContinuations: 1, onMaxTokens: true })
    await run('go')
    expect(adapter.requests).toHaveLength(3)
    expect(JSON.stringify(adapter.requests[2]!.messages)).toContain('"ok"')
    expect(notices(agent)).toHaveLength(1)
    const events = agent.session.snapshotEvents()
    const end = events.findLast((event): event is SessionEvent<'turn/end'> => event.type === 'turn/end')!
    expect(reasons).toEqual([{ kind: 'max-tokens' }])
    expect(countedTurnEnd(events, end)).toBe('completed')
  })

  it('leaves a turn that answered or called a tool alone', async () => {
    const { adapter, agent, run } = await harness([textResponse('answer')], { maxContinuations: 3, onMaxTokens: true })
    await run('go')
    expect(adapter.requests).toHaveLength(1)
    expect(notices(agent)).toEqual([])
  })

  it('asks again for a tool call the engine could not read, only when opted in', async () => {
    // Arguments holding an unescaped backslash: the engine's strict parse fails, so the call never ran.
    const broken = String.raw`{"name": "probe", "arguments": {"note": "\Delta"}}`
    const opted = await harness([droppedToolCall(broken), toolCallResponse('c1', 'probe', {}), textResponse('done')],
      { maxContinuations: 2, onMaxTokens: false, onMalformedToolCall: true })
    await opted.run('go')
    expect(opted.adapter.requests).toHaveLength(3)
    const [notice] = notices(opted.agent)
    expect(notice?.text).toContain(MALFORMED_TOOL_CALL_NOTICE)
    expect(notice?.text).toContain(MALFORMED_TOOL_CALL_ADVICE)
    // The parser's own complaint is quoted, so the model is told what to fix.
    expect(notice?.text).toMatch(/escape/i)
    expect(notice?.source).toMatchObject({ kind: 'turn-continuation', reason: 'malformed-tool-call', attempt: 1 })
    expect(opted.reasons).toEqual([{ kind: 'completed' }])

    const declined = await harness([droppedToolCall(broken), textResponse('unused')],
      { maxContinuations: 2, onMaxTokens: false })
    await declined.run('go')
    expect(declined.adapter.requests).toHaveLength(1)
    expect(notices(declined.agent)).toEqual([])
  })

  it('asks again for a tool-call block that was never closed', async () => {
    const { adapter, agent, run } = await harness([
      [
        { type: 'block-start', index: 0, blockType: 'text' },
        { type: 'text-delta', index: 0, text: '<tool_call>\n{"name": "probe"' },
        { type: 'block-end', index: 0, block: { type: 'text', text: '<tool_call>\n{"name": "probe"' } },
        { type: 'finish', reason: { kind: 'stop' } },
      ],
      textResponse('done'),
    ], { maxContinuations: 1, onMaxTokens: false, onMalformedToolCall: true })
    await run('go')
    expect(adapter.requests).toHaveLength(2)
    expect(notices(agent)[0]?.text).toContain('never closed')
  })

  it('leaves a well-formed tool-call block in text alone', async () => {
    // Valid JSON that arrived as text is the model quoting the syntax, or an engine and template that
    // disagree: neither is the model's to fix, so nudging it would only waste a call.
    const { adapter, agent, run } = await harness([
      droppedToolCall(String.raw`{"name": "probe", "arguments": {}}`),
      textResponse('unused'),
    ], { maxContinuations: 1, onMaxTokens: false, onMalformedToolCall: true })
    await run('go')
    expect(adapter.requests).toHaveLength(1)
    expect(notices(agent)).toEqual([])
  })
})
