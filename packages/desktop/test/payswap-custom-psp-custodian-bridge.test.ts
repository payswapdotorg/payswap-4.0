/**
 * Desktop custodian bridge tests for custom-PSP operations:
 * - checkout NEVER retries on non-zero exit / lost reply (zero duplicate POSTs)
 * - proof/read encode 8-field base64 stdin and decode base64 response payload
 * - newline injection in any field is rejected before spawning helper
 * - malformed / incomplete replies fail closed without leaking secrets
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { setDataBaseDir } from "@zcode/services/node";
import { provisionDesktopCustodianBridge } from "../src/main/payswap/custodianClient.js";

const createdDirs: string[] = [];

afterAll(async () => {
  for (const dir of createdDirs) {
    await rm(dir, { recursive: true, force: true });
  }
});

let dataDir: string;
let endpointFile: string;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "payswap-custom-psp-bridge-"));
  createdDirs.push(dataDir);
  setDataBaseDir(dataDir);
  endpointFile = join(dataDir, "custodian-endpoint.json");
  await writeFile(
    endpointFile,
    JSON.stringify({ pipe: "payswap-custom-psp-test", token: "t".repeat(64) }),
    "utf8",
  );
});

describe("provisionDesktopCustodianBridge().customPsp", () => {
  const policyDigest = "a".repeat(64);
  const bindingDigest = "b".repeat(64);

  it("never retries checkout when helper exits non-zero (lost reply safety)", async () => {
    const calls: Array<{ args: string[]; stdin?: string }> = [];
    const prov = provisionDesktopCustodianBridge({
      endpointFile,
      helperPath: process.execPath,
      runClient: (_helper, args, opts) => {
        calls.push({ args, stdin: opts?.stdin });
        if (args.includes("--custodian-register")) {
          return { exitCode: 0, stdout: JSON.stringify({ v: 1, ok: true }), stderr: "" };
        }
        return { exitCode: 70, stdout: "", stderr: "pipe broken" };
      },
    });
    expect(prov.state).toBe("active");
    if (prov.state !== "active") return;

    await expect(
      prov.bridge.customPsp({
        policyDigest,
        bindingDigest,
        op: "checkout",
        reference: "ps_" + "1".repeat(32),
        merchant: "merch_1",
        amountMinor: "5000",
        currency: "GHS",
        email: "payer@example.com",
      }),
    ).rejects.toThrow("Sandbox account unavailable");

    const customPspCalls = calls.filter((c) => c.args.includes("--custodian-custom-psp"));
    expect(customPspCalls).toHaveLength(1);
    const decoded = Buffer.from(customPspCalls[0]!.stdin!, "base64").toString("utf8").split("\n");
    expect(decoded).toEqual([
      policyDigest,
      bindingDigest,
      "checkout",
      "ps_" + "1".repeat(32),
      "merch_1",
      "5000",
      "GHS",
      "payer@example.com",
    ]);
  });

  it("decodes proof and read responses and rejects newline injection before spawning helper", async () => {
    const calls: Array<{ args: string[]; stdin?: string }> = [];
    const payload = JSON.stringify({ data: { status: "success", amount: 100 } });
    const prov = provisionDesktopCustodianBridge({
      endpointFile,
      helperPath: process.execPath,
      runClient: (_helper, args, opts) => {
        calls.push({ args, stdin: opts?.stdin });
        if (args.includes("--custodian-register")) {
          return { exitCode: 0, stdout: JSON.stringify({ v: 1, ok: true }), stderr: "" };
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            v: 1,
            status: 200,
            merchant: "merch_1",
            country: "GH",
            proofReference: "REF-1",
            payload: Buffer.from(payload, "utf8").toString("base64"),
          }),
          stderr: "",
        };
      },
    });
    expect(prov.state).toBe("active");
    if (prov.state !== "active") return;

    const reply = await prov.bridge.customPsp({
      policyDigest,
      bindingDigest,
      op: "proof",
    });
    expect(reply).toEqual({
      status: 200,
      merchant: "merch_1",
      proofReference: "REF-1",
      country: "GH",
      body: payload,
    });

    const beforeCount = calls.length;
    await expect(
      prov.bridge.customPsp({
        policyDigest,
        bindingDigest,
        op: "read",
        reference: "bad\nref",
        merchant: "merch_1",
      }),
    ).rejects.toThrow("Invalid PSP request");
    expect(calls.length).toBe(beforeCount);
  });

  it("fails closed when custodian returns status 0 or missing fields", async () => {
    const prov = provisionDesktopCustodianBridge({
      endpointFile,
      helperPath: process.execPath,
      runClient: (_helper, args) => {
        if (args.includes("--custodian-register")) {
          return { exitCode: 0, stdout: JSON.stringify({ v: 1, ok: true }), stderr: "" };
        }
        return { exitCode: 0, stdout: JSON.stringify({ v: 1, status: 0 }), stderr: "" };
      },
    });
    expect(prov.state).toBe("active");
    if (prov.state !== "active") return;

    await expect(
      prov.bridge.customPsp({ policyDigest, bindingDigest, op: "proof" }),
    ).rejects.toThrow("Reviewed sandbox profile unavailable");
  });
});
