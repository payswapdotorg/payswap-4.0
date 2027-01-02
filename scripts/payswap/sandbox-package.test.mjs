// Run after building shared and services. All test keys are ephemeral and stay in memory.
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  compilePayswapInstalledRelease, describePayswapInstalledWrite, exportPublicKeyBase64, verifyPayswapReleaseBundle,
} from "../../packages/shared/dist/payswap/index.js";
import { PAYSWAP_SANDBOX_ADAPTER_CATALOGUE_BINDINGS as bindings }
  from "../../packages/services/dist/payswap/sandboxAdapterCatalogue.js";
import { PAYSWAP_CHAIN_RAIL_ADAPTER_CATALOGUE_BINDINGS as chainBindings }
  from "../../packages/services/dist/payswap/chainRailCatalogue.js";
import { PAYSWAP_CONTRACT_ADAPTER_CATALOGUE_BINDINGS as contractBindings }
  from "../../packages/services/dist/payswap/contractAdapter/contractCatalogue.js";
import { baseSepoliaUniswapQuoterSandboxDefinition, baseSepoliaUsdcContractSandboxDefinition, baseSepoliaUsdcSandboxDefinition, encodeProviderDraft, paypalSandboxDefinition, paystackSandboxDefinition }
  from "../../packages/shared/dist/payswap/provider-draft.js";
import { prepare, assemble } from "./sandbox-package.mjs";

for (const factory of [paypalSandboxDefinition, paystackSandboxDefinition, baseSepoliaUsdcSandboxDefinition, baseSepoliaUsdcContractSandboxDefinition, baseSepoliaUniswapQuoterSandboxDefinition]) {
  const draft = factory();
  test(draft.providerId + " requires an unchanged export and independent publisher and release decisions", (t) => {
    const root = mkdtempSync(join(tmpdir(), "payswap-package-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const publisher = generateKeyPairSync("ed25519");
    const reviewer = generateKeyPairSync("ed25519");
    const anchor = { keyId: "offline-check", publicKeyBase64: exportPublicKeyBase64(reviewer.publicKey) };
    const file = join(root, "export.json");
    const opts = join(root, "options.json");
    const trust = join(root, "anchor.json");
    const folder = join(root, "review");
    const output = join(root, "reviewed.json");
    const now = Date.now();
    const config = {
      publisherKey: exportPublicKeyBase64(publisher.publicKey), revision: 1,
      issuedAt: new Date(now - 60_000).toISOString(), expiresAt: new Date(now + 3_600_000).toISOString(),
      maxAmountMinor: draft.providerId.startsWith("paystack-") ? "50000" : "4000",
    };
    writeFileSync(opts, JSON.stringify(config));
    writeFileSync(trust, JSON.stringify(anchor));
    writeFileSync(file, encodeProviderDraft({ ...draft, version: "2.0.0" }));
    assert.throws(() => prepare(file, opts, folder));
    assert(!existsSync(folder));
    writeFileSync(file, encodeProviderDraft(draft));
    prepare(file, opts, folder);
    assert.throws(() => prepare(file, opts, folder));
    const definition = readFileSync(join(folder, "definition.json"));
    const policy = readFileSync(join(folder, "policy.json"));
    assert.deepEqual(definition, readFileSync(file));
    assert.deepEqual(JSON.parse(policy).platforms, ["win32"]);
    assert.throws(() => assemble(folder, trust, output));
    writeFileSync(join(folder, "publisher.sig"), sign(null, definition, publisher.privateKey));
    writeFileSync(join(folder, "release.sig"), sign(null, policy, publisher.privateKey));
    assert.throws(() => assemble(folder, trust, output));
    assert(!existsSync(output));
    writeFileSync(join(folder, "release.sig"), sign(null, policy, reviewer.privateKey));
    writeFileSync(join(folder, "definition.json"), Buffer.concat([definition, Buffer.from(" ")]));
    assert.throws(() => assemble(folder, trust, output));
    assert(!existsSync(output));
    writeFileSync(join(folder, "definition.json"), definition);
    assemble(folder, trust, output);
    const bytes = readFileSync(output);
    assert.throws(() => assemble(folder, trust, output));
    const isChain = draft.providerId === "example-chain.base-sepolia-usdc";
    const isContract = draft.providerId.startsWith("example-contract.");
    const verify = (time, trustAnchors) => verifyPayswapReleaseBundle(bytes, { now: time, platform: "win32", trustAnchors, allowChainRail: isChain || isContract, allowContractAdapter: isContract });
    assert.equal(verify(now, []).kind, "refused");
    assert.equal(verify(now + 3_600_001, [anchor]).kind, "refused");
    const result = verify(now, [anchor]);
    assert.equal(result.kind, "resolved");
    assert.equal(result.release.ref.providerId, draft.providerId);
    assert.equal(result.release.policy.limits.maxAmountMinor, config.maxAmountMinor);
    const activeCatalogue = isContract ? contractBindings : isChain ? chainBindings : bindings;
    const compiled = compilePayswapInstalledRelease(result.release, activeCatalogue, { allowChainRail: isChain || isContract, allowContractAdapter: isContract });
    assert.equal(compiled.kind, "compiled");
    const op = compiled.adapter.operations.find(item => item.operation === "collections.create" || item.operation === "transfers.create");
    if (op) {
      assert.equal(describePayswapInstalledWrite(compiled.adapter, op).kind, "served");
      const changed = op.inputs.includes("payerContactRef")
        ? op.inputs.filter(key => key !== "payerContactRef") : [...op.inputs, "payerContactRef"];
      const mismatch = describePayswapInstalledWrite(compiled.adapter, { ...op, inputs: changed });
      assert.equal(mismatch.kind, "unserved");
      assert.equal(mismatch.reason, "write_input_not_plannable");
    }
  });
}

test("Settings contract-address export embeds signed writePolicy in binding and refuses limit tampering", async (t) => {
  const shared = await import("../../packages/shared/dist/payswap/index.js");
  const root = mkdtempSync(join(tmpdir(), "payswap-contract-package-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const publishers = { publisher: generateKeyPairSync("ed25519"), reviewer: generateKeyPairSync("ed25519") };
  const base = baseSepoliaUsdcContractSandboxDefinition();
  const contractCatalogue = await import("../../packages/services/dist/payswap/contractAdapter/contractCatalogue.js");
  const bindingSource = JSON.parse(Buffer.from(contractCatalogue.PAYSWAP_BASE_SEPOLIA_USDC_CONTRACT_BINDING_BYTES).toString("utf8"));
  const providerId = "community.custom-contract";
  const definition = { ...base, publisher: "community", providerId, version: "1.0.0" };
  bindingSource.providerId = providerId;
  bindingSource.contract.contracts[0].proxyKind = "zeppelinos";
  bindingSource.contract.contracts[0].implementationAddress = "0xd74cc5d436923b8ba2c179b4bCA2841D8A52C5B5";
  const parsed = shared.parsePayswapAdapterBinding(Buffer.from(JSON.stringify(bindingSource)));
  assert.equal(parsed.kind, "valid");
  const binding = parsed.binding;
  const bindingBytes = shared.canonicalizePayswapAdapterBinding(binding);
  const { createHash } = await import("node:crypto");
  const bundle = {
    schemaVersion: 1, unsigned: true, requiresReviewerSignature: true,
    chainId: "eip155:84532", contractAddress: binding.contract.contracts[0].address,
    abiVerified: true, definition, binding,
    bindingDigest: "sha256:" + createHash("sha256").update(bindingBytes).digest("hex"),
  };
  const now = Date.now();
  const file = join(root, "export.json"), opts = join(root, "options.json"), trust = join(root, "anchor.json");
  const folder = join(root, "review"), output = join(root, "package.json");
  writeFileSync(opts, JSON.stringify({
    publisherKey: exportPublicKeyBase64(publishers.publisher.publicKey), revision: 1,
    issuedAt: new Date(now - 60000).toISOString(), expiresAt: new Date(now + 3600000).toISOString(),
    maxAmountMinor: "4000",
  }));
  const anchor = { keyId: "offline-check", publicKeyBase64: exportPublicKeyBase64(publishers.reviewer.publicKey) };
  writeFileSync(trust, JSON.stringify(anchor));
  // 同一导出不能同时声明自定义支付服务和合约审核路径。
  writeFileSync(file, JSON.stringify({ ...bundle, format: "sandbox-https-json-v1" }));
  assert.throws(() => prepare(file, opts, folder));
  assert(!existsSync(folder));
  writeFileSync(file, JSON.stringify({ ...bundle, bindingDigest: "sha256:" + "0".repeat(64) }));
  assert.throws(() => prepare(file, opts, folder));
  assert(!existsSync(folder));
  writeFileSync(file, JSON.stringify(bundle));
  prepare(file, opts, folder);
  assert.throws(() => assemble(folder, trust, output));
  writeFileSync(join(folder, "publisher.sig"), sign(null, readFileSync(join(folder, "definition.json")), publishers.publisher.privateKey));
  writeFileSync(join(folder, "release.sig"), sign(null, readFileSync(join(folder, "policy.json")), publishers.reviewer.privateKey));
  // Tampering with signed writePolicy limits in binding.json after signing must fail assemble
  const bindingPath = join(folder, "binding.json");
  const originalBinding = readFileSync(bindingPath);
  const tamperedObj = JSON.parse(originalBinding.toString("utf8"));
  tamperedObj.contract.writePolicy.rules[0].maxAmountBaseUnits = "999999999999";
  writeFileSync(bindingPath, JSON.stringify(tamperedObj));
  assert.throws(() => assemble(folder, trust, output));
  writeFileSync(bindingPath, originalBinding);
  const result = assemble(folder, trust, output);
  assert.equal(result.provider, providerId);
  // Tampering with limits inside the assembled signed bundle must fail verifyPayswapReleaseBundle
  const pkg = JSON.parse(readFileSync(output, "utf8"));
  const decodedBinding = JSON.parse(Buffer.from(pkg.binding, "base64").toString("utf8"));
  decodedBinding.contract.writePolicy.rules[0].dailyMaxAmountBaseUnits = "999999999999";
  pkg.binding = Buffer.from(JSON.stringify(decodedBinding)).toString("base64");
  const tamperedVerify = verifyPayswapReleaseBundle(Buffer.from(JSON.stringify(pkg)), {
    now, platform: "win32", trustAnchors: [anchor], allowChainRail: true, allowContractAdapter: true,
  });
  assert.equal(tamperedVerify.kind, "refused");
});
