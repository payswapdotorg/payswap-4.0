/**
 * PaySwap P8 — Authenticated loopback bridge client for New Task chain tools.
 *
 * Wired in payswap-plugin/src/main.ts ONLY when PAYSWAP_ENABLE_CONTRACT_ADAPTER_UI=1
 * and the desktop host supplies PAYSWAP_CHAIN_TOOLS_BRIDGE_URL (127.0.0.1 loopback)
 * plus PAYSWAP_CHAIN_TOOLS_BRIDGE_TOKEN.
 */

import {
  PAYSWAP_CONTRACT_ADAPTER_UI_ENV,
  type PayswapChainTaskToolRequest,
  type PayswapChainTaskToolResponse,
} from "@zcode/shared/payswap";
import type { PayswapChainTaskToolHandler } from "./chainTools.ts";

export const PAYSWAP_CHAIN_TOOLS_BRIDGE_URL_ENV = "PAYSWAP_CHAIN_TOOLS_BRIDGE_URL" as const;
export const PAYSWAP_CHAIN_TOOLS_BRIDGE_TOKEN_ENV = "PAYSWAP_CHAIN_TOOLS_BRIDGE_TOKEN" as const;

function parseLoopbackBridgeUrl(raw: string | undefined): string | null {
  if (!raw || !raw.trim()) return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "http:") return null;
    if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "[::1]") return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export function createChainToolHandlerFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = globalThis.fetch,
): PayswapChainTaskToolHandler | undefined {
  if (env[PAYSWAP_CONTRACT_ADAPTER_UI_ENV] !== "1") {
    return undefined;
  }
  const url = parseLoopbackBridgeUrl(env[PAYSWAP_CHAIN_TOOLS_BRIDGE_URL_ENV]);
  const token = env[PAYSWAP_CHAIN_TOOLS_BRIDGE_TOKEN_ENV]?.trim() ?? "";
  if (!url || token.length < 16) {
    return undefined;
  }
  return async (request: PayswapChainTaskToolRequest): Promise<PayswapChainTaskToolResponse> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30_000);
    try {
      const res = await fetchImpl(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(request),
        signal: controller.signal,
      });
      if (!res.ok) {
        return {
          ok: false,
          tool: request.tool,
          code: "bridge_http_error",
          message: `Chain tools bridge returned HTTP ${res.status}.`,
        };
      }
      return (await res.json()) as PayswapChainTaskToolResponse;
    } catch (err) {
      return {
        ok: false,
        tool: request.tool,
        code: "bridge_unreachable",
        message: err instanceof Error ? err.message : "Chain tools bridge request failed.",
      };
    } finally {
      clearTimeout(timer);
    }
  };
}
