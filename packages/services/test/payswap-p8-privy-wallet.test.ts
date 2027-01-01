import { describe, expect, it } from "vitest";
import { createPublicKey, generateKeyPairSync, verify as cryptoVerify } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Abi } from "viem";
import {
  PAYSWAP_PRIVY_CHAIN_ID,
  PAYSWAP_PRIVY_CHAIN_ID_NUM,
  redactPrivySecrets,
  translateWritePolicyToPrivyPolicy,
  validatePrivyCredentialsInput,
  type PayswapContractWritePolicy,
  type PayswapHostEncodedCall,
} from "@zcode/shared/payswap";
import {
  canonicalizeJson,
  computePrivyWriteCallDigest,
  createPayswapContractDailySpendLedger,
  createPrivyRestClient,
  createPrivyWriteCoordinator,
  parsePrivyP256PrivateKey,
  signPrivyRequest,
  type PrivyFetchFn,
} from "../src/payswap/contractAdapter/index.js";

const USDC_BASE_SEPOLIA = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const MERCHANT_ADDR = "0x1111111111111111111111111111111111111111";
const RECIPIENT_ADDR = "0x2222222222222222222222222222222222222222";
const UNISWAP_ROUTER = "0x3333333333333333333333333333333333333333";

const USDC_ABI: Abi = [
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
  {
    type: "function",
    name: "approve",
    stateMutability: "nonpayable",
    inputs: [
      { name: "spender", type: "address" },
      { name: "amount", type: "uint256" },
    ],
    outputs: [{ name: "", type: "bool" }],
  },
];

function makeTestP256Key(): { readonly walletAuth: string; readonly publicKeyPem: string } {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const pkcs8Pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const b64 = pkcs8Pem
    .replace(/-----BEGIN PRIVATE KEY-----/g, "")
    .replace(/-----END PRIVATE KEY-----/g, "")
    .replace(/\s+/g, "");
  return {
    walletAuth: `wallet-auth:${b64}`,
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
}

function makeSampleWritePolicy(): PayswapContractWritePolicy {
  return {
    unverifiedPolicy: "refuse_all",
    ownAddress: MERCHANT_ADDR,
    allowedTokens: [`eip155:84532/erc20:${USDC_BASE_SEPOLIA}`],
    rules: [
      {
        enabled: true,
        selector: "0xa9059cbb",
        functionName: "transfer",
        maxAmountBaseUnits: "50000000", // 50 USDC
        dailyMaxAmountBaseUnits: "100000000", // 100 USDC
        argumentConstraints: [
          { paramName: "to", kind: "allowlist", values: [RECIPIENT_ADDR] },
        ],
      },
      {
        enabled: true,
        selector: "0x095ea7b3",
        functionName: "approve",
        maxAmountBaseUnits: "50000000",
        dailyMaxAmountBaseUnits: "100000000",
        argumentConstraints: [
          { paramName: "spender", kind: "allowlist", values: [UNISWAP_ROUTER] },
        ],
      },
    ],
  };
}

function makeEncodedTransferCall(calldata = "0xa9059cbb00000000000000000000000022222222222222222222222222222222222222220000000000000000000000000000000000000000000000000000000001c9c380"): PayswapHostEncodedCall {
  return {
    contractAddress: USDC_BASE_SEPOLIA,
    functionName: "transfer",
    signature: "transfer(address,uint256)",
    selector: "0xa9059cbb",
    stateMutability: "nonpayable",
    normalizedArgs: [RECIPIENT_ADDR, "30000000"],
    valueBaseUnits: "0",
    calldata: calldata as `0x${string}`,
    calldataDigest: "sha256:0000000000000000000000000000000000000000000000000000000000000000",
  };
}

describe("PaySwap P8 Privy policy translation", () => {
  it("translates signed USDC transfer/approve writePolicy into a default-deny Base Sepolia Privy policy", () => {
    const res = translateWritePolicyToPrivyPolicy({
      policyName: "PaySwap USDC Testnet Policy",
      chainId: PAYSWAP_PRIVY_CHAIN_ID,
      contractAddress: USDC_BASE_SEPOLIA,
      abi: USDC_ABI,
      writePolicy: makeSampleWritePolicy(),
      abiVerified: true,
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.policy.version).toBe("1.0");
    expect(res.policy.chain_type).toBe("ethereum");

    // Explicit DENY rules for key export and raw blind signing
    const denyMethods = res.policy.rules
      .filter((r) => r.action === "DENY")
      .map((r) => r.method);
    expect(denyMethods).toContain("exportPrivateKey");
    expect(denyMethods).toContain("eth_sign");
    expect(denyMethods).toContain("eth_signTransaction");

    // Only 2 ALLOW rules (transfer and approve), both pinned to chain 84532 + USDC contract
    const allowRules = res.policy.rules.filter((r) => r.action === "ALLOW");
    expect(allowRules).toHaveLength(2);
    expect(res.aggregations).toHaveLength(2);

    const transferRule = allowRules[0]!;
    expect(transferRule.method).toBe("eth_sendTransaction");
    expect(transferRule.conditions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ field_source: "ethereum_transaction", field: "chain_id", operator: "eq", value: "84532" }),
        expect.objectContaining({ field_source: "ethereum_transaction", field: "to", operator: "eq", value: USDC_BASE_SEPOLIA }),
        expect.objectContaining({ field_source: "ethereum_calldata", field: "function_name", operator: "eq", value: "transfer" }),
        expect.objectContaining({ field_source: "ethereum_calldata", field: "transfer.amount", operator: "lte", value: "50000000" }),
        expect.objectContaining({ field_source: "ethereum_calldata", field: "transfer.to", operator: "in", value: [RECIPIENT_ADDR] }),
        expect.objectContaining({ field_source: "reference", operator: "lte", value: "100000000" }),
      ]),
    );
    expect(res.aggregations[0]!.window).toEqual({ type: "rolling", duration: "24h" });
  });

  it("refuses mainnet / non-84532 chains, unverified contracts, unlimited approvals, and empty rules", () => {
    const mainnet = translateWritePolicyToPrivyPolicy({
      policyName: "Mainnet",
      chainId: "eip155:8453",
      contractAddress: USDC_BASE_SEPOLIA,
      abi: USDC_ABI,
      writePolicy: makeSampleWritePolicy(),
    });
    expect(mainnet.ok).toBe(false);
    if (!mainnet.ok) expect(mainnet.code).toBe("unsupported_chain");

    const unverified = translateWritePolicyToPrivyPolicy({
      policyName: "Unverified",
      chainId: PAYSWAP_PRIVY_CHAIN_ID,
      contractAddress: USDC_BASE_SEPOLIA,
      abi: USDC_ABI,
      writePolicy: makeSampleWritePolicy(),
      abiVerified: false,
    });
    expect(unverified.ok).toBe(false);

    const unlimited = translateWritePolicyToPrivyPolicy({
      policyName: "Unlimited",
      chainId: PAYSWAP_PRIVY_CHAIN_ID,
      contractAddress: USDC_BASE_SEPOLIA,
      abi: USDC_ABI,
      writePolicy: {
        ...makeSampleWritePolicy(),
        rules: [
          {
            enabled: true,
            selector: "0x095ea7b3",
            functionName: "approve",
            maxAmountBaseUnits: ((1n << 256n) - 1n).toString(),
            dailyMaxAmountBaseUnits: ((1n << 256n) - 1n).toString(),
          },
        ],
      },
    });
    expect(unlimited.ok).toBe(false);

    const empty = translateWritePolicyToPrivyPolicy({
      policyName: "Empty",
      chainId: PAYSWAP_PRIVY_CHAIN_ID,
      contractAddress: USDC_BASE_SEPOLIA,
      abi: USDC_ABI,
      writePolicy: { ...makeSampleWritePolicy(), rules: [] },
    });
    expect(empty.ok).toBe(false);
  });
});

describe("PaySwap P8 Privy REST client (auth signatures, connection check, idempotency & retry)", () => {
  it("computes valid RFC 8785 canonical JSON and verifiable ECDSA P-256 authorization signatures", () => {
    const { walletAuth, publicKeyPem } = makeTestP256Key();
    const keyObj = parsePrivyP256PrivateKey(walletAuth);
    const signed = signPrivyRequest({
      method: "POST",
      url: "https://api.privy.io/v1/wallets/w_123/rpc/",
      body: { z: 1, a: { c: 3, b: 2 } },
      appId: "app_test_1234",
      privateKey: keyObj,
      idempotencyKey: "idem-001",
      requestExpiryMs: 1800000000000,
    });

    expect(signed.canonicalPayload).toBe(
      canonicalizeJson({
        version: 1,
        method: "POST",
        url: "https://api.privy.io/v1/wallets/w_123/rpc",
        body: { a: { b: 2, c: 3 }, z: 1 },
        headers: {
          "privy-app-id": "app_test_1234",
          "privy-idempotency-key": "idem-001",
          "privy-request-expiry": "1800000000000",
        },
      }),
    );

    const verified = cryptoVerify(
      "sha256",
      Buffer.from(signed.canonicalPayload, "utf8"),
      createPublicKey(publicKeyPem),
      Buffer.from(signed.signature, "base64"),
    );
    expect(verified).toBe(true);
  });

  it("checks connection without moving funds and handles errors without leaking secrets", async () => {
    const { walletAuth } = makeTestP256Key();
    const appSecret = "privy_super_secret_9876543210";

    const okClient = createPrivyRestClient({
      appId: "app_demo_1234",
      appSecret,
      authPrivateKey: walletAuth,
      fetchFn: async (url, init) => {
        expect(init.method).toBe("GET");
        expect(url).toContain("/wallets?chain_type=ethereum&limit=1");
        expect(init.headers["privy-app-id"]).toBe("app_demo_1234");
        expect(init.headers.Authorization).toMatch(/^Basic /);
        return { status: 200, ok: true, text: async () => JSON.stringify({ data: [{ id: "w_1" }] }) };
      },
    });
    const okRes = await okClient.checkConnection();
    expect(okRes.ok).toBe(true);
    if (okRes.ok) expect(okRes.walletCount).toBe(1);

    // 401 unauthorized + echo of secret in server error body -> must be scrubbed!
    const badAuthClient = createPrivyRestClient({
      appId: "app_demo_1234",
      appSecret,
      authPrivateKey: walletAuth,
      fetchFn: async () => ({
        status: 401,
        ok: false,
        text: async () => `Unauthorized for ${appSecret} and ${walletAuth}`,
      }),
    });
    const badRes = await badAuthClient.checkConnection();
    expect(badRes.ok).toBe(false);
    if (!badRes.ok) {
      expect(badRes.code).toBe("invalid_credentials");
      expect(badRes.message).not.toContain(appSecret);
      expect(badRes.message).not.toContain(walletAuth);
    }

    // Network error throwing secret text -> must be scrubbed!
    const netErrClient = createPrivyRestClient({
      appId: "app_demo_1234",
      appSecret,
      authPrivateKey: walletAuth,
      fetchFn: async () => {
        throw new Error(`ECONNREFUSED Basic dGVzdDpzZWNyZXQ= ${appSecret} ${walletAuth}`);
      },
    });
    const netRes = await netErrClient.checkConnection();
    expect(netRes.ok).toBe(false);
    if (!netRes.ok) {
      expect(netRes.code).toBe("network_error");
      expect(netRes.message).not.toContain(appSecret);
      expect(netRes.message).not.toContain("dGVzdDpzZWNyZXQ=");
      expect(netRes.message).not.toContain(walletAuth.slice(12));
    }

    // Non-P-256 / corrupt auth key fails locally without making any HTTP call
    let called = false;
    const badKeyClient = createPrivyRestClient({
      appId: "app_demo_1234",
      appSecret,
      authPrivateKey: "wallet-auth:bm90LWEtdmFsaWQtcGtjczgta2V5LWZvci1wMjU2LXNpZ25pbmc=",
      fetchFn: async () => {
        called = true;
        return { status: 200, ok: true, text: async () => "{}" };
      },
    });
    const badKeyRes = await badKeyClient.checkConnection();
    expect(badKeyRes.ok).toBe(false);
    expect(called).toBe(false);
    if (!badKeyRes.ok) expect(badKeyRes.code).toBe("invalid_auth_key");
  });

  it("creates aggregations + policy + wallet with policy attached via ensureWalletWithPolicy", async () => {
    const { walletAuth } = makeTestP256Key();
    const calls: { method: string; url: string; body?: Record<string, unknown>; idem?: string }[] = [];
    let aggSeq = 0;

    const client = createPrivyRestClient({
      appId: "app_demo_1234",
      appSecret: "privy_secret_12345678",
      authPrivateKey: walletAuth,
      fetchFn: async (url, init) => {
        const parsed = init.body ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
        calls.push({ method: init.method, url, body: parsed, idem: init.headers["privy-idempotency-key"] });
        if (url.endsWith("/aggregations")) {
          aggSeq += 1;
          return { status: 200, ok: true, text: async () => JSON.stringify({ id: `agg_${aggSeq}` }) };
        }
        if (url.endsWith("/policies")) {
          return { status: 200, ok: true, text: async () => JSON.stringify({ id: "pol_usdc_1" }) };
        }
        if (url.endsWith("/wallets")) {
          return {
            status: 200,
            ok: true,
            text: async () =>
              JSON.stringify({
                id: "w_base_sepolia_1",
                address: MERCHANT_ADDR,
                chain_type: "ethereum",
                policy_ids: ["pol_usdc_1"],
              }),
          };
        }
        return { status: 404, ok: false, text: async () => "{}" };
      },
    });

    const ensured = await client.ensureWalletWithPolicy({
      policyName: "USDC Policy",
      chainId: PAYSWAP_PRIVY_CHAIN_ID,
      contractAddress: USDC_BASE_SEPOLIA,
      abi: USDC_ABI,
      writePolicy: makeSampleWritePolicy(),
      abiVerified: true,
    });

    expect(ensured.created).toBe(true);
    expect(ensured.policyId).toBe("pol_usdc_1");
    expect(ensured.aggregationIds).toEqual(["agg_1", "agg_2"]);
    expect(ensured.wallet.id).toBe("w_base_sepolia_1");

    const walletCreate = calls.find((c) => c.url.endsWith("/wallets"))!;
    expect(walletCreate.body?.policy_ids).toEqual(["pol_usdc_1"]);
    expect(walletCreate.idem).toBeTruthy();

    // Policy references resolved aggregation IDs
    const policyCreate = calls.find((c) => c.url.endsWith("/policies"))!;
    expect(JSON.stringify(policyCreate.body)).toContain("aggregation.agg_1");
    expect(JSON.stringify(policyCreate.body)).toContain("aggregation.agg_2");
  });

  it("on 5xx/timeout, looks up original tx status BEFORE retrying with a new idempotency key", async () => {
    const { walletAuth } = makeTestP256Key();
    const seenKeys: string[] = [];
    let rpcAttempts = 0;
    let lookupCalls = 0;

    // Case A: 503 on first attempt, lookup shows tx NOT found -> retries with a NEW idempotency key and succeeds
    const retryClient = createPrivyRestClient({
      appId: "app_demo_1234",
      appSecret: "privy_secret_12345678",
      authPrivateKey: walletAuth,
      generateIdempotencyKey: (() => {
        let n = 0;
        return () => `idem-retry-${++n}`;
      })(),
      fetchFn: async (url, init) => {
        if (url.includes("/rpc")) {
          rpcAttempts += 1;
          seenKeys.push(init.headers["privy-idempotency-key"] ?? "");
          expect(init.headers["privy-authorization-signature"]).toBeTruthy();
          expect(init.headers["privy-request-expiry"]).toBeTruthy();
          if (rpcAttempts === 1) {
            return { status: 503, ok: false, text: async () => JSON.stringify({ error: "temporary_outage" }) };
          }
          return {
            status: 200,
            ok: true,
            text: async () =>
              JSON.stringify({
                method: "eth_sendTransaction",
                data: { transaction_id: "tx_ok_2", hash: "0xabc123", caip2: PAYSWAP_PRIVY_CHAIN_ID },
              }),
          };
        }
        if (url.includes("/transactions")) {
          lookupCalls += 1;
          return { status: 200, ok: true, text: async () => JSON.stringify({ data: [] }) };
        }
        return { status: 404, ok: false, text: async () => "{}" };
      },
    });

    const resA = await retryClient.sendEthTransaction({
      walletId: "w_1",
      chainId: PAYSWAP_PRIVY_CHAIN_ID_NUM,
      to: USDC_BASE_SEPOLIA,
      data: "0xa9059cbb",
      idempotencyKey: "idem-first",
    });
    expect(resA.ok).toBe(true);
    expect(lookupCalls).toBe(1);
    expect(seenKeys).toEqual(["idem-first", "idem-retry-1"]);
    if (resA.ok) {
      expect(resA.transactionId).toBe("tx_ok_2");
      expect(resA.attempts).toBe(2);
    }

    // Case B: timeout on first attempt, lookup finds original tx ALREADY broadcasted -> MUST NOT retry!
    let rpcCallsB = 0;
    const dedupeClient = createPrivyRestClient({
      appId: "app_demo_1234",
      appSecret: "privy_secret_12345678",
      authPrivateKey: walletAuth,
      fetchFn: async (url) => {
        if (url.includes("/rpc")) {
          rpcCallsB += 1;
          throw new Error("Request timed out");
        }
        if (url.includes("/transactions")) {
          return {
            status: 200,
            ok: true,
            text: async () =>
              JSON.stringify({
                data: [
                  {
                    id: "tx_already_sent",
                    status: "broadcasted",
                    hash: "0xdeadbeef",
                    caip2: PAYSWAP_PRIVY_CHAIN_ID,
                    to: USDC_BASE_SEPOLIA,
                    data: "0xa9059cbb",
                    idempotency_key: "idem-timeout-1",
                  },
                ],
              }),
          };
        }
        return { status: 404, ok: false, text: async () => "{}" };
      },
    });

    const resB = await dedupeClient.sendEthTransaction({
      walletId: "w_1",
      chainId: PAYSWAP_PRIVY_CHAIN_ID_NUM,
      to: USDC_BASE_SEPOLIA,
      data: "0xa9059cbb",
      idempotencyKey: "idem-timeout-1",
    });
    expect(rpcCallsB).toBe(1);
    expect(resB.ok).toBe(true);
    if (resB.ok) {
      expect(resB.alreadySubmitted).toBe(true);
      expect(resB.transactionId).toBe("tx_already_sent");
      expect(resB.hash).toBe("0xdeadbeef");
    }

    // Case C: refuses non-84532 chain before any HTTP call
    const resC = await dedupeClient.sendEthTransaction({
      walletId: "w_1",
      chainId: 1,
      to: USDC_BASE_SEPOLIA,
      data: "0xa9059cbb",
    });
    expect(resC.ok).toBe(false);
    if (!resC.ok) expect(resC.code).toBe("unsupported_chain");
  });
});

describe("PaySwap P8 Privy write coordinator (flag, approval gate, serialization, durable daily cap)", () => {
  it("refuses writes when live-writes flag is off (default) or approval is missing/mismatched", async () => {
    const ledger = createPayswapContractDailySpendLedger();
    let sent = 0;
    const mockClient = {
      sendEthTransaction: async () => {
        sent += 1;
        return {
          ok: true as const,
          transactionId: "tx_1",
          hash: "0x1",
          caip2: PAYSWAP_PRIVY_CHAIN_ID,
          idempotencyKey: "k1",
          alreadySubmitted: false,
          attempts: 1,
        };
      },
    };

    const call = makeEncodedTransferCall();
    const digest = computePrivyWriteCallDigest({ ...call, chainId: PAYSWAP_PRIVY_CHAIN_ID });

    // Default flag off
    const disabledCoord = createPrivyWriteCoordinator({
      privyClient: mockClient,
      dailySpendLedger: ledger,
      isLiveWritesEnabled: () => false,
    });
    const rDisabled = await disabledCoord.executeApprovedWrite({
      walletId: "w_1",
      providerId: "usdc.base-sepolia",
      chainId: PAYSWAP_PRIVY_CHAIN_ID,
      encodedCall: call,
      amountBaseUnits: "10000000",
      dailyMaxAmountBaseUnits: "100000000",
      idempotencyKey: "k1",
      approval: { approved: true, approvalId: "apr_1", callDigest: digest, approvedAt: "2027-01-01T12:00:00Z" },
    });
    expect(rDisabled.kind).toBe("refused");
    if (rDisabled.kind === "refused") expect(rDisabled.code).toBe("live_writes_disabled");
    expect(sent).toBe(0);

    // Enabled, but missing approval
    const enabledCoord = createPrivyWriteCoordinator({
      privyClient: mockClient,
      dailySpendLedger: ledger,
      isLiveWritesEnabled: () => true,
    });
    const rNoApproval = await enabledCoord.executeApprovedWrite({
      walletId: "w_1",
      providerId: "usdc.base-sepolia",
      chainId: PAYSWAP_PRIVY_CHAIN_ID,
      encodedCall: call,
      amountBaseUnits: "10000000",
      dailyMaxAmountBaseUnits: "100000000",
      idempotencyKey: "k1",
    });
    expect(rNoApproval.kind).toBe("refused");
    if (rNoApproval.kind === "refused") expect(rNoApproval.code).toBe("approval_required");

    // Wrong approval digest
    const rMismatch = await enabledCoord.executeApprovedWrite({
      walletId: "w_1",
      providerId: "usdc.base-sepolia",
      chainId: PAYSWAP_PRIVY_CHAIN_ID,
      encodedCall: call,
      amountBaseUnits: "10000000",
      dailyMaxAmountBaseUnits: "100000000",
      idempotencyKey: "k1",
      approval: { approved: true, approvalId: "apr_2", callDigest: "0".repeat(64), approvedAt: "2027-01-01T12:00:00Z" },
    });
    expect(rMismatch.kind).toBe("refused");
    if (rMismatch.kind === "refused") expect(rMismatch.code).toBe("approval_mismatch");
    expect(sent).toBe(0);
  });

  it("serializes concurrent writes one-at-a-time per wallet and enforces PaySwap's own durable daily cap", async () => {
    const dir = mkdtempSync(join(tmpdir(), "payswap-privy-ledger-"));
    const ledgerPath = join(dir, "daily-spend.json");
    try {
      const ledger = createPayswapContractDailySpendLedger({ filePath: ledgerPath });
      let inFlight = 0;
      let maxConcurrent = 0;
      let privyCalls = 0;

      const mockClient = {
        sendEthTransaction: async (input: { readonly idempotencyKey?: string }) => {
          privyCalls += 1;
          inFlight += 1;
          maxConcurrent = Math.max(maxConcurrent, inFlight);
          await new Promise((r) => setTimeout(r, 25));
          inFlight -= 1;
          return {
            ok: true as const,
            transactionId: `tx_${privyCalls}`,
            hash: `0xhash${privyCalls}`,
            caip2: PAYSWAP_PRIVY_CHAIN_ID,
            idempotencyKey: input.idempotencyKey ?? "k",
            alreadySubmitted: false,
            attempts: 1,
          };
        },
      };

      const coord = createPrivyWriteCoordinator({
        privyClient: mockClient,
        dailySpendLedger: ledger,
        isLiveWritesEnabled: () => true,
        nowIso: () => "2027-01-01T15:00:00.000Z",
      });

      const call = makeEncodedTransferCall();
      const digest = computePrivyWriteCallDigest({ ...call, chainId: PAYSWAP_PRIVY_CHAIN_ID });
      const approval = {
        approved: true,
        approvalId: "apr_concurrent",
        callDigest: digest,
        approvedAt: "2027-01-01T14:59:59.000Z",
      };

      // Fire 3 concurrent writes of 40 USDC each against a 100 USDC daily cap:
      // Strictly serialized -> 1st (40) & 2nd (80) succeed, 3rd (120 > 100) is refused BEFORE calling Privy!
      const [r1, r2, r3] = await Promise.all([
        coord.executeApprovedWrite({
          walletId: "w_serial",
          providerId: "usdc.base-sepolia",
          chainId: PAYSWAP_PRIVY_CHAIN_ID,
          encodedCall: call,
          amountBaseUnits: "40000000",
          dailyMaxAmountBaseUnits: "100000000",
          idempotencyKey: "k-conc-1",
          approval,
        }),
        coord.executeApprovedWrite({
          walletId: "w_serial",
          providerId: "usdc.base-sepolia",
          chainId: PAYSWAP_PRIVY_CHAIN_ID,
          encodedCall: call,
          amountBaseUnits: "40000000",
          dailyMaxAmountBaseUnits: "100000000",
          idempotencyKey: "k-conc-2",
          approval,
        }),
        coord.executeApprovedWrite({
          walletId: "w_serial",
          providerId: "usdc.base-sepolia",
          chainId: PAYSWAP_PRIVY_CHAIN_ID,
          encodedCall: call,
          amountBaseUnits: "40000000",
          dailyMaxAmountBaseUnits: "100000000",
          idempotencyKey: "k-conc-3",
          approval,
        }),
      ]);

      expect(maxConcurrent).toBe(1);
      expect(privyCalls).toBe(2);
      expect(r1.kind).toBe("sent");
      expect(r2.kind).toBe("sent");
      expect(r3.kind).toBe("refused");
      if (r3.kind === "refused") expect(r3.code).toBe("exceeds_daily_limit");

      // Reload ledger from disk (simulating restart) -> 80 USDC already spent persists!
      const reloadedLedger = createPayswapContractDailySpendLedger({ filePath: ledgerPath });
      const coordAfterRestart = createPrivyWriteCoordinator({
        privyClient: mockClient,
        dailySpendLedger: reloadedLedger,
        isLiveWritesEnabled: () => true,
        nowIso: () => "2027-01-01T16:00:00.000Z",
      });
      const r4 = await coordAfterRestart.executeApprovedWrite({
        walletId: "w_serial",
        providerId: "usdc.base-sepolia",
        chainId: PAYSWAP_PRIVY_CHAIN_ID,
        encodedCall: call,
        amountBaseUnits: "25000000", // 80 + 25 = 105 > 100
        dailyMaxAmountBaseUnits: "100000000",
        idempotencyKey: "k-after-restart",
        approval,
      });
      expect(r4.kind).toBe("refused");
      if (r4.kind === "refused") expect(r4.code).toBe("exceeds_daily_limit");
      expect(privyCalls).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("validates credential inputs and redacts secrets cleanly", () => {
    const { walletAuth } = makeTestP256Key();
    expect(
      validatePrivyCredentialsInput({
        appId: "app_12345",
        appSecret: "sec_12345678",
        authPrivateKey: walletAuth,
      }).ok,
    ).toBe(true);

    expect(
      validatePrivyCredentialsInput({
        appId: "bad id!",
        appSecret: "sec_12345678",
        authPrivateKey: walletAuth,
      }).ok,
    ).toBe(false);

    const scrubbed = redactPrivySecrets(
      `Failed Basic abc123== secret=my_super_secret_99 key=${walletAuth}`,
      ["my_super_secret_99", walletAuth],
    );
    expect(scrubbed).not.toContain("my_super_secret_99");
    expect(scrubbed).not.toContain("abc123==");
    expect(scrubbed).not.toContain(walletAuth.slice(12));
  });
});
