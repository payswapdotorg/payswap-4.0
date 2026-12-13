/**
 * PaySwap P8 wave J continuation J-FIX-1 —— 桌面桥客户端 `describe` 的 **wire
 * 法则**（TL handoff 2026-12-13 §4 J-FIX-1；custodianClient.ts 的 helper 客户端
 * 封装半）。服务边界事实（describe op 的真实管道行为）由
 * `scripts/payswap/security/custodian-service-probe.cjs` 的 describe 检查在原生
 * Windows 上钉死；本电池钉两端接合面（argv 契约 + 应答解析 + 敌意 stdout）。
 *
 * 被测法则：
 * 1. **argv 契约**：`--custodian-describe --slot <存储键>`（slot 非秘密 ——
 *    provider + 随机连接 id + 种类）；argv/stdin 绝不带秘密材料。
 * 2. **退出码契约**（与 push/drop 同款）：0 = 解析应答；70（门拒）/71（不可达）/
 *    72（协议失败）/其它 = `{kind:"unavailable"}`（读面语义 unavailable，不崩溃、
 *    不上抛）。exit 70 → 恰一次全门 re-register 重试（既有恢复路径共用）。
 * 3. **应答解析**：`ok:true, found:true` → `{kind:"described", metadata}`，元数据
 *    严格形状校验（class/mode/revision/recordedAt/slot 逐字段；任何越界形状 =
 *    伪造/漂移 → `{kind:"unavailable"}`，**绝不信托**）；`ok:true, found:false`
 *    或 `ok:false` → `{kind:"absent"}`（托管无可描述权威 —— 诚实缺席）。
 * 4. **recordedAt 换算**：服务端 wire = unix 秒（非秘密）→ 桥面 ISO 8601。
 * 5. **注册豁免面**：describe 走 executeDataOp 共用执行器 —— 门拒重试路径与
 *    push/get/drop 完全一致（无第二条通道）。
 */

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { setDataBaseDir } from "@zcode/services/node";
import { provisionDesktopCustodianBridge, type CustodianClientResult } from "../src/main/payswap/custodianClient.js";

const createdDirs: string[] = [];

afterAll(async () => {
  for (const dir of createdDirs) {
    await rm(dir, { recursive: true, force: true });
  }
});

let dataDir: string;
let endpointFile: string;
let helperPath: string;
const SLOT = "payswap:psp:stripe:77777777-7777-4777-8777-000000000001:api-key";

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "payswap-w1-describe-"));
  createdDirs.push(dataDir);
  setDataBaseDir(dataDir);
  endpointFile = join(dataDir, "custodian-endpoint.json");
  await writeFile(
    endpointFile,
    JSON.stringify({ pipe: "payswap-w1-describe-test", token: "t".repeat(64) }),
    "utf8",
  );
  helperPath = process.execPath;
});

type Call = { args: string[]; stdin?: string };

/** 按命令脚本应答的 runClient 假体（provisioning 电池同族 —— 记录调用、按序弹出）。 */
function scriptedRunClient(
  script: Array<{ exitCode: number; stdout?: string }>,
): { run: (helperPath: string, args: string[], options?: { stdin?: string }) => CustodianClientResult; calls: Call[] } {
  const calls: Call[] = [];
  let n = 0;
  const run = (_helperPath: string, args: string[], options?: { stdin?: string }): CustodianClientResult => {
    calls.push({ args, ...(options?.stdin !== undefined ? { stdin: options.stdin } : {}) });
    const next = script[Math.min(n, script.length - 1)]!;
    n += 1;
    return { exitCode: next.exitCode, stdout: next.stdout ?? "", stderr: "" };
  };
  return { run, calls };
}

/** 装配一个注册成功的桥（恰一次 provision —— register = calls[0]，数据 op = calls[1]）。 */
function provision(run: (helperPath: string, args: string[], options?: { stdin?: string }) => CustodianClientResult) {
  const provisioning = provisionDesktopCustodianBridge({ runClient: run, endpointFile, helperPath });
  if (provisioning.state !== "active") {
    throw new Error(`provisioning must be active: ${JSON.stringify(provisioning)}`);
  }
  return provisioning.bridge;
}

/** 2026-12-13T12:00:00Z 的 unix 秒（服务端 wire 形状）。 */
const RECORDED_AT_UNIX = 1797163200;

function metaReply(overrides: Record<string, unknown> = {}, metaOverrides: Record<string, unknown> = {}): string {
  const meta: Record<string, unknown> = {
    slot: SLOT,
    class: "secret",
    mode: "test",
    revision: 2,
    recordedAt: RECORDED_AT_UNIX,
    ...metaOverrides,
  };
  return JSON.stringify({ v: 1, ok: true, found: true, meta, ...overrides });
}

describe("custodian bridge describe — wire law (J-FIX-1)", () => {
  it("arm 1: describe sends --custodian-describe --slot (never the secret) and parses a found reply into ISO metadata", async () => {
    const { run, calls } = scriptedRunClient([
      { exitCode: 0, stdout: JSON.stringify({ v: 1, ok: true, registered: 1 }) },
      { exitCode: 0, stdout: metaReply() },
    ]);
    const bridge = provision(run);
    const outcome = await bridge.describe(SLOT);
    expect(outcome).toEqual({
      kind: "described",
      metadata: {
        slot: SLOT,
        credentialClass: "secret",
        mode: "test",
        revision: 2,
        recordedAt: "2026-12-13T12:00:00.000Z",
      },
    });
    const dataCall = calls[1]!;
    expect(dataCall.args).toContain("--custodian-describe");
    const slotIndex = dataCall.args.indexOf("--slot");
    expect(dataCall.args[slotIndex + 1]).toBe(SLOT);
    expect(dataCall.stdin).toBeUndefined();
    for (const arg of dataCall.args) {
      expect(arg.toLowerCase()).not.toContain("sk_test_");
      expect(arg.toLowerCase()).not.toContain("secret-key-material");
    }
    expect(dataCall.args.indexOf("--custodian-register")).toBe(-1);
  });

  it("arm 7 (wire): found:false and ok:false both answer absent — the custodian holds no describable authority", async () => {
    for (const stdout of [JSON.stringify({ v: 1, ok: true, found: false }), JSON.stringify({ v: 1, ok: false, error: "slot-invalid" })]) {
      const { run } = scriptedRunClient([
        { exitCode: 0, stdout: JSON.stringify({ v: 1, ok: true, registered: 1 }) },
        { exitCode: 0, stdout },
      ]);
      const bridge = provision(run);
      expect(await bridge.describe(SLOT)).toEqual({ kind: "absent" });
    }
  });

  it("arm 2 (wire): every non-zero exit — including gate-refused 70 after a failed re-register retry — answers unavailable", async () => {
    for (const [exitCode, registerExit] of [[70, 70], [71, 0], [72, 0], [1, 0]] as const) {
      const { run, calls } = scriptedRunClient([
        { exitCode: 0, stdout: JSON.stringify({ v: 1, ok: true, registered: 1 }) },
        { exitCode, stdout: "" },
        { exitCode: registerExit, stdout: JSON.stringify({ v: 1, ok: true, registered: 1 }) },
        { exitCode, stdout: "" },
      ]);
      const bridge = provision(run);
      const outcome = await bridge.describe(SLOT);
      expect(outcome, `exit ${exitCode}`).toMatchObject({ kind: "unavailable" });
      if (exitCode === 70) {
        // 门拒 → 恰一次全门 re-register 重试 → 仍拒 = unavailable（共用执行器）。
        expect(calls.some((call) => call.args.includes("--custodian-register"))).toBe(true);
      }
    }
  });

  it("arm 8 (wire): a hostile or malformed stdout is never trusted — unavailable, not a crash, not authority", async () => {
    for (const stdout of [
      "not json at all",
      "",
      JSON.stringify({ v: 1, ok: true, found: true }),
      metaReply({}, { class: "root" }),
      metaReply({}, { class: 7 }),
      metaReply({}, { mode: "staging" }),
      metaReply({}, { revision: 0 }),
      metaReply({}, { revision: "two" }),
      metaReply({}, { recordedAt: "yesterday" }),
      metaReply({}, { slot: "" }),
      metaReply({}, { slot: 42 }),
    ]) {
      const { run } = scriptedRunClient([
        { exitCode: 0, stdout: JSON.stringify({ v: 1, ok: true, registered: 1 }) },
        { exitCode: 0, stdout },
      ]);
      const bridge = provision(run);
      const outcome = await bridge.describe(SLOT);
      expect(outcome, `stdout=${stdout.slice(0, 60)}`).toMatchObject({ kind: "unavailable" });
    }
  });

  it("arm 3/9 (wire): the gate-refused retry path re-registers once and succeeds — no second describe channel", async () => {
    const { run, calls } = scriptedRunClient([
      { exitCode: 0, stdout: JSON.stringify({ v: 1, ok: true, registered: 1 }) },
      { exitCode: 70, stdout: "" },
      { exitCode: 0, stdout: JSON.stringify({ v: 1, ok: true, registered: 1 }) },
      { exitCode: 0, stdout: metaReply({}, { revision: 1 }) },
    ]);
    const bridge = provision(run);
    const outcome = await bridge.describe(SLOT);
    expect(outcome).toMatchObject({ kind: "described", metadata: { revision: 1 } });
    expect(calls[2]!.args).toContain("--custodian-register");
    expect(calls[3]!.args).toContain("--custodian-describe");
  });
});
