import { afterEach, describe, expect, it, vi } from "vitest";
import {
  completedStreamedBlockIds,
  observePreservedInterimRows,
  repairInterimRowsFromTranscript,
  shouldPreserveStreamedBlocks,
  type StreamedBlockForPersistence,
} from "../streamed-blocks.js";
import { logger } from "../../shared/logger.js";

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

/**
 * Round 2. The `endsWith` rule above only catches a row that is a true SUPERSET
 * of the final result, and live interim rows are not that shape: they are
 * partial snapshots — stream-only junk plus a PREFIX of a reply, cut wherever
 * the row was last coalesced — so they end with nothing in particular, stay
 * preserved, and reach storage as durable messages.
 *
 * Three content-shape predicates have now failed on this, for three different
 * reasons, so these tests are built on provenance instead: the Claude CLI writes
 * its own transcript and this text is absent from it.
 */
describe("interim row repair against the CLI transcript", () => {
  /** Run a turn through the real pipeline: round 1 decides what survives, then
   *  the comparator repairs what it preserved. Rows must genuinely reach the
   *  comparator, not be handed to it by the test. */
  function settleTurn(args: {
    result: string;
    streamedBlocks: StreamedBlockForPersistence[];
    transcriptAssistantTexts: readonly string[] | undefined;
  }) {
    const preservedMessageIds = completedStreamedBlockIds({
      quietPreempted: false,
      rateLimited: false,
      result: args.result,
      error: null,
      streamedBlocks: args.streamedBlocks,
    });
    return {
      preservedMessageIds,
      ...repairInterimRowsFromTranscript({
        result: args.result,
        streamedBlocks: args.streamedBlocks,
        preservedMessageIds,
        transcriptAssistantTexts: args.transcriptAssistantTexts,
      }),
    };
  }

  /**
   * Production shape 1 — session b93cb189, ts 1785145266155, claude/opus-5.
   * A bare suggestion fused to the front of a snapshot of the final reply, cut
   * mid-word ("the stand"). ts 1785145281222 held the clean complete twin and
   * BOTH rows went durable. The junk here is the model's guess at the next user
   * turn; no markup, so nothing to strip by shape.
   */
  it("strips a bare suggestion fused to a mid-word snapshot of the final reply", () => {
    const finalReply = "Resolved cleanly. #129 accepted the standard and the parallel session stood down.";
    const { repairs } = settleTurn({
      result: finalReply,
      streamedBlocks: [{
        id: "snapshot",
        content: "this session drives, kill the other oneResolved cleanly. #129 accepted the stand",
      }],
      transcriptAssistantTexts: [finalReply],
    });
    expect(repairs).toEqual([{
      id: "snapshot",
      content: "Resolved cleanly. #129 accepted the stand",
      strippedPrefix: "this session drives, kill the other one",
      strippedChars: "this session drives, kill the other one".length,
    }]);
  });

  /**
   * Production shapes 2 and 3 — session 6fb2bfa9, ts 1785145228030 and
   * 1785145252480, in the multi-message turn they actually came from. Both rows
   * are LEGITIMATE pre-tool narration with a bare suggestion welded on the
   * front: deleting them would destroy real narration, which is why this repairs
   * rather than drops. Each must match its OWN message — narration for the first
   * does not prefix the second, and neither prefixes the final reply.
   *
   * The quoted production text is carried past the CTO's "…" elision; the rows
   * themselves ran longer than the excerpt.
   */
  it("strips fused junk from pre-tool narration, matching each row to its own message", () => {
    const narration1 = "The parallel session retracted its brief. Re-running the live-evidence check now.";
    const narration2 = "Criterion 6: GO. Both independent checks agree and nothing is outstanding.";
    const finalReply = "Both criteria are green. Nothing further is blocking the release.";
    const { repairs } = settleTurn({
      result: finalReply,
      streamedBlocks: [
        { id: "narration-1", content: " the criterion 6 checkThe parallel session retracted its brief" },
        { id: "tool", content: "Used Bash", toolCall: "Bash" },
        { id: "narration-2", content: "run the live-evidence checkCriterion 6: GO. Both independent checks agree" },
      ],
      transcriptAssistantTexts: [narration1, narration2, finalReply],
    });
    expect(repairs).toEqual([
      {
        id: "narration-1",
        content: "The parallel session retracted its brief",
        strippedPrefix: " the criterion 6 check",
        strippedChars: " the criterion 6 check".length,
      },
      {
        id: "narration-2",
        content: "Criterion 6: GO. Both independent checks agree",
        strippedPrefix: "run the live-evidence check",
        strippedChars: "run the live-evidence check".length,
      },
    ]);
  });

  /** The guard that matters most: clean narration is left byte-identical. */
  it("leaves genuine narration with no junk completely untouched", () => {
    const narration = "Reading the objective file before I touch anything.";
    const { repairs, declined } = settleTurn({
      result: "Done — the objective checks out.",
      streamedBlocks: [{ id: "clean", content: narration }],
      transcriptAssistantTexts: [narration, "Done — the objective checks out."],
    });
    expect(repairs).toEqual([]);
    expect(declined).toEqual([]);
  });

  /** Trailing whitespace on a repaired row survives: the kept portion is a
   *  byte-exact tail of the original, not a re-trimmed reconstruction. */
  it("keeps the retained portion byte-exact, trailing whitespace included", () => {
    const narration = "Checking the transcript for provenance before deciding.";
    const { repairs } = settleTurn({
      result: "All clear.",
      streamedBlocks: [{ id: "row", content: `junk textChecking the transcript for provenance\n\n` }],
      transcriptAssistantTexts: [narration],
    });
    expect(repairs[0]?.content).toBe("Checking the transcript for provenance\n\n");
  });

  /** Fail-open: an engine that writes no transcript, or one that has not flushed
   *  yet, must change nothing at all. */
  it("repairs nothing when the transcript is missing, unreadable, or unflushed", () => {
    const streamedBlocks = [{ id: "row", content: "keep goingResolved cleanly. #129 accepted the stand" }];
    for (const transcriptAssistantTexts of [undefined, [] as string[], [""]]) {
      const { repairs, declined, preservedMessageIds } = settleTurn({
        result: "Resolved cleanly. #129 accepted the standard.",
        streamedBlocks,
        transcriptAssistantTexts,
      });
      expect(repairs).toEqual([]);
      expect(declined).toEqual([]);
      expect([...preservedMessageIds]).toEqual(["row"]);
    }
  });

  /**
   * Zero match: the row shares nothing with the transcript. It could be entirely
   * stream-only OR real text the transcript has not flushed — and deleting on
   * that ambiguity is exactly where catastrophic loss would come from. Report it,
   * leave it alone, and let it settle as it would have before.
   */
  it("leaves a row that matches nothing alone, and never deletes it", () => {
    const { repairs, declined, preservedMessageIds } = settleTurn({
      result: "Something else entirely happened this turn.",
      streamedBlocks: [{ id: "orphan", content: "kill the other session and take over the branch" }],
      transcriptAssistantTexts: ["Something else entirely happened this turn."],
    });
    expect(repairs).toEqual([]);
    expect(declined).toEqual([{ id: "orphan", reason: "zero-match", bestMatchChars: 0, qualifyingMessages: 0 }]);
    expect([...preservedMessageIds]).toEqual(["orphan"]);
  });

  /**
   * Coincidence guard. A short overlap — here a sibling message opening with the
   * same few words the narration happens to end on — is refused rather than cut,
   * because cutting real narration off a durable row is unrecoverable while
   * declining to repair only leaves today's behaviour in place.
   */
  it("refuses a match shorter than the minimum and reports it instead of cutting", () => {
    const { repairs, declined } = settleTurn({
      result: "Finished.",
      streamedBlocks: [{ id: "narration", content: "Ran the suite twice. Let me check" }],
      transcriptAssistantTexts: ["Let me check the second failure before calling it flaky."],
    });
    expect(repairs).toEqual([]);
    expect(declined).toEqual([{ id: "narration", reason: "below-threshold", bestMatchChars: 12, qualifyingMessages: 0 }]);
  });

  /** Tool and media rows are preserved as evidence and their text is Jinn's own
   *  label, not model output. Never re-cut those. */
  it("never re-cuts a tool or media row", () => {
    const narration = "Used Bash to re-run the failing spec and capture the output.";
    const { repairs } = settleTurn({
      result: "Green.",
      streamedBlocks: [
        { id: "tool", content: "junkUsed Bash to re-run the failing spec", toolCall: "Bash" },
        { id: "media", content: "junkUsed Bash to re-run the failing spec", media: [{}] },
      ],
      transcriptAssistantTexts: [narration],
    });
    expect(repairs).toEqual([]);
  });

  /**
   * PARTIAL FLUSH. The turn produced two narration messages; only the first has
   * reached the transcript when the turn settles. Both open with the same long
   * phrase, so the unflushed row matches its SIBLING perfectly — a wrong-message
   * strip that would cut genuine leading content. Order-alignment removes the
   * class: row 1 consumes message 1, and row 2 then has no candidate left.
   */
  it("refuses a row whose own message has not flushed, even when a sibling shares its opening", () => {
    const flushed = "Re-running the live-evidence check on the first criterion.";
    // row-2's snapshot was cut INSIDE the phrase both messages share, so its tail
    // is a clean prefix of the flushed sibling — the wrong-message match.
    const { repairs, declined } = settleTurn({
      result: "Both criteria are green.",
      streamedBlocks: [
        { id: "row-1", content: "junk oneRe-running the live-evidence check on the first" },
        { id: "row-2", content: "junk twoRe-running the live-evidence check on the " },
      ],
      transcriptAssistantTexts: [flushed],
    });
    expect(repairs.map((repair) => repair.id)).toEqual(["row-1"]);
    expect(declined).toEqual([{ id: "row-2", reason: "no-candidate-message", bestMatchChars: 0, qualifyingMessages: 0 }]);
  });

  /**
   * AMBIGUITY REFUSES. Two messages of the same turn open with the same 24+ char
   * phrase and the row qualifies against both. There is no content-only way to
   * tell which one it came from, so it is refused — refusing costs today's
   * behaviour, cutting real content is unrecoverable.
   */
  it("refuses to strip when more than one message qualifies", () => {
    const { repairs, declined } = settleTurn({
      result: "Done.",
      streamedBlocks: [{ id: "row", content: "junkChecking the second criterion against the" }],
      transcriptAssistantTexts: [
        "Checking the second criterion against the live evidence now.",
        "Checking the second criterion against the archived run instead.",
      ],
    });
    expect(repairs).toEqual([]);
    expect(declined).toEqual([{ id: "row", reason: "ambiguous", bestMatchChars: 41, qualifyingMessages: 2 }]);
  });

  /** A row round 1 already dropped is not resurrected or rewritten — the
   *  comparator only ever touches rows that are about to become durable. */
  it("ignores rows the endsWith rule already dropped", () => {
    const finalReply = "Leg 1 returned clean and the branch is ready to merge.";
    const { repairs, declined, preservedMessageIds } = settleTurn({
      result: finalReply,
      streamedBlocks: [{ id: "superset", content: `keep going${finalReply}` }],
      transcriptAssistantTexts: [finalReply],
    });
    expect([...preservedMessageIds]).toEqual([]);
    expect(repairs).toEqual([]);
    expect(declined).toEqual([]);
  });
});

/**
 * The first deploy of the comparator is OBSERVE-ONLY: it computes the repair and
 * logs it, and writes nothing. Repairing rewrites stored bytes and a code
 * rollback does not put bytes back, so the irreversible path is made observable
 * before it is made irreversible. These tests pin the evidence the operator will
 * read to decide whether the mutating deploy is safe — if the log cannot tell
 * junk from real content, the observe-only run proves nothing.
 *
 * The absence of the write is asserted against a real DB in
 * `sessions/__tests__/messages-partial.test.ts`.
 */
describe("observe-only reporting", () => {
  const logged: string[] = [];
  const spy = vi.spyOn(logger, "info").mockImplementation((line: string) => { logged.push(line); });

  afterEach(() => { logged.length = 0; });
  afterEach(() => { spy.mockClear(); });

  function observe(args: {
    result: string;
    streamedBlocks: StreamedBlockForPersistence[];
    transcriptAssistantTexts: readonly string[];
  }): string[] {
    logged.length = 0;
    observePreservedInterimRows(
      "sess-1",
      { result: args.result, transcriptAssistantTexts: args.transcriptAssistantTexts },
      args.streamedBlocks,
      completedStreamedBlockIds({
        quietPreempted: false,
        rateLimited: false,
        result: args.result,
        error: null,
        streamedBlocks: args.streamedBlocks,
      }),
    );
    return [...logged];
  }

  /** Session id, row id, full character count, and the exact bytes that would be
   *  cut — without the prefix there is no way to judge junk from real content. */
  it("logs the session, row, character count and the exact stripped prefix", () => {
    const lines = observe({
      result: "Resolved cleanly. #129 accepted the standard and the parallel session stood down.",
      streamedBlocks: [{
        id: "snapshot",
        content: "this session drives, kill the other oneResolved cleanly. #129 accepted the stand",
      }],
      transcriptAssistantTexts: ["Resolved cleanly. #129 accepted the standard and the parallel session stood down."],
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("session=sess-1");
    expect(lines[0]).toContain("row=snapshot");
    expect(lines[0]).toContain("would-strip=39ch");
    expect(lines[0]).toContain('prefix="this session drives, kill the other one"');
    expect(lines[0]).toContain("observe-only — row left unchanged");
  });

  /** Capped on purpose: log files are less protected than the session DB. The
   *  count stays honest even when the reproduced text does not. */
  it("truncates a long stripped prefix but still reports its full length", () => {
    const junk = "x".repeat(500);
    const real = "Resolved cleanly and the branch is ready for review now.";
    const lines = observe({
      result: "Done.",
      streamedBlocks: [{ id: "row", content: `${junk}${real}` }],
      transcriptAssistantTexts: [real],
    });
    expect(lines[0]).toContain("would-strip=500ch");
    expect(lines[0]).toContain("…(truncated)");
    expect(lines[0]).toContain(`"${"x".repeat(200)}"`);
    expect(lines[0]).not.toContain("x".repeat(201));
  });

  /** Whitespace is where a bad cut hides, so the prefix is quoted and escaped
   *  rather than pasted raw into the line. */
  it("quotes the prefix so whitespace in a proposed cut stays visible", () => {
    const real = "The parallel session retracted its brief and stood down.";
    const lines = observe({
      result: "Done.",
      streamedBlocks: [{ id: "row", content: `\n  check\t${real}` }],
      transcriptAssistantTexts: [real],
    });
    expect(lines[0]).toContain('prefix="\\n  check\\t"');
  });

  /**
   * Each refusal category is logged distinctly. This is where a false positive
   * surfaces first, and one merged "declined" bucket would read as success —
   * an alignment exhaustion and a genuine no-overlap mean very different things.
   */
  it("logs every refusal category distinctly", () => {
    const flushed = "Re-running the live-evidence check on the first criterion.";
    expect(observe({
      result: "Both criteria are green.",
      streamedBlocks: [
        { id: "row-1", content: "junk oneRe-running the live-evidence check on the first" },
        { id: "row-2", content: "junk twoRe-running the live-evidence check on the " },
      ],
      transcriptAssistantTexts: [flushed],
    }).at(-1)).toContain("row=row-2 declined=no-candidate-message");

    expect(observe({
      result: "Something else entirely happened this turn.",
      streamedBlocks: [{ id: "orphan", content: "kill the other session and take over the branch" }],
      transcriptAssistantTexts: ["Something else entirely happened this turn."],
    })[0]).toContain("row=orphan declined=zero-match best-match=0ch");

    expect(observe({
      result: "Finished.",
      streamedBlocks: [{ id: "short", content: "Ran the suite twice. Let me check" }],
      transcriptAssistantTexts: ["Let me check the second failure before calling it flaky."],
    })[0]).toContain("row=short declined=below-threshold best-match=12ch");

    expect(observe({
      result: "Done.",
      streamedBlocks: [{ id: "ambi", content: "junkChecking the second criterion against the" }],
      transcriptAssistantTexts: [
        "Checking the second criterion against the live evidence now.",
        "Checking the second criterion against the archived run instead.",
      ],
    })[0]).toContain("row=ambi declined=ambiguous best-match=41ch qualifying=2");
  });

  it("says nothing at all for an engine that writes no transcript", () => {
    expect(observe({
      result: "Done.",
      streamedBlocks: [{ id: "row", content: "keep goingsomething the model said" }],
      transcriptAssistantTexts: [],
    })).toEqual([]);
  });
});
