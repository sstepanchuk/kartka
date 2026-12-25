// The people routes as data (U2; ARCHITECTURE 8, 9.4): each route's query parser, which runs before any I/O.
import { describe, expect, it } from "vitest";
import { parseDataJsonQuery } from "../../../src/routes/people/table.ts";

describe("the people routes", () => {
  it("parseDataJsonQuery", () => {
    expect(parseDataJsonQuery(new URLSearchParams(""))).toEqual({});
    expect(parseDataJsonQuery(new URLSearchParams("collection=tasks&since=0"))).toEqual({
      collection: "tasks",
      since: 0,
    });
    expect(parseDataJsonQuery(new URLSearchParams("collection=a/b/c&other=1"))).toEqual({ collection: "a/b/c" });
    expect(parseDataJsonQuery(new URLSearchParams("since=99999999999999999"))).toBeNull();
    // Paging: `after` is the last path of the previous page; in a feed it comes with that page's seq as since.
    expect(parseDataJsonQuery(new URLSearchParams("after=tasks/t9"))).toEqual({ after: "tasks/t9" });
    expect(parseDataJsonQuery(new URLSearchParams("collection=tasks&after=tasks/t9"))).toEqual({
      collection: "tasks",
      after: "tasks/t9",
    });
    expect(parseDataJsonQuery(new URLSearchParams("after=tasks"))).toBeNull();
    expect(parseDataJsonQuery(new URLSearchParams("after=a/1&after=a/2"))).toBeNull();
    expect(parseDataJsonQuery(new URLSearchParams("since=1&after=a/1"))).toEqual({ since: 1, after: "a/1" });
  });
});
