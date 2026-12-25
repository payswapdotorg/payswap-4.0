import { describe, expect, it } from "vitest";
import {
  PAYSWAP_CUSTOMER_ACTION_BANNER_I18N_KEYS,
  payswapCustomerActionLinkSucceeded,
  payswapCustomerActionReference,
  presentPayswapCustomerActionBanner,
  presentPayswapCustomerActionLinkNotice,
  resolvePayswapCustomerActionExpiry,
} from "@/payswap/customerActionBannerPresentation.js";
import {
  payswapCustomerActionCardPayloadSchema,
  type PayswapCustomerActionCardPayload,
} from "@zcode/shared/payswap-customer-action-desktop";
import enUS from "@/i18n/locales/en-US.js";
import zhCN from "@/i18n/locales/zh-CN.js";

/**
 * P8 Windows TL handoff 2026-12-23 §2 —— 商家三种出错方式（链接是否已复制 / 客户是否还能付 /
 * 哪一笔 25 美元已付）的呈现法则电池。受审版本 e24461df 的横幅对三者全部静默。
 */

const REQUESTED_AT = "2026-12-25T10:00:00.000Z";
const EXPIRES_AT = "2026-12-25T10:24:00.000Z";
const SETTLED_AT = "2026-12-25T10:05:00.000Z";
const at = (iso: string): number => Date.parse(iso);

function actionId(firstGroup: string): string {
  return `${firstGroup}-0000-4000-8000-000000000000`;
}

/** 经真实 schema 校验的合法 payload（不手写绕过校验的形状）。 */
function payload(
  overrides: Partial<PayswapCustomerActionCardPayload> = {},
): PayswapCustomerActionCardPayload {
  return payswapCustomerActionCardPayloadSchema.parse({
    actionId: actionId("3f9a1c2e"),
    status: "awaiting_payment",
    provider: "stripe",
    environment: "sandbox",
    amount: { value: "25.00", currency: "USD" },
    createdAt: REQUESTED_AT,
    expiresAt: EXPIRES_AT,
    ...overrides,
  });
}

const UPPER = (iso: string): string => `<${iso}>`;

describe("§2 · Was the link copied? —— 链接结果只认 typed ok（法则 1）", () => {
  it("仅 ok === true 记成功；拒绝、缺桥回落、畸形结果一律记失败", () => {
    expect(payswapCustomerActionLinkSucceeded({ ok: true })).toBe(true);
    for (const result of [
      { ok: false, code: "customer_action_expired" },
      { ok: false },
      { ok: "true" },
      { ok: 1 },
      {},
      undefined,
      null,
      "ok",
      true,
    ]) {
      expect(payswapCustomerActionLinkSucceeded(result)).toBe(false);
    }
  });

  it("复制失败与打开失败各有专属提示；三者互不相同", () => {
    const view = presentPayswapCustomerActionBanner(payload(), at(REQUESTED_AT));
    const copied = presentPayswapCustomerActionLinkNotice("copied", view);
    const copyFailed = presentPayswapCustomerActionLinkNotice("copy_failed", view);
    const openFailed = presentPayswapCustomerActionLinkNotice("open_failed", view);
    expect(copied?.tone).toBe("positive");
    expect(copyFailed?.tone).toBe("danger");
    expect(openFailed?.tone).toBe("danger");
    const keys = [copied, copyFailed, openFailed].map((notice) => notice?.i18nKey);
    expect(new Set(keys).size).toBe(3);
  });

  it("尚未点击时不预支任何结果（idle = 无提示）", () => {
    const view = presentPayswapCustomerActionBanner(payload(), at(REQUESTED_AT));
    expect(presentPayswapCustomerActionLinkNotice("idle", view)).toBeNull();
  });

  it("paid / under_review 没有支付入口，也就没有链接提示", () => {
    for (const status of ["paid", "under_review"] as const) {
      const view = presentPayswapCustomerActionBanner(
        payload({ status, ...(status === "paid" ? { settledAt: SETTLED_AT } : {}) }),
        at(REQUESTED_AT),
      );
      for (const feedback of ["copied", "copy_failed", "open_failed"] as const) {
        expect(presentPayswapCustomerActionLinkNotice(feedback, view)).toBeNull();
      }
    }
  });

  it("链接过期后撤回「已复制」（它邀请立即发送）；复制失败提示保留", () => {
    const expiredView = presentPayswapCustomerActionBanner(payload(), at(EXPIRES_AT));
    expect(expiredView.controls.copy).toBe(false);
    expect(presentPayswapCustomerActionLinkNotice("copied", expiredView)).toBeNull();
    const failed = presentPayswapCustomerActionLinkNotice("copy_failed", expiredView);
    expect(failed?.tone).toBe("danger");
  });
});

describe("§2 · Can the guest still pay? —— 过期即改口（法则 2）", () => {
  it("时效判定与 main 点击时刻复核同式：到期时刻即过期；未知时效不臆断", () => {
    expect(resolvePayswapCustomerActionExpiry(payload(), at(EXPIRES_AT) - 1)).toEqual({
      kind: "active",
      at: EXPIRES_AT,
    });
    for (const nowMs of [at(EXPIRES_AT), at(EXPIRES_AT) + 1]) {
      expect(resolvePayswapCustomerActionExpiry(payload(), nowMs)).toEqual({
        kind: "expired",
        at: EXPIRES_AT,
      });
    }
    expect(resolvePayswapCustomerActionExpiry(payload({ expiresAt: undefined }), at(REQUESTED_AT))).toEqual({
      kind: "unknown",
    });
    const settled = payload({ status: "paid", settledAt: SETTLED_AT });
    expect(resolvePayswapCustomerActionExpiry(settled, at(REQUESTED_AT))).toEqual({ kind: "unknown" });
  });

  it("时效不可解析 = 过期（与 main 的 fail-closed 同向，不留可点击的假入口）", () => {
    const broken = { ...payload(), expiresAt: "not-a-date" };
    expect(resolvePayswapCustomerActionExpiry(broken, at(REQUESTED_AT)).kind).toBe("expired");
  });

  it("过期卡面改口为已过期，不再说客户可以付款", () => {
    const view = presentPayswapCustomerActionBanner(payload(), at(EXPIRES_AT));
    expect(view.titleKey).toBe("payswap.customerAction.expiredTitle");
    expect(view.bodyKey).toBe("payswap.customerAction.expiredBody");
    expect(view.bodyKey).not.toBe("payswap.customerAction.awaitingBody");
    // 商家实际读到的文案：等待态说明可付款，过期态绝不这么说。
    expect(enUS["payswap.customerAction.awaitingBody"]).toMatch(/can pay now/);
    expect(enUS["payswap.customerAction.expiredBody"]).not.toMatch(/can pay now/);
    expect(enUS["payswap.customerAction.expiredBody"]).toMatch(/Check payment/);
  });

  it("Open/Copy 禁用，Check payment 始终可用（过期前完成的付款仍可确认）", () => {
    expect(presentPayswapCustomerActionBanner(payload(), at(EXPIRES_AT)).controls).toEqual({
      copy: false,
      open: false,
      check: true,
    });
    expect(presentPayswapCustomerActionBanner(payload(), at(REQUESTED_AT)).controls).toEqual({
      copy: true,
      open: true,
      check: true,
    });
  });

  it("展示链接过期时刻；时效未知时不虚构时效行但入口照常可用", () => {
    const active = presentPayswapCustomerActionBanner(payload(), at(REQUESTED_AT), { formatTime: UPPER });
    expect(active.expiry).toEqual({
      key: "payswap.customerAction.expiresAt",
      value: `<${EXPIRES_AT}>`,
    });
    const lapsed = presentPayswapCustomerActionBanner(payload(), at(EXPIRES_AT), { formatTime: UPPER });
    expect(lapsed.expiry).toEqual({
      key: "payswap.customerAction.expiredAt",
      value: `<${EXPIRES_AT}>`,
    });
    const unknown = presentPayswapCustomerActionBanner(payload({ expiresAt: undefined }), at(REQUESTED_AT));
    expect(unknown.expiry).toBeUndefined();
    expect(unknown.controls).toEqual({ copy: true, open: true, check: true });
  });
});

describe("§2 · Which $25 was paid? —— 等额请求可区分（法则 3）", () => {
  it("两笔 25.00 USD 的等待请求不再渲染成同一张卡", () => {
    const first = presentPayswapCustomerActionBanner(payload(), at(REQUESTED_AT), { formatTime: UPPER });
    const second = presentPayswapCustomerActionBanner(
      payload({ actionId: actionId("7b21d904"), createdAt: "2026-12-25T11:30:00.000Z" }),
      at(REQUESTED_AT),
      { formatTime: UPPER },
    );
    expect(first.reference).not.toBe(second.reference);
    expect(first.requestedAt).not.toBe(second.requestedAt);
    // 两张卡的差别只在引用与时间 —— 状态、金额语义与文案保持一致。
    expect([first.titleKey, first.bodyKey, first.controls]).toEqual([
      second.titleKey,
      second.bodyKey,
      second.controls,
    ]);
  });

  it("引用稳定（同一请求重启前后、等待 → 已付之间不变）且为非敏感短码", () => {
    const id = actionId("3f9a1c2e");
    expect(payswapCustomerActionReference(id)).toBe("3F9A1C2E");
    expect(payswapCustomerActionReference(id)).toBe(payswapCustomerActionReference(id));
    const awaiting = presentPayswapCustomerActionBanner(payload(), at(REQUESTED_AT));
    const settled = payload({ status: "paid", settledAt: SETTLED_AT });
    const paid = presentPayswapCustomerActionBanner(settled, at(SETTLED_AT));
    expect(awaiting.reference).toBe(paid.reference);
    expect(paid.reference).toMatch(/^[0-9A-F]{8}$/);
  });

  it("收据带支付确认时间；等待请求没有支付时间", () => {
    const paid = presentPayswapCustomerActionBanner(
      payload({ status: "paid", settledAt: SETTLED_AT }),
      at(SETTLED_AT),
      { formatTime: UPPER },
    );
    expect(paid.titleKey).toBe("payswap.customerAction.paidTitle");
    expect(paid.requestedAt).toBe(`<${REQUESTED_AT}>`);
    expect(paid.paidAt).toBe(`<${SETTLED_AT}>`);
    const waiting = presentPayswapCustomerActionBanner(payload(), at(REQUESTED_AT), { formatTime: UPPER });
    expect(waiting.requestedAt).toBe(`<${REQUESTED_AT}>`);
    expect(waiting.paidAt).toBeUndefined();
  });

  it("链接从未入册的收据请求时间未知 —— 省略而非虚构（createdAt 即 settledAt）", () => {
    const view = presentPayswapCustomerActionBanner(
      payload({ status: "paid", createdAt: SETTLED_AT, settledAt: SETTLED_AT }),
      at(SETTLED_AT),
      { formatTime: UPPER },
    );
    expect(view.requestedAt).toBeUndefined();
    expect(view.paidAt).toBe(`<${SETTLED_AT}>`);
  });

  it("under_review 沿用自己的标题与正文（金额争议不得显示成收据或等待）", () => {
    const view = presentPayswapCustomerActionBanner(payload({ status: "under_review" }), at(REQUESTED_AT));
    expect(view.titleKey).toBe("payswap.customerAction.underReviewTitle");
    expect(view.bodyKey).toBe("payswap.customerAction.underReviewBody");
    expect(view.controls).toEqual({ copy: false, open: false, check: false });
  });
});

describe("i18n 双语在场（缺失 = 卡面裸键）", () => {
  it("本模块产出的每个 key 在 en-US 与 zh-CN 同时在场且非空", () => {
    const keys = [...PAYSWAP_CUSTOMER_ACTION_BANNER_I18N_KEYS];
    expect(new Set(keys).size).toBe(keys.length);
    for (const key of keys) {
      expect(enUS[key as keyof typeof enUS], key).toBeTruthy();
      expect(zhCN[key as keyof typeof zhCN], key).toBeTruthy();
    }
  });
});
