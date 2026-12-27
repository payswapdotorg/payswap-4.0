// A payment request with PaySwap off must end in a task that shows what the merchant asked and the
// direction they were given, live and after a reopen. The conversation view is built from events,
// not from the message table, so this drives the real runtime turn, feeds its events to the real
// product projection, and applies the real payment-history filter to the resulting rows.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createSessionId, type SessionEvent } from "@zcode/contracts";
import { projectPaymentHistory, PAYSWAP_SETUP_GUIDANCE } from "@zcode/shared/payswap-customer-action-desktop";
import { createSqliteSessionStore } from "../../adapters/src/storage/session-store/sqlite-session-store.js";
import { createTestAgentRuntime } from "../../core/tests/test-agent-runtime.js";
import { createTestModelFactory } from "../../core/tests/test-runtime-model.js";
import { createTestSessionEventStore } from "../../core/tests/test-event-store.js";
import { ProductProjection } from "../src/zcode-protocol-v4/index.js";
import { synthesizeEventsFromMessages } from "../src/zcode-protocol-v4/transcript-hydration.js";

const REQUEST = "Create a $25 payment request using my Stripe account.";

function visibleText(rows: readonly { kind: string; text?: string }[]): string[] {
  return rows.filter((row) => row.kind === "userInput" || row.kind === "assistantText").map((row) => row.text ?? "");
}

it.each([false, true])(
  "shows the request and the PaySwap-off guidance as conversation rows, with PaySwap %s after a reopen",
  async (reopened) => {
    const root = await mkdtemp(join(tmpdir(), "payswap-off-guidance-"));
    const sessionId = createSessionId("payswap-off-guidance-projection");
    const store = await createSqliteSessionStore({ dbPath: join(root, "session.sqlite") });
    const eventStore = createTestSessionEventStore();
    let modelCalls = 0;
    const runtime = createTestAgentRuntime(
      sessionId,
      { titleGeneration: { enabled: false }, workingDirectory: root },
      {
        eventStore,
        sessionStore: store,
        readPayswapActive: () => false,
        modelFactory: createTestModelFactory({
          async generateText(_request, observation) {
            modelCalls += 1;
            return { finishReason: "stop", model: observation.model, text: "done", usage: {} };
          },
        }),
      },
    );
    try {
      const events: SessionEvent[] = [];
      runtime.subscribeEvents({ onSessionEvent: async (event) => { events.push(event); } });
      await runtime.executeTurn(REQUEST);
      expect(modelCalls).toBe(0);

      const projection = new ProductProjection(sessionId, reopened ? "cold" : "live");
      const source = reopened
        ? synthesizeEventsFromMessages(await store.messages({ sessionID: sessionId }), { sessionId })
        : events;
      for (const event of source) projection.applyEvent(event);
      const rows = projection.getSnapshot().rows.window;

      // PaySwap is off, so the history filter runs as the installed app runs it.
      const shown = visibleText(projectPaymentHistory(rows, false));
      expect(shown).toEqual([REQUEST, PAYSWAP_SETUP_GUIDANCE]);
      // And it reads the same when PaySwap is on.
      expect(visibleText(projectPaymentHistory(rows, true))).toEqual([REQUEST, PAYSWAP_SETUP_GUIDANCE]);
    } finally {
      await runtime.closeBrowserSession();
      store.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);
