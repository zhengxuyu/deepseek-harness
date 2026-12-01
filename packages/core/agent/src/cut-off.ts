/**
 * Whether a turn the agent loop ended `max-tokens` finished what it was writing.
 *
 * The loop reports `max-tokens` for a turn in which any model message was cut
 * off at the output limit, also when the model went on afterwards: its reason
 * answers whether output was lost, not whether the work was done. Every reader
 * that has to tell a parent, a Team Lead, or a headless caller whether the
 * turn's work is finished folds the same rule here, so they agree.
 *
 * @module @deepseek-ai/dsh-agent/cut-off
 */

import type { SessionEvent } from '@deepseek-ai/dsh-session'

/** Whether a model message ended at the output limit. */
function cutOff(message: SessionEvent<'assistant/message'>['data']): boolean {
  return message.stream.some(entry =>
    entry.type === 'chunk' && entry.chunk.type === 'finish' && entry.chunk.reason.kind === 'max-tokens')
}

/**
 * Follows the model messages of one Session, turn by turn. A turn the loop
 * ended `max-tokens` finished its work only when a continuation notice, which
 * tells the model to write the cut-off message again, came after the turn's
 * last cut-off message, and the model message after that notice was whole.
 *
 * The notice is the one `@deepseek-ai/dsh-experimental-turn-continuation`
 * sends, recognized by its source (kind `turn-continuation`, reason
 * `max-tokens`); this package does not import the plugin. The notice need not
 * follow the cut-off message directly. When other messages were already
 * waiting, the loop goes straight into the next step without asking the plugin,
 * and the plugin sends its notice at the end of the turn instead; until it
 * does, the cut-off message is still owed.
 */
export class TurnCutOffs {
  /** A model message of this turn was cut off and no continuation notice has come since. */
  private unanswered = false
  /** A continuation notice came and the model has not written a whole message since. */
  private awaited = false
  /** A model message of this turn was cut off. */
  private seen = false

  /**
   * Feed one event of the followed Session, in log order.
   * @param event - any Session event; only turn starts, user messages, and model messages are read.
   */
  observe(event: SessionEvent): void {
    if (event.type === 'turn/start') {
      this.unanswered = false
      this.awaited = false
      this.seen = false
      return
    }
    if (event.type === 'user/message') {
      // The source kind is declared by the continuation plugin, which this package does not import.
      const source: { readonly kind: string; readonly reason?: unknown } = event.data.source
      if (source.kind === 'turn-continuation' && source.reason === 'max-tokens' && this.unanswered) {
        this.unanswered = false
        this.awaited = true
      }
      return
    }
    if (event.type !== 'assistant/message') return
    this.awaited = false
    if (!cutOff(event.data)) return
    this.unanswered = true
    this.seen = true
  }

  /**
   * Whether the current turn holds a cut-off message that no continuation
   * notice has answered yet: what the continuation plugin still has to ask for.
   */
  get owed(): boolean {
    return this.unanswered
  }

  /**
   * How a turn that just ended is counted.
   * @param reason - the end or stop reason the agent loop reported for the turn.
   * @returns `completed` for a `max-tokens` turn whose cut-off messages were
   *   observed, answered by a continuation notice, and written again whole;
   *   else `reason`. A `max-tokens` turn whose messages were never observed
   *   stays `max-tokens`.
   */
  outcome<Reason extends string>(reason: Reason): Reason | 'completed' {
    return reason === 'max-tokens' && this.seen && !this.unanswered && !this.awaited ? 'completed' : reason
  }
}

/**
 * Count the turn that `end` closed, from the events of its Session.
 * @param events - a suffix of one Session's log that holds the whole turn `end` closed.
 * @param end - the `turn/end` event of the turn to count; it must be one of `events`.
 * @returns the kind `end` recorded, or `completed` under the rule of {@link TurnCutOffs}.
 */
export function countedTurnEnd(
  events: readonly SessionEvent[],
  end: SessionEvent<'turn/end'>,
): SessionEvent<'turn/end'>['data']['reason']['kind'] {
  const kind = end.data.reason.kind
  if (kind !== 'max-tokens') return kind
  const cutOffs = new TurnCutOffs()
  for (const event of events) {
    if (event === end) break
    cutOffs.observe(event)
  }
  return cutOffs.outcome(kind)
}
