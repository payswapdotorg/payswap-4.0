/**
 * PaySwap P8 wave A3 —— 工作区面板视图模型电池（plugin CONTRACT「P8 wave A3」法则）。
 *
 * 被测法则（纯视图模型，无 DOM）：
 * - M1 最后一跳法则：回答先过 shared strict 法则（同一份 schema）—— 畸形 → 整面板
 *   unavailable/malformed，零行、零部分渲染（未知键 / 行判别式外结局 / 缺键 / 非 JSON）。
 * - M2 三码业务拒绝照实呈现：恰 typed 回答 → refused 态（code 透传）；状态文案永不进
 *   静态 HTML。
 * - M3 呈现法则：金额逐字（minor-unit + 原币种，无算术、无换算、无合计）；refused /
 *   unavailable / auth-failed 类别 = 「未读取」+ typed 码，永不塌缩成零或空；expired /
 *   revoked 行无数据；capability-gap = 能力未知；全文本转义（XSS 注入行不通）。
 * - M4 行是唯一投影单元：多行各渲染各的 —— 无跨连接合并/合计结构（DOM 无 totals 容器）。
 * - M5 展示预算：超限类别只截断展示并标注条数（数据法则不受影响 —— 展示的每一行仍逐字）。
 * - M6 双语：宿主 locale zh → 中文呈现；缺省 en。
 */

import { describe, expect, it } from "vitest";
import {
  WORKSPACE_TOOL_ARGUMENTS,
  WORKSPACE_TOOL_NAME,
  localeFromHostContext,
  renderWorkspacePanel,
  workspaceViewFromEnvelopeText,
  workspaceViewFromToolResult,
} from "./model.js";

const CONNECTION = {
  connectionId: "conn-1",
  providerId: "stripe",
  mode: "test" as const,
  displayName: "Stripe Test",
  status: "connected" as const,
};

function overviewText(rows: unknown[]): string {
  return JSON.stringify({
    kind: "overview",
    connections: [CONNECTION],
    workspace: { schemaVersion: 1, generatedAt: "2026-12-04T12:00:00.000Z", rows },
  });
}

function detailRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    outcome: "detail",
    connection: CONNECTION,
    capability: { kind: "evidence" },
    // 类别结局是 wire 法则的四值判别式：ok 行携带 data —— 裸数据形状会被法则拒绝。
    data: {
      balance: {
        status: "ok",
        data: {
          available: [{ amount: "12050", currency: "USD" }],
          pending: [{ amount: "300", currency: "USD" }],
        },
      },
      payment_objects: {
        status: "ok",
        data: [
          {
            id: "pay_1",
            amount: "5000",
            currency: "USD",
            status: "succeeded",
            created: 1_700_000_000,
            description: "Invoice #1",
          },
        ],
      },
      customers: { status: "ok", data: [{ id: "cus_1", created: 1_700_000_000, description: null }] },
      disputes: { status: "ok", data: [] },
    },
    ...overrides,
  };
}

describe("P8 wave A3 — workspace panel view model (plugin CONTRACT A3)", () => {
  it("M1: a malformed answer is a typed unavailable state — zero rows, zero partial rendering", () => {
    for (const text of [
      "not json at all",
      JSON.stringify({ kind: "overview", connections: [] }),
      // 行结局判别式外（unknown 不是闭集成员）→ 整面板拒绝。
      overviewText([{ outcome: "unknown", connectionId: "conn-1" }]),
      // workspace 根缺行 / 多余键 → strict 拒绝。
      JSON.stringify({
        kind: "overview",
        connections: [],
        workspace: { schemaVersion: 1, generatedAt: "2026-12-04T12:00:00.000Z" },
      }),
      JSON.stringify({
        kind: "overview",
        connections: [],
        extra: true,
        workspace: { schemaVersion: 1, generatedAt: "2026-12-04T12:00:00.000Z", rows: [] },
      }),
    ]) {
      const view = workspaceViewFromEnvelopeText(text);
      expect(view, text.slice(0, 40)).toMatchObject({ state: "unavailable", reason: "malformed" });
      expect(renderWorkspacePanel(view)).not.toContain("data-payswap-row-outcome");
    }
    // 工具信封面同样：非对象 / 无文本内容 / isError。
    expect(workspaceViewFromToolResult(null)).toMatchObject({ state: "unavailable" });
    expect(workspaceViewFromToolResult({ content: [] })).toMatchObject({
      state: "unavailable",
      reason: "malformed",
    });
    expect(
      workspaceViewFromToolResult({ isError: true, content: [{ type: "text", text: "boom" }] }),
    ).toMatchObject({ state: "unavailable", reason: "tool_error", detail: "boom" });
  });

  it("M2: the three business refusals render exactly as the tool typed them", () => {
    for (const code of ["not_opted_in", "not_connected", "financial_mode_disabled"] as const) {
      const view = workspaceViewFromEnvelopeText(
        JSON.stringify({
          kind: "refused",
          refusal: { code, message: `typed ${code}` },
        }),
      );
      expect(view).toMatchObject({ state: "refused", code, message: `typed ${code}` });
      const html = renderWorkspacePanel(view);
      expect(html).toContain(`data-payswap-refusal="${code}"`);
      expect(html).toContain(`typed ${code}`);
      expect(html).not.toContain("data-payswap-row-outcome");
    }
    // bridge 失败是第三种面：typed unavailable（永不与业务拒绝混淆）。
    const bridge = workspaceViewFromEnvelopeText(
      JSON.stringify({
        kind: "bridge_failure",
        failure: { code: "bridge_unreachable", message: "no broker", retryable: true },
      }),
    );
    expect(bridge).toMatchObject({ state: "unavailable", reason: "bridge_failure" });
    expect(renderWorkspacePanel(bridge)).toContain("bridge_unreachable");
  });

  it("M3: presentation law — verbatim amounts, typed non-reads never collapse to zero, escaped text", () => {
    const view = workspaceViewFromEnvelopeText(overviewText([detailRow()]));
    expect(view.state).toBe("overview");
    if (view.state !== "overview") return;
    const html = renderWorkspacePanel(view, "en");
    // 金额逐字：minor-unit 整数字符串 + 原币种；无换算（12050 不变 120.5）。
    expect(html).toContain('data-amount="12050" data-currency="USD"');
    expect(html).toContain('data-amount="300" data-currency="USD"');
    expect(html).toContain('data-amount="5000" data-currency="USD"');
    expect(html).not.toMatch(/120\.50|30\.00|50\.00/);
    // 空类别照实呈现「provider 未返回条目」—— 不是 0。
    expect(html).toContain('data-payswap-category="disputes" data-payswap-category-status="ok"');
    expect(html).toContain("no entries for this category");
    // 能力证据臂呈现。
    expect(html).toContain("evidence-backed");
    // 单行结构锚点。
    expect(html).toContain('data-payswap-row-outcome="detail"');
    expect(html).toContain('data-payswap-connection-id="conn-1"');
    // XSS：displayName 注入不逃逸（connection 来自法则内 schema 的纯字符串 —— 转义由
    // escapeHtml 承担；这里注入到 refusal 消息与 detail 文本验证同一原语）。
    const hostile = workspaceViewFromEnvelopeText(
      JSON.stringify({
        kind: "refused",
        refusal: { code: "not_connected", message: '<img src=x onerror="alert(1)">' },
      }),
    );
    const hostileHtml = renderWorkspacePanel(hostile);
    expect(hostileHtml).not.toContain("<img");
    expect(hostileHtml).toContain("&lt;img");
  });

  it("M3b: typed non-read rows and categories never render as data", () => {
    const view = workspaceViewFromEnvelopeText(
      overviewText([
        { outcome: "expired", connection: CONNECTION },
        { outcome: "revoked", connection: CONNECTION },
        {
          outcome: "refused",
          connectionId: "conn-2",
          refusal: { code: "read_back_unavailable", message: "provider unreachable" },
        },
        {
          outcome: "failed",
          connectionId: "conn-3",
          code: "workspace_overview_row_failed",
          message: "compose failed",
        },
        detailRow({
          data: {
            balance: {
              status: "ok",
              data: { available: [], pending: [{ amount: "1", currency: "EUR" }] },
            },
            payment_objects: { status: "unavailable", detail: "provider down" },
            customers: {
              status: "refused",
              refusal: { code: "insufficient_permission", message: "403" },
            },
            disputes: { status: "auth-failed", detail: "401" },
          },
        }),
      ]),
    );
    expect(view.state).toBe("overview");
    if (view.state !== "overview") return;
    const html = renderWorkspacePanel(view, "en");
    expect(html).toContain('data-payswap-row-outcome="expired"');
    expect(html).toContain('data-payswap-row-outcome="revoked"');
    expect(html).toContain("has expired");
    expect(html).toContain("was revoked");
    expect(html).toContain('data-payswap-row-outcome="refused"');
    expect(html).toContain("read_back_unavailable");
    expect(html).toContain('data-payswap-row-outcome="failed"');
    expect(html).toContain("workspace_overview_row_failed");
    // 类别 non-read 臂：unavailable / refused / auth-failed 都呈现 typed —— 零数据形状。
    expect(html).toContain('data-payswap-category-status="unavailable"');
    expect(html).toContain('data-payswap-category-status="refused"');
    expect(html).toContain('data-payswap-category-status="auth-failed"');
    expect(html).toContain("insufficient_permission");
    // EUR 逐字（不换算成 USD，不合并进 USD 池）。
    expect(html).toContain('data-amount="1" data-currency="EUR"');
  });

  it("M4: rows are the only projection unit — no totals/conversion container exists", () => {
    const view = workspaceViewFromEnvelopeText(
      overviewText([
        detailRow(),
        detailRow({ connection: { ...CONNECTION, connectionId: "conn-9", displayName: "Nine" } }),
      ]),
    );
    expect(view.state).toBe("overview");
    if (view.state !== "overview") return;
    const html = renderWorkspacePanel(view, "en");
    expect(html).toContain('data-payswap-rows="2"');
    expect(html).toContain('data-payswap-connection-id="conn-1"');
    expect(html).toContain('data-payswap-connection-id="conn-9"');
    // 结构性禁止：无任何合计/换算容器或属性 —— 「无合计」只作为说明文字出现（prose）。
    expect(html).not.toMatch(/class="[^"]*\b(total|sum|combined|converted)\b|data-payswap-(total|sum|converted)/i);
    expect((html.match(/data-amount=/g) ?? []).length).toBeGreaterThan(0);
  });

  it("M5: the category display budget truncates with an explicit count", () => {
    const many = Array.from({ length: 40 }, (_, index) => ({
      id: `cus_${index}`,
      created: 1_700_000_000,
      description: null,
    }));
    const view = workspaceViewFromEnvelopeText(
      overviewText([
        detailRow({
          data: {
            ...((detailRow().data as Record<string, unknown>) ?? {}),
            customers: {
              status: "ok",
              data: many,
            },
          },
        }),
      ]),
    );
    expect(view.state).toBe("overview");
    if (view.state !== "overview") return;
    const html = renderWorkspacePanel(view, "en");
    expect(html).toContain("cus_24");
    expect(html).not.toContain("cus_25");
    expect(html).toContain("15 more not shown");
  });

  it("M6: the host locale drives the language (zh → Chinese, default en)", () => {
    expect(localeFromHostContext(undefined)).toBe("en");
    expect(localeFromHostContext({ locale: "en-US" })).toBe("en");
    expect(localeFromHostContext({ locale: "zh-CN" })).toBe("zh");
    const view = workspaceViewFromEnvelopeText(
      JSON.stringify({ kind: "refused", refusal: { code: "not_connected", message: "no account" } }),
    );
    expect(renderWorkspacePanel(view, "zh")).toContain("尚未连接账户");
    expect(renderWorkspacePanel(view, "en")).toContain("No account connected yet");
    // 页面唯一工具调用常量：workspace 视图、聚合模式、零显式 ID（A2 闭契约原样）。
    expect(WORKSPACE_TOOL_NAME).toBe("payswap_get_account_overview");
    expect(WORKSPACE_TOOL_ARGUMENTS).toEqual({ workspace: {} });
  });
});
