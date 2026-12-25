// Builds the browser code (ARCHITECTURE 3.2, 3.4). Run with `pnpm build` (`node scripts/build/build.ts`; Node strips
// the types). Paths without a package are in apps/shell, the browser code it builds.
// - src/shell.ts -> static/shell.js (ES module, served as a static asset)
// - src/rt.ts    -> apps/core/src/generated/rt.gen.ts (IIFE source as a string; the Worker inlines it into agent
//   HTML). A .ts string module behaves the same under tsc, wrangler and Vitest, unlike a Text rule on .js.
// - packages/proto/src/page-api.ts -> apps/core/src/generated/kartka-d.gen.ts (kartka.d.ts text for the MCP `guide`).
// - src/viewer.ts + src/viewer/viewer.css -> apps/core/src/generated/viewer.gen.ts (ARCHITECTURE 9.7):
//   `VIEWER_VERSION` and, as default, one self-contained HTML document (the IIFE and the CSS inlined) that
//   the Worker serves as the MCP Apps resource ui://kartka/viewer-v1.
// - src/shell.css -> static/shell.css, minified (ARCHITECTURE 3.2, 9.15).
// - src/share/panel.ts + src/share/share.css -> static/share.<hash>.js and .css, the owner's share panel, loaded on
//   the first tap; their names go to src/generated/share.gen.ts for shell.js (ARCHITECTURE 9.16 item 2).
// - i18n/<code>.json -> static/l-<code>.<hash>.json, the chrome's words in each language but English, and
//   src/generated/locale.gen.ts (their hash and version) for shell.js (ARCHITECTURE 9.15, decision 121). The files
//   are checked first: the 15 languages of LOCALES, exactly the keys of the English tables, never Russian or
//   Belarusian.
// Each bundle is minified twice; shell.js and the viewer also shorten the property names of MANGLED_PROPS
// (build-lib.ts, ARCHITECTURE 3.2).
// First it runs scripts/configure.ts: apps/core/wrangler.jsonc, static/_headers, core's deploy.gen.ts and site's
// hosts.gen.ts (the hosts the browser code imports) come from kartka.config.json and kartka.state.json. `--from-wrangler` is passed by
// wrangler's build hook (apps/core/wrangler.jsonc: the one Worker serves static/ as its assets).
// Last it checks the size pins (sizes.ts), after every file is written: over a pin it exits with 3, so `pnpm measure`
// can still read the numbers. Any other failure exits with 1.
// The root `pnpm build`, `typecheck` and `test` run it once; the package scripts never do.
// Each output is a step of buildAll; every file goes through one writer (lib/fs.ts writeAtomic: a temp file and a
// rename, so a reader, a test or wrangler dev's watcher, never sees half a file).

import { build, transform, type BuildOptions, type Plugin } from "esbuild";
import { existsSync } from "node:fs";
import { readdir, readFile, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { configure } from "../configure.ts";
import { runMain } from "../lib/cli.ts";
import { writeAtomic } from "../lib/fs.ts";
import { EN, type Locale, LOCALES, localeTag, NEVER } from "../../apps/shell/src/shell/strings.ts";
import { SHARE_EN } from "../../apps/shell/src/share/words.ts";
import {
  encodeLocale,
  kartkaDts,
  escapeInlineScript,
  LOCALE_FILE_RE,
  SHARE_FILE_RE,
  SHARE_LOCALE_RE,
  shareLocaleProblems,
  localeProblems,
  localeSetProblems,
  MANGLE_LISTS,
  MANGLE_OWN,
  MANGLED_PROPS,
  mangleListProblems,
  mangleShared,
  mangleConflicts,
  mangleRegExp,
  VIEWER_MAX_BYTES,
  viewerDocument,
  CHAT_ONLY,
} from "./build-lib.ts";
import { measure, pinProblems, type Measured } from "./sizes.ts";

/** A path in the repository. */
const repo = (rel: string): string => fileURLToPath(new URL(`../../${rel}`, import.meta.url));
/** A path in apps/shell, the browser code this script builds. */
const root = (rel: string): string => repo(`apps/shell/${rel}`);
const STATIC = root("static/");
const SHELL_GEN = root("src/generated/");
const CORE_GEN = repo("apps/core/src/generated/");

// `wrangler types` runs the build hook too (WRANGLER_COMMAND=types), only so that the Worker's imports exist while it
// reads the entry's exports; it never ships a file. The root typecheck has just built, so that build stays. Every
// other command (deploy, dev) builds, and so does `types` when a generated module is missing.
const ENTRY_IMPORTS = [
  ...["rt.gen.ts", "viewer.gen.ts", "kartka-d.gen.ts", "deploy.gen.ts"].map((f) => `${CORE_GEN}${f}`),
  repo("packages/site/src/generated/hosts.gen.ts"),
];

const common: BuildOptions = {
  bundle: true,
  minify: true,
  platform: "browser",
  // Syntax floor for phones (iOS Safari 16+); tsc's target only governs type checking.
  target: ["es2022"],
  legalComments: "none",
  // Keep esbuild off the tsconfig files: it does not know target es2026 and needs nothing from them.
  tsconfigRaw: { compilerOptions: { verbatimModuleSyntax: true, strict: true } },
  logLevel: "warning",
};

/** The one writer: every file of the build, whole or not at all. */
const write = (dir: string, name: string, text: string): Promise<void> => writeAtomic(`${dir}${name}`, text);

/**
 * ASSETS deploys the whole directory: the files of an older build go. Only the exact pattern of the step's files,
 * never a temp file of another writer.
 */
async function prune(pattern: RegExp, keep: ReadonlySet<string>): Promise<void> {
  for (const f of await readdir(STATIC))
    if (pattern.test(f) && !keep.has(f)) await rm(`${STATIC}${f}`, { force: true });
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Buffer.from(digest).toString("hex").slice(0, 16);
}

/**
 * A second minify pass over a bundle (same tool, same syntax floor): the first pass leaves some joins and folds that
 * only show in its own output, about 50 to 90 bytes a bundle.
 */
async function reminify(code: string | undefined, name: string): Promise<string> {
  if (code === undefined) throw new Error(`${name} build produced no output`);
  return (await transform(code, { minify: true, target: common.target, legalComments: "none", logLevel: "warning" }))
    .code;
}

async function minifyCss(source: string): Promise<string> {
  return (await transform(source, { loader: "css", minify: true, logLevel: "warning" })).code;
}

// shell.js and the viewer shorten the property names of MANGLED_PROPS; rt does not (a page reaches its objects).
// First the check of the list (build-lib.ts): a word of proto, core or rt (the wire, the server, the frame's side of
// the bridge), or a name quoted in the browser sources, fails the build.
async function mangleGuard(): Promise<RegExp> {
  const sources = async (rel: string): Promise<string[]> => {
    const path = repo(rel);
    if (!existsSync(path))
      throw new Error(`the mangle source ${rel} is gone: update scripts/build/build-lib.ts (SHELL_SHARED, MANGLE_OWN)`);
    if (rel.endsWith(".ts")) return [await readFile(path, "utf8")];
    const files = (await readdir(path, { recursive: true })).filter(
      (f) => f.endsWith(".ts") && !f.startsWith("generated"),
    );
    return Promise.all(files.map((f) => readFile(`${path}/${f}`, "utf8")));
  };
  const texts = async (rels: readonly string[]): Promise<string[]> => (await Promise.all(rels.map(sources))).flat();
  const conflicts = [
    ...mangleListProblems(MANGLE_LISTS),
    ...mangleConflicts(MANGLED_PROPS, await texts(mangleShared(repo(""))), await texts(MANGLE_OWN)),
  ];
  if (conflicts.length > 0)
    throw new Error(
      `MANGLED_PROPS (scripts/build/mangle/) names that must not be shortened:\n  ${conflicts.join("\n  ")}`,
    );
  return mangleRegExp(MANGLED_PROPS);
}

/** A served set of locale files: `<prefix>-<code>.<hash>.json` each, under one hash over all of them. */
type LocaleSet = { files: Map<string, string> };

/**
 * One language table per file of `dir`, checked (`problems` of a file's JSON), encoded (`encode`) and served as
 * `<prefix>-<code>.<hash>.json`; then the generated module that names the hash. One hash over every served file names
 * them all: a change of any word renames them all, and a tab of an older release gets 404 for its old names, so it
 * stays English.
 */
async function localeStep(o: {
  dir: string;
  what: string;
  prefix: "l" | "s";
  pattern: RegExp;
  problems: (code: string, data: unknown) => string[];
  encode: (data: unknown) => string;
  module: (hash: string) => { name: string; text: string };
}): Promise<LocaleSet> {
  const codes = (await readdir(o.dir))
    .filter((f) => f.endsWith(".json"))
    .map((f) => f.slice(0, -5))
    .sort();
  const problems = localeSetProblems(codes, LOCALES, NEVER);
  const served = new Map<string, string>();
  for (const code of codes) {
    if (!(LOCALES as readonly string[]).includes(code) || code === "en") continue;
    let data: unknown;
    try {
      data = JSON.parse(await readFile(`${o.dir}${code}.json`, "utf8"));
    } catch (e) {
      problems.push(`${code}.json: ${e instanceof Error ? e.message : String(e)}`);
      continue;
    }
    const found = o.problems(code, data);
    problems.push(...found);
    if (found.length === 0) served.set(code, o.encode(data));
  }
  if (problems.length > 0) throw new Error(`${o.what}:\n  ${problems.join("\n  ")}`);
  const hash = (await sha256([...served].map(([code, body]) => `${code}\n${body}`).join("\n"))).slice(0, 8);
  const files = new Map([...served].map(([code, body]) => [`${o.prefix}-${code}.${hash}.json`, body]));
  await prune(o.pattern, new Set(files.keys()));
  for (const [name, body] of files) await write(STATIC, name, body);
  const m = o.module(hash);
  await write(SHELL_GEN, m.name, m.text);
  return { files };
}

// The chrome's languages (ARCHITECTURE 9.15, decision 121), before shell.js, which imports their hash. strings.ts
// imports nothing, so this needs no generated file.
async function chromeLocales(): Promise<LocaleSet> {
  const keys = Object.keys(EN);
  const version = (await sha256(keys.join("\n"))).slice(0, 8);
  return localeStep({
    dir: root("i18n/"),
    what: "apps/shell/i18n",
    prefix: "l",
    pattern: LOCALE_FILE_RE,
    problems: (code, data) => localeProblems(code, data, EN),
    encode: (data) => encodeLocale((data as { shell: Record<string, string> }).shell, keys, version),
    module: (hash) => ({
      name: "locale.gen.ts",
      text:
        `// Generated by scripts/build/build.ts from apps/shell/i18n and src/shell/strings.ts. Do not edit.\n` +
        `/** The hash in the name of every served locale file: /l-<code>.<hash>.json. */\n` +
        `export const LOCALE_HASH = ${JSON.stringify(hash)};\n` +
        `/** The version of the key order of EN that each served file carries as "v". */\n` +
        `export const LOCALE_VERSION = ${JSON.stringify(version)};\n`,
    }),
  });
}

// The share panel's words (ARCHITECTURE 9.16 item 3): one file per language, `s-<code>.<hash>.json`, that share.js
// fetches when the owner opens the panel on a phone in that language; no viewer and no link holder ever loads them. The
// tables are src/share/i18n (flat, the keys of SHARE_EN; a count's words are its forms by the language's plural
// category, words.ts Plural), checked as strictly as the chrome's; a file with a wrong key, form or slot fails the
// build (share.js would drop the whole table to English). Served as `{"v", "s": [the words in the key order]}`; the
// hash and the version go to src/generated/share-locale.gen.ts, which share.js imports.
async function shareLocales(): Promise<LocaleSet> {
  const keys = Object.keys(SHARE_EN);
  const version = (await sha256(keys.join("\n"))).slice(0, 8);
  return localeStep({
    dir: root("src/share/i18n/"),
    what: "apps/shell/src/share/i18n",
    prefix: "s",
    pattern: SHARE_LOCALE_RE,
    problems: (code, data) => shareLocaleProblems(code, data, SHARE_EN, localeTag(code as Locale)),
    encode: (data) => JSON.stringify({ v: version, s: keys.map((k) => (data as Record<string, unknown>)[k]) }),
    module: (hash) => ({
      name: "share-locale.gen.ts",
      text:
        `// Generated by scripts/build/build.ts from apps/shell/src/share. Do not edit.\n` +
        `/** The hash in the name of every served file of the share panel's words: /s-<code>.<hash>.json. */\n` +
        `export const SHARE_LOCALE_HASH = ${JSON.stringify(hash)};\n` +
        `/** The version of the key order of SHARE_EN that each file carries as "v". */\n` +
        `export const SHARE_LOCALE_VERSION = ${JSON.stringify(version)};\n`,
    }),
  });
}

// The shell's stylesheet, minified by the same tool as the viewer's (static/shell.css is generated).
async function shellCss(): Promise<string> {
  const css = await minifyCss(await readFile(root("src/shell.css"), "utf8"));
  await write(STATIC, "shell.css", css);
  return css;
}

/** The share panel's files: their served names (with the hash of their bytes) and texts. */
type SharePanel = { js: { name: string; text: string }; css: { name: string; text: string } };

// The owner's share panel (ARCHITECTURE 9.16 item 2): share.js and share.css, loaded by shell.js on the first tap, with
// the hash of their bytes in their names (served immutable, like the locale files). A second entry, not a split: code
// that both import would become a third chunk that every open loads. The same mangleCache as shell.js, so a shortened
// name means the same in both files; their contract (src/share/host.ts) is in mangleShared and never shortened.
async function sharePanel(mangleProps: RegExp, mangleCache: Record<string, string | false>): Promise<SharePanel> {
  const share = await build({
    ...common,
    entryPoints: [root("src/share/panel.ts")],
    format: "esm",
    write: false,
    mangleProps,
    mangleCache,
  });
  const js = await reminify(share.outputFiles?.[0]?.text, "share.js");
  Object.assign(mangleCache, share.mangleCache);
  // The building blocks first (the sheet's gesture, the popover), then the panel's own, as one file (transform resolves
  // no @import).
  const css = await minifyCss(
    (await readFile(root("src/ui/ui.css"), "utf8")) + "\n" + (await readFile(root("src/share/share.css"), "utf8")),
  );
  const panel = {
    js: { name: `share.${(await sha256(js)).slice(0, 8)}.js`, text: js },
    css: { name: `share.${(await sha256(css)).slice(0, 8)}.css`, text: css },
  };
  await prune(SHARE_FILE_RE, new Set([panel.js.name, panel.css.name]));
  await write(STATIC, panel.js.name, js);
  await write(STATIC, panel.css.name, css);
  await write(
    SHELL_GEN,
    "share.gen.ts",
    `// Generated by scripts/build/build.ts from apps/shell/src/share. Do not edit.\n` +
      `/** The served paths of the share panel's module and stylesheet (hashed, immutable). */\n` +
      `export const SHARE_JS = ${JSON.stringify(`/${panel.js.name}`)};\n` +
      `export const SHARE_CSS = ${JSON.stringify(`/${panel.css.name}`)};\n`,
  );
  return panel;
}

/** shell.js's bundle, with or without the share panel's real paths (`stubShare`: see shellNames). */
function shellBuild(
  mangleProps: RegExp,
  mangleCache: Record<string, string | false>,
  stubShare = false,
): ReturnType<typeof build> {
  return build({
    ...common,
    entryPoints: [root("src/shell.ts")],
    format: "esm",
    outfile: root("static/shell.js"),
    write: false,
    mangleProps,
    mangleCache,
    dropLabels: [...CHAT_ONLY],
    // import(SHARE_JS) stays a request of the page.
    external: ["/share.*"],
    plugins: stubShare ? [SHARE_GEN_STUB] : [],
  });
}

/** The share panel's paths before the panel is built: shell.js's names do not depend on them. */
const SHARE_GEN_STUB: Plugin = {
  name: "share-gen-stub",
  setup(b) {
    b.onResolve({ filter: /\/generated\/share\.gen\.ts$/ }, () => ({
      path: "share.gen.ts",
      namespace: "share-gen-stub",
    }));
    b.onLoad({ filter: /.*/, namespace: "share-gen-stub" }, () => ({
      contents: 'export const SHARE_JS = "";\nexport const SHARE_CSS = "";\n',
      loader: "ts",
    }));
  },
};

/**
 * shell.js, which every visitor loads, takes the short names first: a bundle of it (its output unused, the share
 * panel's paths stubbed) fills the mangle cache before the share panel adds the names of its own. Else the panel's
 * names would take short names that shell.js then lacks (item B28).
 */
async function shellNames(mangleProps: RegExp, mangleCache: Record<string, string | false>): Promise<void> {
  Object.assign(mangleCache, (await shellBuild(mangleProps, mangleCache, true)).mangleCache);
}

async function shellJs(mangleProps: RegExp, mangleCache: Record<string, string | false>): Promise<string> {
  const shell = await shellBuild(mangleProps, mangleCache);
  const js = await reminify(shell.outputFiles?.[0]?.text, "shell.js");
  await write(STATIC, "shell.js", js);
  return js;
}

async function rtModule(): Promise<string> {
  const rt = await build({ ...common, entryPoints: [root("src/rt.ts")], format: "iife", write: false });
  const inline = escapeInlineScript(await reminify(rt.outputFiles?.[0]?.text, "rt"));
  await write(
    CORE_GEN,
    "rt.gen.ts",
    `// Generated by scripts/build/build.ts from apps/shell/src/rt.ts. Do not edit.\n` +
      `export const RT_VERSION = ${JSON.stringify(await sha256(inline))};\n` +
      `export default ${JSON.stringify(inline)};\n`,
  );
  return inline;
}

async function kartkaDModule(): Promise<void> {
  const pageApi = await readFile(repo("packages/proto/src/page-api.ts"), "utf8");
  await write(
    CORE_GEN,
    "kartka-d.gen.ts",
    `// Generated by scripts/build/build.ts from packages/proto/src/page-api.ts. Do not edit.\n` +
      `export default ${JSON.stringify(kartkaDts(pageApi))};\n`,
  );
}

// The chat viewer: same bundling as rt (an IIFE inlined into a document), and its CSS minified by the same tool.
async function viewerModule(mangleProps: RegExp): Promise<string> {
  const viewer = await build({
    ...common,
    entryPoints: [root("src/viewer.ts")],
    format: "iife",
    write: false,
    mangleProps,
  });
  const js = await reminify(viewer.outputFiles?.[0]?.text, "viewer");
  const css = await minifyCss(await readFile(root("src/viewer/viewer.css"), "utf8"));
  const html = viewerDocument(css.trim(), js);
  const bytes = new TextEncoder().encode(html).byteLength;
  if (bytes > VIEWER_MAX_BYTES) throw new Error(`viewer document is ${bytes} bytes, over ${VIEWER_MAX_BYTES}`);
  await write(
    CORE_GEN,
    "viewer.gen.ts",
    `// Generated by scripts/build/build.ts from apps/shell/src/viewer.ts and src/viewer/viewer.css. Do not edit.\n` +
      `export const VIEWER_VERSION = ${JSON.stringify(await sha256(html))};\n` +
      `export default ${JSON.stringify(html)};\n`,
  );
  return html;
}

/** Every step in order (shell.js imports what the locale and share steps generate); the sizes of what was written. */
async function buildAll(): Promise<{ summary: string; measured: Measured[] }> {
  const mangleProps = await mangleGuard();
  const locales = await chromeLocales();
  const shareWords = await shareLocales();
  const css = await shellCss();
  const mangleCache: Record<string, string | false> = {};
  await shellNames(mangleProps, mangleCache);
  const panel = await sharePanel(mangleProps, mangleCache);
  const shell = await shellJs(mangleProps, mangleCache);
  const rt = await rtModule();
  await kartkaDModule();
  const viewer = await viewerModule(mangleProps);
  const viewerBytes = new TextEncoder().encode(viewer).byteLength;
  return {
    summary:
      `shell.js, shell.css, ${panel.js.name} (${panel.js.text.length} bytes), ${panel.css.name}, ${locales.files.size} locale files, ` +
      `${shareWords.files.size} share locale files, rt.gen.ts (${rt.length} bytes), kartka-d.gen.ts and viewer.gen.ts (${viewerBytes} bytes) built`,
    measured: measure({
      shellJs: shell,
      shellCss: css,
      shareJs: panel.js.text,
      shareCss: panel.css.text,
      rt,
      viewer,
      locales: locales.files,
      shareLocales: shareWords.files,
    }),
  };
}

async function main(argv: readonly string[]): Promise<number> {
  const fromWrangler = argv.includes("--from-wrangler");
  if (fromWrangler && process.env["WRANGLER_COMMAND"] === "types" && ENTRY_IMPORTS.every((f) => existsSync(f))) {
    console.log("wrangler types: the build in place is kept (pnpm build makes a new one)");
    return 0;
  }
  let source: string;
  try {
    source = (await configure({ fromWrangler })).source;
  } catch (e) {
    // A config problem is the person's to fix; print what to fix, not a stack trace.
    console.error(`configure: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
  const built = await buildAll();
  console.log(`${source}: ${built.summary}`);
  // The size pins, on the texts just written (the same numbers `pnpm measure` reads back from the files).
  const over = pinProblems(built.measured);
  if (over.length > 0) {
    console.error(
      `over a size pin (every file is written; pnpm measure --no-build shows all pins):\n  ${over.join("\n  ")}`,
    );
    return 3;
  }
  return 0;
}

runMain(import.meta, "build", main);
