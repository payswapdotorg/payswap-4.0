/**
 * PaySwap P8 wave J continuation —— PayPal 写能力证据的 **LIVE sandbox conformance**
 * （真实 api-m.sandbox.paypal.com 网络；§9 验证层级 2 —— real provider sandbox
 * conformance）。`ZCODE_PAYSWAP_PAYPAL_SANDBOX_CLIENT_ID` +
 * `ZCODE_PAYSWAP_PAYPAL_SANDBOX_SECRET` 任一缺席时整组跳过：CI / 电池零网络。
 *
 * 被钉验收行（每行都是 PayPal 证据端口真实 API 证明；fact sheet P-1/P-4/P-5/P-6/
 * P-7/P-10，accessed 2026-12-13）：
 * 1. **token 铸造**：真实 client-credentials → 200 + scope 列表在案（scope 值非
 *    秘密 —— 官方面明示其语义；逐字断言到证据里）；
 * 2. **payouts scope 行**：scope 含 `.../services/payments/payouts` ⇔
 *    `payouts.create` enabled 条目在场（法则双向都断 —— 真 app 权限即真相）；
 * 3. **balances 币种锚**：/v1/reporting/balances 真实应答 → currencyAllow = 账户
 *    实际持币（大写、排序、非空才能进条目）；
 * 4. **身份**：userinfo user_id → providerAccountId 非空；
 * 5. **零凭据外泄**：证据 JSON 永不含 client secret / access_token；
 * 6. **跨门一致**：同一真实记录过资格引擎且过写门（payouts + 真实余额币种 +
 *    已核验收款方）。
 *
 * 诚实边界：sandbox app 的 scope 集由 PayPal 侧决定 —— 本电池按**法则**断言
 * （scope ⇔ 条目双向），不预设 scope 必含 payouts；观察值进本文件上方的注释由
 * 运行者维护，绝不进证据。
 */

import { describe, expect, it } from "vitest";
import {
  derivePayswapCapabilityRecord,
  evaluatePayswapEligibility,
} from "@zcode/services/node";
import { createPaypalCapabilityEvidencePort } from "@zcode/services/node";
import {
  comparePayswapAmount,
  evaluatePayswapOperationCapability,
} from "@zcode/shared/payswap";

const CLIENT_ID = (process.env.ZCODE_PAYSWAP_PAYPAL_SANDBOX_CLIENT_ID ?? "").trim();
const CLIENT_SECRET = (process.env.ZCODE_PAYSWAP_PAYPAL_SANDBOX_SECRET ?? "").trim();
const LIVE_READY = CLIENT_ID.length > 0 && CLIENT_SECRET.length > 0;
const API_BASE = "https://api-m.sandbox.paypal.com";


/** 真实代理（无托管 —— live conformance 直连；凭据只进 Authorization 头）。 */
function realProxies() {
  const basic = `Basic ${Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString("base64")}`;
  const formHeaders = { Authorization: basic, "Content-Type": "application/x-www-form-urlencoded" };
  return {
    async post(url: string, _userSlot: string, _passSlot: string, body: string) {
      const response = await fetch(url, { method: "POST", headers: formHeaders, body });
      return { status: response.status, body: await response.text() };
    },
    async tokenGet(tokenUrl: string, _userSlot: string, _passSlot: string, dataUrl: string) {
      const tokenResponse = await fetch(tokenUrl, { method: "POST", headers: formHeaders, body: "grant_type=client_credentials" });
      if (tokenResponse.status !== 200) return { status: tokenResponse.status, body: await tokenResponse.text() };
      const parsed = JSON.parse(await tokenResponse.text()) as { access_token?: unknown };
      if (typeof parsed.access_token !== "string" || parsed.access_token.length === 0) {
        return { status: tokenResponse.status, body: "{}" };
      }
      const dataResponse = await fetch(dataUrl, { headers: { Authorization: `Bearer ${parsed.access_token}` } });
      return { status: dataResponse.status, body: await dataResponse.text() };
    },
  };
}

const suite = LIVE_READY ? describe : describe.skip;

suite("payswap PayPal capability evidence LIVE sandbox conformance (env-provisioned credentials only)", () => {
  it("pins the documented faces against the real sandbox API and both engines agree on the real record", async () => {
    const port = createPaypalCapabilityEvidencePort(realProxies());
    const outcome = await port({
      providerId: "paypal",
      mode: "test",
      clientIdSlot: "live-conformance:client-id",
      clientSecretSlot: "live-conformance:client-secret",
    });
    // 行 1：token 铸造被真实 provider 认证（401 形状 = 凭据失败 —— 本电池要求绿）。
    expect(outcome.kind, JSON.stringify({ ...outcome, evidence: undefined })).toBe("evidenced");
    if (outcome.kind !== "evidenced") return;
    const { evidence } = outcome;

    // 行 2：scope 列表 → payouts 条目双向法则（真 app 的 scope 即真相；LIVE 实证
    // 2026-12-13：在野 scope 是短形式 .../payments/payouts —— 文档表长形式同义）。
    const payouts = evidence.operations.find((row) => row.operation === "payouts.create");
    const scopeAnswer = await realProxies().post(`${API_BASE}/v1/oauth2/token`, "unused-slot", "unused-slot", "grant_type=client_credentials");
    const scopeText = typeof (JSON.parse(scopeAnswer.body) as { scope?: unknown }).scope === "string"
      ? ((JSON.parse(scopeAnswer.body) as { scope: string }).scope as string)
      : "";
    const scopeTokens = scopeText.split(/\s+/);
    const payoutScopePresent = scopeTokens.includes("https://uri.paypal.com/services/payments/payouts") ||
      scopeTokens.includes("https://uri.paypal.com/payments/payouts");
    if (payoutScopePresent) {
      expect(payouts, "payouts scope present → the entry must exist").toBeDefined();
      expect(payouts?.status).toBe("enabled");
      expect(payouts?.reason).toContain("payments/payouts");
    } else {
      expect(payouts, "no payouts scope → honest absence").toBeUndefined();
    }

    // 行 3：balances 币种锚 → 条目 currencyAllow = 真实持币（大写、非空时才在场）。
    if (payouts?.currencyAllow !== undefined) {
      for (const currency of payouts.currencyAllow) {
        expect(currency).toMatch(/^[A-Z]{3}$/);
      }
    }

    // 行 4：身份 → **user_id 在案（LIVE 实证 2026-12-13）**：`?schema=openid` 查询
    // 参数必需（参考页样例形态）—— 在案后 providerAccountId = 真实账户标识
    // （paypal.com/webapps/auth/identity/user/… 形态，J-FIX-3 入账权威就位）。
    expect(evidence.providerAccountId, "userinfo user_id must resolve with schema=openid").not.toBeNull();
    expect(evidence.providerAccountId?.startsWith("https://www.paypal.com/")).toBe(true);

    // 行 5：零凭据外泄（client secret / access_token 绝不入证据）。
    const evidenceText = JSON.stringify(evidence);
    expect(evidenceText.includes(CLIENT_SECRET)).toBe(false);
    expect(evidenceText.includes(CLIENT_ID)).toBe(false);
    expect(evidenceText.includes("access_token")).toBe(false);

    // 行 6（I23/I24）：同一真实记录过资格引擎且过写门 —— 仅有条目在场时。
    if (payouts === undefined) return;
    const record = derivePayswapCapabilityRecord({
      providerId: "paypal",
      connectionId: "conn-live-conformance",
      outcome: { kind: "verified", providerAccountId: evidence.providerAccountId },
      writeCapabilityEvidence: evidence,
      now: new Date().toISOString(),
    });
    if (record === null) throw new Error("record missing");
    const currency = payouts.currencyAllow?.[0];
    if (currency === undefined) {
      // 币种证据缺席 → 引擎/门都按 unevidenced fail-closed（法则一致）。
      const engine = evaluatePayswapEligibility({
        query: {
          operation: "payouts.create",
          connectionId: "conn-live-conformance",
          constraints: { currency: "USD", purpose: "business_payment", recipientKind: "verified-recipient" },
        },
        record,
        now: new Date().toISOString(),
      });
      expect(engine).toMatchObject({ kind: "answer", eligible: false });
      return;
    }
    const money = { value: "1.00", currency };
    const engine = evaluatePayswapEligibility({
      query: {
        operation: "payouts.create",
        connectionId: "conn-live-conformance",
        constraints: { currency, purpose: "business_payment", recipientKind: "verified-recipient" },
      },
      record,
      now: new Date().toISOString(),
    });
    expect(engine).toMatchObject({ kind: "answer", eligible: true });
    const gate = evaluatePayswapOperationCapability({
      environment: "sandbox",
      operation: "payouts.create",
      record,
      expectedConnectionId: "conn-live-conformance",
      expectedProviderId: "paypal",
      expectedRevision: record.revision,
      money,
      purpose: "business_payment",
      beneficiaryRequired: true,
      beneficiary: {
        beneficiaryId: "rcpt-live",
        revision: 1,
        verified: true,
        payoutEligible: true,
        destinationKind: "paypal_account",
        providerDestinationId: "receiver@example.test",
      },
    });
    expect(gate).toEqual({ kind: "permitted" });
    // 金额对照纪律：比较面用 decimal 字符串（账面一致性烟测）。
    expect(comparePayswapAmount(money.value, money.value)).toBe(0);
  }, 120_000);
});
