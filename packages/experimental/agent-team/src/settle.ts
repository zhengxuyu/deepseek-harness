/**
 * Output contracts checked against the workspace at `complete`: presence,
 * shape by kind, JSON schema validity, and the standalone rule for a Python
 * entry file. A claimed completion whose declared outputs are not on disk is
 * refused, naming what is missing, so `completed` means the artifacts exist.
 *
 * The check is split so the board can keep file I/O out of its transaction:
 * {@link inspectOutputs} reads and hashes the files, {@link settleOutputs}
 * turns an inspection into artifact records against the board inside the
 * transaction, and the returned `retain` copies the accepted bytes under the
 * artifact root once the completion is committed.
 */

import { createHash } from 'node:crypto'
import { access, mkdir, writeFile } from 'node:fs/promises'
import { dirname, join, posix } from 'node:path'
import type { FileSystem, FsInfo, FsTarget } from '@deepseek-ai/dsh-fs'
import { assertSupportedJsonSchema, validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import { errorMessage, TeamError } from './error.ts'
import type { ArtifactContract, TaskArtifact, TeamId, TeamTaskSnapshot } from './types.ts'

/** What reading the declared outputs needs: the workspace and the read limit. */
export interface OutputInspectionContext {
  readonly fs: FileSystem
  /** The declared outputs to read. */
  readonly outputs: readonly ArtifactContract[]
  /** Workspace the contract paths are relative to; absent resolves against the filesystem's own base. */
  readonly cwd: string | undefined
  /** Largest output the check reads; a larger file is refused, and a backend that reports no size is read up to it. */
  readonly maxOutputBytes: number
}

/** One output that passed its check, with the bytes that were checked. */
export interface AcceptedOutput {
  readonly path: string
  readonly bytes: Uint8Array
  readonly sha256: string
}

/**
 * The result of reading every declared output: what passed, why each
 * non-optional output failed, and each optional output that was on disk but
 * failed its check (a missing optional output is neither).
 */
export interface OutputInspection {
  readonly accepted: readonly AcceptedOutput[]
  readonly failures: readonly string[]
  readonly warnings: readonly string[]
}

/** What turning an inspection into artifact records needs from the board. */
export interface OutputSettlementContext {
  /** The completing task, at the revision it has before completing. */
  readonly task: TeamTaskSnapshot
  readonly inspection: OutputInspection
  readonly teamId: TeamId
  /** Completed tasks whose artifacts an output at the same path may supersede. */
  readonly completed: readonly TeamTaskSnapshot[]
  readonly artifactRoot: string | undefined
}

/** The artifacts to record, and the copy to make under the artifact root after the completion is committed. */
export interface OutputSettlement {
  readonly artifacts: TaskArtifact[]
  /** The inspection's optional outputs that were present but not acceptable, and so not recorded. */
  readonly warnings: readonly string[]
  /** Copy the accepted bytes under the artifact root; a no-op without one. */
  readonly retain: () => Promise<void>
}

const PNG = [0x89, 0x50, 0x4e, 0x47]
const JPEG = [0xff, 0xd8, 0xff]
const GIF = [0x47, 0x49, 0x46, 0x38]
const RIFF = [0x52, 0x49, 0x46, 0x46]
const WEBP = [0x57, 0x45, 0x42, 0x50]
const NPY = [0x93, 0x4e, 0x55, 0x4d, 0x50, 0x59]

function startsWith(bytes: Uint8Array, magic: readonly number[]): boolean {
  return magic.every((byte, index) => bytes[index] === byte)
}

/**
 * Top-level module names a Python source imports, including relative imports as `.`.
 * @param source - Python source text.
 * @returns distinct top-level module names in first-seen order.
 */
export function pythonImports(source: string): string[] {
  const names = new Set<string>()
  // Triple-quoted strings (docstrings above all) are text, not code; an import written in one imports nothing.
  const code = source.replaceAll(/("""|''')[\s\S]*?(?:\1|$)/gu, '')
  for (const line of code.split('\n')) {
    const [, fromName] = /^\s*from\s+(\.+|[A-Za-z_]\w*)[\w.]*\s+import\b/u.exec(line) ?? []
    if (fromName !== undefined) {
      names.add(fromName.startsWith('.') ? '.' : fromName)
      continue
    }
    const [, imported] = /^\s*import\s+(.+)$/u.exec(line) ?? []
    if (imported === undefined) continue
    for (const part of imported.split(',')) {
      const [, name] = /^\s*([A-Za-z_]\w*)/u.exec(part) ?? []
      if (name !== undefined) names.add(name)
    }
  }
  return [...names]
}

/** A sanitized directory name for one identity inside the artifact root. */
function safeSegment(value: string): string {
  return value.replaceAll(/[^\w.-]/gu, '_')
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    // The only failure access reports for a retained copy is that none was kept.
    return false
  }
}

/** Check one contract; returns the failure text, or the checked bytes when the output is acceptable. */
async function inspectOne(
  context: OutputInspectionContext,
  contract: ArtifactContract,
): Promise<{ failure: string; missing?: true } | { accepted: AcceptedOutput }> {
  const { fs, cwd } = context
  const target: FsTarget = await fs.resolve(contract.path, cwd === undefined ? {} : { cwd })
  const info: FsInfo | undefined = await fs.stat(target)
  if (info === undefined) return { failure: `${contract.path}: declared, not produced`, missing: true }
  if (info.type !== 'file') return { failure: `${contract.path}: is a ${info.type}, not a file` }
  /* v8 ignore next -- the local backend always reports a regular file's size; the limit serves backends that do not. */
  const size = info.size ?? context.maxOutputBytes
  if (size > context.maxOutputBytes) {
    return { failure: `${contract.path}: is ${size} bytes, over the ${context.maxOutputBytes}-byte limit of the output check` }
  }
  const bytes = await fs.readBytes(target, undefined, size)
  if (bytes.length === 0) return { failure: `${contract.path}: is empty` }
  const text = (): string => new TextDecoder('utf-8', { fatal: false }).decode(bytes)
  switch (contract.kind) {
    case 'file':
      break
    case 'json': {
      let value: unknown
      try {
        value = JSON.parse(text())
      } catch (error: unknown) {
        return { failure: `${contract.path}: is not valid JSON (${errorMessage(error)})` }
      }
      if (contract.schema !== undefined) {
        assertSupportedJsonSchema(contract.schema)
        const violations = validateJsonSchemaValue(contract.schema, value, contract.path)
        if (violations.length > 0) return { failure: `${contract.path}: does not match its schema: ${violations.join('; ')}` }
      }
      break
    }
    case 'csv': {
      const lines = text().split('\n').filter(line => line.trim() !== '')
      if (lines.length < 2) return { failure: `${contract.path}: has no data rows below its header` }
      break
    }
    case 'npy':
      if (!startsWith(bytes, NPY)) return { failure: `${contract.path}: is not a NumPy .npy file` }
      break
    case 'image':
      if (!(startsWith(bytes, PNG) || startsWith(bytes, JPEG) || startsWith(bytes, GIF)
        || (startsWith(bytes, RIFF) && startsWith(bytes.subarray(8), WEBP)))) {
        return { failure: `${contract.path}: is not a PNG, JPEG, GIF, or WebP image` }
      }
      break
    case 'python': {
      // Python resolves a script's imports against the script's own directory, not the workspace root.
      const dir = posix.dirname(contract.path)
      const local: string[] = []
      for (const name of pythonImports(text())) {
        if (name === '.') {
          local.push('a relative import')
          continue
        }
        for (const candidate of [posix.join(dir, `${name}.py`), posix.join(dir, name, '__init__.py')]) {
          const moduleTarget = await fs.resolve(candidate, cwd === undefined ? {} : { cwd })
          if ((await fs.stat(moduleTarget)) !== undefined) {
            local.push(name)
            break
          }
        }
      }
      if (local.length > 0) {
        return { failure: `${contract.path}: imports workspace modules (${local.join(', ')}), so it does not run alone` }
      }
      break
    }
    /* v8 ignore next 2 -- ArtifactKind is closed and every member is handled above. */
    default:
      return { failure: `${contract.path}: unknown output kind` }
  }
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  return { accepted: { path: contract.path, bytes, sha256 } }
}

/** Where a task's completed revision keeps a retained output, relative to the artifact root. */
function retainedPath(teamId: TeamId, task: TeamTaskSnapshot['id'], revision: number, path: string): string {
  return posix.join(safeSegment(teamId), safeSegment(task), String(revision), path)
}

/**
 * Read every declared output and check it against its contract. Touches only
 * the workspace, so the board runs it outside its transaction.
 * @param context - the filesystem, workspace, declared outputs, and read limit.
 * @returns the accepted outputs, a failure per unacceptable non-optional one, and a warning per optional one present but unacceptable.
 */
export async function inspectOutputs(context: OutputInspectionContext): Promise<OutputInspection> {
  const accepted: AcceptedOutput[] = []
  const failures: string[] = []
  const warnings: string[] = []
  for (const contract of context.outputs) {
    const result = await inspectOne(context, contract)
    if ('accepted' in result) {
      accepted.push(result.accepted)
    } else if (contract.optional !== true) {
      failures.push(result.failure)
    } else if (result.missing !== true) {
      warnings.push(`${result.failure} (optional, so not recorded)`)
    }
  }
  return { accepted, failures, warnings }
}

/**
 * Turn an inspection into the artifacts a completion records. Each artifact
 * takes the next version of its path among the board's completed artifacts;
 * it supersedes the highest one when the content differs, so the order is the
 * order of completion, not of task creation. A version stays retained under
 * `<team>/<task>/<revision>/<path>`, which no later completion overwrites.
 * @param context - the completing task, its inspection, the completed tasks, and the retention root.
 * @returns the artifact records, and the copy to make once the completion is committed.
 * @throws TeamError `TEAM_TASK_OUTPUT_MISSING` naming every unacceptable output.
 */
export async function settleOutputs(context: OutputSettlementContext): Promise<OutputSettlement> {
  const { task, inspection, teamId, artifactRoot } = context
  if (inspection.failures.length > 0) {
    throw new TeamError(
      `team task "${task.id}" cannot complete: ${inspection.failures.join('; ')}`,
      'TEAM_TASK_OUTPUT_MISSING',
    )
  }
  const revision = task.revision + 1
  const artifacts: TaskArtifact[] = []
  for (const output of inspection.accepted) {
    let latest: { task: TeamTaskSnapshot; artifact: TaskArtifact } | undefined
    for (const candidate of context.completed) {
      for (const artifact of candidate.artifacts ?? []) {
        if (artifact.path === output.path && (latest === undefined || artifact.version > latest.artifact.version)) {
          latest = { task: candidate, artifact }
        }
      }
    }
    const version = (latest?.artifact.version ?? 0) + 1
    const replaced = latest !== undefined && latest.artifact.sha256 !== output.sha256 ? latest : undefined
    const supersedes = replaced === undefined ? undefined : { task: replaced.task.id, sha256: replaced.artifact.sha256 }
    let previousVersion: string | undefined
    if (replaced !== undefined && artifactRoot !== undefined) {
      // A completed task's revision is the one it completed at: it cannot change until the task leaves `completed`.
      const previous = retainedPath(teamId, replaced.task.id, replaced.task.revision, output.path)
      if (await exists(join(artifactRoot, previous))) previousVersion = previous
    }
    artifacts.push({
      path: output.path,
      bytes: output.bytes.length,
      sha256: output.sha256,
      version,
      ...supersedes === undefined ? {} : { supersedes },
      ...previousVersion === undefined ? {} : { previousVersion },
    })
  }
  return {
    artifacts,
    warnings: inspection.warnings,
    async retain() {
      if (artifactRoot === undefined) return
      for (const output of inspection.accepted) {
        const target = join(artifactRoot, retainedPath(teamId, task.id, revision, output.path))
        await mkdir(dirname(target), { recursive: true })
        await writeFile(target, output.bytes)
      }
    },
  }
}
