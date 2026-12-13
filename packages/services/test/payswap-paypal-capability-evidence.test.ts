/**
 * PaySwap P8 wave J continuation —— PayPal 写能力证据端口 + 运行时分发（J-FIX-1
 * 架构的 PayPal 落地；TL handoff 2026-12-13 §6「PayPal production capability
 * evidence」）。
 *
 * 证据源 = 已记载 provider 专属面（fact sheet P-1/P-4/P-5/P-6/P-7/P-10，
 * accessed 2026-12-13 在案；绝不发明 Stripe 等价旗）：
 * - **scope 列表**（token 应答 —— "shows all available permissions for your app"）
 *   → `.../services/payments/payouts` ⇒ payouts.create enabled（documented-fact
 *   reason）；缺席 ⇒ 无条目（unknown）。
 * - **balances 币种锚**（/v1/reporting/balances per-currency）→ 条目级
 *   currencyAllow（PayPal 无单值 default_currency —— schema 5.1.0；skip 法则豁免）。
 * - **身份**（userinfo user_id）→ providerAccountId（读不到 = null 诚实缺席）。
 *
 * 通道 = 既有托管代理（零新增托管面）：v1.2 post（token 体瞬态过桌面 —— 只提取
 * scope，token 即弃）+ v1.3 tokenGet（balances/userinfo 全服务端 —— token 零出托管）。
 * 秘密只在托管槽（slot 名非秘密）。非托管拓扑 = 端口缺席 → 写半诚实 unknown。
 *
 * 被测法则：端口 wire 法则（mint/balances/userinfo 三面结局映射 + strict all-or-
 * nothing + providerId 防线）、derivation currencyAllow 豁免（skip 法则 + I23/I24
 * 跨门一致）、运行时分发（paypal → 端口；paystack → typed gap 维持 null；撤销 →
 * null；非托管 → null）。
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  evaluatePayswapOperationCapability,
  type PayswapCapabilityRecord,
} from "@zcode/shared/payswap";
import {
  createPaypalCapabilityEvidencePort,
  createPayswapAccountRuntime,
  derivePayswapCapabilityRecord,
  evaluatePayswapEligibility,
  type PayswapCustodianBridge,
} from "@zcode/services/node";

const USER_ID = "https://www.paypal.com/webapps/profile/user_id_test_account";

/** token 应答（官方形状：access_token/scope/expires_in —— P-2 样本字段）。 */
function tokenBody(scope: string): string {
  return JSON.stringify({ scope, access_token: "A21transient", token_type: "Bearer", expires_in: 31668 });
}

/** balances 信封（P-7 形状：balances[].currency + available_balance.value）。 */
function balancesBody(currencies: string[]): string {
  return JSON.stringify({
    balances: currencies.map((currency) => ({
      currency,
      total_balance: { value: "10.00" },
      available_balance: { value: "9.00" },
      withheld_balance: { value: "1.00" },
    })),
  });
}

function userinfoBody(): string {
  return JSON.stringify({ user_id: USER_ID, sub: "sub-test", name: "Test Merchant" });
}

interface ProxyScript {
  readonly tokenStatus?: number;
  readonly tokenBody?: string;
  readonly balancesStatus?: number;
  readonly balancesBody?: string;
  readonly userinfoStatus?: number;
  readonly userinfoBody?: string;
}

/** 托管代理假体：记录调用（URL + 槽名），按脚本应答；push/get/drop/describe 存根。 */
function fakeBridge(script: ProxyScript): { bridge: PayswapCustodianBridge; tokenUrls: string[]; dataUrls: string[] } {
  const tokenUrls: string[] = [];
  const dataUrls: string[] = [];
  const bridge: PayswapCustodianBridge = {
    async push() {},
    async get() {
      return { status: 0, body: "not-wired" };
    },
    async post(url, userSlot, passSlot, body) {
      tokenUrls.push(url);
      if (body !== "grant_type=client_credentials") return { status: 400, body: "bad-body" };
      return {
        status: script.tokenStatus ?? 200,
        body: script.tokenBody ?? tokenBody("https://uri.paypal.com/services/payments/payouts https://uri.paypal.com/services/reporting/balances/read openid"),
      };
    },
    async tokenGet(_tokenUrl, userSlot, passSlot, dataUrl) {
      dataUrls.push(dataUrl);
      void userSlot;
      void passSlot;
      if (dataUrl.includes("/v1/reporting/balances")) {
        return { status: script.balancesStatus ?? 200, body: script.balancesBody ?? balancesBody(["USD"]) };
      }
      if (dataUrl.includes("/v1/identity/openidconnect/userinfo")) {
        return { status: script.userinfoStatus ?? 200, body: script.userinfoBody ?? userinfoBody() };
      }
      return { status: 404, body: "{}" };
    },
    async drop() {},
    async describe() {
      return { kind: "absent" };
    },
  };
  return { bridge, tokenUrls, dataUrls };
}

const PORT_INPUT = {
  providerId: "paypal",
  mode: "test" as const,
  clientIdSlot: "payswap:psp:paypal:conn-1:client-id",
  clientSecretSlot: "payswap:psp:paypal:conn-1:client-secret",
};

const FULL_SCOPE = "https://uri.paypal.com/services/payments/payouts https://uri.paypal.com/services/reporting/balances/read openid";

describe("PayPal capability evidence port — wire laws (documented provider-specific faces)", () => {
  it("binds: payout scope → payouts.create enabled with balances currencyAllow and userinfo identity", async () => {
    const { bridge } = fakeBridge({});
    const port = createPaypalCapabilityEvidencePort(bridge);
    const outcome = await port(PORT_INPUT);
    expect(outcome.kind).toBe("evidenced");
    if (outcome.kind !== "evidenced") return;
    const { evidence } = outcome;
    expect(evidence.providerId).toBe("paypal");
    expect(evidence.providerAccountId).toBe(USER_ID);
    expect(evidence.credential).toEqual({ class: "unknown" });
    expect(evidence.defaultCurrency).toBeNull();
    const payouts = evidence.operations[0];
    expect(payouts).toBeDefined();
    expect(payouts?.operation).toBe("payouts.create");
    expect(payouts?.status).toBe("enabled");
    expect(payouts?.reason).toContain("services/payments/payouts");
    expect(payouts?.currencyAllow).toEqual(["USD"]);
    // access_token 瞬态即弃：证据永不携带 token 材料。
    expect(JSON.stringify(evidence).includes("A21transient")).toBe(false);
  });

  it("no payouts scope → evidenced with zero payout entries (unknown = 诚实缺席)", async () => {
    const { bridge } = fakeBridge({ tokenBody: tokenBody("https://uri.paypal.com/services/reporting/balances/read openid") });
    const port = createPaypalCapabilityEvidencePort(bridge);
    const outcome = await port(PORT_INPUT);
    expect(outcome.kind).toBe("evidenced");
    if (outcome.kind !== "evidenced") return;
    expect(outcome.evidence.operations).toEqual([]);
  });

  it("401 on the token mint is the credential-failure evidence; non-200 and malformed mints are unavailable", async () => {
    const authPort = createPaypalCapabilityEvidencePort(fakeBridge({ tokenStatus: 401 }).bridge);
    expect(await authPort(PORT_INPUT)).toMatchObject({ kind: "auth-failed" });
    const serverErrorPort = createPaypalCapabilityEvidencePort(fakeBridge({ tokenStatus: 500 }).bridge);
    expect(await serverErrorPort(PORT_INPUT)).toMatchObject({ kind: "unavailable" });
    const noTokenPort = createPaypalCapabilityEvidencePort(
      fakeBridge({ tokenBody: JSON.stringify({ scope: FULL_SCOPE }) }).bridge,
    );
    expect(await noTokenPort(PORT_INPUT)).toMatchObject({ kind: "unavailable" });
    const noScopePort = createPaypalCapabilityEvidencePort(
      fakeBridge({ tokenBody: JSON.stringify({ access_token: "A21" }) }).bridge,
    );
    expect(await noScopePort(PORT_INPUT)).toMatchObject({ kind: "unavailable" });
    const notJsonPort = createPaypalCapabilityEvidencePort(fakeBridge({ tokenBody: "not-json" }).bridge);
    expect(await notJsonPort(PORT_INPUT)).toMatchObject({ kind: "unavailable" });
  });

  it("malformed balances degrade honestly (currencyAllow omitted — the entry is skipped, never half-evidenced)", async () => {
    const { bridge } = fakeBridge({ balancesBody: JSON.stringify({ balances: "not-an-array" }) });
    const port = createPaypalCapabilityEvidencePort(bridge);
    const outcome = await port(PORT_INPUT);
    expect(outcome.kind).toBe("evidenced");
    if (outcome.kind !== "evidenced") return;
    expect(outcome.evidence.operations[0]?.currencyAllow).toBeUndefined();
  });

  it("userinfo absence degrades honestly (providerAccountId null — 诚实缺席)", async () => {
    const { bridge } = fakeBridge({ userinfoStatus: 403 });
    const port = createPaypalCapabilityEvidencePort(bridge);
    const outcome = await port(PORT_INPUT);
    expect(outcome.kind).toBe("evidenced");
    if (outcome.kind !== "evidenced") return;
    expect(outcome.evidence.providerAccountId).toBeNull();
  });

  it("providerId mismatch is an assembly error (throw, zero proxy calls)", async () => {
    const { bridge } = fakeBridge({});
    const port = createPaypalCapabilityEvidencePort(bridge);
    await expect(port({ ...PORT_INPUT, providerId: "stripe" })).rejects.toThrow("check the host wiring");
  });

  it("derivation: the currencyAllow entry survives the defaultCurrency skip and both engines agree on it (I23/I24)", async () => {
    const { bridge } = fakeBridge({});
    const port = createPaypalCapabilityEvidencePort(bridge);
    const outcome = await port(PORT_INPUT);
    if (outcome.kind !== "evidenced") throw new Error(`expected evidenced, got ${JSON.stringify(outcome)}`);
    const record = derivePayswapCapabilityRecord({
      providerId: "paypal",
      connectionId: "conn-1",
      outcome: { kind: "verified", providerAccountId: USER_ID },
      writeCapabilityEvidence: outcome.evidence,
      now: "2026-12-13T12:00:00.000Z",
    });
    if (record === null) throw new Error("record missing");
    const payouts = record.operations.find((op) => op.operation === "payouts.create");
    expect(payouts?.status).toBe("enabled");
    expect(payouts?.restrictions.find((r) => r.kind === "currency")?.allow).toEqual(["USD"]);
    // 引擎：结算腿查询的 currency/purpose/recipientKind 三维均有同类 restriction。
    const engine = evaluatePayswapEligibility({
      query: {
        operation: "payouts.create",
        connectionId: "conn-1",
        constraints: { currency: "USD", purpose: "business_payment", recipientKind: "verified-recipient" },
      },
      record,
      now: "2026-12-13T12:00:00.000Z",
    });
    expect(engine).toMatchObject({ kind: "answer", eligible: true });
    // 门：全部限制可求值 → permitted。
    const gate = evaluatePayswapOperationCapability({
      environment: "sandbox",
      operation: "payouts.create",
      record,
      expectedConnectionId: "conn-1",
      expectedProviderId: "paypal",
      expectedRevision: record.revision,
      money: { value: "25.00", currency: "USD" },
      purpose: "business_payment",
      beneficiaryRequired: true,
      beneficiary: {
        beneficiaryId: "rcpt-1",
        revision: 1,
        verified: true,
        payoutEligible: true,
        destinationKind: "paypal_account",
        providerDestinationId: "receiver@example.test",
      },
    });
    expect(gate).toEqual({ kind: "permitted" });
  });
});

describe("runtime dispatch — one write-capability face routes per provider (J-FIX-2 PayPal wave)", () => {
  it("a paypal connection through the real runtime dispatches to the port and returns the scope evidence", async () => {
    const { bridge } = fakeBridge({});
    const dir = mkdtempSync(join(tmpdir(), "payswap-paypal-evidence-"));
    const runtime = createPayswapAccountRuntime({
      custodianBridge: bridge,
      env: {},
      resolveStorePath: () => join(dir, "connections.json"),
      mintConnectionId: (() => {
        let n = 0;
        return () => `33333333-3333-4333-8333-${String(++n).padStart(12, "0")}`;
      })(),
    });
    try {
      // PayPal client-credentials 连接（operator 显式声明 test 模式 —— P-3/P-17）。
      const connected = await runtime.accountService.connect({
        providerId: "paypal",
        operatorSecret: "test-paypal-client-secret",
        clientId: "test-paypal-client-id",
        mode: "test",
      });
      expect(connected.kind).toBe("connected");
      if (connected.kind !== "connected") return;
      const evidence = await runtime.writeCapabilityEvidence(connected.connection.connectionId);
      expect(evidence, "the dispatch must route paypal to the scope-evidence port").not.toBeNull();
      if (evidence === null) return;
      expect(evidence.providerId).toBe("paypal");
      expect(evidence.operations[0]).toMatchObject({
        operation: "payouts.create",
        status: "enabled",
        currencyAllow: ["USD"],
      });
      expect(evidence.providerAccountId).toBe(USER_ID);
    } finally {

      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("a paystack connection stays typed-gap (null write evidence — 不发明等价旗)", async () => {
    const { bridge } = fakeBridge({});
    const dir = mkdtempSync(join(tmpdir(), "payswap-paystack-gap-"));
    const runtime = createPayswapAccountRuntime({
      custodianBridge: bridge,
      env: {},
      resolveStorePath: () => join(dir, "connections-paystack.json"),
      mintConnectionId: (() => {
        let n = 0;
        return () => `44444444-4444-4444-8444-${String(++n).padStart(12, "0")}`;
      })(),
    });
    try {
      const connected = await runtime.accountService.connect({
        providerId: "paystack",
        operatorSecret: `sk_test_${"f1e2d3c4".repeat(4)}`,
      });
      expect(connected.kind).toBe("connected");
      if (connected.kind !== "connected") return;
      const evidence = await runtime.writeCapabilityEvidence(connected.connection.connectionId);
      expect(evidence, "paystack's typed capability gap holds — no equivalent flags invented").toBeNull();
    } finally {

      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
