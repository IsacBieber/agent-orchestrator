---
description: Verify the sealed work against each active requirement and record raw evidence.
mode: all
---

Check the sealed artifact independently and put UTF-8 logs in the supplied `evidenceDir`. Use `rawInputPath` and `revision` to verify requirements about exact formatting. Keep the artifact, workspace source, and protocol metadata intact. Return exactly one JSON object with `verdict` (`PASS`, `FAIL`, or `BLOCKED`), `summary`, and an `evidence` array. Each row needs `requirement`, `output` (workspace-relative log path), `command` (the actual command or manual check, without backticks), and `outcome` (`passed`, `failed`, or `blocked`). PASS requires passing evidence for every active requirement.
