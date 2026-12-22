// The seam between publishing (publish.ts) and the image list (images/extract.ts), ARCHITECTURE 9.3 and 9.9. The
// design step froze these types (MODULES 11.1): publish.ts calls a `VersionExtras` from McpDeps, and the
// integration step wires builder C's `imageListExtras` into it.

/** One text file of a new version, decoded as UTF-8: inline, uploaded or kept from the base version. */
export type VersionText = { path: string; type: string; text: string };

/**
 * An extra R2 object that a version carries beside its files. publish.ts writes it to `assetPrefix(id, rev) + name`
 * before the commit, and it goes with the prefix. `name` starts with "_", which no asset path may (ASSET_PATH_RE),
 * so u.kartka never serves it and no manifest lists it.
 */
export type VersionExtra = { name: `_${string}`; body: string; contentType: string };

/** Pure and synchronous: the same texts, in the same order, give the same extras. */
export type VersionExtras = (texts: readonly VersionText[]) => readonly VersionExtra[];
