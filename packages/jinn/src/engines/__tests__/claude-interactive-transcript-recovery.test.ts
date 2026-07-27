import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// node-pty loads a native module at import time (fails on CI); the recovery
// helpers are pure-JS, so mock it to keep this test focused + portable.
import { vi } from "vitest";
vi.mock("node-pty", () => ({ spawn: vi.fn() }));

import {
  assistantTextsFromTranscriptContent,
  findTranscriptForSession,
  lastAssistantTextFromTranscript,
} from "../claude-interactive.js";
import {
  completedStreamedBlockIds,
  repairInterimRowsFromTranscript,
} from "../../gateway/streamed-blocks.js";

/** Write a minimal Claude transcript (JSONL) with the given assistant texts in order. */
function writeTranscript(dir: string, sessionId: string, assistantTexts: string[]): string {
  const lines: string[] = [];
  lines.push(JSON.stringify({ type: "user", message: { role: "user", content: "hi" } }));
  for (const text of assistantTexts) {
    lines.push(JSON.stringify({
      type: "assistant",
      message: { role: "assistant", content: [{ type: "text", text }], usage: { input_tokens: 10, output_tokens: 5 } },
    }));
  }
  const file = path.join(dir, `${sessionId}.jsonl`);
  fs.writeFileSync(file, lines.join("\n") + "\n");
  return file;
}

describe("transcript recovery (lost Stop hook → backfill from disk)", () => {
  it("extracts the LAST assistant text block from a transcript", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jinn-tr-"));
    const file = writeTranscript(tmp, "sess-1", ["first turn", "middle turn", "FINAL turn"]);
    expect(lastAssistantTextFromTranscript(file)).toBe("FINAL turn");
  });

  it("can filter recovered assistant text to the current turn by timestamp", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jinn-tr-"));
    const file = path.join(tmp, "timed.jsonl");
    fs.writeFileSync(file, [
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-06-16T10:00:00.000Z",
        message: { role: "assistant", content: [{ type: "text", text: "previous" }] },
      }),
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-06-16T10:00:10.000Z",
        message: { role: "assistant", content: [{ type: "text", text: "current" }] },
      }),
    ].join("\n") + "\n");

    expect(lastAssistantTextFromTranscript(file, Date.parse("2026-06-16T10:00:05.000Z"))).toBe("current");
    expect(lastAssistantTextFromTranscript(file, Date.parse("2026-06-16T10:00:11.000Z"))).toBeUndefined();
  });

  it("does not timestamp-filter untimed assistant rows", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jinn-tr-"));
    const file = writeTranscript(tmp, "untimed", ["previous"]);
    expect(lastAssistantTextFromTranscript(file, Date.now())).toBeUndefined();
  });

  it("returns undefined for a transcript with no assistant text", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jinn-tr-"));
    const file = path.join(tmp, "empty.jsonl");
    fs.writeFileSync(file, JSON.stringify({ type: "user", message: { content: "hi" } }) + "\n");
    expect(lastAssistantTextFromTranscript(file)).toBeUndefined();
  });

  it("returns undefined for a missing file (no throw)", () => {
    expect(lastAssistantTextFromTranscript("/nonexistent/path.jsonl")).toBeUndefined();
  });

  /**
   * This reader reconstructs assistant text itself, joining a message's text
   * blocks with NO separator — so a reasoning block can straddle two blocks and
   * is only detectable after the join. Stripping here rather than at each caller
   * covers both of them: the mid-turn lost-Stop watchdog and the post-settle
   * backfill.
   */
  it("strips a thinking block that straddles two text blocks of one message", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jinn-tr-"));
    const file = path.join(tmp, "straddle.jsonl");
    fs.writeFileSync(file, JSON.stringify({
      type: "assistant",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "<thinking>private" },
          { type: "text", text: " reasoning</thinking>The real answer." },
        ],
      },
    }) + "\n");
    expect(lastAssistantTextFromTranscript(file)).toBe("The real answer.");
  });

  /**
   * Regression guard for a latent bug: stripping happens BEFORE the emptiness
   * check, so a message that was entirely reasoning is skipped rather than
   * returned. Both callers gate on this result, and the lost-Stop watchdog used
   * to pass its gate on unstripped text and then settle the turn with no text.
   */
  it("skips a reasoning-only message and recovers the last one with real content", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jinn-tr-"));
    const file = writeTranscript(tmp, "sess-thinking", [
      "the real answer",
      "<thinking>only private reasoning here</thinking>",
    ]);
    expect(lastAssistantTextFromTranscript(file)).toBe("the real answer");
  });

  it("locates a transcript by session id via the cwd-slug heuristic", () => {
    const projects = fs.mkdtempSync(path.join(os.tmpdir(), "jinn-proj-"));
    const home = "/Users/test/.jinn";
    const slugDir = path.join(projects, home.replace(/[/.]/g, "-"));
    fs.mkdirSync(slugDir, { recursive: true });
    const file = writeTranscript(slugDir, "abc-123", ["only turn"]);
    expect(findTranscriptForSession("abc-123", home, projects)).toBe(file);
  });

  it("falls back to scanning project dirs when the slug misses", () => {
    const projects = fs.mkdtempSync(path.join(os.tmpdir(), "jinn-proj-"));
    const otherDir = path.join(projects, "-some-other-project");
    fs.mkdirSync(otherDir, { recursive: true });
    const file = writeTranscript(otherDir, "xyz-789", ["recovered"]);
    // home slug points elsewhere; scan should still find it
    expect(findTranscriptForSession("xyz-789", "/Users/test/.jinn", projects)).toBe(file);
  });

  it("returns undefined for empty/unknown session id", () => {
    const projects = fs.mkdtempSync(path.join(os.tmpdir(), "jinn-proj-"));
    expect(findTranscriptForSession("", "/Users/test/.jinn", projects)).toBeUndefined();
    expect(findTranscriptForSession("never-existed", "/Users/test/.jinn", projects)).toBeUndefined();
  });
});

/**
 * The interim-row comparator needs EVERY assistant message of the turn, not just
 * the last. Narration written before a tool call is its own message and will not
 * prefix the final reply, so matching a narration row against the last message
 * alone would find nothing and leave the row unrepaired.
 */
describe("turn assistant texts (provenance for interim-row repair)", () => {
  const line = (text: string, timestamp?: string) => JSON.stringify({
    type: "assistant",
    ...(timestamp ? { timestamp } : {}),
    message: { role: "assistant", content: [{ type: "text", text }] },
  });

  it("returns every assistant message of the turn, in order", () => {
    const raw = [
      JSON.stringify({ type: "user", message: { role: "user", content: "go" } }),
      line("narration before the first tool call"),
      line("narration before the second tool call"),
      line("the final reply"),
    ].join("\n") + "\n";
    expect(assistantTextsFromTranscriptContent(raw)).toEqual([
      "narration before the first tool call",
      "narration before the second tool call",
      "the final reply",
    ]);
  });

  it("scopes to the turn window", () => {
    const raw = [
      line("a previous turn", "2026-06-16T10:00:00.000Z"),
      line("this turn's narration", "2026-06-16T10:00:11.000Z"),
      line("this turn's reply", "2026-06-16T10:00:12.000Z"),
    ].join("\n") + "\n";
    expect(assistantTextsFromTranscriptContent(raw, Date.parse("2026-06-16T10:00:05.000Z"))).toEqual([
      "this turn's narration",
      "this turn's reply",
    ]);
  });

  /**
   * RAW, not normalized. This is provenance — the comparator's whole premise is
   * that it holds the CLI's actual bytes, so it must not trim indentation or
   * excise reasoning-shaped literal text. `lastAssistantTextFromTranscript`
   * still normalizes for its own callers; that is asserted separately above.
   */
  it("returns the CLI's bytes verbatim — no trim, no reasoning strip", () => {
    const raw = [
      line("    indented, and kept that way\n"),
      line("prose that mentions <thinking>a tag</thinking> on purpose"),
      line("<thinking>a reasoning-only message still occupies its slot</thinking>"),
    ].join("\n") + "\n";
    expect(assistantTextsFromTranscriptContent(raw)).toEqual([
      "    indented, and kept that way\n",
      "prose that mentions <thinking>a tag</thinking> on purpose",
      "<thinking>a reasoning-only message still occupies its slot</thinking>",
    ]);
  });

  it("returns an empty list rather than throwing on a transcript with no assistant text", () => {
    expect(assistantTextsFromTranscriptContent("")).toEqual([]);
    expect(assistantTextsFromTranscriptContent("not json\n{}\n")).toEqual([]);
  });
});

/**
 * End-to-end over the seam that matters: a real transcript on disk, read the way
 * settle reads it, feeding the comparator. Asserting the comparator against
 * hand-written texts cannot catch normalization, because normalization happens
 * in the extractor — these two shapes only fail if the whole path is byte-exact.
 */
describe("transcript → comparator, byte-exact end to end", () => {
  const transcriptOf = (texts: string[]) => texts
    .map((text) => JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } }))
    .join("\n") + "\n";

  function repairFromTranscript(rowContent: string, messages: string[], result: string) {
    const streamedBlocks = [{ id: "row", content: rowContent }];
    return repairInterimRowsFromTranscript({
      result,
      streamedBlocks,
      preservedMessageIds: completedStreamedBlockIds({
        quietPreempted: false,
        rateLimited: false,
        result,
        error: null,
        streamedBlocks,
      }),
      transcriptAssistantTexts: assistantTextsFromTranscriptContent(transcriptOf(messages)),
    });
  }

  it("retains a message's genuine leading indentation", () => {
    const { repairs } = repairFromTranscript(
      "stream junk    Indented block that the model actually",
      ["    Indented block that the model actually wrote out."],
      "Done.",
    );
    expect(repairs[0]?.content).toBe("    Indented block that the model actually");
  });

  it("does not miscut a message whose prose literally contains <thinking> markup", () => {
    const { repairs } = repairFromTranscript(
      "junkThe gate strips <thinking>private</thinking> before",
      ["The gate strips <thinking>private</thinking> before persisting anything."],
      "Understood.",
    );
    expect(repairs[0]?.content).toBe("The gate strips <thinking>private</thinking> before");
  });
});
