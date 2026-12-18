/** Settlement over the Team board: waiting, waking, stalling, deadlines, and disposal. */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import * as TurnContinuation from '@deepseek-ai/dsh-experimental-turn-continuation'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SubagentService from '@deepseek-ai/dsh-subagent'
import * as SubagentSpawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import TeamService, { TeamError, TeamTaskId } from '@deepseek-ai/dsh-experimental-agent-team'
import { MockAdapter, maxTokensResponse, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { TestSessionQuery } from '../../agent-team/tests/test-session-query.ts'
import * as Settlement from '../src/index.ts'
import { Config } from '../src/index.ts'

const SIGNAL = new AbortController().signal
const roots: string[] = []

afterEach(() => {
  vi.useRealTimers()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

async function setup(
  script: ConstructorParameters<typeof MockAdapter>[0],
  config: Partial<Settlement.Config> = {},
  workspace?: string,
) {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  const storageRoot = mkdtempSync(join(tmpdir(), 'dsh-team-settlement-'))
  roots.push(storageRoot)
  if (workspace !== undefined) await ctx.plugin(LocalFileSystem, { cwd: workspace })
  await ctx.plugin(JsonlSessionPersistence, { root: storageRoot })
  await ctx.plugin(TestSessionQuery)
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(SubagentService)
  await ctx.plugin(SubagentSpawn, { providerName: 'spawn' })
  await ctx.plugin(TeamService, { trackSubagentRuns: true })
  const fiber = await ctx.plugin(Settlement, { deadlineMs: 3_600_000, stallMs: 10_000, stopGraceMs: 5_000, outputs: [], ...config })
  ctx.llm.registerAdapter(['mock'], new MockAdapter(script))
  const lead = await ctx.agentLoop.create(SessionId('lead'), { provider: 'mock', model: 'mock' })
  const begin = (root: Agent, task = 'the request') => {
    const settlement = ctx.get('headlessSettlement')
    if (settlement === undefined) throw new Error('settlement not provided')
    return settlement.begin(root, task)
  }
  return { ctx, lead, fiber, begin }
}

function prompt(text: string) {
  return createUserMessage({ content: content(text), source: { kind: 'user' } })
}

function content(text: string) {
  return [{ type: 'text' as const, text }]
}

/** Every settlement reminder in the root's log. */
function reminders(agent: Agent) {
  return agent.session.snapshotEvents()
    .flatMap(event => event.type === 'user/message' && event.data.source.kind === 'agent-team-settlement' ? [event.data] : [])
}

async function spawnTeammate(ctx: Context, lead: Agent, name: string): Promise<Agent> {
  const started = await ctx.agentTeams.spawnTeammate(lead, {
    name, description: `${name} responsibility`, prompt: content(`${name} initial`), context: 'fresh', provider: 'spawn', signal: SIGNAL,
  })
  return vi.waitFor(() => {
    const agent = ctx.agents.get(started.member.id)
    expect(agent?.status).toBe('running')
    return agent!
  }, { timeout: 5_000 })
}

describe('agent-team-settlement', () => {
  it('validates config: all three windows are required and bounded', () => {
    expect(() => new Config({ deadlineMs: 1 } as never)).toThrow()
    expect(() => new Config({ deadlineMs: 1, stallMs: 10_000 } as never)).toThrow()
    expect(() => new Config({ deadlineMs: 2_147_483_648, stallMs: 10_000, stopGraceMs: 1, outputs: [] })).toThrow()
    expect(new Config({ deadlineMs: 1, stallMs: 10_000, stopGraceMs: 1 } as never))
      .toEqual({ deadlineMs: 1, stallMs: 10_000, stopGraceMs: 1, outputs: [] })
    expect(() => new Config({ deadlineMs: 1, stallMs: 10_000, stopGraceMs: 1, outputs: [{ path: 'a', kind: 'folder' }] } as never)).toThrow()
  })

  it('records the run\'s task as in-progress work owned by the root, cut to the board\'s limits', async () => {
    const long = await setup([])
    await long.begin(long.lead, `  ${'s'.repeat(250)}\n${'d'.repeat(20_000)}`)
    const [cut] = long.ctx.agentTeams.listTasks(long.lead)
    expect(cut).toMatchObject({ status: 'in_progress', ownerName: 'lead', subject: 's'.repeat(200) })
    expect(cut!.description).toHaveLength(16_384)
    const short = await setup([])
    await short.begin(short.lead, 'one line')
    expect(short.ctx.agentTeams.listTasks(short.lead)).toMatchObject([
      { status: 'in_progress', subject: 'one line', description: 'one line' },
    ])
  })

  it('completes the run\'s task when the root\'s turn completed with nothing else outstanding, and unregisters on dispose', async () => {
    const { ctx, lead, fiber, begin } = await setup([textResponse('done')])
    const run = await begin(lead)
    lead.followup(prompt('the request'))
    await expect(run.settle()).resolves.toEqual({ unsettled: [] })
    expect(ctx.agentTeams.listTasks(lead)).toMatchObject([{ status: 'completed', ownerName: 'lead' }])
    await fiber.dispose()
    expect(ctx.get('headlessSettlement')).toBeUndefined()
  })

  it('loses the run\'s task when the root never ran a turn', async () => {
    const { ctx, lead, begin } = await setup([])
    const run = await begin(lead)
    const [task] = ctx.agentTeams.listTasks(lead)
    await expect(run.settle()).resolves.toEqual({
      unsettled: [{ id: task!.id, subject: 'the request', owner: 'lead', state: 'lost', reason: 'no turn ran' }],
    })
    expect(ctx.agentTeams.getTask(lead, task!.id)).toMatchObject({ status: 'lost', lostCause: 'owner-failed' })
  })

  it.each([
    // The continuation plugin's notice asks for the cut-off message again, and the message after it is whole.
    ['the continuation plugin', true, 'completed'],
    // Any other message starts a step too, but nothing asked for the cut-off message again.
    ['another message', false, 'lost'],
  ] as const)('after the root was cut off and then continued by %s, leaves the run\'s task %s', async (_name, plugin, status) => {
    const { ctx, lead, begin } = await setup([maxTokensResponse('cut off'), textResponse('finished')])
    if (plugin) {
      await ctx.plugin(TurnContinuation, { maxContinuations: 1, onMaxTokens: true })
    } else {
      let steered = false
      ctx.on('agent/turn-stopping', ({ agent }) => {
        if (steered) return
        steered = true
        agent.steer(prompt('an unrelated message'))
      })
    }
    const ends: string[] = []
    ctx.on('session/event', (_session, event) => { if (event.type === 'turn/end') ends.push(event.data.reason.kind) })
    const run = await begin(lead)
    lead.followup(prompt('the request'))
    const [task] = ctx.agentTeams.listTasks(lead)
    const report = await run.settle()
    // The loop reports the turn as cut off either way.
    expect(ends).toEqual(['max-tokens'])
    expect(ctx.agentTeams.getTask(lead, task!.id).status).toBe(status)
    expect(report.unsettled.map(row => row.reason)).toEqual(status === 'completed' ? [] : ['the turn ended max-tokens'])
  })

  it('loses the run\'s task when the root\'s turn did not complete', async () => {
    const { ctx, lead, begin } = await setup([maxTokensResponse('cut off')])
    const run = await begin(lead)
    lead.followup(prompt('the request'))
    const [task] = ctx.agentTeams.listTasks(lead)
    await expect(run.settle()).resolves.toEqual({
      unsettled: [{ id: task!.id, subject: 'the request', owner: 'lead', state: 'lost', reason: 'the turn ended max-tokens' }],
    })
    expect(ctx.agentTeams.getTask(lead, task!.id)).toMatchObject({ status: 'lost', lostCause: 'owner-failed' })
  })

  it('reminds the root once to complete a run\'s task that declares outputs, then loses it', async () => {
    const { ctx, lead, begin } = await setup(
      [textResponse('done'), textResponse('still done')],
      { outputs: [{ path: 'out/result.json', kind: 'json' }] },
    )
    const run = await begin(lead)
    lead.followup(prompt('the request'))
    const [task] = ctx.agentTeams.listTasks(lead)
    expect(task).toMatchObject({ status: 'in_progress', outputs: [{ path: 'out/result.json', kind: 'json' }] })
    await expect(run.settle()).resolves.toEqual({
      unsettled: [{
        id: task!.id,
        subject: 'the request',
        owner: 'lead',
        state: 'lost',
        reason: 'the turn completed without completing the task and its declared outputs, after one reminder',
      }],
    })
    expect(ctx.agentTeams.getTask(lead, task!.id)).toMatchObject({ status: 'lost', lostCause: 'owner-failed' })
    expect(reminders(lead)).toHaveLength(1)
    const [reminder] = reminders(lead)
    expect(reminder!.source).toMatchObject({
      taskId: task!.id, form: 'notice', summary: `reminded to complete ${task!.id} and its declared outputs`,
    })
    expect(reminder!.content).toEqual([{
      type: 'text',
      text: `Your turn ended, but task ${task!.id}, which this run was started with and you own, is still in progress. `
        + 'It declares outputs that are checked on disk: out/result.json. '
        + `Produce them, then call team_task_update with action complete on ${task!.id} at revision 1. `
        + 'This reminder is sent once; if your next turn ends with the task still in progress, the run records it as lost.',
    }])
  })

  it('accepts a run\'s task with declared outputs that the root completes after the reminder', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'dsh-team-settlement-workspace-'))
    roots.push(workspace)
    const { ctx, lead, begin } = await setup(
      [textResponse('done'), 'hang'],
      { outputs: [{ path: 'result.txt', kind: 'file' }] },
      workspace,
    )
    const run = await begin(lead)
    lead.followup(prompt('the request'))
    const [task] = ctx.agentTeams.listTasks(lead)
    const settled = run.settle()
    await vi.waitFor(() => {
      expect(reminders(lead)).toHaveLength(1)
    }, { timeout: 5_000 })
    writeFileSync(join(workspace, 'result.txt'), 'the result')
    await ctx.agentTeams.updateTask(lead, { taskId: task!.id, expectedRevision: task!.revision, action: 'complete' })
    lead.cancel({ kind: 'user' })
    await expect(settled).resolves.toEqual({ unsettled: [] })
    expect(ctx.agentTeams.getTask(lead, task!.id)).toMatchObject({ status: 'completed', artifacts: [{ path: 'result.txt', bytes: 10 }] })
  })

  it('accepts a run\'s task the root completed or deleted itself and reports one it left pending', async () => {
    const completed = await setup([])
    const completedRun = await completed.begin(completed.lead, 'completed by the root')
    const [first] = completed.ctx.agentTeams.listTasks(completed.lead)
    await completed.ctx.agentTeams.updateTask(completed.lead, { taskId: first!.id, expectedRevision: first!.revision, action: 'complete' })
    await expect(completedRun.settle()).resolves.toEqual({ unsettled: [] })

    const released = await setup([])
    const releasedRun = await released.begin(released.lead, 'released by the root')
    const [second] = released.ctx.agentTeams.listTasks(released.lead)
    const pending = await released.ctx.agentTeams.updateTask(released.lead, { taskId: second!.id, expectedRevision: second!.revision, action: 'release' })
    await expect(releasedRun.settle()).resolves.toEqual({
      unsettled: [{ id: second!.id, subject: 'released by the root', state: 'pending', reason: 'the run\'s task was left pending' }],
    })

    const deleted = await setup([])
    const deletedRun = await deleted.begin(deleted.lead, 'deleted by the root')
    const [third] = deleted.ctx.agentTeams.listTasks(deleted.lead)
    const open = await deleted.ctx.agentTeams.updateTask(deleted.lead, { taskId: third!.id, expectedRevision: third!.revision, action: 'release' })
    await deleted.ctx.agentTeams.updateTask(deleted.lead, { taskId: open.id, expectedRevision: open.revision, action: 'delete' })
    await expect(deletedRun.settle()).resolves.toEqual({ unsettled: [] })
    expect(pending.status).toBe('pending')
  })

  it('reports a task nobody started and a task whose owner stopped without completing it', async () => {
    const { ctx, lead, begin } = await setup([textResponse('done')])
    const run = await begin(lead)
    const idle = await ctx.agentTeams.createTask(lead, { subject: 'never started', description: 'never started' })
    const held = await ctx.agentTeams.createTask(lead, { subject: 'dropped', description: 'dropped' })
    await ctx.agentTeams.updateTask(lead, { taskId: held.id, expectedRevision: held.revision, action: 'claim' })
    await ctx.agentTeams.markLost(lead, held.id, 'owner-failed')
    lead.followup(prompt('the request'))
    await expect(run.settle()).resolves.toEqual({
      unsettled: [
        { id: idle.id, subject: 'never started', state: 'pending', reason: 'nobody is working on it' },
        { id: held.id, subject: 'dropped', owner: 'lead', state: 'lost', reason: 'its owner stopped without completing it' },
      ],
    })
    expect(ctx.agentTeams.listTasks(lead)[0]).toMatchObject({ status: 'completed' })
  })

  it('marks work left in progress by an earlier process lost, and reports only what this run touched', async () => {
    const { ctx, lead, begin } = await setup([textResponse('done')])
    const stale = await ctx.agentTeams.beginTask(lead, { subject: 'earlier run', description: 'earlier run' })
    const untouched = await ctx.agentTeams.createTask(lead, { subject: 'earlier pending', description: 'earlier pending' })
    const edited = await ctx.agentTeams.createTask(lead, { subject: 'earlier edited', description: 'earlier edited' })
    const run = await begin(lead)
    expect(ctx.agentTeams.getTask(lead, stale.id)).toMatchObject({ status: 'lost', lostCause: 'run-ended' })
    await ctx.agentTeams.updateTask(lead, { taskId: edited.id, expectedRevision: edited.revision, action: 'edit', subject: 'edited now' })
    lead.followup(prompt('the request'))
    await expect(run.settle()).resolves.toEqual({
      unsettled: [{ id: edited.id, subject: 'edited now', state: 'pending', reason: 'nobody is working on it' }],
    })
    expect(ctx.agentTeams.getTask(lead, untouched.id).status).toBe('pending')
  })

  it('restarts a run whose declared outputs its lost predecessor also declared', async () => {
    const { ctx, lead, begin } = await setup([textResponse('done')], { outputs: [{ path: 'out/result.json', kind: 'json' }] })
    await begin(lead, 'the request')
    const [earlier] = ctx.agentTeams.listTasks(lead)
    // A later process begins the same run on the same Lead log.
    await begin(lead, 'the request')
    expect(ctx.agentTeams.getTask(lead, earlier!.id)).toMatchObject({ status: 'lost', lostCause: 'run-ended' })
    const current = ctx.agentTeams.listTasks(lead).find(task => task.id !== earlier!.id)
    expect(current).toMatchObject({ status: 'in_progress', outputs: [{ path: 'out/result.json', kind: 'json' }] })
  })

  it('follows a delegated run to completion and lets its notice run the root again', async () => {
    const { ctx, lead, begin } = await setup([
      textResponse('child done'),
      textResponse('root closes after the notice'),
    ])
    const followed = await begin(lead)
    const controller = new AbortController()
    const run = await ctx.subagents.start('spawn', {
      prompt: content('delegated'), parent: lead, signal: controller.signal,
    })
    await vi.waitFor(() => { expect(ctx.agentTeams.outstandingTasks(lead)).toHaveLength(2) })
    const settled = followed.settle()
    await expect(run.result).resolves.toMatchObject({ stopReason: 'completed' })
    // The root is woken exactly as a settlement notice would wake it.
    lead.followup(prompt('notice'))
    await run.dispose()
    await expect(settled).resolves.toEqual({ unsettled: [] })
    expect(lead.status).toBe('idle')
    expect(ctx.agentTeams.listTasks(lead)).toMatchObject([{ status: 'completed' }, { status: 'completed' }])
  })

  it('marks the run\'s task and other Lead-held work lost after a stall with nothing running', async () => {
    const { ctx, lead, begin } = await setup([])
    const run = await begin(lead)
    const [own] = ctx.agentTeams.listTasks(lead)
    const task = await ctx.agentTeams.createTask(lead, { subject: 'held by lead', description: 'held' })
    await ctx.agentTeams.updateTask(lead, { taskId: task.id, expectedRevision: task.revision, action: 'claim' })
    vi.useFakeTimers()
    const settled = run.settle()
    await vi.waitFor(async () => {
      await vi.advanceTimersByTimeAsync(10_000)
      expect(ctx.agentTeams.getTask(lead, task.id).status).toBe('lost')
    })
    const reason = 'its owner was not running and nothing changed for 10000 ms'
    await expect(settled).resolves.toEqual({
      unsettled: [
        { id: own!.id, subject: 'the request', owner: 'lead', state: 'lost', reason },
        { id: task.id, subject: 'held by lead', owner: 'lead', state: 'lost', reason },
      ],
    })
    expect(ctx.agentTeams.getTask(lead, own!.id)).toMatchObject({ status: 'lost', lostCause: 'run-ended' })
    expect(ctx.agentTeams.getTask(lead, task.id)).toMatchObject({ lostCause: 'run-ended', ownerName: 'lead' })
  })

  it('ends at the deadline, not as a stall, when less than a stall window remains', async () => {
    const { ctx, lead, begin } = await setup([], { deadlineMs: 4_000 })
    const run = await begin(lead)
    const [own] = ctx.agentTeams.listTasks(lead)
    const task = await ctx.agentTeams.createTask(lead, { subject: 'held by lead', description: 'held' })
    await ctx.agentTeams.updateTask(lead, { taskId: task.id, expectedRevision: task.revision, action: 'claim' })
    vi.useFakeTimers()
    const settled = run.settle()
    await vi.advanceTimersByTimeAsync(3_999)
    expect(ctx.agentTeams.getTask(lead, task.id).status).toBe('in_progress')
    await vi.waitFor(async () => {
      await vi.advanceTimersByTimeAsync(1)
      expect(ctx.agentTeams.getTask(lead, task.id).status).toBe('lost')
    })
    const reason = 'still in progress at the 4000 ms deadline'
    await expect(settled).resolves.toEqual({
      unsettled: [
        { id: own!.id, subject: 'the request', owner: 'lead', state: 'lost', reason },
        { id: task.id, subject: 'held by lead', owner: 'lead', state: 'lost', reason },
      ],
    })
  })

  it('keeps waiting on a running owner until the deadline, then interrupts it and marks its task lost', async () => {
    const { ctx, lead, begin } = await setup(['hang'], { deadlineMs: 15_000 })
    const run = await begin(lead)
    const [own] = ctx.agentTeams.listTasks(lead)
    const mate = await spawnTeammate(ctx, lead, 'mate')
    const task = await ctx.agentTeams.createTask(lead, { subject: 'long', description: 'long' })
    await ctx.agentTeams.updateTask(mate, { taskId: task.id, expectedRevision: task.revision, action: 'claim' })
    vi.useFakeTimers()
    const settled = run.settle()
    // A stall window passes with the owner still running: not a stall.
    await vi.advanceTimersByTimeAsync(10_000)
    expect(ctx.agentTeams.getTask(lead, task.id).status).toBe('in_progress')
    await vi.advanceTimersByTimeAsync(5_000)
    vi.useRealTimers()
    const reason = 'still in progress at the 15000 ms deadline'
    await expect(settled).resolves.toEqual({
      unsettled: [
        { id: own!.id, subject: 'the request', owner: 'lead', state: 'lost', reason },
        { id: task.id, subject: 'long', owner: 'mate', state: 'lost', reason },
      ],
    })
    // The deadline stopped the teammate's turn; nothing is left running.
    expect(mate.status).not.toBe('running')
    expect(ctx.agentTeams.listMembers(lead).find(member => member.name === 'mate')?.status).toBe('inactive')
    await vi.waitFor(() => { expect(ctx.agents.get(mate.id)).toBeUndefined() }, { timeout: 5_000 })
  })

  it('reports without a member that has not stopped when the stop window passes', async () => {
    const { ctx, lead, begin } = await setup([], { deadlineMs: 1, stopGraceMs: 2_000 })
    const run = await begin(lead)
    const [own] = ctx.agentTeams.listTasks(lead)
    vi.spyOn(ctx.agentTeams, 'interruptTeammates').mockReturnValue(new Promise(() => undefined))
    vi.useFakeTimers()
    const settled = run.settle()
    await vi.advanceTimersByTimeAsync(2_001)
    vi.useRealTimers()
    await expect(settled).resolves.toEqual({
      unsettled: [{
        id: own!.id,
        subject: 'the request',
        owner: 'lead',
        state: 'lost',
        reason: 'still in progress at the 1 ms deadline; its owner had not stopped 2000 ms after the deadline',
      }],
    })
  })

  it('cancels a root turn still running at the deadline and marks the run\'s task lost', async () => {
    const { ctx, lead, begin } = await setup(['hang'], { deadlineMs: 15_000 })
    const run = await begin(lead)
    const [own] = ctx.agentTeams.listTasks(lead)
    lead.followup(prompt('the request'))
    await vi.waitFor(() => { expect(lead.status).toBe('running') })
    vi.useFakeTimers()
    const settled = run.settle()
    await vi.advanceTimersByTimeAsync(15_000)
    vi.useRealTimers()
    await expect(settled).resolves.toEqual({
      unsettled: [{
        id: own!.id, subject: 'the request', owner: 'lead', state: 'lost', reason: 'still in progress at the 15000 ms deadline',
      }],
    })
    expect(lead.status).toBe('idle')
    expect(ctx.agentTeams.getTask(lead, own!.id)).toMatchObject({ status: 'lost', lostCause: 'run-ended' })
  })

  it('waits for the teammate the root gave the run\'s task to, and does not complete it from the root\'s turn', async () => {
    const { ctx, lead, begin } = await setup(['hang', textResponse('done')])
    const run = await begin(lead)
    const [own] = ctx.agentTeams.listTasks(lead)
    const mate = await spawnTeammate(ctx, lead, 'mate')
    const given = await ctx.agentTeams.updateTask(lead, { taskId: own!.id, expectedRevision: own!.revision, action: 'reassign', owner: 'mate' })
    lead.followup(prompt('the request'))
    const settled = run.settle()
    let done = false
    void settled.then(() => { done = true })
    await vi.waitFor(() => { expect(lead.status).toBe('idle') })
    await new Promise(resolve => setTimeout(resolve, 100))
    // The root's turn completed, but the task is the teammate's now and the teammate is still working.
    expect(done).toBe(false)
    expect(ctx.agentTeams.getTask(lead, own!.id)).toMatchObject({ status: 'in_progress', ownerName: 'mate', revision: given.revision })
    await ctx.agentTeams.updateTask(mate, { taskId: own!.id, expectedRevision: given.revision, action: 'complete' })
    await expect(settled).resolves.toEqual({ unsettled: [] })
    // The interrupted teammate keeps the brief it was mailed with the task, so it is ended, not left idle.
    ctx.agentTeams.interrupt(lead, 'mate')
    mate.cancel({ kind: 'parent' })
    await vi.waitFor(() => { expect(ctx.agents.get(mate.id)).toBeUndefined() }, { timeout: 5_000 })
  })

  it('keeps waiting when the root gives the run\'s task away while it is being closed', async () => {
    const { ctx, lead, begin } = await setup(['hang', textResponse('done')], { deadlineMs: 1_500 })
    const run = await begin(lead)
    const [own] = ctx.agentTeams.listTasks(lead)
    const mate = await spawnTeammate(ctx, lead, 'mate')
    const markCompleted = ctx.agentTeams.markCompleted.bind(ctx.agentTeams)
    const closing = vi.spyOn(ctx.agentTeams, 'markCompleted').mockImplementationOnce(async (caller, id, ownerId) => {
      await ctx.agentTeams.updateTask(lead, { taskId: id, expectedRevision: own!.revision, action: 'reassign', owner: 'mate' })
      return await markCompleted(caller, id, ownerId)
    })
    lead.followup(prompt('the request'))
    await expect(run.settle()).resolves.toEqual({
      unsettled: [{
        id: own!.id, subject: 'the request', owner: 'mate', state: 'lost', reason: 'still in progress at the 1500 ms deadline',
      }],
    })
    expect(closing).toHaveBeenCalledTimes(1)
    expect(mate.status).not.toBe('running')
    mate.cancel({ kind: 'parent' })
    await vi.waitFor(() => { expect(ctx.agents.get(mate.id)).toBeUndefined() }, { timeout: 5_000 })
  })

  it('fails the settlement when the run\'s task cannot be recorded as completed', async () => {
    const { ctx, lead, begin } = await setup([textResponse('done')])
    const run = await begin(lead)
    vi.spyOn(ctx.agentTeams, 'markCompleted').mockRejectedValue(new Error('the log is not writable'))
    lead.followup(prompt('the request'))
    await expect(run.settle()).rejects.toThrow('the log is not writable')
  })

  it('reports a task by the state its owner left it in while it was being abandoned', async () => {
    const { ctx, lead, begin } = await setup([], { deadlineMs: 1 })
    const run = await begin(lead)
    const [own] = ctx.agentTeams.listTasks(lead)
    const tasks = []
    for (const subject of ['completed first', 'released first', 'unchanged']) {
      const task = await ctx.agentTeams.createTask(lead, { subject, description: subject })
      tasks.push(await ctx.agentTeams.updateTask(lead, { taskId: task.id, expectedRevision: task.revision, action: 'claim' }))
    }
    const [completed, released, unchanged] = tasks
    const markLost = ctx.agentTeams.markLost.bind(ctx.agentTeams)
    const refused = new TeamError('left in progress first', 'TEAM_TASK_INVALID_TRANSITION')
    vi.spyOn(ctx.agentTeams, 'markLost').mockImplementation(async (caller, id, cause) => {
      if (id === completed!.id) {
        await ctx.agentTeams.markCompleted(caller, id, caller.id)
        throw refused
      }
      if (id === released!.id) {
        await ctx.agentTeams.updateTask(caller, { taskId: id, expectedRevision: released!.revision, action: 'release' })
        throw refused
      }
      if (id === unchanged!.id) throw refused
      return await markLost(caller, id, cause)
    })
    await expect(run.settle()).resolves.toEqual({
      unsettled: [
        { id: own!.id, subject: 'the request', owner: 'lead', state: 'lost', reason: 'still in progress at the 1 ms deadline' },
        { id: released!.id, subject: 'released first', state: 'pending', reason: 'nobody is working on it' },
        { id: unchanged!.id, subject: 'unchanged', owner: 'lead', state: 'in_progress', reason: 'it was left in progress' },
      ],
    })
    expect(ctx.agentTeams.getTask(lead, TeamTaskId(completed!.id)).status).toBe('completed')
  })

  it('reports a task whose lost mark failed, and still marks the tasks after it', async () => {
    const { ctx, lead, begin } = await setup([], { deadlineMs: 1 })
    const run = await begin(lead, 'first')
    const [first] = ctx.agentTeams.listTasks(lead)
    const tasks = []
    for (const subject of ['second', 'third']) {
      const task = await ctx.agentTeams.createTask(lead, { subject, description: subject })
      await ctx.agentTeams.updateTask(lead, { taskId: task.id, expectedRevision: task.revision, action: 'claim' })
      tasks.push(task)
    }
    const [second, third] = tasks
    vi.spyOn(ctx.agentTeams, 'markLost')
      .mockRejectedValueOnce(new Error('disk full'))
      .mockRejectedValueOnce('refused')
    const reason = 'still in progress at the 1 ms deadline'
    await expect(run.settle()).resolves.toEqual({
      unsettled: [
        { id: first!.id, subject: 'first', owner: 'lead', state: 'in_progress', reason: `${reason}; recording it as lost failed: disk full` },
        { id: second!.id, subject: 'second', owner: 'lead', state: 'in_progress', reason: `${reason}; recording it as lost failed: refused` },
        { id: third!.id, subject: 'third', owner: 'lead', state: 'lost', reason },
      ],
    })
    expect(ctx.agentTeams.getTask(lead, first!.id).status).toBe('in_progress')
  })

  it('abandons its wait when the plugin is disposed', async () => {
    const { ctx, lead, fiber, begin } = await setup([])
    const run = await begin(lead)
    const task = await ctx.agentTeams.createTask(lead, { subject: 'waiting', description: 'waiting' })
    await ctx.agentTeams.updateTask(lead, { taskId: task.id, expectedRevision: task.revision, action: 'claim' })
    const settled = run.settle()
    await new Promise(resolve => setTimeout(resolve, 5))
    await fiber.dispose()
    await expect(settled).rejects.toThrow('agent-team-settlement disposed')
    expect(ctx.agentTeams.getTask(lead, task.id).status).toBe('in_progress')
  })
})
