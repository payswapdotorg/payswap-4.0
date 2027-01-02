import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateKeyPairSync, sign } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  compilePayswapInstalledRelease,
  exportPublicKeyBase64,
  verifyPayswapReleaseBundle,
} from "@zcode/shared/payswap";
import {
  customPspDefinition,
  customPspReviewExportText,
  customPspTemplate,
  encodeProviderDraft,
  parseCustomPsp,
  parseCustomPspReviewExport,
} from "@zcode/shared/payswap-provider-draft";

vi.mock("../../shared/dist/payswap/index.js", () => import("@zcode/shared/payswap"));
vi.mock("../../shared/dist/payswap/provider-draft.js", () => import("@zcode/shared/payswap-provider-draft"));
vi.mock("../../services/dist/payswap/sandboxAdapterCatalogue.js", () => import("../src/payswap/sandboxAdapterCatalogue.js"));

type Packager = {
  prepare(exportPath: string, termsPath: string, directory: string): Record<string, unknown>;
  assemble(directory: string, anchor: string, output: string): Record<string, unknown>;
  profile(packagePath: string, anchor: string, output: string): Record<string, unknown>;
};
const scriptPath = "../../../scripts/payswap/sandbox-package.mjs";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

async function setup(exported: string) {
  const pkg = (await import(/* @vite-ignore */ scriptPath)) as Packager;
  const dir = mkdtempSync(join(tmpdir(), "payswap-requested-limit-"));
  dirs.push(dir);
  const publisher = generateKeyPairSync("ed25519");
  const reviewer = generateKeyPairSync("ed25519");
  const file = join(dir, "export.json");
  writeFileSync(file, exported);
  const anchor = { keyId: "requested-limit-test", publicKeyBase64: exportPublicKeyBase64(reviewer.publicKey) };
  const anchorFile = join(dir, "anchor.json");
  writeFileSync(anchorFile, JSON.stringify(anchor));
  let n = 0;
  function prepare(limit?: string | null) {
    const id = String(++n);
    const terms: Record<string, unknown> = {
      publisherKey: exportPublicKeyBase64(publisher.publicKey),
      revision: 1,
      issuedAt: "2026-12-31T00:00:00.000Z",
      expiresAt: "2027-06-30T23:59:59.000Z",
    };
    if (limit !== undefined) terms.maxAmountMinor = limit;
    const termsFile = join(dir, "terms-" + id + ".json");
    writeFileSync(termsFile, JSON.stringify(terms));
    const folder = join(dir, "review-" + id);
    const result = pkg.prepare(file, termsFile, folder);
    return { folder, result, policy: JSON.parse(readFileSync(join(folder, "policy.json"), "utf8")) };
  }
  function install(folder: string) {
    writeFileSync(join(folder, "publisher.sig"), sign(null, readFileSync(join(folder, "definition.json")), publisher.privateKey));
    writeFileSync(join(folder, "release.sig"), sign(null, readFileSync(join(folder, "policy.json")), reviewer.privateKey));
    const output = join(folder, "package.json");
    pkg.assemble(folder, anchorFile, output);
    const verified = verifyPayswapReleaseBundle(readFileSync(output), {
      trustAnchors: [anchor], platform: "win32", now: Date.parse("2027-01-01T12:00:00.000Z"),
    });
    if (verified.kind !== "resolved") throw new Error("release not resolved");
    const compiled = compilePayswapInstalledRelease(verified.release, []);
    if (compiled.kind !== "compiled") throw new Error("release not compiled: " + compiled.kind);
    const profileFile = join(folder, "profile.json");
    pkg.profile(output, anchorFile, profileFile);
    return { output, adapter: compiled.adapter, profile: JSON.parse(readFileSync(profileFile, "utf8")) };
  }
  return { pkg, dir, file, prepare, install };
}

const mapping = customPspTemplate("paystack")!.mapping;

describe("Requested payment limit in review and runtime", () => {
  it("shows the requested limit and prefills the proposed policy from it", async () => {
    const s = await setup(customPspReviewExportText(mapping, "100.50"));
    const prepared = s.prepare();
    expect(prepared.result.requestedLimits).toEqual({ maxAmountMinor: "10050", currency: "GHS" });
    expect(prepared.policy.limits).toEqual({ maxAmountMinor: "10050" });
    expect(JSON.parse(readFileSync(join(prepared.folder, "requested-limits.json"), "utf8")).limitSource).toBe("merchant-request");
    const nullable = s.prepare(null);
    expect(nullable.policy.limits.maxAmountMinor).toBe("10050");
  });

  it("lets the reviewer lower or raise the limit and warns only when raising it", async () => {
    const s = await setup(customPspReviewExportText(mapping, "100"));
    const lower = s.prepare("4000");
    expect(lower.policy.limits.maxAmountMinor).toBe("4000");
    expect(lower.result.warning).toBeUndefined();
    const higher = s.prepare("20000");
    expect(higher.policy.limits.maxAmountMinor).toBe("20000");
    expect(String(higher.result.warning)).toContain("higher than the merchant requested");
  });

  it("keeps definition and binding identical to an export without a requested limit", async () => {
    const old = JSON.stringify(parseCustomPsp(JSON.stringify(mapping)), null, 2) + "\n";
    const a = await setup(old);
    const b = await setup(customPspReviewExportText(mapping, "100"));
    const before = a.prepare("5000");
    const after = b.prepare("5000");
    expect(readFileSync(join(after.folder, "definition.json"))).toEqual(readFileSync(join(before.folder, "definition.json")));
    expect(readFileSync(join(after.folder, "binding.json"))).toEqual(readFileSync(join(before.folder, "binding.json")));
    expect(after.result.definitionDigest).toBe(before.result.definitionDigest);
    expect({ ...after.policy, publisherKey: "" }).toEqual({ ...before.policy, publisherKey: "" });
    expect(readFileSync(join(after.folder, "definition.json"))).toEqual(Buffer.from(encodeProviderDraft(customPspDefinition(mapping))));
  });

  it("enforces only the signed policy limit and leaves the requested limit out of the installed release", async () => {
    const exported = customPspReviewExportText(mapping, "1000");
    const s = await setup(exported);
    const prepared = s.prepare("3000");
    // Changing the unsigned reviewer note cannot change what is signed or enforced.
    writeFileSync(join(prepared.folder, "requested-limits.json"), JSON.stringify({ requestedLimits: { maxAmountMinor: "999999", currency: "GHS" } }));
    const installed = s.install(prepared.folder);
    expect(installed.adapter.maxAmountMinor).toBe("3000");
    expect(installed.profile.maxAmountMinor).toBe("3000");
    expect(JSON.stringify(installed.adapter)).not.toContain("requestedLimits");
    expect(readFileSync(join(prepared.folder, "binding.json"), "utf8")).not.toContain("requestedLimits");
    expect(readFileSync(join(prepared.folder, "policy.json"), "utf8")).not.toContain("requestedLimits");
    // The runtime parser refuses the whole review export if it is presented as a binding.
    expect(() => parseCustomPsp(exported)).toThrow();
    const folder = s.prepare().folder;
    writeFileSync(join(folder, "binding.json"), JSON.stringify(JSON.parse(exported)));
    expect(() => s.install(folder)).toThrow();
  });

  it("still prepares and installs old exports without a requested limit", async () => {
    const old = JSON.stringify(parseCustomPsp(JSON.stringify(mapping)), null, 2) + "\n";
    const s = await setup(old);
    expect(() => s.prepare()).toThrow();
    const prepared = s.prepare("5000");
    expect(prepared.result.requestedLimits).toBeUndefined();
    expect(existsSync(join(prepared.folder, "requested-limits.json"))).toBe(false);
    expect(s.install(prepared.folder).adapter.maxAmountMinor).toBe("5000");
  });

  it("rejects malformed requested limits or a different currency", async () => {
    for (const requestedLimits of [
      { maxAmountMinor: "0", currency: "GHS" },
      { maxAmountMinor: "-1", currency: "GHS" },
      { maxAmountMinor: 100, currency: "GHS" },
      { maxAmountMinor: "100", currency: "USD" },
      { maxAmountMinor: "100", currency: "GHS", extra: true },
      null,
    ]) {
      const text = JSON.stringify({ ...mapping, requestedLimits });
      expect(() => parseCustomPspReviewExport(text)).toThrow();
      const s = await setup(text);
      expect(() => s.prepare("5000")).toThrow();
    }
    const duplicate = JSON.stringify({ ...mapping, requestedLimits: { maxAmountMinor: "100", currency: "GHS" } })
      .replace('"maxAmountMinor":"100"', '"maxAmountMinor":"100","maxAmountMinor":"200"');
    expect(() => parseCustomPspReviewExport(duplicate)).toThrow();
  });
});
