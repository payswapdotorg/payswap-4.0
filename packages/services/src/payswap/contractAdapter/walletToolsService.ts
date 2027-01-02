/**
 * PaySwap P8 — Conversational New Task wallet tools service.
 *
 * Exposes 5 closed-set model-facing wallet tools behind the contract-adapter flag:
 * 1. wallet_status — reports connection state (PaySwap-run or BYO) and guides to Settings / secure card.
 * 2. wallet_balances — reads native ETH + reviewed Base Sepolia tokens via egress-hardened read-only RPC.
 * 3. wallet_propose_transfer — validates against signed writePolicy & durable daily cap, encodes calldata
 *    on the host, and returns an approval-required proposal (NEVER sends directly).
 * 4. wallet_create_payment_request — generates EIP-681 URI + QR payload + plain text and registers an
 *    expected-payment watch that matches against the alerts store.
 * 5. wallet_recent_activity — formats recent on-chain alerts/transfers in plain language with BaseScan links.
 *
 * Security invariants:
 * - Zero secrets or key material ever enter tool inputs, outputs, or model transcripts.
 * - Live sending is gated behind PAYSWAP_ENABLE_PRIVY_LIVE_WRITES=1 (off by default) and explicit
 *   merchant approval verified via `confirmApprovedTransfer` -> `privyWriteCoordinator`.
 */

import { randomUUID } from "node:crypto";
import { encodeFunctionData, getAddress, isAddress, type Hex } from "viem";
import {
  buildEip681PaymentRequest,
  findBaseSepoliaToken,
  formatTokenBaseUnits,
  parseTokenDecimalToBaseUnits,
  PAYSWAP_BASE_SEPOLIA_TOKENS,
  PAYSWAP_CONTRACT_ADAPTER_UI_ENV,
  PAYSWAP_PRIVY_CHAIN_ID,
  PAYSWAP_PRIVY_LIVE_WRITES_ENV,
  type PayswapContractAlertNotification,
  type PayswapContractWritePolicy,
  type PayswapExpectedPaymentWatch,
  type PayswapHostEncodedCall,
  type PayswapPrivyAccountModel,
  type PayswapWalletActivityItem,
  type PayswapWalletOnboardingGuidance,
  type PayswapWalletTokenBalance,
  type PayswapWalletToolRequest,
  type PayswapWalletToolResponse,
} from "@zcode/shared/payswap";
import { createHash } from "node:crypto";
import type { PayswapContractRpcClient } from "./abiFetcher.js";
import type { PayswapContractDailySpendLedger } from "./writeExecutor.js";
import {
  computePrivyWriteCallDigest,
  type ExecuteApprovedPrivyWriteResult,
  type PayswapPrivyApprovalProof,
  type PrivyWriteCoordinator,
} from "./privyWriteCoordinator.js";

const ERC20_BALANCE_OF_ABI = [
  {
    type: "function",
    name: "balanceOf",
    stateMutability: "view",
    inputs: [{ name: "account", type: "address" }],
    outputs: [{ name: "", type: "uint256" }],
  },
] as const;

const ERC20_TRANSFER_ABI = [
  {
    type: "function",
    name: "transfer",
    stateMutability: "nonpayable",
    inputs: [
      { name: "to", type: "address" },
      { name: "amount", type: "uint256" },
    ],
    outputs: [{ name: "", type: "bool" }],
  },
] as const;

const BASESCAN_SEPOLIA_TX_PREFIX = "https://sepolia.basescan.org/tx/";

export interface PayswapWalletConnectionSnapshot {
  readonly connected: boolean;
  readonly accountModel?: PayswapPrivyAccountModel;
  readonly walletId?: string;
  readonly walletAddress?: string;
  readonly managedAppConfigured: boolean;
  readonly managedEmail?: string;
}

export interface PayswapWalletToolsDependencies {
  readonly isEnabled?: () => boolean;
  readonly isLiveWritesEnabled?: () => boolean;
  readonly getWalletConnection: () => Promise<PayswapWalletConnectionSnapshot>;
  readonly rpcClient?: PayswapContractRpcClient;
  readonly writePolicy?: PayswapContractWritePolicy;
  readonly dailySpendLedger?: PayswapContractDailySpendLedger;
  readonly writeCoordinator?: PrivyWriteCoordinator;
  readonly listRecentAlerts?: () => Promise<readonly PayswapContractAlertNotification[]>;
  readonly onRegisterPaymentWatch?: (watch: PayswapExpectedPaymentWatch) => Promise<void> | void;
  readonly nowIso?: () => string;
  readonly generateId?: () => string;
}

export interface PayswapPendingTransferProposal {
  readonly proposalId: string;
  readonly walletId: string;
  readonly providerId: string;
  readonly encodedCall: PayswapHostEncodedCall;
  readonly callDigest: string;
  readonly amountBaseUnits: string;
  readonly dailyMaxAmountBaseUnits: string;
}

export interface PayswapWalletToolsService {
  executeTool(request: PayswapWalletToolRequest): Promise<PayswapWalletToolResponse>;
  confirmApprovedTransfer(input: {
    readonly proposalId: string;
    readonly approval: PayswapPrivyApprovalProof;
    readonly idempotencyKey?: string;
  }): Promise<ExecuteApprovedPrivyWriteResult>;
  listExpectedPaymentWatches(): readonly PayswapExpectedPaymentWatch[];
  reconcileWatchesWithAlerts(
    alerts: readonly PayswapContractAlertNotification[],
  ): readonly PayswapExpectedPaymentWatch[];
}

function buildOnboardingGuidance(
  conn: PayswapWalletConnectionSnapshot,
): PayswapWalletOnboardingGuidance {
  const options: ("create_wallet_email_otp" | "link_own_privy_app")[] = [
    "create_wallet_email_otp",
    "link_own_privy_app",
  ];
  const userMessage = conn.managedAppConfigured
    ? "No Base Sepolia wallet is connected yet. Open Settings → Contract Adapter (or the secure onboarding card) to create a wallet with an email code, or link your own Privy app. Never paste secret keys into chat."
    : "No Base Sepolia wallet is connected yet. Open Settings → Contract Adapter to link your own Privy app (or wait for your operator to configure the PaySwap-run Privy App ID). Never paste secret keys into chat.";
  return Object.freeze({
    action: "open_settings_or_secure_card",
    defaultAccountModel: "payswap_managed",
    managedAppConfigured: conn.managedAppConfigured,
    availableOptions: Object.freeze(options),
    userMessage,
  });
}

function parseHexUint(raw: unknown): bigint {
  if (typeof raw !== "string" || !raw.startsWith("0x")) return 0n;
  const trimmed = raw === "0x" ? "0x0" : raw;
  return BigInt(trimmed);
}

export function createPayswapWalletToolsService(
  deps: PayswapWalletToolsDependencies,
): PayswapWalletToolsService {
  const isEnabled =
    deps.isEnabled ?? (() => process.env[PAYSWAP_CONTRACT_ADAPTER_UI_ENV] === "1");
  const isLiveWritesEnabled =
    deps.isLiveWritesEnabled ??
    (() => process.env[PAYSWAP_PRIVY_LIVE_WRITES_ENV] === "1");
  const getNowIso = deps.nowIso ?? (() => new Date().toISOString());
  const nextId = deps.generateId ?? (() => randomUUID());

  const proposals = new Map<string, PayswapPendingTransferProposal>();
  const watches: PayswapExpectedPaymentWatch[] = [];

  return {
    listExpectedPaymentWatches() {
      return Object.freeze([...watches]);
    },

    reconcileWatchesWithAlerts(alerts) {
      for (let i = 0; i < watches.length; i++) {
        const w = watches[i]!;
        if (w.status === "paid") continue;
        const match = alerts.find((a) => {
          const msgLower = a.summary.toLowerCase();
          const addrMatch = msgLower.includes(w.recipientAddress.toLowerCase());
          const tokenMatch =
            !w.tokenAddress ||
            a.contractAddress.toLowerCase() === w.tokenAddress.toLowerCase();
          return a.eventName.toLowerCase() === "transfer" && (addrMatch || tokenMatch);
        });
        if (match) {
          watches[i] = Object.freeze({
            ...w,
            status: "paid",
            matchedTxHash: match.transactionHash,
          });
        }
      }
      return Object.freeze([...watches]);
    },

    async executeTool(request: PayswapWalletToolRequest): Promise<PayswapWalletToolResponse> {
      if (!isEnabled()) {
        return {
          ok: false,
          tool: request.tool,
          code: "disabled",
          message: "Smart-contract wallet tools are currently disabled.",
        };
      }

      const conn = await deps.getWalletConnection();

      // 1. wallet_status
      if (request.tool === "wallet_status") {
        return {
          ok: true,
          tool: "wallet_status",
          connected: conn.connected,
          ...(conn.accountModel ? { accountModel: conn.accountModel } : {}),
          ...(conn.walletAddress ? { walletAddress: conn.walletAddress } : {}),
          chainId: PAYSWAP_PRIVY_CHAIN_ID,
          liveWritesEnabled: isLiveWritesEnabled(),
          ...(!conn.connected ? { onboarding: buildOnboardingGuidance(conn) } : {}),
        };
      }

      // All remaining tools require a connected wallet address
      if (!conn.connected || !conn.walletAddress || !isAddress(conn.walletAddress)) {
        return {
          ok: false,
          tool: request.tool,
          code: "wallet_not_connected",
          message: "Connect a Base Sepolia wallet first in Settings or via the secure onboarding card.",
          onboarding: buildOnboardingGuidance(conn),
        };
      }

      const walletAddr = getAddress(conn.walletAddress);

      // 2. wallet_balances
      if (request.tool === "wallet_balances") {
        if (!deps.rpcClient) {
          return {
            ok: false,
            tool: "wallet_balances",
            code: "rpc_unavailable",
            message: "Base Sepolia read-only RPC is not configured.",
          };
        }
        const balances: PayswapWalletTokenBalance[] = [];
        try {
          for (const tok of PAYSWAP_BASE_SEPOLIA_TOKENS) {
            let amount: bigint;
            if (tok.isNative) {
              const rawHex = await deps.rpcClient.call("eth_getBalance", [walletAddr, "latest"]);
              amount = parseHexUint(rawHex);
            } else {
              const callData = encodeFunctionData({
                abi: ERC20_BALANCE_OF_ABI,
                functionName: "balanceOf",
                args: [walletAddr],
              });
              const rawHex = await deps.rpcClient.call("eth_call", [
                { to: getAddress(tok.contractAddress!), data: callData },
                "latest",
              ]);
              amount = parseHexUint(rawHex);
            }
            balances.push(
              Object.freeze({
                symbol: tok.symbol,
                name: tok.name,
                ...(tok.contractAddress ? { contractAddress: getAddress(tok.contractAddress) } : {}),
                amountBaseUnits: amount.toString(),
                formatted: `${formatTokenBaseUnits(amount, tok.decimals)} ${tok.symbol}`,
              }),
            );
          }
        } catch {
          return {
            ok: false,
            tool: "wallet_balances",
            code: "rpc_unavailable",
            message: "Could not read balances from Base Sepolia RPC right now.",
          };
        }

        return {
          ok: true,
          tool: "wallet_balances",
          walletAddress: walletAddr,
          chainId: PAYSWAP_PRIVY_CHAIN_ID,
          balances: Object.freeze(balances),
          summaryText: `Base Sepolia balances for ${walletAddr}: ${balances.map((b) => b.formatted).join(", ")}.`,
        };
      }

      // 3. wallet_propose_transfer (proposal ONLY — merchant approves on card!)
      if (request.tool === "wallet_propose_transfer") {
        if (!isAddress(request.toAddress)) {
          return {
            ok: false,
            tool: "wallet_propose_transfer",
            code: "invalid_input",
            message: "Recipient address must be a valid 0x EVM address.",
          };
        }
        const token = findBaseSepoliaToken(request.tokenSymbol);
        if (!token) {
          return {
            ok: false,
            tool: "wallet_propose_transfer",
            code: "unsupported_token",
            message: `Unsupported token "${request.tokenSymbol}". Allowed on Base Sepolia: ${PAYSWAP_BASE_SEPOLIA_TOKENS.map((t) => t.symbol).join(", ")}.`,
          };
        }
        const baseUnits = parseTokenDecimalToBaseUnits(request.amountDecimal, token.decimals);
        if (!baseUnits) {
          return {
            ok: false,
            tool: "wallet_propose_transfer",
            code: "invalid_input",
            message: `Enter a positive ${token.symbol} amount.`,
          };
        }

        const toChecksum = getAddress(request.toAddress);
        const ruleName = token.isNative ? "nativeTransfer" : "transfer";
        const policyRule = deps.writePolicy?.rules.find(
          (r) => r.enabled && r.functionName.toLowerCase() === ruleName.toLowerCase(),
        );
        if (!policyRule) {
          return {
            ok: false,
            tool: "wallet_propose_transfer",
            code: "policy_refused",
            message: `No enabled signed write policy rule permits ${token.symbol} transfers.`,
          };
        }

        const requestedBig = BigInt(baseUnits);
        if (requestedBig > BigInt(policyRule.maxAmountBaseUnits)) {
          return {
            ok: false,
            tool: "wallet_propose_transfer",
            code: "policy_refused",
            message: `Requested amount exceeds the signed per-transaction limit for ${token.symbol}.`,
          };
        }

        // Enforce recipient allowlist if present on signed rule
        for (const constraint of policyRule.argumentConstraints ?? []) {
          if (constraint.kind === "allowlist") {
            const allowed = constraint.values.some(
              (v) => v.toLowerCase() === toChecksum.toLowerCase(),
            );
            if (!allowed) {
              return {
                ok: false,
                tool: "wallet_propose_transfer",
                code: "policy_refused",
                message: `Recipient ${toChecksum} is not in the signed recipient allowlist.`,
              };
            }
          } else if (constraint.kind === "must_equal_own_address") {
            if (toChecksum.toLowerCase() !== walletAddr.toLowerCase()) {
              return {
                ok: false,
                tool: "wallet_propose_transfer",
                code: "policy_refused",
                message: "Signed write policy restricts this transfer to your own wallet address.",
              };
            }
          }
        }

        const targetContract = token.isNative ? toChecksum : getAddress(token.contractAddress!);
        const calldata: Hex = token.isNative
          ? "0x"
          : encodeFunctionData({
              abi: ERC20_TRANSFER_ABI,
              functionName: "transfer",
              args: [toChecksum, requestedBig],
            });
        const selector: Hex = token.isNative ? "0x00000000" : "0xa9059cbb";
        const valueBaseUnits = token.isNative ? baseUnits : "0";
        const calldataDigest =
          "sha256:" + createHash("sha256").update(calldata.toLowerCase(), "utf8").digest("hex");

        const encodedCall: PayswapHostEncodedCall = Object.freeze({
          contractAddress: targetContract,
          functionName: ruleName,
          signature: token.isNative ? "nativeTransfer()" : "transfer(address,uint256)",
          selector,
          stateMutability: token.isNative ? "payable" : "nonpayable",
          normalizedArgs: Object.freeze([toChecksum, baseUnits]),
          valueBaseUnits,
          calldata,
          calldataDigest,
        });

        const utcDate = getNowIso().slice(0, 10);
        const providerId = `privy.${token.symbol.toLowerCase()}.base-sepolia`;
        const dailySpentBefore =
          deps.dailySpendLedger?.getDailySpentBaseUnits({
            providerId,
            chainId: PAYSWAP_PRIVY_CHAIN_ID,
            contractAddress: targetContract,
            selector,
            utcDate,
          }) ?? "0";

        if (BigInt(dailySpentBefore) + requestedBig > BigInt(policyRule.dailyMaxAmountBaseUnits)) {
          return {
            ok: false,
            tool: "wallet_propose_transfer",
            code: "exceeds_daily_limit",
            message: `This transfer would exceed your signed daily ${token.symbol} limit.`,
          };
        }

        const callDigest = computePrivyWriteCallDigest({
          chainId: PAYSWAP_PRIVY_CHAIN_ID,
          contractAddress: targetContract,
          selector,
          calldata,
          valueBaseUnits,
        });
        const proposalId = `prop_${nextId()}`;
        proposals.set(proposalId, {
          proposalId,
          walletId: conn.walletId ?? "wallet_local",
          providerId,
          encodedCall,
          callDigest,
          amountBaseUnits: baseUnits,
          dailyMaxAmountBaseUnits: policyRule.dailyMaxAmountBaseUnits,
        });

        const amountDisplay = `${formatTokenBaseUnits(baseUnits, token.decimals)} ${token.symbol}`;
        return {
          ok: true,
          tool: "wallet_propose_transfer",
          status: "approval_required",
          proposalId,
          callDigest,
          chainId: PAYSWAP_PRIVY_CHAIN_ID,
          fromAddress: walletAddr,
          toAddress: toChecksum,
          tokenSymbol: token.symbol,
          amountDisplay,
          amountBaseUnits: baseUnits,
          dailySpentBeforeBaseUnits: dailySpentBefore,
          dailyMaxAmountBaseUnits: policyRule.dailyMaxAmountBaseUnits,
          liveWritesEnabled: isLiveWritesEnabled(),
          summaryText: `Ready for your approval: send ${amountDisplay} to ${toChecksum} on Base Sepolia. Confirm on the approval card to execute.`,
        };
      }

      // 4. wallet_create_payment_request
      if (request.tool === "wallet_create_payment_request") {
        const requestId = `req_${nextId()}`;
        const built = buildEip681PaymentRequest({
          requestId,
          recipientAddress: walletAddr,
          tokenSymbol: request.tokenSymbol,
          amountDecimal: request.amountDecimal,
          memo: request.memo,
          nowIso: getNowIso(),
        });
        if (!built.ok) {
          return {
            ok: false,
            tool: "wallet_create_payment_request",
            code: "invalid_input",
            message: built.message,
          };
        }
        const watch: PayswapExpectedPaymentWatch = Object.freeze({
          watchId: `watch_${nextId()}`,
          requestId: built.request.requestId,
          chainId: PAYSWAP_PRIVY_CHAIN_ID,
          recipientAddress: built.request.recipientAddress,
          tokenSymbol: built.request.tokenSymbol,
          ...(built.request.tokenAddress ? { tokenAddress: built.request.tokenAddress } : {}),
          expectedAmountBaseUnits: built.request.amountBaseUnits,
          status: "watching",
          createdAtIso: built.request.createdAtIso,
        });
        watches.push(watch);
        await deps.onRegisterPaymentWatch?.(watch);
        return {
          ok: true,
          tool: "wallet_create_payment_request",
          paymentRequest: built.request,
          watch,
        };
      }

      // 5. wallet_recent_activity
      const limit = Math.max(1, Math.min(50, request.limit ?? 10));
      const alerts = (await deps.listRecentAlerts?.()) ?? [];
      this.reconcileWatchesWithAlerts(alerts);
      const items: PayswapWalletActivityItem[] = alerts.slice(0, limit).map((a) =>
        Object.freeze({
          id: a.id,
          summary: a.summary,
          txHash: a.transactionHash,
          explorerUrl: a.explorerTxUrl || `${BASESCAN_SEPOLIA_TX_PREFIX}${a.transactionHash}`,
          timestampIso: new Date(a.timestampMs).toISOString(),
          direction: a.eventName.toLowerCase() === "transfer" ? "incoming" : "event",
        }),
      );
      return {
        ok: true,
        tool: "wallet_recent_activity",
        walletAddress: walletAddr,
        chainId: PAYSWAP_PRIVY_CHAIN_ID,
        items: Object.freeze(items),
        summaryText:
          items.length === 0
            ? `No recent Base Sepolia activity recorded for ${walletAddr}.`
            : `Found ${items.length} recent Base Sepolia activity item(s) for ${walletAddr}.`,
      };
    },

    async confirmApprovedTransfer(input): Promise<ExecuteApprovedPrivyWriteResult> {
      const proposal = proposals.get(input.proposalId);
      if (!proposal) {
        return {
          kind: "refused",
          code: "invalid_input",
          message: "Transfer proposal not found or already executed.",
        };
      }
      if (!deps.writeCoordinator) {
        return {
          kind: "refused",
          code: "live_writes_disabled",
          message: "Privy write coordinator is not configured.",
        };
      }
      proposals.delete(input.proposalId);
      return deps.writeCoordinator.executeApprovedWrite({
        walletId: proposal.walletId,
        providerId: proposal.providerId,
        chainId: PAYSWAP_PRIVY_CHAIN_ID,
        encodedCall: proposal.encodedCall,
        amountBaseUnits: proposal.amountBaseUnits,
        dailyMaxAmountBaseUnits: proposal.dailyMaxAmountBaseUnits,
        idempotencyKey: input.idempotencyKey ?? `tx_${proposal.proposalId}`,
        approval: input.approval,
      });
    },
  };
}
