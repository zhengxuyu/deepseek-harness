import { describe, expect, it } from 'vitest'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { TurnCutOffs, countedTurnEnd } from '@deepseek-ai/dsh-agent'

/** What one step of a turn logged, in the order the loop logs it. */
type Step = 'cut-off' | 'whole' | 'notice' | 'other-message' | 'empty-notice'

/** Log one turn from its steps and close it the way the loop does once any message was cut off. */
function turn(session: Session, number: number, steps: readonly Step[]): SessionEvent<'turn/end'> {
  session.append('turn/start', { turn: number })
  for (const step of steps) {
    if (step === 'cut-off' || step === 'whole') {
      session.append('assistant/message', {
        stream: step === 'whole' ? [] : [{ type: 'chunk', time: 0, chunk: { type: 'finish', reason: { kind: 'max-tokens' } } }],
        turn: number,
        step: 1,
        message: createAssistantMessage({ content: [{ type: 'text', text: step }], source: { provider: 'p', model: 'm' } }),
      }, { surfaceOp: 'append' })
      continue
    }
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: step }],
      // The continuation source kind is declared by a plugin this package does not import.
      source: (step === 'other-message'
        ? { kind: 'user' }
        : { kind: 'turn-continuation', reason: step === 'notice' ? 'max-tokens' : 'empty', attempt: 1 }) as never,
    }), { surfaceOp: 'append' })
  }
  const reason = steps.includes('cut-off') ? 'max-tokens' : 'completed'
  return session.append('turn/end', { turn: number, reason: { kind: reason } })
}

/** How the loop's reason for a turn of these steps is counted. */
function counted(steps: readonly Step[]): string {
  const session = Session.create(SessionId('s'))
  const end = turn(session, 1, steps)
  return countedTurnEnd(session.snapshotEvents(), end)
}

describe('TurnCutOffs', () => {
  it.each([
    // The notice asks for the cut-off message again and the message after it is whole.
    [['cut-off', 'notice', 'whole'], 'completed'],
    // Other messages were waiting, the loop went on to them, and the notice came at the end of the turn.
    [['cut-off', 'other-message', 'whole', 'notice', 'whole'], 'completed'],
    [['cut-off', 'notice', 'cut-off', 'notice', 'whole'], 'completed'],
    [['cut-off', 'notice', 'whole', 'other-message', 'whole'], 'completed'],
    // Nothing asked for the cut-off message again.
    [['cut-off'], 'max-tokens'],
    [['cut-off', 'other-message', 'whole'], 'max-tokens'],
    [['cut-off', 'empty-notice', 'whole'], 'max-tokens'],
    // The notice came, and what followed it was cut off again or never came.
    [['cut-off', 'notice', 'cut-off'], 'max-tokens'],
    [['cut-off', 'notice'], 'max-tokens'],
    // A later cut-off message is owed its own notice; an earlier notice does not cover it.
    [['cut-off', 'notice', 'whole', 'cut-off', 'other-message', 'whole'], 'max-tokens'],
    // A notice with no cut-off message before it answers nothing.
    [['notice', 'cut-off', 'other-message', 'whole'], 'max-tokens'],
    [['whole'], 'completed'],
  ] as const)('counts a turn of %j as %s', (steps, expected) => {
    expect(counted(steps)).toBe(expected)
  })

  it('counts each turn by its own messages, and the turn it is asked about', () => {
    const session = Session.create(SessionId('s'))
    const first = turn(session, 1, ['cut-off', 'other-message', 'whole'])
    const second = turn(session, 2, ['cut-off', 'notice', 'whole'])
    const third = turn(session, 3, ['cut-off'])
    const events = session.snapshotEvents()
    expect([first, second, third].map(end => countedTurnEnd(events, end))).toEqual(['max-tokens', 'completed', 'max-tokens'])
  })

  it('says what is still owed, and leaves a reason it did not observe alone', () => {
    const session = Session.create(SessionId('s'))
    turn(session, 1, ['cut-off', 'other-message', 'whole'])
    const cutOffs = new TurnCutOffs()
    // A run whose messages are elsewhere feeds nothing: its max-tokens is not turned into completed.
    expect(cutOffs.outcome('max-tokens')).toBe('max-tokens')
    expect(cutOffs.owed).toBe(false)
    const events = session.snapshotEvents()
    for (const event of events.slice(0, -1)) cutOffs.observe(event)
    expect(cutOffs.owed).toBe(true)
    expect(cutOffs.outcome('error')).toBe('error')
  })
})
