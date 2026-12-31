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
