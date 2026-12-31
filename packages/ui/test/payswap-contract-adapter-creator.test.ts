import { describe, expect, it } from "vitest";
import {
  isPlausibleEvmAddress,
  slugifyContractIdentifier,
  validateContractWriteRuleClient,
} from "../src/payswap/contractAdapterCreatorValidation.js";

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
});
