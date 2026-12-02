#!/usr/bin/env python3
"""SingleTaskRunner SPI bridge for Agent Task Harness 2.2.2."""

from contextlib import contextmanager
import hashlib
from itertools import chain
import json
import os
from pathlib import Path
import re
import runpy
import shutil
import stat
import subprocess
import sys


PROTOCOL = "2.2.2"
RAW = Path("1_input/raw.md")
PROCESSED = Path("1_input/processed.md")
REVIEW = Path("4_review/REVIEW.md")
DECISION = Path("4_review/decision.md")
RUNS = Path("3_runs")
RELEASES = Path("5_release")
VERDICTS = ("PASS", "FAIL", "BLOCKED")
REQUIREMENT_REFERENCE = re.compile(r"\[(R\d+)\]")


def read(path, default=None):
    try:
        return path.read_text(encoding="utf-8")
    except FileNotFoundError:
        if default is None:
            raise
        return default


def write(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_name(f".{path.name}.orch-tmp")
    temp.unlink(missing_ok=True)
    try:
        with temp.open("x", encoding="utf-8", newline="\n") as stream:
            stream.write(value)
            stream.flush()
            os.fsync(stream.fileno())
        temp.replace(path)
    finally:
        temp.unlink(missing_ok=True)


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def digest_if_present(path):
    try:
        return digest(path)
    except FileNotFoundError:
        return None


def text_sha(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def require(condition, message, *, exception=ValueError):
    if not condition:
        raise exception(message)


def artifact_tree_sha(directory):
    require(directory.is_dir(), f"Missing artifact directory: {directory}")
    entries = []
    for item in chain([directory], directory.rglob("*")):
        info = item.lstat()
        require(item.name.splitlines() == [item.name], f"Artifact path contains a line break: {str(item)!r}")
        require(not item.is_symlink() and not getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
                and (stat.S_ISREG(info.st_mode) or stat.S_ISDIR(info.st_mode)),
                f"Artifact must contain regular files and directories: {item}")
        if item != directory:
            entries.append((item.relative_to(directory).as_posix(), stat.S_IFMT(info.st_mode), stat.S_IMODE(info.st_mode)))
    return hashlib.sha256(json.dumps(sorted(entries)).encode("ascii")).hexdigest()


def line(value):
    require(isinstance(value, str), "Expected text")
    return " ".join(value.split())


def quoted(value):
    return "\n".join("> " + item for item in value.splitlines())


def field(text, name, default=None):
    match = re.search(rf"(?m)^{re.escape(name)}\s*[:：][ \t]*([^\n]*)", text)
    return match[1].strip() if match else default


def revision(number):
    return f"Input {number:03d}"


def next_number(names):
    return max((int(name.split("_")[-1]) for name in names), default=0) + 1


def requirements(text):
    active = {}
    seen = set()
    first_reference = {}
    for number, row in enumerate(text.splitlines(), 1):
        for key in REQUIREMENT_REFERENCE.findall(row):
            first_reference.setdefault(key, number)
        # The native Harness uses the first requirement marker on each line.
        entry = re.search(r"\[(R\d+)\]\[(ACTIVE|SUPERSEDED[^\]]*)\]\s*(.*)", row)
        if entry:
            key, status, description = entry.groups()
            require(key not in seen, f"Duplicate requirement ID: {key}")
            seen.add(key)
            if status == "ACTIVE":
                # Native evidence binds to the first line containing [ID].
                first = first_reference[key]
                require(first == number, f"{key} is referenced before its requirement row (lines {first} and {number})")
                active[key] = description.strip()
    return active


def check_draft_text(check):
    return json.dumps(check, ensure_ascii=False, indent=2) + "\n"


@contextmanager
def locked(path):
    # The OS releases this lock if the adapter is interrupted.
    with path.open("a+b") as stream:
        if os.name == "nt":
            import msvcrt
            stream.seek(0)
            msvcrt.locking(stream.fileno(), msvcrt.LK_LOCK, 1)
        else:
            import fcntl
            fcntl.flock(stream, fcntl.LOCK_EX)
        yield


def load_native(script):
    native = runpy.run_path(str(script))
    if sys.version_info >= (3, 10):
        return native

    # The upstream script passes newline= to Path.write_text, added in 3.10.
    def write_text(path, value):
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("w", encoding="utf-8", newline="\n") as stream:
            stream.write(value)

    native["main"].__globals__["write_text"] = write_text
    return native


class Harness:
    def __init__(self, root):
        self.root = root
        self.script = root / "2_tools/harness.py"
        require(self.script.is_file(), f"Missing Harness {PROTOCOL}: {self.script}")

    def call(self, command, *args):
        entry = [str(self.script)]
        if sys.version_info < (3, 10):
            entry = [str(Path(__file__).resolve()), "_native39", str(self.script)]
        result = subprocess.run(
            [sys.executable, "-X", "utf8", *entry, "--root", str(self.root), command, *args],
            cwd=self.root, encoding="utf-8", capture_output=True, timeout=45, check=False,
            env={**os.environ, "PYTHONIOENCODING": "utf-8"},
        )
        if result.returncode:
            raise ValueError(f"harness {command} ({result.returncode}): "
                             f"{result.stdout.strip() or result.stderr.strip()}")
        return json.loads(result.stdout)

    def status(self):
        status = self.call("status")
        require(status["protocol_version"] == PROTOCOL, f"Expected Harness {PROTOCOL}")
        return status

    def artifact_manifest(self, directory):
        return load_native(self.script)["artifact_manifest"](directory)

    def mutate(self, command, *flags, record_write=None):
        # Mutations run under the adapter's lock in this process. An interrupted
        # adapter cannot leave a child mutating files after the lock is released.
        native = load_native(self.script)
        args = native["build_parser"]().parse_args(["--root", str(self.root), command, *flags])
        if record_write:
            implementation = native["cmd_consume"].__globals__
            write_atomic = implementation["write_atomic"]
            archive_review = implementation["archive_review"]

            def tracked_write(path, content):
                record_write(path, content)
                write_atomic(path, content)

            def tracked_archive(root, *args):
                # Archive moves the decision file before the native reset writes the replacement.
                record_write(root / DECISION, None)
                return archive_review(root, *args)

            implementation["write_atomic"] = tracked_write
            implementation["archive_review"] = tracked_archive
        return native[f"cmd_{command}"](args)

    def render_review(self, round_name, kind, *, compare_existing=False):
        native = load_native(self.script)
        args = native["build_parser"]().parse_args([
            "--root", str(self.root), "review", "--round", round_name, "--kind", kind,
        ])
        output = {}

        def capture(path, content):
            file = path.relative_to(self.root)
            require(file in (REVIEW, DECISION), f"Unexpected native review output: {file}")
            output[file.as_posix()] = content

        # Render with the pinned native implementation before writing either file.
        render = native["cmd_review"]
        render.__globals__["write_atomic"] = capture
        if compare_existing:
            # A legacy journal can already have both files. Render for byte comparison only.
            render.__globals__["ensure_decision_free"] = lambda _root: None
        review = render(args)
        require(set(output) == {REVIEW.as_posix(), DECISION.as_posix()}, "Incomplete native review output")
        return review, output

    def render_evidence_index(self, round_name, records):
        header = "# 证据索引\n\n"
        native = load_native(self.script)
        parser = native["build_parser"]()
        record = native["cmd_evidence"]
        implementation = record.__globals__
        native_read, native_sha = implementation["read_text"], implementation["sha_file"]
        index = self.root / RUNS / round_name / "evidence/index.md"
        rendered = ""

        def capture(path, content):
            nonlocal rendered
            require(path == index and content.startswith(header), "Unexpected native evidence output")
            rendered = content

        # Each native record renders one block against the same empty index.
        implementation["read_text"] = lambda path: header if path == index else native_read(path)
        implementation["write_text"] = capture
        implementation["sha_file"] = lambda path: text_sha(rendered) if path == index else native_sha(path)
        chunks = [header]
        checksum = hashlib.sha256(header.encode("utf-8"))
        prefixes = {checksum.hexdigest()}
        for flags in records:
            rendered = ""
            args = parser.parse_args(["--root", str(self.root), "evidence", "--round", round_name, "record", *flags])
            args.command = args.command_text
            record(args)
            require(rendered.startswith(header), "Missing native evidence record")
            block = rendered[len(header):]
            chunks.append(block)
            checksum.update(block.encode("utf-8"))
            prefixes.add(checksum.hexdigest())
        return "".join(chunks), checksum.hexdigest(), prefixes


class UnconfirmedOperation(Exception):
    pass


class Adapter:
    def __init__(self, request):
        self.request = request
        self.root = Path(request["workspace"]).resolve(strict=True)
        self.harness = Harness(self.root)
        self.op = request["operationId"]
        self.ticket = request["ticketId"]
        require(all(isinstance(item, str) and item for item in (self.op, self.ticket)),
                "ticketId and operationId are required")
        runtime = self.root / ".agent-orchestrator" / "harness-2.2.2"
        self.lock = runtime / "state.lock"
        self.file = runtime / "state.json"

    def save(self):
        try:
            write(self.file, json.dumps(self.ledger, ensure_ascii=False) + "\n")
        except OSError as error:
            raise UnconfirmedOperation(f"Cannot persist the Harness ledger: {error}") from error

    def check_local_paths(self, label, *targets):
        junction = getattr(stat, "IO_REPARSE_TAG_MOUNT_POINT", -1)
        checked = set()
        for target in targets:
            relative = (self.root / target).relative_to(self.root)
            require(".." not in relative.parts, f"{label} escaped workspace: {relative}")
            path = self.root
            for part in relative.parts:
                path /= part
                key = str(path)
                if key in checked:
                    continue
                try:
                    info = path.lstat()
                except FileNotFoundError:
                    break
                require(not stat.S_ISLNK(info.st_mode) and getattr(info, "st_reparse_tag", 0) != junction,
                        f"{label} contains a link: {path.relative_to(self.root)}")
                checked.add(key)

    def invoke(self, command):
        self.check_local_paths("Harness runtime path", self.lock, self.file)
        if command == "checkpoint":
            self.ledger = json.loads(read(self.file))
            require(self.ledger["ticket"] == self.ticket, "Workspace belongs to another ticket")
            return {"checkpoint": self.lookup(self.request["opaqueToken"])["response"]["output"]}
        self.lock.parent.mkdir(parents=True, exist_ok=True)
        with locked(self.lock):
            default = {"ticket": self.ticket, "head": None, "records": {}, "pending": None}
            self.ledger = json.loads(read(self.file, json.dumps(default)))
            require(self.ledger["ticket"] == self.ticket, "Workspace belongs to another ticket")
            signature = hashlib.sha256(json.dumps(
                [command, self.request], sort_keys=True, ensure_ascii=False,
            ).encode("utf-8")).hexdigest()
            record = self.ledger["records"].get(self.op)
            if record:
                require(signature == record["signature"], "operationId was used for another request")
                return record["response"]
            head = self.ledger["head"]
            require(self.request.get("opaqueToken") == head, "Expected the latest committed token")
            require((command == "start") == (head is None), "Invalid start state")
            self.check_local_paths("Harness tool path", self.harness.script)
            native_sha = digest(self.harness.script)
            require(self.ledger.setdefault("nativeHarnessSha", native_sha) == native_sha,
                    "Native Harness changed during the ticket")
            self.previous = self.lookup(head)["state"] if head else None
            self.pending = self.ledger["pending"]
            if self.pending:
                require(self.pending["signature"] == signature, "An unfinished operation must be replayed first")
                if "consume" in self.pending:
                    self.restore_consume(replaying=True)
            else:
                self.pending = self.ledger["pending"] = {"signature": signature}
                self.save()
            try:
                getattr(self, command)()
            except Exception:
                if "consume" in self.pending:
                    self.restore_consume()
                raise
            self.ledger["records"][self.op]["signature"] = signature
            self.ledger["pending"] = None
            self.save()
            return self.ledger["records"][self.op]["response"]

    def lookup(self, token):
        record = self.ledger["records"].get(token.get("operationId")) if isinstance(token, dict) else None
        require(record and record["response"]["opaqueToken"] == token, "Unknown checkpoint token")
        return record

    def emit(self, stage, status, state, *, output=None, role=None, role_input=None, error=None):
        state = {**state, "stage": stage}
        token = {"operationId": self.op, "stage": stage, "round": state.get("round")}
        checkpoint = {"stage": stage, "round": state.get("round"), "revision": state["revision"]}
        if output is not None:
            checkpoint.update(output)
        response = {"status": status, "opaqueToken": token, "output": checkpoint}
        if error is not None:
            response["error"] = error
        if role:
            response.update(role=role, input=role_input)
        self.ledger["head"] = token
        self.ledger["records"][self.op] = {"response": response, "state": state}

    def append(self, prompt, state):
        require(isinstance(prompt, str) and prompt.strip(), "Prompt is required")
        file = self.root / RAW
        try:
            current = file.read_bytes()
        except FileNotFoundError:
            current = None
        before = None if current is None else hashlib.sha256(current).hexdigest()
        processed = self.processed_digest()
        plan = self.pending.get("inputAppend")
        if plan is not None:
            require(processed == plan["processedSha"], "Processed input changed during message append",
                    exception=UnconfirmedOperation)
            if before == plan["afterSha"]:
                return
            require(before == plan["beforeSha"], "Raw input changed during message append",
                    exception=UnconfirmedOperation)

        original = ("# 原始输入\n\n" if current is None else
                    current.decode("utf-8").replace("\r\n", "\n").replace("\r", "\n"))
        section = f"## {state['revision']}\n\n{quoted(prompt)}\n\n"
        updated = None
        after = before
        if not original.endswith(section):
            require(f"## {state['revision']}\n" not in original, "Input revision already exists")
            # The native hash covers all bytes up to the next heading, including trailing blank lines.
            separator = "" if original.endswith("\n") else "\n\n"
            updated = original + separator + section
            after = hashlib.sha256(updated.encode("utf-8")).hexdigest()
        if plan is None:
            self.pending["inputAppend"] = {"beforeSha": before, "afterSha": after, "processedSha": processed}
            self.save()
        else:
            require(after == plan["afterSha"], "Prepared message append changed", exception=UnconfirmedOperation)
        if updated is not None:
            write(file, updated)

    def new_input(self, *, close_review=False):
        self.check_local_paths("Harness input path", RAW, PROCESSED)
        if "input" not in self.pending:
            status = self.harness.status()
            require(close_review or status["stage"] != "DECISION", "A native review is already pending")
            raw_max = status.get("raw_max_input", "Input 000")
            require(int(raw_max.split()[-1]) < 999, "Harness input numbering exhausted")
            self.pending["input"] = {
                "revision": revision(int(raw_max.split()[-1]) + 1),
                "parent": (status["rounds"] or ["NONE"])[-1], "round": None, "failures": 0,
            }
            self.save()
        if close_review:
            self.prepare_consume(self.previous["review"], release=False)
            self.harness.mutate("consume", "--stale", record_write=self.record_consume_write)
        state = self.pending["input"]
        self.append(self.request["prompt"], state)
        self.emit_input(state)

    def start(self):
        self.new_input()

    def followup(self):
        require(self.previous["stage"] in ("WAIT_HUMAN", "APPROVE"), "Followup requires a paused or released ticket")
        self.new_input(close_review=self.previous["stage"] == "WAIT_HUMAN")

    def processed_digest(self):
        return digest_if_present(self.root / PROCESSED)

    def emit_input(self, state, output=None):
        self.check_local_paths("Harness input path", RAW, PROCESSED)
        raw_sha = digest(self.root / RAW)
        processed_sha = self.processed_digest()
        plan = self.pending.get("inputAppend")
        if plan is not None:
            require(raw_sha == plan["afterSha"], "Raw input changed during message append",
                    exception=UnconfirmedOperation)
            require(processed_sha == plan["processedSha"], "Processed input changed during message append",
                    exception=UnconfirmedOperation)
        self.emit("INPUT_PROCESSING", "running", {
            **state, "rawPrefixSha": raw_sha, "processedBeforeSha": processed_sha,
        }, output=output)

    def process_input(self, state):
        self.check_local_paths("Harness input path", RAW, PROCESSED)
        self.check_local_paths("Harness round path", RUNS)
        file = self.root / PROCESSED
        prepared = self.pending.get("processedSha")
        if prepared is not None and "processedBeforeSha" in state:
            require(self.processed_digest() in (state["processedBeforeSha"], prepared),
                    "Prepared processed input changed")
        content = read(file, "# 项目：Agent Orchestrator\n\n已处理至：Input 000\n最大业务返工轮数：3\n")
        cursor = int(field(content, "已处理至", "Input 000").split()[-1])
        raw_bytes = (self.root / RAW).read_bytes()
        raw_prefix = hashlib.sha256(raw_bytes).hexdigest()
        expected = state.get("rawPrefixSha")
        require(expected is None or raw_prefix == expected, "Raw input changed after accepting the message")
        raw = raw_bytes.decode("utf-8")
        sections = re.split(r"(?m)^## Input (\d{3,})\n", raw)[1:]
        last = int(state["revision"].split()[-1])
        require(sections and int(sections[-2]) == last and cursor <= last, "Unexpected raw input revision")
        if cursor < last:
            if "processedBeforeSha" in state:
                require(self.processed_digest() == state["processedBeforeSha"],
                        "Processed input changed after accepting the message")
            # Upstream's parser treats commented template examples as actual
            # requirements. Remove comment blocks while preserving literal text in requirement rows.
            content = re.sub(
                r"(?m)^(?P<row>[ \t]*(?:[-*+][ \t]+)?\[R\d+\]\[(?:ACTIVE|SUPERSEDED[^\]\r\n]*)\][^\r\n]*)"
                r"|<!--[\s\S]*?-->",
                lambda match: match["row"] or "",
                content,
            )
            ids = [int(item) for item in re.findall(r"\[R(\d+)\]\[(?:ACTIVE|SUPERSEDED[^\]]*)\]", content)]
            index = max(ids, default=0) + 1
            referenced = set(REQUIREMENT_REFERENCE.findall(content))
            new_sections = [(num, body) for num, body in zip(sections[::2], sections[1::2]) if int(num) > cursor]
            rows = []
            for num, body in new_sections:
                summary = line(" ".join(item.removeprefix("> ") for item in body.splitlines()))
                while f"R{index}" in referenced:
                    index += 1
                rows.append(f"- [R{index}][ACTIVE] {summary} 来源：Input {num}")
                referenced.update(REQUIREMENT_REFERENCE.findall(summary))
                index += 1
            header = f"已处理至：{state['revision']}"
            content, count = re.subn(r"(?m)^已处理至[ \t]*[:：].*$", header, content, count=1)
            if not count:
                content = header + "\n\n" + content
            updated = content.rstrip() + "\n\n## 新输入\n" + "\n".join(rows) + "\n"
            requirements(updated)
            updated_sha = hashlib.sha256(updated.encode("utf-8")).hexdigest()
            require(prepared is None or prepared == updated_sha, "Prepared processed input changed")
            if prepared is None:
                prepared = self.pending["processedSha"] = updated_sha
                self.save()
            write(file, updated)
        elif "processedBeforeSha" in state:
            require(prepared is not None, "Processed input changed after accepting the message")
        if prepared is not None:
            require(self.processed_digest() == prepared, "Prepared processed input changed")
        status = self.harness.status()
        require(status["processed_cursor"] == state["revision"], "Harness input processing did not advance")
        require(status["raw_prefix_sha"] == raw_prefix, "Raw input changed during input processing")
        self.create_round({**state, "rawPrefixSha": raw_prefix, "processedSha": prepared}, "new_input")

    def create_round(self, state, reason):
        self.check_local_paths("Harness input path", RAW, PROCESSED)
        parent = state["parent"] if reason == "new_input" else state["round"]
        raw_prefix = state.get("rawPrefixSha")
        if reason == "business_rework" and raw_prefix is None:
            previous = self.root / RUNS / parent
            self.check_frozen(previous, state)
            raw_prefix = field(read(previous / "gate.md"), "raw_prefix_sha")
        number = 1 if parent == "NONE" else next_number([parent])
        require(number <= 999, "Harness round numbering exhausted")
        round_name = f"round_{number:03d}"
        folder = self.root / RUNS / round_name
        self.check_local_paths("Harness round path", *(folder / name for name in (
            "artifact", "evidence", "input.md", "assignment.md", "meta.md", "gate.md",
        )))
        source = read(self.root / PROCESSED)
        prepared = state["frozen"]["input.md"] if reason == "business_rework" else state.get("processedSha")
        if prepared is not None:
            require(text_sha(source) == prepared,
                    "Processed input changed before creating the round")
        if reason == "business_rework" and "checkSha" in state:
            try:
                self.check_candidate(self.root / RUNS / parent, state)
            except (OSError, ValueError) as error:
                raise UnconfirmedOperation(f"Cannot reuse the previous Harness round: {error}") from error
        ids = requirements(source)
        input_sha = text_sha(source)
        assignment = (f"# 本轮任务\n\ninput_revision：{state['revision']}\ninput_sha：{input_sha}\n\n"
                      "## 本轮目标\n按输入快照交付。\n\n## 必须完成\n覆盖所有 ACTIVE Requirements。\n\n"
                      "## 相关 ACTIVE Requirements\n" + "\n".join(f"- {key}" for key in ids) + "\n")
        state = {"round": round_name, "parent": parent, "revision": state["revision"],
                 "failures": state["failures"], "reason": reason, "rawPrefixSha": raw_prefix,
                 "frozen": {"input.md": input_sha, "assignment.md": text_sha(assignment)}}
        require(not os.path.lexists(folder / "gate.md"), "Gate already exists for the new round",
                exception=UnconfirmedOperation)
        output = {"input.md": source, "assignment.md": assignment, "meta.md": self.meta_text(state)}
        self.write_round_files(folder, output, {}, "Harness round")
        for directory in ("artifact", "evidence"):
            (folder / directory).mkdir(parents=True, exist_ok=True)
        self.harness.call("admit", "--round", round_name)
        self.ask("GATE", state)

    def meta_text(self, state, gate_sha=None):
        return (f"# Round\n\nprotocol_version：{PROTOCOL}\nround_id：{state['round']}\n"
                f"parent_round：{state['parent']}\ncreated_reason：{state['reason']}\n"
                f"input_revision：{state['revision']}\ninput_sha：{state['frozen']['input.md']}\n"
                f"assignment_sha：{state['frozen']['assignment.md']}\n"
                f"gate_ref：{state['round'] if gate_sha else 'NONE'}\n"
                f"gate_sha：{gate_sha or 'NONE'}\n")

    def write_round_files(self, folder, output, before, label):
        self.check_local_paths(label, *(folder / name for name in output))
        relative = folder.relative_to(self.root).as_posix()
        hashes = {name: text_sha(content) for name, content in output.items()}
        plan = {
            "files": {f"{relative}/{name}": content for name, content in output.items()},
            "before": {f"{relative}/{name}": before.get(name) for name in output},
            "after": {f"{relative}/{name}": sha for name, sha in hashes.items()},
        }
        self.write_prepared_files(plan, label)
        return hashes

    def ask(self, stage, state):
        role = stage.lower()
        base = (RUNS / state["round"]).as_posix()
        role_input = {
            "round": state["round"], "revision": state["revision"],
            "rawInputPath": RAW.as_posix(), "inputPath": f"{base}/input.md", "assignmentPath": f"{base}/assignment.md",
            "artifactDir": f"{base}/artifact", "evidenceDir": f"{base}/evidence",
            "requirements": requirements(read(self.root / base / "input.md")),
        }
        if state["parent"] != "NONE":
            parent = (RUNS / state["parent"]).as_posix()
            role_input["previousRound"] = {
                "artifactDir": f"{parent}/artifact", "checkPath": f"{parent}/check.md",
            }
        if stage in ("CHECK", "REVIEWER"):
            role_input["workPath"] = f"{base}/work.md"
        if stage == "REVIEWER":
            role_input["checkPath"] = f"{base}/check-draft.json"
            role_input["checkVerdict"] = state["check"]["verdict"]
            role_input["evidenceIndexPath"] = f"{base}/evidence/index.md"
            role_input["evidenceIndexSha"] = state["evidenceSha"]
            role_input["artifactSha"] = state["artifactSha"]
            if "artifactTreeSha" in state:
                role_input["artifactTreeSha"] = state["artifactTreeSha"]
        self.emit(stage, "needs_role", state, role=role, role_input=role_input)

    def role_result(self, stage):
        result = self.request.get("roleResult")
        require(isinstance(result, dict) and result.get("role") == stage.lower(), f"Expected {stage} result")
        require(isinstance(result.get("model"), str) and result["model"].strip(), "Role model is required")
        output = result.get("output")
        require(isinstance(output, dict), f"{stage} output must be a JSON object")
        summary = output.get("summary")
        require(isinstance(summary, str) and summary.strip(), f"{stage} requires a summary")
        return result["model"], output

    def check_frozen(self, folder, state):
        self.check_local_paths("Harness round path", folder, *(folder / name for name in state["frozen"]))
        for name, sha in state["frozen"].items():
            require(digest(folder / name) == sha, f"Frozen round file changed: {name}")

    def step(self):
        state = self.previous.copy()
        stage = state["stage"]
        if stage == "INPUT_PROCESSING":
            try:
                self.process_input(state)
            except (OSError, ValueError) as error:
                if "processedSha" in self.pending:
                    raise UnconfirmedOperation(f"Cannot recover pending input processing: {error}") from error
                raise
            return
        if stage == "REWORK":
            self.create_round(state, "business_rework")
            return
        if stage == "REVIEW":
            self.review(state)
            return
        require(stage in ("GATE", "WORK", "CHECK", "REVIEWER"), f"Cannot step at {stage}")
        folder = self.root / RUNS / state["round"]
        self.check_frozen(folder, state)
        model, output = self.role_result(stage)
        getattr(self, stage.lower())(folder, state, model, output)

    def gate(self, folder, state, model, output):
        verdict = output.get("verdict")
        require(verdict in ("ADMIT", "BLOCKED"), "Gate verdict must be ADMIT or BLOCKED")
        status = self.harness.status()
        raw_prefix = status.get("raw_prefix_sha")
        expected = state.get("rawPrefixSha")
        require(raw_prefix and status["processed_cursor"] == state["revision"]
                and (expected is None or raw_prefix == expected), "Raw input changed since the round was created")
        state["rawPrefixSha"] = raw_prefix
        if verdict == "BLOCKED":
            # Native BLOCKED_GATE review generation and consumption disagree on
            # the review ID. Use the consumable final-check route for a gate block.
            verdict = "PROTOCOL_BLOCKED"
        summary = quoted(output["summary"])
        gate = (f"# Gate\n\nround_id：{state['round']}\ninput_sha：{state['frozen']['input.md']}\n"
                f"raw_prefix_sha：{raw_prefix}\nmodel：{line(model)}\n结论：{verdict}\n\n{summary}\n")
        files = {"gate.md": gate, "meta.md": self.meta_text(state, text_sha(gate))}
        before = {"meta.md": text_sha(self.meta_text(state))}
        if verdict == "PROTOCOL_BLOCKED":
            files["check.md"] = f"# Check\n\n结论：BLOCKED\n阻塞：GATE\n\n{summary}\n"
        hashes = self.write_round_files(folder, files, before, "Harness gate")
        state["frozen"] = {**state["frozen"], "gate.md": hashes["gate.md"], "meta.md": hashes["meta.md"]}
        self.harness.call("admit", "--round", state["round"])
        if verdict == "ADMIT":
            self.ask("WORK", state)
        else:
            self.emit("REVIEW", "running", {**state, "kind": "BLOCKED_CHECK",
                                            "checkSha": hashes["check.md"]})

    def require_seal(self, folder, state):
        manifest = folder / "evidence/artifact.manifest"
        self.check_local_paths("Harness evidence path", manifest)
        require(digest_if_present(manifest) == state["artifactSha"], "Artifact manifest changed since sealing")
        tree_sha = artifact_tree_sha(folder / "artifact")
        seal = self.harness.call("seal", "--round", state["round"])
        require(seal["sealed"] and seal["artifact_sha"] == state["artifactSha"], "Sealed artifact changed")
        require("artifactTreeSha" not in state or tree_sha == state["artifactTreeSha"],
                "Sealed artifact layout or mode changed")

    def work(self, folder, state, model, output):
        self.harness.call("admit", "--round", state["round"])
        prepared = self.pending.get("workSeal")
        try:
            artifact = folder / "artifact"
            tree_sha = artifact_tree_sha(artifact)
            sha, manifest = self.harness.artifact_manifest(artifact)
        except (OSError, ValueError) as error:
            if prepared is not None:
                raise UnconfirmedOperation(f"Cannot recover the pending artifact seal: {error}") from error
            raise
        seal = {"artifactSha": sha, "artifactTreeSha": tree_sha}
        require(prepared is None or prepared == seal, "Artifact changed during sealing",
                exception=UnconfirmedOperation)
        if prepared is None:
            self.pending["workSeal"] = seal
            self.save()
        report = (f"# Work\n\nmodel：{line(model)}\nartifact_sha：{sha}\nartifact_tree_sha：{tree_sha}\n\n"
                  + quoted(output["summary"]) + "\n")
        files = {"evidence/artifact.manifest": manifest, "work.md": report}
        hashes = self.write_round_files(folder, files, {}, "Harness work")
        state["frozen"] = {**state["frozen"], "work.md": hashes["work.md"]}
        state.update(seal, workModel=model)
        self.ask("CHECK", state)

    def evidence_records(self, folder, state, model, output):
        verdict = output.get("verdict")
        require(verdict in VERDICTS, "Check verdict must be PASS, FAIL or BLOCKED")
        active = requirements(read(folder / "input.md"))
        entries = output.get("evidence", [])
        require(isinstance(entries, list), "Check evidence must be an array")
        passed = set()
        records = []
        evidence = (folder / "evidence").resolve()
        for number, entry in enumerate(entries, 1):
            require(isinstance(entry, dict) and entry.get("requirement") in active,
                    "Evidence must identify an active requirement")
            path = self.root / entry["output"]
            file = path.resolve()
            require(evidence.is_relative_to(self.root) and not Path(entry["output"]).is_absolute()
                    and file.is_relative_to(evidence) and file.is_file()
                    and file.name not in ("index.md", "artifact.manifest"), "Evidence output must be a round log")
            outcome = entry.get("outcome", "passed")
            require(outcome in ("passed", "failed", "blocked"), "Invalid evidence outcome")
            command = line(entry["command"])
            require(command and "`" not in command, "Evidence command must be nonempty and backtick-free")
            records.append(["--id", f"E{number}", "--requirement", entry["requirement"],
                            f"--command={command}", "--outcome", outcome, "--output", str(file),
                            f"--verifier={line(model)}"])
            if outcome == "passed":
                passed.add(entry["requirement"])
        require(verdict != "PASS" or (passed == set(active) and
                all(entry.get("outcome", "passed") == "passed" for entry in entries)),
                "PASS requires passing evidence for every active requirement")
        return records

    def check(self, folder, state, model, output):
        index_name = "evidence/index.md"
        index = folder / index_name
        prepared = self.pending.get("checkIndexSha")
        try:
            self.check_local_paths("Harness evidence path", index, folder / "check-draft.json")
            self.require_seal(folder, state)
            records = self.evidence_records(folder, state, model, output)
            content, index_sha, prefixes = self.harness.render_evidence_index(state["round"], records)
            state["check"] = {"model": model, "verdict": output["verdict"], "summary": output["summary"]}
            files = {index_name: content, "check-draft.json": check_draft_text(state["check"])}
        except Exception as error:
            if prepared is not None:
                raise UnconfirmedOperation(f"Cannot recover the pending check evidence: {error}") from error
            raise
        require(prepared is None or prepared == index_sha, "Check evidence changed during recording",
                exception=UnconfirmedOperation)
        if prepared is None:
            try:
                current = digest_if_present(index)
            except OSError as error:
                raise UnconfirmedOperation(f"Cannot inspect the evidence index: {error}") from error
            # Legacy interruptions may contain a complete prefix of native records.
            require(current is None or current in prefixes, "Evidence index changed during recording",
                    exception=UnconfirmedOperation)
            self.pending["checkIndexBefore"] = current
            self.pending["checkIndexSha"] = index_sha
            self.save()
        before = {index_name: self.pending["checkIndexBefore"]}
        self.write_round_files(folder, files, before, "Harness check")
        try:
            verified = self.harness.call("evidence", "--round", state["round"], "verify")["index_sha"]
            require(verified == index_sha, "Evidence index changed after recording")
        except ValueError as error:
            raise UnconfirmedOperation(f"Cannot verify the recorded check evidence: {error}") from error
        state["evidenceSha"] = verified
        self.ask("REVIEWER", state)

    def reviewer(self, folder, state, model, output):
        require(model != state["workModel"], "Reviewer must use a different model from work")
        verdict = output.get("verdict")
        require(verdict in VERDICTS, "Reviewer verdict must be PASS, FAIL or BLOCKED")
        self.require_seal(folder, state)
        check = state["check"]
        require((folder / "check-draft.json").read_bytes() == check_draft_text(check).encode("utf-8"),
                "Check draft changed during review")
        verdict = max((verdict, check["verdict"]), key=VERDICTS.index)
        evidence = self.harness.call("evidence", "--round", state["round"], "verify")
        require(evidence["index_sha"] == state["evidenceSha"], "Evidence index changed during review")
        tree_field = f"artifact_tree_sha：{state['artifactTreeSha']}\n" if "artifactTreeSha" in state else ""
        report = (f"# Check\n\nartifact_sha：{state['artifactSha']}\n{tree_field}"
                  f"index_sha：{state['evidenceSha']}\n结论：{verdict}\n\n"
                  f"## Check ({line(check['model'])})\n{quoted(check['summary'])}\n\n"
                  f"## Reviewer ({line(model)})\n{quoted(output['summary'])}\n")
        hashes = self.write_round_files(folder, {"check.md": report}, {}, "Harness reviewer")
        status = self.harness.status()
        require(digest_if_present(folder / "check.md") == hashes["check.md"], "Final check changed during review",
                exception=UnconfirmedOperation)
        require(not status["anomalies"] and status["check_verdict"] == verdict, "Native check identity mismatch")
        state["checkSha"] = hashes["check.md"]
        if status["stage"] == "REWORK":
            state["failures"] += 1
            if state["failures"] < status["max_business_rework"]:
                self.emit("REWORK", "running", state, output={"verdict": verdict})
                return
            kind = "BLOCKED_STALL"
        else:
            require(status["stage"] in ("REVIEW", "BLOCKED"), "Unexpected native check stage")
            kind = "PASS" if verdict == "PASS" else "BLOCKED_CHECK"
        self.emit("REVIEW", "running", {**state, "kind": kind},
                  output={"verdict": verdict})

    def check_candidate(self, folder, state):
        self.check_frozen(folder, state)
        self.check_local_paths("Harness input path", RAW, PROCESSED)
        self.check_local_paths("Harness review path", folder / "check.md")
        frozen_input = read(folder / "input.md")
        require(read(self.root / PROCESSED) == frozen_input, "Processed input changed since the round was frozen")
        requirements(frozen_input)
        status = self.harness.status()
        raw_prefix = field(read(folder / "gate.md"), "raw_prefix_sha")
        require(raw_prefix and status["processed_cursor"] == state["revision"]
                and status.get("raw_prefix_sha") == raw_prefix, "Raw input changed since the gate")
        require(digest(folder / "check.md") == state["checkSha"], "Final check changed")
        if "artifactSha" in state:
            self.require_seal(folder, state)
            self.check_local_paths("Harness evidence path", folder / "evidence/index.md")
            evidence = self.harness.call("evidence", "--round", state["round"], "verify")
            require(evidence["index_sha"] == state["evidenceSha"], "Evidence index changed")

    def review(self, state):
        folder = self.root / RUNS / state["round"]
        plan = self.pending.get("reviewPlan")
        try:
            self.check_candidate(folder, state)
            self.check_local_paths("Native review path", REVIEW, DECISION)
        except (OSError, ValueError) as error:
            if plan is not None or "reviewBase" in self.pending:
                raise UnconfirmedOperation(f"Cannot resume the pending Harness review: {error}") from error
            raise
        if plan is None:
            before = {file.as_posix(): digest_if_present(self.root / file) for file in (REVIEW, DECISION)}
            compare_existing = ("reviewBase" in self.pending and
                                read(self.root / DECISION, "") != self.pending["reviewBase"])
            review, output = self.harness.render_review(state["round"], state["kind"],
                                                        compare_existing=compare_existing)
            after = {file: text_sha(content) for file, content in output.items()}
            require(not compare_existing or before == after, "Existing native review differs from the pending operation",
                    exception=UnconfirmedOperation)
            plan = self.pending["reviewPlan"] = {"before": before, "after": after, "files": output, "review": review}
            self.save()
        self.write_prepared_files(plan, "Native review")
        review = plan["review"]
        base = folder.relative_to(self.root).as_posix()
        acceptance = {"round": state["round"], "revision": state["revision"], "kind": state["kind"],
                      "inputPath": f"{base}/input.md", "checkPath": f"{base}/check.md"}
        if "evidenceSha" in state:
            acceptance.update(evidenceIndexPath=f"{base}/evidence/index.md",
                              evidenceIndexSha=state["evidenceSha"],
                              artifactDir=f"{base}/artifact", artifactSha=state["artifactSha"])
        if "artifactTreeSha" in state:
            acceptance["artifactTreeSha"] = state["artifactTreeSha"]
        self.emit("WAIT_HUMAN", "awaiting_human", {**state, "review": review}, output={
            "review": review, "reviewPath": REVIEW.as_posix(), "decisionPath": DECISION.as_posix(),
            "reviewText": plan["files"][REVIEW.as_posix()],
            "acceptance": acceptance,
            "allowedDecisions": ["approve", "reject"] if state["kind"] == "PASS" else ["reject"],
        })

    def write_prepared_files(self, plan, label):
        try:
            for file in plan["files"]:
                require(digest_if_present(self.root / file) in (plan["before"][file], plan["after"][file]),
                        f"{label} file changed during preparation: {file}", exception=UnconfirmedOperation)
            for file, content in plan["files"].items():
                current = digest_if_present(self.root / file)
                if current == plan["after"][file]:
                    continue
                require(current == plan["before"][file], f"{label} file changed during preparation: {file}",
                        exception=UnconfirmedOperation)
                write(self.root / file, content)
        except OSError as error:
            raise UnconfirmedOperation(f"Cannot write {label} files: {error}") from error

    def prepare_consume(self, review, *, release):
        if "consume" in self.pending:
            return
        rid = review["review_id"]
        history = Path("4_review/history") / rid
        self.check_local_paths("Native review path", RAW, REVIEW, DECISION, history)
        require(digest(self.root / REVIEW) == review["review_sha"], "Native review changed")
        draft = read(self.root / DECISION)
        require(field(draft, "review_id") == rid and field(draft, "决策") == "PENDING",
                "Native decision is not pending for this review")
        require(not os.path.lexists(self.root / history), "Review already archived")
        files = (REVIEW, DECISION) if release else (RAW, REVIEW, DECISION)
        plan = {
            "files": {str(file): (self.root / file).read_bytes().decode("utf-8") for file in files},
            "dirs": [history.as_posix()],
            "writes": {},
            "nativeOutputs": {},
        }
        if release:
            self.check_local_paths("Native release path", RELEASES)
            names = [path.name for path in (self.root / RELEASES).glob("release_*")
                     if path.is_dir() and re.fullmatch(r"release_\d{3,}", path.name)]
            target = RELEASES / f"release_{next_number(names):03d}"
            for relative in (target.as_posix(), f"{target.as_posix()}.tmp"):
                require(not os.path.lexists(self.root / relative), f"Native release path is already occupied: {relative}")
                plan["dirs"].append(relative)
        self.pending["consume"] = plan
        self.save()

    def record_consume_write(self, path, content):
        plan = self.pending["consume"]
        relative = path.relative_to(self.root)
        name = str(relative)
        if name not in plan["files"]:
            if relative.name in ("meta.md", "outcome.md") and relative.parent.as_posix() in plan["dirs"]:
                plan.setdefault("nativeOutputs", {})[relative.as_posix()] = text_sha(content)
                self.save()
            return
        expected = None if content is None else text_sha(content)
        hashes = plan.setdefault("writes", {}).setdefault(name, [])
        current = digest_if_present(path)
        require(current == text_sha(plan["files"][name]) or current in hashes,
                f"Native transaction file changed before writing: {name}", exception=UnconfirmedOperation)
        if expected not in hashes:
            hashes.append(expected)
            if content is None:
                key = f"{plan['dirs'][0]}/decision.claimed.md"
                plan.setdefault("nativeOutputs", {})[key] = current
            self.save()

    def verify_consumed_directory(self, directory, plan):
        outputs = plan["nativeOutputs"]
        relative = directory.relative_to(self.root)
        entries = {entry.name: entry for entry in directory.iterdir()}
        message = f"Native transaction directory differs from the recorded operation: {relative}"
        if relative.parent == RELEASES:
            stage = relative if relative.name.endswith(".tmp") else relative.with_name(f"{relative.name}.tmp")
            expected = outputs.get((stage / "meta.md").as_posix())
            metadata = "meta.md.tmp" if "meta.md.tmp" in entries and relative == stage else "meta.md"
            require(expected is not None and set(entries) == {"artifact", metadata}, message)
            self.check_local_paths("Native release path", entries[metadata])
            require(entries[metadata].is_file() and digest(entries[metadata]) == expected, message)
            self.verify_release_artifact(relative / "artifact", self.previous)
            return

        claimed = outputs.get(f"{relative.as_posix()}/decision.claimed.md")
        require(claimed is not None, message)
        outcome = outputs.get(f"{relative.as_posix()}/outcome.md")
        allowed = {"REVIEW.md": text_sha(plan["files"][str(REVIEW)]), "decision.claimed.md": claimed,
                   "outcome.md": outcome, "outcome.md.tmp": outcome}
        self.check_local_paths("Native history path", *entries.values())
        for name, entry in entries.items():
            require(allowed.get(name) is not None and entry.is_file() and digest(entry) == allowed[name], message)

    def restore_consume(self, *, replaying=False):
        plan = self.pending["consume"]
        files = plan["files"].copy()
        if any(Path(name).parent == RELEASES for name in plan["dirs"]):
            # Older approval journals included raw.md even though approval only reads it.
            files.pop(str(RAW), None)
        try:
            self.check_local_paths("Native transaction path", *files, *plan["dirs"])
            append = self.pending.get("inputAppend")
            if append is not None:
                try:
                    raw_sha = digest(self.root / RAW)
                except FileNotFoundError:
                    raw_sha = None
                require(raw_sha in (append["beforeSha"], append["afterSha"]),
                        "Raw input changed during message append", exception=UnconfirmedOperation)
            writes = plan.get("writes")
            original_hashes = {name: text_sha(content) for name, content in files.items()}

            def can_restore(name, current):
                if writes is None or current == original_hashes[name]:
                    return True
                if append and name == str(RAW) and current == append["afterSha"]:
                    return True
                return current in writes.get(name, [])

            for name in files:
                require(can_restore(name, digest_if_present(self.root / name)),
                        f"Native transaction file changed during recovery: {name}", exception=UnconfirmedOperation)
            directories = []
            for name in plan["dirs"]:
                path = self.root / name
                require(path.resolve().is_relative_to(self.root), "Native transaction path escaped workspace")
                if path.exists():
                    if replaying and "nativeOutputs" in plan:
                        self.verify_consumed_directory(path, plan)
                    directories.append(path)
            for path in directories:
                shutil.rmtree(path)
            for name, content in files.items():
                file = self.root / name
                current = digest_if_present(file)
                require(can_restore(name, current), f"Native transaction file changed during recovery: {name}",
                        exception=UnconfirmedOperation)
                if current != original_hashes[name]:
                    write(file, content)
        except (OSError, ValueError) as error:
            raise UnconfirmedOperation(f"Cannot restore the pending Harness review: {error}") from error

    def verify_release(self, result, state):
        release = result.get("release")
        require(isinstance(release, str) and release in self.pending["consume"]["dirs"]
                and re.fullmatch(r"5_release/release_\d{3,}", release), "Native release path changed during approval")
        self.verify_release_artifact(Path(release) / "artifact", state)

    def verify_release_artifact(self, artifact, state):
        self.check_local_paths("Native release path", artifact)
        tree_sha = artifact_tree_sha(self.root / artifact)
        released_sha, _ = self.harness.artifact_manifest(self.root / artifact)
        require(released_sha == state["artifactSha"], "Native release differs from the sealed artifact")
        require("artifactTreeSha" not in state or tree_sha == state["artifactTreeSha"],
                "Native release layout or mode differs from the sealed artifact")

    def decide(self):
        state = self.previous
        require(state["stage"] == "WAIT_HUMAN", "A decision requires a pending review")
        try:
            decision = self.request.get("decision")
            require(isinstance(decision, dict), "Decision must be an object")
            action = decision.get("action")
            require(action in ("approve", "reject"), "Decision action must be approve or reject")
            feedback = line(decision.get("feedback", ""))
            approve = action == "approve"
            require(approve or feedback, "Rejection requires feedback")
            require(not approve or state["kind"] == "PASS", "Only a PASS review can be approved")
        except ValueError as error:
            checkpoint = self.lookup(self.ledger["head"])["response"]["output"]
            self.emit("WAIT_HUMAN", "awaiting_human", state, output=checkpoint, error=str(error))
            return
        if approve:
            folder = self.root / RUNS / state["round"]
            self.check_candidate(folder, state)
        else:
            require(int(state["revision"].split()[-1]) < 999, "Harness input numbering exhausted")
        review = state["review"]
        self.prepare_consume(review, release=approve)
        decision_file = self.root / DECISION
        claimed = ("# 人工决策\n\n" + "".join(f"{key}：{value}\n" for key, value in review.items()) +
                   f"\n决策：{action.upper()}\n反馈：{feedback}\n")
        self.record_consume_write(decision_file, claimed)
        write(decision_file, claimed)
        result = self.harness.mutate("consume", record_write=self.record_consume_write)
        require(result.get("consumed"), "Native decision was not consumed")
        if approve:
            self.verify_release(result, state)
            self.emit("APPROVE", "completed", state, output=result)
        else:
            raw_file = self.root / RAW
            raw = read(raw_file) + "\n"
            self.record_consume_write(raw_file, raw)
            write(raw_file, raw)
            self.emit_input({
                "revision": result["new_input"], "round": None, "parent": state["round"], "failures": 0,
            }, output=result)


def main():
    for stream in (sys.stdin, sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8")
    command = sys.argv[1]
    if command == "_native39":
        script = Path(sys.argv[2])
        return load_native(script)["main"](sys.argv[3:])
    request = json.load(sys.stdin)
    if command == "probe":
        result = {"spiVersion": "1.0", "harnessVersion": PROTOCOL}
    else:
        require(command in ("start", "followup", "step", "checkpoint", "decide"), "Unknown SPI command")
        result = Adapter(request).invoke(command)
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (UnconfirmedOperation, subprocess.TimeoutExpired) as error:
        print(f"ORCH_RUNNER_RESULT_UNKNOWN: {error}", file=sys.stderr)
        sys.exit(75)
    except Exception as error:
        print(f"runner_adapter: {error}", file=sys.stderr)
        sys.exit(1)
