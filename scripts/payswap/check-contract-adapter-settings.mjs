// Offline browser verification for PayswapContractAdapterCreator (stubbed RPC, zero network).
import path from "node:path";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const req = createRequire(path.resolve("package.json"));
const ui = path.resolve("packages/ui/src");
const chrome =
  process.argv[2] ||
  path.join(process.env.ProgramFiles || "C:/Program Files", "Google/Chrome/Application/chrome.exe");

async function main() {
  const result = await req("esbuild").build({
    stdin: {
      contents: [
        'import React from "react";',
        'import { createRoot } from "react-dom/client";',
        'import { PayswapContractAdapterCreator } from "./payswap/PayswapContractAdapterCreator.tsx";',
        'import en from "./i18n/locales/en-US.ts";',
        'const format = (key) => en[key] || key;',
        'const root = createRoot(document.getElementById("root"));',
        'window.mountCreator = (mode) => {',
        '  window.rpcCalls = [];',
        '  const rpc = async (request) => {',
        '    window.rpcCalls.push(request);',
        '    if (request.kind === "status") {',
        '      if (mode === "disabled") return { kind: "status", enabled: false, chains: [] };',
        '      return { kind: "status", enabled: true, chains: [{ id: "eip155:84532", label: "Base Sepolia (eip155:84532)", rpcUrl: "https://sepolia.base.org", defaultTokenCaip19: "eip155:84532/erc20:0x036CbD53842c5426634e7929541eC2318f3dCF7e" }] };',
        '    }',
        '    if (request.kind === "inspect") {',
        '      if (request.contractAddress.toLowerCase().endsWith("dead")) {',
        '        return { kind: "refused", code: "unverified_contract_refused", message: "Contract is not verified on Sourcify or block explorer" };',
        '      }',
        '      return {',
        '        kind: "inspected",',
        '        chainId: "eip155:84532",',
        '        contractAddress: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",',
        '        proxyKind: "zeppelinos",',
        '        implementationAddress: "0xd74cc5d436923b8ba2c179b4bCA2841D8A52C5B5",',
        '        abiVerified: true,',
        '        abiSource: "sourcify",',
        '        contractName: "FiatTokenV2_2",',
        '        readFunctions: [{ name: "balanceOf", signature: "balanceOf(address)", selector: "0x70a08231", stateMutability: "view" }, { name: "quoteExactInputSingle", signature: "quoteExactInputSingle((address,address,uint256,uint24,uint160))", selector: "0xc6a5026a", stateMutability: "nonpayable", staticCallOnly: true }],',
        '        events: [{ name: "Transfer", signature: "Transfer(address,address,uint256)", topic0: "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef" }],',
        '        writeCandidates: [',
        '          { name: "transfer", signature: "transfer(address,uint256)", selector: "0xa9059cbb", stateMutability: "nonpayable", enabledByDefault: false, riskFlags: [], slippageRelevant: false, recipientParam: "to" },',
        '          { name: "approve", signature: "approve(address,uint256)", selector: "0x095ea7b3", stateMutability: "nonpayable", enabledByDefault: false, riskFlags: ["erc20_approval"], slippageRelevant: false },',
        '          { name: "exactInputSingle", signature: "exactInputSingle((address,address,uint24,address,uint256,uint256,uint160))", selector: "0x414bf389", stateMutability: "payable", enabledByDefault: false, riskFlags: ["payable_eth_transfer"], slippageRelevant: true },',
        '        ],',
        '      };',
        '    }',
        '    if (request.kind === "exportDraft") {',
        '      return {',
        '        kind: "exported",',
        '        filename: request.providerId + ".contract-draft.review.json",',
        '        draftJson: JSON.stringify({ unsigned: true, requiresReviewerSignature: true }),',
        '        bindingDigest: "sha256:" + "a".repeat(64),',
        '        enabledWriteCount: request.enabledWrites.length,',
        '      };',
        '    }',
        '    return { kind: "refused", code: "unavailable", message: "unknown" };',
        '  };',
        '  root.render(React.createElement(PayswapContractAdapterCreator, { key: mode + Math.random(), rpc, format, defaultOpen: true }));',
        '};',
      ].join("\n"),
      loader: "tsx",
      resolveDir: ui,
    },
    bundle: true,
    write: false,
    platform: "browser",
    jsx: "automatic",
    define: { "process.env.NODE_ENV": '"production"' },
    alias: { "@": ui },
  });

  const browser = await req("playwright-core").chromium.launch({
    executablePath: chrome,
    headless: true,
  });
  try {
    const page = await browser.newPage();
    await page.setContent('<!doctype html><html><body><div id="root"></div></body></html>');
    await page.addScriptTag({ content: result.outputFiles[0].text });

    // 1. Disabled by default renders nothing
    await page.evaluate(() => window.mountCreator("disabled"));
    await page.waitForTimeout(100);
    assert.equal(await page.locator('[data-testid="payswap-contract-adapter-creator"]').count(), 0);

    // 2. Enabled renders Base Sepolia form
    await page.evaluate(() => window.mountCreator("enabled"));
    await page.waitForSelector('[data-testid="payswap-contract-adapter-creator"]');
    const chainVal = await page.locator('[data-testid="payswap-contract-chain"]').inputValue();
    assert.equal(chainVal, "eip155:84532");

    // 3. Invalid address refusal
    await page.fill('[data-testid="payswap-contract-address"]', "0xinvalid");
    await page.click('[data-testid="payswap-contract-inspect"]');
    const invalidText = await page.locator('[data-testid="payswap-contract-refusal"]').innerText();
    assert(invalidText.includes("invalid_contract_address"));

    // 4. Unverified contract refusal
    await page.fill('[data-testid="payswap-contract-address"]', "0x000000000000000000000000000000000000dEaD");
    await page.click('[data-testid="payswap-contract-inspect"]');
    const unvText = await page.locator('[data-testid="payswap-contract-refusal"]').innerText();
    assert(unvText.includes("unverified_contract_refused"));

    // 5. Verified proxy contract displays proxy, reads, events, writes OFF by default
    await page.fill('[data-testid="payswap-contract-address"]', "0x036CbD53842c5426634e7929541eC2318f3dCF7e");
    await page.click('[data-testid="payswap-contract-inspect"]');
    await page.waitForSelector('[data-testid="payswap-contract-inspected"]');
    const proxyTxt = await page.locator('[data-testid="payswap-contract-proxy"]').innerText();
    assert(proxyTxt.includes("zeppelinos"));
    assert(proxyTxt.includes("0xd74cc5d436923b8ba2c179b4bCA2841D8A52C5B5"));
    const readsTxt = await page.locator('[data-testid="payswap-contract-reads"]').innerText();
    assert(readsTxt.includes("static eth_call"));
    assert.equal(await page.locator('[data-testid="payswap-contract-write-toggle-transfer"]').isChecked(), false);
    assert.equal(await page.locator('[data-testid="payswap-contract-write-toggle-approve"]').isChecked(), false);

    // 6. Toggling approve ON with MAX_UINT256 shows refusal and disables Export
    await page.check('[data-testid="payswap-contract-write-toggle-approve"]');
    await page.fill('[data-testid="payswap-contract-max-call-approve"]', "MAX_UINT256");
    const approveErr = await page.locator('[data-testid="payswap-contract-write-error-approve"]').innerText();
    assert(approveErr.toLowerCase().includes("unlimited approval"));
    assert.equal(await page.locator('[data-testid="payswap-contract-export"]').isDisabled(), true);

    // 7. Uncheck approve, toggle transfer + swap-like exactInputSingle (verifying slippage input), export unsigned draft
    await page.uncheck('[data-testid="payswap-contract-write-toggle-approve"]');
    await page.check('[data-testid="payswap-contract-write-toggle-exactInputSingle"]');
    assert.equal(await page.locator('[data-testid="payswap-contract-slippage-exactInputSingle"]').count(), 1);
    await page.uncheck('[data-testid="payswap-contract-write-toggle-exactInputSingle"]');
    await page.check('[data-testid="payswap-contract-write-toggle-transfer"]');
    await page.fill('[data-testid="payswap-contract-own-address"]', "0x1111111111111111111111111111111111111111");
    await page.check('[data-testid="payswap-contract-recipient-own-transfer"]');
    assert.equal(await page.locator('[data-testid="payswap-contract-export"]').isDisabled(), false);
    await page.click('[data-testid="payswap-contract-export"]');
    await page.waitForSelector('[data-testid="payswap-contract-exported"]');
    const expTxt = await page.locator('[data-testid="payswap-contract-exported"]').innerText();
    assert(expTxt.includes(".contract-draft.review.json"));
    assert(expTxt.includes("sha256:"));

    console.log("ALL 7 CONTRACT ADAPTER SETTINGS BROWSER CHECKS PASSED");
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
