
import { describe, expect, it } from "vitest";
import { getTurnTools } from "../src/runtime/methods/turn-tool-visibility.js";
import { executeToolCallsForModelStep } from "../src/runtime/methods/turn-tools.js";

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
});
