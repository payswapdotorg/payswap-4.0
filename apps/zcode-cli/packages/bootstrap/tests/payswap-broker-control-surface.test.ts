/**
 * PaySwap P8 wave I-b —— `get_control_surface` broker admission 电池（shared
 * CONTRACT「P8 wave I-b」输入/输出/拒绝码法则；GREEN 后补的常驻回归电池）。
 *
 * 被测法则（normative）：
 * 1. **params 输入法则**（单一事实源 = shared `payswapControlSurfaceParamsSchema`）：
 *    恰 `{ intentIds?: string[] }`、strict —— 未知键（principal/workspace/scope/grant/
 *    consent/offer/execution/snapshot 键）→ `request_invalid`；重复 → `request_invalid`；
 *    清单 > 64 → `request_invalid`；缺席 = 聚合模式（合法）。
 * 2. **read-only 恰一法则**：dispatch 臂零写入、零 provider 触达、零授权副作用（本
 *    电池以纯 dispatch 证明无 grant/ledger 面 —— seam 契约无任何写面）。
 * 3. **typed 拒绝**：门三门原词透传 + `control_surface_scope_overflow`（seam 报溢出 →
 *    broker 拒绝码闭集）；聚合空集 = `not_connected`（S2 唯一真话）；显式空集照答 wire。
 * 4. **三码门先行**：financial_mode_disabled / not_opted_in 永不触 seam。
 * 5. **seam 抛错 → internal_error**（无细节外泄）；workspaceKey 缺席 → 三码终态。
 */

import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  PAYSWAP_BROKER_OPS,
  payswapControlSurfaceParamsSchema,
  type PayswapControlSurfaceReadOutcome,
} from "@zcode/shared/payswap";
import {
  createPayswapBrokerDispatch,
  type PayswapControlSurfaceReader,
  type PayswapDispatchRequest,
} from "../src/payswap-broker/dispatch.js";

const OPTED_IN = { pluginEnabled: true, financialWorkspace: true };
const NOT_OPTED_IN = { pluginEnabled: true, financialWorkspace: false };

function request(params: unknown, overrides?: Partial<PayswapDispatchRequest>): PayswapDispatchRequest {
  return {
    instanceId: randomUUID(),
    seq: 1,
    op: "get_control_surface",
    params,
    sessionId: "sess-cs",
    workspaceKey: "ws-cs",
    ...overrides,
  };
}

const SURFACE_VIEW = {
  schemaVersion: 1,
  generatedAt: "2026-12-09T10:00:00.000Z",
  workspaceId: "ws-cs",
  items: [
    {
      intentId: "0193b2a6-8f5e-7000-8000-000000000001",
      kind: "send",
      displayState: "candidate-route",
      basis: {
        routePresent: false,
        recipientVerified: false,
        grantPresent: false,
        consentOutstanding: false,
        consentRefused: false,
        offerOutstanding: false,
        executionStage: "none",
        reconciliationVerdict: null,
        recipientRefusalCode: null,
      },
    },
  ],
} as const;

// ---------------------------------------------------------------------------

describe("P8 wave I-b —— get_control_surface params 输入法则（strict，broker admission）", () => {
  it("B1 八 op 闭集：get_control_surface 在 PAYSWAP_BROKER_OPS；params schema 表行 = shared 单一事实源", () => {
    expect(PAYSWAP_BROKER_OPS).toHaveLength(8);
    expect(PAYSWAP_BROKER_OPS).toContain("get_control_surface");
  });

  it("B2 合法参数：聚合模式 {} 与显式清单 [id]（≤64、无重复）都通过", () => {
    expect(payswapControlSurfaceParamsSchema.parse({})).toEqual({});
    expect(payswapControlSurfaceParamsSchema.parse({ intentIds: ["intent-1"] })).toEqual({
      intentIds: ["intent-1"],
    });
    expect(
      payswapControlSurfaceParamsSchema.parse({
        intentIds: Array.from({ length: 64 }, (_, index) => `intent-${index}`),
      }),
    ).toBeTruthy();
  });

  it("B3 未知键即拒：principal/workspace/scope/grant/consent/offer/execution/snapshot 键 → request_invalid（模型永不自定访问范围、永不供权威快照）", async () => {
    const hostileParams: Array<Record<string, unknown>> = [
      { principalId: "forged-principal" },
      { workspaceKey: "forged-workspace" },
      { resolvedScope: { principalId: "p", workspaceKey: "w" } },
      { grant: { grantId: "forged", valid: true } },
      { consent: { state: "granted" } },
      { offer: { participantId: "p", committed: true } },
      { execution: { eligibilityPassed: true, provisioned: true } },
      { intentIds: ["intent-1"], extra: true },
    ];
    const dispatch = createPayswapBrokerDispatch({ liveStateReader: () => OPTED_IN });
    for (const hostile of hostileParams) {
      expect(payswapControlSurfaceParamsSchema.safeParse(hostile).success).toBe(false);
      const outcome = await dispatch.resolveRequest(request(hostile));
      expect(outcome.kind, `hostile ${JSON.stringify(hostile)} is request_invalid`).toBe("refused");
      if (outcome.kind !== "refused") continue;
      expect(outcome.code).toBe("request_invalid");
    }
  });

  it("B4 重复 intentIds 与清单 > 64 → request_invalid（重复是歧义输入；无静默去重/截断）", () => {
    expect(
      payswapControlSurfaceParamsSchema.safeParse({ intentIds: ["intent-1", "intent-1"] }).success,
    ).toBe(false);
    expect(
      payswapControlSurfaceParamsSchema.safeParse({
        intentIds: Array.from({ length: 65 }, (_, index) => `intent-${index}`),
      }).success,
    ).toBe(false);
  });
});

describe("P8 wave I-b —— dispatch 数据半（typed 拒绝 / 聚合空集 / 三码门）", () => {
  function dispatchWith(seam?: PayswapControlSurfaceReader) {
    return createPayswapBrokerDispatch({
      liveStateReader: () => OPTED_IN,
      ...(seam === undefined ? {} : { controlSurfaceReader: seam }),
    });
  }

  it("B5 聚合空集 = not_connected（无 durable intent 即无投影 —— 空 view 不是数据）", async () => {
    const seamCalls: unknown[] = [];
    const dispatch = dispatchWith(async (input, context) => {
      seamCalls.push({ input, context });
      return {
        kind: "surface",
        view: { ...SURFACE_VIEW, items: [] },
      };
    });
    const outcome = await dispatch.resolveRequest(request({}));
    expect(outcome.kind).toBe("dispatched");
    if (outcome.kind !== "dispatched") return;
    const data = outcome.body.data as { kind: string; refusal?: { code: string } };
    expect(data.kind).toBe("refused");
    expect(data.refusal?.code).toBe("not_connected");
    // context 透传（§8 已解析 hint + workspaceKey 解析 outcome）。
    expect(seamCalls).toEqual([
      { input: {}, context: { sessionId: "sess-cs", workspaceKey: "ws-cs" } },
    ]);
  });

  it("B6 显式 intentIds 空集照答 wire（诚实收窄结果 —— 不塌缩成 not_connected）；聚合非空照答 { kind:'control_surface', view }", async () => {
    const dispatch = dispatchWith(async () => ({ kind: "surface", view: { ...SURFACE_VIEW, items: [] } }));
    const explicit = await dispatch.resolveRequest(request({ intentIds: ["intent-unknown"] }));
    expect(explicit.kind).toBe("dispatched");
    if (explicit.kind !== "dispatched") return;
    const explicitData = explicit.body.data as { kind: string; view?: { items: unknown[] } };
    expect(explicitData.kind).toBe("control_surface");
    expect(explicitData.view?.items).toEqual([]);

    const aggregate = await dispatch.resolveRequest(request({}));
    const aggregateWithItem = createPayswapBrokerDispatch({
      liveStateReader: () => OPTED_IN,
      controlSurfaceReader: async () => ({ kind: "surface", view: SURFACE_VIEW }),
    });
    void aggregate;
    const outcome = await aggregateWithItem.resolveRequest(request({}));
    if (outcome.kind !== "dispatched") throw new Error("aggregate must dispatch");
    const data = outcome.body.data as { kind: string; view?: unknown };
    expect(data.kind).toBe("control_surface");
    expect(data.view).toEqual(SURFACE_VIEW);
  });

  it("B7 typed 拒绝码闭集：门三门原词透传 + overflow（message 单一事实源；永不 reader_error 塌缩）", async () => {
    for (const code of [
      "protected_data_never_opted_in",
      "protected_data_opted_out",
      "protected_data_revoked",
      "control_surface_scope_overflow",
    ] as const) {
      const dispatch = dispatchWith(async () => ({ kind: "refused", code }));
      const outcome = await dispatch.resolveRequest(request({}));
      expect(outcome.kind).toBe("dispatched");
      if (outcome.kind !== "dispatched") return;
      const data = outcome.body.data as { kind: string; refusal?: { code: string; message: string } };
      expect(data.kind).toBe("refused");
      expect(data.refusal?.code).toBe(code);
      expect(data.refusal?.message.length).toBeGreaterThan(0);
    }
  });

  it("B8 三码门先行：financial_mode_disabled / not_opted_in 永不触 seam（数据永不绕过 opt-in 门）", async () => {
    let seamCalls = 0;
    const seam: PayswapControlSurfaceReader = async () => {
      seamCalls += 1;
      return { kind: "surface", view: SURFACE_VIEW };
    };
    const notOptedIn = createPayswapBrokerDispatch({
      liveStateReader: () => NOT_OPTED_IN,
      controlSurfaceReader: seam,
    });
    const outcome = await notOptedIn.resolveRequest(request({}));
    expect(outcome.kind).toBe("dispatched");
    if (outcome.kind !== "dispatched") return;
    const data = outcome.body.data as { refusal?: { code: string } };
    expect(data.refusal?.code).toBe("not_opted_in");
    const disabled = createPayswapBrokerDispatch({
      liveStateReader: () => ({ pluginEnabled: false, financialWorkspace: true }),
      controlSurfaceReader: seam,
    });
    const disabledOutcome = await disabled.resolveRequest(request({}), {
      instanceBinding: "disabled_revocation",
    });
    expect(disabledOutcome.kind).toBe("dispatched");
    if (disabledOutcome.kind !== "dispatched") return;
    const disabledData = disabledOutcome.body.data as { refusal?: { code: string } };
    expect(disabledData.refusal?.code).toBe("financial_mode_disabled");
    expect(seamCalls).toBe(0);
  });

  it("B9 seam 缺席 / workspaceKey 缺席 → 三码终态拒绝（not_connected，诚实 fail-closed）", async () => {
    const noSeam = createPayswapBrokerDispatch({ liveStateReader: () => OPTED_IN });
    const outcome = await noSeam.resolveRequest(request({}));
    expect(outcome.kind).toBe("dispatched");
    if (outcome.kind !== "dispatched") return;
    expect((outcome.body.data as { refusal?: { code: string } }).refusal?.code).toBe("not_connected");
    const noScope = dispatchWith(async () => ({ kind: "surface", view: SURFACE_VIEW }));
    const noScopeOutcome = await noScope.resolveRequest(request({}, { workspaceKey: undefined }));
    expect(noScopeOutcome.kind).toBe("dispatched");
    if (noScopeOutcome.kind !== "dispatched") return;
    expect((noScopeOutcome.body.data as { refusal?: { code: string } }).refusal?.code).toBe(
      "not_connected",
    );
  });

  it("B10 seam 抛错 → internal_error（无细节外泄）；seam 畸形 view → internal_error（值本体永不外泄）", async () => {
    const throwing = dispatchWith(async () => {
      throw new Error("projection refused with internal detail");
    });
    const outcome = await throwing.resolveRequest(request({}));
    expect(outcome.kind).toBe("refused");
    if (outcome.kind !== "refused") return;
    expect(outcome.code).toBe("internal_error");
    const malformed = dispatchWith(async () => ({
      kind: "surface",
      // 伪 view：displayState 出闭集 → strict schema 拒 → internal_error。
      view: { ...SURFACE_VIEW, items: [{ ...SURFACE_VIEW.items[0], displayState: "weird" }] },
    }) as PayswapControlSurfaceReadOutcome);
    const malformedOutcome = await malformed.resolveRequest(request({}));
    expect(malformedOutcome.kind).toBe("refused");
    if (malformedOutcome.kind !== "refused") return;
    expect(malformedOutcome.code).toBe("internal_error");
  });
});
