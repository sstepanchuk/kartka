# kartka — history

This folder holds frozen records of how kartka came to be: the clarifications made during design, the build records
of each stage, the run logs and the release records. They are not the source of truth. The current system is in
`docs/ARCHITECTURE.md`, the decisions with their status are in `docs/DECISIONS.md`, and the way to build, test and
release is in `docs/DEV.md`. The owner chose this home for the history (decision 124, Q9 a).

Rules:
- A record moves here whole, with its numbers and its words, so a citation such as "ARCHITECTURE 16 item 45" or
  "MODULES 18.1" still finds its place. The live docs and the code cite a record by its path here, such as
  "`docs/history/architecture-16.md` item 45" (`scripts/test/doc-refs.test.ts` checks it).
- After the move a record is not edited, except to fix a link that broke.
- New history is not written here. A new decision goes to `docs/DECISIONS.md`, and the other docs describe the system
  as it is.

The records here, each moved verbatim from the tree (at commit a9f76e2, unless the row says another); its old place
keeps a one-line pointer:

| Record | Was in | Here |
|---|---|---|
| Clarifications to DECISIONS.md and the change history | `docs/ARCHITECTURE.md`, section 16 (items 1–65) | `architecture-16.md` |
| The build records of the modules and stages | `docs/MODULES.md` (the records, sections 1–26) | `modules-records.md` |
| The run logs and the release records | `docs/DEV.md` (the probe's run results in 2, the cutover record in 5) | `dev-runs.md` |
| The prototype (its checks P1–P7) and the stages M1–M4 | `docs/ARCHITECTURE.md`, sections 13 and 14 (at commit c0b41c4) | `architecture-13-14.md` |
