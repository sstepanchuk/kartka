// kartka_edit (ARCHITECTURE 9.3): exact replacements in one text file, files added or replaced, paths deleted, every
// other file kept; one new version through the publish pipeline. Refusals are returned (publish/refusal.ts).

import type { ArtifactId } from "@kartka/proto/ids";
import type { MemberCaller } from "../contracts/artifact-rpc.ts";
import { ASSET_ENTRY } from "../contracts/r2-keys.ts";
import type { PublishDeps } from "../deps.ts";
import type { Ok } from "../contracts/fault.ts";
import { checkBaseVersion, checkDataImages, ELIDED_NEW, isTextType, prepareFiles, type FileInput } from "./inputs.ts";
import { publishVersion, type PublishResult, type Target } from "./pipeline.ts";
import { decodeText, ELISION_MARKER_RE, readAsset } from "./read-cache.ts";
import { refused, type Refused } from "./refusal.ts";
import { baseMeta, missingFromBase } from "./sources.ts";

type EditInput = { old: string; new: string };

/** kartka_edit: replacements in one text file, files to add or replace, paths to delete; one new version. */
type EditRequest = {
  path?: string | undefined;
  edits?: readonly EditInput[] | undefined;
  files?: readonly FileInput[] | undefined;
  delete?: readonly string[] | undefined;
};

/** `keep` in kartka_edit without `replace: true`, which keeps every file it does not name anyway. */
const EDIT_KEEP = "kartka_edit keeps every file it does not change; drop keep (it is only for replace: true)";

/** Applies exact replacements in order; each `old` must occur exactly once in the text as it is at that point. */
export function applyEdits(text: string, edits: readonly EditInput[], path: string): Ok<{ text: string }> | Refused {
  let out = text;
  for (const [index, e] of edits.entries()) {
    if (e.old.length === 0) return refused("invalid", { path, index, reason: "old must not be empty" });
    const first = out.indexOf(e.old);
    if (first < 0) {
      return refused("edit_not_found", {
        path,
        index,
        reason: "old text does not occur; kartka_read {ref, find} shows the current text",
      });
    }
    if (out.indexOf(e.old, first + 1) >= 0) {
      let count = 0;
      for (let at = out.indexOf(e.old); at >= 0; at = out.indexOf(e.old, at + 1)) count++;
      return refused("edit_ambiguous", {
        path,
        index,
        occurrences: count,
        reason: "old text occurs more than once; include more surrounding text",
      });
    }
    out = out.slice(0, first) + e.new + out.slice(first + e.old.length);
  }
  return { ok: true, text: out };
}

/**
 * kartka_edit: replacements in one text file (`path`, default index.html), files added or replaced, paths deleted,
 * every other file kept; one new version through the same pipeline. Reads only the edited file and the files the
 * pipeline needs as text. Fails with `conflict` before touching R2 when base_version is already stale.
 */
export async function editArtifact(
  deps: PublishDeps,
  caller: MemberCaller,
  id: ArtifactId,
  baseVersion: number,
  req: EditRequest,
): Promise<Ok<PublishResult> | Refused> {
  const stale = checkBaseVersion(baseVersion);
  if (stale !== null) return stale;
  const edits = req.edits ?? [];
  const files = req.files ?? [];
  const deletes = req.delete ?? [];
  if (edits.length === 0 && files.length === 0 && deletes.length === 0) {
    return refused("invalid", { reason: "give edits, files or delete" });
  }
  if (req.path !== undefined && edits.length === 0) {
    return refused("invalid", { field: "path", reason: "path names the file that edits change; give edits too" });
  }
  const editPath = edits.length > 0 ? (req.path ?? ASSET_ENTRY) : null;
  const named = new Set<string>();
  for (const p of [...(editPath === null ? [] : [editPath]), ...files.map((f) => f.path), ...deletes]) {
    if (named.has(p))
      return refused("invalid", { path: p, reason: "each path at most once in path, files and delete" });
    named.add(p);
  }
  for (const f of files) {
    if (f.keep !== undefined) return refused("invalid", { path: f.path, reason: EDIT_KEEP });
  }
  if (deletes.includes(ASSET_ENTRY))
    return refused("invalid", { path: ASSET_ENTRY, reason: `${ASSET_ENTRY} cannot be deleted` });
  for (const [index, e] of edits.entries()) {
    if (ELISION_MARKER_RE.test(e.old)) {
      return refused("invalid", {
        path: editPath,
        index,
        reason:
          "old holds the elided-data marker from kartka_read, which is not in the stored file. Pick old text without it, " +
          "or read the file with raw: true.",
      });
    }
    if (ELISION_MARKER_RE.test(e.new)) return refused("invalid", { path: editPath, index, reason: ELIDED_NEW });
  }

  const got = await baseMeta(deps, caller, id, baseVersion);
  if (!got.ok) return got;
  const { meta } = got;
  for (const p of deletes) {
    if (!meta.manifest.some((m) => m.path === p))
      return refused("not_found", {
        path: p,
        reason: "no such file in this artifact; kartka_read {ref} lists the files",
      });
  }
  const inputs: FileInput[] = [...files];
  let baseEntry: string | undefined;
  if (editPath !== null) {
    const target = meta.manifest.find((m) => m.path === editPath);
    if (!target)
      return refused("not_found", {
        path: editPath,
        reason: "no such file in this artifact; kartka_read {ref} lists the files",
      });
    if (!isTextType(target.type))
      return refused("invalid", { path: editPath, reason: "only text files can be edited" });
    const raw = await readAsset(deps.bucket, meta, editPath);
    // A commit that landed meanwhile deletes base_version's objects: that is a conflict, not a missing file.
    if (!raw.ok) return missingFromBase(deps, caller, id, baseVersion, editPath);
    const text = decodeText(raw.bytes);
    if (editPath === ASSET_ENTRY) baseEntry = text;
    // Only the text the edits add is new: a photo already in the file does not block a fix elsewhere in it (15).
    for (const e of edits) {
      const photo = checkDataImages(editPath, e.new, deps.clean);
      if (photo !== null) return photo;
    }
    const edited = applyEdits(text, edits, editPath);
    if (!edited.ok) return edited;
    inputs.push({ path: editPath, text: edited.text });
  }
  for (const m of meta.manifest) if (!named.has(m.path)) inputs.push({ path: m.path, keep: true });
  const checked = new Set(editPath === null ? [] : [editPath]);
  const prepared = await prepareFiles(inputs, deps.clean, checked);
  if (!prepared.ok) return prepared;
  const target: Target = { kind: "replace", id, baseVersion, base: meta, baseEntry };
  return publishVersion(deps, caller, target, prepared.files);
}
