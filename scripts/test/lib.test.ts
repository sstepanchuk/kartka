// scripts/lib/: the flag parser, the entry wrapper, the atomic writer and the JSON reader.

import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isYes, parseFlags, runMain, UserError } from "../lib/cli.ts";
import { readJson, writeAtomic } from "../lib/fs.ts";
import { tail } from "../lib/run.ts";

const SPEC = { "dry-run": "bool", name: "value", host: "list" } as const;

describe("parseFlags", () => {
  it("reads each kind, in both spellings when spaced", () => {
    expect(parseFlags([], SPEC)).toEqual({ "dry-run": false, name: undefined, host: [] });
    expect(parseFlags(["--dry-run", "--name=a", "--host=x", "--host=y"], SPEC)).toEqual({
      "dry-run": true,
      name: "a",
      host: ["x", "y"],
    });
    expect(parseFlags(["--name", "a", "--host", "x"], SPEC, { spaced: true })).toEqual({
      "dry-run": false,
      name: "a",
      host: ["x"],
    });
    // A value may hold "=" and spaces; only the first "=" splits.
    expect(parseFlags(["--name=a=b c"], SPEC)).toMatchObject({ name: "a=b c" });
  });

  it("answers help for -h or --help anywhere, before any mistake", () => {
    expect(parseFlags(["--bogus", "-h"], SPEC)).toBe("help");
    expect(parseFlags(["--help"], SPEC)).toBe("help");
  });

  it("refuses with the flag's name only, never its value", () => {
    const refusal = (argv: string[], spaced = false): string => {
      try {
        parseFlags(argv, SPEC, { spaced, usage: "usage: x" });
      } catch (e) {
        expect(e).toBeInstanceOf(UserError);
        return (e as Error).message;
      }
      throw new Error("no refusal");
    };
    expect(refusal(["--bogus=secret-value"])).toBe("unknown argument --bogus\nusage: x");
    expect(refusal(["secret-value"])).toBe("unknown argument: a value without its --flag\nusage: x");
    expect(refusal(["-x"])).toBe("unknown argument -x\nusage: x");
    expect(refusal(["--name"])).toBe('write --name=<value>, with "="\nusage: x');
    expect(refusal(["--name"], true)).toBe("--name needs a value\nusage: x");
    expect(refusal(["--name", "--dry-run"], true)).toBe("--name needs a value\nusage: x");
    expect(refusal(["--name="])).toBe("--name needs a value\nusage: x");
    expect(refusal(["--name=a", "--name=b"])).toBe("--name is given twice\nusage: x");
    expect(refusal(["--dry-run=yes"])).toBe("--dry-run takes no value\nusage: x");
    for (const argv of [["--bogus=secret-value"], ["secret-value"]]) expect(refusal(argv)).not.toContain("secret");
  });
});

describe("runMain", () => {
  it("runs nothing when the module is not the entry", () => {
    let ran = false;
    runMain({ ...import.meta, main: false }, "x", () => {
      ran = true;
      return 0;
    });
    expect(ran).toBe(false);
  });
});

describe("isYes and tail", () => {
  it("takes only y or yes as a yes", () => {
    for (const a of ["y", "Y", "yes", " YES "]) expect(isYes(a)).toBe(true);
    for (const a of ["", "n", "ye", "yes please", "1"]) expect(isYes(a)).toBe(false);
  });

  it("keeps the last lines", () => {
    expect(tail("a\nb\nc\n", 2)).toBe("b\nc");
  });
});

describe("writeAtomic and readJson", () => {
  it("writes a whole file, makes its directory and leaves no temp file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kartka-lib-"));
    const path = join(dir, "a", "b.json");
    await writeAtomic(path, '{"x":1}\n');
    await writeAtomic(path, '{"x":2}\n');
    expect(await readFile(path, "utf8")).toBe('{"x":2}\n');
    expect(await readdir(join(dir, "a"))).toEqual(["b.json"]);
    expect(await readJson(path)).toEqual({ x: 2 });
  });

  it("leaves no temp file when the rename fails", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kartka-lib-"));
    // A directory in the file's place: the write of the temp file works, the rename does not.
    await writeAtomic(join(dir, "taken", "inner"), "x");
    await expect(writeAtomic(join(dir, "taken"), "y")).rejects.toThrow();
    expect((await readdir(dir)).sort()).toEqual(["taken"]);
  });

  it("names the file in a refusal, and leaves out the parser's text for a secret file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kartka-lib-"));
    const path = join(dir, "keys.json");
    await writeFile(path, '{"K_LINK": "secret-key-text"');
    await expect(readJson(path)).rejects.toThrow(new RegExp(`^${path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}: `));
    await expect(readJson(path, { secret: true })).rejects.toThrow(`${path} is not valid JSON`);
    await expect(readJson(path, { secret: true })).rejects.toBeInstanceOf(UserError);
    await expect(readJson(join(dir, "missing.json"))).rejects.toThrow(/missing\.json: ENOENT/);
  });
});
