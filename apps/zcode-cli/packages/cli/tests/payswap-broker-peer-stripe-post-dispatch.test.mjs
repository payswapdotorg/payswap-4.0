import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import net from "node:net";
import test from "node:test";
import { fileURLToPath } from "node:url";

/**
 * J-MVP-11 回归行（live 2026-12-19 首收款阻断）：`--custodian-stripe-post` 的
 * argv 派发。Fix B 加了客户端 op 线构造（CustodianClient "stripe-post" 臂）与
 * 服务端处理器，唯独漏了 Main() 的 argv 派发行 —— 实参落到 RunRelay →
 * stderr "helper_failed" → 零 stdout → custodianClient status 0 → 托管 transport
 * 合成 502 → 真实安装应用上每次 Stripe 写腿 halted（Stripe 侧零 session）。
 *
 * 本行用真编译产物 + 真 named pipe 假服务端做端到端行为钉（异步 spawn ——
 * spawnSync 会阻塞事件循环，假服务端无法在 helper 等待应答期间写回）：
 *   - 派发在位：进程连上管道、先发 token 行、再发 op 行（形状 = 服务端
 *     ExtractJsonString 的提取契约），应答原样上 stdout、exit 0；
 *   - 派发缺失（回归场景）：RunRelay 永不连管道 —— 服务端断言首行超时。
 * 仅 win32 宿主跑（POSIX 无真编译产物；派发是 Windows 平台行）。
 */

const repoRoot = fileURLToPath(new URL("../../../../..", import.meta.url));
const HELPER = join(
  repoRoot,
  "packages",
  "desktop",
  "bundled-tools",
  "win32-x64",
  "payswap-broker-peer",
  "payswap-broker-peer-helper.exe",
);

test("helper argv dispatch: --custodian-stripe-post reaches CustodianClient and relays the outcome", { skip: process.platform !== "win32" }, async (t) => {
  if (!existsSync(HELPER)) {
    // 构建产物缺席 = prepare 链未跑（本行消费已证明的产物，不自建）。
    t.skip("helper binary absent — run prepare-payswap-broker-peer-helper.mjs first");
    return;
  }
  const workDir = await mkdtemp(join(tmpdir(), "payswap-jmvp11-"));
  const pipeName = `payswap-jmvp11-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  const token = "jmvp11-token";
  const endpointFile = join(workDir, "endpoint.json");
  await writeFile(endpointFile, JSON.stringify({ pipe: pipeName, token }), "utf8");

  const lines = [];
  let opLineResolver;
  const opLinePromise = new Promise((resolve) => {
    opLineResolver = resolve;
  });

  const server = net.createServer((socket) => {
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let index;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        lines.push(line);
        if (lines.length === 2) {
          // token 行后是 op 行 —— 两者齐了才放行应答。
          opLineResolver(socket);
        }
      }
    });
    socket.on("error", () => {}); // EPIPE after we destroy — not a failure signal
  });

  const listening = new Promise((resolve) => server.listen(`\\\\.\\pipe\\${pipeName}`, resolve));
  try {
    await listening;

    const child = spawn(HELPER, [
      "--custodian-stripe-post",
      "--endpoint-file",
      endpointFile,
      "--path",
      "/v1/checkout/sessions",
      "--slot",
      "payswap:psp:stripe:conn-1:api-key",
      "--idempotency-key",
      "abcDEF0123456789",
      "--body",
      "mode=test&line_items[0][price_data][unit_amount]=2500",
      "--account",
      "acct_test_1",
    ]);
    const stdout = [];
    const stderr = [];
    child.stdout.on("data", (c) => stdout.push(c));
    child.stderr.on("data", (c) => stderr.push(c));

    // 派发在位的硬证据：假服务端恰好收到 token + op 两行，op 行形状与
    // 服务端解析契约逐字段一致（老缺陷下 RunRelay 永不发这两行）。
    const socket = await Promise.race([
      opLinePromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error("op line never arrived (dispatch fell through to RunRelay?)")), 30000)),
    ]);
    assert.equal(lines[0], token, "first pipe line must be the token");
    const parsed = JSON.parse(lines[1]);
    assert.equal(parsed.op, "stripe-post");
    assert.equal(parsed.path, "/v1/checkout/sessions");
    assert.equal(parsed.slot, "payswap:psp:stripe:conn-1:api-key");
    assert.equal(parsed.idempotencyKey, "abcDEF0123456789");
    assert.equal(parsed.account, "acct_test_1");
    assert.equal(
      parsed.body,
      "mode=test&line_items[0][price_data][unit_amount]=2500",
    );

    // 服务端应答（结局形状）→ 客户端原样上 stdout、exit 0。
    await new Promise((resolve) => socket.write('{"v":1,"status":200,"body":"{\\"id\\":\\"cs_test_1\\"}"}\n', resolve));

    const [code] = await new Promise((resolve) => {
      child.on("close", (c) => resolve([c]));
    });
    assert.equal(code, 0, `exit ${code}; stderr=${stderr.join("")}`);
    assert.equal(
      stdout.join("").trim(),
      '{"v":1,"status":200,"body":"{\\"id\\":\\"cs_test_1\\"}"}',
      "client must relay the outcome verbatim on stdout",
    );
    socket.destroy();
  } finally {
    server.close();
    await rm(workDir, { recursive: true, force: true });
  }
});

test("compiled custodian restricts refunds to a named test charge and an explicit partial amount", {
  skip: process.platform !== "win32",
}, (t) => {
  if (!existsSync(HELPER)) return t.skip("build the Windows helper first");
  // 只运行已编译的纯判断。无密钥槽、服务启动或联网。
  const probe = `
    $ErrorActionPreference = 'Stop'
    $type = [Reflection.Assembly]::LoadFile($env:PAYSWAP_TEST_HELPER).GetType('PayswapBrokerPeerHelper.Program', $true)
    $get = $type.GetMethod('StripeGetPathAllowed', [Reflection.BindingFlags]'NonPublic,Static')
    $post = $type.GetMethod('StripeRefundPostAllowed', [Reflection.BindingFlags]'NonPublic,Static')
    $id = 'a' * 64
    $account = 'acct_1J2RefundEvidence'
    $key = 'sk_test_' + ('a' * 32)
    $body = 'charge=ch_Example1&amount=500&metadata%5Bpayswap_operation_id%5D=op&metadata%5Bpayswap_leg_id%5D=leg' +
      '&metadata%5Bpayswap_authorization_id%5D=grant&metadata%5Bpayswap_intent_id%5D=intent&metadata%5Bpayswap_idempotency_key%5D=' + $id
    foreach ($path in @('/v1/refunds/re_Receipt1','/v1/refunds','/v1/checkout/sessions/cs_test_checkout')) {
      if (!$get.Invoke($null, @($path))) { throw "expected allowed GET $path" }
    }
    foreach ($path in @('/v1/refunds/', '/v1/refunds/re_', '/v1/refunds/ch_bad', '/v1/refunds/re_a/b', '/v1/refunds/re_a%2fb')) {
      if ($get.Invoke($null, @($path))) { throw "unexpected GET $path" }
    }
    if (!$post.Invoke($null, @($key,$account,$id,$body))) { throw 'valid refund rejected' }
    if ($post.Invoke($null, @('sk_live_fixture',$account,$id,$body))) { throw 'accepted live key' }
    if ($post.Invoke($null, @($key,'bad',$id,$body))) { throw 'accepted malformed account' }
    if ($post.Invoke($null, @($key,$account,('b' * 64),$body))) { throw 'idempotency mismatch' }
    foreach ($bad in @(($body + '&amount=600'), ($body + '&reverse_transfer=true'),
      $body.Replace('amount=500&',''), $body.Replace('amount=500','amount=0'),
      $body.Replace('charge=ch_','payment_intent=pi_'), $body.Replace('charge=ch_', 'charge=re_'))) {
      if ($post.Invoke($null, @($key,$account,$id,$bad))) { throw 'unsafe form' }
    }
  `;
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", probe], {
    encoding: "utf8", windowsHide: true, env: { ...process.env, PAYSWAP_TEST_HELPER: HELPER },
  });
  assert.equal(result.status, 0, result.stderr || String(result.error));
});
