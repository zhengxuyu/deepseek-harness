---
description: "Run a small team of named agents in one session: durable messages between members and a shared task board, for deployments composing the experimental Team plugins."
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-agent-team

English | [中文](README.zh.md)

## Summary

`dsh-experimental-agent-team` turns one coding session into a small working team: the session's agent becomes the Lead, creates named teammates for delegated work, exchanges durable messages with them, and tracks shared tasks on a common board. Messages and task state survive crashes, reloads, and interruptions, so a teammate that was offline receives its queued messages when it resumes. It provides no tools of its own — mount the sibling `dsh-experimental-tool-agent-team` so the model can create teammates, message them, and use the task board. It is published under its experimental name, carries no stability promise, and needs durable session storage to activate.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Add this package to a composition when one agent should run a small team of named helpers in its own working directory, with messages and task state that survive crashes and restarts. It ships no tools of its own: mount it together with `@deepseek-ai/dsh-experimental-tool-agent-team` so the model can create teammates, message them, and use the task board.

### When to choose it

Choose it when several agents must cooperate on one shared workspace and their roster, messages, and task state must survive crashes and restarts. Avoid it when teammates need separate working directories, when several processes must coordinate over one team, or when a task owner should be released automatically — none of those are supported. The team features need durable session storage to activate.

### Smallest working setup

<a id="smallest-working-setup"></a>

The smallest addition to an existing composition is durable session storage plus both Team packages:

```yaml
# smallest team setup — durable storage plus both Team packages
- name: '@deepseek-ai/dsh-session-persistence-jsonl'
- name: '@deepseek-ai/dsh-experimental-agent-team'
- name: '@deepseek-ai/dsh-experimental-tool-agent-team'
```

With the tools installed, the model does the rest on request — for example, "create a teammate named reviewer to check the diff", then "send reviewer the change summary". All limits are optional and validated at startup:

| Field | Default | Meaning |
|---|---|---|
| `maxMembers` | `16` | Maximum teammates a team may ever create, including failed ones |
| `maxTasks` | `256` | Maximum active tasks on the board |
| `maxPendingMessagesPerMember` | `64` | Maximum queued messages for one member |
| `maxMessageBytes` | `65,536` | Maximum size of one sent message |
| `disposalTimeoutMs` | `5,000` | Time allowed for shutdown cleanup |
| `trackSubagentRuns` | `false` | Record plain `subagent` runs below the Lead as owned board tasks and settle them when each run ends |
| `artifactRoot` | none | Absolute harness-local directory under which every completed output is retained as `<team>/<task>/<revision>/<path>`; absent hashes outputs without retaining them, and a relative path fails at load |
| `maxOutputBytes` | `268,435,456` | Largest declared output the completion check reads and hashes; a larger file fails its check |

The generated [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-experimental-agent-team) is the exhaustive source for every accepted field and its JSDoc.

### Teammates

Ask the Lead to create a teammate: give it a unique lowercase name such as `reviewer` and describe its job. A teammate starts fresh with no memory of the Lead's conversation, or as a fork that inherits the Lead's completed turns; the creation request chooses which. Teammate names are permanent — even a teammate whose creation failed keeps its name, and no name is ever reused.

The roster shows every member with its role (`lead` or `teammate`) and current status: `running`, `inactive` (no turn is executing, whether loaded or stored), `provisioning`, or `failed`. A member that is not loaded receives its messages when it wakes.

Only the Lead can create teammates or interrupt them.

### Messages between teammates

Any member can send a message to any other member or to the Lead. A live member receives it immediately; an offline member's messages queue and arrive when it resumes. Messages are never lost and never delivered twice.

Every message uses Steer: a running target receives it at the nearest step boundary; an inactive target starts a turn if loaded or cold-resumes otherwise. The sender always sees the outcome — accepted by the target inbox, or retained as queued when delivery is temporarily unavailable. A queued message is already safely stored, so it must not be resent.

### Shared task board

Any member can add a task with a title, details, optional dependencies on other tasks, and optional hints about which files it will touch. A task is claimable only when everything it depends on is complete.

Tasks have an owner: a member claims a task to start work, completes it when done, releases it back, or reopens it; the Lead can assign a task to any member. Every change is compare-and-set: an update based on an outdated copy is rejected, so two members cannot silently overwrite each other's work.

File hints produce warnings when two in-progress tasks plan to touch overlapping paths — they never block anything. Deleted tasks remain in history but disappear from the active list.

A task moves between five statuses; the [transition reference](../../../docs/subsystems/agent-team.md#task-status-transitions) lists who may make each move:

```mermaid
stateDiagram-v2
  [*] --> pending: create
  [*] --> in_progress: harness records a run
  pending --> in_progress: claim or assign
  in_progress --> in_progress: assign to another member
  in_progress --> pending: release
  in_progress --> completed: complete
  in_progress --> lost: owner is gone
  completed --> pending: reopen
  lost --> pending: reopen
  pending --> deleted: delete
  lost --> deleted: delete
```

A task whose owner is gone is `lost`, with its owner still named; reopen it to make it claimable again. A member whose turn ends without completing, other than by an interrupt, loses its in-progress tasks. Once a task is in progress or completed, its text and dependencies no longer change. The Lead can still unassign it, hand it to another member in one step, or mark it completed; the member that was working on it is told and stops.

A task declares the files it will produce. Completing it is refused until every one of them is on disk and looks like what was declared, so a task is done only when its artifacts exist; two tasks cannot promise the same file at once. A blocker can carry a note saying what the dependent task takes from it, and whoever starts a task gets a brief composed from the recorded task, its inputs, and its outputs.

### Waiting and interruption

A member can wait for the next team change — a teammate's status, an incoming message, or a task update — instead of polling repeatedly; the wait reports only whether it timed out, and the caller re-reads the current state afterward.

The Lead can stop a teammate's current turn without deleting its queued messages; task ownership is unchanged.

### What success and failure look like

Success looks like a teammate appearing in the roster, a message reporting `accepted` or `queued`, and task revisions advancing with each change. Likely failures are reported as specific errors instead of silently corrupting state: sending to a name that is not a member, claiming a task that is not ready, editing with an outdated revision, or creating a teammate beyond the member limit.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

This section explains the design decisions behind the service and points at the code that realizes them; the observable behavior is fully covered in [Use this package](#use-this-package).

### Design philosophy

The service is built on one separation and three commitments:

- **Durable log, derived state.** The Lead Session log is the single source of truth; roster, mailbox, and task state are replayed from it on every read.
- **Process-local ownership.** All coordination lives in one process; the guarantee is retry plus de-duplication, never cross-process consensus.
- **Explicit authority.** Every service method takes the exact live calling `Agent`; only the Lead spawns, reassigns, or interrupts.
- **Bounds that fail loud.** Every limit is a validated deployment value, and exhaustion reports a typed error instead of reusing an id or name.

The [Agent Teams Agent Note](../../../.agents/notes/implemented/feature/2026-08-05-agent-teams.md) owns the identity, mailbox, task, and shared-checkout decisions.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Plugin entry: `Config` schema, service registration, recovery scheduling |
| [`src/roster.ts`](src/roster.ts) | Team identity, membership resolution, provisioning, and roster teardown |
| [`src/mailbox.ts`](src/mailbox.ts) | Durable queue, target-local dispatch, acknowledgement, and recovery |
| [`src/task-board.ts`](src/task-board.ts) | Task CAS commands, DAG validation, and derived views |
| [`src/journal.ts`](src/journal.ts) | Serialized Lead-log transactions and commit notification |
| [`src/projection.ts`](src/projection.ts) | Strict replay projection that decodes and validates Team events |
| [`src/activity.ts`](src/activity.ts) | One-shot change waiters and disposal release |
| [`src/lifecycle.ts`](src/lifecycle.ts) | Shared admission cutoff and bounded settlement |
| [`src/invariant.ts`](src/invariant.ts) | Invariant companion that replays candidate events before append |

### Team identity and roster

Every ordinary runtime root is the implicit Lead of a Team whose `TeamId` equals its `SessionId`; there is no creation event, and durable state begins with the first member, message, or task record. `spawnTeammate()` first appends and flushes a `provisioning` member record, then asks the configured provider to create the reserved child; a provider failure appends a durable `failed` member. A fresh child starts with no Lead history; a fork child captures the Lead's completed-turn prefix once. Recovery reconciles an unterminated provisioning record against the child's independently persisted Session: a matching direct-parent and continuable descriptor plus a recorded initial user message produces `active`, and anything else produces `failed`. If recovery wins a same-process race, the creator accepts the terminal state or reports `TEAM_PROVISIONING_CONFLICT` and drains the child. Names are reserved by the first provisioning record and never reused.

### Durable mailbox

`sendMessage()` validates peer membership, appends `team/message/queued`, and flushes before attempting delivery. The target message begins with `Team message <id> from <name>:` and keeps the same id and sender in `TeamMessageSource`. A target receipt is acknowledged with `team/message/delivered` only after the target Session durably holds the message identity in its pending inbox or recorded history. Immediate admissions are serialized per target in durable queue order; recovery dispatches queued-minus-delivered records in the same order. Delivery folds both live and persisted target inbox/history state before retrying, so a crash between inbox acceptance and model claim does not duplicate the message. The guarantee is process-local retry plus target-Session de-duplication, not cross-process exactly-once delivery.

Lead delivery calls `Agent.steer()` directly. Teammate delivery uses the continuation owner's host-only Steer path, which preserves the Team sender source while authorizing the Lead-to-child edge and cold-resuming inactive targets. Sibling messages never impersonate the Lead through the public adjacent-Agent messaging operation.

### Shared task board

Tasks are complete versioned snapshots; every mutation carries `expectedRevision`, and a stale caller receives `TEAM_TASK_STALE_REVISION` instead of overwriting a newer value. Numeric `task-<n>` ids require a safe-integer suffix, and id-space exhaustion reports `TEAM_TASK_LIMIT` instead of reusing the final id. Deleted tasks remain tombstones for replay and id stability but do not consume `maxTasks` or appear in `listTasks()`. `writeScopes` are normalized workspace-relative prefixes; views warn on overlap with in-progress tasks but never block claim or authorize writes.

The executed part of the graph is frozen. `edit`, `set_dependencies`, and `delete` are accepted only on `pending` or `lost` tasks; `reassign` to a member on a ready `pending` or `in_progress` task; `reassign` with no owner (a Lead-side release) on `pending` or `in_progress`. Everything else answers `TEAM_TASK_INVALID_TRANSITION`, so a running task keeps the text and edges its owner started from and a completed task keeps the record its result was produced for. `reopen` of a `completed` task answers `TEAM_TASK_HAS_DEPENDENTS` while a task it blocks is in progress or completed, so a started task never has a blocker that is not completed. `TeamTaskSnapshot` is one variant per status, each stating the owner and cause fields that status carries; the [subsystem page](../../../docs/subsystems/agent-team.md#task-status-transitions) has the table. `task-status.ts` defines the status groups every decision uses: outstanding, open, started, and uncollected. A task's `attempts` list its earlier ownerships with how each ended and the optional `reason` given on `release`, `reassign`, or `reopen`; `goalRevision` is the revision that last changed the subject or description, so feedback on the work and a change of goal are recorded separately. An attempt records the goal its owner worked toward; an edit made while the task is `lost` does not change it.

The harness records and settles work without a member action. `beginTask(caller, request)` records work the calling member has already begun as an `in_progress` task it owns, for any member and with any outputs the request declares, and `markCompleted(caller, id, ownerId)` completes one `in_progress` task that `ownerId` still holds, after the same output check `complete` runs; the settlement plugin uses both for the task a headless run was started with, which the Lead owns. `lost` is the harness's status, never a member action: `markLost(caller, id, cause, ownerId?)` moves one `in_progress` task there and keeps its owner recorded, and with `ownerId` refuses a task another owner now holds, a member that fails provisioning loses whatever it claimed while provisioning, and a member whose turn ends with a stop reason other than `completed` or `aborted` loses every task it owns (both `owner-failed`). When the Lead unassigns, reassigns, or completes a task another member is working on, `updateTask` queues a Team mailbox message to that member naming the task and what happened; a member left with no other in-progress task also has its current turn interrupted. `interruptTeammates(caller)` interrupts every running teammate and resolves once each is idle, which a one-shot host calls when its deadline passes. A lost task cannot be claimed or completed; `reopen` returns it to `pending` with no owner, and `edit` or `set_dependencies` may revise it first. Its dependents stay blocked and its write scopes no longer warn. `outstandingTasks(caller)` lists the `in_progress` tasks on the caller's board with whether each owner is currently running (a tracked run behind an out-of-process provider counts as running until it ends), which is what a one-shot host waits on before it exits.

`outputs` is a task's definition of done. Each `ArtifactContract` names a workspace-relative path (normalized like a write scope, unique within the task) and a kind: `file` must exist and be non-empty; `json` must parse and, with `schema`, validate against the JSON Schema subset `dsh-tools` enforces; `csv` needs a header and at least one row; `npy` and `image` must start with their format's magic bytes; `python` must be a standalone script: no import line outside a triple-quoted string may name a module defined in its own directory, where Python resolves a script's imports, so a multi-file program is declared as `file`. A file over `maxOutputBytes` fails its check. `complete` checks every non-optional contract through `ctx.fs` against the Lead's working directory and answers `TEAM_TASK_OUTPUT_MISSING` naming each unacceptable output; a task with declared outputs cannot complete without the filesystem service (`TEAM_OUTPUTS_UNCHECKABLE`). A missing optional output is skipped silently; an optional output that is on disk but fails its check is not recorded, and the `complete` result names it in `outputWarnings` (`markCompleted` logs it instead). Only a call from the Team Lead or the task's owner has the files read. They are read window by window and hashed before the Team transaction, keeping their bytes only when `artifactRoot` is set; the transaction reuses that reading while the task is still at the revision it was made for and every declared path still has the freshness token `stat` gave before the read, and reads again otherwise. Accepted outputs are recorded as `artifacts` with their byte count, sha256, and `version`: one more than the highest version the board's completed tasks hold at that path, so the versions of a path follow completion order. An output whose content differs from that highest version records its task as `supersedes`. With `artifactRoot` configured, every completed output is retained as `<artifactRoot>/<team>/<task>/<revision>/<path>` once the completion is committed, so neither a later task nor the same task completing again after `reopen` overwrites an earlier copy; the superseded version's retained copy is named as `previousVersion`, a path relative to `artifactRoot`, and a completion that would name a copy an earlier committed completion is still writing waits for that copy alone, so the copy it names is never one still in flight and no other completion waits behind it. A copy that cannot be written is logged and leaves the completion in place, and a refused completion retains nothing. A live task (`pending`, `in_progress`) cannot declare a path another live task declares (`TEAM_TASK_OUTPUT_CONFLICT`); a `lost` task holds no path, so a run restarted after its predecessor was lost declares the same paths, and reopening the lost task is refused while another task holds one of its paths, and paths are compared ignoring case and Unicode normalization, so `Out.json` and `out.json` conflict as they would on a case-insensitive filesystem; the same rule makes them duplicates within one task; a completed task's paths may be declared again. `reopen` clears the recorded artifacts. A task whose outputs the harness declared through `beginTask` carries `outputsByHarness: true` on its record and refuses a member's edit of those outputs and its own deletion (`TEAM_TASK_INVALID_TRANSITION`); the flag is persisted, so the rule holds after the process restarts and after the task is reopened.

`edgeInstructions` records what a task takes from each blocker, keyed by blocker id and replaced together with `blockedBy` by `set_dependencies`. The `claim` result carries `brief`: the task's text, each blocker with its status, recorded artifacts, and instruction, and the output contracts as the definition of done. `reassign` returns the brief only when the caller assigned the task to itself; a member the task is reassigned to receives the brief as durable mail from the Lead instead, so the Lead's result does not carry it, which starts or resumes it; a brief over `maxMessageBytes` is replaced by a short notice telling the member to read the task.

`trackSubagentRuns` records every `subagent/start` below a Team as an owned `in_progress` task on that Team's Lead board and settles it from the paired `subagent/end`: `completed` completes the task, every other stop reason marks it `lost` with cause `owner-failed` and that reason as `ownerStop`. The row belongs to the run: `release`, `reassign`, and `complete` on it answer `TEAM_TASK_INVALID_TRANSITION` until the run ends. The Lead is found by walking the delegating parent's lineage to the nearest member or root. A roster member's own turns are followed whether or not the option is set, without a row of their own, so that each turn's outcome is recorded as the member's `lastStop` and a turn that fails loses the member's tasks, with its stop reason as their `ownerStop`. A turn or run the agent loop reported as `max-tokens` counts as `completed` when each cut-off message was answered by the notice of the `turn-continuation` plugin and the message after the last notice was whole; `TurnCutOffs` holds this rule, and a cut-off message followed by a step that any other message started stays `max-tokens`.

### Waiting and interruption

`waitForChange()` waits for one roster, task, mailbox, or live-status edge that occurs after registration, from ten seconds through one hour, and reports only whether it timed out; runtime disposal releases current waits. Cancellation preserves an Error reason or reports a non-Error reason through `TEAM_WAIT_ABORTED`. `interrupt()` is Lead-only and delegates to the continuable-subagent interrupt path, which cancels only a live teammate's current turn with `keepInbox`; it neither releases task ownership nor deletes durable mail.

### Durability model

Team events are appended to the exact live Lead Session and flushed before the operation reports success or wakes waiters. `team/member`, `team/task`, `team/message/queued`, and `team/message/delivered` are log-only: they never enter the conversation surface, so derived model history is untouched by coordination records. Session event `seq` and `time` own ordering and timing; snapshots do not duplicate them. The `./invariant` companion replays each candidate Team event against its committed prefix and rejects invalid transitions before append.

Native V4 Team event and checkpoint admission reject retired `tool-result` content before it can enter mailbox state. Historical conversion belongs to the Session-format migration; the Team projection does not convert old wrappers.

Mailbox projection and checkpoint admission preserve every decoded JSON field of accepted content outside the locally declared validators, including an own `__proto__` key. Local field checks cover `text`, `reasoning`, `image`, and `tool-call`; accepted unknown tags remain opaque. Team projection cache version 4 rebuilds checkpoints from earlier cache versions from the Session log; the Session format version is unchanged. `team/task` records are written at payload version 3, which adds the `lost` status, `lostCause`, and `ownerStop`; `team/member` records at version 3, which adds `lastStop`, the stop reason of the member's latest ended turn, appended once per ended turn of an active member. Version 2 records written before either remain readable, and the mailbox events stay at version 2.

### Disposal

Disposal closes admission, aborts and awaits admitted creation and mailbox-dispatch transactions, then asks the continuation owner to release the roster's exact live direct children and their descendants; non-Team continuable children of the Lead remain untouched. Cleanup failures make disposal fail visibly, bounded by `disposalTimeoutMs`.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

Read these pages when the package-level contract is not enough. They move from the shared subsystem types to the tool surface and the decisions behind the design.

- [Agent Teams subsystem](../../../docs/subsystems/agent-team.md) — durable Team types and the `ctx.agentTeams` service API.
- [tool-agent-team package](../tool-agent-team/README.md) — the tools that let the model create, message, and coordinate teammates.
- [Agent Teams Agent Note](../../../.agents/notes/implemented/feature/2026-08-05-agent-teams.md) — identity, mailbox, task, and shared-checkout decisions.
- [Experimental package decision](../../../.agents/notes/implemented/architecture/2026-08-18-experimental-agent-teams-packages.md) — placement, publication, and dependency isolation.

-----

<a id="model-experience"></a>

### Browser Remote

`TeamService` exposes the read-only `agentTeams/view` Remote method for browser clients. Task creation and updates belong to Team agents through the service and model tools. The `./remote` export supplies the Client contribution mounted by the Web UI, while `./client` exports browser-safe roster and task views.

## Model Experience

### Peer messages

#### What the model sees

Each delivered peer message is a user-role message. A short first text block names its stable message id and sender; the sender's original content blocks follow unchanged. Roster, task, and mailbox records are log-only and never enter derived model history.

#### Token effect

Each peer delivery adds the sender prefix plus message content to the target history. Task and roster mutations add no model tokens; their model-facing representation belongs to `@deepseek-ai/dsh-experimental-tool-agent-team` results.

#### KV Cache effect

Peer messages append after the target's reusable history prefix. Cold resume reuses the persisted conversation before appending a previously undelivered item.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>


These limits describe what a team cannot do yet or what needs special operational care. They are current package constraints, not a comparison with other coordination mechanisms.

- **Experimental prototype with no stability promise** — the package is public, but its contracts can change freely while it incubates.
- **One process and one shared checkout** — members share cwd and observe edits immediately; this package provides no worktree, remote member, merge, or filesystem lock.
- **Advisory write scopes** — Bash, formatters, code generators, and direct external writers can bypass filesystem version checks; Leads must coordinate ownership and review the final diff.
- **Flat immutable roster** — only the Lead creates direct teammates; there is no nested Team, rename, deletion, or name reuse.
- **Ownership ends only on a recorded event** — inactivity, a completed turn, an interrupt, and process exit do not release a task owner. A member turn that fails marks its tasks `lost`, and so does a one-shot host that gives up on an owner; the owner stays recorded, and only `reopen` clears it.
- **Tracked runs carry no contract** — a run recorded through `trackSubagentRuns` names its provider and child Session, not the prompt it was given or the artifact it owes; its completion is the run's stop reason, not a check of what it produced.
- **Output checks are shape, not correctness** — presence, format, schema, and a static import scan; a well-formed wrong result still completes, and the `python` check reads import lines outside triple-quoted strings, not what the file does when run (an import guarded by `try` still counts).
- **Retention is process-local** — `artifactRoot` copies through Node's filesystem on the process running the Team service, so a workspace on a remote filesystem backend is hashed but not retained.
- **Retained copies are never pruned** — every completed revision keeps a full copy under `artifactRoot`, so the directory grows with each completion and each `reopen` cycle; clearing it is the deployment's job, and a removed copy is simply not named as a later `previousVersion`.
- **An artifact records the bytes that were read** — the sha256 and the retained copy come from the reading made before the Team transaction, or from the one the transaction makes when a declared file's freshness token changed; a file rewritten after the completion is committed is not read again.
- **Mailbox is not cross-process exactly-once** — concurrent harness processes over one Team are unsupported.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

This Dev Note is working context for maintainers and is explicitly non-authoritative.

#### Promotion

Promotion to a product-role group requires reviewing the public contract, limitations, test evidence, release payload, runtime dependents, and a named stable owner, per the [experimental subtree rules](../AGENTS.md).

#### Future directions

Undecided directions include nested Teams, automatic ownership release policies, cross-process mailbox transactions, and filesystem isolation via worktrees; none of these are committed.

</details>
