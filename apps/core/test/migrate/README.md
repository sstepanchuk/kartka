# Storage migration rehearsal

A storage migration (MG1, MG2, MG3: decision 124 Q6; `docs/DEV.md` 5) ships in its own release only after two
rehearsals pass. Both read an **item**: `items/<name>.ts`, whose default export is an `Item` (`item.ts`):

- `from`: the list lengths of the release it migrates from (the `schema_version` its DOs hold);
- `entries`: the entries it appends to `ARTIFACT_MIGRATIONS` and `SPACE_MIGRATIONS` (`src/do/schema.ts`), as src
  holds them or will hold them;
- `release(dump)`: a migrated DO's storage dump as the old release holds the same rows, the exact undo of the entries.

`items/noop.ts` adds one entry per class that changes no row: only `schema_version` goes up. It proves the harness.

## 1. Offline (vitest, workerd)

```sh
cd apps/core
KARTKA_CONFIG=../../kartka.config.example.json VITE_KARTKA_REHEARSE=<item> pnpm exec vitest run --config test/migrate/vitest.config.ts
```

Every storage compat file of `test/do/` runs on the frozen P0.4 seed with the item's lists (appended to src's while
src lacks them, src's own once it holds them; an edit of a shipped entry is refused). Each storage dump goes through
`release`, so every answer and every dump must still equal the goldens. Nothing is recorded in this mode.

`rehearse.test.ts` runs in the main suite: the no-op item on the seed, the release view, a purged DO that never
migrates, and the release's lists refusing each migrated DO (`schema_version N is newer than this code (M)`).

## 2. Local workerd, the real builds

```sh
node scripts/test/migrate-rehearse.ts [--new <ref>] [--old <tag>] [--item <name>] [--builds <dir>] [--state <dir>]
```

`--old` defaults to the newest `r-*` tag, `--new` to `HEAD`. Each ref is built in its own detached worktree under
`--builds` (`<ref>-<sha12>`, reused while clean; the bundle is `<ref>-<sha12>.bundle`), with the example config.
Both run on one state directory (`--state`, new or empty) in the Miniflare of the current tree:

1. OLD: cards with links (data, view, revoked, expiring), a member and the member's edit, a follow, data writes by the
   owner, a link and a page socket, an agent upload, a person upload, a trashed card; 23 reads, twice; stop.
2. NEW: every read but the two that serve the build's own files (the shell page, a page's HTML with its injected
   runtime) answers what OLD answered; every DO wakes at the new `schema_version`; with `--item`, `release` turns
   every new DO back into OLD's rows (tables, DDL, alarm, kv keys).
3. OLD again: each read that reaches a migrated class fails, the others answer as in 1, the runtime log holds the
   refusal per migrated class, and no row changes.
4. NEW again: the reads answer as in 2; a write, its read back and a new card work.

It prints `PASS`/`FAIL` lines and keeps `reads/<phase>.json` and `logs/<phase>.log` in the state directory (tokens
masked). Exit 0: every check passed; 1: one failed; 2: a usage error (an item whose `from` or `entries` do not match
the builds is one). Nothing reaches Cloudflare: the Access keys are made per run and every other outbound request is
refused.

## The no-op proof

From the repo root, on a throwaway branch that is never merged (`$T` is any new directory):

```sh
T=$TMPDIR/kartka-noop
git worktree add -b rehearse-noop "$T" HEAD
(cd "$T" && node -e '
const fs = require("node:fs"), f = "apps/core/src/do/schema.ts";
const entry = JSON.stringify("-- rehearsal no-op: schema_version goes up, no row changes\nSELECT 1;");
let s = fs.readFileSync(f, "utf8");
for (const name of ["ARTIFACT_MIGRATIONS", "SPACE_MIGRATIONS"]) {
  const end = s.indexOf("];", s.indexOf(`export const ${name}`));
  s = s.slice(0, end) + `  ${entry},\n` + s.slice(end);
}
fs.writeFileSync(f, s);' && git commit -qam "THROWAWAY: the rehearsal no-op migration (never merge)")

node scripts/test/migrate-rehearse.ts --old r-2026-12-24-pill --new rehearse-noop --item noop

(cd "$T" && pnpm install --offline --frozen-lockfile --trust-lockfile && KARTKA_CONFIG=kartka.config.example.json node scripts/build/build.ts \
  && cd apps/core && KARTKA_CONFIG=../../kartka.config.example.json VITE_KARTKA_REHEARSE=noop pnpm exec vitest run --config test/migrate/vitest.config.ts)

git worktree remove --force "$T" && git branch -D rehearse-noop
```

The script prints 21 `PASS` lines and exits 0; the offline run passes 5 files. The script keeps its own build of
`rehearse-noop` under `--builds` (`<tmp>/kartka-rehearse/builds` by default): remove it with
`git worktree remove --force <that dir>`. With the entry in one list only, run without `--item`: the reads of the other
class must keep answering in step 3.
