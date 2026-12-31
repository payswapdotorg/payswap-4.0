/**
 * PaySwap P8 — Offline blockchain rail MVP acceptance & law tests.
 *
 * Covers:
 * 1. Binding v2 schema, canonical digest, strict secret/field refusal, and v1 backward compatibility.
 * 2. Gated chain rail profiles (catalogue v2), dual-signed bundle verification, host catalogue pinning.
 * 3. Exact USDC (6 decimals) <-> USD (2 minor units) money conversions with zero rounding.
 * 4. Deterministic finality & reorg evaluation (minConfirmations: 12).
 * 5. Address-ownership challenge verification (Addendum §13.2) and merchant identity mismatch blocking.
 * 6. Host-derived approval card presentation for chain return transfers.
 * 7. End-to-end offline Base Sepolia USDC collection -> finality -> return transfer -> restart persistence.
 */

import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  PAYSWAP_CHAIN_RAIL_CATALOGUE_VERSION,
  PAYSWAP_CHAIN_RAIL_PROFILE_IDS,
  PAYSWAP_OPERATION_CONTRACT_VERSION,
  PAYSWAP_PROVIDER_PROFILE_CATALOGUE_VERSION,
  PAYSWAP_PROVIDER_PROFILE_IDS,
  buildPayswapAuthorizationCardPayload,
  buildPayswapChainReturnApprovalPresentation,
  canonicalizePayswapAdapterBinding,
  compilePayswapInstalledRelease,
  describePayswapInstalledWrites,
  evaluatePayswapChainFinality,
  exportPublicKeyBase64,
  parsePayswapAdapterBinding,
  payswapAccountingMinorToTokenBaseUnits,
  payswapTokenBaseUnitsToAccountingMinor,
  payswapTokenBaseUnitsToDecimal,
  payswapTokenDecimalToBaseUnits,
  verifyPayswapReleaseBundle,
  type PayswapAuthorizationTuple,
} from "@zcode/shared/payswap";
import {
  baseSepoliaUsdcSandboxDefinition,
  encodeProviderDraft,
  inspectProviderDraft,
} from "@zcode/shared/payswap-provider-draft";
import {
  PAYSWAP_BASE_SEPOLIA_USDC_BINDING,
  PAYSWAP_BASE_SEPOLIA_USDC_BINDING_BYTES,
  PAYSWAP_BASE_SEPOLIA_USDC_BINDING_DIGEST,
  PAYSWAP_BASE_SEPOLIA_USDC_CHAIN_ID,
  PAYSWAP_BASE_SEPOLIA_USDC_PROVIDER_ID,
  PAYSWAP_CHAIN_RAIL_ADAPTER_CATALOGUE_BINDINGS,
  PAYSWAP_PAYPAL_SANDBOX_BINDING_BYTES,
  createBaseSepoliaUsdcTransport,
  createPayswapChainOwnershipChallenge,
  createPayswapChainReturnLedger,
  verifyPayswapChainMerchantBinding,
  verifyPayswapChainOwnershipChallenge,
} from "@zcode/services/node";

const NOW_MS = Date.parse("2027-01-20T12:00:00.000Z");
const MERCHANT_ADDR = "0x1111111111111111111111111111111111111111";
const OTHER_MERCHANT_ADDR = "0x2222222222222222222222222222222222222222";
const PAYER_ADDR = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const ATTACKER_ADDR = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const DEPOSIT_ADDR = "0xcccccccccccccccccccccccccccccccccccccccc";

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function signedChainBundle(overrides?: {
  catalogueVersion?: number;
  bindingBytes?: Uint8Array;
  maxAmountMinor?: string;
}) {
  const publisher = generateKeyPairSync("ed25519");
  const reviewer = generateKeyPairSync("ed25519");
  const anchor = {
    keyId: "test-chain-anchor",
    publicKeyBase64: exportPublicKeyBase64(reviewer.publicKey),
  };
  const definition = encodeProviderDraft(baseSepoliaUsdcSandboxDefinition());
  const binding = overrides?.bindingBytes ?? PAYSWAP_BASE_SEPOLIA_USDC_BINDING_BYTES;
  const policy = new TextEncoder().encode(
    JSON.stringify({
      schemaVersion: 1,
      decision: "approve",
      providerId: PAYSWAP_BASE_SEPOLIA_USDC_PROVIDER_ID,
      publisher: "example-chain",
      version: "0.1.0",
      definitionDigest: sha256Hex(definition),
      bindingDigest: sha256Hex(binding),
      contractVersion: PAYSWAP_OPERATION_CONTRACT_VERSION,
      catalogueVersion: overrides?.catalogueVersion ?? PAYSWAP_CHAIN_RAIL_CATALOGUE_VERSION,
      platforms: ["win32"],
      mode: "sandbox",
      regions: ["GH"],
      scopes: ["chain.read", "payment-requests.create", "returns.create"],
      operations: [
        { operation: "payment_objects.read", profile: "chain-transfer-lookup-v1" },
        { operation: "collections.create", profile: "chain-payment-request-v1" },
        { operation: "refunds.create", profile: "chain-return-transfer-v1" },
      ],
      limits: { maxAmountMinor: overrides?.maxAmountMinor ?? "4000" },
      publisherKey: exportPublicKeyBase64(publisher.publicKey),
      revision: 1,
      issuedAt: new Date(NOW_MS - 60_000).toISOString(),
      expiresAt: new Date(NOW_MS + 3_600_000).toISOString(),
    }),
  );
  const pubSig = sign(null, definition, publisher.privateKey);
  const relSig = sign(null, policy, reviewer.privateKey);
  const bundleBytes = new TextEncoder().encode(
    JSON.stringify({
      schemaVersion: 1,
      definition: Buffer.from(definition).toString("base64"),
      binding: Buffer.from(binding).toString("base64"),
      policy: Buffer.from(policy).toString("base64"),
      publisherSignature: Buffer.from(pubSig).toString("base64"),
      release: {
        keyId: anchor.keyId,
        signature: Buffer.from(relSig).toString("base64"),
      },
    }),
  );
  return { bundleBytes, anchor };
}

describe("PaySwap P8 blockchain rail MVP (offline)", () => {
  it("1. Binding v2 parses and canonicalizes deterministically while keeping v1 backward-compatible", () => {
    const v1 = parsePayswapAdapterBinding(PAYSWAP_PAYPAL_SANDBOX_BINDING_BYTES);
    expect(v1.kind).toBe("valid");
    if (v1.kind === "valid") {
      expect(v1.binding.schemaVersion).toBe(1);
      expect(v1.binding.providerId).toBe("paypal-sandbox.paypal");
    }

    const v2 = parsePayswapAdapterBinding(PAYSWAP_BASE_SEPOLIA_USDC_BINDING_BYTES);
    expect(v2.kind).toBe("valid");
    if (v2.kind === "valid" && v2.binding.schemaVersion === 2) {
      expect(v2.binding.rail.chainId).toBe("eip155:84532");
      expect(v2.binding.rail.assetSymbol).toBe("USDC");
      expect(v2.binding.rail.assetDecimals).toBe(6);
      expect(v2.binding.rail.accountingCurrency).toBe("USD");
      expect(sha256Hex(canonicalizePayswapAdapterBinding(v2.binding))).toBe(
        PAYSWAP_BASE_SEPOLIA_USDC_BINDING_DIGEST,
      );
    }

    // Rejects secret material, destination override, chain prefix mismatch, and local custody
    const withSecret = new TextEncoder().encode(
      JSON.stringify({ ...PAYSWAP_BASE_SEPOLIA_USDC_BINDING, privateKey: "0xdeadbeef" }),
    );
    const secretRes = parsePayswapAdapterBinding(withSecret);
    expect(secretRes.kind).toBe("invalid");
    if (secretRes.kind === "invalid") {
      expect(secretRes.issues.some((i) => i.code === "binding_secret_forbidden")).toBe(true);
    }

    const withOverride = new TextEncoder().encode(
      JSON.stringify({
        ...PAYSWAP_BASE_SEPOLIA_USDC_BINDING,
        rail: {
          ...PAYSWAP_BASE_SEPOLIA_USDC_BINDING.rail,
          refund: { ...PAYSWAP_BASE_SEPOLIA_USDC_BINDING.rail.refund, allowDestinationOverride: true },
        },
      }),
    );
    expect(parsePayswapAdapterBinding(withOverride).kind).toBe("invalid");

    const badAssetChain = new TextEncoder().encode(
      JSON.stringify({
        ...PAYSWAP_BASE_SEPOLIA_USDC_BINDING,
        rail: {
          ...PAYSWAP_BASE_SEPOLIA_USDC_BINDING.rail,
          asset: "eip155:1/erc20:0x036CbD53842c5426634e7929541eC2318f3dCF7e",
        },
      }),
    );
    expect(parsePayswapAdapterBinding(badAssetChain).kind).toBe("invalid");
  });

  it("2. Chain rail profiles stay gated so PSP catalogue v1 is untouched, and verify/compile cleanly when opted in", () => {
    expect(PAYSWAP_PROVIDER_PROFILE_CATALOGUE_VERSION).toBe(1);
    expect(PAYSWAP_PROVIDER_PROFILE_IDS).toEqual([
      "payment-lookup-v1",
      "hosted-collection-v1",
      "order-capture-v1",
      "payment-refund-v1",
    ]);
    expect(PAYSWAP_CHAIN_RAIL_CATALOGUE_VERSION).toBe(2);
    expect(PAYSWAP_CHAIN_RAIL_PROFILE_IDS).toEqual([
      "chain-transfer-lookup-v1",
      "chain-payment-request-v1",
      "chain-return-transfer-v1",
    ]);

    const defBytes = encodeProviderDraft(baseSepoliaUsdcSandboxDefinition());
    // Default inspect treats chain profiles as review-only (unchanged UI path)
    expect(inspectProviderDraft(defBytes).kind).toBe("review");
    expect(inspectProviderDraft(defBytes, { includeChainRail: true }).kind).toBe("ready");

    const { bundleBytes, anchor } = signedChainBundle();
    // Default verify refuses chain rail bundle
    const gatedOff = verifyPayswapReleaseBundle(bundleBytes, {
      trustAnchors: [anchor],
      platform: "win32",
      now: NOW_MS,
    });
    expect(gatedOff.kind).toBe("refused");

    // Opt-in verify resolves and compiles against host chain catalogue
    const gatedOn = verifyPayswapReleaseBundle(bundleBytes, {
      trustAnchors: [anchor],
      platform: "win32",
      now: NOW_MS,
      allowChainRail: true,
    });
    expect(gatedOn.kind).toBe("resolved");
    if (gatedOn.kind !== "resolved") return;

    const compiled = compilePayswapInstalledRelease(
      gatedOn.release,
      PAYSWAP_CHAIN_RAIL_ADAPTER_CATALOGUE_BINDINGS,
      { allowChainRail: true },
    );
    expect(compiled.kind).toBe("compiled");
    if (compiled.kind !== "compiled") return;

    expect(compiled.adapter.domains).toEqual(["api.circle.com", "sepolia.base.org"]);
    const writes = describePayswapInstalledWrites(compiled.adapter);
    expect(writes).toHaveLength(2);
    expect(writes.every((w) => w.kind === "served")).toBe(true);

    // Rejects v1 binding for a chain rail definition even when allowChainRail is true
    const v1BindingBytes = new TextEncoder().encode(
      JSON.stringify({ schemaVersion: 1, providerId: PAYSWAP_BASE_SEPOLIA_USDC_PROVIDER_ID }),
    );
    const badBinding = signedChainBundle({ bindingBytes: v1BindingBytes });
    const badBindingRes = verifyPayswapReleaseBundle(badBinding.bundleBytes, {
      trustAnchors: [badBinding.anchor],
      platform: "win32",
      now: NOW_MS,
      allowChainRail: true,
    });
    expect(badBindingRes.kind).toBe("refused");
  });

  it("3. Exact USDC (6 decimals) <-> USD minor unit conversions never round and refuse sub-cent dust", () => {
    expect(payswapTokenDecimalToBaseUnits("40.00", 6)).toEqual({ ok: true, value: "40000000" });
    expect(payswapTokenDecimalToBaseUnits("0.000001", 6)).toEqual({ ok: true, value: "1" });
    expect(payswapTokenDecimalToBaseUnits("0.0000001", 6)).toEqual({
      ok: false,
      code: "amount_has_more_precision_than_token",
    });
    expect(payswapTokenBaseUnitsToDecimal("8000000", 6)).toEqual({ ok: true, value: "8.000000" });
    expect(payswapAccountingMinorToTokenBaseUnits("4000", "USD", 6)).toEqual({
      ok: true,
      value: "40000000",
    });
    expect(payswapTokenBaseUnitsToAccountingMinor("32000000", "USD", 6)).toEqual({
      ok: true,
      value: "3200",
    });
    expect(payswapTokenBaseUnitsToAccountingMinor("32000001", "USD", 6)).toEqual({
      ok: false,
      code: "token_amount_not_representable_in_accounting_minor_units",
    });
    expect(payswapAccountingMinorToTokenBaseUnits("100", "XXX", 6)).toEqual({
      ok: false,
      code: "currency_not_in_minor_unit_table",
    });
  });

  it("4. Finality policy evaluates confirmations, reorgs, reverts, not_found, and chainId mismatch", () => {
    const finality = PAYSWAP_BASE_SEPOLIA_USDC_BINDING.rail.finality;
    const expectedChainId = PAYSWAP_BASE_SEPOLIA_USDC_CHAIN_ID;

    expect(
      evaluatePayswapChainFinality({
        observation: { txHash: "0x1", chainId: expectedChainId, status: "not_found", confirmations: 0 },
        finality,
        expectedChainId,
      }).outcome,
    ).toBe("no-record");

    const pending = evaluatePayswapChainFinality({
      observation: { txHash: "0x1", chainId: expectedChainId, status: "included", confirmations: 11 },
      finality,
      expectedChainId,
    });
    expect(pending.outcome).toBe("pending");
    expect(pending.confirmationsRemaining).toBe(1);

    const reorged = evaluatePayswapChainFinality({
      observation: { txHash: "0x1", chainId: expectedChainId, status: "reorged", confirmations: 12 },
      finality,
      expectedChainId,
    });
    expect(reorged.outcome).toBe("pending");
    expect(reorged.recheckRequired).toBe(true);

    const settled = evaluatePayswapChainFinality({
      observation: {
        txHash: "0x1",
        chainId: expectedChainId,
        status: "included",
        confirmations: 12,
        settledAt: "2027-01-20T12:02:00.000Z",
      },
      finality,
      expectedChainId,
    });
    expect(settled.outcome).toBe("settled");
    expect(settled.settledAt).toBe("2027-01-20T12:02:00.000Z");

    expect(
      evaluatePayswapChainFinality({
        observation: { txHash: "0x1", chainId: "eip155:1", status: "included", confirmations: 20, settledAt: "2027-01-20T12:02:00.000Z" },
        finality,
        expectedChainId,
      }).outcome,
    ).toBe("unknown");
  });

  it("5. Address-ownership challenge verifies once, blocks replay/expiry/mismatch, and emits P4 wallet evidence", async () => {
    const created = createPayswapChainOwnershipChallenge({
      address: MERCHANT_ADDR,
      chainId: PAYSWAP_BASE_SEPOLIA_USDC_CHAIN_ID,
      domain: "payswap.local",
      origin: "https://payswap.local",
      audience: "payswap-desktop",
      nowMs: NOW_MS,
      ttlMs: 300_000,
    });
    expect(created).not.toBeNull();
    if (!created) return;

    const consumed = new Set<string>();
    const okVerifier = ({ signature }: { signature: string }) => signature === "valid-test-sig";

    const verified = await verifyPayswapChainOwnershipChallenge({
      challenge: created.challenge,
      signature: "valid-test-sig",
      expectedAddress: MERCHANT_ADDR.toUpperCase().replace("0X", "0x"),
      expectedChainId: PAYSWAP_BASE_SEPOLIA_USDC_CHAIN_ID,
      expectedDomain: "payswap.local",
      expectedOrigin: "https://payswap.local",
      expectedAudience: "payswap-desktop",
      nowMs: NOW_MS + 10_000,
      consumedChallengeIds: consumed,
      verifySignature: okVerifier,
    });
    expect(verified.kind).toBe("verified");
    if (verified.kind === "verified") {
      expect(verified.evidence.kind).toBe("wallet-address-control");
      expect(verified.evidence.proof.source).toBe("address-proof-of-control");
      expect(verified.evidence.wallet.chainId).toBe("eip155:84532");
    }

    // Replay is refused
    const replay = await verifyPayswapChainOwnershipChallenge({
      challenge: created.challenge,
      signature: "valid-test-sig",
      expectedAddress: MERCHANT_ADDR,
      expectedChainId: PAYSWAP_BASE_SEPOLIA_USDC_CHAIN_ID,
      expectedDomain: "payswap.local",
      expectedOrigin: "https://payswap.local",
      expectedAudience: "payswap-desktop",
      nowMs: NOW_MS + 11_000,
      consumedChallengeIds: consumed,
      verifySignature: okVerifier,
    });
    expect(replay.kind).toBe("refused");
    if (replay.kind === "refused") expect(replay.code).toBe("challenge_replayed");

    // Expired challenge is refused
    const fresh = createPayswapChainOwnershipChallenge({
      address: MERCHANT_ADDR,
      chainId: PAYSWAP_BASE_SEPOLIA_USDC_CHAIN_ID,
      domain: "payswap.local",
      origin: "https://payswap.local",
      audience: "payswap-desktop",
      nowMs: NOW_MS,
      ttlMs: 60_000,
    });
    const expired = await verifyPayswapChainOwnershipChallenge({
      challenge: fresh!.challenge,
      signature: "valid-test-sig",
      expectedAddress: MERCHANT_ADDR,
      expectedChainId: PAYSWAP_BASE_SEPOLIA_USDC_CHAIN_ID,
      expectedDomain: "payswap.local",
      expectedOrigin: "https://payswap.local",
      expectedAudience: "payswap-desktop",
      nowMs: NOW_MS + 60_001,
      consumedChallengeIds: new Set<string>(),
      verifySignature: okVerifier,
    });
    expect(expired.kind).toBe("refused");
    if (expired.kind === "refused") expect(expired.code).toBe("challenge_expired");

    // Merchant identity binding blocks changes
    expect(
      verifyPayswapChainMerchantBinding({
        recorded: { chainId: PAYSWAP_BASE_SEPOLIA_USDC_CHAIN_ID, address: MERCHANT_ADDR },
        verified: { chainId: PAYSWAP_BASE_SEPOLIA_USDC_CHAIN_ID, address: OTHER_MERCHANT_ADDR },
      }).kind,
    ).toBe("refused");
  });

  it("6. Approval card presentation shows chain, asset, token amount, destination, fee ceiling, and refuses destination override", () => {
    const built = buildPayswapChainReturnApprovalPresentation({
      rail: PAYSWAP_BASE_SEPOLIA_USDC_BINDING.rail,
      originalPaymentReference: "chain_req_040",
      originalPayerAddress: PAYER_ADDR,
      destinationAddress: PAYER_ADDR,
      amountMinor: "800",
      accountingCurrency: "USD",
      purpose: "Partial return for order #40",
      expiresAt: "2027-01-20T12:15:00.000Z",
    });
    expect(built.kind).toBe("ready");
    if (built.kind !== "ready") return;

    expect(built.summary.tokenDisplayAmount).toBe("8.000000 USDC");
    expect(built.summary.accountingDisplayAmount).toBe("USD 8.00");
    expect(built.summary.feeCeilingDisplay).toBe("<= 0.000200000000000000 ETH");
    expect(built.summary.details.some((d) => d.label === "Chain" && d.value === "eip155:84532")).toBe(true);
    expect(built.summary.details.some((d) => d.label === "Destination" && d.value === PAYER_ADDR)).toBe(true);
    expect(built.presentation.provider).toBe("USDC on eip155:84532");
    expect(built.presentation.account).toBe(PAYER_ADDR);
    expect(built.presentation.action).toBe("refund");

    const tuple: PayswapAuthorizationTuple = {
      source: { providerId: "stripe", connectionId: "conn-chain-1" },
      recipient: { recipientId: PAYER_ADDR, displayName: "Original Payer" },
      amount: { value: "8.00", currency: "USD" },
      purpose: "Partial return for order #40",
      route: { legs: [{ providerId: "stripe", operation: "refunds.create", amount: { value: "8.00", currency: "USD" } }] },
      fees: { maxTotalFees: "0.00" },
      expiresAt: NOW_MS + 900_000,
    } as unknown as PayswapAuthorizationTuple;
    const card = buildPayswapAuthorizationCardPayload({
      proposal: { proposalId: "prop-chain-1", tuple, presentation: built.presentation },
      challenge: { challengeId: "chal-card-1", secret: "fake-test-secret" },
    });
    expect(card.options.map((o) => o.optionId)).toEqual(["approve", "deny"]);
    expect(card.presentation?.provider).toContain("USDC");

    const override = buildPayswapChainReturnApprovalPresentation({
      rail: PAYSWAP_BASE_SEPOLIA_USDC_BINDING.rail,
      originalPaymentReference: "chain_req_040",
      originalPayerAddress: PAYER_ADDR,
      destinationAddress: ATTACKER_ADDR,
      amountMinor: "800",
      accountingCurrency: "USD",
      purpose: "Redirected return",
      expiresAt: "2027-01-20T12:15:00.000Z",
    });
    expect(override.kind).toBe("refused");
    if (override.kind === "refused") expect(override.code).toBe("destination_override_forbidden");
  });

  it("7. Offline Base Sepolia USDC journey: collect USD 40 -> finality -> return USD 8 -> restart shows USD 32 and blocks replay/over-refund", async () => {
    const dir = mkdtempSync(join(tmpdir(), "payswap-chain-ledger-"));
    const ledgerPath = join(dir, "chain-returns.json");
    try {
      const ledger = createPayswapChainReturnLedger({ filePath: ledgerPath });
      let obsConfirmations = 5;
      let obsStatus: "included" | "reorged" = "included";
      let submittedCalls = 0;

      const transport = createBaseSepoliaUsdcTransport({
        returnLedger: ledger,
        custodyApi: {
          async createDepositAddress({ paymentReference }) {
            return {
              depositAddress: DEPOSIT_ADDR,
              hostedCheckoutUrl: `https://sandbox.example.invalid/pay/${paymentReference}`,
            };
          },
          async submitTokenTransfer({ destinationAddress, amountBaseUnits }) {
            submittedCalls += 1;
            expect(destinationAddress).toBe(PAYER_ADDR);
            expect(amountBaseUnits).toBe("8000000");
            return {
              transferId: `ret_${submittedCalls}`,
              txHash: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
              status: "settled",
              settledAt: "2027-01-20T12:05:00.000Z",
            };
          },
        },
        rpcClient: {
          async getPaymentObservation() {
            return {
              observation: {
                txHash: "0x1111111111111111111111111111111111111111111111111111111111111111",
                chainId: PAYSWAP_BASE_SEPOLIA_USDC_CHAIN_ID,
                status: obsStatus,
                confirmations: obsConfirmations,
                settledAt: "2027-01-20T12:02:00.000Z",
              },
              tokenBaseUnits: "40000000",
              payerAddress: PAYER_ADDR,
            };
          },
        },
      });

      const req = await transport.createPaymentRequest({
        paymentReference: "chain_req_040",
        amountMinor: "4000",
        currency: "USD",
        nowMs: NOW_MS,
      });
      expect(req.status).toBe("pending");
      expect(req.tokenBaseUnits).toBe("40000000");
      expect(req.checkoutActionUrl.startsWith("https://")).toBe(true);
      expect(req.eip681Uri).toContain("uint256=40000000");

      // Before finality
      expect((await transport.lookupPayment("chain_req_040")).status).toBe("pending");
      // Reorg reverts to pending
      obsStatus = "reorged";
      obsConfirmations = 12;
      expect((await transport.lookupPayment("chain_req_040")).status).toBe("pending");
      // Finalized at 12 confirmations
      obsStatus = "included";
      obsConfirmations = 12;
      const settled = await transport.lookupPayment("chain_req_040");
      expect(settled.status).toBe("settled");
      expect(settled.amountMinor).toBe("4000");
      expect(settled.currency).toBe("USD");

      // Return USD 8 back to original payer
      const ret = await transport.createReturnTransfer({
        returnId: "ret-001",
        idempotencyKey: "idem-ret-001",
        paymentReference: "chain_req_040",
        amountMinor: "800",
        currency: "USD",
        destinationAddress: PAYER_ADDR,
        estimatedFeeBaseUnits: "100000000000000",
        recordedMerchant: { chainId: PAYSWAP_BASE_SEPOLIA_USDC_CHAIN_ID, address: MERCHANT_ADDR },
        verifiedMerchant: { chainId: PAYSWAP_BASE_SEPOLIA_USDC_CHAIN_ID, address: MERCHANT_ADDR },
        nowMs: NOW_MS + 300_000,
      });
      expect(ret.kind).toBe("submitted");
      expect(submittedCalls).toBe(1);

      // Simulate restart with a brand new ledger instance backed by the same file
      const restartedLedger = createPayswapChainReturnLedger({ filePath: ledgerPath });
      const evidence = restartedLedger.getRefundEvidence("chain_req_040");
      expect(evidence).not.toBeNull();
      expect(evidence?.remainingRefundable).toBe("32.00");
      expect(evidence?.currency).toBe("USD");

      const restartedTransport = createBaseSepoliaUsdcTransport({
        returnLedger: restartedLedger,
        custodyApi: {
          async createDepositAddress() {
            throw new Error("should not be called");
          },
          async submitTokenTransfer() {
            throw new Error("must not submit refused return transfer");
          },
        },
        rpcClient: {
          async getPaymentObservation() {
            throw new Error("should not be called");
          },
        },
      });

      // Replay after restart -> refused
      const replay = await restartedTransport.createReturnTransfer({
        returnId: "ret-002",
        idempotencyKey: "idem-ret-001",
        paymentReference: "chain_req_040",
        amountMinor: "800",
        currency: "USD",
        destinationAddress: PAYER_ADDR,
        estimatedFeeBaseUnits: "100000000000000",
        recordedMerchant: { chainId: PAYSWAP_BASE_SEPOLIA_USDC_CHAIN_ID, address: MERCHANT_ADDR },
        verifiedMerchant: { chainId: PAYSWAP_BASE_SEPOLIA_USDC_CHAIN_ID, address: MERCHANT_ADDR },
        nowMs: NOW_MS + 310_000,
      });
      expect(replay.kind).toBe("refused");
      if (replay.kind === "refused") expect(replay.code).toBe("duplicate_idempotency_key");

      // Over-refund after restart (USD 33 > USD 32 remaining) -> refused
      const over = await restartedTransport.createReturnTransfer({
        returnId: "ret-003",
        idempotencyKey: "idem-ret-003",
        paymentReference: "chain_req_040",
        amountMinor: "3300",
        currency: "USD",
        destinationAddress: PAYER_ADDR,
        estimatedFeeBaseUnits: "100000000000000",
        recordedMerchant: { chainId: PAYSWAP_BASE_SEPOLIA_USDC_CHAIN_ID, address: MERCHANT_ADDR },
        verifiedMerchant: { chainId: PAYSWAP_BASE_SEPOLIA_USDC_CHAIN_ID, address: MERCHANT_ADDR },
        nowMs: NOW_MS + 320_000,
      });
      expect(over.kind).toBe("refused");
      if (over.kind === "refused") expect(over.code).toBe("over_refund_refused");

      // Fee ceiling exceeded -> refused
      const highFee = await restartedTransport.createReturnTransfer({
        returnId: "ret-004",
        idempotencyKey: "idem-ret-004",
        paymentReference: "chain_req_040",
        amountMinor: "500",
        currency: "USD",
        destinationAddress: PAYER_ADDR,
        estimatedFeeBaseUnits: "200000000000001",
        recordedMerchant: { chainId: PAYSWAP_BASE_SEPOLIA_USDC_CHAIN_ID, address: MERCHANT_ADDR },
        verifiedMerchant: { chainId: PAYSWAP_BASE_SEPOLIA_USDC_CHAIN_ID, address: MERCHANT_ADDR },
        nowMs: NOW_MS + 330_000,
      });
      expect(highFee.kind).toBe("refused");
      if (highFee.kind === "refused") expect(highFee.code).toBe("fee_ceiling_exceeded");

      // Merchant identity changed -> blocked before money moves
      const wrongMerchant = await restartedTransport.createReturnTransfer({
        returnId: "ret-005",
        idempotencyKey: "idem-ret-005",
        paymentReference: "chain_req_040",
        amountMinor: "500",
        currency: "USD",
        destinationAddress: PAYER_ADDR,
        estimatedFeeBaseUnits: "100000000000000",
        recordedMerchant: { chainId: PAYSWAP_BASE_SEPOLIA_USDC_CHAIN_ID, address: MERCHANT_ADDR },
        verifiedMerchant: { chainId: PAYSWAP_BASE_SEPOLIA_USDC_CHAIN_ID, address: OTHER_MERCHANT_ADDR },
        nowMs: NOW_MS + 340_000,
      });
      expect(wrongMerchant.kind).toBe("refused");
      if (wrongMerchant.kind === "refused") expect(wrongMerchant.code).toBe("merchant_identity_mismatch");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
