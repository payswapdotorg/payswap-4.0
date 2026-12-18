/**
 * PaySwap P8 wave J continuation **J-FIX-7**（TL handoff 2026-12-14 §4）—— refunds
 * 列表的**完整分页读取**法则：退款会计依赖全部行的观察，单页截断 = 不完整证据 →
 * 拒绝授权。docs.stripe.com/api/refunds/list（accessed 2026-12-14）：应答信封
 * `{object: "list", data[], has_more, …}`；分页游标 = `starting_after`（末行 id）。
 *
 * 被测法则（handoff §4 J-FIX-7 必备臂的端口层；并发预留臂在写面电池）：
 * 1. 多页：has_more=true → 以末行 id 续读（starting_after 在第二个请求里）。
 * 2. 后页 pending 行计入 pending 观察（信息面）。
 * 3. 跨页重复退款 id（游标回归/重复对象）→ unavailable。
 * 4. 后页非 200（缺页）→ unavailable（证据不完整）。
 * 5. 游标环（末页又回指）→ unavailable。
 * 6. 信封畸形（data 缺失/has_more 非布尔）→ unavailable。
 * 7. 页数上限（超 MAX 页仍 has_more）→ unavailable。
 * 8. 行级严格校验跨页生效（异币种行 → unavailable）。
 */

import { describe, expect, it } from "vitest";
import type { ApiClient } from "@zcode/shared";
import { createStripeTransactionEvidencePort } from "@zcode/services/node";

const CHARGE_ID = "ch_1J7Pagination";
const SK = `sk_test_${"e5f6a7b8".repeat(6)}`;

const CHARGE_BODY = {
  id: CHARGE_ID,
  object: "charge",
  amount: 50000,
  amount_captured: 50000,
  amount_refunded: 3000,
  captured: true,
  currency: "usd",
  status: "succeeded",
  paid: true,
  refunded: false,
};

const row = (id: string, status: string, amount: number, currency = "usd") => ({ id, status, amount, currency });

function pageEnvelope(rows: unknown[], hasMore: boolean): string {
  return JSON.stringify({ object: "list", data: rows, has_more: hasMore });
}

/** 分页脚本 transport：按 starting_after 游标值应答各页。 */
function pagedTransport(pages: Array<{ expectedStartsWith?: string; status?: number; body: string }>): {
  apiClient: ApiClient;
  refundUrls: string[];
} {
  const refundUrls: string[] = [];
  let call = 0;
  const apiClient: ApiClient = {
    async request(url) {
      const target = String(url);
      if (target.includes("/v1/refunds")) {
        refundUrls.push(target);
        const page = pages[call] ?? pages.at(-1)!;
        call += 1;
        return new Response(page.body, { status: page.status ?? 200 });
      }
      if (target.includes("/v1/charges/")) return new Response(JSON.stringify(CHARGE_BODY), { status: 200 });
      return new Response("{}", { status: 404 });
    },
  };
  void pages;
  return { apiClient, refundUrls };
}

function run(port: ReturnType<typeof createStripeTransactionEvidencePort>) {
  return port({
    providerId: "stripe",
    secretKind: "api-key",
    secret: SK,
    mode: "test",
    canonicalKind: "charge",
    providerObjectId: CHARGE_ID,
  });
}

describe("refunds-list complete pagination (J-FIX-7)", () => {
  it("arm 1: a two-page list is fully read (starting_after advances from the last row id)", async () => {
    const { apiClient, refundUrls } = pagedTransport([
      { body: pageEnvelope([row("re_a", "succeeded", 3000)], true) },
      { body: pageEnvelope([row("re_b", "pending", 2000)], false) },
    ]);
    const port = createStripeTransactionEvidencePort({ apiClient });
    const outcome = await run(port);
    expect(outcome).toMatchObject({
      kind: "bound",
      transaction: {
        settledAmount: "500.00",
        refundedAmount: "30.00",
        pendingRefundAmount: "20.00",
        remainingRefundable: "470.00",
      },
    });
    expect(refundUrls).toHaveLength(2);
    expect(refundUrls[1]).toContain("starting_after=re_a");
  });

  it("arm 3: a refund id repeated across pages → unavailable (cursor regression or duplicated object)", async () => {
    const { apiClient } = pagedTransport([
      { body: pageEnvelope([row("re_a", "pending", 3000)], true) },
      { body: pageEnvelope([row("re_a", "pending", 3000)], false) },
    ]);
    const port = createStripeTransactionEvidencePort({ apiClient });
    const outcome = await run(port);
    expect(outcome).toMatchObject({ kind: "unavailable" });
    if (outcome.kind === "unavailable") expect(outcome.detail).toContain("repeats a refund id");
  });

  it("arm 4: a missing page (non-200 continuation) → unavailable (incomplete evidence)", async () => {
    const { apiClient } = pagedTransport([
      { body: pageEnvelope([row("re_a", "pending", 3000)], true) },
      { status: 500, body: "{}" },
    ]);
    const port = createStripeTransactionEvidencePort({ apiClient });
    const outcome = await run(port);
    expect(outcome).toMatchObject({ kind: "unavailable" });
    if (outcome.kind === "unavailable") expect(outcome.detail).toContain("incomplete");
  });

  it("arm 5: a cursor that cannot advance (empty page with has_more=true) → unavailable", async () => {
    const { apiClient } = pagedTransport([
      { body: pageEnvelope([row("re_a", "pending", 3000)], true) },
      { body: pageEnvelope([], true) },
    ]);
    const port = createStripeTransactionEvidencePort({ apiClient });
    const outcome = await run(port);
    expect(outcome).toMatchObject({ kind: "unavailable" });
    if (outcome.kind === "unavailable") expect(outcome.detail).toContain("cursor");
  });

  it("arm 6: a malformed pagination envelope (has_more missing / data absent) → unavailable", async () => {
    const noFlag = pagedTransport([{ body: JSON.stringify({ object: "list", data: [] }) }]);
    expect(await run(createStripeTransactionEvidencePort({ apiClient: noFlag.apiClient }))).toMatchObject({
      kind: "unavailable",
    });
    const noData = pagedTransport([{ body: JSON.stringify({ object: "list", has_more: false }) }]);
    expect(await run(createStripeTransactionEvidencePort({ apiClient: noData.apiClient }))).toMatchObject({
      kind: "unavailable",
    });
  });

  it("arm 7: a list exceeding the pagination bound → unavailable (cannot establish complete evidence in bounds)", async () => {
    // 每页互异的 id（重复 id 检测先行 —— 页上限只在游标持续推进时到达）。
    const pages = Array.from({ length: 30 }, (_, i) => ({
      body: pageEnvelope([row(`re_bound_${String(i).padStart(3, "0")}`, "pending", 10)], true),
    }));
    const { apiClient } = pagedTransport(pages);
    const port = createStripeTransactionEvidencePort({ apiClient });
    const outcome = await run(port);
    expect(outcome).toMatchObject({ kind: "unavailable" });
    if (outcome.kind === "unavailable") expect(outcome.detail).toContain("pagination bound");
  });

  it("arm 8: row-level strict validation applies across pages (an EUR row on page 2 → unavailable)", async () => {
    const { apiClient } = pagedTransport([
      { body: pageEnvelope([row("re_a", "succeeded", 3000)], true) },
      { body: pageEnvelope([row("re_b", "pending", 2000, "eur")], false) },
    ]);
    const port = createStripeTransactionEvidencePort({ apiClient });
    const outcome = await run(port);
    expect(outcome).toMatchObject({ kind: "unavailable" });
    if (outcome.kind === "unavailable") expect(outcome.detail).toContain("never summed");
  });
});
