/**
 * PaySwap P8 —— Paystack **test 模式**写旅程 LIVE conformance（真实 api.paystack.co 网络；
 * `sk_test_` 键 = 沙盒环境，零真实资金 —— facts §8）。`ZCODE_PAYSWAP_PAYSTACK_TEST_SECRET_KEY`
 * 缺席时整组跳过（CI / 电池零网络）；键不以 `sk_test_` 开头 = 直接红（**永不**对 live 键跑
 * 旅程）。凭据绝不入库、绝不入日志、绝不入证据 —— 证据只落结局形状。
 *
 * 三相（相 B 需要人在受信收款面用官方测试卡付成一笔 —— 与 PayPal 写旅程同款）：
 * - **相 A**（默认，全自动）：initialize → 同键重发（Paystack：duplicate reference 是错误而
 *   非回放 → 按**同一** reference 读回既有会话，不铸第二个会话）→ 未支付读回 = pending
 *   → 商户未开通币种 = failed + provider 原文 → 表外币种 / live 键对 sandbox 命令 =
 *   零网络 typed 拒绝。
 * - **相 B**（env `ZCODE_PAYSWAP_PAYSTACK_PAID_REFERENCE` 供给相 A 产出、且已在结账页用
 *   facts §8 的测试卡付成的 reference）：读回 = settled 且金额一致 → refunds.create
 *   （**恰好一次**：退款无去重键，意图先入交接簿再提交，重跑绝不重提交）→ 退款读回
 *   （Fetch Refund）= pending 或 settled + 金额 → 交易读回 = reversal-pending（pending）
 *   或 reversed（failed）。`ZCODE_PAYSWAP_PAYSTACK_REFUND_ID` 点名既有退款时全程只读。
 *   相 B **单独**运行（`-t "phase B"`）：整文件重跑会先再跑一次相 A（新铸一笔会话）。
 * - **相 T**（env `ZCODE_PAYSWAP_PAYSTACK_TRANSFER_RECIPIENT` 供给一个 test 模式 recipient
 *   code；转账动的是**测试余额**，金额经 `..._TRANSFER_AMOUNT` 显式给出）：transfers.create
 *   → 按 reference 读回。`..._TRANSFER_EXPECTATION` 声明商户账户能力：`settled`（缺省）
 *   或 `provider_refused`（starter 商户 —— Paystack 在账户级拒绝第三方出款，live 2026-12-12：
 *   请求映射与 typed 拒绝得到证明，转账**结算**在此类账户上无法证明）。
 *
 * 真实 API 修正（live 探针 2026-12-11，已冻结进适配层）：
 * 1. 未支付会话**立刻**读回 `abandoned` —— 是「客户尚未完成」的常态、会话仍可支付
 *    → pending（此前映射 failed，会把可支付会话记成终局）。
 * 2. HTTP 403 不止是 scope：商户级拒绝（「Currency not supported by merchant」）同样答
 *    403 + status:false + message → failed + provider 原文（此前一律 provider_permission_denied）。
 * 3. 同一键恒以同一身份命名 collection（reference）—— 首问与 duplicate 和解路径此前不一致。
 *
 * 真实 API 更正（live 旅程 2026-12-11/12，已冻结进适配层）：
 * 4. 退款**有**已记载读回端点：`GET /refund/:id`（Fetch Refund）与 `GET /refund`（List
 *    Refunds）—— 此前 facts §4 / 法则 9 记「无读回端点」，每笔退款读回恒答 unknown。
 * 5. 退款途中的已付交易读回 `reversal-pending`（不在 §2 枚举；§4 表记为「Reversal
 *    Pending」）—— 非终局 → pending；退款 processed 后读回 reversed。
 */

import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ApiClient, ApiRequestInit } from "@zcode/shared";
import type {
  PayswapProviderObjectRef,
  PayswapProviderSubmission,
  PayswapReadBackOutcome,
} from "@zcode/shared/payswap";
import { describe, expect, it } from "vitest";
import {
  createPaystackWriteAdapter,
  derivePaystackReference,
  type PayswapPaystackCredentialSlot,
} from "../src/payswap/providers/paystack/writeOperations.js";

const LIVE_KEY = (process.env.ZCODE_PAYSWAP_PAYSTACK_TEST_SECRET_KEY ?? "").trim();
const PAID_REFERENCE = (process.env.ZCODE_PAYSWAP_PAYSTACK_PAID_REFERENCE ?? "").trim();
const PAID_AMOUNT = (process.env.ZCODE_PAYSWAP_PAYSTACK_PAID_AMOUNT ?? "10.00").trim();
const TRANSFER_RECIPIENT = (process.env.ZCODE_PAYSWAP_PAYSTACK_TRANSFER_RECIPIENT ?? "").trim();
const TRANSFER_AMOUNT = (process.env.ZCODE_PAYSWAP_PAYSTACK_TRANSFER_AMOUNT ?? "").trim();
/**
 * 相 T 的预期 —— 操作者声明**商户账户**的能力（适配层无法改变）：
 * - `settled`（缺省）：可转账的商户 —— 提交 → 按 reference 读回 settled。
 * - `provider_refused`：starter 商户 —— Paystack 在账户级拒绝第三方出款（live 2026-12-12：
 *   「You cannot initiate third party payouts as a starter business」；HTTP 400 + status:false，
 *   零资金移动）。声明与实际不符 = 红。
 */
const TRANSFER_EXPECTATION = (process.env.ZCODE_PAYSWAP_PAYSTACK_TRANSFER_EXPECTATION ?? "settled").trim();
/**
 * 操作者点名的**既有**退款 id（Fetch Refund 的定位键）。供给时相 B 全程只读：B3/B4 对该
 * 退款核验，绝不提交新退款 —— 用于核验一笔在交接簿之外提交的退款。
 */
const REFUND_ID = (process.env.ZCODE_PAYSWAP_PAYSTACK_REFUND_ID ?? "").trim();
const PAYER_EMAIL = (process.env.ZCODE_PAYSWAP_PAYSTACK_PAYER_EMAIL ?? "payswap-sandbox-journey@example.com").trim();
/** 操作者声明「本测试商户未开通收款」的币种（商户级配置 —— 适配层无法改变；默认 KES,ZAR）。 */
const UNSUPPORTED_CURRENCIES = (process.env.ZCODE_PAYSWAP_PAYSTACK_UNSUPPORTED_CURRENCIES ?? "KES,ZAR")
  .split(",")
  .map((entry) => entry.trim())
  .filter((entry) => entry.length > 0);

const AMOUNT = "10.00";
const CURRENCY = "GHS";
const STATE_PATH = join(tmpdir(), "payswap-paystack-live-state.json");

/** 相 A → 相 B 的交接状态（非秘密：幂等键 / reference / 金额 / 结账页 URL / 退款守卫记录）。 */
interface JourneyState {
  readonly key: string;
  readonly reference: string;
  readonly amount: string;
  readonly currency: string;
  readonly authorizationUrl: string | null;
  readonly createdAt: string;
  /**
   * 退款恰好一次的守卫记录。facts §4：退款无去重键 —— 同一笔交易重复提交退款可能双退。
   * 意图在提交**之前**写下；一旦存在，相 B 重跑绝不再提交（进程在提交后崩溃也不重提交）。
   */
  readonly refundAttempt?: {
    readonly key: string;
    readonly startedAt: string;
    /** 提交答复给出的 refund id（Fetch Refund 的定位键）；提交成功后回填。 */
    readonly refundId?: string;
  };
  /**
   * 观测记录（证据只落结局形状 —— 绝无凭据/头/URL 参数）。vitest 配置 `silent:
   * "passed-only"`：通过的用例的 console 输出不可见，结局形状因此入簿为证。
   */
  readonly observations?: readonly JourneyObservation[];
}

interface JourneyObservation {
  readonly at: string;
  readonly step: string;
  readonly outcome: unknown;
}

/** 就地更新该 reference 的簿页：与**当前**簿页合并 —— 绝不以开跑时读到的旧页覆盖途中追加的记录。 */
function patchState(reference: string, patch: Partial<JourneyState>): void {
  const book = readBook();
  const current = book[reference];
  if (current === undefined) return;
  book[reference] = { ...current, ...patch };
  writeFileSync(STATE_PATH, JSON.stringify(book, null, 2), "utf-8");
}

/** 追加一条观测到该 reference 的簿页（只留最近 40 条）。 */
function recordObservation(reference: string, step: string, outcome: unknown): void {
  const observations = lookupState(reference)?.observations ?? [];
  patchState(reference, {
    observations: [...observations, { at: new Date().toISOString(), step, outcome }].slice(-40),
  });
}

/**
 * 交接簿：按 reference **追加**（append-only）。重跑相 A 绝不覆盖既有交接 —— 相 B 靠幂等键
 * 派生 verify 的 reference，键丢了那笔会话就无法再经适配层读回/退款（缺陷修复：首版是
 * 单槽状态文件，下一次相 A 直接覆盖，已付成的会话随即不可达）。
 */
function recordState(state: JourneyState): void {
  const book = readBook();
  book[state.reference] = state;
  writeFileSync(STATE_PATH, JSON.stringify(book, null, 2), "utf-8");
}

function lookupState(reference: string): JourneyState | undefined {
  return readBook()[reference];
}

function readBook(): Record<string, JourneyState> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(STATE_PATH, "utf-8"));
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, JourneyState>) : {};
  } catch {
    return {};
  }
}

function journeyKey(suffix: string): string {
  return `p8pslive_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}_${suffix}`;
}

function slot(): PayswapPaystackCredentialSlot {
  return { connectedAccountId: "conn_live", providerAccountId: "biz_test", environment: "sandbox" };
}

function submission(key: string, overrides: Partial<PayswapProviderSubmission> = {}): PayswapProviderSubmission {
  return {
    contractVersion: "3.0.0",
    operation: "collections.create",
    provider: "paystack",
    environment: "sandbox",
    idempotencyKey: key,
    attempt: 1,
    connectedAccountId: "conn_live",
    providerAccountId: "biz_test",
    principalId: "prn_live",
    legId: "leg_live",
    operationId: `paystack:collections.create:${key}`,
    authorizationId: "auth_live",
    route: { intentId: "int_live", intentRevision: 1, routeId: "rt_live", legId: "leg_live" },
    amount: { value: AMOUNT, currency: CURRENCY },
    beneficiary: null,
    object: null,
    captureMethod: "automatic",
    ...overrides,
  };
}

/**
 * 真实 transport（globalThis.fetch）+ 只读观测：记录 initialize 响应里的结账页 URL，
 * 供操作者在相 B 付款。观测不改变任何请求或响应。观测**先于**响应交回完成 —— 交接簿里
 * 的结账页 URL 不与相 A 的断言赛跑（clone 的 json 是异步的，不等待就会丢）。
 */
function liveAdapter(observeInitialize?: (body: unknown) => void) {
  const passthrough = {
    async request(input: string | URL, init?: ApiRequestInit): Promise<Response> {
      const response = await fetch(input, init);
      if (observeInitialize !== undefined && String(input).endsWith("/transaction/initialize")) {
        await response
          .clone()
          .json()
          .then((body) => observeInitialize(body))
          .catch(() => undefined);
      }
      return response;
    },
  } as ApiClient;
  return createPaystackWriteAdapter({
    apiClient: passthrough,
    resolveCredential: () => LIVE_KEY,
    resolveAccount: () => slot(),
    resolvePayerEmail: async () => PAYER_EMAIL,
  });
}

const TEST_KEY = LIVE_KEY.startsWith("sk_test_");
const LIVE_READY = TEST_KEY && LIVE_KEY.length > 0;
const PHASE_B = LIVE_READY && PAID_REFERENCE.length > 0;
const PHASE_T = LIVE_READY && TRANSFER_RECIPIENT.length > 0 && TRANSFER_AMOUNT.length > 0;

describe("payswap paystack test-mode LIVE write conformance — key discipline (zero network)", () => {
  it("never runs the journey on anything but a test key", () => {
    // 没供给键 = 旅程整组跳过，无需断言；供给了一枚非 sk_test_ 键 = 红（live 键永不入旅程）。
    if (LIVE_KEY.length === 0) return;
    expect(LIVE_KEY.startsWith("sk_test_")).toBe(true);
  });
});

const suite = LIVE_READY ? describe : describe.skip;

suite("payswap paystack test-mode LIVE write conformance (real api.paystack.co; sk_test_ key only)", () => {
  it(
    "phase A — initialize, duplicate-reference reconciliation, unpaid read-back, merchant refusal, zero-network refusals",
    { timeout: 180_000 },
    async () => {
      const KEY = journeyKey("pay");
      const reference = derivePaystackReference(KEY);
      let authorizationUrl: string | null = null;
      const adapter = liveAdapter((body) => {
        const url = (body as { data?: { authorization_url?: unknown } } | null)?.data?.authorization_url;
        if (typeof url === "string" && url.length > 0) authorizationUrl = url;
      });

      // ---- A1) initialize：真实 checkout 会话；身份 = 派生 reference（verify 的定位键）----
      const created = await adapter.submit(submission(KEY));
      expect(created.kind).toBe("submitted");
      if (created.kind !== "submitted") throw new Error("initialize did not submit");
      expect(created.providerRef).toEqual({
        canonicalKind: "collection",
        providerObjectId: reference,
      });
      // 交接 A1 一成立即入簿：幂等键是这笔会话唯一的读回/退款凭据 —— 此后任何一步失败
      // 都不丢它。观测随后逐条追加。
      const state: JourneyState = {
        key: KEY,
        reference,
        amount: AMOUNT,
        currency: CURRENCY,
        authorizationUrl,
        createdAt: new Date().toISOString(),
      };
      recordState(state);
      recordObservation(reference, "A1 initialize", created);

      // ---- A2) 同键重发：duplicate reference = 错误而非回放 → 按同一 reference 读回既有会话 ----
      //      （不铸第二个会话；与首问同一身份；诚实状态原样 —— submitted 永不声称结算）
      const replayed = await adapter.submit(submission(KEY));
      expect(replayed.kind).toBe("submitted");
      if (replayed.kind !== "submitted") throw new Error("duplicate reconciliation did not submit");
      expect(replayed.providerRef).toEqual(created.providerRef);
      expect(replayed.providerStatus).toBe("abandoned");
      recordObservation(reference, "A2 duplicate reconciliation", replayed);

      // ---- A3) 未支付会话的权威读回：pending（修正 1 —— 绝不 failed）----
      const unpaid = await adapter.readBack({ idempotencyKey: KEY, providerRef: created.providerRef });
      expect(unpaid).toEqual({
        kind: "pending",
        providerStatus: "abandoned",
      });
      recordObservation(reference, "A3 unpaid read-back", unpaid);

      // ---- A4) 商户未开通的币种：failed + provider 原文（修正 2 —— 403 不被误述成权限问题）----
      for (const currency of UNSUPPORTED_CURRENCIES) {
        const refused = await adapter.submit(
          submission(journeyKey(`cur-${currency}`), { amount: { value: "10.00", currency } }),
        );
        expect(refused).toEqual({
          kind: "failed",
          code: "provider_rejected_request",
          message: "Currency not supported by merchant",
        });
        recordObservation(reference, `A4 unsupported currency ${currency}`, refused);
      }

      // ---- A5) 零网络 typed 拒绝 ----
      // 表外币种（facts §10：XOF 在币种表却不在 initialize 枚举 —— 刻意不换算）。
      const xof = await adapter.submit(
        submission(journeyKey("xof"), { amount: { value: "10.00", currency: "XOF" } }),
      );
      expect(xof).toMatchObject({ kind: "failed", code: "currency_not_in_minor_unit_table" });
      // live 键对 sandbox 命令：transport 一旦被触达即抛 —— 拒绝发生在网络之前。
      const liveLooking = createPaystackWriteAdapter({
        apiClient: {
          async request(): Promise<Response> {
            throw new Error("network must not be touched for an environment mismatch");
          },
        } as ApiClient,
        resolveCredential: () => `sk_live_${"0".repeat(40)}`,
        resolveAccount: () => slot(),
        resolvePayerEmail: async () => PAYER_EMAIL,
      });
      expect(await liveLooking.submit(submission(journeyKey("live")))).toMatchObject({
        kind: "failed",
        code: "environment_mismatch",
      });

      // ---- 交接给相 B（已随 A1 入簿；此处只留操作提示 —— 通过的用例 console 不可见，
      //      reference 与结账页 URL 以交接簿为准）----
      console.log(
        `[paystack-live] phase A created ${state.reference} for ${CURRENCY} ${AMOUNT}. ` +
          `Pay it with a facts §8 test card at ${authorizationUrl ?? "(authorization_url not captured)"}, ` +
          `then run phase B ALONE (-t "phase B") with ZCODE_PAYSWAP_PAYSTACK_PAID_REFERENCE=${state.reference}.`,
      );
    },
  );

  (PHASE_B ? it : it.skip)(
    "phase B — a paid session settles, a full refund is submitted at most once, the refund reads back and the transaction reads back reversed",
    { timeout: 180_000 },
    async () => {
      // 守卫：只动操作者点名的那一笔（交接簿里必须有它的幂等键）—— 绝不退别的会话。
      const state = lookupState(PAID_REFERENCE);
      if (state === undefined) {
        throw new Error(
          `no phase-A hand-off for reference ${PAID_REFERENCE}; run phase A (creates a session), pay it, ` +
            `then run phase B alone with -t "phase B"`,
        );
      }
      expect(state.reference).toBe(PAID_REFERENCE);
      const collectionRef: PayswapProviderObjectRef = {
        canonicalKind: "collection",
        providerObjectId: state.reference,
      };
      const adapter = liveAdapter();
      // 退款把「已付」改写成「已逆转」：退款一旦存在（簿里有记录，或操作者点名了既有
      // 退款），同一笔交易就不再读回 success —— 相 B 的每个读回都按「退款后」断言。
      const refundAlreadyExists = REFUND_ID.length > 0 || state.refundAttempt !== undefined;
      /** 退款后的交易读回：在途 reversal-pending（pending）或 reversed（failed）。 */
      const expectAfterRefund = (outcome: PayswapReadBackOutcome) => {
        if (outcome.kind === "pending") {
          expect(outcome).toEqual({ kind: "pending", providerStatus: "reversal-pending" });
        } else {
          expect(outcome).toMatchObject({
            kind: "failed",
            reason: "transaction_reversed",
            providerStatus: "reversed",
          });
        }
      };

      // ---- B1) 付成后的权威读回 ----
      // 未退款：settled，金额与 initialize 一致（subunits → 十进制）—— 这是退款的前提。
      // 已退款：reversal-pending（pending）或 reversed（failed）—— 绝不再声称 settled。
      const first = await adapter.readBack({ idempotencyKey: state.key, providerRef: collectionRef });
      recordObservation(PAID_REFERENCE, "B1 transaction read-back (first)", first);
      if (refundAlreadyExists) {
        expectAfterRefund(first);
      } else {
        expect(first).toMatchObject({
          kind: "settled",
          providerStatus: "success",
          settledAmount: { value: PAID_AMOUNT, currency: state.currency },
        });
      }

      // ---- B2) 全额退款 —— **恰好一次**（facts §4：无金额 = 全额；`transaction` 接受 reference）----
      // 退款无去重键：意图先入簿再提交；簿里已有记录（或操作者点名了既有退款）= 绝不再提交。
      const refundKey = `${state.key}-refund`;
      let refundId: string;
      if (REFUND_ID.length > 0) {
        console.log(`[paystack-live] phase B: operator-named refund ${REFUND_ID}; nothing is submitted.`);
        refundId = REFUND_ID;
      } else if (state.refundAttempt !== undefined) {
        if (state.refundAttempt.refundId === undefined) {
          throw new Error(
            `a refund was started for ${PAID_REFERENCE} at ${state.refundAttempt.startedAt} but its id was not recorded; ` +
              `find the refund in the dashboard and pass ZCODE_PAYSWAP_PAYSTACK_REFUND_ID — it is never resubmitted.`,
          );
        }
        console.log(`[paystack-live] phase B: refund ${state.refundAttempt.refundId} was already submitted; nothing is submitted.`);
        refundId = state.refundAttempt.refundId;
      } else {
        const startedAt = new Date().toISOString();
        patchState(PAID_REFERENCE, { refundAttempt: { key: refundKey, startedAt } });
        const refunded = await adapter.submit(
          submission(refundKey, {
            operation: "refunds.create",
            operationId: `paystack:refunds.create:${refundKey}`,
            amount: null,
            captureMethod: null,
            object: collectionRef,
          }),
        );
        expect(refunded.kind).toBe("submitted");
        if (refunded.kind !== "submitted") throw new Error("refund did not submit");
        expect(refunded.providerRef.canonicalKind).toBe("refund");
        expect(refunded.providerRef.providerObjectId.length).toBeGreaterThan(0);
        refundId = refunded.providerRef.providerObjectId;
        patchState(PAID_REFERENCE, { refundAttempt: { key: refundKey, startedAt, refundId } });
        recordObservation(PAID_REFERENCE, "B2 refund submit (once)", refunded);
        console.log(`[paystack-live] phase B: refund ${refundId} submitted once and recorded.`);
      }

      // ---- B3) 退款读回（Fetch Refund —— facts §4，2026-12-12 更正）----
      // 刚提交 = pending/processing（非终局）；处理方处理完 = settled + 金额（processed；
      // live：测试退款 23:29:42Z 提交、23:45:05Z refunded_at）。两种都如实 —— 永不 unknown、
      // 永不 failed（failed 只属于 provider 明说「cannot be processed」）。
      const refundReadBack = await adapter.readBack({
        idempotencyKey: refundKey,
        providerRef: { canonicalKind: "refund", providerObjectId: refundId },
      });
      recordObservation(PAID_REFERENCE, "B3 refund read-back", refundReadBack);
      if (refundReadBack.kind === "settled") {
        expect(refundReadBack).toMatchObject({
          providerStatus: "processed",
          settledAmount: { value: PAID_AMOUNT, currency: state.currency },
        });
      } else {
        expect(refundReadBack).toMatchObject({ kind: "pending" });
        if (refundReadBack.kind !== "pending") throw new Error("not pending");
        expect(["pending", "processing"]).toContain(refundReadBack.providerStatus);
      }

      // ---- B4) 退款后的交易读回 ----
      // 退款在途：`reversal-pending` → pending（非终局）；退款 processed：reversed →
      // failed(transaction_reversed)（facts §2/§4）。live 2026-12-11/12：23:30Z 读回
      // reversal-pending，23:45:05Z 退款 processed，次日读回 reversed。永不 settled、永不 unknown。
      const afterRefund = await adapter.readBack({ idempotencyKey: state.key, providerRef: collectionRef });
      recordObservation(PAID_REFERENCE, "B4 transaction read-back after the refund", afterRefund);
      expectAfterRefund(afterRefund);
    },
  );

  (PHASE_T ? it : it.skip)(
    "phase T — a test transfer from the test balance to a test recipient, read back by its reference",
    { timeout: 180_000 },
    async () => {
      const KEY = journeyKey("transfer");
      const reference = derivePaystackReference(KEY);
      const adapter = liveAdapter();
      // 转账页先入簿再提交：reference 是这笔转账的读回定位键（同 reference 重发 = 官方重试机制）。
      recordState({
        key: KEY,
        reference,
        amount: TRANSFER_AMOUNT,
        currency: CURRENCY,
        authorizationUrl: null,
        createdAt: new Date().toISOString(),
      });

      const sent = await adapter.submit(
        submission(KEY, {
          operation: "transfers.create",
          operationId: `paystack:transfers.create:${KEY}`,
          beneficiary: { beneficiaryId: "rcpt_sandbox", revision: 1, providerDestinationId: TRANSFER_RECIPIENT },
          amount: { value: TRANSFER_AMOUNT, currency: CURRENCY },
          captureMethod: null,
        }),
      );
      recordObservation(reference, "T1 transfer submit", sent);
      if (TRANSFER_EXPECTATION === "provider_refused") {
        // starter 商户：请求抵达转账端点、被账户级规则拒绝 —— failed + provider 原文、
        // 零资金移动（法则 6：status:false = 未建对象 = 唯一可证「未生效」的答复）。
        expect(sent).toMatchObject({ kind: "failed", code: "provider_rejected_request" });
        if (sent.kind !== "failed") return;
        expect(sent.message.length).toBeGreaterThan(0);
        return;
      }
      expect(TRANSFER_EXPECTATION).toBe("settled");
      expect(sent.kind).toBe("submitted");
      if (sent.kind !== "submitted") throw new Error("transfer did not submit");
      expect(sent.providerRef.canonicalKind).toBe("transfer");
      expect(sent.providerRef.providerObjectId.length).toBeGreaterThan(0);

      // facts §8：「Test transfers always return success」—— 读回是权威面，不凭提交答复判结算。
      const readBack = await adapter.readBack({ idempotencyKey: KEY, providerRef: sent.providerRef });
      recordObservation(reference, "T2 transfer read-back", readBack);
      expect(readBack).toMatchObject({
        kind: "settled",
        providerStatus: "success",
        settledAmount: { value: TRANSFER_AMOUNT, currency: CURRENCY },
      });
    },
  );
});
