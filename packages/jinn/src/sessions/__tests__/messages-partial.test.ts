import { describe, it, expect, beforeAll, vi } from "vitest";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

// Throwaway DB before importing the registry (SESSIONS_DB resolves from JINN_HOME).
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jinn-partial-"));
process.env.JINN_HOME = tmp;

type Reg = typeof import("../registry.js");
let reg: Reg;
// Imported dynamically in beforeAll (after JINN_HOME is set + the registry binds
// to the tmp DB) so api.js's transitive registry import can't bind the DB
// singleton to the default JINN_HOME at static-import time.
let foldPartialText: typeof import("../../gateway/api.js").foldPartialText;

function newSession(id: string): void {
  reg.initDb().prepare(
    "INSERT INTO sessions (id, engine, source, source_ref, status, created_at, last_activity) VALUES (?, 'claude','web',?, 'running','t','t')",
  ).run(id, `web:${id}`);
}

beforeAll(async () => {
  reg = await import("../registry.js");
  ({ foldPartialText } = await import("../../gateway/api.js"));
});

describe("messages partial (mid-turn streaming) blocks", () => {
  it("adds nullable partial/seq/tool_call/tool_id/blocks/meta columns on init", () => {
    const db = reg.initDb();
    const cols = (db.prepare("PRAGMA table_info(messages)").all() as Array<{ name: string }>).map((c) => c.name);
    expect(cols).toContain("partial");
    expect(cols).toContain("seq");
    expect(cols).toContain("tool_call");
    expect(cols).toContain("tool_id");
    expect(cols).toContain("blocks");
    expect(cols).toContain("meta");
  });

  it("persists partial blocks in seq order with tool metadata, then wipes them", () => {
    newSession("p1");
    // Simulate a turn: text block, tool call, text block.
    const t1 = reg.insertPartialMessage("p1", "assistant", "Let me check", 0);
    reg.insertPartialMessage("p1", "assistant", "Using Bash", 1, "Bash");
    reg.insertPartialMessage("p1", "assistant", "Found it", 2);

    let msgs = reg.getMessages("p1");
    expect(msgs.map((m) => m.content)).toEqual(["Let me check", "Using Bash", "Found it"]);
    expect(msgs.every((m) => m.partial === true)).toBe(true);
    expect(msgs[1].toolCall).toBe("Bash");
    expect(msgs[0].toolCall).toBeUndefined();

    // Growing the current text block in place (debounced streaming).
    reg.updatePartialMessage(t1, "Let me check the logs");
    expect(reg.getMessages("p1")[0].content).toBe("Let me check the logs");

    // Turn end: wipe partials, insert the single consolidated final message.
    const removed = reg.deletePartialMessages("p1");
    expect(removed).toBe(3);
    reg.insertMessage("p1", "assistant", "Done — found the bug in logs.");

    msgs = reg.getMessages("p1");
    expect(msgs).toHaveLength(1);
    expect(msgs[0].content).toBe("Done — found the bug in logs.");
    expect(msgs[0].partial).toBeUndefined();
  });

  it("orders blocks by seq even when timestamps collide", () => {
    newSession("p2");
    const now = vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
    // Insert out of seq order; getMessages must return them seq-ascending.
    try {
      reg.insertPartialMessage("p2", "assistant", "third", 2);
      reg.insertPartialMessage("p2", "assistant", "first", 0);
      reg.insertPartialMessage("p2", "assistant", "second", 1);
      expect(reg.getMessages("p2").map((m) => m.content)).toEqual(["first", "second", "third"]);
    } finally {
      now.mockRestore();
    }
  });

  it("deletePartialMessages leaves final (non-partial) rows untouched", () => {
    newSession("p3");
    reg.insertMessage("p3", "user", "hi");
    reg.insertMessage("p3", "assistant", "a real prior answer");
    reg.insertPartialMessage("p3", "assistant", "streaming...", 0);

    expect(reg.deletePartialMessages("p3")).toBe(1);
    const msgs = reg.getMessages("p3");
    expect(msgs.map((m) => m.content)).toEqual(["hi", "a real prior answer"]);
  });

  it("can finalize partial blocks into canonical history", () => {
    newSession("p3b");
    reg.insertPartialMessage("p3b", "assistant", "Using run_command", 0, "run_command");
    reg.insertPartialMessage("p3b", "assistant", "Done", 1);

    expect(reg.finalizePartialMessages("p3b")).toBe(2);
    const msgs = reg.getMessages("p3b");
    expect(msgs.map((m) => m.content)).toEqual(["Using run_command", "Done"]);
    expect(msgs.some((m) => m.partial)).toBe(false);
    expect(msgs[0].toolCall).toBe("run_command");
  });

  it("selectively finalizes completed evidence and deletes transient partial rows", () => {
    newSession("p3c");
    reg.insertMessage("p3c", "user", "question");
    const proseId = reg.insertPartialMessage("p3c", "assistant", "interim", 0);
    const toolId = reg.insertPartialMessage("p3c", "assistant", "Used Read", 1, "Read");
    reg.insertPartialMessage("p3c", "assistant", "transient", 2);

    expect(reg.settlePartialMessages("p3c", new Set([proseId, toolId]))).toBe(3);
    expect(reg.getMessages("p3c")).toMatchObject([
      { role: "user", content: "question" },
      { id: proseId, role: "assistant", content: "interim" },
      { id: toolId, role: "assistant", content: "Used Read", toolCall: "Read" },
    ]);
    expect(reg.getMessages("p3c").some((message) => message.partial)).toBe(false);
    expect(reg.searchMessages("interim", 10, { sessionId: "p3c" })).toHaveLength(1);
    expect(reg.searchMessages("transient", 10, { sessionId: "p3c" })).toHaveLength(0);
  });

  /**
   * OBSERVE-ONLY. The comparator computes the repair and logs it, and writes
   * NOTHING. This pins both halves against a real DB: the computed repair is
   * exactly right, and the stored row is byte-identical afterwards. The stored
   * row still carrying the junk is the CURRENT intended behaviour — see the
   * observe-only note on `observePreservedInterimRows`. Enabling the mutation is
   * a separate, separately-reviewed deploy, and this test flips with it.
   */
  it("computes the repair but leaves the stored row byte-identical", async () => {
    const { completedStreamedBlockIds, observePreservedInterimRows, repairInterimRowsFromTranscript } =
      await import("../../gateway/streamed-blocks.js");
    newSession("p3e");
    const narration = "Re-running the live-evidence check before I call it.";
    const finalReply = "Both criteria are green.";
    const original = `kill the other session${narration.slice(0, 40)}`;
    const rowId = reg.insertPartialMessage("p3e", "assistant", original, 0);

    const streamedBlocks = reg.getPartialMessages("p3e");
    const engineResult = { result: finalReply, transcriptAssistantTexts: [narration, finalReply] };
    const preservedMessageIds = completedStreamedBlockIds({
      quietPreempted: false,
      rateLimited: false,
      result: finalReply,
      error: null,
      streamedBlocks,
    });
    expect([...preservedMessageIds]).toEqual([rowId]);

    // The computation is what the enforcing deploy will act on, so it is pinned
    // here even though nothing consumes it yet.
    expect(repairInterimRowsFromTranscript({
      result: finalReply,
      streamedBlocks,
      preservedMessageIds,
      transcriptAssistantTexts: engineResult.transcriptAssistantTexts,
    }).repairs).toEqual([{
      id: rowId,
      content: narration.slice(0, 40),
      strippedPrefix: "kill the other session",
      strippedChars: 22,
    }]);

    observePreservedInterimRows("p3e", engineResult, streamedBlocks, preservedMessageIds);
    reg.settlePartialMessages("p3e", preservedMessageIds);

    expect(reg.getMessages("p3e").map((message) => message.content)).toEqual([original]);
  });

  it("inserts a canonical final strictly after same-millisecond streamed evidence", () => {
    newSession("p3d");
    const now = vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
    try {
      const toolId = reg.insertPartialMessage("p3d", "assistant", "Used Read", 1, "Read");
      reg.settlePartialMessages("p3d", new Set([toolId]));
      reg.insertMessageAfter("p3d", "assistant", "Final", 1_700_000_000_000);
      expect(reg.getMessages("p3d").map((message) => message.content)).toEqual(["Used Read", "Final"]);
      expect(reg.getMessagePage("p3d", { limit: 10 }).messages.map((message) => message.content))
        .toEqual(["Used Read", "Final"]);
    } finally {
      now.mockRestore();
    }
  });

  it("clearAllPartialMessages sweeps strays across sessions (boot recovery)", () => {
    newSession("p4");
    newSession("p5");
    reg.insertPartialMessage("p4", "assistant", "stray a", 0);
    reg.insertPartialMessage("p5", "assistant", "stray b", 0);
    reg.insertMessage("p4", "assistant", "kept");

    const swept = reg.clearAllPartialMessages();
    expect(swept).toBeGreaterThanOrEqual(2);
    expect(reg.getMessages("p4").map((m) => m.content)).toEqual(["kept"]);
    expect(reg.getMessages("p5")).toHaveLength(0);
  });

  it("persists structured block messages and applies patch/remove by block id", () => {
    newSession("block-1");
    reg.applyBlockEnvelope("block-1", {
      op: "put",
      block: {
        id: "plan",
        type: "task-list",
        version: 1,
        title: "Plan",
        payload: { items: [{ id: "a", text: "Read code", status: "running" }] },
      },
    });

    let msgs = reg.getMessages("block-1");
    expect(msgs).toHaveLength(1);
    expect(msgs[0].content).toBe("Plan: 1 item");
    expect(msgs[0].blocks?.[0]?.id).toBe("plan");

    reg.applyBlockEnvelope("block-1", {
      op: "patch",
      block: {
        id: "plan",
        type: "task-list",
        version: 1,
        status: "done",
        payload: { summary: "Complete" },
      },
    });

    msgs = reg.getMessages("block-1");
    expect(msgs).toHaveLength(1);
    expect(msgs[0].blocks?.[0]?.status).toBe("done");
    expect(msgs[0].blocks?.[0]?.payload).toMatchObject({ summary: "Complete" });

    reg.applyBlockEnvelope("block-1", {
      op: "remove",
      block: { id: "plan", type: "task-list", version: 1, payload: {} },
    });
    expect(reg.getMessages("block-1")).toEqual([]);
  });

  it("does not persist a stale lower-version patch over a newer block", () => {
    newSession("block-stale-patch");
    reg.applyBlockEnvelope("block-stale-patch", {
      op: "put",
      block: {
        id: "plan",
        type: "task-list",
        version: 3,
        status: "running",
        title: "Plan",
        summary: "Current",
        payload: { items: [{ id: "a", text: "Read code", status: "running" }] },
      },
    });

    reg.applyBlockEnvelope("block-stale-patch", {
      op: "patch",
      block: {
        id: "plan",
        type: "task-list",
        version: 2,
        status: "error",
        summary: "Stale",
        payload: { summary: "Stale patch" },
      },
    }, "Stale fallback");

    const message = reg.getMessages("block-stale-patch")[0];
    expect(message.content).toBe("Plan: 1 item");
    expect(message.blocks?.[0]).toMatchObject({
      version: 3,
      status: "running",
      summary: "Current",
      payload: { items: [{ id: "a", text: "Read code", status: "running" }] },
    });
    expect(message.blocks?.[0]?.payload).not.toHaveProperty("summary");
  });

  it("rejects out-of-order equal-version Workflow activity while exact replays stay byte-idempotent", () => {
    newSession("workflow-activity-order");
    const envelope = (action: string, activityOrder: number) => ({
      op: "put" as const,
      block: {
        id: "workflow-definition:ordered",
        type: "workflow-definition" as const,
        version: 7,
        activityOrder,
        status: "done" as const,
        title: "Ordered workflow",
        summary: action,
        payload: {
          workflowId: "ordered",
          action,
          definitionStatus: "active",
          openPath: "/workflow/ordered",
        },
      },
    });

    const created = envelope("trigger-created", 10);
    const deleted = envelope("trigger-deleted", 20);
    const definitionUpdated = envelope("updated", 15);
    const approvalDecided = envelope("trigger-approval-decided", 30);
    reg.applyBlockEnvelope("workflow-activity-order", created);
    reg.applyBlockEnvelope("workflow-activity-order", deleted);
    reg.applyBlockEnvelope("workflow-activity-order", created);
    reg.applyBlockEnvelope("workflow-activity-order", definitionUpdated);
    expect(reg.getMessages("workflow-activity-order")[0].blocks?.[0]).toMatchObject({
      activityOrder: 20,
      payload: { action: "trigger-deleted" },
    });
    reg.applyBlockEnvelope("workflow-activity-order", approvalDecided);

    const persisted = reg.getMessages("workflow-activity-order");
    expect(persisted).toHaveLength(1);
    expect(persisted[0].blocks?.[0]).toMatchObject({
      version: 7,
      activityOrder: 30,
      payload: { action: "trigger-approval-decided" },
    });

    const beforeReplay = reg.initDb()
      .prepare("SELECT content, blocks FROM messages WHERE session_id = ?")
      .get("workflow-activity-order");
    reg.applyBlockEnvelope("workflow-activity-order", approvalDecided);
    expect(reg.initDb().prepare("SELECT content, blocks FROM messages WHERE session_id = ?").get("workflow-activity-order"))
      .toEqual(beforeReplay);
  });

  it("updates synthetic block row text created with custom fallback text", () => {
    newSession("block-custom-patch");
    reg.applyBlockEnvelope("block-custom-patch", {
      op: "put",
      block: {
        id: "plan",
        type: "task-list",
        version: 1,
        title: "Plan",
        payload: { items: [{ id: "a", text: "Read code", status: "running" }] },
      },
    }, "Plan running.");

    reg.applyBlockEnvelope("block-custom-patch", {
      op: "patch",
      block: {
        id: "plan",
        type: "task-list",
        version: 1,
        status: "done",
        payload: { summary: "Complete" },
      },
    }, "Plan complete.");

    const msgs = reg.getMessages("block-custom-patch");
    expect(msgs).toHaveLength(1);
    expect(msgs[0].content).toBe("Plan complete.");
    expect(msgs[0].blocks?.[0]?.status).toBe("done");
  });

  it("ignores patch-first block envelopes", () => {
    newSession("block-patch-first");
    const id = reg.applyBlockEnvelope("block-patch-first", {
      op: "patch",
      block: {
        id: "plan",
        type: "task-list",
        version: 1,
        status: "done",
        payload: { summary: "Complete" },
      },
    }, "Plan complete.");

    expect(id).toBeNull();
    expect(reg.getMessages("block-patch-first")).toEqual([]);
  });

  it("removes synthetic block rows created with custom fallback text", () => {
    newSession("block-custom-remove");
    reg.applyBlockEnvelope("block-custom-remove", {
      op: "put",
      block: {
        id: "plan",
        type: "task-list",
        version: 1,
        title: "Plan",
        payload: { items: [{ id: "a", text: "Read code", status: "running" }] },
      },
    }, "Plan");

    reg.applyBlockEnvelope("block-custom-remove", {
      op: "remove",
      block: { id: "plan", type: "task-list", version: 1, payload: {} },
    }, "Plan");

    expect(reg.getMessages("block-custom-remove")).toEqual([]);
  });

  it("keeps mixed answer text when removing a block", () => {
    newSession("block-mixed-remove");
    reg.insertMessage("block-mixed-remove", "assistant", "Keep this answer", undefined, [{
      id: "plan",
      type: "task-list",
      version: 1,
      title: "Plan",
      payload: { items: [{ id: "a", text: "Read code" }] },
    }]);

    reg.applyBlockEnvelope("block-mixed-remove", {
      op: "remove",
      block: { id: "plan", type: "task-list", version: 1, payload: {} },
    }, "Plan");

    const msgs = reg.getMessages("block-mixed-remove");
    expect(msgs).toHaveLength(1);
    expect(msgs[0].content).toBe("Keep this answer");
    expect(msgs[0].blocks).toBeUndefined();
  });

  it("can persist structured block messages as partial turn state", () => {
    newSession("block-partial");
    reg.applyBlockEnvelope("block-partial", {
      op: "put",
      block: {
        id: "plan",
        type: "task-list",
        version: 1,
        title: "Plan",
        payload: { items: [{ id: "a", text: "Read code", status: "running" }] },
      },
    }, undefined, { partial: true, seq: 0 });

    let msgs = reg.getMessages("block-partial");
    expect(msgs).toHaveLength(1);
    expect(msgs[0].partial).toBe(true);
    expect(msgs[0].blocks?.[0]?.id).toBe("plan");

    expect(reg.deletePartialMessages("block-partial")).toBe(1);
    msgs = reg.getMessages("block-partial");
    expect(msgs).toEqual([]);
  });

  it("can move streamed block state onto the final assistant message", () => {
    newSession("block-final");
    const block = {
      id: "plan:t1",
      type: "task-list" as const,
      version: 1,
      title: "Plan",
      payload: { items: [{ id: "a", text: "Read code", status: "done" }] },
    };

    reg.applyBlockEnvelope("block-final", {
      op: "put",
      block,
    }, undefined, { partial: true, seq: 0 });

    const streamedBlocks = reg.getMessages("block-final").flatMap((message) => message.blocks ?? []);
    expect(reg.deletePartialMessages("block-final")).toBe(1);
    reg.insertMessage("block-final", "assistant", "Done.", undefined, streamedBlocks);

    const msgs = reg.getMessages("block-final");
    expect(msgs).toHaveLength(1);
    expect(msgs[0].partial).toBeUndefined();
    expect(msgs[0].content).toBe("Done.");
    expect(msgs[0].blocks).toEqual([block]);
  });

  it("drops obsolete stored block types when reading messages", () => {
    newSession("block-legacy-types");
    reg.initDb().prepare(
      "INSERT INTO messages (id, session_id, role, content, timestamp, blocks) VALUES ('legacy-blocks', ?, 'assistant', 'Mixed blocks', ?, ?)",
    ).run("block-legacy-types", Date.now(), JSON.stringify([
      {
        id: "old-diff",
        type: "diff",
        version: 1,
        payload: { hunks: [{ before: "old", after: "new" }] },
      },
      {
        id: "plan",
        type: "task-list",
        version: 1,
        payload: { items: [{ id: "a", text: "Read code" }] },
      },
    ]));

    const msgs = reg.getMessages("block-legacy-types");
    expect(msgs[0].blocks?.map((block) => block.id)).toEqual(["plan"]);
  });

  it("removing a block from a mixed row preserves the row text", () => {
    newSession("block-mixed");
    reg.initDb().prepare(
      "INSERT INTO messages (id, session_id, role, content, timestamp, blocks) VALUES ('mixed', ?, 'assistant', 'Keep this answer text', ?, ?)",
    ).run("block-mixed", Date.now(), JSON.stringify([{
      id: "plan",
      type: "task-list",
      version: 1,
      title: "Plan",
      payload: { items: [{ id: "a", text: "Read code" }] },
    }]));

    reg.applyBlockEnvelope("block-mixed", {
      op: "remove",
      block: { id: "plan", type: "task-list", version: 1, payload: {} },
    });

    const msgs = reg.getMessages("block-mixed");
    expect(msgs).toHaveLength(1);
    expect(msgs[0].content).toBe("Keep this answer text");
    expect(msgs[0].blocks).toBeUndefined();
  });

  it("patching a block on a mixed row preserves the row text", () => {
    newSession("block-mixed-patch");
    reg.initDb().prepare(
      "INSERT INTO messages (id, session_id, role, content, timestamp, blocks) VALUES ('mixed-patch', ?, 'assistant', 'Keep this answer text', ?, ?)",
    ).run("block-mixed-patch", Date.now(), JSON.stringify([{
      id: "plan",
      type: "task-list",
      version: 1,
      title: "Plan",
      payload: { items: [{ id: "a", text: "Read code" }] },
    }]));

    reg.applyBlockEnvelope("block-mixed-patch", {
      op: "patch",
      block: {
        id: "plan",
        type: "task-list",
        version: 1,
        status: "done",
        payload: { summary: "Complete" },
      },
    }, "Plan complete");

    const msgs = reg.getMessages("block-mixed-patch");
    expect(msgs).toHaveLength(1);
    expect(msgs[0].content).toBe("Keep this answer text");
    expect(msgs[0].blocks?.[0]?.status).toBe("done");
  });

  it("mid-turn partial row equals a shorter redaction snapshot (no length-gate leak)", () => {
    newSession("redact1");
    // Stream increments the way persistPartialDelta does, via the real fold.
    let curText = "";
    curText = foldPartialText(curText, { type: "text", content: "secret " });
    curText = foldPartialText(curText, { type: "text", content: "answer" });
    const rowId = reg.insertPartialMessage("redact1", "assistant", curText, 0);
    expect(reg.getMessages("redact1")[0].content).toBe("secret answer");

    // A marked final redaction frame arrives as a SHORTER snapshot — it must
    // replace the partial row, not be dropped by a length gate.
    curText = foldPartialText(curText, { type: "text_snapshot", content: "[REDACTED]" });
    reg.updatePartialMessage(rowId, curText);

    // A mid-turn read (what QA's GET /api/sessions/:id hit) must NOT leak the
    // pre-redaction text.
    const mid = reg.getMessages("redact1");
    expect(mid).toHaveLength(1);
    expect(mid[0].content).toBe("[REDACTED]");
    expect(mid[0].content).not.toContain("secret");
  });

  it("migrates a legacy message DB lacking the new columns", () => {
    const legacyPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "jinn-legacy-p-")), "legacy.db");
    const legacy = new Database(legacyPath);
    legacy.exec(
      "CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL, timestamp INTEGER NOT NULL)",
    );
    legacy.prepare("INSERT INTO messages (id, session_id, role, content, timestamp) VALUES ('m1','s','user','old',1)").run();

    reg.migrateMessagesSchema(legacy);

    const cols = (legacy.prepare("PRAGMA table_info(messages)").all() as Array<{ name: string }>).map((c) => c.name);
    expect(cols).toContain("partial");
    expect(cols).toContain("seq");
    expect(cols).toContain("tool_call");
    expect(cols).toContain("tool_id");
    expect(cols).toContain("blocks");
    expect(cols).toContain("meta");
    const row = legacy.prepare("SELECT content, partial, seq, tool_call, tool_id, blocks, meta FROM messages WHERE id='m1'").get() as Record<string, unknown>;
    expect(row.content).toBe("old");
    expect(row.partial).toBeNull();
    expect(row.tool_id).toBeNull();
    expect(row.blocks).toBeNull();
    expect(row.meta).toBeNull();
    legacy.close();
  });
});
