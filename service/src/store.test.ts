import { describe, expect, it } from "vitest";
import { type MessageRow, hasHeard, hearing, timeOf, upTo } from "./store.ts";

/** A message sent at `second` past the minute. */
const row = (id: string, second: number): MessageRow => ({
  id,
  chatJid: "",
  sender: "",
  content: "",
  timestamp: `2026-10-18 17:55:${String(second)}+01:00`,
  isFromMe: false,
  mediaType: "",
  fileLength: undefined,
});
const T = timeOf(row("", 20).timestamp);

describe("how far a Claude has heard (#183)", () => {
  it("tells the messages it was given from another in the same second", () => {
    const mark = hearing(upTo(0), [row("a", 10), row("b", 20), row("c", 20)]);
    expect(mark).toEqual({ heard: T, heardIds: ["b", "c"] });
    expect(hasHeard(mark, row("a", 10))).toBe(true);
    expect(hasHeard(mark, row("b", 20))).toBe(true);
    expect(hasHeard(mark, row("d", 20))).toBe(false);
    expect(hasHeard(mark, row("e", 21))).toBe(false);
  });

  it("adds to the second it is in, and never moves back", () => {
    const mark = hearing(upTo(0), [row("b", 20)]);
    expect(hearing(mark, [row("a", 10), row("d", 20)])).toEqual({
      heard: T,
      heardIds: ["b", "d"],
    });
    expect(hearing(mark, [])).toEqual(mark);
  });

  it("counts the whole second as heard when it holds no ids", () => {
    expect(hasHeard(upTo(T), row("d", 20))).toBe(true);
    expect(hearing(upTo(T), [row("d", 20)])).toEqual(upTo(T));
  });
});
