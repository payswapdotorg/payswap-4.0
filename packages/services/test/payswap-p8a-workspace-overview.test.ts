/**
 * PaySwap P8 wave A —— 统一工作区概览读缝的法则证明（roadmap register P8「unified
 * workspace read seam」kickoff priority (1)；shared CONTRACT「P8 wave A」；ADR-P2-1 /
 * doc 05 §5–§6 只读法则原样；P8 kickoff PR #143）。
 *
 * 被测法则：
 * 1. **端口窄面（结构性无秘密）**：createPayswapWorkspaceOverview 依赖恰
 *    { listConnections, readOverview, now } —— 无凭据端口、无 provider 端口；一切
 *    读路径复用账户服务（P2/P3 法则原样 —— redaction-by-construction、auth-failed
 *    类别短路、连接状态机写纪律都留在账户服务内，本面零重建）。
 * 2. **无 ID 聚合模式**：rows = 全部连接（host 顺序）；仅 connected 触发 readOverview
 *    —— expired/revoked 是状态行（永不触达非 connected 凭据）。
 * 3. **显式 ID 模式**：逐 listed id 顺序调 readOverview；行序 = listed 顺序；
 *    unknown_connection 原样透传为 refused 行。
 * 4. **行隔离**：一行的失败（端口 throw → failed 行 workspace_overview_row_failed，
 *    且错误文本永不上 wire）永不影响其他行。
 * 5. **能力恰一**：detail 行 capability 恰一（evidence → {kind:"evidence"} /
 *    capabilityRefusal → {kind:"capability-gap", code}）；证据内部结构永不重上 wire。
 * 6. **数据原样透传**：detail 行 data 与账户服务四类别结果记录逐字相等（零重整形）。
 * 7. **无综合**：wire 恰 {schemaVersion, generatedAt, rows}；行闭集
 *    {detail, expired, revoked, refused, failed}；无跨连接合计/换算/合并。
 * 8. **装配 = 校验**：输出过 payswapWorkspaceOverviewSchema.parse；空工作区 = 诚实
 *    空 rows（不捏造）。
 *
 * RED = 特征缺席：createPayswapMultiPrincipalJourney 同款 ——
 * createPayswapWorkspaceOverview 尚未导出（W1–W8/W10 = not-a-function；
 * W9 = payswapWorkspaceOverviewSchema 未导出的 schema-absence 签名）。
 */

import { describe, expect, it } from "vitest";
import {
  payswapAccountCapabilityEvidenceSchema,
  payswapConnectionStatusProjectionSchema,
  payswapWorkspaceOverviewSchema,
  type PayswapAccountOverviewDetail,
  type PayswapConnectionStatusProjection,
  type PayswapWorkspaceOverviewRow,
} from "@zcode/shared/payswap";
import { createPayswapWorkspaceOverview } from "@zcode/services/node";

const NOW = "2026-12-04T15:20:00.000Z";
const SECRET_MARKER = "sk_test_p8a_secret_marker";

function projection(
  connectionId: string,
  providerId: string,
  status: "connected" | "expired" | "revoked",
): PayswapConnectionStatusProjection {
  return payswapConnectionStatusProjectionSchema.parse({
    connectionId,
    providerId,
    mode: "test",
    displayName: `${providerId} (test)`,
    status,
  });
}

const evidenceFixture = payswapAccountCapabilityEvidenceSchema.parse({
  capabilities: [{ name: "transfers", status: "active" }],
  requirements: { disabledReason: null, currentlyDueCount: 0, pastDueCount: 0 },
});

const capabilityGapFixture = {
  code: "capability_evidence_not_exposed",
  message: "provider official API exposes no capability read-back surface (pinned 2026-11-24)",
} as const;

function balanceOk(entries: ReadonlyArray<{ amount: string; currency: string }>) {
  return { status: "ok" as const, data: { available: [...entries], pending: [] } };
}

const disputeUnavailable = {
  status: "unavailable" as const,
  detail: "provider records lack fields required by the redacted dispute schema (pinned)",
} as const;

const customersRefused = {
  status: "refused" as const,
  refusal: { code: "unsupported_operation" as const, message: "no official merchant customer-list endpoint (pinned)" },
} as const;

const customersAuthFailed = {
  status: "auth-failed" as const,
  detail: "401 on the customers category read (short-circuit preserved inside the connection)",
} as const;

function paymentObjectsOk(rows: ReadonlyArray<{ id: string; amount: string; currency: string; status: string; created: number; description: string | null }>) {
  return { status: "ok" as const, data: [...rows] };
}

function detailFixture(
  connection: PayswapConnectionStatusProjection,
  capability: "evidence" | "gap",
  data: {
    balance:
      | { status: "ok"; data: { available: Array<{ amount: string; currency: string }>; pending: Array<{ amount: string; currency: string }> } }
      | { status: "auth-failed"; detail: string }
      | { status: "refused"; refusal: { code: string; message: string } }
      | { status: "unavailable"; detail: string };
    payment_objects:
      | { status: "ok"; data: Array<{ id: string; amount: string; currency: string; status: string; created: number; description: string | null }> }
      | { status: "auth-failed"; detail: string }
      | { status: "refused"; refusal: { code: string; message: string } }
      | { status: "unavailable"; detail: string };
    customers:
      | { status: "ok"; data: Array<{ id: string; amount: string; currency: string; status: string; created: number; description: string | null }> }
      | { status: "auth-failed"; detail: string }
      | { status: "refused"; refusal: { code: string; message: string } }
      | { status: "unavailable"; detail: string };
    disputes:
      | { status: "ok"; data: Array<{ id: string; amount: string; currency: string; status: string; created: number; description: string | null }> }
      | { status: "auth-failed"; detail: string }
      | { status: "refused"; refusal: { code: string; message: string } }
      | { status: "unavailable"; detail: string };
  },
): PayswapAccountOverviewDetail {
  return {
    kind: "detail",
    connection,
    ...(capability === "evidence" ? { evidence: evidenceFixture } : { capabilityRefusal: capabilityGapFixture }),
    data,
  };
}

type FakeRow = {
  readonly id: string;
  readonly outcome: PayswapAccountOverviewDetail | "throw";
};

function fakeService(rows: ReadonlyArray<FakeRow>) {
  const calls: string[] = [];
  const projections = rows.map((row) => {
    if (row.outcome === "throw") return projection(row.id, "stripe", "connected");
    return row.outcome.connection;
  });
  const listConnections = async (): Promise<readonly PayswapConnectionStatusProjection[]> => projections;
  const readOverview = async (connectionId: string): Promise<PayswapAccountOverviewDetail> => {
    calls.push(connectionId);
    const row = rows.find((candidate) => candidate.id === connectionId);
    if (row === undefined) {
      return {
        kind: "refused",
        refusal: { code: "unknown_connection", message: `No PaySwap connection exists with id '${connectionId}'.` },
      };
    }
    if (row.outcome === "throw") throw new Error(`${SECRET_MARKER} hostile provider payload`);
    return row.outcome;
  };
  return { calls, listConnections, readOverview };
}

function freshFace(rows: ReadonlyArray<FakeRow>) {
  const service = fakeService(rows);
  const face = createPayswapWorkspaceOverview({
    listConnections: service.listConnections,
    readOverview: service.readOverview,
    now: () => NOW,
  });
  return { face, calls: service.calls };
}

/** 行身份映射（行是 discriminated union —— refused/failed 行携带顶层 connectionId，
 * detail/expired/revoked 行经 connection 投影携带）。 */
function rowIdentity(row: PayswapWorkspaceOverviewRow): string {
  if (row.outcome === "refused" || row.outcome === "failed") {
    if (row.connectionId === undefined) throw new Error("refused/failed rows carry a top-level connectionId");
    return row.connectionId;
  }
  if (row.connection === undefined) throw new Error("detail/state rows carry a connection projection");
  return row.connection.connectionId;
}

describe("P8 wave A — the unified workspace overview read seam", () => {
  it("W1: no-ID aggregation — rows are every connection in host order, only connected connections are read, expired/revoked rows are state-only", async () => {
    const { face, calls } = freshFace([
      {
        id: "conn-1",
        outcome: detailFixture(projection("conn-1", "stripe", "connected"), "evidence", {
          balance: balanceOk([{ amount: "12345", currency: "usd" }]),
          payment_objects: paymentObjectsOk([{ id: "ch_1", amount: "5000", currency: "usd", status: "succeeded", created: 1, description: null }]),
          customers: customersRefused,
          disputes: disputeUnavailable,
        }),
      },
      { id: "conn-2", outcome: { kind: "expired", connection: projection("conn-2", "paystack", "expired") } },
      { id: "conn-3", outcome: { kind: "revoked", connection: projection("conn-3", "stripe", "revoked") } },
    ]);
    const wire = await face.overview({});
    expect(wire.schemaVersion).toBe(1);
    expect(wire.generatedAt).toBe(NOW);
    expect(wire.rows.map(rowIdentity)).toEqual(["conn-1", "conn-2", "conn-3"]);
    // 只有 connected 连接触发读 —— 非连接凭据永不触达。
    expect(calls).toEqual(["conn-1"]);
    const expiredRow = wire.rows[1]!;
    expect(expiredRow.outcome).toBe("expired");
    const revokedRow = wire.rows[2]!;
    expect(revokedRow.outcome).toBe("revoked");
    // 状态行永不携带数据（诚实缺席，不是空/零）。
    expect("data" in expiredRow).toBe(false);
    expect("data" in revokedRow).toBe(false);
    // 装配 = 校验：输出过 strict wire schema。
    expect(payswapWorkspaceOverviewSchema.parse(wire)).toEqual(wire);
  });

  it("W2: explicit-ID mode — every listed id is read in listed order through the service state machine", async () => {
    const { face, calls } = freshFace([
      { id: "conn-1", outcome: { kind: "expired", connection: projection("conn-1", "stripe", "expired") } },
      {
        id: "conn-2",
        outcome: detailFixture(projection("conn-2", "paystack", "connected"), "gap", {
          balance: balanceOk([{ amount: "9999", currency: "ghs" }]),
          payment_objects: paymentObjectsOk([]),
          customers: customersRefused,
          disputes: disputeUnavailable,
        }),
      },
    ]);
    const wire = await face.overview({ connectionIds: ["conn-1", "conn-2"] });
    // 行序 = listed 顺序；每个 listed id 都过账户服务状态机（expired 也读 —— 服务裁决）。
    expect(wire.rows.map(rowIdentity)).toEqual(["conn-1", "conn-2"]);
    expect(calls).toEqual(["conn-1", "conn-2"]);
    expect(wire.rows[0]!.outcome).toBe("expired");
    expect(wire.rows[1]!.outcome).toBe("detail");
  });

  it("W3: unknown explicit id passes through verbatim as a refused row without affecting the other rows", async () => {
    const { face, calls } = freshFace([
      {
        id: "conn-1",
        outcome: detailFixture(projection("conn-1", "stripe", "connected"), "evidence", {
          balance: balanceOk([]),
          payment_objects: paymentObjectsOk([]),
          customers: customersRefused,
          disputes: disputeUnavailable,
        }),
      },
    ]);
    const wire = await face.overview({ connectionIds: ["conn-x", "conn-1"] });
    expect(wire.rows.length).toBe(2);
    const refusedRow = wire.rows[0]!;
    expect(refusedRow.outcome).toBe("refused");
    if (refusedRow.outcome !== "refused") throw new Error("expected refused row");
    expect(refusedRow.refusal.code).toBe("unknown_connection");
    expect(refusedRow.refusal.message).toContain("conn-x");
    expect(wire.rows[1]!.outcome).toBe("detail");
    expect(calls).toEqual(["conn-x", "conn-1"]);
  });

  it("W4: row isolation — a hostile port throw becomes a typed failed row with the error text never on the wire, other rows intact", async () => {
    const { face, calls } = freshFace([
      {
        id: "conn-1",
        outcome: detailFixture(projection("conn-1", "stripe", "connected"), "evidence", {
          balance: balanceOk([{ amount: "1", currency: "usd" }]),
          payment_objects: paymentObjectsOk([]),
          customers: customersRefused,
          disputes: disputeUnavailable,
        }),
      },
      { id: "conn-2", outcome: "throw" },
    ]);
    const wire = await face.overview({ connectionIds: ["conn-1", "conn-2"] });
    const failedRow = wire.rows[1]!;
    expect(failedRow.outcome).toBe("failed");
    if (failedRow.outcome !== "failed") throw new Error("expected failed row");
    expect(failedRow.code).toBe("workspace_overview_row_failed");
    // 错误文本（可能携带 provider 载荷）永不上 wire。
    expect(failedRow.message).not.toContain(SECRET_MARKER);
    expect(JSON.stringify(wire)).not.toContain(SECRET_MARKER);
    expect(wire.rows[0]!.outcome).toBe("detail");
    expect(calls).toEqual(["conn-1", "conn-2"]);
  });

  it("W5: capability exactly-one — evidence and capability-gap map to the summary discriminators, and the evidence internals never re-appear on the wire", async () => {
    const { face } = freshFace([
      {
        id: "conn-1",
        outcome: detailFixture(projection("conn-1", "stripe", "connected"), "evidence", {
          balance: balanceOk([]),
          payment_objects: paymentObjectsOk([]),
          customers: customersRefused,
          disputes: disputeUnavailable,
        }),
      },
      {
        id: "conn-2",
        outcome: detailFixture(projection("conn-2", "paystack", "connected"), "gap", {
          balance: balanceOk([]),
          payment_objects: paymentObjectsOk([]),
          customers: customersRefused,
          disputes: disputeUnavailable,
        }),
      },
    ]);
    const wire = await face.overview({});
    const evidenceRow = wire.rows[0]!;
    expect(evidenceRow.outcome).toBe("detail");
    if (evidenceRow.outcome !== "detail") throw new Error("expected detail row");
    expect(evidenceRow.capability).toEqual({ kind: "evidence" });
    const gapRow = wire.rows[1]!;
    if (gapRow.outcome !== "detail") throw new Error("expected detail row");
    expect(gapRow.capability).toEqual({ kind: "capability-gap", code: "capability_evidence_not_exposed" });
    // capability 只是摘要 —— 证据内部结构（capabilities/requirements）永不重上 wire。
    expect(JSON.stringify(wire)).not.toContain("requirements");
    expect(JSON.stringify(wire)).not.toContain('"transfers"');
  });

  it("W6: data verbatim passthrough — the detail row data equals the service four-category record exactly, zero reshaping", async () => {
    const data = {
      balance: balanceOk([
        { amount: "12345", currency: "usd" },
        { amount: "678", currency: "eur" },
      ]),
      payment_objects: paymentObjectsOk([
        { id: "ch_1", amount: "5000", currency: "usd", status: "succeeded", created: 1, description: null },
        { id: "ch_2", amount: "250", currency: "usd", status: "pending", created: 2, description: "top-up" },
      ]),
      customers: customersAuthFailed,
      disputes: disputeUnavailable,
    };
    const { face } = freshFace([{ id: "conn-1", outcome: detailFixture(projection("conn-1", "stripe", "connected"), "evidence", data) }]);
    const wire = await face.overview({ connectionIds: ["conn-1"] });
    const row = wire.rows[0]!;
    if (row.outcome !== "detail") throw new Error("expected detail row");
    // auth-failed 类别短路原样保留在单连接内部；unavailable/refused 永不塌缩成空/零。
    expect(row.data).toEqual(data);
    expect(Object.keys(row.data).sort()).toEqual(["balance", "customers", "disputes", "payment_objects"]);
    expect(row.data.customers.status).toBe("auth-failed");
    expect(row.data.disputes.status).toBe("unavailable");
  });

  it("W7: no synthesis — the wire carries exactly {schemaVersion, generatedAt, rows}; rows are the only projection unit with a closed key set", async () => {
    const { face } = freshFace([
      {
        id: "conn-1",
        outcome: detailFixture(projection("conn-1", "stripe", "connected"), "evidence", {
          balance: balanceOk([{ amount: "100", currency: "usd" }]),
          payment_objects: paymentObjectsOk([]),
          customers: customersRefused,
          disputes: disputeUnavailable,
        }),
      },
      {
        id: "conn-2",
        outcome: detailFixture(projection("conn-2", "paystack", "connected"), "gap", {
          balance: balanceOk([{ amount: "500", currency: "ghs" }]),
          payment_objects: paymentObjectsOk([]),
          customers: customersRefused,
          disputes: disputeUnavailable,
        }),
      },
    ]);
    const wire = await face.overview({});
    // 无跨连接合计、无汇率换算、无类别合并。
    expect(Object.keys(wire).sort()).toEqual(["generatedAt", "rows", "schemaVersion"]);
    for (const row of wire.rows) {
      if (row.outcome === "detail") {
        expect(Object.keys(row).sort()).toEqual(["capability", "connection", "data", "outcome"]);
      } else if (row.outcome === "expired" || row.outcome === "revoked") {
        expect(Object.keys(row).sort()).toEqual(["connection", "outcome"]);
      }
    }
    expect(JSON.stringify(wire)).not.toContain("total");
  });

  it("W8: structural face — exactly one method, and the face never leaks credential material into any row", async () => {
    const { face } = freshFace([
      {
        id: "conn-1",
        outcome: detailFixture(projection("conn-1", "stripe", "connected"), "evidence", {
          balance: balanceOk([]),
          payment_objects: paymentObjectsOk([]),
          customers: customersRefused,
          disputes: disputeUnavailable,
        }),
      },
      { id: "conn-2", outcome: "throw" },
    ]);
    expect(Object.keys(face).sort()).toEqual(["overview"]);
    const wire = await face.overview({});
    // 结构性无秘密：wire 全文零凭据材料（fail-closed 行也不携带错误原文）。
    expect(JSON.stringify(wire)).not.toContain(SECRET_MARKER);
    expect(JSON.stringify(wire)).not.toContain("sk_");
  });

  it("W9: the wire schema is strict — the face output parses, a hostile object missing schemaVersion refuses", async () => {
    const { face } = freshFace([{ id: "conn-1", outcome: { kind: "expired", connection: projection("conn-1", "stripe", "expired") } }]);
    const wire = await face.overview({});
    expect(payswapWorkspaceOverviewSchema.parse(wire)).toEqual(wire);
    expect(() =>
      payswapWorkspaceOverviewSchema.parse({
        generatedAt: NOW,
        rows: [{ outcome: "expired", connection: { connectionId: "conn-1", providerId: "stripe", mode: "test", displayName: "stripe (test)", status: "expired" } }],
      }),
    ).toThrow();
  });

  it("W10: an empty workspace is an honest empty rows list — no fabricated connections", async () => {
    const { face, calls } = freshFace([]);
    const wire = await face.overview({});
    expect(wire.schemaVersion).toBe(1);
    expect(wire.rows).toEqual([]);
    expect(calls).toEqual([]);
    expect(payswapWorkspaceOverviewSchema.parse(wire)).toEqual(wire);
  });
});
