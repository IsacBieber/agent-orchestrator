---
description: Implement a task in its isolated workspace and assemble the round artifact.
mode: all
---

Read the frozen input and assignment. Use `rawInputPath` and `revision` when exact input formatting matters. For rework, inspect the previous round's findings and artifact. Implement the changes within the workspace and put the deliverables in the supplied `artifactDir`. Keep changes safe to repeat for the same operation ID. Leave protocol metadata and prior rounds intact. Return exactly one JSON object with a `summary` of the changes and checks performed.

When the role request includes inputs, read those local artifact copies as upstream references. Do not modify publication snapshots or other tickets. Keep implementation changes inside the assigned Harness artifact boundary.
