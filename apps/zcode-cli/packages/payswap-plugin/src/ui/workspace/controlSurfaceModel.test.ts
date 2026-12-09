/**
 * PaySwap P8 wave I-b —— 控制面面板视图模型电池（plugin CONTRACT「P8 wave I-b」）。
 *
 * 被测法则（normative）：
 * - M1 成功臂逐字：十一态闭集全部可呈现（displayState 原词 + 九域 basis 的机器可读
 *   属性 + 本地化文本）；schemaVersion / generatedAt / item 顺序不上色、不重排。
 * - M2 protected-data 三码拒绝：整面拒绝态、零 item（渲染里不存在任何
 *   data-payswap-intent-id）。
 * - M3 业务拒绝 + 溢出码同样 typed 呈现；`not_connected` 文案诚实覆盖「无已连接
 *   账户」与「无已声明意图」两种真实成因。
 * - M4 畸形 wire（未知根键 / 缺 basis 域 / 旧附加臂信封）→ 整面「无法读取」，
 *   零部分渲染。
 * - M5 一切文本 HTML 转义（intentId / kind 属模型可控字符串）。
 * - M6 对账结局逐字：reconciled 区分 settled / failed；submitted 无对账证据时呈现
 *   「未报告」—— 永不呈现为已结算；consent-refused 与 indeterminate 各自可判别。
 * - M7 bridge_failure → typed unavailable；M8 空 item = 诚实空面（显式收窄）。
 * - M9 非 JSON / 无文本 / 工具错误 → typed malformed / tool_error。
 * - M10 拒绝码闭集外 = 畸形（fail-closed，永不把未知码当已知拒绝呈现）。
 */

import { describe, expect, it } from "vitest";
import {
  controlSurfaceViewFromEnvelopeText,
  controlSurfaceViewFromToolResult,
  renderControlSurfacePanel,
  type ControlSurfacePanelView,
} from "./controlSurfaceModel.js";

const NOW = "2026-12-09T12:00:00.000Z";
const WORKSPACE_ID = "workspace-e2e";

const DISPLAY_STATES = [
  "candidate-route",
  "evidence-backed",
  "offer-outstanding",
  "consent-outstanding",
  "authorized",
  "execution-not-provisioned",
  "submitted",
  "read-back-pending",
  "reconciled",
  "indeterminate",
  "consent-refused",
] as const;

function basis(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    routePresent: true,
    recipientVerified: true,
    grantPresent: false,
    consentOutstanding: false,
    consentRefused: false,
    offerOutstanding: false,
    executionStage: "none",
    reconciliationVerdict: null,
    recipientRefusalCode: null,
    ...overrides,
  };
}

function item(displayState: string, overrides: Record<string, unknown> = {}) {
  return {
    intentId: `intent-${displayState}`,
    kind: "send",
    displayState,
    basis: basis(),
    ...overrides,
  };
}

function surface(items: unknown[]): string {
  return JSON.stringify({
    kind: "control_surface",
    view: {
      schemaVersion: 1,
      generatedAt: NOW,
      workspaceId: WORKSPACE_ID,
      items,
    },
  });
}

function envelope(text: string): unknown {
  return { content: [{ type: "text", text }] };
}

function expectRefusal(view: ControlSurfacePanelView, code: string): string {
  expect(view).toMatchObject({ state: "refused", code });
  const html = renderControlSurfacePanel(view, "en");
  expect(html).toContain(`data-payswap-refusal="${code}"`);
  expect(html).not.toContain("data-payswap-intent-id");
  return html;
}

describe("P8 wave I-b control-surface view model", () => {
  it("M1: the success arm renders all eleven states verbatim with their nine-domain basis", () => {
    const view = controlSurfaceViewFromEnvelopeText(surface(DISPLAY_STATES.map((state) => item(state))));
    expect(view).toMatchObject({ state: "control-surface", schemaVersion: 1, generatedAt: NOW });
    if (view.state !== "control-surface") return;
    expect(view.items.map((entry) => entry.displayState)).toEqual([...DISPLAY_STATES]);
    const html = renderControlSurfacePanel(view, "en");
    for (const state of DISPLAY_STATES) {
      expect(html).toContain(`data-payswap-display-state="${state}"`);
    }
    expect(html).toContain('data-payswap-items="11"');
    // 九域 basis：九个机器属性逐域在场（拒绝域缺席 = none，永不推断）。
    expect(html).toContain('data-payswap-route="present"');
    expect(html).toContain('data-payswap-recipient="verified"');
    expect(html).toContain('data-payswap-grant="absent"');
    expect(html).toContain('data-payswap-consent="not-outstanding"');
    expect(html).toContain('data-payswap-consent-refused="false"');
    expect(html).toContain('data-payswap-offer="not-outstanding"');
    expect(html).toContain('data-payswap-execution="none"');
    expect(html).toContain('data-payswap-reconciliation="none"');
    expect(html).toContain('data-payswap-recipient-refusal="none"');
    expect(html).toContain(NOW);
    expect(html).not.toContain(WORKSPACE_ID);
  });

  it("M2: each protected-data refusal replaces the whole view with zero items", () => {
    for (const code of [
      "protected_data_never_opted_in",
      "protected_data_opted_out",
      "protected_data_revoked",
    ]) {
      const view = controlSurfaceViewFromToolResult(
        envelope(JSON.stringify({ kind: "refused", refusal: { code, message: `no ${code}` } })),
      );
      expectRefusal(view, code);
    }
  });

  it("M3: business refusals and scope overflow are typed; not_connected covers both real causes", () => {
    for (const code of ["not_opted_in", "not_connected", "financial_mode_disabled"]) {
      const view = controlSurfaceViewFromEnvelopeText(
        JSON.stringify({ kind: "refused", refusal: { code, message: `typed ${code}` } }),
      );
      expectRefusal(view, code);
    }
    const overflow = controlSurfaceViewFromEnvelopeText(
      JSON.stringify({
        kind: "refused",
        refusal: { code: "control_surface_scope_overflow", message: "too many intents" },
      }),
    );
    expectRefusal(overflow, "control_surface_scope_overflow");
    // 聚合空集在 broker 映射为 not_connected —— 面板文案必须同时诚实覆盖
    // 「无已连接账户」与「无已声明意图」，永不谎称只差账户。
    const notConnected = controlSurfaceViewFromEnvelopeText(
      JSON.stringify({ kind: "refused", refusal: { code: "not_connected", message: "typed" } }),
    );
    const html = renderControlSurfacePanel(notConnected, "en");
    expect(html.toLowerCase()).toContain("declared intent");
    expect(html.toLowerCase()).toContain("account");
  });

  it("M4: a malformed wire is one unavailable panel — no partial items", () => {
    const extraRootKey = controlSurfaceViewFromEnvelopeText(
      JSON.stringify({
        kind: "control_surface",
        view: {
          schemaVersion: 1,
          generatedAt: NOW,
          workspaceId: WORKSPACE_ID,
          items: [item("authorized")],
          principalId: "leak",
        },
      }),
    );
    expect(extraRootKey).toMatchObject({ state: "unavailable", reason: "malformed" });
    expect(renderControlSurfacePanel(extraRootKey, "en")).not.toContain("data-payswap-intent-id");

    const missingBasis = controlSurfaceViewFromEnvelopeText(
      JSON.stringify({
        kind: "control_surface",
        view: {
          schemaVersion: 1,
          generatedAt: NOW,
          workspaceId: WORKSPACE_ID,
          items: [{ intentId: "intent-1", kind: "send", displayState: "authorized" }],
        },
      }),
    );
    expect(missingBasis).toMatchObject({ state: "unavailable", reason: "malformed" });
    expect(renderControlSurfacePanel(missingBasis, "en")).not.toContain("data-payswap-intent-id");

    // 旧附加臂设计（payswap_get_account_overview 的 controlSurface 键）永不被本视图接受。
    const legacyArm = controlSurfaceViewFromEnvelopeText(
      JSON.stringify({
        kind: "control-surface",
        schemaVersion: 1,
        generatedAt: NOW,
        items: [item("authorized")],
      }),
    );
    expect(legacyArm).toMatchObject({ state: "unavailable", reason: "malformed" });
  });

  it("M5: model-controlled strings are HTML-escaped everywhere", () => {
    const hostile = '<img src=x onerror="alert(1)">';
    const view = controlSurfaceViewFromEnvelopeText(
      surface([item("authorized", { intentId: hostile, kind: hostile })]),
    );
    const html = renderControlSurfacePanel(view);
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img");
    expect(html).toContain("&quot;");
  });

  it("M6: reconciled distinguishes settled from failed; submitted never claims settlement", () => {
    const settled = controlSurfaceViewFromEnvelopeText(
      surface([
        item("reconciled", {
          basis: basis({
            executionStage: "reconciled",
            reconciliationVerdict: "settled",
          }),
        }),
      ]),
    );
    const settledHtml = renderControlSurfacePanel(settled, "en");
    expect(settledHtml).toContain('data-payswap-reconciliation="settled"');
    expect(settledHtml).toContain("settled");

    const failed = controlSurfaceViewFromEnvelopeText(
      surface([
        item("reconciled", {
          basis: basis({
            executionStage: "reconciled",
            reconciliationVerdict: "failed",
          }),
        }),
      ]),
    );
    const failedHtml = renderControlSurfacePanel(failed, "en");
    expect(failedHtml).toContain('data-payswap-reconciliation="failed"');
    expect(failedHtml).toContain("failed");

    const submitted = controlSurfaceViewFromEnvelopeText(
      surface([
        item("submitted", {
          basis: basis({ executionStage: "submitted" }),
        }),
      ]),
    );
    const submittedHtml = renderControlSurfacePanel(submitted, "en");
    expect(submittedHtml).toContain('data-payswap-display-state="submitted"');
    expect(submittedHtml).toContain('data-payswap-reconciliation="none"');
    expect(submittedHtml).not.toContain('data-payswap-reconciliation="settled"');
    expect(submittedHtml).not.toContain('data-payswap-reconciliation="failed"');

    const indeterminate = controlSurfaceViewFromEnvelopeText(
      surface([
        item("indeterminate", {
          basis: basis({
            executionStage: "indeterminate",
          }),
        }),
      ]),
    );
    expect(renderControlSurfacePanel(indeterminate, "en")).toContain(
      'data-payswap-display-state="indeterminate"',
    );

    const consentRefused = controlSurfaceViewFromEnvelopeText(
      surface([
        item("consent-refused", {
          basis: basis({
            consentRefused: true,
            recipientVerified: false,
            recipientRefusalCode: "recipient_unverified",
          }),
        }),
      ]),
    );
    const consentRefusedHtml = renderControlSurfacePanel(consentRefused, "en");
    expect(consentRefusedHtml).toContain('data-payswap-display-state="consent-refused"');
    expect(consentRefusedHtml).toContain('data-payswap-consent="refused"');
    expect(consentRefusedHtml).toContain('data-payswap-consent-refused="true"');
    expect(consentRefusedHtml).toContain('data-payswap-recipient-refusal="recipient_unverified"');
    expect(consentRefusedHtml).toContain("Consent refused");
    expect(consentRefusedHtml.toLowerCase()).not.toContain("data-payswap-display-state=\"authorized\"");
  });

  it("M7: a bridge failure is typed unavailable — never a fabricated surface", () => {
    const view = controlSurfaceViewFromEnvelopeText(
      JSON.stringify({
        kind: "bridge_failure",
        failure: { code: "broker_unavailable", message: "no broker", retryable: true },
      }),
    );
    expect(view).toMatchObject({ state: "unavailable", reason: "bridge_failure" });
    const html = renderControlSurfacePanel(view, "en");
    expect(html).toContain('data-payswap-state="unavailable"');
    expect(html).not.toContain("data-payswap-intent-id");
  });

  it("M8: an empty item list is an honest empty surface, not a refusal", () => {
    const view = controlSurfaceViewFromEnvelopeText(surface([]));
    expect(view).toMatchObject({ state: "control-surface", items: [] });
    const html = renderControlSurfacePanel(view, "en");
    expect(html).toContain('data-payswap-items="0"');
    expect(html).toContain("No declared intents");
    expect(html).not.toContain("data-payswap-refusal");
  });

  it("M9: a non-JSON or non-object tool answer is typed malformed", () => {
    expect(controlSurfaceViewFromEnvelopeText("not json")).toMatchObject({
      state: "unavailable",
      reason: "malformed",
    });
    expect(controlSurfaceViewFromToolResult({ content: [] })).toMatchObject({
      state: "unavailable",
      reason: "malformed",
    });
    expect(controlSurfaceViewFromToolResult({ isError: true, content: [] })).toMatchObject({
      state: "unavailable",
      reason: "tool_error",
    });
  });

  it("M10: a refusal code outside the closed set is malformed, not a typed refusal", () => {
    const view = controlSurfaceViewFromEnvelopeText(
      JSON.stringify({ kind: "refused", refusal: { code: "made_up_code", message: "x" } }),
    );
    expect(view).toMatchObject({ state: "unavailable", reason: "malformed" });
    expect(renderControlSurfacePanel(view, "en")).not.toContain("data-payswap-refusal");
  });
});
