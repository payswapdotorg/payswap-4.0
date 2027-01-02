import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  capturePayswapChainToolsBridgeCredentialsFromEnv,
  clearCapturedPayswapChainToolsBridgeCredentials,
  PAYSWAP_CHAIN_TOOLS_BRIDGE_TOKEN_ENV_KEY as TOKEN,
  PAYSWAP_CHAIN_TOOLS_BRIDGE_URL_ENV_KEY as URL_KEY,
} from "@zcode/shared/payswap";
import {
  capturePayswapChainToolsBridgeCredentialsAtStartup,
  readCapturedPayswapChainToolsBridgeCredentials,
  resetCapturedPayswapChainToolsBridgeCredentialsForTest,
  sanitizeZCodeRuntimeEnv,
  sanitizeZCodeRuntimeEnvInPlace,
} from "@zcode/shared/runtime-env";
import { resolvePayswapChainToolsBridgeForwardEnv } from "#src/zcode-agent/zcodeAgentProcessManager.js";

describe("PaySwap P8 — bridge credentials lifecycle", () => {
  const first = { url: "http://127.0.0.1:41001/v1/chain-tool", token: randomBytes(32).toString("hex") };
  const second = { url: "http://127.0.0.1:41002/v1/chain-tool", token: randomBytes(32).toString("hex") };
  const envOf = (c: typeof first): Record<string, string | undefined> => ({ [URL_KEY]: c.url, [TOKEN]: c.token });
  let saved: Array<string | undefined>;

  function setProcess(c: typeof first | null): void {
    if (c) {
      process.env[URL_KEY] = c.url;
      process.env[TOKEN] = c.token;
    } else {
      delete process.env[URL_KEY];
      delete process.env[TOKEN];
    }
  }

  beforeEach(() => {
    saved = [process.env[URL_KEY], process.env[TOKEN]];
    resetCapturedPayswapChainToolsBridgeCredentialsForTest();
    setProcess(null);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    resetCapturedPayswapChainToolsBridgeCredentialsForTest();
    [URL_KEY, TOKEN].forEach((key, i) => {
      if (saved[i] === undefined) delete process.env[key];
      else process.env[key] = saved[i]!;
    });
    vi.restoreAllMocks();
  });

  it("never captures credentials from an environment other than process.env", () => {
    expect(sanitizeZCodeRuntimeEnv(envOf(first))).toEqual({});
    const other = envOf(second);
    sanitizeZCodeRuntimeEnvInPlace(other);
    expect(other).toEqual({});
    expect(readCapturedPayswapChainToolsBridgeCredentials()).toBeNull();

    setProcess(first);
    capturePayswapChainToolsBridgeCredentialsAtStartup();
    expect(readCapturedPayswapChainToolsBridgeCredentials()).toEqual(first);
  });

  it("captures once at startup and never overwrites the captured credentials", () => {
    setProcess(first);
    capturePayswapChainToolsBridgeCredentialsAtStartup();
    sanitizeZCodeRuntimeEnvInPlace(process.env);
    expect(process.env[TOKEN]).toBeUndefined();

    sanitizeZCodeRuntimeEnv(envOf(second));
    sanitizeZCodeRuntimeEnvInPlace(envOf(second));
    capturePayswapChainToolsBridgeCredentialsFromEnv({ [URL_KEY]: "invalid", [TOKEN]: "invalid" });
    setProcess(second);
    capturePayswapChainToolsBridgeCredentialsAtStartup();
    sanitizeZCodeRuntimeEnvInPlace(process.env);

    expect(readCapturedPayswapChainToolsBridgeCredentials()).toEqual(first);
    expect(resolvePayswapChainToolsBridgeForwardEnv(process.env)).toEqual(envOf(first));
    expect(console.warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain(second.token);
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain(first.token);
  });

  it("seals the absence of credentials at startup", () => {
    capturePayswapChainToolsBridgeCredentialsAtStartup();
    setProcess(first);
    sanitizeZCodeRuntimeEnvInPlace(process.env);
    expect(readCapturedPayswapChainToolsBridgeCredentials()).toBeNull();
    expect(resolvePayswapChainToolsBridgeForwardEnv(envOf(first) as NodeJS.ProcessEnv)).toEqual({});
  });

  it("clears credentials on shutdown and does not recapture or forward later ones", () => {
    const beforeExit = process.listenerCount("exit");
    const beforeBeforeExit = process.listenerCount("beforeExit");
    setProcess(first);
    capturePayswapChainToolsBridgeCredentialsAtStartup();
    expect(process.listenerCount("exit")).toBe(beforeExit + 1);
    expect(process.listenerCount("beforeExit")).toBe(beforeBeforeExit + 1);

    clearCapturedPayswapChainToolsBridgeCredentials();
    expect(readCapturedPayswapChainToolsBridgeCredentials()).toBeNull();
    expect(process.listenerCount("exit")).toBe(beforeExit);
    expect(process.listenerCount("beforeExit")).toBe(beforeBeforeExit);

    sanitizeZCodeRuntimeEnvInPlace(process.env);
    capturePayswapChainToolsBridgeCredentialsAtStartup();
    expect(readCapturedPayswapChainToolsBridgeCredentials()).toBeNull();
    expect(resolvePayswapChainToolsBridgeForwardEnv(envOf(first) as NodeJS.ProcessEnv)).toEqual({});
  });

  it.each(["exit", "beforeExit"] as const)("clears credentials on process %s", (event) => {
    const existing = new Set(process.listeners(event));
    setProcess(first);
    capturePayswapChainToolsBridgeCredentialsAtStartup();
    const added = process.listeners(event).filter((listener) => !existing.has(listener));
    expect(added).toHaveLength(1);
    (added[0] as (code: number) => void)(0);
    expect(readCapturedPayswapChainToolsBridgeCredentials()).toBeNull();
  });
});
