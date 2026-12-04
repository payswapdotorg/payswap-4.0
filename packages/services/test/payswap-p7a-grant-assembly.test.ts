/**
 * PaySwap P7 wave A —— 生产 grant 装配面与 per-leg 幂等键推导法则（formal handoff
 * §7 offer/authorization contract + execution-safety checklist；shared CONTRACT
 * 「P7 wave A」）。
 *
 * 被测法则：
 * 1. **幂等键绑定金融动作**：idempotencyKey = sha256(canonicalJSON([intentId,
 *    intentRevision, legId])) —— 同一动作（意图+修订+腿）的重试与再授权共享同键
 *    （重复提交安全），不同动作永不碰撞；键在铸造前推导（tuple 携键进 digest，
 *    无循环）。
 * 2. **装配面（单一主体 mint 命令）**：发行法则 —— 为已准入意图装配的生产 grant
 *    必须携带 intent 绑定（缺席 = fail-closed 拒绝）；腿合计 == 绑定金额（exact
 *    十进制）、单币种、无重复腿、expiry > issuedAt；digest 由 payswapTupleDigest
 *    独立计算；装配产出的是 mint 命令 —— 铸造仍只经配对 minter（§1.3 单一铸造
 *    路径法则原样）。
 * 3. **ledger 端到端**：装配 → minter → appendApprovedGrant → authorizeOperation
 *    （同 tuple）→ authorized；重放 → grant_consumed。
 *
 * RED 纪律：本文件导入的 `payswapLegIdempotencyKey` 与 `assemblePayswapIntentGrantMint`
 * 在未修改 main 上不存在 —— 模块级载入失败即特征缺席的 RED 证据（伴生电池
 * payswap-p7a-intent-binding.test.ts 在既有导出上逐行 RED）。
 */

import { describe, expect, it } from "vitest";
import {
  createPayswapGrantLedger,
  payswapAuthorizationTupleSchema,
  payswapLegIdempotencyKey,
  payswapTupleDigest,
} from "@zcode/shared/payswap";
import { assemblePayswapIntentGrantMint } from "@zcode/services/node";

const NOW_MS = Date.parse("2026-12-04T12:00:00.000Z");
const INTENT_A = { intentId: "intent-a", intentRevision: 1, factsDigest: "facts-a" };
const INTENT_B = { intentId: "intent-b", intentRevision: 1, factsDigest: "facts-b" };

function assemblyInput(overrides: Record<string, unknown> = {}) {
  return {
    intentBinding: INTENT_A,
    principal: "principal-a",
    source: { connectionId: "stripe:conn-a", accountId: "acct-a" },
    recipient: { recipientId: "principal-b", evidenceRef: "ev-recipient-b" },
    amount: { value: "60.00", currency: "USD" },
    purpose: "family_support",
    legs: [
      { legId: "route-x:leg-1", provider: "stripe", recipientId: "principal-b", amount: "60.00", currency: "USD" },
    ],
    fees: { maxTotalFees: "1.00" },
    workspaceId: "ws-p7a",
    issuedAt: NOW_MS,
    expiresAt: NOW_MS + 3_600_000,
    ...overrides,
  };
}

describe("P7 wave A — per-leg idempotency keys bind the financial action", () => {
  it("the key is deterministic for one (intent, revision, leg) and distinct across actions", () => {
    const k1 = payswapLegIdempotencyKey(INTENT_A, "route-x:leg-1");
    const k2 = payswapLegIdempotencyKey(INTENT_A, "route-x:leg-1");
    expect(k1).toBe(k2);
    // 同一腿、不同意图 → 不同动作 → 不同键。
    expect(payswapLegIdempotencyKey(INTENT_B, "route-x:leg-1")).not.toBe(k1);
    // 同一意图、不同腿 → 不同动作 → 不同键。
    expect(payswapLegIdempotencyKey(INTENT_A, "route-x:leg-2")).not.toBe(k1);
    // 同一意图 id、不同修订 = 不同动作（material 状态不同）。
    expect(payswapLegIdempotencyKey({ intentId: "intent-a", intentRevision: 2 }, "route-x:leg-1")).not.toBe(k1);
  });

  it("re-authorization of the same action shares the key (duplicate-submission safety), never invents a new identity", () => {
    const first = payswapLegIdempotencyKey(INTENT_A, "route-x:leg-1");
    const reAuthorized = payswapLegIdempotencyKey(INTENT_A, "route-x:leg-1");
    expect(reAuthorized).toBe(first);
  });
});

describe("P7 wave A — the production grant-assembly face (single-principal mint command)", () => {
  it("assembles an intent-bound mint command: intent binding present, keys derived, digest verifiable, schema-strict", () => {
    const verdict = assemblePayswapIntentGrantMint(assemblyInput());
    expect(verdict.kind).toBe("assembled");
    if (verdict.kind !== "assembled") return;
    const mint = verdict.mint;
    expect(mint.tuple.intent).toEqual(INTENT_A);
    expect(mint.tuple.route.legs[0]?.idempotencyKey).toBe(payswapLegIdempotencyKey(INTENT_A, "route-x:leg-1"));
    expect(mint.tupleDigest).toBe(payswapTupleDigest(mint.tuple));
    expect(mint.principal).toBe("principal-a");
    expect(mint.workspaceId).toBe("ws-p7a");
    const parsed = payswapAuthorizationTupleSchema.safeParse(mint.tuple);
    expect(parsed.success, JSON.stringify(parsed.error?.issues ?? [])).toBe(true);
  });

  it("refuses to assemble without the intent binding (fail-closed issuance law)", () => {
    const verdict = assemblePayswapIntentGrantMint(assemblyInput({ intentBinding: undefined }));
    expect(verdict).toMatchObject({ kind: "refused", code: "grant_assembly_intent_binding_required" });
  });

  it("refuses empty routes, duplicate legs, cross-currency legs, amount/legs mismatch and invalid expiry (typed, fail-closed)", () => {
    expect(assemblePayswapIntentGrantMint(assemblyInput({ legs: [] }))).toMatchObject({
      kind: "refused",
      code: "grant_assembly_empty_route",
    });
    expect(
      assemblePayswapIntentGrantMint(
        assemblyInput({
          legs: [
            { legId: "route-x:leg-1", provider: "stripe", recipientId: "principal-b", amount: "30.00", currency: "USD" },
            { legId: "route-x:leg-1", provider: "stripe", recipientId: "principal-b", amount: "30.00", currency: "USD" },
          ],
        }),
      ),
    ).toMatchObject({ kind: "refused", code: "grant_assembly_duplicate_leg" });
    expect(
      assemblePayswapIntentGrantMint(
        assemblyInput({
          legs: [
            { legId: "route-x:leg-1", provider: "stripe", recipientId: "principal-b", amount: "60.00", currency: "EUR" },
          ],
        }),
      ),
    ).toMatchObject({ kind: "refused", code: "grant_assembly_currency_mismatch" });
    expect(
      assemblePayswapIntentGrantMint(
        assemblyInput({
          amount: { value: "59.99", currency: "USD" },
        }),
      ),
    ).toMatchObject({ kind: "refused", code: "grant_assembly_amount_legs_mismatch" });
    expect(assemblePayswapIntentGrantMint(assemblyInput({ expiresAt: NOW_MS }))).toMatchObject({
      kind: "refused",
      code: "grant_assembly_expiry_invalid",
    });
  });

  it("ledger end-to-end: assembled mint → paired minter → ledger → authorize → consumed on replay (single mint path preserved)", () => {
    const assembled = assemblePayswapIntentGrantMint(assemblyInput());
    if (assembled.kind !== "assembled") throw new Error(`expected assembled, got ${JSON.stringify(assembled)}`);
    const { ledger, minter } = createPayswapGrantLedger({ now: () => NOW_MS });
    const record = ledger.appendApprovedGrant(minter.mintApprovedGrant(assembled.mint));
    const first = ledger.authorizeOperation({
      authorizationId: record.authorizationId,
      presentedTuple: assembled.mint.tuple,
      invocationContext: "interactive_default",
      operationId: "op-exec-1",
    });
    expect(first.status).toBe("authorized");
    const replay = ledger.authorizeOperation({
      authorizationId: record.authorizationId,
      presentedTuple: assembled.mint.tuple,
      invocationContext: "interactive_default",
      operationId: "op-exec-2",
    });
    expect(replay).toEqual({ status: "refused", code: "authorization_mismatch", reason: "grant_consumed" });
  });
});
