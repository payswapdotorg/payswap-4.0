import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createMockManagedPrivyClient,
  PAYSWAP_PRIVY_MANAGED_MOCK_ENV,
  resolveManagedPrivyOnboardingClient,
} from "@zcode/services/node";
import { createPrivyCredentialStore } from "../src/main/payswap/privyCredentialStore.js";

describe("PaySwap-run Privy email-OTP client seam", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("stays off (undefined) by default when PAYSWAP_PRIVY_MANAGED_MOCK is not set", () => {
    expect(resolveManagedPrivyOnboardingClient({ env: {} })).toBeUndefined();
    const mock = resolveManagedPrivyOnboardingClient({
      env: { [PAYSWAP_PRIVY_MANAGED_MOCK_ENV]: "1" },
    });
    expect(mock).toBeDefined();
    expect(mock?.capabilities.mode).toBe("mock_dev");
    expect(mock?.capabilities.usesPrivyJsCoreSdk).toBe(false);
    expect(mock?.capabilities.testnetOnly).toBe(true);

    // Packaged builds and production NODE_ENV MUST refuse the mock client even when PAYSWAP_PRIVY_MANAGED_MOCK=1
    expect(
      resolveManagedPrivyOnboardingClient({
        env: { [PAYSWAP_PRIVY_MANAGED_MOCK_ENV]: "1" },
        isPackaged: true,
      }),
    ).toBeUndefined();
    expect(
      resolveManagedPrivyOnboardingClient({
        env: { [PAYSWAP_PRIVY_MANAGED_MOCK_ENV]: "1", NODE_ENV: "production" },
      }),
    ).toBeUndefined();
  });

  it("fails closed on sendManagedEmailOtp when no client is wired", async () => {
    const dir = mkdtempSync(join(tmpdir(), "payswap-managed-off-"));
    tempDirs.push(dir);
    const store = createPrivyCredentialStore({
      configPath: join(dir, "privy-wallet-config.json"),
      getCustodianBridge: () => null,
      getManagedPublicAppId: () => "app_public_mock",
    });

    const res = await store.sendManagedEmailOtp("merchant@example.com");
    expect(res.ok).toBe(false);
  });

  it("completes email-OTP flow via mock seam, rejects bad codes, and persists zero secrets", async () => {
    const dir = mkdtempSync(join(tmpdir(), "payswap-managed-on-"));
    tempDirs.push(dir);
    const configPath = join(dir, "privy-wallet-config.json");
    const mockClient = createMockManagedPrivyClient({ fixedCode: "123456" });
    const store = createPrivyCredentialStore({
      configPath,
      getCustodianBridge: () => null,
      getManagedPublicAppId: () => "app_public_mock",
      managedOnboardingClient: mockClient,
    });

    const sent = await store.sendManagedEmailOtp("merchant@example.com");
    expect(sent.ok).toBe(true);
    if (!sent.ok) return;

    // Bad OTP code is rejected
    const bad = await store.verifyManagedEmailOtp({
      challengeId: sent.challengeId,
      email: "merchant@example.com",
      code: "999999",
    });
    expect(bad.ok).toBe(false);

    // Valid OTP code succeeds and returns deterministic testnet wallet address
    const good = await store.verifyManagedEmailOtp({
      challengeId: sent.challengeId,
      email: "merchant@example.com",
      code: "123456",
    });
    expect(good.ok).toBe(true);
    if (good.ok) {
      expect(good.status.configured).toBe(true);
      expect(good.status.accountModel).toBe("payswap_managed");
      expect(good.status.walletAddress).toMatch(/^0x[0-9a-fA-F]{40}$/);
      expect(good.status.liveWritesEnabled).toBe(false);
    }

    // Config file contains zero secret fields
    const raw = readFileSync(configPath, "utf8");
    expect(raw).not.toContain("appSecret");
    expect(raw).not.toContain("authPrivateKey");
    expect(raw).not.toContain("123456");
  });
});
