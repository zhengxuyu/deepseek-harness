#!/usr/bin/env python3
"""How harness_automation.py ends a run, for each way dsh can exit. Needs nothing but Python and bash.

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
line=$(sed -n "$((n + 1))p" "$DSH_SCRIPT"); IFS='|' read -r code text nap <<< "$line"
trap 'exit 130' INT
[ -n "$text" ] && printf '%b\\n' "$text" >&2
[ -n "$nap" ] && { sleep "$nap" & wait $!; }
exit "${code:-0}"
"""
NOT_ACTIVATED = ("dsh: warning: 1 entry did not activate\\n"
                 "agent-team-settlement (@deepseek-ai/dsh-experimental-agent-team-settlement): failed to import")


class Runs(unittest.TestCase):
    def run_with(self, *starts: str, time_limit: int = 3600) -> dict:
        """dsh-run.json of a run whose successive dsh starts behave as `starts` say."""
        tmp = Path(tempfile.mkdtemp())
        (tmp / "bin").mkdir()
        for name, text in (("timeout", FAKE_TIMEOUT), ("dsh", FAKE_DSH)):
            (tmp / "bin" / name).write_text(text)
            (tmp / "bin" / name).chmod(stat.S_IRWXU)
        for sub in ("agent", "logs", "submission", "home", "opt"):
            (tmp / sub).mkdir()
        (tmp / "agent" / "full_instructions.txt").write_text("the task\n")
        (tmp / "opt" / "revision").write_text("0123456789ab\n")
        (tmp / "script").write_text("\n".join(starts) + "\n")
        ha.AGENT_DIR, ha.LOGS_DIR, ha.SUBMISSION_DIR = tmp / "agent", tmp / "logs", tmp / "submission"
        ha.INSTRUCTIONS, ha.RUN_JSON = tmp / "agent" / "full_instructions.txt", tmp / "logs" / "dsh-run.json"
        ha.DSH_HOME, ha.DSH_REVISION, ha.DSH_ROOT = tmp / "home", tmp / "opt" / "revision", tmp / "opt"
        ha.RESTART_DELAYS_SECS, ha.MIN_ATTEMPT_SECS = (0,), 0
        os.environ.update({"TIME_LIMIT_SECS": str(time_limit), "DSH_MODEL": "m", "DSH_DELEGATION": "none",
                           "OPENROUTER_API_KEY": "k", "DSH_SCRIPT": str(tmp / "script"),
                           "PATH": f"{tmp / 'bin'}:{os.environ['PATH']}"})
        real_run = ha.subprocess.Popen
        ha.subprocess.Popen = lambda args, **kw: real_run(args, **{**kw, "cwd": str(tmp)})
        try:
            self.assertEqual(ha.run(), 0)
        finally:
            ha.subprocess.Popen = real_run
        record = json.loads(ha.RUN_JSON.read_text())
        record["starts"] = int((tmp / "script.n").read_text())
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


if __name__ == "__main__":
    unittest.main()
