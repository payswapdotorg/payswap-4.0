/**
 * PaySwap P8 — Authenticated loopback bridge server exposing chainRuntime.dispatchTool
 * to the payswap-plugin MCP child process ONLY when PAYSWAP_ENABLE_CONTRACT_ADAPTER_UI=1.
 *
 * Binds strictly to 127.0.0.1:0 with an ephemeral per-launch 256-bit bearer token
 * verified via timingSafeEqual. Never started while the feature flag is off.
 */

import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { PayswapChainTaskToolRequest } from "@zcode/shared/payswap";
import type { PayswapDesktopChainRuntime } from "./chainRuntimeWiring.js";

export interface PayswapChainToolsBridgeHandle {
  readonly url: string;
  readonly token: string;
  close(): Promise<void>;
}

const MAX_BODY_BYTES = 128 * 1024;

function tokenMatches(header: string | undefined, expected: Buffer): boolean {
  if (!header || !header.startsWith("Bearer ")) return false;
  const provided = Buffer.from(header.slice("Bearer ".length).trim(), "utf8");
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error("request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

export async function startPayswapChainToolsBridgeServer(
  chainRuntime: Pick<PayswapDesktopChainRuntime, "dispatchTool">,
): Promise<PayswapChainToolsBridgeHandle> {
  const token = randomBytes(32).toString("hex");
  const tokenBuf = Buffer.from(token, "utf8");

  const server: Server = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/v1/chain-tool") {
      sendJson(res, 404, { ok: false, code: "not_found", message: "Not found" });
      return;
    }
    if (!tokenMatches(req.headers.authorization, tokenBuf)) {
      sendJson(res, 401, { ok: false, code: "unauthorized", message: "Unauthorized" });
      return;
    }
    let parsed: unknown;
    try {
      parsed = await readJsonBody(req);
    } catch {
      sendJson(res, 400, { ok: false, code: "invalid_json", message: "Invalid JSON payload" });
      return;
    }
    if (typeof parsed !== "object" || parsed === null || typeof (parsed as { tool?: unknown }).tool !== "string") {
      sendJson(res, 400, { ok: false, code: "invalid_request", message: "Missing tool field" });
      return;
    }
    try {
      const response = await chainRuntime.dispatchTool(parsed as PayswapChainTaskToolRequest);
      sendJson(res, 200, response);
    } catch (err) {
      sendJson(res, 500, {
        ok: false,
        code: "internal_error",
        message: err instanceof Error ? err.message : "Chain tool dispatch failed",
      });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    server.close();
    throw new Error("Failed to resolve loopback address for chain tools bridge");
  }
  const url = `http://127.0.0.1:${addr.port}/v1/chain-tool`;
  return {
    url,
    token,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}
