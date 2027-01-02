import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it, vi } from "vitest";
import { PAYSWAP_CHAIN_TASK_TOOL_NAMES, type PayswapChainTaskToolRequest, type PayswapChainTaskToolResponse } from "@zcode/shared/payswap";
import { TOOL_NAMES } from "./contract.ts";
import { createChainToolHandlerFromEnv } from "./chainToolsBridge.ts";
import { createPayswapServer } from "./server.ts";

async function connectTestServer(options: Parameters<typeof createPayswapServer>[0]) {
  const server = createPayswapServer(options);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test-client", version: "0.0.1" });
  await client.connect(clientTransport);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

describe("payswap-plugin flag-gated chain/wallet/contract New Task tools", () => {
  it("does NOT register chain tools when PAYSWAP_ENABLE_CONTRACT_ADAPTER_UI is off (default)", async () => {
    const { client, close } = await connectTestServer({ env: {} });
    try {
      const { tools } = await client.listTools();
      const names = tools.map((t) => t.name);
      expect(names).toEqual([...TOOL_NAMES]);
      for (const chainTool of PAYSWAP_CHAIN_TASK_TOOL_NAMES) {
        expect(names).not.toContain(chainTool);
      }
    } finally {
      await close();
    }
  });

  it("registers all 8 chain/wallet/contract/network tools when PAYSWAP_ENABLE_CONTRACT_ADAPTER_UI=1 and dispatches to host handler", async () => {
    const handler = vi.fn(async (req) => ({
      ok: true as const,
      tool: "wallet_status" as const,
      connected: false,
      chainId: "eip155:84532" as const,
      liveWritesEnabled: false,
      onboarding: {
        action: "open_settings_or_secure_card" as const,
        defaultAccountModel: "payswap_managed" as const,
        managedAppConfigured: false,
        availableOptions: ["create_wallet_email_otp", "link_own_privy_app"] as const,
        userMessage: "Open Settings to connect.",
      },
    }));

    const { client, close } = await connectTestServer({
      env: { PAYSWAP_ENABLE_CONTRACT_ADAPTER_UI: "1" },
      chainToolHandler: handler,
    });
    try {
      const { tools } = await client.listTools();
      const names = tools.map((t) => t.name);
      for (const chainTool of PAYSWAP_CHAIN_TASK_TOOL_NAMES) {
        expect(names).toContain(chainTool);
      }
      expect(names).toContain("payswap_protocol_describe");
      expect(names).toContain("payswap_protocol_read");
      expect(names).toContain("payswap_protocol_plan_action");
      expect(names).toContain("payswap_protocol_action_status");
      expect(names).not.toContain("payswap_protocol_call");

      // N5: protocol_describe dispatches to host handler
      handler.mockClear();
      await client.callTool({ name: "payswap_protocol_describe", arguments: { protocolId: "protocol.uniswap-v3" } });
      expect(handler).toHaveBeenCalledWith({
        tool: "protocol_describe",
        protocolId: "protocol.uniswap-v3",
      });

      // N5: protocol_action_status dispatches to host handler
      handler.mockClear();
      await client.callTool({ name: "payswap_protocol_action_status", arguments: {} });
      expect(handler).toHaveBeenCalledWith({
        tool: "protocol_action_status",
      });

      const res = await client.callTool({ name: "payswap_wallet_status", arguments: {} });
      expect(handler).toHaveBeenCalledWith({ tool: "wallet_status" });
      const text = (res.content as Array<{ text: string }>)[0]?.text ?? "";
      const parsed = JSON.parse(text);
      expect(parsed.ok).toBe(true);
      expect(parsed.liveWritesEnabled).toBe(false);
    } finally {
      await close();
    }
  });

  it("maps transfer recipients to the wallet request and refuses unsupported payment expiry", async () => {
    const handler = vi.fn(async (req: PayswapChainTaskToolRequest): Promise<PayswapChainTaskToolResponse> => ({
      ok: false,
      tool: req.tool,
      code: "test_only",
      message: "test handler",
    }));
    const { client, close } = await connectTestServer({
      env: { PAYSWAP_ENABLE_CONTRACT_ADAPTER_UI: "1" },
      chainToolHandler: handler,
    });
    try {
      await client.callTool({
        name: "payswap_wallet_propose_transfer",
        arguments: {
          recipientAddress: "0x2222222222222222222222222222222222222222",
          tokenSymbol: "USDC",
          amountDecimal: "1",
        },
      });
      expect(handler).toHaveBeenCalledWith({
        tool: "wallet_propose_transfer",
        toAddress: "0x2222222222222222222222222222222222222222",
        tokenSymbol: "USDC",
        amountDecimal: "1",
      });
      handler.mockClear();
      const refused = await client.callTool({
        name: "payswap_wallet_create_payment_request",
        arguments: { tokenSymbol: "USDC", amountDecimal: "1", expiresInMinutes: 10 },
      });
      expect(handler).not.toHaveBeenCalled();
      const text = (refused.content as Array<{ text: string }>)[0]?.text ?? "";
      expect(JSON.parse(text).code).toBe("invalid_input");

      await client.callTool({
        name: "payswap_wallet_create_payment_request",
        arguments: { tokenSymbol: "USDC", amountDecimal: "1" },
      });
      expect(handler).toHaveBeenCalledWith({
        tool: "wallet_create_payment_request",
        tokenSymbol: "USDC",
        amountDecimal: "1",
      });
    } finally {
      await close();
    }
  });

  it("fails closed with chain_tools_not_connected when flag is on but no handler is wired", async () => {
    const { client, close } = await connectTestServer({
      env: { PAYSWAP_ENABLE_CONTRACT_ADAPTER_UI: "1" },
    });
    try {
      const res = await client.callTool({ name: "payswap_wallet_status", arguments: {} });
      const text = (res.content as Array<{ text: string }>)[0]?.text ?? "";
      const parsed = JSON.parse(text);
      expect(parsed.ok).toBe(false);
      expect(parsed.code).toBe("chain_tools_not_connected");
    } finally {
      await close();
    }
  });

  it("Major 4 + Minor: rejects model-supplied trust inputs (abi, abiVerified, bindingBytes, testnetConfirmed)", async () => {
    const handler = vi.fn(async () => ({ ok: true as const, tool: "wallet_status" as const, configured: true, liveWritesEnabled: false, chainId: "eip155:84532" }));
    const { client, close } = await connectTestServer({
      env: { PAYSWAP_ENABLE_CONTRACT_ADAPTER_UI: "1" },
      chainToolHandler: handler as never,
    });
    try {
      // contract_read rejects abi & abiVerified
      const badRead = await client.callTool({
        name: "payswap_contract_read",
        arguments: {
          providerId: "example.usdc",
          intent: { contractAddress: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", functionName: "balanceOf", args: [] },
          abi: [{ type: "function", name: "balanceOf" }],
          abiVerified: true,
        },
      });
      expect(badRead.isError).toBe(true);

      // contract_propose_write rejects bindingBytes & abi
      const badWrite = await client.callTool({
        name: "payswap_contract_propose_write",
        arguments: {
          providerId: "example.usdc",
          intent: { contractAddress: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", functionName: "transfer", args: [] },
          fromAddress: "0x1111111111111111111111111111111111111111",
          bindingBytes: "{}",
          abi: [{ type: "function", name: "transfer" }],
        },
      });
      expect(badWrite.isError).toBe(true);

      // network_propose_add rejects model-supplied testnetConfirmed
      const badNet = await client.callTool({
        name: "payswap_network_propose_add",
        arguments: {
          chainId: 11155111,
          testnetConfirmed: true,
        },
      });
      expect(badNet.isError).toBe(true);
      expect(handler).not.toHaveBeenCalled();
    } finally {
      await close();
    }
  });

  it("Major 3: createChainToolHandlerFromEnv stays off by default and connects to loopback bridge when flag + env are set", async () => {
    expect(createChainToolHandlerFromEnv({})).toBeUndefined();
    expect(
      createChainToolHandlerFromEnv({
        PAYSWAP_ENABLE_CONTRACT_ADAPTER_UI: "1",
        PAYSWAP_CHAIN_TOOLS_BRIDGE_URL: "https://evil.example.com/v1/chain-tool",
        PAYSWAP_CHAIN_TOOLS_BRIDGE_TOKEN: "a".repeat(32),
      }),
    ).toBeUndefined();

    const mockFetch = vi.fn(async (_url: unknown, init?: RequestInit) => ({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        tool: "wallet_status",
        authHeader: (init?.headers as Record<string, string>)?.authorization,
      }),
    }));
    const handler = createChainToolHandlerFromEnv(
      {
        PAYSWAP_ENABLE_CONTRACT_ADAPTER_UI: "1",
        PAYSWAP_CHAIN_TOOLS_BRIDGE_URL: "http://127.0.0.1:45555/v1/chain-tool",
        PAYSWAP_CHAIN_TOOLS_BRIDGE_TOKEN: "b".repeat(32),
      },
      mockFetch as unknown as typeof fetch,
    );
    expect(handler).toBeDefined();
    const res = await handler!({ tool: "wallet_status" });
    expect(res.ok).toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});
