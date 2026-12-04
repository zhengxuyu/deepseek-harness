#!/usr/bin/env bash
#
# Run dsh on one task in a container built from this directory's Dockerfile.
#
# The host side of harness_automation.py: it starts a container from the
# image, hands it the task and the settings, and runs
# /opt/dsh-launch/run_dsh.sh in it. The run's records and the agent's git
# repository come back into the output directory. A benchmark with a driver of
# its own starts run_dsh.sh itself and does not need this.
#
#   ./launch.sh <out-dir> --task FILE [options]
#
# Build the image first (BASE_IMAGE defaults to openclaw-task:latest):
#   docker build --platform=linux/amd64 -t openclaw-task-dsh:latest \
#     --build-arg DSH_GIT_REF=<sha> <this directory>
#
# Options (all but --task have defaults):
#   --task FILE         the task text                                                  (required)
#   --materials DIR     what the task comes with, mounted read-only
#   --job FILE          the message to the agent, in place of harness_automation.py's default;
#                       {task_file}, {work_dir}, {materials_dir} and {cwd} are filled in
#   --task-at PATH      where the task is in the container       (default /task/instructions.md)
#   --work-at PATH      where the agent's git repository is      (default /work)
#   --materials-at PATH where the materials are                  (default /materials)
#   --logs-at PATH      where the records are                    (default /logs)
#   --image I           image to run                            (default openclaw-task-dsh:latest)
#   --model ID          model id for dsh                        (default deepseek/deepseek-v4.1-flash)
#   --effort L          reasoning effort                        (default high)
#   --delegation D      agent-team, team-mode or none           (default agent-team)
#   --time-limit H      hours the agent gets                    (default 1)
#   --provider P        dsh provider route                      (default openrouter)
#   --api-key-env V     host variable holding that route's key (default OPENROUTER_API_KEY)
#   --model-spec F      JSON file declaring the model           (default: the spec below)
#   --route-spec F      JSON file of route-level fields         (default: OpenRouter's, below, when --provider openrouter)
#   --lead-tools LIST   comma-separated tools the Team Lead keeps besides the Team tools
#   --assignment M      push or pull: who picks the member for a shared task
#                       (both need agent-team and a dsh build that has the option)
#   --settlement F      JSON file for agent-team-settlement, the plugin's own config (on master:
#                       deadlineMs, stallMs, stopGraceMs, all required). Needs a dsh build that
#                       ships the plugin; a run whose plugin does not load ends as a setup failure
#   --mem-limit M       memory cap for the container, swap included, docker notation   (default 14g)
#   --cpus N            CPUs the container may use, docker notation (2, 1.5)           (default: no cap)
#   --gpus              give the container the host's GPUs
#   --name N            container name                          (default dsh-<out-dir name>)
#   --detach            start and return; follow with `docker logs -f <name>`, remove with `docker rm <name>`
#   --check             validate the image and settings, run nothing
#
# The key is passed by name (`-e VAR`), so it never appears on a command line,
# in a file or in the output directory. HTTP_PROXY, HTTPS_PROXY and NO_PROXY
# are passed through when set, with NODE_USE_ENV_PROXY=1 so Node's fetch uses them.
#
# Output, for <out-dir>:
#   logs/         dsh-run.json (status, exit code, elapsed, commits), dsh-stdout.log, dsh-stderr.log,
#                 dsh-sessions/ (lead and teammates), cordis.patch.yml, job.txt, dsh-revision,
#                 dsh-patches.txt, task.txt
#   work/         the git repository the agent worked in; named after the last part of --work-at
#   launch.json   what this script ran: image and its id, settings (no key), container name
set -euo pipefail
die() { echo "launch.sh: $*" >&2; exit 2; }

# The model declaration mllm-benchs' dsh adapters make for the DeepSeek flash family.
DEFAULT_MODEL_SPEC='{"contextWindow": 1048576, "maxTokens": 65536, "input": ["text"], "reasoningEfforts": {"high": "high", "xhigh": "xhigh"}, "compat": {"supportsDeveloperRole": false, "thinkingFormat": "openrouter", "requiresReasoningContentOnAssistantMessages": true}}'
# pi-ai's catalog does not describe newer OpenRouter models, so the route says
# which wire protocol its endpoint speaks.
OPENROUTER_ROUTE_SPEC='{"api": "openai-completions", "baseURL": "https://openrouter.ai/api/v1"}'

[[ $# -ge 1 && "$1" != -* ]] || die "usage: launch.sh <out-dir> --task FILE [options]; see the header"
OUT="$1"; shift
TASK=""; MATERIALS=""; JOB_FILE=""; TASK_AT=/task/instructions.md; WORK_AT=/work; MATERIALS_AT=/materials; LOGS_AT=/logs
LEAD_TOOLS=""; ASSIGNMENT=""; IMAGE=openclaw-task-dsh:latest; MODEL=deepseek/deepseek-v4.1-flash; EFFORT=high
DELEGATION=agent-team; HOURS=1; PROVIDER=openrouter; API_KEY_ENV=OPENROUTER_API_KEY
MODEL_SPEC_FILE=""; ROUTE_SPEC_FILE=""; SETTLEMENT_FILE=""; MEM_LIMIT=14g; CPUS=""; GPUS=0; NAME=""; DETACH=0; CHECK=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --task)        TASK="$2"; shift 2 ;;
    --materials)   MATERIALS="$2"; shift 2 ;;
    --job)         JOB_FILE="$2"; shift 2 ;;
    --task-at)     TASK_AT="$2"; shift 2 ;;
    --work-at)     WORK_AT="$2"; shift 2 ;;
    --materials-at) MATERIALS_AT="$2"; shift 2 ;;
    --logs-at)     LOGS_AT="$2"; shift 2 ;;
    --lead-tools)  LEAD_TOOLS="$2"; shift 2 ;;
    --assignment)  ASSIGNMENT="$2"; shift 2 ;;
    --image)       IMAGE="$2"; shift 2 ;;
    --model)       MODEL="$2"; shift 2 ;;
    --effort)      EFFORT="$2"; shift 2 ;;
    --delegation)  DELEGATION="$2"; shift 2 ;;
    --time-limit)  HOURS="$2"; shift 2 ;;
    --provider)    PROVIDER="$2"; shift 2 ;;
    --api-key-env) API_KEY_ENV="$2"; shift 2 ;;
    --model-spec)  MODEL_SPEC_FILE="$2"; shift 2 ;;
    --route-spec)  ROUTE_SPEC_FILE="$2"; shift 2 ;;
    --settlement)  SETTLEMENT_FILE="$2"; shift 2 ;;
    --mem-limit)   MEM_LIMIT="$2"; shift 2 ;;
    --cpus)        CPUS="$2"; shift 2 ;;
    --gpus)        GPUS=1; shift ;;
    --name)        NAME="$2"; shift 2 ;;
    --detach)      DETACH=1; shift ;;
    --check)       CHECK=1; shift ;;
    *) die "unknown option: $1" ;;
  esac
done

# ── Check the inputs ─────────────────────────────────────────────────────────
case "$DELEGATION" in agent-team|team-mode|none) ;; *) die "--delegation must be agent-team, team-mode or none" ;; esac
[[ "$MEM_LIMIT" =~ ^[0-9]+[kmg]$ ]] || die "--mem-limit must be like 14g"
[[ -z "$CPUS" || "$CPUS" =~ ^[0-9]+(\.[0-9]+)?$ ]] || die "--cpus must be a number like 2 or 1.5"
[[ -n "${!API_KEY_ENV:-}" ]] || die "$API_KEY_ENV is not set (dsh's key)"
[[ "$CHECK" == 1 || -f "$TASK" ]] || die "--task FILE is required and must exist"
[[ -z "$MATERIALS" || -d "$MATERIALS" ]] || die "--materials $MATERIALS is not a directory"
[[ -z "$JOB_FILE" || -f "$JOB_FILE" ]] || die "--job $JOB_FILE is not a file"
for p in "$TASK_AT" "$WORK_AT" "$MATERIALS_AT" "$LOGS_AT"; do [[ "$p" == /* ]] || die "$p must be an absolute path in the container"; done
case "$ASSIGNMENT" in ""|push|pull) ;; *) die "--assignment must be push or pull" ;; esac
[[ -z "$ASSIGNMENT$LEAD_TOOLS$SETTLEMENT_FILE" || "$DELEGATION" == agent-team ]] || die "--assignment, --lead-tools and --settlement need --delegation agent-team"
docker image inspect "$IMAGE" >/dev/null 2>&1 || die "no image $IMAGE; build it (see the header)"
json_file() { python3 -c "import json,sys; print(json.dumps(json.load(open(sys.argv[1]))))" "$1" || die "$1 is not readable JSON"; }
MODEL_SPEC="$DEFAULT_MODEL_SPEC"; [[ -n "$MODEL_SPEC_FILE" ]] && MODEL_SPEC="$(json_file "$MODEL_SPEC_FILE")"
ROUTE_SPEC=""; [[ "$PROVIDER" == openrouter ]] && ROUTE_SPEC="$OPENROUTER_ROUTE_SPEC"
[[ -n "$ROUTE_SPEC_FILE" ]] && ROUTE_SPEC="$(json_file "$ROUTE_SPEC_FILE")"
SETTLEMENT=""; [[ -n "$SETTLEMENT_FILE" ]] && SETTLEMENT="$(json_file "$SETTLEMENT_FILE")"
TIME_LIMIT=$(python3 -c "print(int(float('$HOURS') * 3600))")

mkdir -p "$OUT"; OUT="$(cd "$OUT" && pwd)"
NAME="${NAME:-dsh-$(basename "$OUT" | tr -c 'A-Za-z0-9_.\n-' '-')}"
docker ps -a --format '{{.Names}}' | grep -qx "$NAME" && die "a container named $NAME exists; pass --name or remove it"

# ── The container ────────────────────────────────────────────────────────────
ARGS=(--name "$NAME" --memory "$MEM_LIMIT" --memory-swap "$MEM_LIMIT"
  -e TIME_LIMIT_SECS="$TIME_LIMIT" -e DSH_MODEL="$MODEL" -e DSH_PROVIDER="$PROVIDER" -e DSH_EFFORT="$EFFORT"
  -e DSH_DELEGATION="$DELEGATION" -e DSH_API_KEY_ENV="$API_KEY_ENV" -e DSH_MODEL_SPEC="$MODEL_SPEC"
  -e DSH_ROUTE_SPEC="$ROUTE_SPEC" -e DSH_SETTLEMENT="$SETTLEMENT" -e "$API_KEY_ENV"
  -e DSH_LEAD_TOOLS="$LEAD_TOOLS" -e DSH_ASSIGNMENT="$ASSIGNMENT"
  -e DSH_TASK_FILE="$TASK_AT" -e DSH_WORK_DIR="$WORK_AT" -e DSH_LOGS_DIR="$LOGS_AT")
[[ -n "$MATERIALS" ]] && ARGS+=(-e DSH_MATERIALS_DIR="$MATERIALS_AT")
[[ -n "$JOB_FILE" ]] && ARGS+=(-e DSH_JOB="$(cat "$JOB_FILE")")
for v in HTTP_PROXY HTTPS_PROXY NO_PROXY http_proxy https_proxy no_proxy; do
  if [[ -n "${!v:-}" ]]; then ARGS+=(-e "$v"); fi
done
[[ -n "${HTTPS_PROXY:-}${https_proxy:-}${HTTP_PROXY:-}${http_proxy:-}" ]] && ARGS+=(-e NODE_USE_ENV_PROXY=1)
[[ "$GPUS" == 1 ]] && ARGS+=(--gpus all)
[[ -n "$CPUS" ]] && ARGS+=(--cpus "$CPUS")

if [[ "$CHECK" == 1 ]]; then
  exec docker run --rm "${ARGS[@]}" "$IMAGE" bash /opt/dsh-launch/run_dsh.sh check
fi

WORK_NAME="$(basename "$WORK_AT")"
[[ -z "$(find "$OUT/logs" "$OUT/$WORK_NAME" -mindepth 1 -print -quit 2>/dev/null)" ]] || die "$OUT already holds a run; use a new directory"
mkdir -p "$OUT/logs" "$OUT/$WORK_NAME"
ARGS+=(-v "$(cd "$(dirname "$TASK")" && pwd)/$(basename "$TASK"):$TASK_AT:ro"
  -v "$OUT/logs:$LOGS_AT" -v "$OUT/$WORK_NAME:$WORK_AT")
[[ -n "$MATERIALS" ]] && ARGS+=(-v "$(cd "$MATERIALS" && pwd):$MATERIALS_AT:ro")

# harness_automation.py makes the mounted work directory a git repository.
# Afterwards the output is handed to the caller's user (the container runs as root).
INNER="bash /opt/dsh-launch/run_dsh.sh; code=\$?
chown -R $(id -u):$(id -g) '$LOGS_AT' '$WORK_AT'
exit \$code"

python3 - "$OUT/launch.json" <<EOF
import json, subprocess, sys, time
image_id = subprocess.run(["docker", "image", "inspect", "-f", "{{.Id}}", "$IMAGE"], capture_output=True, text=True).stdout.strip()
revision = subprocess.run(["docker", "run", "--rm", "--entrypoint", "cat", "$IMAGE", "/opt/dsh-revision"], capture_output=True, text=True).stdout.split()
json.dump({
    "started": time.strftime("%Y-%m-%dT%H:%M:%S%z"), "container": "$NAME", "image": "$IMAGE", "image_id": image_id,
    "dsh_revision": revision[0] if revision else None, "task": "$TASK", "materials": "$MATERIALS" or None,
    "layout": {"task": "$TASK_AT", "work": "$WORK_AT", "materials": "$MATERIALS_AT" if "$MATERIALS" else None, "logs": "$LOGS_AT"},
    "job_file": "$JOB_FILE" or None, "lead_tools": "$LEAD_TOOLS" or None, "assignment": "$ASSIGNMENT" or None,
    "model": "$MODEL", "effort": "$EFFORT", "delegation": "$DELEGATION", "time_limit_seconds": $TIME_LIMIT,
    "provider": "$PROVIDER", "api_key_env": "$API_KEY_ENV", "mem_limit": "$MEM_LIMIT", "cpus": "$CPUS" or None,
    "gpus": bool($GPUS),
    "model_spec": json.loads('''$MODEL_SPEC'''), "route_spec": json.loads('''${ROUTE_SPEC:-null}'''),
    "settlement": json.loads('''${SETTLEMENT:-null}'''),
}, open(sys.argv[1], "w"), indent=2)
EOF

printf 'run          : %s   container: %s\n' "$OUT" "$NAME"
printf 'image        : %s\n' "$IMAGE"
printf 'agent        : %s (%s), delegation %s, %sh, memory %s, cpus %s%s\n' "$MODEL" "$EFFORT" "$DELEGATION" "$HOURS" "$MEM_LIMIT" "${CPUS:-all}" "$([[ $GPUS == 1 ]] && echo ', gpus')"
if [[ "$DETACH" == 1 ]]; then
  docker run -d "${ARGS[@]}" "$IMAGE" bash -c "$INNER" >/dev/null
  printf 'started      : docker logs -f %s ; result in %s/logs/dsh-run.json ; then docker rm %s\n' "$NAME" "$OUT" "$NAME"
  printf 'stop         : docker exec %s pkill -INT -f "dsh --profile" (dsh flushes its session; dsh-run.json says stopped)\n' "$NAME"
else
  docker run --rm "${ARGS[@]}" "$IMAGE" bash -c "$INNER"
fi
