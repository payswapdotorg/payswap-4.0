/**
 * PaySwap P8 — Flag-gated New Task MCP tools for wallet, contract read/write,
 * and network-addition proposals.
 *
 * Registered ONLY when PAYSWAP_ENABLE_CONTRACT_ADAPTER_UI === "1" (off by default).
 * When disabled, the PaySwap MCP server exposes ONLY the 8 core PSP tools.
 *
 * Security invariants:
 * - Zero secret material ever enters tool inputs, outputs, or stderr logs.
 * - Live writes remain off by default behind PAYSWAP_ENABLE_PRIVY_LIVE_WRITES=1.
 * - Contract writes and network additions return approval-required proposals only;
 *   the model can never send a transaction or save/extend a network policy directly.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  PAYSWAP_CHAIN_TASK_TOOL_NAMES,
  PAYSWAP_CONTRACT_ADAPTER_UI_ENV,
  findPayswapModelSenderField,
  type PayswapChainTaskToolRequest,
  type PayswapChainTaskToolResponse,
} from "@zcode/shared/payswap";

export { PAYSWAP_CHAIN_TASK_TOOL_NAMES };

export type PayswapChainTaskToolHandler = (
  request: PayswapChainTaskToolRequest,
) => Promise<PayswapChainTaskToolResponse>;

const ADDRESS_OR_TOKEN_SCHEMA = z.string().min(1).max(128);

export function registerPayswapChainTools(
  server: McpServer,
  options: {
    readonly env: NodeJS.ProcessEnv;
    readonly handler?: PayswapChainTaskToolHandler;
  },
): boolean {
  if (options.env[PAYSWAP_CONTRACT_ADAPTER_UI_ENV] !== "1") {
    return false;
  }

  const dispatch = async (request: PayswapChainTaskToolRequest) => {
    const senderField = findPayswapModelSenderField(request);
    if (senderField) {
      const response: PayswapChainTaskToolResponse = {
        ok: false,
        tool: request.tool,
        code: "model_sender_not_allowed",
        message: 'The field "' + senderField + '" is not accepted. The desktop host always uses the configured Privy wallet.',
      };
      return { content: [{ type: "text" as const, text: JSON.stringify(response) }] };
    }
    if (!options.handler) {
      const response: PayswapChainTaskToolResponse = {
        ok: false,
        tool: request.tool,
        code: "chain_tools_not_connected",
        message:
          "PaySwap chain tools are enabled, but no desktop chain runtime handler is connected in this session.",
      };
      process.stderr.write(`[payswap] ${request.tool}: chain_tools_not_connected\n`);
      return { content: [{ type: "text" as const, text: JSON.stringify(response) }] };
    }
    const response = await options.handler(request);
    const statusNote = response.ok ? "ok" : `refused ${response.code}`;
    process.stderr.write(`[payswap] ${request.tool}: ${statusNote}\n`);
    return { content: [{ type: "text" as const, text: JSON.stringify(response) }] };
  };

  server.registerTool(
    "payswap_wallet_status",
    {
      description:
        "Check PaySwap testnet wallet connection state (PaySwap-run or bring-your-own Privy) " +
        "and return safe onboarding guidance. Read-only, never exposes secrets.",
      inputSchema: z.object({}).strict(),
    },
    async () => dispatch({ tool: "wallet_status" }),
  );

  server.registerTool(
    "payswap_wallet_balances",
    {
      description:
        "Read native ETH and reviewed testnet token balances for the connected PaySwap wallet " +
        "via the egress-hardened read-only RPC. Read-only, testnet only.",
      inputSchema: z.object({}).strict(),
    },
    async () => dispatch({ tool: "wallet_balances" }),
  );

  server.registerTool(
    "payswap_wallet_propose_transfer",
    {
      description:
        "Validate a testnet transfer against the signed write policy and daily spend cap, " +
        "encode calldata on the host, and return an approval-required proposal. Never sends directly.",
      inputSchema: z
        .object({
          recipientAddress: z.string().min(42).max(42),
          tokenSymbol: ADDRESS_OR_TOKEN_SCHEMA,
          amountDecimal: z.string().min(1).max(64),
          memo: z.string().max(240).optional(),
        })
        .strict(),
    },
    async (args) =>
      dispatch({
        tool: "wallet_propose_transfer",
        toAddress: args.recipientAddress,
        tokenSymbol: args.tokenSymbol,
        amountDecimal: args.amountDecimal,
        ...(args.memo !== undefined ? { memo: args.memo } : {}),
      }),
  );

  server.registerTool(
    "payswap_wallet_create_payment_request",
    {
      description:
        "Generate an EIP-681 payment request URI and register an expected-payment watch " +
        "against the on-chain alerts store. Read-only, testnet only.",
      inputSchema: z
        .object({
          tokenSymbol: ADDRESS_OR_TOKEN_SCHEMA,
          amountDecimal: z.string().min(1).max(64),
          memo: z.string().max(240).optional(),
          expiresInMinutes: z.number().int().positive().max(10_080).optional()
            .describe("Not supported for EIP-681 payment requests. Omit this field; requests that set it are refused."),
        })
        .strict(),
    },
    async (args) => {
      if (args.expiresInMinutes !== undefined) {
        const response: PayswapChainTaskToolResponse = {
          ok: false,
          tool: "wallet_create_payment_request",
          code: "invalid_input",
          message: "EIP-681 payment requests do not support expiresInMinutes. Omit this field and try again.",
        };
        return { content: [{ type: "text" as const, text: JSON.stringify(response) }] };
      }
      return dispatch({
        tool: "wallet_create_payment_request",
        tokenSymbol: args.tokenSymbol,
        amountDecimal: args.amountDecimal,
        ...(args.memo !== undefined ? { memo: args.memo } : {}),
      });
    },
  );

  server.registerTool(
    "payswap_wallet_recent_activity",
    {
      description:
        "List recent on-chain alerts and wallet activity in plain language with testnet explorer links. Read-only.",
      inputSchema: z
        .object({
          limit: z.number().int().positive().max(50).optional(),
        })
        .strict(),
    },
    async (args) =>
      dispatch({
        tool: "wallet_recent_activity",
        ...(args.limit !== undefined ? { limit: args.limit } : {}),
      }),
  );

  server.registerTool(
    "payswap_contract_read",
    {
      description:
        "Execute a read-only smart-contract function call (view/pure or signed static-call selector) " +
        "via structured typed arguments encoded on the host. Host resolves the installed signed binding " +
        "and verifies the ABI digest; never accepts raw calldata or model-supplied ABIs.",
      inputSchema: z
        .object({
          providerId: z.string().min(1).max(128),
          chainId: z.string().min(1).max(64).optional(),
          intent: z.record(z.string(), z.unknown()),
          blockTag: z.string().max(32).optional(),
        })
        .strict(),
    },
    async (args) =>
      dispatch({
        tool: "contract_read",
        providerId: args.providerId,
        ...(args.chainId !== undefined ? { chainId: args.chainId } : {}),
        intent: args.intent as never,
        ...(args.blockTag !== undefined ? { blockTag: args.blockTag } : {}),
      }),
  );

  server.registerTool(
    "payswap_contract_propose_write",
    {
      description:
        "Validate a smart-contract write intent against the host-resolved installed signed binding, " +
        "writePolicy, and daily spend ledger, simulate it on the host, and return an approval card " +
        "proposal. Never sends directly and never accepts model-supplied bindings or ABIs.",
      inputSchema: z
        .object({
          providerId: z.string().min(1).max(128),
          chainId: z.string().min(1).max(64).optional(),
          intent: z.record(z.string(), z.unknown()),
          tokenAddress: z.string().min(42).max(42).optional(),
          amountBaseUnits: z.string().max(78).optional(),
          slippageBps: z.number().int().min(0).max(10_000).optional(),
        })
        .strict(),
    },
    async (args) =>
      dispatch({
        tool: "contract_propose_write",
        providerId: args.providerId,
        ...(args.chainId !== undefined ? { chainId: args.chainId } : {}),
        intent: args.intent as never,
        ...(args.tokenAddress !== undefined ? { tokenAddress: args.tokenAddress } : {}),
        ...(args.amountBaseUnits !== undefined ? { amountBaseUnits: args.amountBaseUnits } : {}),
        ...(args.slippageBps !== undefined ? { slippageBps: args.slippageBps } : {}),
      }),
  );

  server.registerTool(
    "payswap_network_propose_add",
    {
      description:
        "Propose adding an EVM testnet network using EIP-3085 fields. The host validates eth_chainId, " +
        "RPC reachability, egress rules, and mainnet blocking, and returns an approval-card proposal. " +
        "Never saves a network or extends any policy without explicit merchant approval.",
      inputSchema: z
        .object({
          chainId: z.union([z.number().int().positive(), z.string().min(1).max(64)]),
          chainName: z.string().min(1).max(120).optional(),
          nativeCurrency: z
            .object({
              name: z.string().min(1).max(64),
              symbol: z.string().min(1).max(16),
              decimals: z.number().int().min(0).max(36),
            })
            .strict()
            .optional(),
          rpcUrls: z.array(z.string().min(8).max(512)).min(1).max(4).optional(),
          blockExplorerUrls: z.array(z.string().min(8).max(512)).max(4).optional(),
          iconUrls: z.array(z.string().min(8).max(512)).max(4).optional(),
        })
        .strict(),
    },
    async (args) =>
      dispatch({
        tool: "network_propose_add",
        chainId: args.chainId,
        ...(args.chainName !== undefined ? { chainName: args.chainName } : {}),
        ...(args.nativeCurrency !== undefined ? { nativeCurrency: args.nativeCurrency } : {}),
        ...(args.rpcUrls !== undefined ? { rpcUrls: args.rpcUrls } : {}),
        ...(args.blockExplorerUrls !== undefined ? { blockExplorerUrls: args.blockExplorerUrls } : {}),
        ...(args.iconUrls !== undefined ? { iconUrls: args.iconUrls } : {}),
      }),
  );

  server.registerTool(
    "payswap_protocol_describe",
    {
      description:
        "Describe curated installed PaySwap protocols (contracts, signed addresses, read selectors, and composite actions).",
      inputSchema: z
        .object({
          protocolId: z.string().min(1).max(128).optional(),
        })
        .strict(),
    },
    async (args) =>
      dispatch({
        tool: "protocol_describe",
        ...(args.protocolId !== undefined ? { protocolId: args.protocolId } : {}),
      }),
  );

  server.registerTool(
    "payswap_protocol_read",
    {
      description:
        "Execute a read-only protocol contract call (including verified child pool lookups) using signed ABIs and address books.",
      inputSchema: z
        .object({
          protocolId: z.string().min(1).max(128),
          chainId: z.string().min(1).max(64).optional(),
          contractId: z.string().min(1).max(128),
          functionName: z.string().min(1).max(128),
          args: z.array(z.unknown()),
          blockTag: z.string().min(1).max(66).optional(),
          childPoolLookup: z
            .object({
              tokenA: z.string().min(42).max(42),
              tokenB: z.string().min(42).max(42),
              fee: z.number().int().positive(),
            })
            .strict()
            .optional(),
        })
        .strict(),
    },
    async (args) =>
      dispatch({
        tool: "protocol_read",
        protocolId: args.protocolId,
        ...(args.chainId !== undefined ? { chainId: args.chainId } : {}),
        contractId: args.contractId,
        functionName: args.functionName,
        args: args.args,
        ...(args.blockTag !== undefined ? { blockTag: args.blockTag } : {}),
        ...(args.childPoolLookup !== undefined ? { childPoolLookup: args.childPoolLookup } : {}),
      }),
  );

  server.registerTool(
    "payswap_protocol_plan_action",
    {
      description:
        "Plan a curated multi-step protocol action bundle from signed action templates, verified ABIs, host-only quotes, " +
        "and shared-state simulation. Returns a single approval-required bundle card; never broadcasts automatically.",
      inputSchema: z
        .object({
          protocolId: z.string().min(1).max(128),
          actionId: z.string().min(1).max(128),
          chainId: z.string().min(1).max(64).optional(),
          stepIntents: z
            .array(
              z
                .object({
                  stepId: z.string().min(1).max(128),
                  args: z.array(z.unknown()),
                  valueBaseUnits: z.string().max(78).optional(),
                  tokenCaip19: z.string().min(1).max(128).optional(),
                  deadlineUnixSeconds: z.union([z.number().int().positive(), z.string().min(1).max(32)]).optional(),
                })
                .strict(),
            )
            .min(1)
            .max(8),
        })
        .strict(),
    },
    async (args) =>
      dispatch({
        tool: "protocol_plan_action",
        protocolId: args.protocolId,
        actionId: args.actionId,
        ...(args.chainId !== undefined ? { chainId: args.chainId } : {}),
        stepIntents: args.stepIntents.map((s) => ({
          stepId: s.stepId,
          args: s.args,
          ...(s.valueBaseUnits !== undefined ? { valueBaseUnits: s.valueBaseUnits } : {}),
          ...(s.tokenCaip19 !== undefined ? { tokenCaip19: s.tokenCaip19 } : {}),
          ...(s.deadlineUnixSeconds !== undefined ? { deadlineUnixSeconds: s.deadlineUnixSeconds } : {}),
        })),
      }),
  );

  server.registerTool(
    "payswap_protocol_action_status",
    {
      description:
        "Inspect durable per-step status and expiry for planned PaySwap protocol action bundles.",
      inputSchema: z
        .object({
          bundleDigest: z.string().min(1).max(128).optional(),
        })
        .strict(),
    },
    async (args) =>
      dispatch({
        tool: "protocol_action_status",
        ...(args.bundleDigest !== undefined ? { bundleDigest: args.bundleDigest } : {}),
      }),
  );

  return true;
}
