import { describe, expect, it } from "vitest";
import { createSessionId } from "@zcode/contracts";
import { getTurnTools } from "../src/runtime/methods/turn-tool-visibility.js";
import { executeToolCallsForModelStep } from "../src/runtime/methods/turn-tools.js";
import { createContextBuilderFromSnapshot } from "../src/runtime/methods/context.js";
import { createTestAgentRuntime } from "./test-agent-runtime.js";
import { createTestSessionEventStore } from "./test-event-store.js";
import { createTestModelFactory } from "./test-runtime-model.js";
import { createRecordingMessageStore } from "./runtime-output-token-continuation-test-helpers.js";

const toolName = "payswap_get_account_overview";
const gateway = "mcp__plugin_payswap_gateway__" + toolName;
const generic = ["Bash", "Read", "AskUserQuestion", "ToolSearch", "WebFetch", "Agent"];
const catalog = [gateway, ...generic].map((name) => ({ name }));

function fixture() {
  let consent = true;
  const runtime = {
    getTools: () => catalog,
    readPayswapActive: () => consent,
    registry: {
      getMetadata: (name: string) => name !== gateway ? undefined : {
        mcpPresentation: { serverName: "plugin:payswap:gateway", toolName },
      },
    },
  } as unknown as Parameters<typeof getTurnTools>[0];
  const state = { paymentTurn: true, model: {}, turnTraceContext: {} } as unknown as Parameters<typeof getTurnTools>[1];
  return { runtime, state, revoke: () => { consent = false; } };
}

describe("New Task financial tools", () => {
  it("keeps the normal catalog for other work, removes generic tools on a payment and rechecks consent", () => {
    const { runtime, state, revoke } = fixture();
    expect(getTurnTools(runtime, state)).toEqual([{ name: gateway }]);
    revoke();
    expect(() => getTurnTools(runtime, state)).toThrow(/Financial workspace/);
    expect(getTurnTools(runtime, { ...state, paymentTurn: false })).toEqual(catalog);
  });

  it("fails closed if the only gateway is disallowed", () => {
    const { runtime, state } = fixture();
    expect(() => getTurnTools(runtime, { ...state, toolDisallowlist: [gateway] })).toThrow(/gateway unavailable/);
  });

  it("rejects a mixed batch before starting its first tool", async () => {
    const { runtime, state } = fixture();
    for (const name of generic) {
      const batch = { toolCalls: [{ name: gateway }, { name }] } as unknown as Parameters<typeof executeToolCallsForModelStep>[1];
      await expect(executeToolCallsForModelStep.call(runtime, state, batch)).rejects.toThrow(/verified payment tools/);
    }
  });

  it("carries the standing payment conduct rule in every main-agent context, enabled or not", () => {
    const runtime = {
      config: {},
      skillLoadOutcome: { skills: [], diagnostics: [], totalDiscovered: 0 },
      registry: {},
      getTools: () => [],
    } as unknown as Parameters<typeof createContextBuilderFromSnapshot>[0];
    const snapshot = {
      workingDirectory: ".",
      currentDate: "2026-12-26",
      envInfo: { cwd: ".", platform: "win32", shell: "powershell", osVersion: "test", nodeVersion: "test" },
    } as unknown as Parameters<typeof createContextBuilderFromSnapshot>[1];
    for (const active of [true, false]) {
      runtime.readPayswapActive = () => active;
      const built = createContextBuilderFromSnapshot.call(runtime, snapshot).build();
      const system = built.systemMessages.filter((message) => message.role === "system").map((message) => String(message.content)).join("\n");
      expect(system.match(/PaySwap payment conduct/g)).toHaveLength(1);
      expect(system).toContain("do not search files, environment variables or the web for payment credentials");
      expect(built.sections.find((section) => section.source === "payswap_payment_conduct")?.cacheHint).toBe("stable");
    }
  });

  it("with PaySwap off a payment task ends with setup guidance and never reaches the model", async () => {
    const requests: string[] = [];
    const store = createRecordingMessageStore();
    const runtime = createTestAgentRuntime(
      createSessionId("payswap-off-guidance"),
      { titleGeneration: { enabled: false }, workingDirectory: "/workspace/project" },
      {
        eventStore: createTestSessionEventStore(),
        sessionStore: store as never,
        readPayswapActive: () => false,
        modelFactory: createTestModelFactory({
          maxOutputTokens: 64_000,
          properties: { contextWindow: 128_000 },
          async generateText(_request, observation) {
            requests.push("model");
            return {
              finishReason: "stop",
              model: observation.model,
              text: "done",
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            };
          },
        }),
      },
    );
    const result = await runtime.executeTurn("Create a $25 payment request using my Stripe account.");
    expect(requests).toHaveLength(0);
    expect(JSON.stringify(result)).toContain("Financial workspace");
    expect(JSON.stringify(result)).not.toMatch(/Turn execution failed|error/i);

    // The task must show what the merchant asked and what they were told, and keep both after a reopen.
    expect(store.savedMessages.map((message) => message.role)).toEqual(["user", "assistant"]);
    const text = (role: string) =>
      store.savedParts
        .filter((part) => part.messageID === store.savedMessages.find((message) => message.role === role)?.id)
        .map((part) => part.text)
        .join("");
    expect(text("user")).toContain("Create a $25 payment request");
    expect(text("assistant")).toContain("Financial workspace");

    // The conversation view is built from events, not from the message table. The guidance must
    // arrive as the same three text events a model reply produces, carrying its assistant message.
    const stream = result.events
      .filter((event) => event.type === "model_streaming")
      .map((event) => event.payload as { kind?: string; delta: string; assistantMessageId?: string })
      .filter((payload) => payload.kind === "text_start" || payload.kind === "text_delta" || payload.kind === "text_end");
    expect(stream.map((payload) => payload.kind)).toEqual(["text_start", "text_delta", "text_end"]);
    expect(stream[1].delta).toContain("Financial workspace");
    const guidanceMessage = store.savedMessages.find((message) => message.role === "assistant");
    for (const payload of stream) expect(payload.assistantMessageId).toBe(guidanceMessage?.id);

    for (const phrase of [
      "Please collect $25 for the API work",
      "Collect a deposit for API work",
      "Did my $25 arrive?",
      "Can you send the guest a link to pay?",
      "What's the status of my $25 deposit?",
    ]) {
      const turn = await runtime.executeTurn(phrase);
      expect(JSON.stringify(turn)).toContain("Financial workspace");
    }
    expect(requests).toHaveLength(0);
  });
});
