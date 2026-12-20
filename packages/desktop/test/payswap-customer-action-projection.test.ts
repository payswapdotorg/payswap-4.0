import { createPaymentWindows } from "../src/main/payswap/paymentWindows.js";
import { describe, expect, it } from "vitest";
import {
  buildPayswapCustomerActionCardPayload,
  payswapCustomerActionLinkAllowed,
} from "@zcode/shared/payswap";
import { projectPayswapCustomerActionStartupBanners } from "../src/main/payswap/customerActionPush.js";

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
  operationRef: { idempotencyKey: "idem_test_key_0000000000000001" },
  actionId: "123e4567-e89b-42d3-a456-426614174000",
  createdAt: "2026-12-18T00:00:00.000Z",
} as const;

const AMOUNT = { value: "25.00", currency: "USD" };

describe("customer action card payload (shared build half)", () => {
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

describe("startup customer-action projection (Fix E UI half)", () => {
  function projection(records: Array<Record<string, unknown>>, actions: Array<Record<string, unknown>>) {
    return projectPayswapCustomerActionStartupBanners({
      evidenceRecords: records as never,
      lookupPlan: (key) =>
        key === "idem_test_key_0000000000000001"
          ? { amount: AMOUNT, route: { intentId: "intent-1" } }
          : null,
      listActions: () =>
        actions.map((action) => ({
          actionId: (action as { actionId: string }).actionId,
          createdAt: (action as { createdAt: string }).createdAt,
          action,
        })) as never,
      buildPayload: buildPayswapCustomerActionCardPayload,
    });
  }

  it("law 4: an open submitted leg with an action projects exactly one awaiting_payment banner", () => {
    const banners = projection(
      [{ kind: "leg-submitted", idempotencyKey: "idem_test_key_0000000000000001" }],
      [VALID_ACTION],
    );
    expect(banners).toHaveLength(1);
    expect(banners[0]!.status).toBe("awaiting_payment");
    expect(banners[0]!.amount).toEqual(AMOUNT);
  });

  it("law 5: a settled leg projects a paid banner with the latest read-back settledAt; failed/no-record legs and action-less legs project nothing", () => {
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
    expect(projection([{ kind: "leg-submitted", idempotencyKey: "idem_test_key_0000000000000001" }], [])).toHaveLength(0);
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
});
