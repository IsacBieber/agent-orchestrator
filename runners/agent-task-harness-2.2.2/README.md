# Agent Task Harness 2.2.2 runner

The manifest discovers the Python adapter. The adapter uses the ticket checkout's own `2_tools/harness.py` and requires protocol 2.2.2. Keep that file fixed while the ticket is open. The adapter records its hash before advancing a ticket.

1. Use a checkout of [IsacBieber/Agent-Friendly-Repo-Structure](https://github.com/IsacBieber/Agent-Friendly-Repo-Structure) at Harness 2.2.2. Copy this pack's `runner.manifest.json` to the checkout root and `2_tools/runner_adapter.py` beside its existing `2_tools/harness.py`.
2. Commit the drop-in files and keep `1_input/raw.md` in UTF-8 with LF endings. Exclude `.agent-orchestrator/` from Git. Point `orch --root` at the checkout and use `--runners /path/to/checkout/runner.manifest.json` to discover its manifest. If needed, set `command` to the absolute Python 3.9+ executable in the manifest.
3. Configure a role executor and at least two model IDs. Submit a ticket with runner ID `agent-task-harness-2.2.2`. A checkout with no open native review can serve as the source for new tickets.

## Role contract

Role requests include workspace-relative input and assignment paths, the active requirements, and artifact and evidence directories. Use `rawInputPath` with `revision` to read the original quoted input when exact formatting matters. Rework includes references to the previous round and keeps the same requirement snapshot. Before appending a message, the adapter records the expected raw result and the current processed input. During recovery, it checks these fingerprints before accepting the append. It turns each new input section into one active requirement and records the expected processed input before writing it. It removes commented template examples and checks the pinned raw input before accepting a gate verdict.

Each requirement uses a unique ID, including superseded entries. New IDs skip markers that already appear in earlier text, since Harness 2.2.2 binds evidence to the first line containing the marker. A duplicate ID or an existing active ID referenced before its requirement row stops processing before the cursor advances. Appending a revision preserves literal comment syntax in existing requirement rows. Each evidence row must refer to a specific requirement.

| Role | JSON `output` |
| --- | --- |
| `gate` | `{ "verdict": "ADMIT", "summary": "…" }` or verdict `BLOCKED`. |
| `work` | `{ "summary": "…" }` after writing deliverables into `artifactDir`. |
| `check` | `{ "verdict": "PASS", "summary": "…", "evidence": [...] }`. Each row has a `requirement` ID, workspace-relative `output` log path under `evidenceDir`, `command` and optional `outcome`. |
| `reviewer` | `{ "verdict": "PASS", "summary": "…" }` after independently examining the check and artifact. |

Check and reviewer accept `PASS`, `FAIL`, and `BLOCKED`. Evidence outcomes are `passed` (default), `failed`, or `blocked`. PASS requires passing evidence for each active requirement. The reviewer receives `evidenceIndexPath`, `evidenceIndexSha`, and `artifactSha` for the candidate under review. The adapter checks the draft at `checkPath` against its committed record before using the reviewer's result. The reviewer uses a different model from work and can lower a verdict to FAIL or BLOCKED. FAIL creates a new round up to the configured consecutive-failure limit. Gate blocks use the native `BLOCKED_CHECK` review identity so they can be rejected.

`checkpoint` reports the frozen review and its allowed decisions. Its `acceptance` field identifies the round, input and final check. When checks ran, it also identifies the evidence index and sealed artifact, with paths relative to the ticket workspace. Send `{"action":"approve"}` for a PASS review, or `{"action":"reject","feedback":"…"}` to process new input in the same ticket. Before review and approval, the adapter compares the current processed requirements with the frozen round input and rechecks the gate's raw input prefix. A followup while awaiting review archives that review as stale and opens a new revision. Native approval publishes under `5_release/`. To integrate a Git release, commit reviewed files in the ticket worktree and merge its branch into the source checkout.

If a decision is malformed or attempts an unsupported action, the adapter reports the error and keeps the review pending. Fetch the current checkpoint before correcting the decision.

Creating a review records the native output and the two review files' original hashes before writing. An interrupted operation can finish writing its prepared review. Consuming a decision also records the file contents it may change during approval or rejection. Recovery preserves later edits that differ from the recorded versions and reports an unconfirmed operation.

Before a replay removes a release or a review archive, it verifies the existing output against the pending operation. Changes to the output, and partial releases without identifying metadata, require reconciliation before replay can proceed.

An interrupted round setup or gate step reuses matching processed input, round input, assignment, gate and metadata files. A conflicting file is preserved and the operation remains open for reconciliation.

Work records the artifact checksum and directory layout before writing its seal. Retries require that same artifact, and later stages verify the written manifest against the seal.

Check records the native evidence index fingerprint before writing the index and draft. If the index, a referenced log, or the reviewer's final check report changes during an interruption, recovery preserves the files and waits for reconciliation.

For failed rounds recorded with a report fingerprint, the adapter verifies the report, its evidence and the sealed artifact before opening business rework. Restore matching contents before retrying an interrupted rework operation.

The native seal records file contents. For candidates created with this adapter version, `artifactTreeSha` also records the directory layout, including empty directories, and filesystem-reported modes below the artifact root. The adapter checks both fingerprints before approval and on the released copy. Artifact paths must fit on one line in the native manifest. A release mismatch rolls back that release and restores the pending review. Approval rollback preserves the raw input. If rollback cannot finish, the scheduler keeps the approval operation unconfirmed for recovery with its original ID.
