/**
 * ADR-P2-3 custodian 桥的桌面 main 侧实现（helper 客户端 spawn 封装）。
 *
 * 法则（normative；违反即实现缺陷）：
 *   - 密钥只经 stdin 进托管（`--custodian-push`，可选 `--slot <名>` —— v1.1
 *     命名槽：槽名 = 凭据存储键；缺省 = 旧版单槽，wire 行为逐字不变）——
 *     argv/env 永不带秘密（槽名不是秘密：providerId + 随机连接 id + 种类）；
 *   - 有界只读代理 GET（`--custodian-get --path`，可选 `--slot`）—— 路径闭集
 *     在服务端强制；缺省槽 = 旧版单槽；
 *   - revoke 清托管（`--custodian-drop`，可选 `--slot`）—— 失败必须上抛
 *     （撤销不谎报成功）；
 *   - 注册（`--custodian-register`）自报父 pid —— 父 = electron main（本进程
 *     spawn）；服务端以内核事实核验映像 + 父链。
 *   - **fail-closed**（ADR-P2-3 A3）：托管不可用 = 显式 inactive 状态 + typed
 *     `custodian_unavailable` 错误 —— 绝不静默回退 legacy 凭据存储。活性判定
 *     不是端点文件存在（陈旧文件 ≠ 服务存活），而是注册握手的成功（管道 +
 *     token + 门全过 —— 服务真活着的内核证据）。
 *
 * helper 客户端退出码契约（Program.cs CustodianClient）：
 *   0 = 成功（stdout = reply JSON）；70 = 门拒绝（EOF 无应答）；71 = 服务不可达
 *   （端点缺席/管道连接失败）；72 = 协议失败（畸形/缺失应答）；1 = 用法错误。
 *   push/drop/register 以 reply `ok:true` 为成功 —— 服务端 push 已含「写 blob →
 *   回读验证 → 才应答」的持久纪律，客户端绝不为 ok:false 谎报成功。
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { getAppConfigDir } from "@zcode/services/node";
import {
  createPayswapCustodianUnavailableError,
  type PayswapCustodianAuthorityOutcome,
  type PayswapCustodianBridge,
} from "@zcode/services/node";
import { PAYSWAP_BROKER_HELPER_PATH_ENV_KEY } from "@zcode/shared/payswap";
import { resolvePayswapBrokerPeerHelperSupply } from "./brokerPeerHelperSupply.js";
import { app } from "electron";

/** J-MVP-11 架构行修复：isPackaged 内联（bare electron import —— 模块法则允许；
 * desktop-payswap 未声明依赖 desktop 模块文件 desktopElectronApp.js）。语义与
 * desktopElectronApp.isElectronAppPackaged 逐字同源。 */
function isElectronAppPackaged(): boolean {
  return (
    (app as unknown as { isPackaged?: boolean } | undefined)?.isPackaged === true
  );
}

/** 服务的端点文件（服务启动即写；SYSTEM + 当前用户 RW —— 与管道 DACL 同面）。 */
const CUSTODIAN_ENDPOINT_FILE = "C:\\ProgramData\\payswap\\custodian-endpoint.json";
const CLIENT_TIMEOUT_MS = 45_000;

/** helper 客户端稳定退出码（与 Program.cs 契约逐字对应）。
 *  0=成功；70=门拒；71=服务不可达；72=协议失败/未证实；其它=spawn 超时/内部
 *  错误 —— 桥面把一切非零统一映射 typed custodian_unavailable（A5/F3 收口）。 */
const EXIT_GATE_REFUSED = 70;
const EXIT_SERVICE_UNREACHABLE = 71;

function resolveHelperPath(): string | null {
  // J-MVP-5（installed-app 修复）：打包态必须解析 resourcesPath/payswap-broker-peer
  //（缺陷根因 = 本面从未传 isPackaged —— 打包应用只搜 dev bundled-tools 候选，
  // 托管装配恒 inactive，真实安装应用上托管凭据永不生效）。dev 行为逐字不变。
  const supply = resolvePayswapBrokerPeerHelperSupply({
    isPackaged: isElectronAppPackaged(),
    resourcesPath: process.resourcesPath,
  });
  const helperPath = supply[PAYSWAP_BROKER_HELPER_PATH_ENV_KEY];
  return helperPath !== undefined && existsSync(helperPath) ? helperPath : null;
}

export interface CustodianClientResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** v1.1 命名槽的 argv 面（槽名 = 凭据存储键 —— 非秘密：provider + 随机连接 id + 种类）。 */
export type CustodianClientSlotArg = { readonly slot?: string };

/** spawnSync 封装（超时 = 45s 上限；windowsHide；stderr 只含稳定码）。 */
function runClient(
  helperPath: string,
  args: string[],
  options?: { stdin?: string },
): CustodianClientResult {
  const result = spawnSync(helperPath, args, {
    encoding: "utf8",
    timeout: CLIENT_TIMEOUT_MS,
    ...(options?.stdin !== undefined ? { input: options.stdin } : {}),
    windowsHide: true,
  });
  return {
    exitCode: result.status ?? (result.error ? 1 : 0),
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

/** 槽 argv（缺省 = 旧版单槽 —— 不加任何参数，wire 行为逐字不变）。 */
function slotArgs(slot?: string): string[] {
  return slot !== undefined && slot.length > 0 ? ["--slot", slot] : [];
}

function hostArgs(host?: string): string[] {
  return host !== undefined && host.length > 0 ? ["--host", host] : [];
}

/** J-MVP-2（Fix B）：Stripe-Account 头的 argv 面（`acct_…` —— 非秘密读回身份；
 *  形状校验在服务端强制，本面只透传合法形状的值）。 */
function accountArgs(account?: string | null): string[] {
  return account !== undefined && account !== null && account.length > 0
    ? ["--account", account]
    : [];
}

type ClientReply = { ok?: boolean; registered?: number; status?: number; body?: string };

/** describe 应答的严格形状校验（v1.4/J-FIX-1 —— 信托边界：只有逐字段合法的元
 *  数据才离开本函数；wire recordedAt = unix 秒，桥面换算 ISO 8601；任何越界
 *  形状 = 伪造/漂移 → unavailable，绝不信托）。 */
function parseDescribeReply(stdout: string): PayswapCustodianAuthorityOutcome {
  let reply: {
    ok?: unknown;
    found?: unknown;
    meta?: unknown;
  };
  try {
    reply = JSON.parse(stdout) as typeof reply;
  } catch {
    return { kind: "unavailable", detail: "custodian describe reply is not JSON (hostile or drifted helper stdout)" };
  }
  if (reply.ok !== true || reply.found !== true) {
    // found:false / ok:false = 托管无该槽的可描述权威（未记录 / 已 drop / 槽非法）
    // —— 诚实缺席，不是不可用。
    return { kind: "absent" };
  }
  const meta = reply.meta;
  if (typeof meta !== "object" || meta === null) {
    return { kind: "unavailable", detail: "custodian describe reply carries no metadata object" };
  }
  const raw = meta as Record<string, unknown>;
  const slot = raw.slot;
  const credentialClass = raw.class;
  const mode = raw.mode;
  const revision = raw.revision;
  const recordedAt = raw.recordedAt;
  if (typeof slot !== "string" || slot.length === 0) {
    return { kind: "unavailable", detail: "custodian authority metadata slot is not a non-empty string" };
  }
  if (credentialClass !== "secret" && credentialClass !== "restricted" && credentialClass !== "unknown") {
    return { kind: "unavailable", detail: "custodian authority metadata carries an undocumented credential class" };
  }
  if (mode !== "test" && mode !== "live" && mode !== null) {
    return { kind: "unavailable", detail: "custodian authority metadata carries an undocumented environment" };
  }
  if (typeof revision !== "number" || !Number.isInteger(revision) || revision < 1) {
    return { kind: "unavailable", detail: "custodian authority metadata revision is not a positive integer" };
  }
  if (typeof recordedAt !== "number" || !Number.isFinite(recordedAt) || recordedAt <= 0) {
    return { kind: "unavailable", detail: "custodian authority metadata recordedAt is not a unix timestamp" };
  }
  return {
    kind: "described",
    metadata: {
      slot,
      credentialClass,
      mode,
      revision,
      recordedAt: new Date(recordedAt * 1000).toISOString(),
    },
  };
}

/** 解析 helper 的 stdout reply（畸形 = 协议失败）。 */
function parseReply(stdout: string): ClientReply {
  try {
    return JSON.parse(stdout) as ClientReply;
  } catch {
    throw new Error("custodian: malformed reply from helper client");
  }
}

/**
 * ADR-P2-3 托管装配结果（fail-closed 词汇 —— 无「undefined = 静默 legacy」形态）：
 * active = 注册握手成功（管道 + token + 映像/父链门全过）；inactive = 显式原因。
 */
export type DesktopCustodianProvisioning =
  | { state: "active"; bridge: PayswapCustodianBridge }
  | {
      state: "inactive";
      reason:
        | "endpoint-absent"
        | "helper-unavailable"
        | "service-unreachable"
        | "register-refused";
      detail: string;
    };

/** 数据操作 + 一次注册重试的共用执行器（服务重启后注册失效的恢复路径 —— 门
 *  依旧全核验，绝不放松）：exit 70（门拒）→ re-register → 重试恰一次 → 仍拒
 *  = typed 错误上抛。 */
function executeDataOp(
  helperPath: string,
  clientArgs: (extra: string[]) => string[],
  run: typeof runClient,
  opArgs: string[],
  options?: { stdin?: string },
): CustodianClientResult {
  const attempt = run(helperPath, clientArgs(opArgs), options);
  if (attempt.exitCode !== EXIT_GATE_REFUSED) return attempt;
  // 一次注册重试（服务重启 → 注册丢失；register = 全门注册，非放松）。
  const reRegister = run(helperPath, clientArgs(["--custodian-register"]));
  if (reRegister.exitCode !== 0) return attempt;
  return run(helperPath, clientArgs(opArgs), options);
}

/**
 * 构造 custodian 桥（fail-closed 词汇：托管缺席/门拒 = 显式 inactive 或 typed
 * 错误 —— 调用方不存在「undefined → legacy 回退」分支）。注册在装配时恰一次
 *（自报父 pid = electron main；映像/父链门在服务端以内核事实核验）。
 * 测试缝（与 runClient 同族、helper 客户端的 --endpoint-file console 缝同纪律）：
 * endpointFile / helperPath 可注入 —— 生产缺省恒为 CUSTODIAN_ENDPOINT_FILE 与
 * 真实供给解析（不变；隔离测试绝不触碰生产端点文件、也绝不依赖 staged 产物）。
 * v1.1：push/drop/get 接受可选槽名（凭据存储键）—— 缺省 = 旧版单槽。
 */
export function provisionDesktopCustodianBridge(
  options?: {
    runClient?: typeof runClient;
    endpointFile?: string;
    helperPath?: string;
  },
): DesktopCustodianProvisioning {
  const run = options?.runClient ?? runClient;
  const endpointFile = options?.endpointFile ?? CUSTODIAN_ENDPOINT_FILE;
  if (!existsSync(endpointFile)) {
    return {
      state: "inactive",
      reason: "endpoint-absent",
      detail: "custodian endpoint file is absent (service not installed or not running)",
    };
  }
  const helperPath = options?.helperPath ?? resolveHelperPath();
  if (helperPath === null) {
    return {
      state: "inactive",
      reason: "helper-unavailable",
      detail: "custodian helper binary is unavailable",
    };
  }
  const v2 = getAppConfigDir();
  const clientArgs = (extra: string[]): string[] => ["--v2", v2, ...extra];
  const registration = run(helperPath, clientArgs(["--custodian-register"]));
  if (registration.exitCode === EXIT_SERVICE_UNREACHABLE) {
    return {
      state: "inactive",
      reason: "service-unreachable",
      detail: "custodian pipe did not accept a registration (service not running)",
    };
  }
  if (registration.exitCode !== 0) {
    return {
      state: "inactive",
      reason: "register-refused",
      detail:
        "custodian registration was refused (identity gate); reason=" +
        registration.stderr.trim(),
    };
  }
  function profileInput(input:import("@zcode/shared/payswap").CustomPspProvisionInput) {
      const fields = [
        input.policyDigest, input.bindingDigest, input.expiresAt, input.apiOrigin,
        input.checkoutPath, input.lookupPath, input.region, input.currency,
        input.exponent, input.unit, input.maxAmountMinor, input.merchant,
        input.knownReference, input.writeReference, input.writeAmount, input.writeCurrency,
        input.writeEmail, input.writeRedirect, input.redirectUrl, input.sandboxKeyPrefix,
        input.secret,
      ];
      // Signed no-input credential check and account id path ride as two trailing fields.
      if (input.credentialCheckPath) fields.push(input.credentialCheckPath, input.accountIdPath ?? "");
      if (fields.some((v) => typeof v !== "string" || /[\r\n]/.test(v))) {
        throw new Error("Invalid custom PSP credential profile");
      }
      if (!input.secret.startsWith(input.sandboxKeyPrefix)) {
        throw new Error("Sandbox API key does not match the required test prefix");
      }
      return {stdin:Buffer.from(fields.join("\n"),"utf8").toString("base64")};
  }
  function customReply(result:CustodianClientResult, op:"proof"|"checkout"|"read") {
    if (result.exitCode !== 0) throw new Error("Sandbox account unavailable");
    const reply = parseReply(result.stdout) as ClientReply & {merchant?:string;proofReference?:string;country?:string;
      payload?:string;proofKind?:string;fingerprint?:string;knownPayload?:string;missingMessageDigest?:string};
    if (reply.status === 400) {
      if (op !== "read" || !reply.merchant || !reply.country || reply.proofReference !== "" ||
          reply.payload !== undefined || typeof reply.missingMessageDigest !== "string" ||
          !/^[0-9a-f]{64}$/.test(reply.missingMessageDigest))
        throw new Error("Invalid lookup result");
      return {status:400, merchant:reply.merchant, country:reply.country, proofReference:"", body:"",
        missingMessageDigest:reply.missingMessageDigest};
    }
    const credentialCheck = op === "proof" && reply.proofKind === "credential";
    if ((reply.status === 401 || reply.status === 403) && op !== "checkout")
      return {status:reply.status,merchant:"",proofReference:"",country:reply.country ?? "",body:""};
    if (!reply.status || !reply.payload || !reply.country || typeof reply.merchant !== "string" ||
        (op !== "proof" && !reply.merchant) || typeof reply.proofReference !== "string" ||
        (op === "proof" && !credentialCheck && !reply.proofReference))
      throw new Error("Reviewed sandbox profile unavailable");
    const decode = (encoded:string) => new TextDecoder("utf-8",{fatal:true}).decode(Buffer.from(encoded,"base64"));
    return {status:reply.status,merchant:reply.merchant,proofReference:reply.proofReference,
      country:reply.country,body:decode(reply.payload),
      ...(credentialCheck ? {proofKind:"credential"} : {}),
      ...(op === "proof" && reply.fingerprint ? {fingerprint:reply.fingerprint} : {}),
      ...(credentialCheck && reply.knownPayload ? {knownBody:decode(reply.knownPayload)} : {})};
  }
  const bridge: PayswapCustodianBridge = {
    async probeCustomPsp(input) {
      const result = executeDataOp(helperPath,clientArgs,run,["--custodian-custom-psp-probe"],profileInput(input));
      return customReply(result,"proof");
    },
    async provisionCustomPsp(input) {
      if (!input.merchant) throw new Error("Unverified merchant");
      const result = run(helperPath,clientArgs(["--custodian-custom-psp-provision"]),profileInput(input));
      if (result.exitCode !== 0 || parseReply(result.stdout).ok !== true)
        throw new Error("Could not store the sandbox credential in the Windows vault");
    },
    async customPsp(input) {
      const fields = [input.policyDigest, input.bindingDigest, input.op,
        input.op === "proof" ? "" : input.reference, input.op === "proof" ? "" : input.merchant,
        input.op === "checkout" ? input.amountMinor : "", input.op === "checkout" ? input.currency : "",
        input.op === "checkout" ? input.email ?? "" : ""];
      if (fields.some(value => typeof value !== "string" || /[\r\n]/.test(value))) throw new Error("Invalid PSP request");
      const options = {stdin: Buffer.from(fields.join("\n"),"utf8").toString("base64")};
      const args = ["--custodian-custom-psp"];
      // A lost response is not permission to re-register and repeat an accepted checkout.
      const result = input.op === "checkout" ? run(helperPath, clientArgs(args),options)
        : executeDataOp(helperPath,clientArgs,run,args,options);
      return customReply(result,input.op);
    },
    async push(key: string, slot?: string): Promise<void> {
      const attempt = executeDataOp(
        helperPath,
        clientArgs,
        run,
        ["--custodian-push", ...slotArgs(slot)],
        { stdin: key },
      );
      if (attempt.exitCode !== 0) {
        // A5/F3 税法收口：任何非零退出（门拒 70 / 不可达 71 / 协议失败 72 /
        // spawn 超时或 helper 内部错误）一律映射 typed custodian_unavailable
        // —— 绝不把非 0/70/71/72 的结局掉进通用 malformed-reply 词汇。
        throw createPayswapCustodianUnavailableError(
          "custodian push failed (exit=" + attempt.exitCode + " reason=" + attempt.stderr.trim() + ")",
        );
      }
      const reply = parseReply(attempt.stdout);
      if (reply.ok !== true) {
        throw createPayswapCustodianUnavailableError(
          "custodian push was not confirmed by the service (ok:false)",
        );
      }
    },
    async get(path: string, slot?: string, host?: string, account?: string): Promise<{ status: number; body: string }> {
      const attempt = executeDataOp(helperPath, clientArgs, run, [
        "--custodian-get",
        "--path",
        path,
        ...slotArgs(slot),
        ...hostArgs(host),
        // J-MVP-2（Fix B）：可选 Stripe-Account（服务端形状校验 → 只进该头）。
        ...accountArgs(account),
      ]);
      if (attempt.exitCode !== 0) {
        // 传输面失败 → status 0（runtime 映射 502 → adapter typed unavailable），
        // 不上抛：读面语义 = unavailable，不是崩溃。
        return { status: 0, body: "custodian-unavailable" };
      }
      const reply = parseReply(attempt.stdout);
      return { status: reply.status ?? 0, body: reply.body ?? "" };
    },
    /** J-MVP-2（Fix B）：Stripe 写面托管 POST（Checkout Session create —— 服务端
     *  仅限 Checkout 与受限测试退款；Bearer 从槽现读，明文绝不经桌面；
     *  Idempotency-Key/Stripe-Account 形状校验后只进对应头）。有应答的 4xx/5xx 以
     *  status 透传（适配器按结局映射）；传输面失败/门拒 → status 0 语义（unknown
     *  ≠ failed —— 可能已生效的 POST 绝不报失败）。 */
    async stripePost(input: {
      readonly path: string;
      readonly slot: string;
      readonly account: string | null;
      readonly idempotencyKey: string;
      readonly body: string;
    }): Promise<{ status: number; body: string }> {
      const attempt = executeDataOp(helperPath, clientArgs, run, [
        "--custodian-stripe-post",
        "--path",
        input.path,
        ...slotArgs(input.slot),
        ...accountArgs(input.account),
        "--idempotency-key",
        input.idempotencyKey,
        "--body",
        input.body,
      ]);
      if (attempt.exitCode !== 0) {
        return { status: 0, body: "custodian-unavailable" };
      }
      const reply = parseReply(attempt.stdout);
      return { status: reply.status ?? 0, body: reply.body ?? "" };
    },
    /** v1.2 PayPal token 交换代理（URL 闭集在服务端强制；Basic 从两槽现读 ——
     *  明文绝不经桌面）。有应答的 4xx/5xx 以 status 透传（适配器按结局映射）；
     *  传输面失败/门拒 → status 0 语义（读面 unavailable，不崩溃）。 */
    async post(url: string, userSlot: string, passSlot: string, body: string): Promise<{ status: number; body: string }> {
      const attempt = executeDataOp(helperPath, clientArgs, run, [
        "--custodian-post",
        "--url",
        url,
        "--user-slot",
        userSlot,
        "--pass-slot",
        passSlot,
        "--body",
        body,
      ]);
      if (attempt.exitCode !== 0) {
        return { status: 0, body: "custodian-unavailable" };
      }
      const reply = parseReply(attempt.stdout);
      return { status: reply.status ?? 0, body: reply.body ?? "" };
    },
    /** v1.3 token+data 代理：token 交换 + 数据 GET 都在服务端完成（access_token
     *  瞬态绝不出代理）。dataUrl 闭集在服务端强制。 */
    async paystackPost(input: {
      readonly path: string;
      readonly slot: string;
      readonly body: string;
    }): Promise<{ status: number; body: string }> {
      const attempt = executeDataOp(helperPath, clientArgs, run, [
        "--custodian-paystack-post",
        "--path",
        input.path,
        ...slotArgs(input.slot),
        "--body",
        input.body,
      ]);
      if (attempt.exitCode !== 0) {
        return { status: 0, body: "custodian-unavailable" };
      }
      const reply = parseReply(attempt.stdout);
      return { status: reply.status ?? 0, body: reply.body ?? "" };
    },
    async paypalSandboxPost(input: {
      readonly tokenUrl: string;
      readonly userSlot: string;
      readonly passSlot: string;
      readonly path: string;
      readonly idempotencyKey: string;
      readonly body: string;
    }): Promise<{ status: number; body: string }> {
      const attempt = executeDataOp(helperPath, clientArgs, run, [
        "--custodian-paypal-sandbox-post",
        "--token-url",
        input.tokenUrl,
        "--user-slot",
        input.userSlot,
        "--pass-slot",
        input.passSlot,
        "--path",
        input.path,
        "--idempotency-key",
        input.idempotencyKey,
        "--body",
        input.body,
      ]);
      if (attempt.exitCode !== 0) {
        return { status: 0, body: "custodian-unavailable" };
      }
      const reply = parseReply(attempt.stdout);
      return { status: reply.status ?? 0, body: reply.body ?? "" };
    },
    async privyRequest(input: {
      readonly method: "GET" | "POST";
      readonly path: string;
      readonly appId: string;
      readonly secretSlot: string;
      readonly authSlot?: string;
      readonly idempotencyKey?: string;
      readonly body?: string;
      readonly sign?: boolean;
    }): Promise<{ status: number; body: string }> {
      const opArgs: string[] = [
        "--custodian-privy-request",
        "--method",
        input.method,
        "--path",
        input.path,
        "--app-id",
        input.appId,
        "--secret-slot",
        input.secretSlot,
      ];
      if (input.authSlot) opArgs.push("--auth-slot", input.authSlot);
      if (input.idempotencyKey) opArgs.push("--idempotency-key", input.idempotencyKey);
      if (input.body !== undefined) opArgs.push("--body", input.body);
      if (input.sign) opArgs.push("--sign", "1");
      const attempt = executeDataOp(helperPath, clientArgs, run, opArgs);
      if (attempt.exitCode !== 0) {
        return { status: 0, body: "custodian-unavailable" };
      }
      const reply = parseReply(attempt.stdout);
      return { status: reply.status ?? 0, body: reply.body ?? "" };
    },
        async tokenGet(tokenUrl: string, userSlot: string, passSlot: string, dataUrl: string): Promise<{ status: number; body: string }> {
      const attempt = executeDataOp(helperPath, clientArgs, run, [
        "--custodian-token-get",
        "--token-url", tokenUrl,
        "--user-slot", userSlot,
        "--pass-slot", passSlot,
        "--data-url", dataUrl,
      ]);
      if (attempt.exitCode !== 0) {
        return { status: 0, body: "custodian-unavailable" };
      }
      const reply = parseReply(attempt.stdout);
      return { status: reply.status ?? 0, body: reply.body ?? "" };
    },
    async drop(slot?: string): Promise<void> {
      const attempt = executeDataOp(
        helperPath,
        clientArgs,
        run,
        ["--custodian-drop", ...slotArgs(slot)],
      );
      if (attempt.exitCode !== 0) {
        // A5/F3 同款收口：非零退出一律 typed（撤销不谎报成功）。
        throw createPayswapCustodianUnavailableError(
          "custodian drop failed (exit=" + attempt.exitCode + " reason=" + attempt.stderr.trim() + ")",
        );
      }
      const reply = parseReply(attempt.stdout);
      if (reply.ok !== true) {
        throw createPayswapCustodianUnavailableError(
          "custodian drop was not confirmed by the service (ok:false)",
        );
      }
    },
    /** v1.4（J-FIX-1）：托管自有凭据权威元数据读取（与 push/get/drop 同一执行器
     *  与注册重试路径 —— 无第二通道）。非零退出 / 畸形 / 越界形状 = unavailable
     *  （读面语义 unavailable，不崩溃、绝不信托）；found:false / ok:false =
     *  absent（诚实缺席）。槽名是唯一 argv 携带面（非秘密）；stdin 恒空。 */
    async describe(slot: string): Promise<PayswapCustodianAuthorityOutcome> {
      const attempt = executeDataOp(helperPath, clientArgs, run, ["--custodian-describe", ...slotArgs(slot)]);
      if (attempt.exitCode !== 0) {
        return {
          kind: "unavailable",
          detail: "custodian describe failed (exit=" + attempt.exitCode + " reason=" + attempt.stderr.trim() + ")",
        };
      }
      return parseDescribeReply(attempt.stdout);
    },
  };
  return { state: "active", bridge };
}

/** 服务的安装/卸载 CLI（elevated 一次性操作经 UAC 提权运行本 helper 的模式）。 */
export function custodianServiceInstall(electronImage: string, clientHelperPath?: string): void {
  const helperPath = resolveHelperPath();
  if (helperPath === null) throw new Error("custodian: helper binary unavailable");
  const args = ["--svc-install", "--image", electronImage];
  // 客户端 helper = main 将 spawn 的 bundled-tools 之二进制（服务端核验其精确
  // 映像 —— 门事实与客户端事实同源）。
  if (clientHelperPath !== undefined) args.push("--client-helper", clientHelperPath);
  spawnSync(helperPath, args, { stdio: "inherit", windowsHide: true });
}

export function custodianServiceUninstall(): void {
  const helperPath = resolveHelperPath();
  if (helperPath === null) throw new Error("custodian: helper binary unavailable");
  spawnSync(helperPath, ["--svc-uninstall"], { stdio: "inherit", windowsHide: true });
}

export const custodianEndpointFile = CUSTODIAN_ENDPOINT_FILE;
