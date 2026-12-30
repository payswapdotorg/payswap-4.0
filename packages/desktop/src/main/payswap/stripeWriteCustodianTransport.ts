/**
 * J-MVP-2（Fix B）—— Stripe 写面的托管路由 transport（desktop main 装配面）。
 *
 * 缺陷根因（trace GAP 1/5）：生产写适配层的 `resolveCredential` 走 legacy 凭据读
 * （`createCredentialService().load(...)`）—— 在 Windows 的 custodian-required 模式下
 * 该文件从未持有密钥（connect 走 `custodianBridge.push`），而且新装配的凭据服务既无
 * `ZCODE_PAYSWAP_PSP_KEY` 也无 `ZCODE_CREDENTIAL_SECRET`，load 在触盘前 fail-closed
 * 抛出 —— 真实写腿在派发瞬间必死（结局 unknown）。同时适配层缺省 transport =
 * desktop main 的 `globalThis.fetch`，凭据材料物化进 main 内存 —— 违反 ADR-P2-3
 * 「main 全程不持明文」。
 *
 * 修复法则（normative）：
 * 1. **凭据永不物化**：适配层收到的 `resolveCredential` 产物 = 托管标记占位符
 *    （`sk_test_`/`sk_live_` 前缀 + `CUSTODIAN_SECRET_MARKER` + 槽后缀 —— 与
 *    runtime.ts 的 custodian 凭据端口同一编码法则）。真实 Bearer 只在 SYSTEM
 *    服务内按槽补；本 transport 只转发槽名（非秘密）。
 * 2. **标记路由（读面与 PayPal 读面同一模式 —— runtime.ts apiClient 包装同源）**：
 *    Authorization 头携带标记的请求按方法分派 —— POST → `bridge.stripePost`
 *    （服务端 URL 闭集 + Idempotency-Key/Stripe-Account 形状校验）；GET →
 *    `bridge.get`（服务端路径闭集）。无标记 = 构造错误（托管 transport 收到了
 *    非托管凭据）→ typed 抛出（绝不静默 fetch 明文凭据）。
 * 3. **应答重铸**：托管代理应答 {status, body} → `new Response(body, {status})`
 *    （runtime.ts 同款 —— 适配层只消费 status/json，形状契约不变）。status 0 =
 *    传输面失败 → 502（适配层映射 unknown —— 可能已生效的 POST 绝不报 failed）。
 * 4. **幂等键/账户头只进头**：`Idempotency-Key` / `Stripe-Account` 从请求头原样
 *    提取（适配层已构造），服务端形状校验后只进对应 HTTP 头 —— 不落日志、不落
 *    blob、不投影。
 */

import type { ApiClient, ApiRequestInit } from "@zcode/shared";
import { CUSTODIAN_SECRET_MARKER, type PayswapCustodianBridge } from "@zcode/services/node";

/** Authorization 头读取（HeadersInit 三形态；缺省 ""—— runtime.ts 同款）。 */
function readHeader(init: ApiRequestInit | undefined, name: string): string {
  const headers = init?.headers;
  if (headers === undefined) return "";
  const lower = name.toLowerCase();
  if (typeof Headers !== "undefined" && headers instanceof Headers) {
    return headers.get(name) ?? "";
  }
  if (Array.isArray(headers)) {
    for (const [key, value] of headers) {
      if (key.toLowerCase() === lower) return value;
    }
    return "";
  }
  const record = headers as Record<string, string>;
  for (const [key, value] of Object.entries(record)) {
    if (key.toLowerCase() === lower) return value;
  }
  return "";
}

/** 标记占位符的槽解析（runtime.ts 同款：标记后可选 ":<存储键>" 后缀）。 */
function slotFromMarkerAuthorization(authorization: string): string | null {
  const markerIndex = authorization.indexOf(CUSTODIAN_SECRET_MARKER);
  if (markerIndex < 0) return null;
  return authorization
    .slice(markerIndex + CUSTODIAN_SECRET_MARKER.length)
    .replace(/^:/, "");
}

export interface PayswapStripeWriteCustodianTransportInput {
  readonly bridge: Pick<PayswapCustodianBridge, "get" | "stripePost">;
}

/** 托管路由的 ApiClient（注入 createStripeWriteAdapter 的 apiClient 缝）。 */
export function createStripeWriteCustodianApiClient(
  input: PayswapStripeWriteCustodianTransportInput,
): ApiClient {
  return {
    async request(requestedInput: string | URL, requestInit?: ApiRequestInit): Promise<Response> {
      const url = typeof requestedInput === "string" ? requestedInput : requestedInput.toString();
      const authorization = readHeader(requestInit, "Authorization");
      const slot = slotFromMarkerAuthorization(authorization);
      if (slot === null || slot.length === 0) {
        // 法则 2：托管 transport 只接受标记占位凭据 —— 无标记 = 装配错误
        //（真实凭据绝不允许从本面流经 fetch）。typed 抛出（适配层 catch → unknown）。
        throw new Error(
          "stripe write custodian transport received a request without the custodian-managed credential marker",
        );
      }
      const parsed = new URL(url);
      const account = readHeader(requestInit, "Stripe-Account") || null;
      const method = (requestInit?.method ?? "GET").toUpperCase();
      if (method === "POST") {
        const bridge = input.bridge;
        if (typeof bridge.stripePost !== "function") {
          throw new Error(
            "the custodian bridge does not provide the stripe write face (stripePost)",
          );
        }
        const reply = await bridge.stripePost({
          path: parsed.pathname,
          slot,
          account,
          idempotencyKey: readHeader(requestInit, "Idempotency-Key"),
          body: typeof requestInit?.body === "string" ? requestInit.body : "",
        });
        return new Response(reply.body, {
          status: reply.status === 0 ? 502 : reply.status,
        });
      }
      const reply = await input.bridge.get(
        parsed.pathname + parsed.search,
        slot,
        parsed.host,
        account ?? undefined,
      );
      return new Response(reply.body, {
        status: reply.status === 0 ? 502 : reply.status,
      });
    },
  };
}
