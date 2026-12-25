// What the Worker and the Artifact DO agree on (contracts/artifact-rpc.ts): the MCP write id grammar.
import { describe, expect, it } from "vitest";
import { MCP_WRITE_CLIENT_MIN, parseMcpWriteId } from "../../src/contracts/artifact-rpc.ts";

describe("MCP write ids", () => {
  it("use the wid grammar with a client of at least MCP_WRITE_CLIENT_MIN characters", () => {
    expect(parseMcpWriteId("run-0001.1")).toEqual({ client: "run-0001", n: 1 });
    expect(parseMcpWriteId(`${"c".repeat(MCP_WRITE_CLIENT_MIN)}.0`)).toEqual({
      client: "c".repeat(MCP_WRITE_CLIENT_MIN),
      n: 0,
    });
    expect(parseMcpWriteId(`${"c".repeat(62)}.1`)).not.toBeNull();
    for (const bad of [
      `${"c".repeat(MCP_WRITE_CLIENT_MIN - 1)}.1`,
      `${"c".repeat(63)}.1`,
      "run-0001",
      "run-0001.01",
      "run:0001.1",
      "@m:run-0001.1",
      7,
    ]) {
      expect(parseMcpWriteId(bad), String(bad)).toBeNull();
    }
  });
});
