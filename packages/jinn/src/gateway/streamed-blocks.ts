import { logger } from "../shared/logger.js";
import type { EngineResult } from "../shared/types.js";
import { updatePartialMessage } from "../sessions/registry.js";

export interface StreamedBlockForPersistence {
  id?: string;
  role?: string;
  content: string;
  toolCall?: string;
  media?: unknown[];
  blocks?: Array<{ type: string }>;
}

export function shouldPreserveStreamedBlocks(args: {
  quietPreempted: boolean;
  streamedBlocks: StreamedBlockForPersistence[];
}): boolean {
  return !args.quietPreempted && args.streamedBlocks.length > 0;
}

/**
 * A streamed prose row that DIFFERS from the final result is promoted to a
 * durable message — which is how stream-only text (a `<suggestion>` the CLI
 * never wrote to its own transcript) reached stored sessions ahead of the
 * real reply. `endsWith`, not `!==`: a row ending with the final result is
 * not interim narration, it is the final message plus stream-only leading
 * junk — a superset duplicate, so drop it and let the real final row stand.
 * Deliberately `endsWith` over `includes`: narration that merely CONTAINS a
 * short result ("Done. Checking the tests…" against "Done.") is genuine and
 * must survive. Judged on shape alone, so it holds for unmarked junk too.
 *
 * ACCEPTED TRADE: a very short `exactResult` can match genuine narration by
 * coincidence — a final "OK" against a narration row ending "… OK". The row
 * dropped is an INTERIM one and the real final row still persists, so the
 * worst case loses a narration prefix, never a message. Weighed against
 * leaking stream-only text into a durable transcript, that is the cheaper
 * failure — and `includes` would make the same coincidence far likelier.
 *
 * This rule only catches a row that is a true SUPERSET of the final result.
 * A live interim row is usually a partial snapshot — junk plus a PREFIX of a
 * reply, cut wherever the row was last coalesced — which ends with nothing in
 * particular and so stays preserved. `repairInterimRowsFromTranscript` below
 * is what strips the junk off those.
 */
function isPlainInterimProse(message: StreamedBlockForPersistence, exactResult: string): boolean {
  return (message.role === undefined || message.role === "assistant")
    && !message.blocks?.length
    && Boolean(message.content.trim())
    && (!exactResult || !message.content.trim().endsWith(exactResult));
}

export function completedStreamedBlockIds(args: {
  quietPreempted: boolean;
  rateLimited: boolean;
  result: string | null | undefined;
  error: string | null | undefined;
  streamedBlocks: StreamedBlockForPersistence[];
}): Set<string> {
  const hasTerminalResponse = Boolean(args.result?.trim() || args.error?.trim());
  if (
    !hasTerminalResponse
    || args.rateLimited
    || !shouldPreserveStreamedBlocks(args)
  ) {
    return new Set();
  }

  const exactResult = args.result?.trim() ?? "";
  return new Set(args.streamedBlocks.flatMap((message) => {
    if (!message.id) return [];
    const durableBlock = message.blocks?.some((block) =>
      block.type === "delegation" || block.type === "dispatch",
    );
    const preserve =
      message.role === "user"
      || message.role === "notification"
      || Boolean(message.media?.length)
      || Boolean(message.toolCall)
      || durableBlock
      || isPlainInterimProse(message, exactResult);
    return preserve ? [message.id] : [];
  }));
}

/**
 * Shortest matched suffix we will act on.
 *
 * The match must be a byte-exact PREFIX of a sibling assistant message from the
 * same turn, so a false positive needs the row to quote another message's exact
 * opening. At 24 characters — roughly four or five words — that is past the band
 * where formulaic openers collide ("Let me check the ", "I'll run the tests" are
 * 17–18) and into genuine shared content.
 *
 * The failure modes are wildly asymmetric, so the threshold is deliberately set
 * on the conservative side: too high and a fused row goes unrepaired, which is
 * exactly today's behaviour and costs nothing new; too low and we cut real
 * narration off the front of a durable row, which is unrecoverable. Going higher
 * still (32+) would start refusing short-but-real assistant messages — "Running
 * the suite now." is 22 — so 24 is the point that keeps those in scope while
 * staying clear of the coincidence band.
 */
const MIN_TRANSCRIPT_MATCH_CHARS = 24;

export interface InterimRowRepair {
  id: string;
  /** Repaired text: a byte-exact tail of the row's original content. */
  content: string;
  strippedChars: number;
}

export interface InterimRowRepairReport {
  repairs: InterimRowRepair[];
  /** Preserved prose rows deliberately left alone because nothing in the
   *  transcript matched, or the match was too short to trust. Reported so the
   *  caller can log a possible residual leak instead of hiding it. */
  unmatchedIds: string[];
}

/** Separator for the overlap search below: a control character that cannot
 *  occur in transcript text or in streamed prose. */
const OVERLAP_SEPARATOR = String.fromCharCode(0);

/**
 * Longest suffix of `a` that is also a prefix of `b`, via the KMP border table
 * over `b + SEP + a` — linear, with no quadratic blow-up on the repetitive text
 * a stream can produce. Because SEP occurs in neither input, any border found
 * lies wholly inside `b`. The answer is re-verified against `a` regardless, so a
 * SEP that somehow did appear degrades to "no match" rather than a bad cut.
 */
function longestSuffixPrefixOverlap(a: string, b: string): number {
  const joined = b + OVERLAP_SEPARATOR + a;
  const border = new Int32Array(joined.length);
  for (let i = 1; i < joined.length; i++) {
    let k = border[i - 1];
    while (k > 0 && joined[i] !== joined[k]) k = border[k - 1];
    if (joined[i] === joined[k]) k++;
    border[i] = k;
  }
  const length = Math.min(border[joined.length - 1] ?? 0, a.length, b.length);
  return length > 0 && a.endsWith(b.slice(0, length)) ? length : 0;
}

/**
 * Repair, never delete: strip stream-only junk off the front of an interim row
 * by comparing it against the CLI's own transcript for the same turn.
 *
 * The one discriminator that has held up is provenance. The Claude CLI writes
 * its own transcript and this text is absent from it, so whatever precedes the
 * longest row-suffix that opens a real assistant message never came from the
 * model's reply. Every content-shape test failed instead, because a live interim
 * row is a partial snapshot — junk plus a PREFIX of a reply, cut mid-word — and
 * some of those rows are legitimate pre-tool narration with junk fused to the
 * front, so there is nothing to recognise and nothing to strip by markup.
 *
 * CLAUDE-SCOPED BY CONSTRUCTION. Only the Claude CLI writes a transcript we can
 * compare against, so `transcriptAssistantTexts` is populated on that path only.
 * Every other engine gets no comparator here and is unprotected against this
 * shape; they keep the engine-agnostic `endsWith` rule above and nothing more.
 * Codex has not been sampled — this makes no claim either way about it.
 *
 * Fail-open throughout, and ambiguity always refuses. No transcript, an
 * unflushed one, a zero-length match, a match too short to trust, and a row that
 * qualifies against more than one message all mean "leave the row exactly as it
 * is". A row that shares nothing with the transcript could be pure stream junk OR
 * real text the transcript has not flushed yet, and deleting on that ambiguity is
 * where catastrophic loss would come from — so there is no delete path at all.
 *
 * Compares against RAW transcript bytes. Normalized provenance cannot be
 * byte-exact: see `assistantTextsFromTranscriptContent`.
 */
export function repairInterimRowsFromTranscript(args: {
  result: string | null | undefined;
  streamedBlocks: StreamedBlockForPersistence[];
  preservedMessageIds: ReadonlySet<string>;
  transcriptAssistantTexts: readonly string[] | undefined;
}): InterimRowRepairReport {
  const texts = args.transcriptAssistantTexts ?? [];
  // A message shorter than the threshold can never produce a usable match, so a
  // turn with none at all has nothing to compare against.
  if (!texts.some((text) => text.length >= MIN_TRANSCRIPT_MATCH_CHARS)) {
    return { repairs: [], unmatchedIds: [] };
  }

  const exactResult = args.result?.trim() ?? "";
  const report: InterimRowRepairReport = { repairs: [], unmatchedIds: [] };
  // Monotonic alignment. Streamed prose rows and transcript assistant messages
  // are both in turn order, so each row may only look at messages an earlier row
  // has not already consumed. That is what removes the wrong-message class: when
  // a row's own message has not flushed yet, its candidates are exhausted and it
  // is refused, instead of silently binding to a sibling with a similar opener.
  //
  // The cursor advances ONLY on a confirmed match, which is what makes the
  // non-1:1 cases safe. A tool row is skipped outright and consumes nothing. A
  // message the stream never produced a row for (a dropped compaction message)
  // is simply never consumed and later rows step past it. A row with no message
  // leaves the cursor untouched, so it cannot strand the rows behind it.
  let cursor = 0;
  for (const message of args.streamedBlocks) {
    if (!message.id || !args.preservedMessageIds.has(message.id)) continue;
    // Prose rows only. A tool or media row is preserved as evidence and its text
    // is Jinn's own label, not model output — never re-cut those.
    if (message.toolCall || message.media?.length) continue;
    if (!isPlainInterimProse(message, exactResult)) continue;

    const comparable = message.content.trimEnd();
    const matches: Array<{ index: number; length: number }> = [];
    for (let index = cursor; index < texts.length; index++) {
      const text = texts[index];
      if (text.length < MIN_TRANSCRIPT_MATCH_CHARS) continue;
      const length = longestSuffixPrefixOverlap(comparable, text);
      if (length >= MIN_TRANSCRIPT_MATCH_CHARS) matches.push({ index, length });
    }
    // Exactly one candidate or nothing happens. Zero means the row's message is
    // absent — unflushed, dropped, or the row is pure stream junk — and more than
    // one means two messages of this turn open alike and content cannot say which
    // one the row came from. Both refuse: declining to repair costs today's
    // behaviour, cutting real content is unrecoverable.
    const match = matches.length === 1 ? matches[0] : undefined;
    if (!match) {
      report.unmatchedIds.push(message.id);
      continue;
    }
    cursor = match.index + 1;
    const strippedChars = comparable.length - match.length;
    if (strippedChars === 0) continue; // whole row is real — leave it byte-identical
    report.repairs.push({ id: message.id, content: message.content.slice(strippedChars), strippedChars });
  }
  return report;
}

/**
 * Apply the comparator at turn settle. Runs BEFORE `settlePartialMessages` —
 * `updatePartialMessage` only touches rows that are still `partial = 1`, and a
 * settled row is no longer one.
 *
 * Never silent: a repair and a refusal are both logged, so a residual leak shows
 * up in the log instead of being invisible. A turn from an engine that writes no
 * transcript reports nothing at all and costs a single empty check.
 */
export function repairPreservedInterimRows(
  sessionId: string,
  result: Pick<EngineResult, "result" | "transcriptAssistantTexts">,
  streamedBlocks: StreamedBlockForPersistence[],
  preservedMessageIds: ReadonlySet<string>,
): void {
  const { repairs, unmatchedIds } = repairInterimRowsFromTranscript({
    result: result.result,
    streamedBlocks,
    preservedMessageIds,
    transcriptAssistantTexts: result.transcriptAssistantTexts,
  });
  for (const repair of repairs) updatePartialMessage(repair.id, repair.content);
  if (repairs.length > 0) {
    logger.info(
      `Session ${sessionId}: stripped stream-only text from ${repairs.length} interim row(s) `
      + `(${repairs.map((r) => r.strippedChars).join(", ")} chars) using the turn transcript`,
    );
  }
  if (unmatchedIds.length > 0) {
    logger.info(
      `Session ${sessionId}: ${unmatchedIds.length} preserved interim row(s) matched nothing in the turn `
      + `transcript — left unrepaired, so any stream-only text in them persists`,
    );
  }
}
