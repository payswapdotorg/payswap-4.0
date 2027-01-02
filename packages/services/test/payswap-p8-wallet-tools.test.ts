import { describe, expect, it } from "vitest";
import {
  buildEip681PaymentRequest,
  containsPrivySecretMaterial,
  PAYSWAP_BASE_SEPOLIA_USDC_ADDRESS,
  PAYSWAP_PRIVY_CHAIN_ID,
  type PayswapContractAlertNotification,
  type PayswapContractWritePolicy,
} from "@zcode/shared/payswap";
import {
  createPayswapContractDailySpendLedger,
  createPayswapWalletToolsService,
  createPrivyWriteCoordinator,
} from "../src/payswap/contractAdapter/index.js";

const MERCHANT_WALLET = "0x1111111111111111111111111111111111111111";
const ALLOWED_RECIPIENT = "0x2222222222222222222222222222222222222222";
const BLOCKED_RECIPIENT = "0x9999999999999999999999999999999999999999";

const SAMPLE_POLICY: PayswapContractWritePolicy = {
  unverifiedPolicy: "refuse_all",
  ownAddress: MERCHANT_WALLET,
  allowedTokens: [`eip155:84532/erc20:${PAYSWAP_BASE_SEPOLIA_USDC_ADDRESS}`],
  rules: [
    {
      enabled: true,
      selector: "0xa9059cbb",
      functionName: "transfer",
      maxAmountBaseUnits: "50000000", // 50 USDC
      dailyMaxAmountBaseUnits: "100000000", // 100 USDC
      argumentConstraints: [
        { paramName: "to", kind: "allowlist", values: [ALLOWED_RECIPIENT] },
      ],
    },
  ],
};

describe("PaySwap P8 conversational New Task wallet tools (mocked)", () => {
  it("guides disconnected merchants to Settings / secure onboarding card without secrets", async () => {
    const svc = createPayswapWalletToolsService({
      isEnabled: () => true,
      isLiveWritesEnabled: () => false,
      getWalletConnection: async () => ({
        connected: false,
        managedAppConfigured: false,
      }),
    });

    const res = await svc.executeTool({ tool: "wallet_status" });
    expect(res.ok).toBe(true);
    if (res.ok && res.tool === "wallet_status") {
      expect(res.connected).toBe(false);
      expect(res.onboarding?.action).toBe("open_settings_or_secure_card");
      expect(res.onboarding?.defaultAccountModel).toBe("payswap_managed");
      expect(res.onboarding?.managedAppConfigured).toBe(false);
      expect(res.onboarding?.availableOptions).toEqual(["create_wallet_email_otp", "link_own_privy_app"]);
    }
    expect(containsPrivySecretMaterial(res)).toBe(false);

    // Refuses balance read when disconnected
    const bal = await svc.executeTool({ tool: "wallet_balances" });
    expect(bal.ok).toBe(false);
    if (!bal.ok) expect(bal.code).toBe("wallet_not_connected");
  });

  it("reads multi-token balances (native ETH + Base Sepolia USDC) via read-only RPC", async () => {
    const svc = createPayswapWalletToolsService({
      isEnabled: () => true,
      getWalletConnection: async () => ({
        connected: true,
        accountModel: "payswap_managed",
        walletId: "w_demo_1",
        walletAddress: MERCHANT_WALLET,
        managedAppConfigured: true,
      }),
      rpcClient: {
        async call(method) {
          if (method === "eth_getBalance") return "0x" + (50_000_000_000_000_000n).toString(16); // 0.05 ETH
          if (method === "eth_call") return "0x" + (25_500_000n).toString(16).padStart(64, "0"); // 25.5 USDC
          return "0x0";
        },
      },
    });

    const res = await svc.executeTool({ tool: "wallet_balances" });
    expect(res.ok).toBe(true);
    if (res.ok && res.tool === "wallet_balances") {
      expect(res.balances.map((b) => b.formatted)).toEqual(["0.05 ETH", "25.5 USDC"]);
      expect(res.summaryText).toContain("0.05 ETH");
      expect(res.summaryText).toContain("25.5 USDC");
    }
    expect(containsPrivySecretMaterial(res)).toBe(false);
  });

  it("enforces policy refusals, approval-card gating, and live-writes flag on transfers", async () => {
    const ledger = createPayswapContractDailySpendLedger();
    let privySent = 0;
    const coordinator = createPrivyWriteCoordinator({
      dailySpendLedger: ledger,
      isLiveWritesEnabled: () => false, // off by default!
      privyClient: {
        sendEthTransaction: async () => {
          privySent += 1;
          return {
            ok: true,
            transactionId: "tx_1",
            hash: "0xabc",
            caip2: PAYSWAP_PRIVY_CHAIN_ID,
            idempotencyKey: "k1",
            alreadySubmitted: false,
            attempts: 1,
          };
        },
      },
    });

    const svc = createPayswapWalletToolsService({
      isEnabled: () => true,
      isLiveWritesEnabled: () => false,
      getWalletConnection: async () => ({
        connected: true,
        accountModel: "bring_your_own",
        walletId: "w_demo_1",
        walletAddress: MERCHANT_WALLET,
        managedAppConfigured: false,
      }),
      writePolicy: SAMPLE_POLICY,
      dailySpendLedger: ledger,
      writeCoordinator: coordinator,
      nowIso: () => "2027-01-01T19:00:00.000Z",
    });

    // 1. Non-allowlisted recipient refused
    const badRecip = await svc.executeTool({
      tool: "wallet_propose_transfer",
      toAddress: BLOCKED_RECIPIENT,
      tokenSymbol: "USDC",
      amountDecimal: "10",
    });
    expect(badRecip.ok).toBe(false);
    if (!badRecip.ok) expect(badRecip.code).toBe("policy_refused");

    // 2. Amount above per-tx cap (60 > 50 USDC) refused
    const overCap = await svc.executeTool({
      tool: "wallet_propose_transfer",
      toAddress: ALLOWED_RECIPIENT,
      tokenSymbol: "USDC",
      amountDecimal: "60",
    });
    expect(overCap.ok).toBe(false);
    if (!overCap.ok) expect(overCap.code).toBe("policy_refused");

    // 3. Valid transfer returns approval_required proposal (NEVER sends directly!)
    const proposal = await svc.executeTool({
      tool: "wallet_propose_transfer",
      toAddress: ALLOWED_RECIPIENT,
      tokenSymbol: "USDC",
      amountDecimal: "25",
    });
    expect(proposal.ok).toBe(true);
    expect(privySent).toBe(0);
    expect(containsPrivySecretMaterial(proposal)).toBe(false);

    if (proposal.ok && proposal.tool === "wallet_propose_transfer") {
      expect(proposal.status).toBe("approval_required");
      expect(proposal.amountDisplay).toBe("25 USDC");

      // Confirming while live-writes flag is OFF refuses cleanly
      const execRes = await svc.confirmApprovedTransfer({
        proposalId: proposal.proposalId,
        approval: {
          approved: true,
          approvalId: "apr_1",
          callDigest: proposal.callDigest,
          approvedAt: "2027-01-01T19:01:00.000Z",
        },
      });
      expect(execRes.kind).toBe("refused");
      if (execRes.kind === "refused") expect(execRes.code).toBe("live_writes_disabled");
      expect(privySent).toBe(0);
    }
  });

  it("creates EIP-681 payment requests, registers watches, and reports paid activity with BaseScan links", async () => {
    const sampleAlert: PayswapContractAlertNotification = {
      id: "al_1",
      alertId: "alert_usdc_in",
      providerId: "privy.usdc.base-sepolia",
      chainId: PAYSWAP_PRIVY_CHAIN_ID,
      contractAddress: PAYSWAP_BASE_SEPOLIA_USDC_ADDRESS,
      eventName: "Transfer",
      topic0: "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef",
      blockNumber: 123456,
      blockHash: "0xblockhash",
      transactionHash: "0xabcdef1234567890",
      logIndex: 0,
      timestampMs: Date.parse("2027-01-01T19:10:00.000Z"),
      summary: `Transfer of 15 USDC to ${MERCHANT_WALLET}`,
      fields: { to: MERCHANT_WALLET, value: "15000000" },
      explorerTxUrl: "https://sepolia.basescan.org/tx/0xabcdef1234567890",
      confirmations: 3,
    };

    const svc = createPayswapWalletToolsService({
      isEnabled: () => true,
      getWalletConnection: async () => ({
        connected: true,
        accountModel: "payswap_managed",
        walletId: "w_demo_1",
        walletAddress: MERCHANT_WALLET,
        managedAppConfigured: true,
      }),
      listRecentAlerts: async () => [sampleAlert],
    });

    const reqRes = await svc.executeTool({
      tool: "wallet_create_payment_request",
      tokenSymbol: "USDC",
      amountDecimal: "15",
      memo: "Invoice #42",
    });
    expect(reqRes.ok).toBe(true);
    if (reqRes.ok && reqRes.tool === "wallet_create_payment_request") {
      expect(reqRes.paymentRequest.eip681Uri).toBe(
        `ethereum:${PAYSWAP_BASE_SEPOLIA_USDC_ADDRESS}@84532/transfer?address=${MERCHANT_WALLET}&uint256=15000000`,
      );
      expect(reqRes.paymentRequest.qrPayload).toBe(reqRes.paymentRequest.eip681Uri);
      expect(reqRes.watch.status).toBe("watching");
    }

    // ETH payment request URI check
    const ethReq = buildEip681PaymentRequest({
      requestId: "req_eth",
      recipientAddress: MERCHANT_WALLET,
      tokenSymbol: "ETH",
      amountDecimal: "0.01",
    });
    expect(ethReq.ok).toBe(true);
    if (ethReq.ok) {
      expect(ethReq.request.eip681Uri).toBe(`ethereum:${MERCHANT_WALLET}@84532?value=10000000000000000`);
    }

    // Recent activity reconciles watch to paid and includes explorer link
    const act = await svc.executeTool({ tool: "wallet_recent_activity", limit: 5 });
    expect(act.ok).toBe(true);
    if (act.ok && act.tool === "wallet_recent_activity") {
      expect(act.items).toHaveLength(1);
      expect(act.items[0]!.explorerUrl).toBe("https://sepolia.basescan.org/tx/0xabcdef1234567890");
    }
    expect(svc.listExpectedPaymentWatches()[0]!.status).toBe("paid");
    expect(svc.listExpectedPaymentWatches()[0]!.matchedTxHash).toBe("0xabcdef1234567890");
    expect(containsPrivySecretMaterial(act)).toBe(false);
  });
});
