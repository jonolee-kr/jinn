import { describe, expect, it } from "vitest";
import {
  CompactionStreamGate,
  sanitizeAssistantText,
  sseEventToDeltas,
  stripSuggestionBlocks,
} from "../claude-interactive.js";
import type { StreamDelta } from "../../shared/types.js";

const text = (content: string): StreamDelta[] => [{ type: "text", content }];
const joined = (deltas: StreamDelta[]): string => deltas.map((d) => String(d.content ?? "")).join("");

/**
 * Claude Code's auto-compaction call reaches the SSE proxy with the main agent's
 * tools and sentinel, so it used to stream its `<analysis>…<summary>…` payload into
 * the chat as a giant assistant bubble (the "summary leakage" + raw `<analysis>`
 * tag users reported). The gate drops that one message and nothing else.
 */
describe("CompactionStreamGate", () => {
  it("drops a compaction summary message entirely", () => {
    const gate = new CompactionStreamGate();
    const out = [
      ...gate.accept(text("<anal")),
      ...gate.accept(text("ysis>\nLet me work through")),
      ...gate.accept(text("</analysis>\n<summary>This session is being continued</summary>")),
      ...gate.end(),
    ];
    expect(out).toEqual([]);
  });

  it("passes a normal reply through, losing nothing", () => {
    const gate = new CompactionStreamGate();
    const out = [
      ...gate.accept(text("Here")),
      ...gate.accept(text(" is the answer.")),
      ...gate.end(),
    ];
    expect(joined(out)).toBe("Here is the answer.");
  });

  it("releases held text for a reply shorter than the opener", () => {
    const gate = new CompactionStreamGate();
    const out = [...gate.accept(text("<a")), ...gate.end()];
    expect(joined(out)).toBe("<a");
  });

  it("passes a tool call immediately and flushes text held before it", () => {
    const gate = new CompactionStreamGate();
    const out = gate.accept([
      { type: "text", content: "<" },
      { type: "tool_use", content: "Bash", toolName: "Bash" },
    ]);
    expect(out.map((d) => d.type)).toEqual(["text", "tool_use"]);
  });

  /**
   * Regression guard: every real message opens with message_start, which
   * sseEventToDeltas turns into a `context` delta. The gate used to treat any
   * non-text delta as proof of a real reply, so that first `context` latched
   * `pass` and the gate dropped nothing in production — while these tests
   * passed, because they fed it text directly and never replayed the real seam.
   * Drive the actual event through sseEventToDeltas so the seam is covered.
   */
  it("still drops a compaction summary that opens with a real message_start context delta", () => {
    const gate = new CompactionStreamGate();
    const startDeltas = sseEventToDeltas({
      type: "message_start",
      message: { usage: { input_tokens: 152340 } },
    } as never);
    expect(startDeltas.map((d) => d.type)).toEqual(["context"]);

    gate.reset();
    const out = [
      ...gate.accept(startDeltas),
      ...gate.accept(text("<analysis>\nLet me work through")),
      ...gate.accept(text("</analysis>\n<summary>continued</summary>")),
      ...gate.end(),
    ];
    // The context delta is metadata and must survive; the summary text must not.
    expect(out.map((d) => d.type)).toEqual(["context"]);
    expect(joined(out.filter((d) => d.type === "text"))).toBe("");
  });

  it("forwards the context delta and still passes a normal reply after it", () => {
    const gate = new CompactionStreamGate();
    const startDeltas = sseEventToDeltas({
      type: "message_start",
      message: { usage: { input_tokens: 900, cache_read_input_tokens: 100 } },
    } as never);
    gate.reset();
    const out = [...gate.accept(startDeltas), ...gate.accept(text("Here is the answer.")), ...gate.end()];
    expect(out.map((d) => d.type)).toEqual(["context", "text"]);
    expect(joined(out.filter((d) => d.type === "context"))).toBe("1000");
    expect(joined(out.filter((d) => d.type === "text"))).toBe("Here is the answer.");
  });

  it("re-decides per message after reset", () => {
    const gate = new CompactionStreamGate();
    gate.accept(text("<analysis>dropped"));
    gate.end();
    gate.reset();
    const out = [...gate.accept(text("Real reply.")), ...gate.end()];
    expect(joined(out)).toBe("Real reply.");
  });

  /**
   * `<suggestion>` is a model-authored guess at the NEXT USER TURN. Jinn has no
   * producer or consumer for it, so it lands in the stored transcript as ordinary
   * assistant text and the next agent to read the session acts on it as a real
   * operator instruction. Unlike `<analysis>`, it commonly arrives FUSED to the
   * front of a genuine reply — so the gate excises the span instead of dropping
   * the message, and only forwards nothing when nothing else is left.
   */
  it("drops a standalone suggestion message and forwards no text", () => {
    const gate = new CompactionStreamGate();
    const out = [
      ...gate.accept(text("<suggestion>Ask Forge to re-arm the notifier.</suggestion>")),
      ...gate.end(),
    ];
    expect(out).toEqual([]);
  });

  it("excises a suggestion fused to the front of a real reply, keeping the reply intact", () => {
    const gate = new CompactionStreamGate();
    const out = [
      ...gate.accept(text("<suggestion>keep the rest silent</suggestion>")),
      ...gate.accept(text("CTO's message crossed with mine — here is the diff.")),
      ...gate.end(),
    ];
    expect(joined(out)).toBe("CTO's message crossed with mine — here is the diff.");
  });

  it("catches an opener split across deltas", () => {
    const gate = new CompactionStreamGate();
    const out = [
      ...gate.accept(text("<sug")),
      ...gate.accept(text("gestion>do X next</suggestion>Real reply.")),
      ...gate.end(),
    ];
    expect(joined(out)).toBe("Real reply.");
  });

  it("catches a closer split across deltas and keeps text on both sides", () => {
    const gate = new CompactionStreamGate();
    const out = [
      ...gate.accept(text("Ack.<suggestion>do X</sugg")),
      ...gate.accept(text("estion>Done.")),
      ...gate.end(),
    ];
    expect(joined(out)).toBe("Ack.Done.");
  });

  it("fails closed on an unterminated suggestion block at end of message", () => {
    const gate = new CompactionStreamGate();
    const out = [
      ...gate.accept(text("Real answer.<suggestion>ask me about the notifiers")),
      ...gate.end(),
    ];
    expect(joined(out)).toBe("Real answer.");
  });

  it("releases held text when an ambiguous prefix never becomes a suggestion tag", () => {
    const gate = new CompactionStreamGate();
    const out = [...gate.accept(text("Compare 3 <sug")), ...gate.end()];
    expect(joined(out)).toBe("Compare 3 <sug");
  });

  it("re-decides suggestion state per message after reset", () => {
    const gate = new CompactionStreamGate();
    gate.accept(text("<suggestion>unterminated"));
    gate.end();
    gate.reset();
    const out = [...gate.accept(text("Real reply.")), ...gate.end()];
    expect(joined(out)).toBe("Real reply.");
  });
});

describe("stripSuggestionBlocks", () => {
  it("removes a balanced block", () => {
    expect(stripSuggestionBlocks("<suggestion>ask about X</suggestion>")).toBe("");
  });

  it("keeps a concatenated real reply byte-identical apart from the removed block", () => {
    const reply = "CTO's message crossed with mine — here is the diff.";
    expect(stripSuggestionBlocks(`<suggestion>keep the rest silent</suggestion>${reply}`)).toBe(reply);
  });

  it("tolerates attributes, inner whitespace, and casing", () => {
    expect(stripSuggestionBlocks('before< Suggestion  id="1" >x</ SUGGESTION >after')).toBe("beforeafter");
  });

  it("removes every block, not just the first", () => {
    expect(stripSuggestionBlocks("a<suggestion>1</suggestion>b<suggestion>2</suggestion>c")).toBe("abc");
  });

  it("fails closed on an unterminated block — strips to end of string", () => {
    expect(stripSuggestionBlocks("Real answer.<suggestion>ask me about X")).toBe("Real answer.");
  });

  it("leaves ordinary text and lookalike tags untouched", () => {
    expect(stripSuggestionBlocks("Two <suggestions> follow: a < b.")).toBe("Two <suggestions> follow: a < b.");
  });
});

describe("sanitizeAssistantText", () => {
  it("strips reasoning and suggestion blocks in one pass, keeping the real reply", () => {
    const raw = "<thinking>private</thinking><suggestion>ask about X</suggestion>Visible answer.";
    expect(sanitizeAssistantText(raw)).toBe("Visible answer.");
  });

  it("returns empty for a message that is nothing but a suggestion", () => {
    expect(sanitizeAssistantText("<suggestion>Ask Forge to re-arm the notifier.</suggestion>")).toBe("");
  });

  /**
   * KNOWN LIMITATION, asserted rather than hidden. This filter is tag-based. The
   * Stop hook's `last_assistant_message` is an opaque string precomputed by the
   * CLI, and the evidence says a suggestion can arrive there with its wrapper
   * ALREADY removed — bare prose. That shape is byte-for-byte indistinguishable
   * from a genuine assistant reply, so it passes through untouched. This test
   * pins that reality; do not read it as protection.
   */
  it("cannot detect a pre-stripped suggestion — bare prose passes through unchanged", () => {
    const preStripped = "Ask Forge to re-arm the notifier.";
    expect(sanitizeAssistantText(preStripped)).toBe(preStripped);
  });
});
