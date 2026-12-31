import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPaymentWindows, storedIssuingTask } from "../src/main/payswap/paymentWindows.js";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildPayswapCustomerActionCardPayload,
  buildPayswapCustomerActionReceiptPayload,
  payswapCustomerActionLinkAllowed,
} from "@zcode/shared/payswap";
import { projectPayswapCustomerActionStartupBanners } from "../src/main/payswap/customerActionPush.js";
import { createPayswapDurableStateProduction } from "../../services/src/payswap/durableStateProduction.js";

/**
 * J-MVP-3（Fix D/E）—— customer 动作受信投影的法则电池：
 * 构造半（shared 单一校验点）+ 启动投影（durable → 两态卡）。
 */

const VALID_ACTION = {
  kind: "provider_checkout",
  provider: "stripe",
  environment: "sandbox",
  url: "https://checkout.stripe.com/c/pay/cs_test_123",
  destination: { scheme: "https", host: "checkout.stripe.com" },
  operationRef: { idempotencyKey: "idem_test_key_0000000000000001", operationId: "op-1", legId: "L" },
  origin: "provider_response",
  instruction: "open_and_authorize",
  actionId: "123e4567-e89b-42d3-a456-426614174000",
  createdAt: "2026-12-18T00:00:00.000Z",
} as const;

const AMOUNT = { value: "25.00", currency: "USD" };

describe("customer action card payload (shared build half)", () => {
  for (const [provider, url] of [
    ["paypal-sandbox.paypal", "https://www.sandbox.paypal.com/checkoutnow?token=ORDER"],
    ["paystack-sandbox.paystack", "https://checkout.paystack.com/test-code"],
  ] as const) {
    it(provider + " projects the provider's checkout link only on the correct sandbox card", () => {
      const action = { ...VALID_ACTION, provider, environment: "sandbox" as const, url,
        destination: { scheme: "https" as const, host: new URL(url).host } };
      const request = { action, status: "awaiting_payment" as const, amount: AMOUNT };
      expect(buildPayswapCustomerActionCardPayload(request)).toMatchObject({ ok: true, payload: { openUrl: url } });
      expect(payswapCustomerActionLinkAllowed(url)).toBe(true);
      for (const other of [{ environment: "live" }, { provider: "example-labs.example-pay" },
        { url: "https://checkout.stripe.com/wrong-provider" }]) {
        expect(buildPayswapCustomerActionCardPayload({ ...request, action: { ...action, ...other } }).ok).toBe(false);
      }
    });
  }

  it("law 1: a validated stripe checkout action builds an awaiting_payment card", () => {
    const built = buildPayswapCustomerActionCardPayload({
      action: VALID_ACTION,
      status: "awaiting_payment",
      amount: AMOUNT,
    });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.payload.status).toBe("awaiting_payment");
    expect(built.payload.openUrl).toBe(VALID_ACTION.url);
    expect(built.payload.destination).toEqual({ scheme: "https", host: "checkout.stripe.com" });
    expect(built.payload.settledAt).toBeUndefined();
  });

  it("law 1b (handoff 2026-12-21 §2C): the card carries the Session expiry so Open/Copy can be disabled once it passes", () => {
    const built = buildPayswapCustomerActionCardPayload({
      action: { ...VALID_ACTION, expiresAt: "2026-12-19T00:00:00.000Z" },
      status: "awaiting_payment",
      amount: AMOUNT,
    });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.payload.expiresAt).toBe("2026-12-19T00:00:00.000Z");
    // 无过期投影（schema 可选）照常构造。
    const noExpiry = buildPayswapCustomerActionCardPayload({
      action: VALID_ACTION,
      status: "awaiting_payment",
      amount: AMOUNT,
    });
    expect(noExpiry.ok).toBe(true);
    if (noExpiry.ok) expect(noExpiry.payload.expiresAt).toBeUndefined();
  });

  it("law 2: a settled projection carries settledAt; a non-https or off-allow-list URL is refused (fail-closed, never rendered)", () => {
    const paid = buildPayswapCustomerActionCardPayload({
      action: VALID_ACTION,
      status: "paid",
      amount: AMOUNT,
      settledAt: "2026-12-18T01:00:00.000Z",
    });
    expect(paid.ok).toBe(true);
    if (paid.ok) expect(paid.payload.settledAt).toBe("2026-12-18T01:00:00.000Z");

    const http = buildPayswapCustomerActionCardPayload({
      action: { ...VALID_ACTION, url: "http://checkout.stripe.com/c/pay/cs_test_123" },
      status: "awaiting_payment",
      amount: AMOUNT,
    });
    expect(http).toEqual({ ok: false, code: "customer_action_url_not_allowed" });

    const offHost = buildPayswapCustomerActionCardPayload({
      action: { ...VALID_ACTION, url: "https://evil.example.com/c/pay/cs_test_123" },
      status: "awaiting_payment",
      amount: AMOUNT,
    });
    expect(offHost).toEqual({ ok: false, code: "customer_action_url_not_allowed" });

    const unknownKind = buildPayswapCustomerActionCardPayload({
      action: { ...VALID_ACTION, kind: "something_else" },
      status: "awaiting_payment",
      amount: AMOUNT,
    });
    expect(unknownKind).toEqual({ ok: false, code: "customer_action_input_invalid" });
  });

  it("law 3: the open/copy arbitration accepts exactly the allow-listed https hosts", () => {
    expect(payswapCustomerActionLinkAllowed("https://checkout.stripe.com/c/pay/cs_test_123")).toBe(true);
    expect(payswapCustomerActionLinkAllowed("https://checkout.stripe.com.evil.example.com/c/pay")).toBe(false);
    expect(payswapCustomerActionLinkAllowed("http://checkout.stripe.com/c/pay/cs_test_123")).toBe(false);
    expect(payswapCustomerActionLinkAllowed("https://api.stripe.com/v1/checkout/sessions")).toBe(false);
    expect(payswapCustomerActionLinkAllowed("not a url")).toBe(false);
  });
});

describe("receipt-only paid payload (handoff 2026-12-21 §2B — paid without a stored action)", () => {
  const RECEIPT_ID = "123e4567-e89b-42d3-a456-426614174000";

  it("builds a paid receipt with no openUrl and no destination — from the owned plan and the verified durable verdict alone", () => {
    const built = buildPayswapCustomerActionReceiptPayload({
      provider: "stripe",
      environment: "sandbox",
      amount: AMOUNT,
      settledAt: "2026-12-18T02:00:00.000Z",
      receiptId: RECEIPT_ID,
      createdAt: "2026-12-18T00:00:00.000Z",
    });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.payload.status).toBe("paid");
    expect(built.payload.provider).toBe("stripe");
    expect(built.payload.environment).toBe("sandbox");
    expect(built.payload.amount).toEqual(AMOUNT);
    expect(built.payload.settledAt).toBe("2026-12-18T02:00:00.000Z");
    expect(built.payload.openUrl).toBeUndefined();
    expect(built.payload.destination).toBeUndefined();
    expect(built.payload.actionId).toBe(RECEIPT_ID);
  });

  it("refuses an unknown provider or environment (fail-closed — receipts never render unvalidated state)", () => {
    expect(
      buildPayswapCustomerActionReceiptPayload({
        provider: "unknown PSP",
        environment: "sandbox",
        amount: AMOUNT,
        settledAt: "2026-12-18T02:00:00.000Z",
        receiptId: RECEIPT_ID,
        createdAt: "2026-12-18T00:00:00.000Z",
      }),
    ).toEqual({ ok: false, code: "customer_action_input_invalid" });
    expect(
      buildPayswapCustomerActionReceiptPayload({
        provider: "stripe",
        environment: "elsewhere",
        amount: AMOUNT,
        settledAt: "2026-12-18T02:00:00.000Z",
        receiptId: RECEIPT_ID,
        createdAt: "2026-12-18T00:00:00.000Z",
      }),
    ).toEqual({ ok: false, code: "customer_action_input_invalid" });
    // 恶意/坏 shaping 的金额：schema 拒绝。
    expect(
      buildPayswapCustomerActionReceiptPayload({
        provider: "stripe",
        environment: "sandbox",
        amount: { value: "", currency: "USD" },
        settledAt: "2026-12-18T02:00:00.000Z",
        receiptId: RECEIPT_ID,
        createdAt: "2026-12-18T00:00:00.000Z",
      }).ok,
    ).toBe(false);
  });
});

describe("startup customer-action projection (Fix E UI half)", () => {
  const RECEIPT_ID = "923e4567-e89b-42d3-a456-426614174999";
  function projection(records: Array<Record<string, unknown>>, actions: Array<Record<string, unknown>>,
    session: string | null = "cs_test_123") {
    return projectPayswapCustomerActionStartupBanners({
      evidenceRecords: records as never,
      lookupPlan: (key) =>
        key === "idem_test_key_0000000000000001"
          ? { provider: "stripe", environment: "sandbox", amount: AMOUNT, route: { intentId: "intent-1" },
              idempotencyKey: key, operationId: "op-1", legId: "L" }
          : null,
      lookupDispatch: () => session === null ? null : { canonicalKind: "collection", providerObjectId: session },
      listActions: () =>
        actions.map((action) => ({
          actionId: VALID_ACTION.actionId,
          createdAt: (action as { createdAt: string }).createdAt,
          action,
        })) as never,
      buildPayload: buildPayswapCustomerActionCardPayload,
      buildReceiptPayload: buildPayswapCustomerActionReceiptPayload,
      mintReceiptId: (key: string) =>
        key === "idem_test_key_0000000000000001" ? RECEIPT_ID : "b23e4567-e89b-42d3-a456-426614174000",
    });
  }

  it("refuses a saved checkout for a different Session, action row, plan or environment", () => {
    const submitted = [{ kind: "leg-submitted", idempotencyKey: VALID_ACTION.operationRef.idempotencyKey }];
    const ref = VALID_ACTION.operationRef;
    for (const other of [
      { url: "https://checkout.stripe.com/c/pay/cs_test_different#cs_test_123" },
      { url: "https://checkout.stripe.com/c/pay/%63s_live_123" },
      { url: "https://user@checkout.stripe.com/c/pay/cs_test_123" },
      { environment: "live" },
      { operationRef: { ...ref, operationId: "other" } },
      { operationRef: { ...ref, legId: "other" } },
      { operationRef: { ...ref, idempotencyKey: "idem_test_key_0000000000000002" } },
      { actionId: "123e4567-e89b-42d3-a456-426614174001" },
    ]) {
      expect(projection(submitted, [{ ...VALID_ACTION, ...other }])).toEqual([]);
    }
    expect(projection(submitted, [VALID_ACTION], null)).toEqual([]);
    expect(projection(submitted, [VALID_ACTION, VALID_ACTION])).toEqual([]);
    expect(projection(submitted, [{ ...VALID_ACTION, url: VALID_ACTION.url + "#opaque" }])).toHaveLength(1);
  });

  it("keeps the independent receipt when a stored checkout belongs to another Session", () => {
    const idempotencyKey = VALID_ACTION.operationRef.idempotencyKey;
    const cards = projection([
      { kind: "leg-submitted", idempotencyKey },
      { kind: "read-back", seq: 2, idempotencyKey, outcome: "settled",
        settledAt: "2026-12-18T02:00:00.000Z", settledAmount: AMOUNT },
      { kind: "reconciliation-verdict", readBackEventId: 2, idempotencyKey, verdict: "settled", contradiction: false },
    ], [{ ...VALID_ACTION, url: "https://checkout.stripe.com/c/pay/cs_test_foreign" }]);
    expect(cards).toHaveLength(1);
    expect(cards[0]?.actionId).toBe(RECEIPT_ID);
    expect(cards[0]?.status).toBe("paid");
    expect(cards[0]?.openUrl).toBeUndefined();
  });

  it("law 4: an open submitted leg with an action projects exactly one awaiting_payment banner", () => {
    const banners = projection(
      [{ kind: "leg-submitted", idempotencyKey: "idem_test_key_0000000000000001" }],
      [VALID_ACTION],
    );
    expect(banners).toHaveLength(1);
    expect(banners[0]!.status).toBe("awaiting_payment");
    expect(banners[0]!.amount).toEqual(AMOUNT);
  });

  it("law 5: a settled leg projects a paid banner with the latest read-back settledAt; failed/no-record legs project nothing", () => {
    const paid = projection(
      [
        { kind: "leg-submitted", idempotencyKey: "idem_test_key_0000000000000001" },
        { kind: "read-back", seq: 2, idempotencyKey: "idem_test_key_0000000000000001", outcome: "settled", settledAt: "2026-12-18T02:00:00.000Z", settledAmount: AMOUNT },
        { kind: "reconciliation-verdict", readBackEventId: 2, idempotencyKey: "idem_test_key_0000000000000001", verdict: "settled", contradiction: false },
      ],
      [VALID_ACTION],
    );
    expect(paid).toHaveLength(1);
    expect(paid[0]!.status).toBe("paid");
    expect(paid[0]!.settledAt).toBe("2026-12-18T02:00:00.000Z");

    expect(
      projection(
        [
          { kind: "leg-submitted", idempotencyKey: "idem_test_key_0000000000000001" },
          { kind: "read-back", seq: 2, idempotencyKey: VALID_ACTION.operationRef.idempotencyKey, outcome: "failed" },
          { kind: "reconciliation-verdict", readBackEventId: 2, idempotencyKey: VALID_ACTION.operationRef.idempotencyKey, verdict: "failed" },
        ],
        [VALID_ACTION],
      ),
    ).toHaveLength(0);
    // 未决的 open 腿没有动作 = 不投影（链接无法凭空捏造 —— 读回恢复半再铸发）。
    expect(projection([{ kind: "leg-submitted", idempotencyKey: "idem_test_key_0000000000000001" }], [])).toHaveLength(0);
  });

  it("law 5b (handoff 2026-12-21 §2B): a settled leg with NO stored action still projects exactly one paid receipt — the receipt carries no checkout link", () => {
    const banners = projection(
      [
        { kind: "leg-submitted", idempotencyKey: "idem_test_key_0000000000000001" },
        { kind: "read-back", seq: 2, idempotencyKey: "idem_test_key_0000000000000001", outcome: "settled", settledAt: "2026-12-18T02:00:00.000Z", settledAmount: AMOUNT },
        { kind: "reconciliation-verdict", readBackEventId: 2, idempotencyKey: "idem_test_key_0000000000000001", verdict: "settled", contradiction: false },
      ],
      [], // 动作从未入册（sink 故障 / 创建应答缺 URL）—— 收据必须独立于链接存储。
    );
    expect(banners).toHaveLength(1);
    expect(banners[0]!.status).toBe("paid");
    expect(banners[0]!.settledAt).toBe("2026-12-18T02:00:00.000Z");
    expect(banners[0]!.amount).toEqual(AMOUNT);
    expect(banners[0]!.provider).toBe("stripe");
    expect(banners[0]!.environment).toBe("sandbox");
    // 稳定收据标识（由幂等键确定性派生 —— 重启后仍是同一张收据）。
    expect(banners[0]!.actionId).toBe(RECEIPT_ID);
    // 收据不携带支付入口：无 openUrl、无 destination（重定向本身证明不了任何事）。
    expect(banners[0]!.openUrl).toBeUndefined();
    expect(banners[0]!.destination).toBeUndefined();
  });

  it("law 5c (handoff 2026-12-21 §2B): an open submitted leg without any stored action projects nothing — the link is only restored by a verified Session read-back", () => {
    const banners = projection(
      [
        { kind: "leg-submitted", idempotencyKey: "idem_test_key_0000000000000001" },
        { kind: "read-back", seq: 2, idempotencyKey: "idem_test_key_0000000000000001", outcome: "pending" },
      ],
      [],
    );
    expect(banners).toHaveLength(0);
  });

  it("law 5d (handoff 2026-12-21 §2C): an awaiting card carries the stored action's Session expiry", () => {
    const banners = projection(
      [{ kind: "leg-submitted", idempotencyKey: "idem_test_key_0000000000000001" }],
      [{ ...VALID_ACTION, expiresAt: "2026-12-19T00:00:00.000Z" }],
    );
    expect(banners).toHaveLength(1);
    expect(banners[0]!.status).toBe("awaiting_payment");
    expect(banners[0]!.expiresAt).toBe("2026-12-19T00:00:00.000Z");
  });

  it("never upgrades an orphaned read or a recorded conflict using an unrelated or later success", () => {
    const idempotencyKey = VALID_ACTION.operationRef.idempotencyKey;
    const submitted = { kind: "leg-submitted", idempotencyKey, legId: "L" };
    const read = { kind: "read-back", idempotencyKey, legId: "L", seq: 2, outcome: "settled",
      settledAmount: AMOUNT, settledAt: "2026-12-18T02:00:00.000Z" };
    const verdict = { kind: "reconciliation-verdict", idempotencyKey, legId: "L",
      readBackEventId: 2, verdict: "settled", contradiction: false };
    for (const history of [
      [submitted, read],
      [submitted, read, { ...verdict, readBackEventId: 99 }],
      [submitted, { ...read, legId: "foreign" }, verdict],
      [submitted, { ...read, idempotencyKey: "foreign" }, verdict],
      [submitted, read, { ...verdict, contradiction: true },
        { ...read, seq: 4 }, { ...verdict, readBackEventId: 4 }],
    ]) {
      const result = projection(history, [VALID_ACTION]);
      expect(result[0]?.status).toBe("under_review");
      expect(result[0]?.settledAt).toBeUndefined();
    }
  });

  it("an indeterminate verdict requires review until a verified open or paid checkout is read back", () => {
    const awaiting = projection(
      [
        { kind: "leg-submitted", idempotencyKey: "idem_test_key_0000000000000001" },
        { kind: "reconciliation-verdict", readBackEventId: 2, idempotencyKey: "idem_test_key_0000000000000001", verdict: "indeterminate" },
      ],
      [VALID_ACTION],
    );
    expect(awaiting).toHaveLength(1);
    expect(awaiting[0]!.status).toBe("under_review");
  });

  it("law 6: repeated leg-submitted rows for the same key project one banner; a not-allowed URL projects nothing (fail-closed)", () => {
    const repeated = projection(
      [
        { kind: "leg-submitted", idempotencyKey: "idem_test_key_0000000000000001" },
        { kind: "leg-submitted", idempotencyKey: "idem_test_key_0000000000000001" },
      ],
      [VALID_ACTION],
    );
    expect(repeated).toHaveLength(1);

    const hostile = projection(
      [{ kind: "leg-submitted", idempotencyKey: "idem_test_key_0000000000000001" }],
      [{ ...VALID_ACTION, url: "https://evil.example.com/pay" }],
    );
    expect(hostile).toHaveLength(0);
  });
  describe("J-MVP-15 receipt mismatch law (architect ruling 2026-12-20)", () => {
    it("a settled verdict with an amount contradiction projects under_review with the OBSERVED amount — never the requested amount as paid", () => {
      const cards = projection(
        [
          { kind: "leg-submitted", idempotencyKey: "idem_test_key_0000000000000001" },
          { kind: "read-back", seq: 2, idempotencyKey: "idem_test_key_0000000000000001", outcome: "settled", settledAt: "2026-12-20T02:00:00.000Z", settledAmount: { value: "24.00", currency: "USD" } },
          { kind: "reconciliation-verdict", readBackEventId: 2, idempotencyKey: "idem_test_key_0000000000000001", verdict: "settled", contradiction: true },
        ],
        [VALID_ACTION],
      );
      expect(cards).toHaveLength(1);
      expect(cards[0]!.status).toBe("under_review");
      expect(cards[0]!.amount).toEqual({ value: "24.00", currency: "USD" });
      expect(cards[0]!.settledAt).toBeUndefined();
    });

    it("a settled verdict with a currency contradiction projects under_review", () => {
      const cards = projection(
        [
          { kind: "leg-submitted", idempotencyKey: "idem_test_key_0000000000000001" },
          { kind: "read-back", seq: 2, idempotencyKey: "idem_test_key_0000000000000001", outcome: "settled", settledAmount: { value: "25.00", currency: "EUR" } },
          { kind: "reconciliation-verdict", readBackEventId: 2, idempotencyKey: "idem_test_key_0000000000000001", verdict: "settled", contradiction: true },
        ],
        [VALID_ACTION],
      );
      expect(cards).toHaveLength(1);
      expect(cards[0]!.status).toBe("under_review");
      expect(cards[0]!.amount).toEqual({ value: "25.00", currency: "EUR" });
    });

    it("a settled verdict without contradiction projects paid with the observed (== requested) amount", () => {
      const cards = projection(
        [
          { kind: "leg-submitted", idempotencyKey: "idem_test_key_0000000000000001" },
          { kind: "read-back", seq: 2, idempotencyKey: "idem_test_key_0000000000000001", outcome: "settled", settledAt: "2026-12-20T02:00:00.000Z", settledAmount: { value: "25.00", currency: "USD" } },
          { kind: "reconciliation-verdict", readBackEventId: 2, idempotencyKey: "idem_test_key_0000000000000001", verdict: "settled", contradiction: false },
        ],
        [VALID_ACTION],
      );
      expect(cards).toHaveLength(1);
      expect(cards[0]!.status).toBe("paid");
      expect(cards[0]!.amount).toEqual({ value: "25.00", currency: "USD" });
    });
  });
});


// J-MVP-14 回归钉（live 2026-12-20 安装包首启 ReferenceError）：main 入口引用的
// customer 动作通道常量必须有对应 import —— 静态源面钉（whenReady 链的运行时
// ReferenceError 不经模块求值，vitest 主入口导入钉不覆盖）。
describe("main entry channel import discipline (J-MVP-14 regression)", () => {
  it("imports every customer-action channel constant it references", async () => {
  const { readFileSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const entry = fileURLToPath(new URL("../src/main/index.ts", import.meta.url));
  const source = readFileSync(entry, "utf8");
  const referenced = new Set(source.match(/PAYSWAP_DESKTOP_CUSTOMER_ACTION_\w+/g) ?? []);
  expect(referenced.size).toBeGreaterThan(0);
  for (const name of referenced) {
    expect(source).toMatch(new RegExp("import [^;]*\\b" + name + "\\b"));
  }
  });

  it("maps every customer-action method into the renderer platform (createDesktopPlatform is an explicit per-method mapping — J-MVP-14b)", async () => {
    const { readFileSync } = await import("node:fs");
    const { fileURLToPath } = await import("node:url");
    const entry = fileURLToPath(new URL("../src/renderer/src/desktopPlatform.ts", import.meta.url));
    const source = readFileSync(entry, "utf8");
    for (const method of [
      "onPayswapCustomerAction",
      "payswapListCustomerActions",
      "payswapOpenCheckoutLink",
      "payswapCopyCheckoutLink",
    ]) {
      expect(source).toContain(method);
    }
  });

});
describe("payment actions stay on the issuing host bridge", () => {
  const scope = { workspaceKey: "books", sessionId: "s9" };
  const plan = { principalId: "me", workspaceId: "books" };
  const key = "payment";
  it("binds by live port independent of enumeration and refuses stale owners", () => {
    let active = true;
    let windows = [
      { id: 7, sessionId: "s7", workspaces: new Set(["books"]) },
      { id: 9, sessionId: "s9", workspaces: new Set(["books"]) },
    ];
    const owners = createPaymentWindows(() => windows, () => active, "me");
    const a = owners.attach(7);
    const b = owners.attach(9);
    expect(a.resolve(scope)).toBeNull();
    expect(b.resolve(scope)).toBe(9);
    b.issued(scope, key, "proposal");
    windows.reverse();
    expect(owners.target(key, plan)).toBe(9);
    expect(a.owns(scope, key)).toBe(false);
    expect(b.owns(scope, key)).toBe(true);
    expect(b.owns({ ...scope, sessionId: "s7" }, key)).toBe(false);
    expect(owners.target(key, { ...plan, principalId: "other" })).toBeNull();
    expect(owners.target(key, { ...plan, workspaceId: "other" })).toBeNull();
    active = false;
    expect(owners.target(key, plan)).toBeNull();
    active = true;
    windows = windows.filter((w) => w.id !== 9);
    expect(owners.target(key, plan)).toBeNull();
    owners.attach(9);
    windows.push({ id: 9, sessionId: "s9", workspaces: new Set(["books"]) });
    expect(b.resolve(scope)).toBeNull();
    expect(owners.target(key, plan)).toBeNull();
  });

  it("revokes old cards across a renderer reload while accepting a fresh approval on the retained host", () => {
    const invalidated: string[] = [];
    let sessionId: string | null = "s9";
    const owners = createPaymentWindows(
      () => [{ id: 9, sessionId, workspaces: new Set(["books"]) }],
      () => true,
      "me",
      (id) => invalidated.push(id),
    );
    let navigate!: (details: { isMainFrame: boolean; isSameDocument: boolean }) => void;
    let destroy!: () => void;
    const host = owners.bind({
      id: 9,
      once: (_, listener) => { destroy = listener; },
      on: (_, listener) => { navigate = listener; },
    }, () => { sessionId = null; });
    host.issued(scope, key, "before-reload");
    navigate({ isMainFrame: false, isSameDocument: false });
    navigate({ isMainFrame: true, isSameDocument: true });
    expect(host.owns(scope, key)).toBe(true);
    navigate({ isMainFrame: true, isSameDocument: false });
    expect(invalidated[0]).toBe("before-reload");
    expect(host.resolve(scope)).toBeNull();
    sessionId = "s9";
    expect(host.owns(scope, key)).toBe(false);
    expect(owners.target(key, plan)).toBeNull();
    host.issued(scope, "fresh", "after-reload");
    expect(host.owns(scope, "fresh")).toBe(true);
    expect(owners.target("fresh", plan)).toBe(9);
    destroy();
    expect(host.resolve(scope)).toBeNull();
    expect(owners.target("fresh", plan)).toBeNull();
  });

  it("restores only to an unambiguous owner and invalidates a detached bridge", () => {
    const windows = [{ id: 9, sessionId: "s9", workspaces: new Set(["books"]) }];
    const owners = createPaymentWindows(() => windows, () => true, "me");
    const b = owners.attach(9);
    expect(owners.target(key, plan)).toBe(9);
    windows.push({ id: 7, sessionId: "s7", workspaces: new Set(["books"]) });
    owners.attach(7);
    expect(owners.target(key, plan)).toBeNull();
    b.issued(scope, key, "proposal");
    owners.detach(9);
    expect(owners.target(key, plan)).toBeNull();
    expect(b.resolve(scope)).toBeNull();
    expect(b.owns(scope, key)).toBe(false);
  });

  it("shows an awaiting-payment request again when the merchant returns to its own task, and only there", () => {
    // A merchant who leaves the task and comes back must find the request they already made: the
    // banner is how they copy the link and check the payment. It follows the issuing task, never a
    // different one, and the approval itself stays revoked by the navigation.
    let sessionId: string | null = "s9";
    const windows = () => [{ id: 9, sessionId, workspaces: new Set(["books"]) }];
    const owners = createPaymentWindows(windows, () => true, "me");
    let navigate!: (details: { isMainFrame: boolean; isSameDocument: boolean }) => void;
    // As in the real binding: a navigation clears the window's session before the new one syncs.
    const host = owners.bind({
      id: 9,
      once: () => {},
      on: (_, listener) => { navigate = listener; },
    }, () => { sessionId = null; });
    host.issued(scope, key, "proposal");
    expect(owners.target(key, plan)).toBe(9);
    expect(owners.home(key, plan)).toBe(9);
    // Leaving the task is a full navigation: the session is cleared and the approval is revoked.
    navigate({ isMainFrame: true, isSameDocument: false });
    expect(sessionId).toBeNull();
    expect(host.owns(scope, key)).toBe(false);
    expect(owners.target(key, plan)).toBeNull();
    expect(owners.home(key, plan)).toBeNull();
    // In another task the request is not this task's to show, and it still authorises nothing.
    sessionId = "s7";
    expect(owners.home(key, plan)).toBeNull();
    expect(owners.target(key, plan)).toBeNull();
    // Back on its own task the request can be shown again, and it is still not an approval.
    sessionId = "s9";
    expect(owners.home(key, plan)).toBe(9);
    expect(owners.target(key, plan)).toBeNull();
    expect(host.owns(scope, key)).toBe(false);
    // A different principal or workspace never receives it.
    expect(owners.home(key, { ...plan, principalId: "other" })).toBeNull();
    expect(owners.home(key, { ...plan, workspaceId: "other" })).toBeNull();
    // Once revoked, a request with two windows on its task is shown to neither of them.
    let seven: string | null = "s9";
    let nineId: string | null = "s9";
    const two = () => [
      { id: 9, sessionId: nineId, workspaces: new Set(["books"]) },
      { id: 7, sessionId: seven, workspaces: new Set(["books"]) },
    ];
    const both = createPaymentWindows(two, () => true, "me");
    both.attach(7);
    const nine = both.attach(9);
    nine.issued(scope, key, "proposal");
    expect(both.home(key, plan)).toBe(9);
    nineId = "s7";
    expect(both.home(key, plan)).toBeNull();
    nineId = "s9";
    expect(both.home(key, plan)).toBe(9);
    // Detaching the issuing window revokes the request: with that window gone nothing is shown,
    // and the other window on the same task never receives it.
    both.detach(9);
    expect(both.home(key, plan)).toBeNull();
    expect(both.home(key, { ...plan, principalId: "other" })).toBeNull();
    // The issuing window back on its own task sees it again, even with another window on that task.
    both.attach(9);
    expect(both.home(key, plan)).toBe(9);
    nineId = "s7";
    expect(both.home(key, plan)).toBeNull();
    nineId = "s9";
    seven = "s7";
    expect(both.home(key, plan)).toBe(9);
    expect(both.target(key, plan)).toBeNull();
  });

  it("names the task that issued a request for as long as the run remembers it", () => {
    // The host stores this with the request when the action arrives, so that a later run can
    // return the banner to the task that made the request. Leaving the task does not forget it.
    let sessionId: string | null = "s9";
    const owners = createPaymentWindows(
      () => [{ id: 9, sessionId, workspaces: new Set(["books"]) }],
      () => true,
      "me",
    );
    const host = owners.attach(9);
    expect(owners.sessionOf(key)).toBeNull();
    host.issued(scope, key, "proposal");
    expect(owners.sessionOf(key)).toBe("s9");
    sessionId = "s7";
    owners.invalidateStale();
    expect(owners.sessionOf(key)).toBe("s9");
    expect(owners.sessionOf("never-issued")).toBeNull();
  });

  it("after a restart, a request that stored its issuing task returns to that task and to no other", () => {
    // A restart leaves the app with no memory of who issued a request, so the banner used to
    // return to whichever task the window opened on. The task stored with the request now
    // decides, exactly as memory does within one run.
    let sessionId: string | null = "s7";
    const windows = () => [{ id: 3, sessionId, workspaces: new Set(["books"]) }];
    const owners = createPaymentWindows(windows, () => true, "me");
    owners.attach(3);
    expect(owners.home(key, plan, null)).toBeNull();
    // Another task never receives it, even as the only task the window has open.
    expect(owners.home(key, plan, "s9")).toBeNull();
    sessionId = null;
    expect(owners.home(key, plan, "s9")).toBeNull();
    // Back on its own task it is shown again.
    sessionId = "s9";
    expect(owners.home(key, plan, "s9")).toBe(3);
    // Never for another principal or workspace.
    expect(owners.home(key, { ...plan, principalId: "other" }, "s9")).toBeNull();
    expect(owners.home(key, { ...plan, workspaceId: "other" }, "s9")).toBeNull();
    // 没有任务来源的旧请求只能在独立历史记录中恢复。
    sessionId = "s7";
    expect(owners.home(key, plan, null)).toBeNull();
    expect(owners.home(key, plan)).toBeNull();
    expect(owners.earlier(key, plan, null)).toBe(3);
    expect(owners.earlier(key, plan, "s9")).toBeNull();
    expect(owners.earlier(key, { ...plan, principalId: "other" }, null)).toBeNull();
    expect(owners.earlier(key, { ...plan, workspaceId: "other" }, null)).toBeNull();
    expect(owners.home(key, plan, "s9")).toBeNull();
  });
});

describe("a request follows the task stored with it, through the production durable state", () => {
  // What the host does when a window asks for its banners: the request's plan is offered only when
  // the request is at home in that window (main entry, actionsFor). Run against the production
  // durable state the host opens, so the task a restarted app reads back is the one really stored.
  const REQUEST_KEY = "idem_test_key_0000000000000001";
  const PLAN = {
    provider: "stripe", environment: "sandbox", amount: AMOUNT, route: { intentId: "intent-1" },
    idempotencyKey: REQUEST_KEY, operationId: "op-1", legId: "L",
  };
  const SCOPE = { workspaceKey: "books", sessionId: "s9" };
  type State = ReturnType<typeof createPayswapDurableStateProduction>;
  type Owners = ReturnType<typeof createPaymentWindows>;
  function bannersFor(state: State, owners: Owners, windowId: number, earlier = false) {
    return projectPayswapCustomerActionStartupBanners({
      evidenceRecords: [{ kind: "leg-submitted", idempotencyKey: REQUEST_KEY }] as never,
      lookupPlan: (key) => {
        if (key !== REQUEST_KEY) return null;
        const issuedIn = storedIssuingTask(state.customerActions.list(key));
        return (earlier ? owners.earlier : owners.home)(key, { principalId: "me", workspaceId: "books" }, issuedIn) === windowId ? PLAN : null;
      },
      lookupDispatch: () => ({ canonicalKind: "collection", providerObjectId: "cs_test_123" }),
      listActions: (key) => state.customerActions.list(key) as never,
      buildPayload: buildPayswapCustomerActionCardPayload,
      buildReceiptPayload: buildPayswapCustomerActionReceiptPayload,
      mintReceiptId: () => "923e4567-e89b-42d3-a456-426614174999",
    });
  }
  const dirs: string[] = [];
  const states: State[] = [];
  function freshRoot(): string {
    const dir = mkdtempSync(join(tmpdir(), "payswap-request-home-"));
    dirs.push(dir);
    return dir;
  }
  function open(dataRoot: string): State {
    const state = createPayswapDurableStateProduction({ dataRoot });
    states.push(state);
    return state;
  }
  afterEach(() => {
    // Windows 文件锁：先关全部连接再删目录（WAL/SHM 句柄不释放则 rmSync EPERM）。
    for (const state of states.splice(0)) state.close();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("is shown on the task that made it, within one run and after a restart, and on no other task", () => {
    const root = freshRoot();
    let sessionId: string | null = "s9";
    // Run 1: the merchant makes the request in task s9 and the host stores it as it arrives.
    const owners = createPaymentWindows(
      () => [{ id: 9, sessionId, workspaces: new Set(["books"]) }], () => true, "me");
    owners.attach(9).issued(SCOPE, REQUEST_KEY, "proposal");
    const state = open(root);
    const issuingSessionId = owners.sessionOf(REQUEST_KEY);
    state.customerActions.put({
      action: VALID_ACTION, createdAt: VALID_ACTION.createdAt,
      ...(issuingSessionId === null ? {} : { issuingSessionId }),
    });
    expect(bannersFor(state, owners, 9).map((banner) => banner.status)).toEqual(["awaiting_payment"]);
    sessionId = "s7";
    expect(bannersFor(state, owners, 9)).toEqual([]);
    state.close();
    // Run 2: a restart remembers nothing; the window opens on another task first.
    let again: string | null = "s7";
    const restarted = createPaymentWindows(
      () => [{ id: 9, sessionId: again, workspaces: new Set(["books"]) }], () => true, "me");
    restarted.attach(9);
    const reopened = open(root);
    expect(bannersFor(reopened, restarted, 9)).toEqual([]);
    again = "s9";
    expect(bannersFor(reopened, restarted, 9).map((banner) => banner.status)).toEqual(["awaiting_payment"]);
  });

  it("a request with no task survives restart only in explicit history", () => {
    const root = freshRoot();
    const first = open(root);
    first.customerActions.put({ action: VALID_ACTION, createdAt: VALID_ACTION.createdAt });
    first.close();
    let sessionId: string | null = "s7";
    const restarted = createPaymentWindows(
      () => [{ id: 9, sessionId, workspaces: new Set(["books"]) }], () => true, "me");
    restarted.attach(9);
    const reopened = open(root);
    expect(bannersFor(reopened, restarted, 9)).toEqual([]);
    expect(bannersFor(reopened, restarted, 9, true)).toHaveLength(1);
    sessionId = "s9";
    expect(bannersFor(reopened, restarted, 9)).toEqual([]);
    expect(bannersFor(reopened, restarted, 9, true)).toHaveLength(1);
  });
});
