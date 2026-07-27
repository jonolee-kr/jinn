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
    // A streamed prose row that DIFFERS from the final result is promoted to a
    // durable message — which is how stream-only text (a `<suggestion>` the CLI
    // never wrote to its own transcript) reached stored sessions ahead of the
    // real reply. `endsWith`, not `!==`: a row ending with the final result is
    // not interim narration, it is the final message plus stream-only leading
    // junk — a superset duplicate, so drop it and let the real final row stand.
    // Deliberately `endsWith` over `includes`: narration that merely CONTAINS a
    // short result ("Done. Checking the tests…" against "Done.") is genuine and
    // must survive. Judged on shape alone, so it holds for unmarked junk too.
    //
    // ACCEPTED TRADE: a very short `exactResult` can match genuine narration by
    // coincidence — a final "OK" against a narration row ending "… OK". The row
    // dropped is an INTERIM one and the real final row still persists, so the
    // worst case loses a narration prefix, never a message. Weighed against
    // leaking stream-only text into a durable transcript, that is the cheaper
    // failure — and `includes` would make the same coincidence far likelier.
    const plainInterimProse =
      (message.role === undefined || message.role === "assistant")
      && !message.blocks?.length
      && Boolean(message.content.trim())
      && (!exactResult || !message.content.trim().endsWith(exactResult));
    const preserve =
      message.role === "user"
      || message.role === "notification"
      || Boolean(message.media?.length)
      || Boolean(message.toolCall)
      || durableBlock
      || plainInterimProse;
    return preserve ? [message.id] : [];
  }));
}
