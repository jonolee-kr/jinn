import { describe, expect, it } from "vitest";
import {
  completedStreamedBlockIds,
  shouldPreserveStreamedBlocks,
} from "../streamed-blocks.js";

describe("streamed block persistence", () => {
  it("preserves completed tool-bearing turns as fold evidence", () => {
    expect(
      shouldPreserveStreamedBlocks({
        quietPreempted: false,
        streamedBlocks: [
          { content: "PROGRESS-FIRST" },
          { content: "Used Bash", toolCall: "Bash" },
          { content: "PROGRESS-FINAL" },
        ],
      }),
    ).toBe(true);
  });

  it("preserves completed text-only turns as fold evidence", () => {
    expect(
      shouldPreserveStreamedBlocks({
        quietPreempted: false,
        streamedBlocks: [{ content: "just streaming text" }],
      }),
    ).toBe(true);
  });

  it("drops streamed blocks from interrupted or superseded turns", () => {
    expect(
      shouldPreserveStreamedBlocks({
        quietPreempted: true,
        streamedBlocks: [
          { content: "old progress" },
          { content: "Using Bash", toolCall: "Bash" },
        ],
      }),
    ).toBe(false);
  });

  it("drops only the exact streamed result row while preserving other evidence", () => {
    expect([...completedStreamedBlockIds({
      quietPreempted: false,
      rateLimited: false,
      result: "PROGRESS-FINAL",
      error: null,
      streamedBlocks: [
        { id: "interim", content: "PROGRESS-FIRST" },
        { id: "tool", content: "Used Bash", toolCall: "Bash" },
        { id: "duplicate", content: "PROGRESS-FINAL" },
      ],
    })]).toEqual(["interim", "tool"]);
  });

  it("does not whitespace-normalize final dedup", () => {
    expect([...completedStreamedBlockIds({
      quietPreempted: false,
      rateLimited: false,
      result: "same spacing",
      error: null,
      streamedBlocks: [{ id: "distinct", content: "same   spacing" }],
    })]).toEqual(["distinct"]);
  });

  /**
   * A streamed prose row that DIFFERS from the final result is promoted to a
   * durable message — that promotion is how stream-only text reached stored
   * transcripts. A row ending with the final result is not narration: it is the
   * final message plus stream-only leading junk, i.e. a superset duplicate. Drop
   * it and let the real final row stand. Content-shape only — no tag knowledge,
   * so it holds whether or not the junk carried markup.
   */
  it("drops a streamed row that is the final result plus leading junk (tagged)", () => {
    expect([...completedStreamedBlockIds({
      quietPreempted: false,
      rateLimited: false,
      result: "Reply",
      error: null,
      streamedBlocks: [{ id: "fused", content: "<suggestion>keep going</suggestion>Reply" }],
    })]).toEqual([]);
  });

  it("drops the same superset row when the junk carries no markup at all", () => {
    expect([...completedStreamedBlockIds({
      quietPreempted: false,
      rateLimited: false,
      result: "Leg 1 returned clean.",
      error: null,
      streamedBlocks: [{ id: "fused", content: "keep goingLeg 1 returned clean." }],
    })]).toEqual([]);
  });

  /**
   * KNOWN RESIDUAL, asserted rather than hidden. A standalone bare suggestion —
   * no markup, and not a superset of the final result — is indistinguishable
   * from genuine interim narration by content alone, so it is still preserved.
   * Nothing in this function can separate the two; do not read this as coverage.
   */
  it("still preserves a standalone bare row — indistinguishable from narration", () => {
    expect([...completedStreamedBlockIds({
      quietPreempted: false,
      rateLimited: false,
      result: "Reply",
      error: null,
      streamedBlocks: [{ id: "bare", content: "keep going" }],
    })]).toEqual(["bare"]);
  });

  /** The guard that matters most: genuine interim narration must survive. */
  it("preserves genuine interim narration that does not end with the final result", () => {
    expect([...completedStreamedBlockIds({
      quietPreempted: false,
      rateLimited: false,
      result: "Done.",
      error: null,
      streamedBlocks: [{ id: "narration", content: "Working on it…" }],
    })]).toEqual(["narration"]);
  });

  it("does not dedupe multiple fragments that merely concatenate to the final result", () => {
    expect([...completedStreamedBlockIds({
      quietPreempted: false,
      rateLimited: false,
      result: "first final",
      error: null,
      streamedBlocks: [
        { id: "first", content: "first" },
        { id: "tool", content: "Used Bash", toolCall: "Bash" },
        { id: "final", content: "final" },
      ],
    })]).toEqual(["first", "tool", "final"]);
  });
});
