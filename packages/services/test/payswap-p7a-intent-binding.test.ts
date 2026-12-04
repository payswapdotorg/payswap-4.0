/**
 * PaySwap P7 wave A —— 意图绑定授权 grant 的法则证明（formal handoff §7：
 * "Authorization is bound to the principal, intent, amount, currency, recipient,
 * route and applicable terms"；shared CONTRACT「P7 wave A」）。
 *
 * 被测法则：
 * 1. **intent 绑定是一等绑定域（RED 核心）**：授权 tuple 的固定绑定比较序包含
 *    intent —— 绑定 intent A 的 grant 面对意图 B 的 presented tuple 必须
 *    `tuple_deviation`（firstDeviation = "intent"）。P1.7 机制原样：单铸造路径、
 *    host 分配 id/sequence、单次原子消费、过期拒绝、上下文仅审计注记。
 * 2. **schema 加性**：strict tuple schema 接受可选 intent 绑定
 *    {intentId, intentRevision, factsDigest}（旧 tuple 兼容）。
 * 3. **ledger 端到端**：经真实 grant ledger（minter → appendApprovedGrant →
 *    authorizeOperation）驱动 —— digest 重算覆盖 intent 字段（canonical JSON）。
 *
 * 本文件只用既有导出（RED 时逐行失败/通过 —— 无模块级载入失败）；装配面与幂等键
 * 推导在 payswap-p7a-grant-assembly.test.ts（RED 时该文件模块级失败 = 特征缺席）。
 */

import { describe, expect, it } from "vitest";
import {
  createPayswapGrantLedger,
  evaluatePayswapTupleBinding,
  payswapAuthorizationTupleSchema,
  payswapTupleDigest,
  type PayswapAuthorizationTuple,
} from "@zcode/shared/payswap";

const NOW_MS = Date.parse("2026-12-04T12:00:00.000Z");
const INTENT_A = { intentId: "intent-a", intentRevision: 1, factsDigest: "facts-a" };
const INTENT_B = { intentId: "intent-b", intentRevision: 1, factsDigest: "facts-b" };

function baseTuple(overrides: Partial<PayswapAuthorizationTuple> = {}): PayswapAuthorizationTuple {
  return {
    principal: "principal-a",
    source: { connectionId: "stripe:conn-a", accountId: "acct-a" },
    recipient: { recipientId: "principal-b", evidenceRef: "ev-recipient-b" },
    amount: { value: "60.00", currency: "USD" },
    purpose: "family_support",
    route: {
      legs: [
        {
          legId: "route-x:leg-1",
          provider: "stripe",
          recipientId: "principal-b",
          amount: "60.00",
          currency: "USD",
          idempotencyKey: "ik-route-x-leg-1",
        },
      ],
    },
    fees: { maxTotalFees: "1.00" },
    fx: { rateSource: "pinned-quote" },
    expiresAt: NOW_MS + 3_600_000,
    ...overrides,
  };
}

function withIntent(
  t: PayswapAuthorizationTuple,
  intent: { intentId: string; intentRevision: number; factsDigest: string },
): PayswapAuthorizationTuple {
  return { ...t, intent } as unknown as PayswapAuthorizationTuple;
}

describe("P7 wave A — intent binding is a first-class tuple binding domain (RED core)", () => {
  it("R1: an intent deviation is reported as tuple_deviation with firstDeviation 'intent'", () => {
    const bound = withIntent(baseTuple(), INTENT_A);
    const presented = withIntent(baseTuple(), INTENT_B);
    const verdict = evaluatePayswapTupleBinding(bound, presented);
    expect(verdict).toEqual({ status: "mismatch", firstDeviation: "intent" });
  });

  it("R2: the strict tuple schema accepts the additive optional intent binding", () => {
    const parsed = payswapAuthorizationTupleSchema.safeParse(withIntent(baseTuple(), INTENT_A));
    expect(parsed.success, JSON.stringify(parsed.error?.issues ?? [])).toBe(true);
  });

  it("R3 (ledger end-to-end): a grant bound to intent A refuses a presented tuple bound to intent B — authorizing it would be the exact section-7 violation", () => {
    const { ledger, minter } = createPayswapGrantLedger({ now: () => NOW_MS });
    const boundA = withIntent(baseTuple(), INTENT_A);
    const record = ledger.appendApprovedGrant(
      minter.mintApprovedGrant({
        tuple: boundA,
        tupleDigest: payswapTupleDigest(boundA),
        principal: "principal-a",
        workspaceId: "ws-p7a",
        issuedAt: NOW_MS,
      }),
    );
    const boundB = withIntent(baseTuple(), INTENT_B);
    const verdict = ledger.authorizeOperation({
      authorizationId: record.authorizationId,
      presentedTuple: boundB,
      invocationContext: "interactive_default",
      operationId: "op-intent-b",
    });
    expect(verdict).toEqual({
      status: "refused",
      code: "authorization_mismatch",
      reason: "tuple_deviation",
      firstDeviation: "intent",
    });
  });

  it("R4: optional-field absence on both sides binds as match — binding evaluation must never crash on an absent optional field (discovered P1.7 defect)", () => {
    // 现状缺陷：绑定评估对缺省的可选域（fx）直接 canonical 化 undefined →
    // PayswapCanonicalizationError —— 任何无 fx 的 tuple 无法完成绑定评估。
    const withoutFx = (t: PayswapAuthorizationTuple) => {
      const { fx: _fx, ...rest } = t as PayswapAuthorizationTuple & { fx?: unknown };
      return rest as unknown as PayswapAuthorizationTuple;
    };
    const bound = withoutFx(withIntent(baseTuple(), INTENT_A));
    const presented = withoutFx(withIntent(baseTuple(), INTENT_A));
    const verdict = evaluatePayswapTupleBinding(bound, presented);
    expect(verdict).toEqual({ status: "match" });
  });

  it("R5: an optional field present on one side only is a material deviation with firstDeviation naming that field", () => {
    const withFx = withIntent(baseTuple(), INTENT_A);
    const { fx: _fx, ...withoutFx } = withFx as PayswapAuthorizationTuple & { fx?: unknown };
    const verdict = evaluatePayswapTupleBinding(withFx, withoutFx as unknown as PayswapAuthorizationTuple);
    expect(verdict).toEqual({ status: "mismatch", firstDeviation: "fx" });
  });
});

describe("P7 wave A — P1.7 mechanism pins under intent-bound tuples (must stay green)", () => {
  it("pin: same-intent presentation authorizes exactly once; the replay attempt is grant_consumed", () => {
    const { ledger, minter } = createPayswapGrantLedger({ now: () => NOW_MS });
    const boundA = withIntent(baseTuple(), INTENT_A);
    const record = ledger.appendApprovedGrant(
      minter.mintApprovedGrant({
        tuple: boundA,
        tupleDigest: payswapTupleDigest(boundA),
        principal: "principal-a",
        workspaceId: "ws-p7a",
        issuedAt: NOW_MS,
      }),
    );
    const first = ledger.authorizeOperation({
      authorizationId: record.authorizationId,
      presentedTuple: boundA,
      invocationContext: "interactive_default",
      operationId: "op-1",
    });
    expect(first.status).toBe("authorized");
    const replay = ledger.authorizeOperation({
      authorizationId: record.authorizationId,
      presentedTuple: boundA,
      invocationContext: "interactive_default",
      operationId: "op-2",
    });
    expect(replay).toEqual({ status: "refused", code: "authorization_mismatch", reason: "grant_consumed" });
  });

  it("pin: an expired intent-bound grant is refused (grant_expired)", () => {
    const { ledger, minter } = createPayswapGrantLedger({ now: () => NOW_MS });
    const expired = withIntent(baseTuple({ expiresAt: NOW_MS - 1_000 }), INTENT_A);
    const record = ledger.appendApprovedGrant(
      minter.mintApprovedGrant({
        tuple: expired,
        tupleDigest: payswapTupleDigest(expired),
        principal: "principal-a",
        workspaceId: "ws-p7a",
        issuedAt: NOW_MS - 2_000,
      }),
    );
    const verdict = ledger.authorizeOperation({
      authorizationId: record.authorizationId,
      presentedTuple: expired,
      invocationContext: "interactive_default",
      operationId: "op-expired",
    });
    expect(verdict).toEqual({ status: "refused", code: "authorization_mismatch", reason: "grant_expired" });
  });

  it("pin: a principal deviation is reported with firstDeviation 'principal' — one user's grant never authorizes another account", () => {
    const bound = withIntent(baseTuple(), INTENT_A);
    const presented = withIntent(
      baseTuple({ principal: "principal-b", source: { connectionId: "stripe:conn-b", accountId: "acct-b" } }),
      INTENT_A,
    );
    const verdict = evaluatePayswapTupleBinding(bound, presented);
    expect(verdict).toEqual({ status: "mismatch", firstDeviation: "principal" });
  });

  it("pin: a bypass invocation context is recorded as an audit note and never authorizes (no grant presented)", () => {
    const { ledger } = createPayswapGrantLedger({ now: () => NOW_MS });
    const verdict = ledger.authorizeOperation({
      presentedTuple: withIntent(baseTuple(), INTENT_A),
      invocationContext: "yolo_session",
      operationId: "op-yolo",
    });
    expect(verdict).toEqual({ status: "refused", code: "authorization_required", reason: "no_grant" });
    const audit = ledger.refusalAudit();
    expect(audit.length).toBeGreaterThan(0);
    expect(audit[audit.length - 1]?.invocationContext).toBe("yolo_session");
  });
});
