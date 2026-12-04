/**
 * @deepseek-ai/dsh-experimental-turn-continuation — continues a turn that is
 * about to end with nothing to act on. When the turn's last assistant message
 * carries no tool call and no text (an empty or reasoning-only reply), or was
 * cut off at the output limit, the plugin steers a logged notice back to the
 * model instead of letting the turn close, at most `maxContinuations` times per
 * turn. The same holds for an earlier message of the turn that was cut off and
 * never answered: the loop asks this plugin only when no other message is
 * waiting, so a cut-off message that coincided with one is first seen here when
 * the turn is about to end.
 *
 * The `turn/end` reason the loop records is unchanged: a `max-tokens` turn
 * stays `max-tokens` in the log however many continuations ran. What counts
 * such a turn as completed is `TurnCutOffs` in `@deepseek-ai/dsh-agent`, which
 * the subagent runtime, the headless runner and the Team settlement plugin all
 * read: a notice of this plugin came after the turn's last cut-off message and
 * the message after that notice was whole. It recognizes the notice by its
 * source: kind `turn-continuation`, reason `max-tokens`.
 *
 * @module @deepseek-ai/dsh-experimental-turn-continuation
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { TurnCutOffs } from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContextFormed } from '@deepseek-ai/dsh-llm'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'

/** Stable Cordis plugin name. */
export const name = 'turn-continuation'

/** Why a turn was continued: it produced nothing, or it was cut off. */
export type TurnContinuationReason = 'empty' | 'max-tokens'

/** Source of every continuation notice: the reason and which attempt of the turn's bound this is. */
export interface TurnContinuationSource {
  kind: 'turn-continuation'
  /** Why the turn was continued. */
  reason: TurnContinuationReason
  /** One-based attempt within the turn, at most the configured bound. */
  attempt: number
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /**
     * Continuation attribution; readers preserve the notice without this
     * producer, and the kind imposes no validation, replay, or authority
     * requirement.
     * @persistenceAttribution
     */
    'turn-continuation': TurnContinuationSource & ContextFormed
  }
}

/** Deployment bounds for how often one turn is continued. */
export interface Config {
  /** Maximum continuation notices sent within one turn before it is allowed to end as it is. */
  readonly maxContinuations: number
  /** Whether a message cut off at the output limit is continued too, not only an empty one. */
  readonly onMaxTokens: boolean
}

export const Config: z<Config> = z.object({
  maxContinuations: z.number().step(1).min(1).required(),
  onMaxTokens: z.boolean().required(),
})

/** Notice sent when the last message had no tool call and no text. */
export const EMPTY_TURN_NOTICE =
  'Your previous message contained no tool call and no text, so nothing happened and the task is not finished. '
  + 'Continue: call a tool, or reply with your answer.'

/** Notice sent when the last message was cut off at the output limit. */
export const MAX_TOKENS_NOTICE =
  'Your previous message was cut off at the output limit before it finished. '
  + 'Continue from where it stopped: call a tool, or reply with your answer, in fewer words.'

/**
 * Notice sent when the turn's last message was whole but an earlier one was
 * cut off and nothing asked for it again: other messages were waiting when it
 * was cut off and the loop went on to them. A cut-off message's tool calls are
 * dropped, so one it was making never ran; not every cut-off message had one.
 */
export const EARLIER_CUT_OFF_NOTICE =
  'An earlier message of yours in this turn was cut off at the output limit before it finished; '
  + 'if it was calling a tool, that call did not run. If what it was doing is still needed and has not been done since, '
  + 'do it now in fewer words: call the tool, or reply with your answer. Otherwise reply with your answer.'

/** What the turn's last assistant message amounts to. */
type LastMessage = { readonly reason: TurnContinuationReason } | { readonly reason: 'actionable' } | undefined

/**
 * Classify the turn's last assistant message from the durable log. The stop
 * boundary is reached only after a model call in the turn, so the latest
 * `assistant/message` belongs to this turn; the guards below name the
 * conditions the loop rules out rather than assume them.
 */
function classifyLastMessage(session: Session, turn: number): LastMessage {
  for (let seq = session.seq - 1; seq >= 0; seq--) {
    // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
    const event: SessionEvent | undefined = session.eventAt(SessionSeq(seq))
    /* v8 ignore next -- every seq below the captured length is readable. */
    if (event === undefined || event.type !== 'assistant/message') continue
    /* v8 ignore next -- the stop boundary follows a model call in this turn. */
    if (event.data.turn !== turn) return undefined
    const { message, stream } = event.data
    if (stream.some(entry => entry.type === 'chunk' && entry.chunk.type === 'finish' && entry.chunk.reason.kind === 'max-tokens')) {
      return { reason: 'max-tokens' }
    }
    const actionable = message.content.some(block =>
      block.type === 'tool-call' || (block.type === 'text' && block.text.trim() !== ''))
    return actionable ? { reason: 'actionable' } : { reason: 'empty' }
  }
  /* v8 ignore next -- see above: a turn at its stop boundary has an assistant message. */
  return undefined
}

/**
 * Whether the current turn holds a cut-off message that no notice of this
 * plugin has answered, by the rule the readers of the turn's outcome apply.
 */
function cutOffOwed(session: Session): boolean {
  let start = session.seq - 1
  /* v8 ignore next -- a turn at its stop boundary has a `turn/start` below it. */
  // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
  while (start > 0 && session.eventAt(SessionSeq(start))?.type !== 'turn/start') start--
  const cutOffs = new TurnCutOffs()
  for (let seq = start; seq < session.seq; seq++) {
    // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
    const event = session.eventAt(SessionSeq(seq))
    /* v8 ignore next -- every seq below the captured length is readable. */
    if (event !== undefined) cutOffs.observe(event)
  }
  return cutOffs.owed
}

/** Continuation notices already sent in one agent's current turn. */
interface TurnBudget {
  turn: number
  used: number
}

/**
 * Install the turn-stopping listener.
 * @param ctx - plugin context; the listener is disposed with it.
 * @param config - validated bound and max-tokens opt-in.
 */
export function apply(ctx: Context, config: Config): void {
  const budgets = new WeakMap<Agent, TurnBudget>()
  ctx.on('agent/turn-stopping', ({ agent, turn }) => {
    const last = classifyLastMessage(agent.session, turn)
    /* v8 ignore next -- see `classifyLastMessage`: a turn at its stop boundary has an assistant message. */
    if (last === undefined) return
    let reason: TurnContinuationReason
    let text: string
    let after: string
    if (last.reason === 'max-tokens') {
      if (!config.onMaxTokens) return
      reason = 'max-tokens'
      text = MAX_TOKENS_NOTICE
      after = 'the output limit'
    } else if (config.onMaxTokens && cutOffOwed(agent.session)) {
      // The last message is whole, so the owed cut-off message is an earlier one.
      reason = 'max-tokens'
      text = EARLIER_CUT_OFF_NOTICE
      after = 'an earlier message hit the output limit'
    } else if (last.reason === 'empty') {
      reason = 'empty'
      text = EMPTY_TURN_NOTICE
      after = 'an empty message'
    } else {
      return
    }
    const budget = budgets.get(agent)
    const used = budget?.turn === turn ? budget.used : 0
    if (used >= config.maxContinuations) return
    const attempt = used + 1
    budgets.set(agent, { turn, used: attempt })
    agent.steer(createUserMessage({
      content: [{ type: 'text', text }],
      source: {
        kind: 'turn-continuation',
        reason,
        attempt,
        form: 'notice',
        summary: `continued after ${after} (${attempt}/${config.maxContinuations})`,
      },
    }))
  })
}
