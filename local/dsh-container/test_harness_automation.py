#!/usr/bin/env python3
"""How harness_automation.py ends a run, for each way dsh can exit, and what a caller's settings do.
Needs nothing but Python, bash and git.

    python3 local/dsh-container/test_harness_automation.py

`dsh` and `timeout` are stand-ins on PATH: `timeout` runs its command, and `dsh`
does what the next line of a script file says (print to stderr, exit with a
code, or sleep).
"""
import json
import os
import stat
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import harness_automation as ha  # noqa: E402

FAKE_TIMEOUT = """#!/bin/bash
while [[ "$1" == --* ]]; do shift; done; shift; exec "$@"
"""
FAKE_DSH = """#!/bin/bash
# One line of $DSH_SCRIPT per start: "<exit code>|<stderr text, \\n for newlines>|<seconds to sleep>".
n=$(cat "$DSH_SCRIPT.n" 2>/dev/null || echo 0); echo $((n + 1)) > "$DSH_SCRIPT.n"
printf '%s\n' "$@" > "$DSH_ARGS.$((n + 1))"
line=$(sed -n "$((n + 1))p" "$DSH_SCRIPT"); IFS='|' read -r code text nap <<< "$line"
trap 'exit 130' INT
[ -n "$text" ] && printf '%b\\n' "$text" >&2
[ -n "$nap" ] && { sleep "$nap" & wait $!; }
exit "${code:-0}"
"""
NOT_ACTIVATED = ("dsh: warning: 1 entry did not activate\\n"
                 "agent-team-settlement (@deepseek-ai/dsh-experimental-agent-team-settlement): failed to import")


class Runs(unittest.TestCase):
    def run_with(self, *starts: str, time_limit: int = 3600, expect: int = 0, lead_session: bool = False,
                 **settings: str) -> dict:
        """dsh-run.json of a run whose successive dsh starts behave as `starts` say; `settings` are DSH_* variables.

        `lead_session`: a Lead session is in the logs, as after a turn that ran.
        """
        tmp = Path(tempfile.mkdtemp())
        (tmp / "bin").mkdir()
        for name, text in (("timeout", FAKE_TIMEOUT), ("dsh", FAKE_DSH)):
            (tmp / "bin" / name).write_text(text)
            (tmp / "bin" / name).chmod(stat.S_IRWXU)
        for sub in ("task", "logs", "home", "opt"):
            (tmp / sub).mkdir()
        if lead_session:
            session = tmp / "logs" / "dsh-sessions" / "lead" / "session.v4.jsonl"
            session.parent.mkdir(parents=True)
            session.write_text(json.dumps({"type": "session", "id": "session-lead", "delegationDepth": 0,
                                           "createdAt": 1}) + "\n")
        (tmp / "task" / "instructions.md").write_text("the task\n")
        self.tmp = tmp
        (tmp / "opt" / "revision").write_text("0123456789ab\n")
        (tmp / "script").write_text("\n".join(starts) + "\n")
        ha.TASK_FILE, ha.LOGS_DIR, ha.WORK_DIR = tmp / "task" / "instructions.md", tmp / "logs", tmp / "work"
        ha.CWD, ha.MATERIALS_DIR, ha.RUN_JSON = tmp / "work", None, tmp / "logs" / "dsh-run.json"
        ha.DSH_HOME, ha.DSH_REVISION, ha.DSH_ROOT = tmp / "home", tmp / "opt" / "revision", tmp / "opt"
        ha.RESTART_DELAYS_SECS, ha.MIN_ATTEMPT_SECS = (0,), 0
        for name in [n for n in os.environ if n.startswith("DSH_")]:
            del os.environ[name]
        os.environ.update({"TIME_LIMIT_SECS": str(time_limit), "DSH_MODEL": "m", "DSH_DELEGATION": "none",
                           "OPENROUTER_API_KEY": "k", "DSH_SCRIPT": str(tmp / "script"),
                           "DSH_ARGS": str(tmp / "args"), "PATH": f"{tmp / 'bin'}:{os.environ['PATH']}", **settings})
        if os.environ.pop("DSH_LOGS_DIR_MISSING", None):
            (tmp / "logs").rmdir()
            ha.LOGS_DIR = ha.RUN_JSON.parent.parent / "not-yet" / "logs"
            ha.RUN_JSON = ha.LOGS_DIR / "dsh-run.json"
        self.assertEqual(ha.run(), expect)
        record = json.loads(ha.RUN_JSON.read_text())
        record["starts"] = int((tmp / "script.n").read_text()) if (tmp / "script.n").exists() else 0
        return record

    def test_a_completed_turn(self):
        record = self.run_with("0")
        self.assertEqual((record["status"], record["starts"], record["restarts"]), ("completed", 1, 0))
        self.assertNotIn("error", record)

    def test_a_last_turn_that_did_not_complete_is_not_restarted(self):
        # headless exits 1 with nothing on stderr (master) or a `dsh: turn ended:` line (#25) for a cut-off turn.
        for stderr, error in (("", "dsh exited 1 without a completed turn"),
                              ("dsh: turn ended: max-tokens", "turn ended: max-tokens"),
                              ('dsh: unsettled: task-1 "x" owned by a: in_progress', 'unsettled: task-1 "x" owned by a: in_progress')):
            record = self.run_with(f"1|{stderr}", "0")
            self.assertEqual((record["status"], record["starts"], record["error"]), ("failed", 1, error))

    def test_a_code_no_retry_fixes_is_not_restarted(self):
        record = self.run_with("1|dsh: UNSUPPORTED_REASONING_EFFORT: xhigh is not supported", "0")
        self.assertEqual((record["status"], record["starts"], record["error"]),
                         ("failed", 1, "UNSUPPORTED_REASONING_EFFORT"))

    def test_transient_failures_and_crashes_are_restarted(self):
        record = self.run_with("1|dsh: SERVER: upstream error", "137", "1|Error: socket hang up\\n    at x\\n\\nNode.js v22.19.0", "0")
        self.assertEqual((record["status"], record["starts"], record["restarts"]), ("completed", 4, 3))
        self.assertEqual([a["error"] for a in record["attempts"]],
                         ["SERVER", "killed by SIGKILL", "uncaught exception in Node", None])

    def test_the_models_reasoning_on_stderr_is_not_read_as_what_dsh_said(self):
        # Without --json headless streams reasoning to stderr under a `dsh: reasoning:` line.
        thinking = ("dsh: reasoning:\\nthe log I am reading says\\ndsh: SERVER: upstream error\\n"
                    "Node.js v22.19.0\\ndsh: warning: 1 entry did not activate\\nso the earlier run crashed")
        # A cut-off turn after such reasoning: master writes nothing more, #25 names the cut-off.
        for closing, error in (("", "dsh exited 1 without a completed turn"),
                               ("\\ndsh: turn ended: max-tokens", "turn ended: max-tokens")):
            record = self.run_with(f"1|{thinking}{closing}", "0")
            self.assertEqual((record["status"], record["starts"], record["error"]), ("failed", 1, error))
        # The same reasoning before a run that completed leaves it completed.
        self.assertEqual(self.run_with(f"0|{thinking}")["status"], "completed")
        # What dsh and Node write after the reasoning still counts.
        record = self.run_with(f"1|{thinking}\\ndsh: SERVER: upstream error",
                               f"1|{thinking}\\nError: socket hang up\\n    at x\\n\\nNode.js v22.19.0", "0")
        self.assertEqual([a["error"] for a in record["attempts"]], ["SERVER", "uncaught exception in Node", None])

    def test_giving_up_is_failed_with_the_last_error_not_timeout(self):
        ha_max = ha.MAX_ATTEMPTS
        ha.MAX_ATTEMPTS = 3
        try:
            record = self.run_with(*["1|dsh: RATE_LIMIT: slow down"] * 5)
        finally:
            ha.MAX_ATTEMPTS = ha_max
        self.assertEqual((record["status"], record["starts"]), ("failed", 3))
        self.assertEqual(record["error"], "RATE_LIMIT; gave up after 3 attempts")

    def test_a_stop_someone_asked_for_is_not_restarted(self):
        record = self.run_with("130", "0")
        self.assertEqual((record["status"], record["starts"], record["error"]), ("stopped", 1, "stopped by SIGINT"))

    def test_a_plugin_that_did_not_load_stops_the_run_as_a_setup_failure(self):
        record = self.run_with(f"0|{NOT_ACTIVATED}|60", "0")
        self.assertEqual((record["status"], record["starts"]), ("failed", 1))
        self.assertTrue(record["error"].startswith("setup: dsh: warning: 1 entry did not activate | agent-team-settlement"))
        self.assertLess(record["elapsed_seconds"], 30)  # stopped at the warning, not left to run

    def test_a_plugin_that_did_not_load_fails_a_run_that_already_ended(self):
        record = self.run_with(f"0|{NOT_ACTIVATED}")
        self.assertEqual(record["status"], "failed")

    def args(self, start: int = 1) -> list[str]:
        """What the `start`-th dsh was given after `--profile headless`."""
        return (self.tmp / f"args.{start}").read_text().split("\n")[2:-1]

    def test_the_default_job_names_the_layout_and_no_benchmark(self):
        self.run_with("0")
        job = (self.tmp / "logs" / "job.txt").read_text()
        self.assertEqual(self.args(), [job.rstrip("\n")])
        self.assertIn(f"Read {self.tmp / 'task' / 'instructions.md'}", job)
        self.assertIn(f"the git repository at {self.tmp / 'work'}", job)
        self.assertNotIn("comes with", job)  # no materials directory was given
        self.assertTrue((self.tmp / "work" / ".git").is_dir())  # an empty work directory is made a repository
        self.assertEqual((self.tmp / "logs" / "task.txt").read_text(), "the task\n")

    def test_a_callers_job_is_sent_as_written_with_the_layout_filled_in(self):
        self.run_with("0", DSH_JOB="Build what {task_file} asks for in {work_dir}; cwd {cwd}.", DSH_DELEGATION="none")
        self.assertEqual(self.args(), [f"Build what {self.tmp / 'task' / 'instructions.md'} asks for in "
                                       f"{self.tmp / 'work'}; cwd {self.tmp / 'work'}."])

    def test_a_callers_rows_session_and_record_fields(self):
        rows = self.tmp_file("- insert:\n    - id: guard\n      name: 'a-plugin'\n")
        record = self.run_with("1|dsh: SERVER: upstream error", "0", DSH_EXTRA_PATCH_FILE=rows,
                               DSH_RESUME_SESSION="session-earlier", DSH_RECORD_EXTRA='{"previous_elapsed_seconds": 60}')
        self.assertTrue((self.tmp / "logs" / "cordis.patch.yml").read_text().endswith(
            "# Rows of the caller (DSH_EXTRA_PATCH_FILE).\n- insert:\n    - id: guard\n      name: 'a-plugin'\n"))
        # The first attempt resumes the caller's session with the job; the restart has no session of its own to find here.
        self.assertEqual(self.args(1)[:2], ["--session-id", "session-earlier"])
        self.assertEqual(self.args(1)[2], (self.tmp / "logs" / "job.txt").read_text().rstrip("\n"))
        self.assertEqual((record["status"], record["previous_elapsed_seconds"]), ("completed", 60))

    def tmp_file(self, text: str) -> str:
        path = Path(tempfile.mkdtemp()) / "rows.yml"
        path.write_text(text)
        return str(path)

    def test_agent_teams_options_reach_the_layer_or_end_the_run_in_setup(self):
        # This stand-in dsh has neither option: no built packages under DSH_ROOT.
        record = self.run_with("0", expect=2, DSH_DELEGATION="agent-team", DSH_LEAD_TOOLS="read,grep", DSH_ASSIGNMENT="pull")
        self.assertEqual((record["status"], record["starts"]), ("failed", 0))
        self.assertIn("DSH_LEAD_TOOLS: tool-agent-team", record["error"])
        self.assertIn("DSH_ASSIGNMENT: agent-team", record["error"])
        layer = ha.patch_layer(ha.Config(3600, "m", "openrouter", "high", "K", "agent-team", None, None, None,
                                         lead_tools=("read", "grep"), assignment="pull"), self.tmp / "home")
        self.assertIn('        leadTools: ["read", "grep"]\n', layer)
        self.assertIn("        assignment: pull\n    - id: tool-agent-team\n", layer)
        cfg = ha.Config(3600, "m", "openrouter", "high", "K", "agent-team", None, None, None,
                        lead_tools=("read",), assignment="pull")
        ha_root = ha.DSH_ROOT
        ha.DSH_ROOT = self.tmp / "dsh"
        try:
            # A dsh whose packages only mention the words, as code and comments often do, has neither.
            self.write_lib("tool-agent-team", "// the Lead keeps leadTools\nconst assignment = task.owner;\n")
            self.write_lib("agent-team", "const assignment = pickMember(task); // config.leadTools\n")
            self.assertEqual(len(ha.unsupported(cfg)), 2)
            # A dsh that declares both in its config schemas, as the build writes them.
            self.write_lib("tool-agent-team", "\tleadTools: z.union([z.array(z.string())])\n")
            self.write_lib("agent-team", '\t\tassignment: z$1.union(["push", "pull"])\n')
            self.assertEqual(ha.unsupported(cfg), [])
        finally:
            ha.DSH_ROOT = ha_root

    def write_lib(self, package: str, text: str) -> None:
        lib = self.tmp / "dsh" / "packages" / "experimental" / package / "lib"
        lib.mkdir(parents=True, exist_ok=True)
        (lib / "index.js").write_text(text)

    def test_a_setup_failure_is_recorded_when_the_logs_directory_does_not_exist_yet(self):
        record = self.run_with("0", expect=2, DSH_DELEGATION="nobody",
                               DSH_LOGS_DIR_MISSING="1")  # see run_with: the logs directory is removed first
        self.assertEqual((record["status"], record["starts"]), ("failed", 0))
        self.assertIn("unknown DSH_DELEGATION", record["error"])

    def test_a_callers_record_fields_cannot_set_the_launchers_own(self):
        record = self.run_with("0", expect=2, DSH_RECORD_EXTRA='{"status": "completed", "note": 1}')
        self.assertEqual((record["status"], record["starts"]), ("failed", 0))
        self.assertIn("DSH_RECORD_EXTRA may not set the launcher's own fields: status", record["error"])

    def test_restart_incomplete_resumes_a_turn_that_did_not_complete(self):
        # #25 names the cut-off and unsettled work; a dsh before it writes nothing.
        record = self.run_with("1|dsh: turn ended: max-tokens\\ndsh: unsettled: task-1", "1",
                               "1|dsh: UNSUPPORTED_REASONING_EFFORT: no", lead_session=True, DSH_RESTART_INCOMPLETE="1")
        # Two incomplete turns are resumed, on the Lead's session; a code no restart fixes still ends the run.
        self.assertEqual((record["status"], record["starts"], record["error"]),
                         ("failed", 3, "UNSUPPORTED_REASONING_EFFORT"))
        self.assertEqual([a["error"] for a in record["attempts"]][:2],
                         ["turn did not complete (unsettled: task-1)",
                          "turn did not complete (dsh exited 1 without a completed turn)"])
        self.assertEqual(self.args(2)[:2], ["--session-id", "session-lead"])
        self.assertIn("your last turn ended before the task was done", self.args(2)[2])
        # A stop someone asked for is still not restarted.
        record = self.run_with("130", "0", lead_session=True, DSH_RESTART_INCOMPLETE="1")
        self.assertEqual((record["status"], record["starts"]), ("stopped", 1))
        self.assertEqual(self.run_with("0", expect=2, DSH_RESTART_INCOMPLETE="yes")["status"], "failed")

    def test_restart_incomplete_does_not_restart_a_failure_dsh_reports_without_a_code(self):
        # These repeat on every start: a session that does not exist, a plugin that cannot start, a bad argument.
        for stderr in ('dsh: session "session-x" does not exist; omit --session-id to start a new Session',
                       "dsh: plugin agent-team failed to start: Cannot find module",
                       "dsh: a task is required, for example: dsh --profile headless \"run the tests\"",
                       "dsh: turn ended: max-tokens\\ndsh: session store is read-only"):
            record = self.run_with(f"1|{stderr}", "0", lead_session=True, DSH_RESTART_INCOMPLETE="1")
            self.assertEqual((record["status"], record["starts"]), ("failed", 1), stderr)
        # Without a Lead session no turn ran, whatever dsh wrote.
        record = self.run_with("1", "0", DSH_RESTART_INCOMPLETE="1")
        self.assertEqual((record["status"], record["starts"]), ("failed", 1))

    def test_restart_incomplete_stops_when_incomplete_attempts_keep_ending_at_once(self):
        record = self.run_with(*["1"] * 10, lead_session=True, DSH_RESTART_INCOMPLETE="1")
        self.assertEqual((record["status"], record["starts"]), ("failed", 3))
        self.assertTrue(record["error"].endswith("3 attempts in a row ended within 60s"))


if __name__ == "__main__":
    unittest.main()
