import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest


REPO = Path(__file__).resolve().parents[2]
FIXTURE = REPO / "tests/fixtures/agent-task-harness-2.2.2/2_tools/harness.py"
ADAPTER = REPO / "runners/agent-task-harness-2.2.2/2_tools/runner_adapter.py"


class AdapterTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="orch-harness-")
        self.addCleanup(temp.cleanup)
        self.workspace = Path(temp.name) / "含 空格"
        tools = self.workspace / "2_tools"
        tools.mkdir(parents=True)
        self.script = tools / ADAPTER.name
        shutil.copy2(FIXTURE, tools / FIXTURE.name)
        shutil.copy2(ADAPTER, self.script)
        self.serial = 0
        self.token = None
        self.last = None

    def run_request(self, command, request, *, succeeds=True):
        proc = subprocess.run(
            [sys.executable, str(self.script), command], cwd=self.workspace,
            input=json.dumps(request, ensure_ascii=False) + "\n", encoding="utf-8",
            capture_output=True, timeout=30, check=False,
            env={**os.environ, "PYTHONUTF8": "0", "PYTHONIOENCODING": "cp1252"},
        )
        if not succeeds:
            self.assertNotEqual(proc.returncode, 0)
            self.assertEqual(proc.stdout, "")
            return proc.stderr
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(len(proc.stdout.splitlines()), 1)
        return json.loads(proc.stdout)

    def dispatch(self, command, *, succeeds=True, **fields):
        self.serial += 1
        request = {
            "ticketId": "ticket", "operationId": f"op-{self.serial}",
            "workspace": str(self.workspace), "mandate": None, **fields,
        }
        if command != "start":
            request.setdefault("opaqueToken", self.token)
        result = self.run_request(command, request, succeeds=succeeds)
        if succeeds and command != "checkpoint":
            self.token = result["opaqueToken"]
            self.last = (command, request)
        return result

    def write(self, relative, text):
        path = self.workspace / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("w", encoding="utf-8", newline="\n") as stream:
            stream.write(text)
        return path

    def snapshot(self, token):
        return self.dispatch("checkpoint", opaqueToken=token)["checkpoint"]

    def role(self, role, model, *, succeeds=True, **output):
        return self.dispatch("step", succeeds=succeeds, roleResult={
            "role": role, "model": model, "output": {"summary": "已完成核对", **output},
        })

    def start(self):
        return self.dispatch("start", prompt="实现中文交付。\n## Input 123\n仍属于当前输入。")

    def test_generated_requirements_skip_ids_mentioned_in_prior_text(self):
        original = "已处理至：Input 000\n- [R1][ACTIVE] 保留字面标记 `[R2]`。\n"
        self.write("1_input/processed.md", original)
        self.start()
        reviewer = self.until_reviewer()["input"]
        requirement_id = list(reviewer["requirements"])[-1]
        content = (self.workspace / reviewer["inputPath"]).read_text(encoding="utf-8")
        row = next(row for row in content.splitlines() if row.startswith(f"- [{requirement_id}][ACTIVE]"))
        sha = hashlib.sha256(row.encode("utf-8")).hexdigest()
        index = (self.workspace / reviewer["evidenceIndexPath"]).read_text(encoding="utf-8")
        self.assertIn(f"requirement_id：{requirement_id}\n- requirement_sha：{sha}\n", index)
        self.assertEqual(requirement_id, "R3")
        self.assertIn(original.splitlines()[1], content)

    def test_existing_requirement_marker_cannot_bind_to_a_previous_row(self):
        original = "已处理至：Input 000\n- [R1][ACTIVE] 保留字面标记 `[R2]`。\n"
        original += "- [R2][ACTIVE] 独立要求。\n"
        processed = self.write("1_input/processed.md", original)
        self.start()
        error = self.dispatch("step", succeeds=False)
        self.assertIn("R2 is referenced before its requirement row", error)
        self.assertEqual(processed.read_text(encoding="utf-8"), original)
        self.assertFalse((self.workspace / "3_runs/round_001").exists())

    def until_reviewer(self, check_verdict="PASS"):
        gate = self.dispatch("step")
        self.assertEqual(gate["role"], "gate")
        work = self.role("gate", "builder", verdict="ADMIT")
        self.assertEqual(work["role"], "work")
        self.write(work["input"]["artifactDir"] + "/成果.txt", "成果\n")
        check = self.role("work", "builder")
        self.assertEqual(check["role"], "check")
        log = check["input"]["evidenceDir"] + "/验证.log"
        self.write(log, "验证日志\n")
        entries = [{"requirement": key, "output": log, "command": "核对成果",
                    "outcome": "passed" if check_verdict == "PASS" else "failed"}
                   for key in check["input"]["requirements"]]
        reviewer = self.role("check", "checker", verdict=check_verdict, evidence=entries)
        self.assertEqual(reviewer["role"], "reviewer")
        return reviewer

    def until_approval(self):
        self.until_reviewer()
        result = self.role("reviewer", "auditor", verdict="PASS")
        self.assertEqual(result["opaqueToken"]["stage"], "REVIEW")
        result = self.dispatch("step")
        self.assertEqual(result["status"], "awaiting_human")
        return result

    def test_utf8_replay_release_and_old_checkpoints(self):
        self.assertEqual(self.run_request("probe", {}), {"spiVersion": "1.0", "harnessVersion": "2.2.2"})
        started = self.start()
        start_call = self.last
        waiting = self.until_approval()
        approve = self.dispatch("decide", decision={"action": "approve", "feedback": "验收通过"})
        release = self.workspace / approve["output"]["release"]
        self.assertEqual(release.name, "release_001")
        self.assertEqual((release / "artifact/成果.txt").read_text(encoding="utf-8"), "成果\n")
        self.assertEqual(self.run_request(*self.last), approve)
        self.assertEqual(self.run_request(*start_call), started)
        self.assertEqual([path.name for path in release.parent.iterdir()], ["release_001"])
        self.assertEqual(self.snapshot(started["opaqueToken"])["stage"], "INPUT_PROCESSING")
        snapshot = self.snapshot(waiting["opaqueToken"])
        self.assertIn("自动检查：PASS", snapshot["reviewText"])
        tree_sha = snapshot["acceptance"]["artifactTreeSha"]
        self.assertRegex(tree_sha, r"^[a-f0-9]{64}$")
        check = (self.workspace / snapshot["acceptance"]["checkPath"]).read_text(encoding="utf-8")
        self.assertIn(f"artifact_tree_sha：{tree_sha}", check)
        raw = (self.workspace / "1_input/raw.md").read_text(encoding="utf-8")
        self.assertEqual(raw.count("## Input 001"), 1)
        self.assertNotIn("\n## Input 123", raw)
        claimed = list((self.workspace / "4_review/history").glob("*/decision.claimed.md"))
        self.assertIn("反馈：验收通过", claimed[0].read_text(encoding="utf-8"))

    def test_reject_adds_input_then_followup_supersedes_pending_review(self):
        self.start()
        first = self.until_approval()
        reject = self.dispatch("decide", decision={"action": "reject", "feedback": "请再加中文说明"})
        self.assertEqual(reject["output"]["outcome"], "REJECTED")
        self.assertEqual(self.run_request(*self.last), reject)
        second = self.until_approval()
        self.assertEqual(second["opaqueToken"]["round"], "round_002")
        followup = self.dispatch("followup", prompt="追加明确要求")
        self.assertEqual(self.run_request(*self.last), followup)
        self.assertEqual(followup["output"]["revision"], "Input 003")
        self.assertEqual(self.dispatch("step")["opaqueToken"]["round"], "round_003")
        raw = (self.workspace / "1_input/raw.md").read_text(encoding="utf-8")
        self.assertEqual(raw.count("请再加中文说明"), 1)
        history = self.workspace / "4_review/history"
        self.assertIn("REJECTED", (history / first["output"]["review"]["review_id"] / "outcome.md").read_text(encoding="utf-8"))
        self.assertIn("STALE", (history / second["output"]["review"]["review_id"] / "outcome.md").read_text(encoding="utf-8"))
        self.assertFalse((self.workspace / "5_release").exists())

    def test_reviewer_cannot_use_the_work_model(self):
        self.start()
        self.until_reviewer()
        error = self.role("reviewer", "builder", verdict="PASS", succeeds=False)
        self.assertIn("different model", error)
        self.assertEqual(self.snapshot(self.token)["stage"], "REVIEWER")

    def test_reviewer_cannot_accept_a_changed_check_draft(self):
        self.start()
        reviewer = self.until_reviewer()
        draft_path = reviewer["input"]["checkPath"]
        draft = json.loads((self.workspace / draft_path).read_text(encoding="utf-8"))
        draft["summary"] = "另一版检查结论"
        self.write(draft_path, json.dumps(draft, ensure_ascii=False, indent=2) + "\n")
        error = self.role("reviewer", "auditor", verdict="PASS", succeeds=False)
        self.assertIn("Check draft changed", error)
        self.assertEqual(self.snapshot(self.token)["stage"], "REVIEWER")
        self.assertFalse((self.workspace / "3_runs/round_001/check.md").exists())

    def test_gate_block_can_be_rejected_and_processed(self):
        self.start()
        self.dispatch("step")
        self.assertEqual(self.role("gate", "builder", verdict="BLOCKED")["output"]["stage"], "REVIEW")
        self.assertEqual(self.dispatch("step")["output"]["allowedDecisions"], ["reject"])
        rejected = self.dispatch("decide", decision={"action": "reject", "feedback": "解除阻塞"})
        self.assertEqual(rejected["output"]["outcome"], "REJECTED")
        self.assertEqual(self.dispatch("step")["opaqueToken"]["round"], "round_002")

    def test_checkpoint_unchanged_by_tampered_evidence(self):
        self.start()
        waiting = self.until_approval()
        self.write("3_runs/round_001/evidence/验证.log", "篡改\n")
        error = self.dispatch("decide", decision={"action": "approve"}, succeeds=False)
        self.assertIn("harness evidence", error)
        self.assertFalse((self.workspace / "5_release").exists())
        self.assertEqual(self.snapshot(waiting["opaqueToken"]), waiting["output"])

    @unittest.skipIf(os.name == "nt", "Windows rejects newlines in filenames")
    def test_seal_rejects_an_artifact_filename_with_a_line_break(self):
        self.start()
        self.dispatch("step")
        work = self.role("gate", "builder", verdict="ADMIT")
        self.write(work["input"]["artifactDir"] + "/summary\npart.txt", "deliverable")
        error = self.role("work", "builder", succeeds=False)
        self.assertIn("Artifact path contains a line break", error)

    def test_approval_rejects_edits_to_the_reviewed_raw_input(self):
        self.start()
        waiting = self.until_approval()
        raw = self.workspace / "1_input/raw.md"
        self.write("1_input/raw.md", raw.read_text(encoding="utf-8").replace("实现中文交付", "删掉原定交付"))
        error = self.dispatch("decide", decision={"action": "approve"}, succeeds=False)
        self.assertIn("Raw input changed since the gate", error)
        self.assertFalse((self.workspace / "5_release").exists())
        self.assertEqual(self.snapshot(waiting["opaqueToken"]), waiting["output"])

    def test_approval_rejects_new_processed_requirements_without_a_new_revision(self):
        self.start()
        waiting = self.until_approval()
        processed = self.workspace / "1_input/processed.md"
        original = processed.read_bytes()
        changed = original + b"- [R2][ACTIVE] A new requirement absent from the reviewed artifact.\n"
        processed.write_bytes(changed)
        error = self.dispatch("decide", decision={"action": "approve"}, succeeds=False)
        self.assertIn("Processed input changed since the round was frozen", error)
        self.assertEqual(processed.read_bytes(), changed)
        self.assertFalse((self.workspace / "5_release").exists())
        self.assertEqual(self.snapshot(waiting["opaqueToken"]), waiting["output"])

    def test_approval_rejects_edits_to_the_reviewed_work_report(self):
        self.start()
        waiting = self.until_approval()
        report = "3_runs/round_001/work.md"
        original = (self.workspace / report).read_text(encoding="utf-8")
        self.write(report, original + "\n另一版工作说明\n")
        error = self.dispatch("decide", decision={"action": "approve"}, succeeds=False)
        self.assertIn("Frozen round file changed: work.md", error)
        self.assertFalse((self.workspace / "5_release").exists())
        self.assertEqual(self.snapshot(waiting["opaqueToken"]), waiting["output"])

    def test_approval_rejects_a_changed_artifact_directory_layout(self):
        self.start()
        waiting = self.until_approval()
        (self.workspace / "3_runs/round_001/artifact/new-empty-dir").mkdir()
        error = self.dispatch("decide", decision={"action": "approve"}, succeeds=False)
        self.assertIn("Sealed artifact layout or mode changed", error)
        self.assertFalse((self.workspace / "5_release").exists())
        self.assertEqual(self.snapshot(waiting["opaqueToken"]), waiting["output"])

    @unittest.skipIf(os.name == "nt", "POSIX file modes do not apply to Windows")
    def test_approval_rejects_a_changed_artifact_file_mode(self):
        self.start()
        waiting = self.until_approval()
        (self.workspace / "3_runs/round_001/artifact/成果.txt").chmod(0o755)
        error = self.dispatch("decide", decision={"action": "approve"}, succeeds=False)
        self.assertIn("Sealed artifact layout or mode changed", error)
        self.assertFalse((self.workspace / "5_release").exists())
        self.assertEqual(self.snapshot(waiting["opaqueToken"]), waiting["output"])

    def test_approval_preserves_an_existing_release_staging_directory(self):
        self.start()
        waiting = self.until_approval()
        existing = "5_release/release_001.tmp/keep.txt"
        self.write(existing, "已有的临时文件\n")
        error = self.dispatch("decide", decision={"action": "approve"}, succeeds=False)
        self.assertIn("Native release path is already occupied", error)
        self.assertEqual((self.workspace / existing).read_text(encoding="utf-8"), "已有的临时文件\n")
        self.assertFalse((self.workspace / "5_release/release_001").exists())
        self.assertEqual(self.snapshot(waiting["opaqueToken"]), waiting["output"])

    def test_approval_rejects_a_linked_release_directory(self):
        outside = self.workspace.parent / "outside-release"
        outside.mkdir()
        try:
            (self.workspace / "5_release").symlink_to(outside, target_is_directory=True)
        except OSError as error:
            if isinstance(error, PermissionError) or getattr(error, "winerror", 0) == 1314:
                self.skipTest("Host does not permit directory links")
            raise
        self.start()
        waiting = self.until_approval()
        error = self.dispatch("decide", decision={"action": "approve"}, succeeds=False)
        self.assertIn("Native release path contains a link", error)
        self.assertEqual(list(outside.iterdir()), [])
        self.assertEqual(self.snapshot(waiting["opaqueToken"]), waiting["output"])

    def test_approval_rejects_a_release_copy_with_different_contents_or_layout(self):
        self.start()
        waiting = self.until_approval()
        request = {
            "ticketId": "ticket", "operationId": "verify-release-copy", "workspace": str(self.workspace),
            "mandate": None, "opaqueToken": self.token, "decision": {"action": "approve"},
        }
        inject_changed_copy = """
import os
from pathlib import Path
import runpy
import sys

replace = os.replace
change = sys.argv.pop(1)

def change_staged_copy(source, target):
    source = Path(source)
    if source.name == 'release_001.tmp':
        if change == 'contents':
            (source / 'artifact' / 'unreviewed.txt').write_bytes(b'unreviewed')
        else:
            (source / 'artifact' / 'unreviewed-dir').mkdir()
    return replace(source, target)

os.replace = change_staged_copy
sys.argv = sys.argv[1:]
runpy.run_path(sys.argv[0], run_name='__main__')
"""
        for change, diagnostic in (
            ("contents", "Native release differs from the sealed artifact"),
            ("layout", "Native release layout or mode differs from the sealed artifact"),
        ):
            with self.subTest(change=change):
                proc = subprocess.run(
                    [sys.executable, "-X", "utf8", "-c", inject_changed_copy, change, str(self.script), "decide"],
                    cwd=self.workspace, input=json.dumps(request, ensure_ascii=False), encoding="utf-8",
                    capture_output=True, timeout=30, check=False,
                )
                self.assertNotEqual(proc.returncode, 0)
                self.assertIn(diagnostic, proc.stderr)
                self.assertEqual(list((self.workspace / "5_release").iterdir()), [])
                self.assertEqual(self.snapshot(waiting["opaqueToken"]), waiting["output"])
        self.assertEqual(self.run_request("decide", request)["output"]["release"], "5_release/release_001")

    def test_gate_rejects_raw_input_edits_after_the_round_snapshot(self):
        self.start()
        gate = self.dispatch("step")
        self.assertEqual(gate["role"], "gate")
        raw = self.workspace / "1_input/raw.md"
        self.write("1_input/raw.md", raw.read_text(encoding="utf-8").replace("实现中文交付", "删掉原定交付"))
        error = self.role("gate", "builder", verdict="ADMIT", succeeds=False)
        self.assertIn("Raw input changed since the round was created", error)
        self.assertEqual(self.snapshot(gate["opaqueToken"]), gate["output"])

    def test_input_processing_rejects_edits_after_accepting_the_message(self):
        accepted = self.start()
        raw = self.workspace / "1_input/raw.md"
        self.write("1_input/raw.md", raw.read_text(encoding="utf-8").replace("实现中文交付", "删掉原定交付"))
        error = self.dispatch("step", succeeds=False)
        self.assertIn("Raw input changed after accepting the message", error)
        self.assertFalse((self.workspace / "1_input/processed.md").exists())
        self.assertEqual(self.snapshot(accepted["opaqueToken"]), accepted["output"])

    def test_input_processing_rejects_a_cursor_advanced_without_requirements(self):
        started = self.start()
        self.write("1_input/processed.md", "已处理至：Input 001\n")
        error = self.dispatch("step", succeeds=False)
        self.assertIn("Processed input changed after accepting the message", error)
        self.assertFalse((self.workspace / "3_runs").exists())
        self.assertEqual(self.snapshot(started["opaqueToken"]), started["output"])

    def test_business_rework_rejects_changed_requirements_without_a_new_revision(self):
        self.start()
        reviewer = self.until_reviewer(check_verdict="FAIL")
        rework = self.role("reviewer", "auditor", verdict="PASS")
        self.assertEqual(rework["opaqueToken"]["stage"], "REWORK")
        relative = "1_input/processed.md"
        original = (self.workspace / relative).read_text(encoding="utf-8")
        self.write(relative, original.replace("实现中文交付", "换掉已核对的需求"))
        error = self.dispatch("step", succeeds=False)
        self.assertIn("Processed input changed before creating the round", error)
        self.assertFalse((self.workspace / "3_runs/round_002").exists())
        self.write(relative, original)
        gate = self.dispatch("step", operationId=f"op-{self.serial}")
        self.assertEqual(gate["input"]["requirements"], reviewer["input"]["requirements"])

    def test_advancing_an_open_ticket_rejects_a_changed_native_harness(self):
        started = self.start()
        native = self.workspace / "2_tools/harness.py"
        original = native.read_bytes()
        native.write_bytes(original + b"\n# Harness changed during ticket\n")
        error = self.dispatch("step", succeeds=False)
        self.assertIn("Native Harness changed during the ticket", error)
        self.assertFalse((self.workspace / "3_runs").exists())
        self.assertEqual(self.snapshot(started["opaqueToken"]), started["output"])
        native.write_bytes(original)
        self.assertEqual(self.dispatch("step", operationId=f"op-{self.serial - 1}")["role"], "gate")

    def test_start_preserves_the_previous_raw_section_exactly(self):
        previous = "# 原始输入\n\n## Input 001\n\n> 已记录的需求\n"
        raw = self.write("1_input/raw.md", previous)
        started = self.dispatch("start", prompt="下一条需求")
        self.assertEqual(started["output"]["revision"], "Input 002")
        self.assertEqual(raw.read_bytes().split(b"## Input 002\n", 1)[0], previous.encode("utf-8"))

    def test_replayed_input_append_refuses_changes_before_its_receipt(self):
        raw = self.write("1_input/raw.md", "# Input\n\n## Input 001\n\n> prior requirement\n")
        processed = self.write("1_input/processed.md", "已处理至：Input 001\n- [R1][ACTIVE] prior requirement\n")
        request = {"ticketId": "ticket", "operationId": "interrupted-start", "workspace": str(self.workspace),
                   "mandate": None, "prompt": "next requirement"}
        self.interrupt_input_append("start", request)
        appended = raw.read_bytes()
        self.assertIn(b"## Input 002\n\n> next requirement\n", appended)
        for file, message in ((raw, "Raw input changed"), (processed, "Processed input changed")):
            with self.subTest(file=file.name):
                original = file.read_bytes()
                edited = original.replace(b"prior requirement", b"edited requirement")
                file.write_bytes(edited)
                self.assertIn(message, self.run_request("start", request, succeeds=False))
                self.assertEqual(file.read_bytes(), edited)
                file.write_bytes(original)
        accepted = self.run_request("start", request)
        self.assertEqual(accepted["output"]["revision"], "Input 002")
        self.assertEqual(raw.read_bytes(), appended)
        self.assertEqual(self.run_request("start", request), accepted)

    def test_replayed_followup_preserves_raw_input_changed_after_the_append(self):
        self.start()
        review = self.until_approval()
        raw = self.workspace / "1_input/raw.md"
        request = {"ticketId": "ticket", "operationId": "interrupted-followup", "workspace": str(self.workspace),
                   "opaqueToken": self.token, "mandate": None, "prompt": "next requirement"}
        self.interrupt_input_append("followup", request)
        appended = raw.read_bytes()
        edited = appended.replace(b"next requirement", b"edited requirement")
        raw.write_bytes(edited)
        self.assertIn("Raw input changed", self.run_request("followup", request, succeeds=False))
        self.assertEqual(raw.read_bytes(), edited)
        self.assertEqual(self.snapshot(self.token), review["output"])
        raw.write_bytes(appended)
        accepted = self.run_request("followup", request)
        self.assertEqual(accepted["output"]["revision"], "Input 002")
        self.assertEqual(raw.read_bytes(), appended)

    def interrupt_input_append(self, command, request):
        inject_interruption = """
import json
import runpy
import sys

sys.stdin.reconfigure(encoding='utf-8')
adapter = runpy.run_path(sys.argv[1])['Adapter']
adapter.emit_input = lambda *args, **kwargs: sys.exit(17)
adapter(json.load(sys.stdin)).invoke(sys.argv[2])
"""
        proc = subprocess.run(
            [sys.executable, "-c", inject_interruption, str(self.script), command], cwd=self.workspace,
            input=json.dumps(request, ensure_ascii=False), encoding="utf-8",
            capture_output=True, timeout=30, check=False,
        )
        self.assertEqual(proc.returncode, 17, proc.stderr)

    def test_reused_requirement_id_stops_before_the_processed_cursor_advances(self):
        processed = self.write("1_input/processed.md", "# Project\n\n已处理至：Input 000\n"
                               "- [R7][ACTIVE] Preserve this requirement.\n"
                               "- [R7][ACTIVE] A separate requirement needs its own evidence.\n")
        original = processed.read_bytes()
        self.start()
        error = self.dispatch("step", succeeds=False)
        self.assertIn("Duplicate requirement ID: R7", error)
        self.assertEqual(processed.read_bytes(), original)
        self.assertFalse((self.workspace / "3_runs").exists())

    def test_reference_template_examples_are_not_requirements(self):
        self.write("1_input/raw.md", "# 原始输入\n\n（尚无输入。）\n")
        self.write("1_input/processed.md",
                   "# 项目：模板\n\n已处理至：Input 000\n\n## 明确要求\n"
                   "<!-- 示例：- [R1][ACTIVE] 占位示例 -->\n"
                   "<!--\n- [R20][ACTIVE] 多行占位示例\n-->\n")
        self.write("4_review/decision.md", "review_id：NONE\n决策：PENDING\n")
        literal = "<!-- 保留字面的注释语法 -->"
        self.dispatch("start", prompt=f"实现中文交付。\n仍属于当前输入：{literal}")
        gate = self.dispatch("step")
        self.assertEqual(list(gate["input"]["requirements"]), ["R1"])
        self.assertNotIn("占位示例", gate["input"]["requirements"]["R1"])
        self.assertIn("仍属于当前输入", gate["input"]["requirements"]["R1"])
        self.role("gate", "builder", verdict="BLOCKED")
        self.dispatch("step")
        self.dispatch("followup", prompt="继续追加说明")
        following = self.dispatch("step")["input"]["requirements"]
        self.assertEqual(list(following), ["R1", "R2"])
        self.assertEqual(following["R1"], gate["input"]["requirements"]["R1"])
        self.assertIn(literal, following["R1"])

    def test_gate_can_read_the_exact_multiline_request(self):
        prompt = "按原样交付以下 YAML。\nsettings:\n  enabled: true\n  label: 中文"
        self.dispatch("start", prompt=prompt)
        gate = self.dispatch("step")
        self.assertEqual(gate["input"]["revision"], "Input 001")
        raw = (self.workspace / gate["input"]["rawInputPath"]).read_text(encoding="utf-8")
        self.assertIn("## Input 001\n\n" + "\n".join("> " + line for line in prompt.splitlines()), raw)

    def interrupt_step(self, request, before="ask"):
        interrupt = """
import json
import runpy
import sys

sys.stdin.reconfigure(encoding='utf-8')
adapter = runpy.run_path(sys.argv[1])['Adapter']
setattr(adapter, sys.argv[2], lambda *args, **kwargs: sys.exit(17))
adapter(json.load(sys.stdin)).invoke('step')
"""
        proc = subprocess.run(
            [sys.executable, "-c", interrupt, str(self.script), before], cwd=self.workspace,
            input=json.dumps(request, ensure_ascii=False), encoding="utf-8",
            capture_output=True, timeout=30, check=False,
        )
        self.assertEqual(proc.returncode, 17, proc.stderr)

    def test_interrupted_round_and_gate_preserve_manually_edited_files(self):
        self.start()
        request = {"ticketId": "ticket", "operationId": "pending-round", "workspace": str(self.workspace),
                   "opaqueToken": self.token, "mandate": None}
        self.interrupt_step(request)
        processed = self.workspace / "1_input/processed.md"
        original_processed = processed.read_bytes()
        changed_processed = original_processed + b"manual note after processing\n"
        processed.write_bytes(changed_processed)
        self.assertIn("ORCH_RUNNER_RESULT_UNKNOWN:", self.run_request("step", request, succeeds=False))
        self.assertEqual(processed.read_bytes(), changed_processed)
        processed.write_bytes(original_processed)
        assignment = self.workspace / "3_runs/round_001/assignment.md"
        original = assignment.read_bytes()
        updated = original + b"manually updated after interruption\n"
        assignment.write_bytes(updated)
        self.assertIn("ORCH_RUNNER_RESULT_UNKNOWN:", self.run_request("step", request, succeeds=False))
        self.assertEqual(assignment.read_bytes(), updated)
        assignment.write_bytes(original)
        resumed = self.run_request("step", request)
        self.assertEqual(resumed["role"], "gate")
        self.assertEqual(resumed["input"]["round"], "round_001")
        self.assertEqual(self.run_request("step", request), resumed)

        gate_request = {**request, "operationId": "pending-gate", "opaqueToken": resumed["opaqueToken"],
                        "roleResult": {"role": "gate", "model": "builder",
                                       "output": {"summary": "gate evidence", "verdict": "ADMIT"}}}
        self.interrupt_step(gate_request)
        gate = self.workspace / "3_runs/round_001/gate.md"
        initial_gate = gate.read_bytes()
        changed_gate = initial_gate + b"manual review note\n"
        gate.write_bytes(changed_gate)
        self.assertIn("ORCH_RUNNER_RESULT_UNKNOWN:", self.run_request("step", gate_request, succeeds=False))
        self.assertEqual(gate.read_bytes(), changed_gate)
        gate.write_bytes(initial_gate)
        self.assertEqual(self.run_request("step", gate_request)["role"], "work")

    def test_interrupted_work_seal_preserves_the_original_artifact_identity(self):
        self.start()
        self.dispatch("step")
        work = self.role("gate", "builder", verdict="ADMIT")
        artifact = self.write(work["input"]["artifactDir"] + "/result.txt", "original artifact\n")
        request = {"ticketId": "ticket", "operationId": "pending-work", "workspace": str(self.workspace),
                   "opaqueToken": self.token, "mandate": None,
                   "roleResult": {"role": "work", "model": "builder", "output": {"summary": "original work"}}}
        self.interrupt_step(request)
        manifest = self.workspace / "3_runs/round_001/evidence/artifact.manifest"
        original_manifest = manifest.read_bytes()
        artifact.write_bytes(b"edited outside the work operation\n")
        self.assertIn("ORCH_RUNNER_RESULT_UNKNOWN:", self.run_request("step", request, succeeds=False))
        self.assertEqual(manifest.read_bytes(), original_manifest)
        self.assertEqual(artifact.read_bytes(), b"edited outside the work operation\n")
        artifact.write_bytes(b"original artifact\n")
        resumed = self.run_request("step", request)
        self.assertEqual(resumed["role"], "check")
        self.assertEqual(self.run_request("step", request), resumed)
        self.token = resumed["opaqueToken"]
        manifest.write_bytes(original_manifest + b"manually modified manifest\n")
        self.assertIn("Artifact manifest changed", self.role("check", "checker", verdict="PASS", succeeds=False))

    def test_interrupted_check_cannot_replace_logs_or_the_evidence_index(self):
        self.start()
        self.dispatch("step")
        work = self.role("gate", "builder", verdict="ADMIT")
        self.write(work["input"]["artifactDir"] + "/result.txt", "artifact\n")
        check = self.role("work", "builder")
        log_name = check["input"]["evidenceDir"] + "/check.log"
        log = self.write(log_name, "original evidence\n")
        rows = [{"requirement": key, "output": log_name, "command": "check"}
                for key in check["input"]["requirements"]]
        request = {"ticketId": "ticket", "operationId": "pending-check", "workspace": str(self.workspace),
                   "opaqueToken": self.token, "mandate": None, "roleResult": {
                       "role": "check", "model": "checker", "output": {
                           "summary": "checked", "verdict": "PASS", "evidence": rows,
                       },
                   }}
        self.interrupt_step(request)
        index = self.workspace / (check["input"]["evidenceDir"] + "/index.md")
        original_index = index.read_bytes()
        changes = ((log, log.read_bytes() + b"edited after interruption\n"),
                   (index, original_index + b"edited after interruption\n"),
                   (index, original_index.split(b"### E1", 1)[0]))
        for path, changed in changes:
            original = path.read_bytes()
            path.write_bytes(changed)
            self.assertIn("ORCH_RUNNER_RESULT_UNKNOWN:", self.run_request("step", request, succeeds=False))
            self.assertEqual(path.read_bytes(), changed)
            path.write_bytes(original)
        resumed = self.run_request("step", request)
        self.assertEqual(resumed["role"], "reviewer")
        self.assertEqual(index.read_bytes(), original_index)

    def test_interrupted_reviewer_preserves_the_final_report(self):
        self.start()
        self.until_reviewer()
        request = {"ticketId": "ticket", "operationId": "pending-reviewer", "workspace": str(self.workspace),
                   "opaqueToken": self.token, "mandate": None, "roleResult": {
                       "role": "reviewer", "model": "auditor", "output": {
                           "summary": "reviewed", "verdict": "PASS",
                       },
                   }}
        self.interrupt_step(request, before="emit")
        report = self.workspace / "3_runs/round_001/check.md"
        original = report.read_bytes()
        changed = original + b"manually added review note\n"
        report.write_bytes(changed)
        self.assertIn("ORCH_RUNNER_RESULT_UNKNOWN:", self.run_request("step", request, succeeds=False))
        self.assertEqual(report.read_bytes(), changed)
        report.write_bytes(original)
        result = self.run_request("step", request)
        self.assertEqual(result["opaqueToken"]["stage"], "REVIEW")
        self.assertEqual(self.run_request("step", request), result)

    def test_rework_requires_the_reviewed_report_and_evidence(self):
        self.start()
        self.until_reviewer(check_verdict="FAIL")
        self.role("reviewer", "auditor", verdict="PASS")
        request = {"ticketId": "ticket", "operationId": "pending-rework", "workspace": str(self.workspace),
                   "opaqueToken": self.token, "mandate": None}
        previous = self.workspace / "3_runs/round_001"
        for path in (previous / "check.md", previous / "evidence/验证.log"):
            original = path.read_bytes()
            changed = original + b"updated after review\n"
            path.write_bytes(changed)
            self.assertIn("ORCH_RUNNER_RESULT_UNKNOWN:", self.run_request("step", request, succeeds=False))
            self.assertEqual(path.read_bytes(), changed)
            self.assertFalse((self.workspace / "3_runs/round_002").exists())
            path.write_bytes(original)
        result = self.run_request("step", request)
        self.assertEqual(result["role"], "gate")
        self.assertEqual(result["input"]["previousRound"]["checkPath"], "3_runs/round_001/check.md")

    def test_interrupted_review_preserves_edits_and_replays_its_own_output(self):
        self.start()
        self.until_reviewer()
        self.role("reviewer", "auditor", verdict="PASS")
        decision = self.write("4_review/decision.md", "review_id：NONE\n决策：PENDING\n")
        review = self.write("4_review/REVIEW.md", "# Review template\n")
        original_decision, original_review = decision.read_bytes(), review.read_bytes()
        request = {"ticketId": "ticket", "operationId": "pending-review", "workspace": str(self.workspace),
                   "opaqueToken": self.token, "mandate": None}
        inject_interruption = """
import json
import runpy
import sys

sys.stdin.reconfigure(encoding='utf-8')
adapter = runpy.run_path(sys.argv[1])['Adapter']
if sys.argv[2] == 'prepare':
    save = adapter.save
    def interrupt_after_prepare(self):
        save(self)
        if self.pending and ('reviewBase' in self.pending or 'reviewPlan' in self.pending):
            sys.exit(17)
    adapter.save = interrupt_after_prepare
elif sys.argv[2] == 'write-review':
    implementation = adapter.review.__globals__
    write = implementation['write']
    def interrupt_first_review_file(path, content):
        write(path, content)
        if path.name == 'REVIEW.md':
            sys.exit(17)
    implementation['write'] = interrupt_first_review_file
else:
    adapter.emit = lambda *args, **kwargs: sys.exit(17)
adapter(json.load(sys.stdin)).invoke('step')
"""

        def interrupt(phase):
            proc = subprocess.run(
                [sys.executable, "-c", inject_interruption, str(self.script), phase], cwd=self.workspace,
                input=json.dumps(request, ensure_ascii=False), encoding="utf-8",
                capture_output=True, timeout=30, check=False,
            )
            self.assertEqual(proc.returncode, 17, proc.stderr)

        interrupt("prepare")
        for file, original in ((decision, original_decision), (review, original_review)):
            edited = original + b"manually recorded after interruption\n"
            file.write_bytes(edited)
            self.assertIn("ORCH_RUNNER_RESULT_UNKNOWN:", self.run_request("step", request, succeeds=False))
            self.assertEqual(file.read_bytes(), edited)
            file.write_bytes(original)
        interrupt("write-review")
        self.assertEqual(decision.read_bytes(), original_decision)
        self.assertNotEqual(review.read_bytes(), original_review)
        interrupt("emit")
        native_decision, native_review = decision.read_bytes(), review.read_bytes()

        ledger_path = self.workspace / ".agent-orchestrator/harness-2.2.2/state.json"
        ledger = json.loads(ledger_path.read_text(encoding="utf-8"))
        del ledger["pending"]["reviewPlan"]
        ledger["pending"]["reviewBase"] = original_decision.decode("utf-8")
        ledger_path.write_text(json.dumps(ledger), encoding="utf-8")
        result = self.run_request("step", request)
        self.assertEqual(result["status"], "awaiting_human")
        self.assertEqual(decision.read_bytes(), native_decision)
        self.assertEqual(review.read_bytes(), native_review)
        self.assertEqual(self.run_request("step", request), result)

    def test_replay_after_interruption_between_native_release_and_spi_commit(self):
        self.start()
        waiting = self.until_approval()
        request = {
            "ticketId": "ticket", "operationId": "interrupted-approve", "workspace": str(self.workspace),
            "mandate": None, "opaqueToken": self.token, "decision": {"action": "approve"},
        }
        inject_interruption = """
import json
import runpy
import sys

sys.stdin.reconfigure(encoding='utf-8')
adapter = runpy.run_path(sys.argv[1])['Adapter']
adapter.emit = lambda *args, **kwargs: sys.exit(17)
adapter(json.load(sys.stdin)).invoke('decide')
"""
        proc = subprocess.run(
            [sys.executable, "-c", inject_interruption, str(self.script)], cwd=self.workspace,
            input=json.dumps(request, ensure_ascii=False), encoding="utf-8",
            capture_output=True, timeout=30, check=False,
        )
        self.assertEqual(proc.returncode, 17, proc.stderr)
        release = self.workspace / "5_release/release_001"
        self.assertTrue((release / "meta.md").is_file())
        self.assertEqual(self.snapshot(self.token), waiting["output"])
        decision_file = self.workspace / "4_review/decision.md"
        cleared_decision = decision_file.read_bytes()
        updated_decision = cleared_decision + b"manually recorded after interruption\n"
        decision_file.write_bytes(updated_decision)
        self.assertIn("ORCH_RUNNER_RESULT_UNKNOWN:", self.run_request("decide", request, succeeds=False))
        self.assertEqual(decision_file.read_bytes(), updated_decision)
        self.assertTrue((release / "meta.md").is_file())
        decision_file.write_bytes(cleared_decision)

        review_id = waiting["output"]["review"]["review_id"]
        archive = self.workspace / "4_review/history" / review_id
        for folder in (release, archive):
            note = folder / "manual.md"
            note.write_bytes(b"added independently after the interruption\n")
            self.assertIn("ORCH_RUNNER_RESULT_UNKNOWN:", self.run_request("decide", request, succeeds=False))
            self.assertEqual(note.read_bytes(), b"added independently after the interruption\n")
            self.assertTrue((release / "meta.md").is_file())
            note.unlink()
        artifact = release / "artifact/成果.txt"
        reviewed_artifact = artifact.read_bytes()
        artifact.write_bytes(b"changed after publishing\n")
        self.assertIn("ORCH_RUNNER_RESULT_UNKNOWN:", self.run_request("decide", request, succeeds=False))
        self.assertEqual(artifact.read_bytes(), b"changed after publishing\n")
        artifact.write_bytes(reviewed_artifact)
        raw = self.workspace / "1_input/raw.md"
        original = raw.read_bytes()
        ledger_path = self.workspace / ".agent-orchestrator/harness-2.2.2/state.json"
        ledger = json.loads(ledger_path.read_text(encoding="utf-8"))
        raw_key = str(Path("1_input/raw.md"))
        self.assertNotIn(raw_key, ledger["pending"]["consume"]["files"])
        ledger["pending"]["consume"]["files"][raw_key] = original.decode("utf-8")  # Older pending approval.
        ledger_path.write_text(json.dumps(ledger), encoding="utf-8")
        edited = original.replace("实现中文交付".encode("utf-8"), b"edited while approval was interrupted")
        raw.write_bytes(edited)
        self.assertIn("Raw input changed since the gate", self.run_request("decide", request, succeeds=False))
        self.assertEqual(raw.read_bytes(), edited)
        self.assertFalse(release.exists())
        raw.write_bytes(original)
        recovered = self.run_request("decide", request)
        self.assertEqual(recovered["output"]["release"], "5_release/release_001")
        self.assertEqual(self.run_request("decide", request), recovered)
        self.assertEqual([item.name for item in release.parent.iterdir()], ["release_001"])
        self.assertEqual(len(list((self.workspace / "4_review/history").iterdir())), 1)

    def test_approval_remains_recoverable_when_its_release_rollback_fails(self):
        self.start()
        waiting = self.until_approval()
        request = {"ticketId": "ticket", "operationId": "locked-release", "workspace": str(self.workspace),
                   "opaqueToken": self.token, "mandate": None, "decision": {"action": "approve"}}
        inject_rollback_failure = """
import os
from pathlib import Path
import runpy
import shutil
import sys

replace = os.replace
rmtree = shutil.rmtree

def fail_after_publish(source, target):
    result = replace(source, target)
    if Path(source).name == 'release_001.tmp':
        raise OSError('simulated error after publishing the release')
    return result

def reject_release_removal(path, *args, **kwargs):
    if Path(path).name == 'release_001':
        raise PermissionError('simulated lock during rollback')
    return rmtree(path, *args, **kwargs)

os.replace = fail_after_publish
shutil.rmtree = reject_release_removal
sys.argv = sys.argv[1:]
runpy.run_path(sys.argv[0], run_name='__main__')
"""
        proc = subprocess.run(
            [sys.executable, "-X", "utf8", "-c", inject_rollback_failure, str(self.script), "decide"],
            cwd=self.workspace, input=json.dumps(request, ensure_ascii=False), encoding="utf-8",
            capture_output=True, timeout=30, check=False,
        )
        self.assertEqual(proc.returncode, 75, proc.stderr)
        self.assertTrue(proc.stderr.startswith("ORCH_RUNNER_RESULT_UNKNOWN:"))
        self.assertIn("simulated lock during rollback", proc.stderr)
        release = self.workspace / "5_release/release_001"
        self.assertTrue(release.is_dir())
        self.assertEqual(self.snapshot(self.token), waiting["output"])
        recovered = self.run_request("decide", request)
        self.assertEqual(recovered["output"]["release"], "5_release/release_001")
        self.assertEqual([item.name for item in release.parent.iterdir()], ["release_001"])


if __name__ == "__main__":
    unittest.main()
