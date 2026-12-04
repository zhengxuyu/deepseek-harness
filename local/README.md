# `local/` — fork-only tooling

English | [中文](README.zh.md)

Nothing in this directory is part of DeepSeek Harness. It is workflow tooling for this fork, kept in the repository so it is versioned alongside the harness revision it was written against. Upstream does not accept external pull requests, so none of it is proposed there, and it should stay out of any change intended to be portable back.

## `dsh-run/`

A launcher that boots `dsh` in one of a few named modes, differing only in which patch overlays reach the composed config tree.

```sh
local/dsh-run/dsh-run.sh normal [app args...]     # web UI, stock config
local/dsh-run/dsh-run.sh trace  [app args...]     # web UI, collection-mode session logs
local/dsh-run/dsh-run.sh batch "<job>"            # headless one-shot, collection-mode logs
local/dsh-run/dsh-run.sh dump   [normal|trace]    # print the composed tree, boot nothing
```

`DSH_BIN` selects how `dsh` is invoked (default `dsh`; accepts a multi-word launcher such as `npx @deepseek-ai/dsh`). `DSH_TRACE_ROOT` selects where the collecting modes write (default `~/data/dsh-traces`).

### Why an overlay instead of a config edit

Collection settings arrive through `--patch`, which composes after the bundle layers, the profile's `cordis.patch.yml`, and the home-level `$DSH_HOME/cordis.patch.yml` ([layer order](../apps/cli/reference/README.md)). The overlay therefore applies per launch: a stock run and a collecting run can alternate without either editing a shared file or leaving state behind for the next launch.

`trace.patch.yml` changes three fields on `session-persistence-jsonl`:

| Field | Stock | Collecting | Why |
|---|---|---|---|
| `root` | `$DSH_HOME/sessions` | `$DSH_TRACE_ROOT` | A root holds one encoding; startup discovery rejects a mismatched suffix rather than ignoring it, so raw logs need their own directory. |
| `compression` | `zstd` | `none` | The default artifact is concatenated Zstandard frames, which a line-oriented reader cannot consume directly. |
| `packChunks` | `true` | `false` | The default collapses runs of three or more consecutive same-block `assistant/chunk` deltas into packed `text-chunks` / `reasoning-chunks` / `tool-call-chunks` rows, which a naive one-JSON-object-per-line reader mis-parses. |

An id-targeted patch replaces the row's whole `config` rather than deep-merging, so the overlay restates `root` — the key is required and the package ships no default.

### Guards

The script refuses a `DSH_TRACE_ROOT` under the default session root (the encoding conflict above), refuses `batch` without a job string, and forwards no app arguments to `dump`, which `--dump-config` rejects. Run `dump trace` before a collecting session: the dump annotates each row with the file that supplied it, so the overlay winning on `session-persistence-jsonl` is visible without booting.

## `dsh-container/`

A container image with `dsh` and its dependencies, and the scripts that run one headless task in it. Nothing here knows a benchmark or a dataset: where the task, the work and the records are in the container, and what the agent is told, are settings. A benchmark's own code lives with the benchmark, in mllm-benchs; it builds its image from this directory at a pinned commit and passes its layout, its message to the agent and its extra patch-layer rows as settings.

| File | Role |
|---|---|
| `Dockerfile` | Installs Node (when the base lacks ^22.19 or >=24), pnpm, and `dsh` at a pinned commit on `BASE_IMAGE`, default `openclaw-task:latest`. Clears the base's entrypoint and applies the launcher's patches. |
| `harness_automation.py` | In the container: `run` (patch, write the dsh home, run `dsh --profile headless` under the time limit, restart it after a transient failure, write `dsh-run.json` in the logs directory), `check` (validate the image and settings, run nothing), `patch`. Its docstring lists the settings. |
| `run_dsh.sh` | In the container: loads the file `DSH_ENV_FILE` names, when given, or the environment, then starts `harness_automation.py`. |
| `launch.sh` | On the host: starts a container from the image with a memory cap and the key passed by name, runs one task, and writes `logs/`, the work repository and `launch.json` to an output directory. |
| `test_harness_automation.py` | Runs `harness_automation.py` against stand-ins for `dsh` and `timeout`: how a run ends for each way dsh exits, and what a caller's settings do. Run it with `python3 local/dsh-container/test_harness_automation.py`. |

```sh
docker build --platform=linux/amd64 -t openclaw-task-dsh:latest --build-arg DSH_GIT_REF=<sha> local/dsh-container/
export OPENROUTER_API_KEY=...
local/dsh-container/launch.sh out/run1 --task task.txt --time-limit 2      # --check, --detach, --mem-limit, --model: see its header
```

The full steps, from preparing the base image to reading the result, are in [`dsh-container/RECIPE.zh.md`](dsh-container/RECIPE.zh.md) (Chinese only).

By default the task text is at `/task/instructions.md`, optional materials at `/materials`, the work in the git repository `/work`, and the records in `/logs`. `launch.sh --task-at`, `--materials-at`, `--work-at` and `--logs-at` (the settings `DSH_TASK_FILE`, `DSH_MATERIALS_DIR`, `DSH_WORK_DIR` and `DSH_LOGS_DIR`) put them where a task's own text expects them. A caller adds to a run without changing these files: `DSH_JOB` replaces the message to the agent, `DSH_EXTRA_PATCH_FILE` appends patch-layer rows, `DSH_RESUME_SESSION` resumes a session the caller restored, `DSH_RECORD_EXTRA` adds fields to `dsh-run.json` (not the launcher's own), and `DSH_RESTART_INCOMPLETE=1` resumes the Lead after a turn that ended without completing, for a dsh without the turn-continuation plugin. `harness_automation.py`'s `PATCHES` lists each textual change made to the dsh build for benchmarking, with the defect it answers; every run records their state in `logs/dsh-patches.txt`.
