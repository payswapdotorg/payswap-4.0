import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import {
  isValidPayswapChainToolsBridgeCredentials,
  PAYSWAP_CHAIN_TOOLS_BRIDGE_TOKEN_ENV_KEY,
  PAYSWAP_CHAIN_TOOLS_BRIDGE_URL_ENV_KEY,
} from "@zcode/shared/payswap";
import {
  buildZCodeToolEnvPassthroughEnv,
  readCapturedPayswapChainToolsBridgeCredentials,
  resetCapturedPayswapChainToolsBridgeCredentialsForTest,
  sanitizeZCodeRuntimeEnv,
  sanitizeZCodeRuntimeEnvInPlace,
} from "@zcode/shared/runtime-env";
import { resolvePayswapChainToolsBridgeForwardEnv } from "#src/zcode-agent/zcodeAgentProcessManager.js";

// Temporarily make the test's process.env the environment of the simulated host or agent.
function sanitizeProcessCopy(env: Record<string, string | undefined>): void {
  for (const key of [PAYSWAP_CHAIN_TOOLS_BRIDGE_URL_ENV_KEY, PAYSWAP_CHAIN_TOOLS_BRIDGE_TOKEN_ENV_KEY]) {
    if (env[key] !== undefined) process.env[key] = env[key];
  }
  sanitizeZCodeRuntimeEnvInPlace(process.env);
  sanitizeZCodeRuntimeEnvInPlace(env);
}

describe("PaySwap P8 N1 + N6 — bridge token validation & multi-hop credential forwarding", () => {
  afterEach(() => {
    resetCapturedPayswapChainToolsBridgeCredentialsForTest();
  });

  it("N6: accepts real generated base64url tokens containing 's' and rejects whitespace", () => {
    const tokenWithS = `s${randomBytes(32).toString("base64url")}`;
    expect(tokenWithS).toContain("s");
    expect(
      isValidPayswapChainToolsBridgeCredentials({
        url: "http://127.0.0.1:49152/v1/chain-tool",
        token: tokenWithS,
      }),
    ).toBe(true);

    expect(
      isValidPayswapChainToolsBridgeCredentials({
        url: "http://127.0.0.1:49152/v1/chain-tool",
        token: `${tokenWithS.slice(0, 16)} ${tokenWithS.slice(16)}`,
      }),
    ).toBe(false);
    expect(
      isValidPayswapChainToolsBridgeCredentials({
        url: "http://127.0.0.1:49152/v1/chain-tool",
        token: `${tokenWithS.slice(0, 16)}\t${tokenWithS.slice(16)}`,
      }),
    ).toBe(false);
  });

  it("N1: forwards bridge credentials across host sanitize -> agent spawn -> agent CLI sanitize while keeping model shell children isolated", () => {
    const url = "http://127.0.0.1:51234/v1/chain-tool";
    const token = `s${randomBytes(32).toString("base64url")}`;

    // Hop 1: Host starts with bridge credentials in env and runs sanitizeZCodeRuntimeEnvInPlace
    const hostEnv: Record<string, string | undefined> = {
      PATH: "/usr/bin",
      [PAYSWAP_CHAIN_TOOLS_BRIDGE_URL_ENV_KEY]: url,
      [PAYSWAP_CHAIN_TOOLS_BRIDGE_TOKEN_ENV_KEY]: token,
    };
    sanitizeProcessCopy(hostEnv);
    expect(hostEnv[PAYSWAP_CHAIN_TOOLS_BRIDGE_URL_ENV_KEY]).toBeUndefined();
    expect(hostEnv[PAYSWAP_CHAIN_TOOLS_BRIDGE_TOKEN_ENV_KEY]).toBeUndefined();
    expect(readCapturedPayswapChainToolsBridgeCredentials()).toEqual({ url, token });

    // Hop 2: Host builds agent child spawn env using resolvePayswapChainToolsBridgeForwardEnv
    const agentSpawnEnv: Record<string, string | undefined> = {
      ...sanitizeZCodeRuntimeEnv(hostEnv),
      ...resolvePayswapChainToolsBridgeForwardEnv(hostEnv),
    };
    expect(agentSpawnEnv[PAYSWAP_CHAIN_TOOLS_BRIDGE_URL_ENV_KEY]).toBe(url);
    expect(agentSpawnEnv[PAYSWAP_CHAIN_TOOLS_BRIDGE_TOKEN_ENV_KEY]).toBe(token);

    // Negative isolation: model shell child env NEVER receives bridge credentials
    const modelShellChildEnv = {
      ...sanitizeZCodeRuntimeEnv(hostEnv),
      ...buildZCodeToolEnvPassthroughEnv(hostEnv),
    };
    expect(modelShellChildEnv[PAYSWAP_CHAIN_TOOLS_BRIDGE_URL_ENV_KEY]).toBeUndefined();
    expect(modelShellChildEnv[PAYSWAP_CHAIN_TOOLS_BRIDGE_TOKEN_ENV_KEY]).toBeUndefined();

    // Hop 3: Simulate fresh agent CLI process receiving agentSpawnEnv and running sanitizeZCodeRuntimeEnvInPlace
    resetCapturedPayswapChainToolsBridgeCredentialsForTest();
    sanitizeProcessCopy(agentSpawnEnv);
    // Stripped from agent process.env so Bash/tool children spawned by agent cannot see them
    expect(agentSpawnEnv[PAYSWAP_CHAIN_TOOLS_BRIDGE_URL_ENV_KEY]).toBeUndefined();
    expect(agentSpawnEnv[PAYSWAP_CHAIN_TOOLS_BRIDGE_TOKEN_ENV_KEY]).toBeUndefined();
    // Captured in-process for coordinator -> trusted PaySwap plugin injection
    expect(readCapturedPayswapChainToolsBridgeCredentials()).toEqual({ url, token });

    // Model shell child spawned inside agent ALSO never sees bridge credentials
    const agentShellChildEnv = {
      ...sanitizeZCodeRuntimeEnv(agentSpawnEnv),
      ...buildZCodeToolEnvPassthroughEnv(agentSpawnEnv),
    };
    expect(agentShellChildEnv[PAYSWAP_CHAIN_TOOLS_BRIDGE_URL_ENV_KEY]).toBeUndefined();
    expect(agentShellChildEnv[PAYSWAP_CHAIN_TOOLS_BRIDGE_TOKEN_ENV_KEY]).toBeUndefined();
  });
});
