"""Start dsh headless on one task, inside a container.

A caller (launch.sh here, or a benchmark's own driver) puts the task in a file,
sets the run's settings in the environment or in the file run_dsh.sh loads,
and starts run_dsh.sh, which hands over to `harness_automation.py run`. This
file knows no benchmark: where the task, the work and the records are, and what
the agent is told, are settings.

The layout, each a path in the container:

- `DSH_TASK_FILE` (default /task/instructions.md): the task text.
- `DSH_WORK_DIR` (default /work): the git repository the agent works in.
- `DSH_MATERIALS_DIR` (optional): what the task comes with, read-only.
- `DSH_LOGS_DIR` (default /logs): the run's records, sessions included.
- `DSH_CWD` (default: the work directory): where dsh starts.

`run`:

1. applies the benchmark-side patches to the dsh build (`PATCHES`; the image
   has them baked in when it was built from this directory's Dockerfile, so
   this is a check that changes nothing);
2. points dsh at a home whose sessions land under the logs directory, so
   whoever collects the logs has every session, Lead and teammates;
3. writes that home's cordis.patch.yml: the model and its route, Agent Teams
   when the delegation asks for it, and the caller's own rows
   (`DSH_EXTRA_PATCH_FILE`);
4. runs `dsh --profile headless` with one message that says where the task is
   (`job_text`), under `timeout --signal=INT` at what is left of the time limit;
5. when dsh was ended by a transient failure (`restartable`: an error code the
   route itself retries, a kill by a signal such as the kernel's OOM killer, or
   an uncaught exception in Node), resumes the Lead's session (`--session-id`)
   after a pause, until the time limit. Every other exit ends the run with what
   happened: a turn that ended without completing (unless
   `DSH_RESTART_INCOMPLETE`), a configuration the model or dsh rejects, or a
   stop someone asked for (SIGINT, SIGTERM);
6. writes dsh-run.json in the logs directory, which is what a caller waits for,
   also when the settings are rejected before dsh starts.

Two layers keep an inference-service failure from ending the run. The provider
route retries a failed model request for about 4.5 hours (`RETRY_POLICY`,
unless the route spec sets its own `retryPolicy`); that covers outages without
losing the teammates' work in progress. If dsh still exits on such a failure, or
crashes, step 5 restarts it on the same Lead session: the Lead keeps its
conversation and the repository, and is told that its teammates stopped. A run
is not restarted because its last turn did not complete: headless exits 1 for a
turn cut off at the output limit, for unsettled Team tasks and for an
interrupted turn, and none of those is a failure a restart would fix. A caller
whose dsh cannot continue such turns itself (the turn-continuation plugin is on
master from #25) and that wants the run to go on to the time limit sets
`DSH_RESTART_INCOMPLETE=1`: an exit that ended a turn without completing it is
then resumed like a crash (`turn_incomplete`: the Lead's session exists, and
dsh's closing lines are only `turn ended:` / `unsettled:` lines, or none, as a
dsh before #25 ends such a turn). A failure dsh reports without a code (a
session that does not exist, a plugin that cannot start, a bad argument) ends
with another `dsh: ` line and is not restarted, and neither is a run whose
incomplete attempts keep ending within a minute (`MAX_QUICK_INCOMPLETE`). The
time spent waiting counts against the time limit.

Every file the run used is copied to the logs directory: the task as
task.txt, job.txt, cordis.patch.yml, dsh-revision and dsh-patches.txt.

A caller with needs of its own does its preparation before run_dsh.sh and
passes the result in:

- `DSH_JOB`: the message to the agent, in place of the default. `{task_file}`,
  `{work_dir}`, `{materials_dir}` and `{cwd}` in it are replaced by the layout.
- `DSH_EXTRA_PATCH_FILE`: a file of patch-layer rows (YAML, as cordis.patch.yml
  has them) appended to the layer as written, for plugins only that caller
  mounts.
- `DSH_RESUME_SESSION`: a session id the first attempt resumes with the job as
  its message, when the caller restored sessions of an earlier run into the
  logs directory.
- `DSH_RECORD_EXTRA`: a JSON object added to dsh-run.json. A key the launcher
  writes itself (`RECORD_FIELDS`) is rejected in setup, so a caller's field
  cannot change what the run's status says.
- `DSH_RESTART_INCOMPLETE` (`1` or unset): resume the Lead when a turn ended
  without completing, as above.

`harness_automation.py check` validates the same settings and the image without running
anything and prints the patch layer and the job; `harness_automation.py patch` applies
`PATCHES` only (the Dockerfile's last step).

The patch layer is the one mllm-benchs' other dsh adapters compose
(`model_rows` and `patch_layer` there), so a model declared for one benchmark
behaves identically in another:

- `agent-default-model` and `llm-pi-ai` select the run's model and declare its
  provider route. Both rows exist in dsh-base, so the patch changes their
  config. The model is declared whole (context window, output cap, reasoning
  levels, wire compatibility) because pi-ai's bundled catalog is a stale
  snapshot. A harness-home settings.yaml is not written: newer dsh imports that
  pre-release format only after the headless runner has taken the composition
  default, which is how the first run here ended on the `deepseek-official`
  route asking for DEEPSEEK_API_KEY.
- `agent-team` mounts dsh's experimental Agent Teams, withholds the plain
  subagent tools so the model has one delegation surface, and retains
  teammates' completed outputs beside the session traces. With
  `DSH_SETTLEMENT` (JSON, the plugin's own config: on master deadlineMs,
  stallMs and stopGraceMs, all required; an older build's fields differ, so
  write the file for the commit in the image) it also mounts
  `agent-team-settlement`, which keeps the headless run alive while tasks or
  teammates are unfinished. `DSH_LEAD_TOOLS` (comma-separated) is
  tool-agent-team's `leadTools`, the tools the Lead keeps besides the Team
  tools; `DSH_ASSIGNMENT` (push or pull) is agent-team's `assignment`, who
  picks the member for a shared task. The rows are written here, not taken
  from the `agent-team-profile` bundle: that bundle also mounts the Web roster,
  older pinned dsh commits do not have it, and this layer is kept the same as
  the other adapters' so results compare. A row whose plugin does not load is
  caught at start (`NOT_ACTIVATED`), and a setting the dsh in the image does
  not have ends the run in setup with the reason (`unsupported`).

dsh-base's web tools stay mounted. A caller whose task forbids them disables
their rows through `DSH_EXTRA_PATCH_FILE`.

`apiKeyEnv` is a reference, never the secret; the key reaches dsh through the
environment the caller sets. `DSH_ROUTE_SPEC` (JSON) adds route-level fields for
a provider pi-ai's catalog does not ship — `api`, `baseURL`, `headers`,
`streamIdleTimeoutMs` — and lands in the patch file as written.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import signal
import subprocess
import sys
import time
from dataclasses import dataclass
from pathlib import Path



def _path_env(name: str, default: str) -> Path:
    return Path(os.environ.get(name) or default)


# The layout: where the task, the work and the records are in this container.
TASK_FILE = _path_env("DSH_TASK_FILE", "/task/instructions.md")
WORK_DIR = _path_env("DSH_WORK_DIR", "/work")
LOGS_DIR = _path_env("DSH_LOGS_DIR", "/logs")
MATERIALS_DIR = Path(os.environ["DSH_MATERIALS_DIR"]) if os.environ.get("DSH_MATERIALS_DIR") else None
CWD = _path_env("DSH_CWD", str(WORK_DIR))
RUN_JSON = LOGS_DIR / "dsh-run.json"
# The keys of dsh-run.json the launcher writes; DSH_RECORD_EXTRA may not set them.
RECORD_FIELDS = frozenset({
    "status", "exit_code", "error", "elapsed_seconds", "time_limit_seconds", "commits", "model",
    "delegation", "restarts", "attempts",
})
ASSIGNMENTS = ("", "push", "pull")
# How each Agent Teams option is declared in the built package's config schema
# (`assignment: z.union(['push', 'pull'])`, `leadTools: z.union([z.array(...)])`
# on grow/6-lead-controls). Matching the declaration, not the bare word, keeps a
# package that merely mentions "assignment" from passing as one that has it.
OPTION_SCHEMAS = {
    "assignment": re.compile(r"\bassignment\s*:\s*[\w$]+\.union\(\s*\[\s*[\"']push[\"']\s*,\s*[\"']pull[\"']"),
    "leadTools": re.compile(r"\bleadTools\s*:\s*[\w$]+\.(?:union\(\s*\[\s*[\w$]+\.)?array\("),
}
# The message to the agent when the caller gives none (DSH_JOB). The task is
# read from its file, so its text reaches the model verbatim instead of being
# interpolated into argv.
DEFAULT_JOB = (
    "Your working directory is {cwd}. Read {task_file} and carry out that task completely. "
    "Do your work in the git repository at {work_dir} and commit to it regularly."
)
MATERIALS_SENTENCE = " What the task comes with is in {materials_dir}; do not change it."
JOB_ENDING = " Do not ask for confirmation; keep working until the task is done or the time limit is reached."
# The image initialized this home at build time (Dockerfile).
DSH_HOME = Path("/opt/dsh-home")
DSH_REVISION = Path("/opt/dsh-revision")
DSH_ROOT = Path("/opt/dsh")

DELEGATIONS = ("none", "team-mode", "agent-team")
# SIGINT lets dsh flush its session; this long after it, dsh is killed. The
# caller may also enforce the limit from outside, with a margin, in case the
# launcher itself is stuck.
KILL_AFTER_SECS = 120

# The provider route's retry policy when the route spec sets none. dsh's
# default retries five times within about half a minute and does not retry
# PI_AI_ERROR, the code an upstream failure relayed by OpenRouter gets
# ("Upstream error from InferenceNet: ..."); a 13-minute outage on 2026-10-23
# ended 14 runs that way. This one retries the transient codes 60 times,
# backing off from 2 s to 5 min: about 4.5 hours.
RETRY_POLICY = {
    "mode": "normal",
    "maxRetries": 60,
    "retryableCodes": ["EMPTY_RESPONSE", "RATE_LIMIT", "SERVER", "TIMEOUT", "TRANSPORT", "PI_AI_ERROR"],
    "backoff": {"initialDelayMs": 2000, "maxDelayMs": 300000},
}
# After an exit a restart can fix, the pause before the next attempt (the last
# value repeats) and the most attempts in one run. No attempt starts with less
# than MIN_ATTEMPT_SECS of the time limit left.
RESTART_DELAYS_SECS = (30, 60, 120, 300, 600)
MAX_ATTEMPTS = 50
MIN_ATTEMPT_SECS = 300
# dsh error codes (the `dsh: CODE: message` line it prints last on stderr) that
# name a transient failure: the ones the route retries. Any other code is the
# key, the account, the configuration or a request the provider rejects, and
# fails the same way on every attempt (UNSUPPORTED_REASONING_EFFORT restarted
# 31 times until the time limit when this was a list of codes not to retry).
RETRYABLE_CODES = frozenset(RETRY_POLICY["retryableCodes"])
# `timeout` reports a child a signal killed as 128 + the signal. SIGINT and
# SIGTERM are someone stopping the run (`pkill -INT -f "dsh --profile"`); the
# others are crashes, SIGKILL being what the kernel's OOM killer sends.
STOP_EXITS = {130: "SIGINT", 143: "SIGTERM"}
CRASH_EXITS = {134: "SIGABRT", 135: "SIGBUS", 136: "SIGFPE", 137: "SIGKILL", 139: "SIGSEGV"}
# Node ends an uncaught exception with its version on a line of its own
# (DEFECTS.md D14 was one: an unhandled socket error, exit 1, no dsh code).
NODE_CRASH = re.compile(r"Node\.js v\d+")
# Without --json, headless also streams the model's reasoning to stderr: this
# line, then the model's text as it comes, with nothing marking its end. That
# text can hold anything, a pasted Node trace or a `dsh: CODE:` line of a log
# the model is reading, so stderr is never searched as a whole: what dsh says
# at start is read above the first of these lines (`at_start`), and what dsh
# and Node say as the process ends is read from the end (`closing_lines`,
# `node_crashed`).
REASONING_HEADER = re.compile(r"^dsh: reasoning:[ \t]*$", re.MULTILINE)
# dsh starts anyway when a plugin of the patch layer cannot be loaded, with a
# warning and the entries under it. A run without a row it was configured with
# (settlement, say) is not the run that was asked for, so it is stopped. The
# warning comes at start; stderr is watched for it this long into each attempt.
# The closing lines with which dsh (from #25) ends a turn that did not complete;
# a dsh before #25 writes none for it.
INCOMPLETE_LINE = re.compile(r"^dsh: (?:turn ended|unsettled): ")
# With DSH_RESTART_INCOMPLETE, this many incomplete attempts in a row that each
# end within QUICK_INCOMPLETE_SECS end the run: no turn that short is real work.
MAX_QUICK_INCOMPLETE = 3
QUICK_INCOMPLETE_SECS = 60
NOT_ACTIVATED = re.compile(r"^dsh: warning: \d+ entr(?:y|ies) did not activate\n(?:.*\n){0,10}", re.MULTILINE)
ACTIVATION_SECS = 120


@dataclass(frozen=True)
class Patch:
    """One textual change to the dsh build, made for the benchmark and recorded with every run."""

    id: str
    path: str  # relative to DSH_ROOT
    old: str
    new: str
    why: str


PATCHES = (
    # The container has no IPv6 route. web_fetch's pinned agent passes
    # autoSelectFamily: true (which overrides --no-network-family-autoselection),
    # so an IPv4 connect slower than 250 ms falls through to IPv6, fails with
    # ENETUNREACH, and the unhandled socket error kills dsh: Lead and teammates.
    Patch(
        id="web-fetch-no-autoselect-family",
        path="packages/web/web-fetch-http/lib/index.js",
        old="autoSelectFamily: true,",
        new="autoSelectFamily: false,",
        why="an unreachable IPv6 fallback kills dsh (mllm-benchs DEFECTS.md D14)",
    ),
)


@dataclass(frozen=True)
class Config:
    time_limit: int
    model: str
    provider: str
    effort: str
    api_key_env: str
    delegation: str
    model_spec: dict | None
    route_spec: dict | None
    settlement: dict | None
    lead_tools: tuple[str, ...] = ()
    assignment: str = ""
    job: str = ""
    extra_patch: str = ""
    resume_session: str = ""
    record_extra: dict | None = None
    restart_incomplete: bool = False


def _json_env(name: str) -> dict | None:
    raw = os.environ.get(name, "")
    if not raw.strip():
        return None
    value = json.loads(raw)
    if not isinstance(value, dict):
        raise ValueError(f"{name} must be a JSON object")
    return value


def load_config() -> Config:
    """The run's settings, from the environment. Raises ValueError on a bad one."""
    missing = [k for k in ("TIME_LIMIT_SECS", "DSH_MODEL", "DSH_DELEGATION") if not os.environ.get(k)]
    if missing:
        raise ValueError(f"not set: {', '.join(missing)}")
    delegation = os.environ["DSH_DELEGATION"]
    if delegation not in DELEGATIONS:
        raise ValueError(f"unknown DSH_DELEGATION {delegation!r}")
    try:
        model_spec = _json_env("DSH_MODEL_SPEC")
        route_spec = _json_env("DSH_ROUTE_SPEC")
        settlement = _json_env("DSH_SETTLEMENT")
        record_extra = _json_env("DSH_RECORD_EXTRA")
    except json.JSONDecodeError as e:
        raise ValueError(f"bad JSON setting: {e}") from e
    reserved = sorted(RECORD_FIELDS & set(record_extra or {}))
    if reserved:
        raise ValueError(f"DSH_RECORD_EXTRA may not set the launcher's own fields: {', '.join(reserved)}")
    restart_incomplete = os.environ.get("DSH_RESTART_INCOMPLETE", "").strip()
    if restart_incomplete not in ("", "0", "1"):
        raise ValueError(f"DSH_RESTART_INCOMPLETE must be 1 or unset, not {restart_incomplete!r}")
    if settlement and delegation != "agent-team":
        raise ValueError("DSH_SETTLEMENT follows the Agent Teams board; it needs DSH_DELEGATION=agent-team")
    lead_tools = tuple(t.strip() for t in os.environ.get("DSH_LEAD_TOOLS", "").split(",") if t.strip())
    assignment = os.environ.get("DSH_ASSIGNMENT", "").strip()
    if assignment not in ASSIGNMENTS:
        raise ValueError(f"unknown DSH_ASSIGNMENT {assignment!r}")
    if (lead_tools or assignment) and delegation != "agent-team":
        raise ValueError("DSH_LEAD_TOOLS and DSH_ASSIGNMENT configure Agent Teams; they need DSH_DELEGATION=agent-team")
    extra_patch = ""
    if os.environ.get("DSH_EXTRA_PATCH_FILE"):
        try:
            extra_patch = Path(os.environ["DSH_EXTRA_PATCH_FILE"]).read_text(encoding="utf-8")
        except OSError as e:
            raise ValueError(f"DSH_EXTRA_PATCH_FILE: {e}") from e
    api_key_env = os.environ.get("DSH_API_KEY_ENV", "OPENROUTER_API_KEY")
    if not os.environ.get(api_key_env):
        raise ValueError(f"{api_key_env} (DSH_API_KEY_ENV) is not set")
    return Config(
        time_limit=int(os.environ["TIME_LIMIT_SECS"]),
        model=os.environ["DSH_MODEL"],
        provider=os.environ.get("DSH_PROVIDER", "openrouter"),
        effort=os.environ.get("DSH_EFFORT", "high"),
        api_key_env=api_key_env,
        delegation=delegation,
        model_spec=model_spec,
        route_spec=route_spec,
        settlement=settlement,
        lead_tools=lead_tools,
        assignment=assignment,
        job=os.environ.get("DSH_JOB", "").strip(),
        extra_patch=extra_patch,
        resume_session=os.environ.get("DSH_RESUME_SESSION", "").strip(),
        record_extra=record_extra,
        restart_incomplete=restart_incomplete == "1",
    )


def _package_declares(package: str, option: str) -> bool:
    """Whether the built experimental package's config schema declares ``option`` (`OPTION_SCHEMAS`)."""
    lib = DSH_ROOT / "packages" / "experimental" / package / "lib"
    if not lib.is_dir():
        return False
    schema = OPTION_SCHEMAS[option]
    return any(schema.search(p.read_text(encoding="utf-8", errors="replace")) for p in lib.rglob("*.js"))


def unsupported(cfg: Config) -> list[str]:
    """Settings the dsh in this image would ignore or fail on, each with the reason.

    A dsh without an option reads the patch layer without complaint and runs
    as if the option were not there, so the run would be recorded under a
    setting it never had.
    """
    revision = DSH_REVISION.read_text(encoding="utf-8").split()[0][:12] if DSH_REVISION.is_file() else "unknown"
    problems = []
    if cfg.settlement and not (DSH_ROOT / "packages" / "experimental" / "agent-team-settlement").is_dir():
        problems.append(f"DSH_SETTLEMENT: dsh {revision} has no agent-team-settlement package")
    if cfg.lead_tools and not _package_declares("tool-agent-team", "leadTools"):
        problems.append(f"DSH_LEAD_TOOLS: tool-agent-team in dsh {revision} has no leadTools option")
    if cfg.assignment and not _package_declares("agent-team", "assignment"):
        problems.append(f"DSH_ASSIGNMENT: agent-team in dsh {revision} has no assignment option")
    return problems


# ── Patches ────────────────────────────────────────────────────────────────


def apply_patches(write: bool = True) -> list[tuple[Patch, str]]:
    """Each patch's state after this call: applied, already, absent (dsh no longer has the line), or needed."""
    states = []
    for patch in PATCHES:
        path = DSH_ROOT / patch.path
        text = path.read_text(encoding="utf-8") if path.is_file() else ""
        if patch.old in text:
            if write:
                path.write_text(text.replace(patch.old, patch.new), encoding="utf-8")
                state = "applied"
            else:
                state = "needed"
        elif patch.new in text:
            state = "already"
        else:
            state = "absent"
        states.append((patch, state))
    return states


def patch_report(states: list[tuple[Patch, str]]) -> str:
    return "".join(f"{p.id}: {state} ({p.path}; {p.why})\n" for p, state in states)


# ── The dsh home ───────────────────────────────────────────────────────────


def yaml_lines(value: object, indent: int) -> list[str]:
    """Block YAML for nested dicts/lists with JSON scalars."""
    pad = " " * indent
    lines: list[str] = []
    if isinstance(value, dict):
        for key, sub in value.items():
            if isinstance(sub, (dict, list)):
                lines.append(f"{pad}{key}:\n")
                lines.extend(yaml_lines(sub, indent + 2))
            else:
                lines.append(f"{pad}{key}: {json.dumps(sub)}\n")
    else:
        for item in value:  # type: ignore[union-attr]
            if isinstance(item, dict):
                first = True
                for key, sub in item.items():
                    head = f"{pad}- " if first else f"{pad}  "
                    first = False
                    if isinstance(sub, (dict, list)):
                        lines.append(f"{head}{key}:\n")
                        lines.extend(yaml_lines(sub, indent + 4))
                    else:
                        lines.append(f"{head}{key}: {json.dumps(sub)}\n")
            else:
                lines.append(f"{pad}- {json.dumps(item)}\n")
    return lines


def model_rows(cfg: Config) -> str:
    route: dict = {"apiKeyEnv": cfg.api_key_env, **(cfg.route_spec or {})}
    route.setdefault("retryPolicy", RETRY_POLICY)
    if cfg.model_spec:
        route["models"] = [{"id": cfg.model, **cfg.model_spec}]
    return (
        "- id: agent-default-model\n"
        "  config:\n"
        f"    provider: {cfg.provider}\n"
        f"    model: {cfg.model}\n"
        f"    reasoningEffort: {cfg.effort}\n"
        "- id: llm-pi-ai\n"
        "  config:\n"
        "    providers:\n"
        f"      {cfg.provider}:\n" + "".join(yaml_lines(route, 8))
    )


def agent_team_rows(home: Path, lead_tools: tuple[str, ...] = (), assignment: str = "") -> str:
    disabled = ["tool-subagent", "tool-subagent-fork", "tool-subagent-control", "tool-subagent-list-agents"]
    artifact_root = json.dumps(str(home / "sessions" / "team-artifacts"))
    return (
        "".join(f"- id: {row}\n  disabled: true\n" for row in disabled)
        + "- insert:\n"
        "    - id: agent-team\n"
        "      name: '@deepseek-ai/dsh-experimental-agent-team'\n"
        "      config:\n"
        f"        artifactRoot: {artifact_root}\n"
        + (f"        assignment: {assignment}\n" if assignment else "")
        + "    - id: tool-agent-team\n"
        "      name: '@deepseek-ai/dsh-experimental-tool-agent-team'\n"
        "      config:\n"
        "        freshProvider: spawn\n"
        "        forkProvider: fork\n"
        + (f"        leadTools: {json.dumps(list(lead_tools))}\n" if lead_tools else "")
    )


def settlement_row(config: dict) -> str:
    return (
        "- insert:\n"
        "    - id: agent-team-settlement\n"
        "      name: '@deepseek-ai/dsh-experimental-agent-team-settlement'\n"
        "      config:\n" + "".join(yaml_lines(config, 8))
    )


def patch_layer(cfg: Config, home: Path) -> str:
    text = "# Benchmark patch layer over dsh-base; generated by harness_automation.py.\n" + model_rows(cfg)
    if cfg.delegation == "agent-team":
        text += agent_team_rows(home, cfg.lead_tools, cfg.assignment)
        if cfg.settlement:
            text += settlement_row(cfg.settlement)
    if cfg.extra_patch.strip():
        text += "# Rows of the caller (DSH_EXTRA_PATCH_FILE).\n" + cfg.extra_patch.rstrip("\n") + "\n"
    return text


def link_settlement(home: Path) -> None:
    """The profile's link to agent-team-settlement exists exactly when this dsh ships the package.

    An image is often tagged by its dsh commit only, so one built before the
    Dockerfile made the link lacks it, and one built when the link was made
    without looking has a link to a directory its dsh never had.
    """
    package = DSH_ROOT / "packages" / "experimental" / "agent-team-settlement"
    link = home / "profiles" / "node_modules" / "@deepseek-ai" / "dsh-experimental-agent-team-settlement"
    if package.is_dir():
        if not link.exists():
            link.parent.mkdir(parents=True, exist_ok=True)
            if link.is_symlink():
                link.unlink()
            link.symlink_to(package)
    elif link.is_symlink():
        link.unlink()


def prepare_work() -> None:
    """The work directory is a git repository: a mounted or empty one is initialized."""
    WORK_DIR.mkdir(parents=True, exist_ok=True)
    inside = subprocess.run(["git", "-C", str(WORK_DIR), "rev-parse", "--git-dir"], capture_output=True)
    if inside.returncode != 0:
        subprocess.run(["git", "init", "-q", str(WORK_DIR)], check=True)


def prepare_home(cfg: Config) -> None:
    """Sessions go under LOGS_DIR, so whoever collects the logs has them."""
    (DSH_HOME / "tmp").mkdir(parents=True, exist_ok=True)
    (LOGS_DIR / "dsh-sessions").mkdir(parents=True, exist_ok=True)
    sessions = DSH_HOME / "sessions"
    if sessions.is_symlink() or sessions.is_file():
        sessions.unlink()
    elif sessions.is_dir():
        shutil.rmtree(sessions)
    sessions.symlink_to(LOGS_DIR / "dsh-sessions")
    link_settlement(DSH_HOME)
    (DSH_HOME / "cordis.patch.yml").write_text(patch_layer(cfg, DSH_HOME), encoding="utf-8")
    (DSH_HOME / "settings.yaml").unlink(missing_ok=True)


def dsh_env() -> dict[str, str]:
    env = dict(os.environ)
    env["DSH_HOME"] = str(DSH_HOME)
    # The container is the sandbox; dsh's own needs bwrap/landlock it does not have.
    env["DSH_PERMISSION_MODE"] = "danger-full-access"
    # dsh dlopen()s a loader staged under TMPDIR; keep it off a noexec /tmp.
    env["TMPDIR"] = str(DSH_HOME / "tmp")
    # Node's default for connections that do not choose (web_fetch's pinned
    # agent does, which is what PATCHES is for): connect to the first address.
    flag = "--no-network-family-autoselection"
    if flag not in env.get("NODE_OPTIONS", ""):
        env["NODE_OPTIONS"] = f"{env.get('NODE_OPTIONS', '')} {flag}".strip()
    return env


# ── The job ────────────────────────────────────────────────────────────────


def job_text(cfg: Config) -> str:
    """The one user message: the caller's (DSH_JOB) or the default, with the layout filled in.

    A caller's message is sent as it is. The default gets the delegation's
    opening, so the model is told which way of delegating this run has.
    """
    template = cfg.job
    if not template:
        template = DEFAULT_JOB + (MATERIALS_SENTENCE if MATERIALS_DIR is not None else "") + JOB_ENDING
        if cfg.delegation == "team-mode":
            template = (
                "Decompose this task into reasonable subtasks and complete them in agent team mode using "
                f"the subagent tool, then coordinate the results into the final deliverables: {template}"
            )
        elif cfg.delegation == "agent-team":
            template = f"Use Agent Teams with teammates for this. {template}"
    for name, value in (("task_file", TASK_FILE), ("work_dir", WORK_DIR), ("cwd", CWD),
                        ("materials_dir", MATERIALS_DIR if MATERIALS_DIR is not None else "")):
        template = template.replace("{" + name + "}", str(value))
    return template


def write_run_json(record: dict) -> None:
    # A setup failure can come before the logs directory exists.
    RUN_JSON.parent.mkdir(parents=True, exist_ok=True)
    tmp = RUN_JSON.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(record) + "\n", encoding="utf-8")
    tmp.replace(RUN_JSON)


def submission_commits() -> int:
    res = subprocess.run(
        ["git", "-C", str(WORK_DIR), "rev-list", "--count", "HEAD"], capture_output=True, text=True
    )
    return int(res.stdout.strip()) if res.returncode == 0 and res.stdout.strip().isdigit() else 0


def lead_session_id() -> str | None:
    """The newest session with delegationDepth 0 under LOGS_DIR/dsh-sessions: the Lead's."""
    best: tuple[int, str] | None = None
    for path in (LOGS_DIR / "dsh-sessions").rglob("session.v4.jsonl*"):
        reader = ["zstd", "-dcq", str(path)] if path.suffix in (".zstd", ".zst") else ["cat", str(path)]
        with subprocess.Popen(reader, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as proc:
            first = proc.stdout.readline() if proc.stdout else b""
            proc.kill()
        try:
            header = json.loads(first)
        except json.JSONDecodeError:
            continue
        if header.get("type") == "session" and header.get("delegationDepth") == 0 and header.get("id"):
            key = (int(header.get("createdAt") or 0), header["id"])
            best = max(best, key) if best else key
    return best[1] if best else None


def resume_text(remaining_secs: int, incomplete: bool = False) -> str:
    """The message a resumed Lead session gets; `incomplete` when the last turn ended without completing."""
    why = ("your last turn ended before the task was done" if incomplete
           else "an interruption (an inference-service failure or a crash)")
    return (
        f"The harness process was restarted after {why}. Your conversation is intact, but every "
        "teammate you had has stopped, and work they "
        f"had not written to disk is lost; files and commits in {WORK_DIR} remain. Check the "
        "repository and your task list, start teammates again for unfinished work if that helps, and "
        f"continue the original task. About {remaining_secs // 60} minutes of the time limit remain; "
        "keep committing your work."
    )


def stderr_since(stderr_path: Path, offset: int) -> str:
    with open(stderr_path, "rb") as f:
        f.seek(offset)
        return f.read().decode("utf-8", errors="replace")


def at_start(text: str) -> str:
    """The part of an attempt's stderr `text` dsh wrote before the model's first reasoning."""
    return REASONING_HEADER.split(text, maxsplit=1)[0]


def closing_lines(text: str) -> list[str]:
    """The `dsh: ` lines an attempt's stderr `text` ends with: what dsh said as it ended the run.

    Read from the end, past blank lines, up to the first line that is not
    dsh's, so a line of the model's reasoning counts only when dsh wrote
    nothing after the reasoning and the reasoning itself ends with `dsh: `
    lines. A message dsh spreads over several lines hides its own first line
    here; such an ending is recorded as it would be without a code, and is not
    restarted.
    """
    found: list[str] = []
    for line in reversed(text.splitlines()):
        if not line.strip():
            continue
        if not line.startswith("dsh: ") or REASONING_HEADER.match(line):
            break
        found.append(line)
    return found[::-1]


def last_error_code(text: str) -> str | None:
    """The CODE of the last `dsh: CODE: ...` line among the closing lines of stderr `text`."""
    codes = [m.group(1) for line in closing_lines(text) if (m := re.match(r"dsh: ([A-Z][A-Z_]+):", line))]
    return codes[-1] if codes else None


def node_crashed(text: str) -> bool:
    """Whether stderr `text` ends the way Node ends an uncaught exception: a blank line, then its version, last."""
    lines = text.rstrip().splitlines()
    return len(lines) >= 2 and bool(NODE_CRASH.match(lines[-1])) and not lines[-2].strip()


def not_activated(text: str) -> str | None:
    """dsh's start-up warning that entries of the patch layer did not load, with the entries, or None."""
    found = NOT_ACTIVATED.search(at_start(text))
    return " | ".join(found.group(0).split("\n")).strip(" |") if found else None


def turn_incomplete(code: int, text: str) -> bool:
    """Whether an attempt that ended with exit `code` and stderr `text` ended a turn that did not complete.

    headless exits 1 for it, and its closing lines are only the reasons a turn
    did not complete (`INCOMPLETE_LINE`), or none. Any other closing `dsh: `
    line is a failure dsh reports without a code. The Lead's session must
    exist: without it no turn ran.
    """
    if code != 1 or last_error_code(text) is not None:
        return False
    lines = [line for line in closing_lines(text) if not line.startswith("dsh: warning:")]
    return all(INCOMPLETE_LINE.match(line) for line in lines) and lead_session_id() is not None


def restartable(code: int, text: str) -> str | None:
    """Why an attempt that ended with exit `code` and stderr `text` is worth another, or None.

    headless exits 1 both when dsh failed and when the last turn merely did not
    complete, so the exit code alone says nothing; only a named transient
    failure or a crash is restarted.
    """
    error = last_error_code(text)
    if error in RETRYABLE_CODES:
        return error
    if code in CRASH_EXITS:
        return f"killed by {CRASH_EXITS[code]}"
    if node_crashed(text):
        return "uncaught exception in Node"
    return None


def ending(code: int, text: str) -> str:
    """What to record for an attempt that is not restarted: the code dsh named, or its last closing line."""
    error = last_error_code(text)
    if error:
        return error
    lines = [line for line in closing_lines(text) if "warning" not in line]
    return lines[-1][len("dsh: "):] if lines else f"dsh exited {code} without a completed turn"


def run_attempt(args: list[str], remaining: int, out, err, stderr_path: Path, offset: int) -> tuple[int, str | None]:
    """One `dsh --profile headless` under `timeout`; its exit code, and the entries that did not activate, if any.

    When dsh reports entries that did not activate it is stopped with SIGINT
    (it flushes its session), as it would be at the time limit.
    """
    proc = subprocess.Popen(
        ["timeout", "--signal=INT", f"--kill-after={KILL_AFTER_SECS}", str(remaining),
         "dsh", "--profile", "headless", *args],
        cwd=str(CWD), stdout=out, stderr=err, env=dsh_env(),
    )
    started, missing = time.time(), None
    while True:
        try:
            return proc.wait(timeout=2), missing
        except subprocess.TimeoutExpired:
            pass
        if missing is None and time.time() - started <= ACTIVATION_SECS:
            missing = not_activated(stderr_since(stderr_path, offset))
            if missing:
                proc.send_signal(signal.SIGINT)


def run() -> int:
    try:
        cfg = load_config()
        problems = unsupported(cfg)
        if problems:
            raise ValueError("; ".join(problems))
        LOGS_DIR.mkdir(parents=True, exist_ok=True)
        shutil.copy(TASK_FILE, LOGS_DIR / "task.txt")
        states = apply_patches(write=True)
        (LOGS_DIR / "dsh-patches.txt").write_text(patch_report(states), encoding="utf-8")
        prepare_work()
        prepare_home(cfg)
    except Exception as e:  # noqa: BLE001 -- any setup failure ends the run with a record
        print(f"harness_automation: setup failed: {e}", file=sys.stderr)
        try:
            write_run_json({"status": "failed", "exit_code": 2, "error": f"setup: {e}"})
        except OSError as write_error:
            print(f"harness_automation: cannot write {RUN_JSON}: {write_error}", file=sys.stderr)
        return 2
    print(patch_report(states), end="")
    print(f"harness_automation: provider={cfg.provider} model={cfg.model} effort={cfg.effort} delegation={cfg.delegation}")
    shutil.copy(DSH_HOME / "cordis.patch.yml", LOGS_DIR / "cordis.patch.yml")
    shutil.copy(DSH_REVISION, LOGS_DIR / "dsh-revision")
    job = job_text(cfg)
    (LOGS_DIR / "job.txt").write_text(job + "\n", encoding="utf-8")

    stdout_path, stderr_path = LOGS_DIR / "dsh-stdout.log", LOGS_DIR / "dsh-stderr.log"
    stdout_path.write_bytes(b"")
    stderr_path.write_bytes(b"")
    start = time.time()
    deadline = start + cfg.time_limit
    attempts: list[dict] = []
    status, code, problem, incomplete, quick = "failed", 1, None, False, 0
    while True:
        remaining = int(deadline - time.time())
        # A later attempt resumes the Lead after a crash; the first resumes the
        # session a caller restored (DSH_RESUME_SESSION), with the job as its message.
        session = lead_session_id() if attempts else (cfg.resume_session or None)
        if session:
            args = ["--session-id", session, resume_text(remaining, incomplete) if attempts else job]
        else:
            args = [job]
        offset = stderr_path.stat().st_size
        with open(stdout_path, "ab") as out, open(stderr_path, "ab") as err:
            note = f"\n=== harness_automation: attempt {len(attempts) + 1}, " + (
                f"resuming {session}" if session else "new session") + f", {remaining}s left ===\n"
            out.write(note.encode()); err.write(note.encode()); out.flush(); err.flush()
            attempt_start = time.time()
            code, missing = run_attempt(args, remaining, out, err, stderr_path, offset)
        text = stderr_since(stderr_path, offset)
        missing = missing or not_activated(text)
        # 124 is timeout's own; 137 is its KILL after the grace period, but also
        # what any SIGKILL of dsh (the kernel's OOM killer) leaves. Only the
        # clock tells the time limit from a crash.
        timed_out = code in (124, 137) and time.time() - attempt_start >= remaining - 5
        retry = None if code == 0 or timed_out or missing or code in STOP_EXITS else restartable(code, text)
        incomplete = (retry is None and cfg.restart_incomplete and not timed_out and not missing
                      and turn_incomplete(code, text))
        if incomplete:
            retry = f"turn did not complete ({ending(code, text)})"
            quick = quick + 1 if time.time() - attempt_start < QUICK_INCOMPLETE_SECS else 0
        else:
            quick = 0
        if missing:
            status, problem = "failed", f"setup: {missing}"
        elif timed_out:
            status = "timeout"
        elif code == 0:
            status = "completed"
        elif code in STOP_EXITS:
            status, problem = "stopped", f"stopped by {STOP_EXITS[code]}"
        elif retry is None:
            status, problem = "failed", ending(code, text)
        else:
            # Not the time limit: the attempts failed, and the record says on what.
            pause = RESTART_DELAYS_SECS[min(len(attempts) + 1, len(RESTART_DELAYS_SECS)) - 1]
            if len(attempts) + 1 >= MAX_ATTEMPTS:
                status, problem = "failed", f"{retry}; gave up after {MAX_ATTEMPTS} attempts"
            elif quick >= MAX_QUICK_INCOMPLETE:
                status, problem = "failed", (f"{retry}; {quick} attempts in a row ended within "
                                             f"{QUICK_INCOMPLETE_SECS}s")
            elif deadline - time.time() - pause < MIN_ATTEMPT_SECS:
                status, problem = "failed", f"{retry}; too little of the time limit left for another attempt"
            else:
                status = "restart"
        attempts.append({"exit_code": code, "elapsed_seconds": int(time.time() - attempt_start),
                         "resumed_session": session, "error": problem or retry})
        print(f"harness_automation: attempt {len(attempts)} exit={code} {status} {problem or retry or ''}".rstrip())
        if status != "restart":
            break
        time.sleep(pause)

    elapsed = int(time.time() - start)
    record = {
        "status": status,
        "exit_code": code,
        **({"error": problem} if problem else {}),
        "elapsed_seconds": elapsed,
        "time_limit_seconds": cfg.time_limit,
        **(cfg.record_extra or {}),
        "commits": submission_commits(),
        "model": cfg.model,
        "delegation": cfg.delegation,
        "restarts": len(attempts) - 1,
        "attempts": attempts,
    }
    write_run_json(record)
    print(
        f"dsh finished: status={status} exit={code} elapsed={elapsed}s restarts={len(attempts) - 1} "
        f"commits={record['commits']}"
    )
    return 0


def check() -> int:
    """Validate the image and the settings; print the patch layer and the job. Writes nothing."""
    problems = []
    for tool in ("dsh", "node", "timeout", "zstd", "git"):
        if shutil.which(tool) is None:
            problems.append(f"{tool} not on PATH")
    revision = DSH_REVISION.read_text(encoding="utf-8").split()[0] if DSH_REVISION.is_file() else "missing"
    node = subprocess.run(["node", "-v"], capture_output=True, text=True).stdout.strip() if shutil.which("node") else "-"
    print(f"dsh revision: {revision}   node: {node}")
    states = apply_patches(write=False)
    print(patch_report(states), end="")
    problems += [f"patch {p.id} not applied in the image (run applies it)" for p, s in states if s == "needed"]
    try:
        cfg = load_config()
    except ValueError as e:
        problems.append(f"settings: {e}")
        cfg = None
    if cfg is not None:
        print(f"settings: provider={cfg.provider} model={cfg.model} effort={cfg.effort} "
              f"delegation={cfg.delegation} time_limit={cfg.time_limit}s key={cfg.api_key_env} (set)"
              + (" restart_incomplete=1" if cfg.restart_incomplete else ""))
        print("── cordis.patch.yml ──")
        problems += [f"settings: {p}" for p in unsupported(cfg)]
        print(patch_layer(cfg, DSH_HOME), end="")
        print("── layout ──")
        print(f"task={TASK_FILE} work={WORK_DIR} materials={MATERIALS_DIR} logs={LOGS_DIR} cwd={CWD}")
        print("── job ──")
        print(job_text(cfg))
    for p in problems:
        print(f"PROBLEM: {p}")
    # A patch the image lacks is applied by `run`; only a real problem fails the check.
    return 1 if any(not p.startswith("patch ") for p in problems) else 0


def main(argv: list[str]) -> int:
    command = argv[1] if len(argv) > 1 else "run"
    if command == "run":
        return run()
    if command == "check":
        return check()
    if command == "patch":
        states = apply_patches(write=True)
        print(patch_report(states), end="")
        return 0
    print(f"usage: {argv[0]} [run|check|patch]", file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
