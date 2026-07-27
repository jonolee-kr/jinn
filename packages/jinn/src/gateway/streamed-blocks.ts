import { logger } from "../shared/logger.js";
import type { EngineResult } from "../shared/types.js";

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
  /** What the row WOULD become: a byte-exact tail of its original content.
   *  Nothing writes this today — the comparator is observe-only. It is computed
   *  and asserted so the enforcing deploy acts on reviewed behaviour, NOT left
   *  over by accident. See {@link observePreservedInterimRows}. */
  content: string;
  /** The exact bytes that would be stripped off the front. This is the evidence
   *  that decides whether a repair was right, so it is carried in full; the
   *  LOGGED copy is capped separately. */
  strippedPrefix: string;
  /** Always the full length, even when the logged prefix is truncated. */
  strippedChars: number;
}

/**
 * Why a preserved prose row was left alone. Kept as distinct reasons rather than
 * one "declined" bucket: this is where a false positive shows up first, and a
 * merged bucket would read as success. The last two only became reachable with
 * monotonic alignment.
 */
export type InterimRowDeclineReason =
  /** Alignment ran out — no message left that an earlier row had not consumed.
   *  The partial-flush case: the row's own message has not been written yet. */
  | "no-candidate-message"
  /** Candidates existed; none shared any opening with the row at all. */
  | "zero-match"
  /** A real overlap, but under MIN_TRANSCRIPT_MATCH_CHARS — too short to trust. */
  | "below-threshold"
  /** More than one message qualified. Content cannot say which one it came from. */
  | "ambiguous";

export interface InterimRowDecline {
  id: string;
  reason: InterimRowDeclineReason;
  /** Longest overlap seen anywhere in the row's window, in characters. */
  bestMatchChars: number;
  /** How many messages cleared the threshold. Only above 1 for "ambiguous". */
  qualifyingMessages: number;
}

export interface InterimRowRepairReport {
  repairs: InterimRowRepair[];
  /** Preserved prose rows deliberately left alone, with the reason. Reported so
   *  a possible residual leak is visible instead of hidden. */
  declined: InterimRowDecline[];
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
    return { repairs: [], declined: [] };
  }

  const exactResult = args.result?.trim() ?? "";
  const report: InterimRowRepairReport = { repairs: [], declined: [] };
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
    let candidates = 0;
    let bestMatchChars = 0;
    for (let index = cursor; index < texts.length; index++) {
      const text = texts[index];
      if (text.length < MIN_TRANSCRIPT_MATCH_CHARS) continue;
      candidates++;
      const length = longestSuffixPrefixOverlap(comparable, text);
      bestMatchChars = Math.max(bestMatchChars, length);
      if (length >= MIN_TRANSCRIPT_MATCH_CHARS) matches.push({ index, length });
    }
    // Exactly one candidate or nothing happens. Zero means the row's message is
    // absent — unflushed, dropped, or the row is pure stream junk — and more than
    // one means two messages of this turn open alike and content cannot say which
    // one the row came from. Both refuse: declining to repair costs today's
    // behaviour, cutting real content is unrecoverable.
    const match = matches.length === 1 ? matches[0] : undefined;
    if (!match) {
      const reason: InterimRowDeclineReason = matches.length > 1 ? "ambiguous"
        : candidates === 0 ? "no-candidate-message"
        : bestMatchChars > 0 ? "below-threshold"
        : "zero-match";
      report.declined.push({ id: message.id, reason, bestMatchChars, qualifyingMessages: matches.length });
      continue;
    }
    cursor = match.index + 1;
    const strippedChars = comparable.length - match.length;
    if (strippedChars === 0) continue; // whole row is real — leave it byte-identical
    report.repairs.push({
      id: message.id,
      content: message.content.slice(strippedChars),
      strippedPrefix: message.content.slice(0, strippedChars),
      strippedChars,
    });
  }
  return report;
}

/**
 * Cap on the stripped text reproduced in the log. A false positive is
 * identifiable from its opening, and log files are less protected than the
 * session DB — dumping multi-KB row content into one turns a diagnostic into a
 * leak surface. The full length is always reported alongside, so a truncated
 * line is still auditable.
 */
const LOGGED_PREFIX_MAX_CHARS = 200;

/** Quoted and escaped, so leading/trailing whitespace in a proposed cut is
 *  visible rather than invisible — whitespace is exactly where a bad cut hides. */
function loggablePrefix(prefix: string): string {
  const shown = JSON.stringify(prefix.slice(0, LOGGED_PREFIX_MAX_CHARS));
  return prefix.length > LOGGED_PREFIX_MAX_CHARS ? `${shown} …(truncated)` : shown;
}

/**
 * OBSERVE-ONLY. Computes what the comparator WOULD strip and logs it. It does
 * not write to any row, and there is deliberately no code path here that can.
 *
 * This is not a disabled feature and not an oversight. Repairing a row rewrites
 * stored bytes, and a code rollback does not put bytes back — so the first
 * deploy observes and a human reads the evidence. The absence of the write is
 * structural on purpose: no flag, no env var, no `if (enforce)`, because a
 * runtime switch is something an unattributed instruction could flip. Turning
 * the mutation on means adding the call back in a separate, separately-reviewed
 * deploy. `InterimRowRepair.content` is the text that deploy will write, which
 * is why it is computed and asserted now rather than left for later.
 *
 * When the write does return it must go BEFORE `settlePartialMessages`: the
 * registry's partial-row update helper only touches rows that are still
 * `partial = 1`, and a settled row is no longer one. The call site is already
 * positioned for that. The helper is named in neither the code nor this comment
 * on purpose — deploy verification greps this file for that identifier and
 * expects zero hits, and a doc mention would trip a gate meant to catch a write.
 *
 * Never silent: proposed repairs AND every category of refusal are logged, so a
 * residual leak shows up in the log rather than being invisible. A turn from an
 * engine that writes no transcript logs nothing and costs one empty check.
 */
export function observePreservedInterimRows(
  sessionId: string,
  result: Pick<EngineResult, "result" | "transcriptAssistantTexts">,
  streamedBlocks: StreamedBlockForPersistence[],
  preservedMessageIds: ReadonlySet<string>,
): void {
  const { repairs, declined } = repairInterimRowsFromTranscript({
    result: result.result,
    streamedBlocks,
    preservedMessageIds,
    transcriptAssistantTexts: result.transcriptAssistantTexts,
  });
  for (const repair of repairs) {
    logger.info(
      `[interim-observe] session=${sessionId} row=${repair.id} would-strip=${repair.strippedChars}ch `
      + `prefix=${loggablePrefix(repair.strippedPrefix)} (observe-only — row left unchanged)`,
    );
  }
  for (const decline of declined) {
    logger.info(
      `[interim-observe] session=${sessionId} row=${decline.id} declined=${decline.reason} `
      + `best-match=${decline.bestMatchChars}ch qualifying=${decline.qualifyingMessages} `
      + `(row kept as-is; any stream-only text in it persists)`,
    );
  }
}
