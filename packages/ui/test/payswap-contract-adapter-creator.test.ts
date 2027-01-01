import { describe, expect, it } from "vitest";
import {
  isPlausibleEvmAddress,
  slugifyContractIdentifier,
  validateContractWriteRuleClient,
} from "../src/payswap/contractAdapterCreatorValidation.js";
import { isValidOptionalFilterAddress } from "../src/payswap/PayswapContractAlertsSection.js";
import enUS from "../src/i18n/locales/en-US.js";
import zhCN from "../src/i18n/locales/zh-CN.js";

describe("PaySwap P8 Settings contract-adapter validation", () => {
  it("validates EVM hex address syntax and slugifies contract names", () => {
    expect(isPlausibleEvmAddress("0x036CbD53842c5426634e7929541eC2318f3dCF7e")).toBe(true);
    expect(isPlausibleEvmAddress("0x1234")).toBe(false);
    expect(isPlausibleEvmAddress("not-an-address")).toBe(false);
    expect(slugifyContractIdentifier("FiatTokenV2_2", "0x036CbD53842c5426634e7929541eC2318f3dCF7e")).toBe(
      "fiattokenv2-2",
    );
  });

  it("refuses unlimited approvals and invalid limits on client validation", () => {
    const unlimited = validateContractWriteRuleClient({
      selector: "0x095ea7b3",
      functionName: "approve",
      maxAmountBaseUnits: "MAX_UINT256",
      dailyMaxAmountBaseUnits: "MAX_UINT256",
      allowedTokens: [],
    });
    expect(unlimited?.code).toBe("unlimited_approval_forbidden");

    const hugeApprove = validateContractWriteRuleClient({
      selector: "0x095ea7b3",
      functionName: "approve",
      maxAmountBaseUnits: (1n << 255n).toString(),
      dailyMaxAmountBaseUnits: (1n << 255n).toString(),
      allowedTokens: [],
    });
    expect(hugeApprove?.code).toBe("unlimited_approval_forbidden");

    const nftAll = validateContractWriteRuleClient({
      selector: "0xa22cb465",
      functionName: "setApprovalForAll",
      maxAmountBaseUnits: "1",
      dailyMaxAmountBaseUnits: "1",
      allowedTokens: [],
    });
    expect(nftAll?.code).toBe("unlimited_approval_forbidden");

    const dailyBelowCall = validateContractWriteRuleClient({
      selector: "0xa9059cbb",
      functionName: "transfer",
      maxAmountBaseUnits: "100",
      dailyMaxAmountBaseUnits: "50",
      allowedTokens: [],
    });
    expect(dailyBelowCall?.code).toBe("invalid_write_policy");

    const missingOwnAddr = validateContractWriteRuleClient({
      selector: "0xa9059cbb",
      functionName: "transfer",
      maxAmountBaseUnits: "100",
      dailyMaxAmountBaseUnits: "500",
      allowedTokens: [],
      recipientMustBeOwnAddress: true,
    });
    expect(missingOwnAddr?.code).toBe("invalid_write_policy");

    const valid = validateContractWriteRuleClient(
      {
        selector: "0xa9059cbb",
        functionName: "transfer",
        maxAmountBaseUnits: "50000000",
        dailyMaxAmountBaseUnits: "200000000",
        allowedTokens: ["eip155:84532/erc20:0x036CbD53842c5426634e7929541eC2318f3dCF7e"],
        maxSlippageBps: 50,
        recipientMustBeOwnAddress: true,
      },
      "0x1111111111111111111111111111111111111111",
    );
    expect(valid).toBeNull();
  });

  it("validates optional alert address filters and exposes en-US & zh-CN alert strings", () => {
    expect(isValidOptionalFilterAddress("")).toBe(true);
    expect(isValidOptionalFilterAddress("   ")).toBe(true);
    expect(isValidOptionalFilterAddress("0x036CbD53842c5426634e7929541eC2318f3dCF7e")).toBe(true);
    expect(isValidOptionalFilterAddress("0x1234")).toBe(false);
    expect(isValidOptionalFilterAddress("not-an-address")).toBe(false);

    const requiredKeys = [
      "payswap.contract.alertsTitle",
      "payswap.contract.alertsSubtitle",
      "payswap.contract.alertsUnverifiedBlocked",
      "payswap.contract.alertsNoEvents",
      "payswap.contract.alertEventTransferDesc",
      "payswap.contract.alertEventSwapDesc",
      "payswap.contract.alertFilterField",
      "payswap.contract.alertFilterAddress",
      "payswap.contract.alertFilterAddressInvalid",
      "payswap.contract.alertsRecentTitle",
      "payswap.contract.alertViewExplorer",
      "payswap.contract.alertsSignedNote",
    ] as const;
    const privyKeys = [
      "payswap.contract.privyTitle",
      "payswap.contract.privySubtitle",
      "payswap.contract.privyStatusConnected",
      "payswap.contract.privyStatusNotConnected",
      "payswap.contract.privySecurityNote",
      "payswap.contract.privyLiveWritesOff",
      "payswap.contract.privyAppIdLabel",
      "payswap.contract.privyAppSecretLabel",
      "payswap.contract.privyAuthKeyLabel",
      "payswap.contract.privySaveAndCheck",
      "payswap.contract.privyRemoveKeys",
    ] as const;
    for (const key of [...requiredKeys, ...privyKeys]) {
      expect(typeof (enUS as Record<string, string>)[key]).toBe("string");
      expect((enUS as Record<string, string>)[key]!.length).toBeGreaterThan(0);
      expect(typeof (zhCN as Record<string, string>)[key]).toBe("string");
      expect((zhCN as Record<string, string>)[key]!.length).toBeGreaterThan(0);
    }
  });
});
