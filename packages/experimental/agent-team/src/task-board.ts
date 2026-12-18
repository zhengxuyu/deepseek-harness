/** Shared Team task DAG commands and runtime-enriched views. */

import type { Agent } from '@deepseek-ai/dsh-agent'
import type { FileSystem } from '@deepseek-ai/dsh-fs'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SubagentStopReason } from '@deepseek-ai/dsh-subagent'
import { assertSupportedJsonSchema } from '@deepseek-ai/dsh-tools'
import type { TeamMembership } from './roster.ts'
import { taskBrief } from './brief.ts'
import { errorMessage, TeamError } from './error.ts'
import { inspectionCurrent, inspectOutputs, settleOutputs } from './settle.ts'
import type { OutputInspection, OutputSettlement } from './settle.ts'
import type { TeamJournal } from './journal.ts'
import type { TeamState } from './projection.ts'
import { resolveActiveMember } from './roster.ts'
import { assertTaskGraphCandidate, TeamTaskGraphError } from './task-graph.ts'
import { isOutstanding, taskHoldsOutputs, taskOpen, taskStarted } from './task-status.ts'
import type { TeamTaskGraphViolation } from './task-graph.ts'
import { TeamId, TeamTaskId } from './types.ts'
import type {
  ArtifactContract,
  CompletedTeamTask,
  CreateTeamTaskRequest,
  DeletedTeamTask,
  InProgressTeamTask,
  LostTeamTask,
  OutstandingTeamTask,
  PendingTeamTask,
  TeamTaskAttempt,
  TeamTaskAttemptEnd,
  TeamTaskFields,
  TaskArtifact,
  TeamTaskLostCause,
  TeamStopReason,
  TeamTaskSnapshot,
  TeamTaskView,
  UpdateTeamTaskRequest,
} from './types.ts'
import { requiredText, writeScope } from './validation.ts'

/** Whether two normalized file or directory prefixes overlap on path components. */
function scopesOverlap(left: string, right: string): boolean {
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`)
}

const TASK_GRAPH_ERROR_CODES: Record<TeamTaskGraphViolation, string> = {
  missing: 'TEAM_TASK_NOT_FOUND',
  duplicate: 'TEAM_INVALID_ARGUMENT',
  cycle: 'TEAM_TASK_DEPENDENCY_CYCLE',
}

/** Work already under way that the harness records on the Lead board as one owned in-progress task. */
export interface TrackedRunRequest {
  readonly subject: string
  readonly description: string
  readonly ownerId: SessionId
  /** Files the work must produce, checked on disk when the task completes. */
  readonly outputs?: readonly ArtifactContract[]
}

/** The fields a transition carries over unchanged, with the status, owner, cause, owner goal, and recorded artifacts removed. */
function fields(task: TeamTaskSnapshot): TeamTaskFields {
  const {
    status: _status,
    ownerId: _ownerId,
    lostCause: _lostCause,
    ownerGoalRevision: _ownerGoalRevision,
    ownerStop: _ownerStop,
    artifacts: _artifacts,
    ...rest
  } = task
  return rest
}

/**
 * The carried-over fields with the current ownership closed as one more
 * attempt. A task with no owner has no ownership to close. The attempt records
 * the goal its owner worked toward, which for a lost task edited since is the
 * goal from before the edit.
 */
function closed(task: TeamTaskSnapshot, ended: TeamTaskAttemptEnd, reason: string | undefined): TeamTaskFields {
  const rest = fields(task)
  if (task.ownerId === undefined) return rest
  const goalRevision = task.ownerGoalRevision ?? task.goalRevision
  const attempt: TeamTaskAttempt = {
    ownerId: task.ownerId,
    ended,
    ...task.lostCause === undefined ? {} : { lostCause: task.lostCause },
    ...task.ownerStop === undefined ? {} : { ownerStop: task.ownerStop },
    ...reason === undefined ? {} : { reason },
    ...goalRevision === undefined ? {} : { goalRevision },
  }
  return { ...rest, attempts: [...task.attempts ?? [], attempt] }
}

/** One output path as a filesystem that ignores case and Unicode normalization sees it. */
function outputKey(path: string): string {
  return path.normalize('NFC').toLowerCase()
}

/** The task returned to `pending`, with no owner and no cause; its ownership, if any, becomes an attempt. */
function pending(task: TeamTaskSnapshot, ended: TeamTaskAttemptEnd, reason: string | undefined): PendingTeamTask {
  return { ...closed(task, ended, reason), status: 'pending' }
}

/** The task in progress under one owner; a previous owner's ownership becomes an attempt. */
function inProgress(task: TeamTaskSnapshot, ownerId: SessionId, reason?: string): InProgressTeamTask {
  return { ...closed(task, 'reassigned', reason), status: 'in_progress', ownerId }
}

/** The in-progress task completed under its owner, with the outputs the harness accepted. */
function completed(task: InProgressTeamTask, artifacts: TaskArtifact[]): CompletedTeamTask {
  return { ...fields(task), status: 'completed', ownerId: task.ownerId, ...artifacts.length === 0 ? {} : { artifacts } }
}

/** The in-progress task marked `lost`; its owner stays recorded. */
function lost(task: InProgressTeamTask, lostCause: TeamTaskLostCause, ownerStop?: TeamStopReason): LostTeamTask {
  return { ...fields(task), status: 'lost', ownerId: task.ownerId, lostCause, ...ownerStop === undefined ? {} : { ownerStop } }
}

/** The tombstone of a pending or lost task; a lost task's owner stays recorded and its cause does not. */
function deleted(task: TeamTaskSnapshot): DeletedTeamTask {
  return { ...fields(task), status: 'deleted', ...task.ownerId === undefined ? {} : { ownerId: task.ownerId } }
}

/**
 * A task that left its owner through another member's action: the previous
 * owner and what happened, for the notice the owner receives.
 */
export interface DisplacedOwner {
  readonly ownerId: SessionId
  /** The owner's roster name; only a member's task can be taken. */
  readonly ownerName: string
  /** Whether the owner holds no other in-progress task after the change. */
  readonly idle: boolean
  /** What the acting member did, completing the sentence "the Lead ...". */
  readonly action: string
  /** The reason the acting member gave, when it gave one. */
  readonly reason?: string
}

/** One committed member transition and, when it took the task from its owner, whom to tell. */
export interface TeamTaskUpdate {
  readonly view: TeamTaskView
  readonly displaced?: DisplacedOwner
  /** The brief for the member a `reassign` gave the task to, which the Lead's result leaves out: only the assignee reads it. */
  readonly brief?: string
}

/** What a new task adds to its id, revision, and text: the pending or the in-progress variant's remaining fields. */
type NewTaskRest =
  | Omit<PendingTeamTask, 'id' | 'revision' | 'subject' | 'description'>
  | Omit<InProgressTeamTask, 'id' | 'revision' | 'subject' | 'description'>

/** What the board needs from its host to check outputs at completion. */
export interface TeamTaskBoardHost {
  /** The workspace filesystem, read at completion; absent refuses to complete a task with declared outputs. */
  readonly fs: () => FileSystem | undefined
  /** Where completed outputs are retained, or undefined for hashing only. */
  readonly artifactRoot: string | undefined
  /** Largest declared output the completion check reads. */
  readonly maxOutputBytes: number
  /** Report a failure that cannot undo a committed change, such as a retained copy that could not be written. */
  readonly warn: (message: string) => void
}

/** An inspection of one task's declared outputs at one revision, made before the Lead transaction. */
interface EarlyInspection {
  /** The revision inspected; absent when nothing was read. */
  readonly revision?: number
  /** The inspection, or absent when no fs service was available to make it. */
  readonly inspection?: OutputInspection | undefined
}

/** Refuse a completion whose declared outputs cannot be read for want of the fs service. */
function uncheckable(): never {
  throw new TeamError('completing a task with declared outputs requires the fs service', 'TEAM_OUTPUTS_UNCHECKABLE')
}

/** No early inspection: the transaction reads the outputs itself. */
const NOT_INSPECTED: EarlyInspection = {}

/** A settlement whose retained copy holds back later settlements of the same Lead until `release` runs. */
interface HeldSettlement extends OutputSettlement {
  readonly release: () => void
}

/** The settlement of a task that declares no outputs: nothing to record, copy, or wait for. */
const NOTHING_TO_RETAIN: HeldSettlement = { artifacts: [], warnings: [], retained: [], retain: async () => {}, release: () => {} }

/** Owns Team task limits, authorization, transitions, and derived views. */
export class TeamTaskBoard {
  /** Per Lead, the copies under the artifact root that committed completions are still writing, by retained path. */
  private readonly retaining = new Map<SessionId, Map<string, Promise<void>>>()

  /**
   * @param journal - authoritative Lead-log transaction owner.
   * @param maxTasks - maximum non-deleted tasks retained by one Team.
   */
  constructor(
    private readonly journal: TeamJournal,
    private readonly maxTasks: number,
    private readonly host: TeamTaskBoardHost,
  ) {}

  /**
   * Create one unowned pending task in the Team Lead log.
   * @param membership - exact caller membership resolved by the Team roster.
   * @param request - task text, blockers, and advisory write scopes.
   * @returns the revision-one task view.
   */
  async create(membership: TeamMembership, request: CreateTeamTaskRequest): Promise<TeamTaskView> {
    return this.record(membership.root, request, (state) => {
      const blockedBy = this.dependencies(request.blockedBy ?? [], state)
      const outputs = this.outputs(request.outputs ?? [])
      return {
        status: 'pending',
        blockedBy,
        ...this.edgeInstructions(request.edgeInstructions, blockedBy),
        writeScopes: this.writeScopes(request.writeScopes ?? []),
        ...outputs.length === 0 ? {} : { outputs },
      }
    })
  }

  /**
   * Record a delegated run, or work a member has begun, as an owned in-progress task with no blockers or scopes.
   * @param root - exact live Team Lead whose log records the work.
   * @param request - subject, description, and the owning member or the run's child Session.
   * @returns the revision-one task view.
   */
  async trackRun(root: Agent, request: TrackedRunRequest): Promise<TeamTaskView> {
    // The deployment that started the run decides what it must produce: the
    // record keeps that the harness declared these outputs, so no member may
    // edit them or delete the task, in this process or a later one.
    return await this.record(root, request, () => {
      const outputs = this.outputs(request.outputs ?? [])
      return {
        status: 'in_progress',
        ownerId: request.ownerId,
        blockedBy: [],
        writeScopes: [],
        ...outputs.length === 0 ? {} : { outputs, outputsByHarness: true },
      }
    })
  }

  /**
   * Complete one in-progress task from the harness, bypassing member authorization but not the output check.
   * @param root - exact live Team Lead whose log holds the task.
   * @param id - task the harness observed finished.
   * @param ownerId - the owner the harness observed finishing it; the task is refused when another owner holds it.
   * @returns the completed task view.
   * @throws TeamError `TEAM_TASK_OUTPUT_MISSING` when a declared output is not acceptable on disk.
   */
  async completeRun(root: Agent, id: TeamTaskId, ownerId: SessionId): Promise<TeamTaskView> {
    const early = await this.inspectEarly(root, id)
    let settlement: HeldSettlement | undefined
    let warnings: readonly string[] = []
    try {
      const view = await this.transition(root, id, ownerId, async (current, state) => {
        settlement = await this.settle(root, state, current, early)
        warnings = settlement.warnings
        return completed(current, settlement.artifacts)
      })
      for (const warning of warnings) {
        this.host.warn(`Agent Teams completed team task "${view.id}" without an optional output: ${warning}`)
      }
      await this.retain(view.id, settlement)
      return view
    } finally {
      settlement?.release()
    }
  }

  /**
   * Mark one in-progress task `lost`, keeping its owner on record.
   * @param root - exact live Team Lead whose log holds the task.
   * @param id - task whose owner can no longer finish it.
   * @param cause - why the harness gave up on the owner.
   * @param ownerId - the owner the harness gave up on; the task is refused when another owner holds it.
   *   Omitted when the run itself ended, which loses the task whoever holds it.
   * @param ownerStop - how the owning run ended, when the cause is a run's stop reason.
   * @returns the lost task view.
   */
  async markLost(
    root: Agent,
    id: TeamTaskId,
    cause: TeamTaskLostCause,
    ownerId?: SessionId,
    ownerStop?: SubagentStopReason,
  ): Promise<TeamTaskView> {
    return this.transition(root, id, ownerId, current => lost(current, cause, ownerStop))
  }

  /**
   * Mark every in-progress task held by one owner `lost`.
   * @param root - exact live Team Lead whose log holds the tasks.
   * @param ownerId - member or delegated child that can no longer finish its work.
   * @param cause - why the harness gave up on the owner.
   * @param ownerStop - how the owner's turn ended, when the cause is a turn's stop reason.
   * @returns the ids marked, in creation order.
   */
  async markOwnerLost(
    root: Agent,
    ownerId: SessionId,
    cause: TeamTaskLostCause,
    ownerStop?: SubagentStopReason,
  ): Promise<TeamTaskId[]> {
    return this.journal.transact(root.id, async () => {
      const marked: TeamTaskId[] = []
      for (const current of [...this.journal.state(root).tasks]) {
        if (!isOutstanding(current) || current.ownerId !== ownerId) continue
        const task: TeamTaskSnapshot = { ...lost(current, cause, ownerStop), revision: current.revision + 1 }
        await this.journal.appendAndFlush(root, 'team/task', { version: 3, teamId: TeamId(root.id), task })
        marked.push(task.id)
      }
      return marked
    })
  }

  /**
   * List in-progress tasks with whether each owner is still running.
   * @param root - exact live Team Lead whose board is read.
   * @param live - whether one owner can currently make progress.
   * @returns outstanding rows in creation order.
   */
  outstanding(root: Agent, live: (ownerId: SessionId) => boolean): OutstandingTeamTask[] {
    const state = this.journal.state(root)
    const rows: OutstandingTeamTask[] = []
    for (const task of state.tasks) {
      if (!isOutstanding(task)) continue
      const ownerName = this.ownerName(root, state, task.ownerId)
      rows.push({ id: task.id, subject: task.subject, ownerId: task.ownerId, ownerName, live: live(task.ownerId) })
    }
    return rows
  }

  /**
   * Return one task, including a deleted tombstone.
   * @param membership - exact caller membership resolved by the Team roster.
   * @param id - Team-local task identity.
   * @returns the latest task value and derived readiness diagnostics.
   */
  get(membership: TeamMembership, id: TeamTaskId): TeamTaskView {
    const { root } = membership
    const state = this.journal.state(root)
    const task = state.tasks.find(candidate => candidate.id === id)
    if (task === undefined) throw new TeamError(`team task "${id}" not found`, 'TEAM_TASK_NOT_FOUND')
    return this.taskView(root, state, task)
  }

  /**
   * List current non-deleted tasks in numeric creation order.
   * @param membership - exact caller membership resolved by the Team roster.
   * @returns detached current task views.
   */
  list(membership: TeamMembership): TeamTaskView[] {
    const { root } = membership
    const state = this.journal.state(root)
    return state.tasks
      .filter(task => task.status !== 'deleted')
      .map(task => this.taskView(root, state, task))
  }

  /**
   * Compare-and-set one authorized task transition.
   * @param caller - exact live Team member authorizing the mutation.
   * @param membership - caller role and exact live Lead.
   * @param request - task identity, expected revision, action, and action fields.
   * @returns the committed next task revision and, when the change took the task from its owner, that owner.
   */
  async update(
    caller: Agent,
    membership: TeamMembership,
    request: UpdateTeamTaskRequest,
  ): Promise<TeamTaskUpdate> {
    const root = membership.root
    // Reading and hashing declared outputs stays outside the Lead transaction,
    // which every Team operation queues behind; the transaction reuses the
    // inspection while the task is still at the revision it was made for.
    // Only a caller who may complete the task has its outputs read.
    const early = request.action === 'complete' && this.mayComplete(caller, membership, request.taskId)
      ? await this.inspectEarly(root, request.taskId, request.expectedRevision)
      : NOT_INSPECTED
    let settlement: HeldSettlement | undefined
    const committing = this.journal.transact(root.id, async (): Promise<TeamTaskUpdate> => {
      const state = this.journal.state(root)
      const current = state.tasks.find(task => task.id === request.taskId)
      if (current === undefined) throw new TeamError(`team task "${request.taskId}" not found`, 'TEAM_TASK_NOT_FOUND')
      if (current.revision !== request.expectedRevision) {
        throw new TeamError(
          `stale team task "${current.id}" revision ${request.expectedRevision}; current revision is ${current.revision}`,
          'TEAM_TASK_STALE_REVISION',
        )
      }
      if (current.status === 'deleted') throw new TeamError(`team task "${current.id}" is deleted`, 'TEAM_TASK_DELETED')
      const lead = membership.role === 'lead'
      const owner = current.ownerId === caller.id
      const authorizeOwner = (): void => {
        if (!lead && !owner) throw new TeamError('task mutation requires its owner or Team Lead', 'TEAM_TASK_UNAUTHORIZED')
      }
      const reason = this.reason(request)
      let next: TeamTaskSnapshot
      // What the caller did to a task another member was working on.
      let action: string | undefined
      switch (request.action) {
        case 'claim':
          this.assertClaimable(state, current, caller)
          next = inProgress(current, caller.id)
          break
        case 'release':
          authorizeOwner()
          if (!isOutstanding(current)) throw new TeamError('only an in-progress task can be released', 'TEAM_TASK_INVALID_TRANSITION')
          this.assertMemberOwned(root, state, current)
          next = pending(current, 'released', reason)
          action = 'unassigned it'
          break
        case 'edit': {
          authorizeOwner()
          this.assertEditable(current, 'edited')
          if (request.subject === undefined && request.description === undefined && request.writeScopes === undefined
            && request.outputs === undefined) {
            throw new TeamError('task edit requires subject, description, write_scopes, or outputs', 'TEAM_INVALID_ARGUMENT')
          }
          if (request.outputs !== undefined && current.outputsByHarness === true) {
            throw new TeamError(
              `the outputs of team task "${current.id}" were declared by the harness and cannot be edited`,
              'TEAM_TASK_INVALID_TRANSITION',
            )
          }
          next = this.edited(current, request)
          break
        }
        case 'set_dependencies': {
          authorizeOwner()
          this.assertEditable(current, 'rewired')
          if (request.blockedBy === undefined) throw new TeamError('set_dependencies requires blocked_by', 'TEAM_INVALID_ARGUMENT')
          const blockedBy = this.dependencies(request.blockedBy, state, current.id)
          const { edgeInstructions: _edges, ...withoutEdges } = current
          next = { ...withoutEdges, blockedBy, ...this.edgeInstructions(request.edgeInstructions, blockedBy) }
          break
        }
        case 'complete': {
          authorizeOwner()
          if (!isOutstanding(current)) throw new TeamError('only an in-progress task can complete', 'TEAM_TASK_INVALID_TRANSITION')
          this.assertMemberOwned(root, state, current)
          settlement = await this.settle(root, state, current, early)
          next = completed(current, settlement.artifacts)
          action = 'marked it completed'
          break
        }
        case 'reopen':
          authorizeOwner()
          if (current.status !== 'completed' && current.status !== 'lost') {
            throw new TeamError('only a completed or lost task can reopen', 'TEAM_TASK_INVALID_TRANSITION')
          }
          this.assertNoStartedDependent(state, current)
          next = pending(current, current.status, reason)
          break
        case 'reassign': {
          if (!lead) throw new TeamError('only the Team Lead can reassign tasks', 'TEAM_LEAD_REQUIRED')
          if (current.status !== 'pending' && !isOutstanding(current)) {
            throw new TeamError(
              `team task "${current.id}" is ${current.status} and only a pending or in-progress task can be reassigned; reopen it first`,
              'TEAM_TASK_INVALID_TRANSITION',
            )
          }
          if (isOutstanding(current)) this.assertMemberOwned(root, state, current)
          if (request.owner === undefined || request.owner.trim().length === 0) {
            next = pending(current, 'released', reason)
            action = 'unassigned it'
            break
          }
          if (!this.taskReady(state, current)) throw new TeamError(`team task "${current.id}" is blocked`, 'TEAM_TASK_BLOCKED')
          const assignee = resolveActiveMember(root, state, request.owner)
          if (assignee.id === current.ownerId) {
            throw new TeamError(`team task "${current.id}" is already owned by "${assignee.name}"`, 'TEAM_INVALID_ARGUMENT')
          }
          next = inProgress(current, assignee.id, reason)
          action = `reassigned it to ${assignee.name}`
          break
        }
        case 'delete': {
          authorizeOwner()
          this.assertEditable(current, 'deleted')
          if (current.outputsByHarness === true) {
            throw new TeamError(
              `team task "${current.id}" carries outputs the harness declared and cannot be deleted`,
              'TEAM_TASK_INVALID_TRANSITION',
            )
          }
          const dependent = state.tasks.find(task =>
            task.status !== 'deleted' && task.id !== current.id && task.blockedBy.includes(current.id))
          if (dependent !== undefined) {
            throw new TeamError(`team task "${current.id}" still blocks "${dependent.id}"`, 'TEAM_TASK_HAS_DEPENDENTS')
          }
          next = deleted(current)
          break
        }
        /* v8 ignore next 2 -- TeamTaskAction is closed and every member is handled above. */
        default:
          throw new TeamError(`unsupported task action ${String(request.action)}`, 'TEAM_INVALID_ARGUMENT')
      }
      const task: TeamTaskSnapshot = {
        ...next,
        revision: current.revision + 1,
      }
      this.assertTaskGraph(state, task)
      this.assertOutputsFree(state, task)
      await this.journal.appendAndFlush(root, 'team/task', { version: 3, teamId: TeamId(root.id), task })
      const committed = this.taskView(root, state, task)
      // Starting work is where the owner reads what it is working to. The
      // brief goes to whoever now owns the task: back to the caller that
      // claimed it or reassigned it to itself, and otherwise to the assignee
      // (mailed by the caller of update), not into the Lead's own result.
      const warnings = settlement?.warnings ?? []
      const starts = request.action === 'claim' || (request.action === 'reassign' && task.ownerId !== undefined)
      const toCaller = starts && task.ownerId === caller.id
      const view = toCaller
        ? { ...committed, brief: taskBrief(state, task) }
        : warnings.length > 0 ? { ...committed, outputWarnings: [...warnings] } : committed
      const handOver = starts && !toCaller ? { brief: taskBrief(state, task) } : {}
      if (action === undefined || !isOutstanding(current) || owner) return { view, ...handOver }
      const ownerId = current.ownerId
      const idle = !state.tasks.some(other => other.id !== current.id && isOutstanding(other) && other.ownerId === ownerId)
      const ownerName = this.ownerName(root, state, ownerId)
      return { view, ...handOver, displaced: { ownerId, ownerName, idle, action, ...reason === undefined ? {} : { reason } } }
    })
    try {
      const update = await committing
      await this.retain(update.view.id, settlement)
      return update
    } finally {
      settlement?.release()
    }
  }

  /** Whether the caller is the Team Lead or the task's current owner, as the transaction will check again. */
  private mayComplete(caller: Agent, membership: TeamMembership, id: TeamTaskId): boolean {
    if (membership.role === 'lead') return true
    return this.journal.state(membership.root).tasks.find(task => task.id === id)?.ownerId === caller.id
  }

  /**
   * Inspect the declared outputs of an in-progress task outside the Lead
   * transaction. Nothing is read for a task that is gone, not in progress,
   * declares no outputs, or is not at the expected revision: the transaction
   * then refuses the change, or completes without outputs.
   */
  private async inspectEarly(root: Agent, id: TeamTaskId, expectedRevision?: number): Promise<EarlyInspection> {
    const task = this.journal.state(root).tasks.find(candidate => candidate.id === id)
    if (task?.outputs === undefined || !isOutstanding(task)) return NOT_INSPECTED
    if (expectedRevision !== undefined && task.revision !== expectedRevision) return NOT_INSPECTED
    return { revision: task.revision, inspection: await this.inspect(root, task.outputs) }
  }

  /** Read and check declared outputs; undefined when no fs service is available. */
  private async inspect(root: Agent, outputs: readonly ArtifactContract[]): Promise<OutputInspection | undefined> {
    const fs = this.host.fs()
    if (fs === undefined) return undefined
    return await inspectOutputs({
      fs,
      outputs,
      cwd: root.session.header.cwd,
      maxOutputBytes: this.host.maxOutputBytes,
      keepBytes: this.host.artifactRoot !== undefined,
    })
  }

  /**
   * Check every declared output and return the artifacts to record. Runs in
   * the Lead transaction. The early inspection is reused while the task is
   * still at its revision and every declared file still has the freshness
   * token it had when it was read; otherwise the files are read again here.
   */
  private async settle(root: Agent, state: TeamState, task: TeamTaskSnapshot, early: EarlyInspection): Promise<HeldSettlement> {
    if (task.outputs === undefined || task.outputs.length === 0) return NOTHING_TO_RETAIN
    const fs = this.host.fs()
    const reusable = early.revision === task.revision && early.inspection !== undefined && fs !== undefined
      && await inspectionCurrent({ fs, cwd: root.session.header.cwd }, early.inspection)
    const inspection = reusable ? early.inspection : await this.inspect(root, task.outputs)
    const settlement = await settleOutputs({
      task,
      inspection: inspection ?? uncheckable(),
      teamId: TeamId(root.id),
      completed: state.tasks.filter(candidate => candidate.status === 'completed' && candidate.id !== task.id),
      artifactRoot: this.host.artifactRoot,
      // A completion committed just before this one may still be writing the
      // copy `previousVersion` would name; settling waits for that copy alone
      // rather than omit it, and for no other.
      retained: async path => await this.retaining.get(root.id)?.get(path),
    })
    return { ...settlement, release: this.holdRetention(root.id, settlement.retained) }
  }

  /**
   * Mark copies under the artifact root as in progress for one Lead until the
   * returned release runs, which the caller does once the copies are written
   * or the completion was not committed. A later settlement waits only when
   * it names one of these paths.
   */
  private holdRetention(rootId: SessionId, paths: readonly string[]): () => void {
    if (paths.length === 0) return () => {}
    let release!: () => void
    const written = new Promise<void>((resolve) => { release = resolve })
    const held = this.retaining.get(rootId) ?? new Map<string, Promise<void>>()
    this.retaining.set(rootId, held)
    for (const path of paths) held.set(path, written)
    // A retained path names one task revision, so no other settlement holds it.
    return () => {
      for (const path of paths) held.delete(path)
      if (held.size === 0) this.retaining.delete(rootId)
      release()
    }
  }

  /** Copy a committed completion's outputs under the artifact root; the completion stands when the copy fails. */
  private async retain(id: TeamTaskId, settlement: OutputSettlement | undefined): Promise<void> {
    if (settlement === undefined) return
    try {
      await settlement.retain()
    } catch (error: unknown) {
      this.host.warn(`Agent Teams could not retain the outputs of team task "${id}": ${errorMessage(error)}`)
    }
  }

  /**
   * Append one harness-owned transition to an in-progress task. With `ownerId`,
   * the task must still be held by that owner: what the harness observed about
   * one owner says nothing about a task that has since moved to another.
   */
  private async transition(
    root: Agent,
    id: TeamTaskId,
    ownerId: SessionId | undefined,
    next: (current: InProgressTeamTask, state: TeamState) => TeamTaskSnapshot | Promise<TeamTaskSnapshot>,
  ): Promise<TeamTaskView> {
    return this.journal.transact(root.id, async () => {
      const state = this.journal.state(root)
      const current = state.tasks.find(task => task.id === id)
      if (current === undefined) throw new TeamError(`team task "${id}" not found`, 'TEAM_TASK_NOT_FOUND')
      if (!isOutstanding(current)) {
        throw new TeamError(`team task "${id}" is ${current.status}, not in progress`, 'TEAM_TASK_INVALID_TRANSITION')
      }
      if (ownerId !== undefined && current.ownerId !== ownerId) {
        throw new TeamError(
          `team task "${id}" is now owned by "${this.ownerName(root, state, current.ownerId)}", not by the owner this transition is for`,
          'TEAM_TASK_INVALID_TRANSITION',
        )
      }
      const task: TeamTaskSnapshot = { ...await next(current, state), revision: current.revision + 1 }
      await this.journal.appendAndFlush(root, 'team/task', { version: 3, teamId: TeamId(root.id), task })
      return this.taskView(root, state, task)
    })
  }

  /** Append one revision-one task inside the Lead transaction. */
  private async record(
    root: Agent,
    text: { readonly subject: string; readonly description: string },
    rest: (state: TeamState) => NewTaskRest,
  ): Promise<TeamTaskView> {
    return this.journal.transact(root.id, async () => {
      const state = this.journal.state(root)
      const task: TeamTaskSnapshot = {
        id: this.allocate(state),
        revision: 1,
        subject: requiredText(text.subject, 'subject', 200),
        description: requiredText(text.description, 'description', 16_384),
        ...rest(state),
      }
      this.assertTaskGraph(state, task)
      this.assertOutputsFree(state, task)
      await this.journal.appendAndFlush(root, 'team/task', { version: 3, teamId: TeamId(root.id), task })
      return this.taskView(root, state, task)
    })
  }

  /**
   * Refuse an output path another task may still produce: two live nodes
   * cannot claim one file. A `lost` task produces nothing until it is
   * reopened, so a run restarted after its predecessor was lost can declare
   * the same paths. Paths are compared case-insensitively, since on a
   * case-insensitive filesystem `Out.json` and `out.json` are one file.
   */
  private assertOutputsFree(state: TeamState, task: TeamTaskSnapshot): void {
    if (task.outputs === undefined || !taskHoldsOutputs(task.status)) return
    for (const contract of task.outputs) {
      const key = outputKey(contract.path)
      const other = state.tasks.find(candidate =>
        candidate.id !== task.id && taskHoldsOutputs(candidate.status)
        && (candidate.outputs ?? []).some(item => outputKey(item.path) === key))
      if (other !== undefined) {
        throw new TeamError(`output ${JSON.stringify(contract.path)} is already declared by live task "${other.id}"`, 'TEAM_TASK_OUTPUT_CONFLICT')
      }
    }
  }

  /** Normalize and validate declared outputs: workspace-relative paths, unique within the task, schemas the harness can enforce. */
  private outputs(values: readonly ArtifactContract[]): ArtifactContract[] {
    const seen = new Set<string>()
    const result: ArtifactContract[] = []
    for (const contract of values) {
      let path: string
      try {
        path = writeScope(contract.path)
      } catch (error: unknown) {
        throw new TeamError(`invalid workspace-relative output path ${JSON.stringify(contract.path)}`, 'TEAM_INVALID_ARGUMENT', { cause: error })
      }
      if (seen.has(outputKey(path))) throw new TeamError(`duplicate output ${JSON.stringify(path)}`, 'TEAM_INVALID_ARGUMENT')
      seen.add(outputKey(path))
      if (contract.schema !== undefined) {
        if (contract.kind !== 'json') throw new TeamError(`output ${JSON.stringify(path)}: only a json output takes a schema`, 'TEAM_INVALID_ARGUMENT')
        try {
          assertSupportedJsonSchema(contract.schema)
        } catch (error: unknown) {
          throw new TeamError(`output ${JSON.stringify(path)}: ${errorMessage(error)}`, 'TEAM_INVALID_ARGUMENT', { cause: error })
        }
      }
      result.push({
        path,
        kind: contract.kind,
        ...contract.schema === undefined ? {} : { schema: structuredClone(contract.schema) },
        ...contract.optional === undefined ? {} : { optional: contract.optional },
      })
    }
    return result
  }

  /** Validate edge instructions: non-empty text keyed by a current blocker. */
  private edgeInstructions(
    values: Readonly<Record<string, string>> | undefined,
    blockedBy: readonly TeamTaskId[],
  ): { edgeInstructions?: Record<string, string> } {
    if (values === undefined) return {}
    const result: Record<string, string> = {}
    for (const [id, instruction] of Object.entries(values)) {
      if (!blockedBy.includes(TeamTaskId(id))) {
        throw new TeamError(`edge instruction names "${id}", which is not a blocker`, 'TEAM_INVALID_ARGUMENT')
      }
      result[id] = requiredText(instruction, `edge instruction for ${id}`, 4096)
    }
    return Object.keys(result).length === 0 ? {} : { edgeInstructions: result }
  }

  /** Reserve the next numeric task id under the non-deleted task limit. */
  private allocate(state: TeamState): TeamTaskId {
    const active = state.tasks.filter(task => task.status !== 'deleted').length
    if (active >= this.maxTasks) {
      throw new TeamError(`Team task limit ${this.maxTasks} reached`, 'TEAM_TASK_LIMIT')
    }
    const id = TeamTaskId(`task-${state.nextTaskNumber}`)
    if (state.tasks.some(task => task.id === id)) {
      throw new TeamError('Team task id space exhausted', 'TEAM_TASK_LIMIT')
    }
    return id
  }

  /**
   * Apply an edit. A new subject or description is a new goal, and later
   * attempts are recorded against it. The owner of a lost task worked toward
   * the goal from before the first such edit, which the lost task keeps.
   */
  private edited(current: TeamTaskSnapshot, request: UpdateTeamTaskRequest): TeamTaskSnapshot {
    const changes = {
      ...request.subject === undefined ? {} : { subject: requiredText(request.subject, 'subject', 200) },
      ...request.description === undefined ? {} : { description: requiredText(request.description, 'description', 16_384) },
      ...request.writeScopes === undefined ? {} : { writeScopes: this.writeScopes(request.writeScopes) },
    }
    const base = request.outputs === undefined ? current : this.withOutputs(current, this.outputs(request.outputs))
    if (request.subject === undefined && request.description === undefined) return { ...base, ...changes }
    const goalRevision = current.revision + 1
    if (base.status !== 'lost') return { ...base, ...changes, goalRevision }
    return { ...base, ...changes, goalRevision, ownerGoalRevision: base.ownerGoalRevision ?? base.goalRevision ?? 1 }
  }

  /** The task with its declared outputs replaced; an empty list removes the declaration. */
  private withOutputs(task: TeamTaskSnapshot, outputs: ArtifactContract[]): TeamTaskSnapshot {
    const { outputs: _outputs, ...rest } = task
    return outputs.length === 0 ? rest : { ...rest, outputs }
  }

  /**
   * Refuse a member action on the row of a tracked run. The row records a run
   * the harness follows; no member holds it, and the run has no mailbox through
   * which it could be told to stop. It settles when the run ends.
   */
  private assertMemberOwned(root: Agent, state: TeamState, task: InProgressTeamTask): void {
    if (task.ownerId === root.id || state.members.some(member => member.id === task.ownerId)) return
    throw new TeamError(
      `team task "${task.id}" records subagent run "${task.ownerId}" and settles when that run ends; it cannot be released, reassigned, or completed by a member`,
      'TEAM_TASK_INVALID_TRANSITION',
    )
  }

  /** Refuse to change the executed part of the graph: in-progress and completed tasks are frozen. */
  private assertEditable(task: TeamTaskSnapshot, verb: string): void {
    if (!taskOpen(task.status)) {
      throw new TeamError(
        `team task "${task.id}" is ${task.status.replace('_', ' ')} and cannot be ${verb}; only pending or lost tasks can`,
        'TEAM_TASK_INVALID_TRANSITION',
      )
    }
  }

  /** Validate and de-duplicate dependency ids against the current task graph. */
  private dependencies(
    values: readonly TeamTaskId[],
    state: TeamState,
    self?: TeamTaskId,
  ): TeamTaskId[] {
    const seen = new Set<TeamTaskId>()
    const result: TeamTaskId[] = []
    for (const id of values) {
      if (id === self) throw new TeamError('a team task cannot block itself', 'TEAM_TASK_DEPENDENCY_CYCLE')
      if (seen.has(id)) throw new TeamError(`duplicate blocker "${id}"`, 'TEAM_INVALID_ARGUMENT')
      const task = state.tasks.find(candidate => candidate.id === id)
      if (task === undefined || task.status === 'deleted') {
        throw new TeamError(`blocker task "${id}" not found`, 'TEAM_TASK_NOT_FOUND')
      }
      seen.add(id)
      result.push(id)
    }
    return result
  }

  /** Normalize and de-duplicate task write scopes. */
  private writeScopes(values: readonly string[]): string[] {
    return [...new Set(values.map(writeScope))]
  }

  /** Map shared task-graph validation onto stable command error codes. */
  private assertTaskGraph(state: TeamState, candidate: TeamTaskSnapshot): void {
    try {
      assertTaskGraphCandidate(state.tasks, candidate)
    } catch (error: unknown) {
      /* v8 ignore next -- the shared validator is the only statement in the try and throws this exact error. */
      if (!(error instanceof TeamTaskGraphError)) throw error
      throw new TeamError(error.message, TASK_GRAPH_ERROR_CODES[error.violation], { cause: error })
    }
  }

  /** Whether all current blockers completed. */
  private taskReady(state: TeamState, task: TeamTaskSnapshot): boolean {
    return task.blockedBy.every(id => state.tasks.find(candidate => candidate.id === id)?.status === 'completed')
  }

  /**
   * The normalized reason of a request, accepted only on the actions that can
   * end an ownership: `release`, `reassign`, and `reopen`.
   */
  private reason(request: UpdateTeamTaskRequest): string | undefined {
    if (request.reason === undefined) return undefined
    if (request.action !== 'release' && request.action !== 'reassign' && request.action !== 'reopen') {
      throw new TeamError(`reason is accepted only on release, reassign, and reopen, not ${request.action}`, 'TEAM_INVALID_ARGUMENT')
    }
    return requiredText(request.reason, 'reason', 2_000)
  }

  /**
   * Refuse a claim with the reason that applies to the task's status. Only a
   * ready `pending` task can be claimed.
   */
  private assertClaimable(state: TeamState, task: TeamTaskSnapshot, caller: Agent): void {
    switch (task.status) {
      case 'pending': {
        const blocker = task.blockedBy.find(id => state.tasks.find(candidate => candidate.id === id)?.status !== 'completed')
        if (blocker === undefined) return
        throw new TeamError(
          `team task "${task.id}" is not ready to claim: its blocker "${blocker}" is not completed`,
          'TEAM_TASK_BLOCKED',
        )
      }
      case 'in_progress':
        if (task.ownerId === caller.id) {
          throw new TeamError(`team task "${task.id}" is already in progress under you`, 'TEAM_TASK_INVALID_TRANSITION')
        }
        throw new TeamError(`team task "${task.id}" is owned by another member`, 'TEAM_TASK_ALREADY_CLAIMED')
      case 'lost':
        throw new TeamError(
          `team task "${task.id}" is lost (${task.lostCause}): its owner is gone; reopen it before it can be claimed`,
          'TEAM_TASK_INVALID_TRANSITION',
        )
      case 'completed':
        throw new TeamError(
          `team task "${task.id}" is completed; reopen it before it can be claimed`,
          'TEAM_TASK_INVALID_TRANSITION',
        )
      /* v8 ignore next 2 -- update refuses a deleted task before any action runs. */
      case 'deleted':
        throw new TeamError(`team task "${task.id}" is deleted`, 'TEAM_TASK_DELETED')
    }
  }

  /**
   * Refuse to reopen a completed task that started work depends on: a task in
   * progress or completed keeps every blocker completed. A lost task was never
   * completed, so nothing that depends on it has started.
   */
  private assertNoStartedDependent(state: TeamState, task: TeamTaskSnapshot): void {
    if (task.status !== 'completed') return
    const dependent = state.tasks.find(other =>
      taskStarted(other.status) && other.blockedBy.includes(task.id))
    if (dependent === undefined) return
    const first = dependent.status === 'in_progress' ? 'release or unassign' : 'reopen'
    throw new TeamError(
      `team task "${task.id}" is a completed blocker of "${dependent.id}", which is ${dependent.status.replace('_', ' ')}; ${first} "${dependent.id}" first`,
      'TEAM_TASK_HAS_DEPENDENTS',
    )
  }

  /** Model-facing owner name: the Lead, a roster name, or the child Session id of a tracked run. */
  private ownerName(root: Agent, state: TeamState, ownerId: SessionId): string {
    if (ownerId === root.id) return 'lead'
    return state.members.find(member => member.id === ownerId)?.name ?? ownerId
  }

  /**
   * Build one task view with owner name, readiness, and advisory write overlaps.
   * A committing caller may pass its pre-append state because `task` supplies the
   * new value explicitly; owner names, blocker readiness, and other task scopes
   * do not change when that snapshot is appended.
   */
  private taskView(root: Agent, state: TeamState, task: TeamTaskSnapshot): TeamTaskView {
    const ownerName = task.ownerId === undefined ? undefined : this.ownerName(root, state, task.ownerId)
    const warnings = new Set<string>()
    for (const other of state.tasks) {
      if (other.id === task.id || !isOutstanding(other)) continue
      if (task.writeScopes.some(left => other.writeScopes.some(right => scopesOverlap(left, right)))) {
        warnings.add(`write scopes overlap with ${other.id}`)
      }
    }
    return {
      id: task.id,
      revision: task.revision,
      subject: task.subject,
      description: task.description,
      status: task.status,
      blockedBy: structuredClone(task.blockedBy),
      writeScopes: structuredClone(task.writeScopes),
      ...ownerName === undefined ? {} : { ownerName },
      ...task.lostCause === undefined ? {} : { lostCause: task.lostCause },
      ...task.goalRevision === undefined ? {} : { goalRevision: task.goalRevision },
      ...task.attempts === undefined
        ? {}
        : { attempts: task.attempts.map(({ ownerId, ...attempt }) => ({ ownerName: this.ownerName(root, state, ownerId), ...attempt })) },
      ...task.ownerStop === undefined ? {} : { ownerStop: task.ownerStop },
      ...task.edgeInstructions === undefined ? {} : { edgeInstructions: structuredClone(task.edgeInstructions) },
      outputs: structuredClone(task.outputs ?? []),
      ...task.artifacts === undefined ? {} : { artifacts: structuredClone(task.artifacts) },
      ready: task.status === 'pending' && this.taskReady(state, task),
      writeScopeWarnings: [...warnings],
    }
  }
}
