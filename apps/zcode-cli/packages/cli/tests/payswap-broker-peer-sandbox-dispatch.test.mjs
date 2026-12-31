import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../../../../..");
const HELPER = path.join(
  REPO_ROOT,
  "packages/desktop/bundled-tools/win32-x64/payswap-broker-peer/payswap-broker-peer-helper.exe",
);

async function runPipeDispatchTest(args, expectedOp, replyJson) {
  const dir = mkdtempSync(path.join(tmpdir(), "payswap-sandbox-dispatch-"));
  const pipeName = "payswap-test-" + randomBytes(8).toString("hex");
  const token = randomBytes(16).toString("hex");
  const endpointFile = path.join(dir, "endpoint.json");
  writeFileSync(endpointFile, JSON.stringify({ pipe: pipeName, token }));

  const lines = [];
  let resolveOp;
  const opPromise = new Promise((r) => { resolveOp = r; });

  const server = net.createServer((socket) => {
    let buf = "";
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      while (buf.includes("\n")) {
        const idx = buf.indexOf("\n");
        const line = buf.slice(0, idx).replace(/\r$/, "");
        buf = buf.slice(idx + 1);
        lines.push(line);
        if (lines.length === 2) resolveOp(socket);
      }
    });
    socket.on("error", () => {});
  });

  await new Promise((resolve) => server.listen(`\\\\.\\pipe\\${pipeName}`, resolve));
  try {
    const child = spawn(HELPER, [...args, "--endpoint-file", endpointFile]);
    const stdout = [];
    const stderr = [];
    child.stdout.on("data", (c) => stdout.push(c));
    child.stderr.on("data", (c) => stderr.push(c));

    const socket = await Promise.race([
      opPromise,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error(`op line for ${expectedOp} never arrived`)), 30000),
      ),
    ]);
    assert.equal(lines[0], token, "first pipe line must be token");
    const parsed = JSON.parse(lines[1]);
    assert.equal(parsed.op, expectedOp);

    await new Promise((resolve) => socket.write(replyJson + "\n", resolve));
    const [code] = await new Promise((resolve) => child.on("close", (c) => resolve([c])));
    assert.equal(code, 0, "helper must exit 0; stderr=" + Buffer.concat(stderr).toString("utf8"));
    return { parsed, stdout: Buffer.concat(stdout).toString("utf8").trim() };
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
}

test("helper argv dispatch: --custodian-paystack-post reaches CustodianClient and relays outcome", {
  skip: process.platform !== "win32",
}, async () => {
  const { parsed, stdout } = await runPipeDispatchTest(
    [
      "--custodian-paystack-post",
      "--path", "/transaction/initialize",
      "--slot", "payswap:psp:paystack:conn-1:api-key",
      "--body", '{"amount":50000,"currency":"GHS"}',
    ],
    "paystack-post",
    JSON.stringify({ v: 1, status: 200, body: '{"status":true}' }),
  );
  assert.equal(parsed.path, "/transaction/initialize");
  assert.equal(parsed.slot, "payswap:psp:paystack:conn-1:api-key");
  assert.equal(parsed.body, '{"amount":50000,"currency":"GHS"}');
  assert.equal(JSON.parse(stdout).status, 200);
});

test("helper argv dispatch: --custodian-paypal-sandbox-post reaches CustodianClient and relays outcome", {
  skip: process.platform !== "win32",
}, async () => {
  const { parsed, stdout } = await runPipeDispatchTest(
    [
      "--custodian-paypal-sandbox-post",
      "--token-url", "https://api-m.sandbox.paypal.com/v1/oauth2/token",
      "--user-slot", "payswap:psp:paypal:conn-1:client-id",
      "--pass-slot", "payswap:psp:paypal:conn-1:client-secret",
      "--path", "/v2/checkout/orders",
      "--idempotency-key", "abcDEF0123456789",
      "--body", '{"intent":"CAPTURE"}',
    ],
    "paypal-sandbox-post",
    JSON.stringify({ v: 1, status: 201, body: '{"id":"5O190127PP0001"}' }),
  );
  assert.equal(parsed.tokenUrl, "https://api-m.sandbox.paypal.com/v1/oauth2/token");
  assert.equal(parsed.userSlot, "payswap:psp:paypal:conn-1:client-id");
  assert.equal(parsed.passSlot, "payswap:psp:paypal:conn-1:client-secret");
  assert.equal(parsed.path, "/v2/checkout/orders");
  assert.equal(parsed.idempotencyKey, "abcDEF0123456789");
  assert.equal(parsed.body, '{"intent":"CAPTURE"}');
  assert.equal(JSON.parse(stdout).status, 201);
});

test("compiled Paystack refund history requires one transaction and a bounded page", {
  skip: process.platform !== "win32",
}, () => {
  const probe = `
    $ErrorActionPreference = 'Stop'
    $type = [Reflection.Assembly]::LoadFile($env:PAYSWAP_TEST_HELPER).GetType('PayswapBrokerPeerHelper.Program', $true)
    $history = $type.GetMethod('PaystackRefundHistoryAllowed', [Reflection.BindingFlags]'NonPublic,Static')
    $read = $type.GetMethod('PaystackGetPathAllowed', [Reflection.BindingFlags]'NonPublic,Static')
    if ($read.Invoke($null, @('/refund'))) { throw "unscoped list" }
    $ledger = $type.GetMethod('PaystackTestLedgerAllowed', [Reflection.BindingFlags]'NonPublic,Static')
    if (!$ledger -or !$ledger.Invoke($null, @('/balance/ledger'))) { throw "missing ledger read" }
    foreach ($bad in @('/balance/ledger/', '/balance/ledger?integration=1', '/balance/ledger#x','/balance/ledger/1')) {
      if ($ledger.Invoke($null, @($bad))) { throw "unexpected ledger path" }
    }
    $prefix = '/refund?transaction=123&perPage=100&page='
    foreach ($page in @(1,10)) {
      if (!$history.Invoke($null, @(($prefix + $page)))) { throw "missing scoped list page" }
    }
    foreach ($bad in @('/refund','/refund?transaction=123',($prefix + '0'),($prefix + '11'),
      ($prefix + '1&transaction=999'),($prefix + '1#x'),($prefix.Replace('123','-1') + '1'))) {
      if ($history.Invoke($null, @($bad))) { throw "unexpected list" }
    }
  `;
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", probe], {
    encoding: "utf8", windowsHide: true, env: { ...process.env, PAYSWAP_TEST_HELPER: HELPER },
  });
  assert.equal(result.status, 0, result.stderr || String(result.error));
});
