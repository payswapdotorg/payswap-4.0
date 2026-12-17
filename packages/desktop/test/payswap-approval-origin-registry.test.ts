import { describe, expect, it } from "vitest";
import { createPayswapApprovalOriginRegistry } from "../src/main/payswap/approvalOriginRegistry.js";

const scope = { principalId: "principal", workspaceKey: "workspace", sessionId: "session" };

describe("PaySwap approval origin registry", () => {
  it("requires a current owner for the entire authenticated scope", () => {
    const registry = createPayswapApprovalOriginRegistry();
    expect(registry.resolve(scope)).toBeNull();
    registry.bind(scope, { webContentsId: 12, isCurrent: () => true });
    expect(registry.resolve(scope)).toBe(12);
    expect(registry.resolve({ ...scope, principalId: "other" })).toBeNull();
    expect(registry.resolve({ ...scope, workspaceKey: "other" })).toBeNull();
    expect(registry.resolve({ ...scope, sessionId: "other" })).toBeNull();
  });

  it("refuses two live windows and ignores stale ownership after reopening", () => {
    const registry = createPayswapApprovalOriginRegistry();
    let firstIsCurrent = true;
    const detachFirst = registry.bind(scope, {
      webContentsId: 12,
      isCurrent: () => firstIsCurrent,
    });
    const detachSecond = registry.bind(scope, { webContentsId: 24, isCurrent: () => true });
    expect(registry.resolve(scope)).toBeNull();
    firstIsCurrent = false;
    expect(registry.resolve(scope)).toBe(24);
    detachSecond();
    expect(registry.resolve(scope)).toBeNull();
    const detachReopened = registry.bind(scope, { webContentsId: 36, isCurrent: () => true });
    detachFirst();
    expect(registry.resolve(scope)).toBe(36);
    detachReopened();
    expect(registry.resolve(scope)).toBeNull();
  });
});
