/**
 * PaySwap P2.2 —— 账户运行时生产装配（deliverable 06 §2.2「Single writer: the
 * account service」的生产装配半；ADR-P2-1 后续切片）。
 *
 * 法则（normative；违反即实现缺陷）：
 * 1. **单一账户服务实例**：本模块创建**恰一个** `PayswapAccountService`（连接记录
 *    与 PSP 秘密的唯一写者），broker 的两个 reader 面（`accountOverviewReader` =
 *    listConnections、`accountDetailReader` = getOverviewData）绑定到**同一实例**
 *    —— 概览/详图数据与状态机写路径永不出现第二个写者。
 * 2. **凭据通道交付**（Gate E2 §5.2「the `ZCODE_PAYSWAP_PSP_KEY` host-env key
 *    contract as the single source between the desktop writer and the services
 *    reader」）：本模块只消费 env（缺省 process.env）—— safeStorage 解包键由
 *    desktop main 经 hostProcessLocalEnv 交付；env 缺席时装配**照常完成**，拒绝
 *    发生在操作面（connect/load 的 Gate E2 typed 拒绝 —— fail-closed，不猜）。
 * 3. **adapter 装配**：真实 Stripe 读回 adapter + 只读数据 adapter（slice 3/4）
 *    接进账户服务（doc 06 §2.9 provider 运行时；P2 = [stripe]，P3 起 per-provider
 *    追加）。transport 经 `ApiClient`（缺省 = globalThis.fetch + AbortController
 *    超时执行 —— 两 adapter 同款缺省）。
 * 4. **IO 全注入**：env、store 路径、transport、时钟与 ID 铸造全部可注入 ——
 *    法则级测试无网络、无真实 home。缺省值即生产值。
 * 5. **reader 面零转换**：reader 直接返回服务的投影/detail（法则保证无秘密），
 *    本模块永不包装、永不缓存、永不重试（每次调用现读 —— broker dispatch 的
 *    注入面纪律）。
 * 6. **写能力证据读取半恰经本运行时（P8 wave J GAP-1）**：`writeCapabilityEvidence`
 *    是只读面 —— 与读回端口**同一凭据端口与同一 transport**（托管路径下经标记
 *    路由，宿主进程不持明文）；按连接现取 typed 证据或 null，永不写连接状态
 *    （单一写者不变）。写半的证据必须走本面：在宿主另起 fetch 会绕开托管通道。
 *    尚无证据模块的 provider（PayPal / Paystack）= 写半无证据（null，不猜）。
 * 7. **已安装 adapter 的账户路径经本运行时装配（P8.3）**：`installedAdapters` 在位时
 *    恰一个 `createPayswapInstalledAdapterAccounts` 绑到**同一个**连接记录 store 与
 *    账户服务（单一写者不变 —— namespaced provider 的连接/许可/证据刷新经账户服务），
 *    reader 面绑到同一账户半。缺席 = 路径不装配：reader 为 null、连接答 typed 拒绝
 *    —— 不发明账户、不发明 transport（发行版不注册 simulated 条目）。
 */

import type { ApiClient } from "@zcode/shared";
import type {
  PayswapAccountOverviewDetail,
  PayswapAdapterDestination,
  PayswapConnectionStatusProjection,
  PayswapResolvedTransaction,
} from "@zcode/shared/payswap";
import {
  PAYSWAP_PAYPAL_AUTH_SPEC,
  PAYSWAP_PAYSTACK_AUTH_SPEC,
  PAYSWAP_STRIPE_AUTH_SPEC,
  isPayswapExtensionProviderId,
  payswapPspSecretCredentialKey,
} from "@zcode/shared/payswap";
import { createCredentialService } from "../credential/credentialService.js";
import {
  CUSTODIAN_SECRET_MARKER,
  createCustodianRequiredRefusingCredentialPort,
  createPayswapAccountService,
  type PayswapAccountCredentialPort,
  type PayswapCustodianBridge,
} from "./accounts/accountService.js";
import { createPayswapConnectionRecordStore } from "./accounts/connectionRecordStore.js";
import { createCustomPspTransport } from "./customPspTransport.js";
import {
  createPayswapInstalledAdapterAccounts,
  type PayswapInstalledServiceAccounts,
} from "./accounts/installedAdapterAccounts.js";
import { createPayswapWriteCapabilityEvidenceReader } from "./accounts/writeCapabilityEvidenceReader.js";
import type { PayswapAdapterConsentStore } from "./adapterConsentStore.js";
import {
  createPayswapInstalledAdapterReader,
  type PayswapInstalledAdapterReader,
  type PayswapProfileReadTransport,
} from "./installedAdapterReader.js";
import type { PayswapProfileWriteTransport } from "./installedWriteAdapter.js";
import type { PayswapInstalledWritePath } from "./installedWriteRegistration.js";
import { readPayswapInstalledAccountWriteEvidence } from "./installedEligibility.js";
import type { PayswapInstalledReleaseStore } from "./installedReleaseStore.js";
import type { PayswapWriteCapabilityEvidence } from "./capability/writeCapabilityEvidence.js";
import { createPaystackAccountReadBackPort } from "./providers/paystack/readBackAccount.js";
import {
  createPaypalAccountReadBackPort,
  type PayswapPaypalCustodianTokenPost,
} from "./providers/paypal/readBackAccount.js";
import { createPaystackAccountDataReadPort } from "./providers/paystack/readAccountData.js";
import {
  createPaypalAccountDataReadPort,
  type PayswapPaypalCustodianTokenGet,
} from "./providers/paypal/readAccountData.js";
import { createPayswapAccountDataReadRouter } from "./providers/readAccountDataRouter.js";
import { createPayswapAccountReadBackRouter } from "./providers/readBackRouter.js";
import { createStripeAccountDataReadPort } from "./providers/stripe/readAccountData.js";
import { createStripeAccountReadBackPort } from "./providers/stripe/readBackAccount.js";
import { createStripeWriteCapabilityEvidencePort } from "./providers/stripe/writeCapabilityEvidence.js";
import { createStripeTransactionEvidencePort } from "./providers/stripe/transactionEvidence.js";
import { createPaypalSandboxInstalledTransport } from "./providers/paypal/sandboxInstalledTransport.js";
import { createPaystackSandboxInstalledTransport } from "./providers/paystack/sandboxInstalledTransport.js";
import {
  PAYSWAP_PAYPAL_SANDBOX_PROVIDER_ID,
  PAYSWAP_PAYSTACK_SANDBOX_PROVIDER_ID,
} from "./sandboxAdapterCatalogue.js";
import {
  readStripeRefundCapacity,
  type StripeRefundReceipt,
  type StripeRefundCapacity,
} from "./providers/stripe/refundCapacity.js";
import { createPaypalCapabilityEvidencePort } from "./providers/paypal/capabilityEvidence.js";

export interface PayswapAccountRuntimeDependencies {
  customPspPort?: import("@zcode/shared/payswap").CustomPspPort;
  customPspProvisionPort?: import("@zcode/shared/payswap").CustomPspProvisionPort;
  customPspProbePort?: import("@zcode/shared/payswap").CustomPspProbePort;
  /** host 进程 env（缺省 = process.env；`ZCODE_PAYSWAP_PSP_KEY` 的交付通道）。 */
  env?: NodeJS.ProcessEnv;
  /** 连接记录 store 路径（缺省 = 应用配置目录 + payswap-connections.json）。 */
  resolveStorePath?(): string;
  /** Stripe transport（缺省 = 两 adapter 的真实 fetch + 超时执行缺省）。 */
  apiClient?: ApiClient;
  /** Stripe API 基 URL（缺省 = 生产 https://api.stripe.com）。 */
  stripeApiBase?: string;
  /** Paystack API 基 URL（缺省 = 生产 https://api.paystack.co）。 */
  paystackApiBase?: string;
  /** ISO 时间源（缺省 = 真实时钟）。 */
  now?(): string;
  /** 连接 ID 铸造（缺省 = shared 法则）。 */
  mintConnectionId?(): string;
  /** ADR-P2-3 custodian 桥（在位 = 密钥只入托管；缺席 = 见 credentialCustody）。 */
  custodianBridge?: PayswapCustodianBridge;
  /**
   * ADR-P2-3 凭据保管政策（缺省 "legacy" = 既有直接路径不变）：
   * - "legacy"：桥缺席 → legacy 凭据端口（既有行为；Linux/测试臂）。
   * - "custodian-required"（Windows secured 路径）：托管缺席/注册被拒 →
   *   refusing 凭据端口（typed `custodian_unavailable` 拒绝）—— **绝不静默
   *   回退 legacy enc:v1 槽**；结构上不存在写入路径（fail-closed）。delete
   *   例外转发 legacy 删除（只删不写）：撤销永远可用并清理策略前残留。
   *   桥在位 → custodian 端口（push=save、load=标记、delete=legacy 清理）。
   */
  credentialCustody?: "legacy" | "custodian-required";
  /**
   * P8.3：已安装 adapter 的账户路径（法则 7）。在位 = 账户服务认识 namespaced provider，
   * 且 reader 面装配；缺席 = 路径不装配（reader 为 null，连接答 typed 拒绝）。
   */
  installedAdapters?: PayswapInstalledAdapterAssembly;
}

/**
 * ADR-P2-3 custodian 桥：桌面 main 注入的 helper 通道（push/get/drop）。在位时
 * accountService 走 custodian 分支 —— 密钥只进 custodian（SYSTEM 服务内存 + 其
 * SYSTEM-DPAPI blob），main 不持明文、不落 enc:v1 槽；Stripe GET 经有界代理。
 * 法则与标记常量住 accountService.js（单一事实源），此处类型转发。
 */
export type { PayswapCustodianBridge } from "./accounts/accountService.js";

/**
 * P8.3：已安装 adapter 的账户路径的宿主供给半。durable（installedReleases /
 * adapterConsents）、目录、服务账户与 transport 全部由宿主装配交付 —— 发行版不注册
 * simulated transport，也不发明任何服务账户。
 */
export interface PayswapInstalledAdapterAssembly {
  readonly installedReleases: Pick<PayswapInstalledReleaseStore, "resolve" | "activeReleases">;
  /** The host's catalogue. An installed release compiles only against it. */
  readonly catalogue: readonly PayswapAdapterDestination[];
  /** One per service whose accounts this host can hold. */
  readonly services: readonly PayswapInstalledServiceAccounts[];
  readonly consents: PayswapAdapterConsentStore;
  /** One per service and profile this host can serve. */
  readonly transports: readonly PayswapProfileReadTransport[];
  /**
   * One per service and write profile this host can serve. Absent, or empty, registers no
   * write adapter for any installed release: the distributable build supplies none.
   */
  readonly writeTransports?: readonly PayswapProfileWriteTransport[];
  /**
   * When true, the runtime assembles real non-simulated PayPal Sandbox and Paystack
   * Sandbox installed-adapter services, read/write transports, and transaction evidence
   * over this runtime's own connectionStore, credentialPort, custodianBridge, and apiClient.
   */
  readonly enableSandboxProviderTransports?: boolean;
  readonly paypalSandboxApiBase?: string;
}

export interface PayswapAccountRuntime {
  readonly stripeRefundCapacity?: (receipt: StripeRefundReceipt) => Promise<StripeRefundCapacity | null>;
  /** 账户服务（连接/撤销/证据刷新/概览 —— 唯一写者实例）。 */
  readonly accountService: ReturnType<typeof createPayswapAccountService>;
  /** broker 的概览 reader 面（listConnections 的绑定 —— 每次调用现读）。 */
  readonly accountOverviewReader: () => Promise<PayswapConnectionStatusProjection[]>;
  /** broker 的 detail reader 面（getOverviewData 的绑定 —— 每次调用现读）。 */
  readonly accountDetailReader: (connectionId: string) => Promise<PayswapAccountOverviewDetail>;
  /**
   * P8 wave J GAP-1 —— 写能力证据读取半（按连接现取 typed 证据或 null；只读，
   * 不写连接状态）。宿主的写路径供图半（resolver 工厂）经本面取写证据。
   */
  readonly writeCapabilityEvidence: (connectionId: string) => Promise<PayswapWriteCapabilityEvidence | null>;
  /**
   * J-FIX-2 —— 交易绑定证据读取半（reversal 类的事务级权威；凭据端口 + 托管路由
   * transport 与读回同一层 —— 秘密永不物化进宿主）。J-FIX-9：collection 目标的
   * 受信解析半住端口内（payment_intent 现读 → latest_charge → charge 现读）。
   * bound → 事务投影；unbound → owned:false 投影（门答 transaction_binding_invalid）；
   * auth-failed / unavailable / 连接缺席或撤销 → null（门答 transaction_binding_missing）。
   */
  readonly transactionEvidence: (input: {
    readonly connectionId: string;
    readonly providerId: string;
    readonly mode: "test" | "live";
    readonly canonicalKind: "charge" | "collection";
    readonly providerObjectId: string;
  }) => Promise<PayswapResolvedTransaction | null>;
  /**
   * P8.3：经已安装 adapter 的读面（`installedAdapters` 在位 = 装配；缺席 = null）。
   * read-only：三项决定每次现问，永不写连接状态（单一写者不变）。
   */
  readonly installedAdapterReader: PayswapInstalledAdapterReader | null;
  /**
   * P8.3：已安装 adapter 的写路径（同一记录 / 目录 / 账户半 / lookup，加宿主供给的写
   * transport）。写面每次构建注册表时在其上跑注册环。`installedAdapters` 缺席 = null。
   */
  readonly installedAdapterWrites: PayswapInstalledWritePath | null;
}

/**
 * 创建账户运行时（生产装配）。单一服务实例 + 两个绑定 reader 面；凭据通道经 env
 * 交付（法则 2）。本模块无 boot 副作用（懒装配 —— store/凭据文件按操作触达）。
 */

/** Authorization 头读取（HeadersInit 三形态；缺省 ""）。 */
function readAuthorizationHeader(init?: RequestInit): string {
  const headers = init?.headers;
  if (headers === undefined) return "";
  if (typeof Headers !== "undefined" && headers instanceof Headers) {
    return headers.get("Authorization") ?? "";
  }
  if (Array.isArray(headers)) {
    for (const [name, value] of headers) {
      if (name.toLowerCase() === "authorization") return value;
    }
    return "";
  }
  const record = headers as Record<string, string>;
  for (const [name, value] of Object.entries(record)) {
    if (name.toLowerCase() === "authorization") return value;
  }
  return "";
}

export function createPayswapAccountRuntime(
  dependencies: PayswapAccountRuntimeDependencies = {},
): PayswapAccountRuntime {
  const env = dependencies.env ?? process.env;
  const custodianBridge = dependencies.custodianBridge;
  const custodianRequired = dependencies.credentialCustody === "custodian-required";
  // legacy 凭据服务仅剩两用途：custodian-required 下 delete-only 撤销清理；
  // legacy 政策下的完整端口。custodian-required 下 load/save 永不触达它 ——
  // 不存在「托管缺席 → legacy 写入」的路径（A3 fail-closed，结构保证）。
  const legacyCredentialPort = createCredentialService({ env });
  // ADR-P2-3 custodian 凭据端口：save = push（connect 时恰一次，密钥入托管；
  // v1.1 槽 = 凭据存储键 —— 命名槽）；load = 占位标记 + 槽后缀（读取经标记
  // 路由 transport 转发托管代理 —— wrapper 从后缀解析槽）；delete = legacy
  // 删除（只删不写 —— 撤销清理 + 策略前残留清理；托管清除走 revoke 的逐槽
  // drop）。在位时 main 全程不持明文、不落 enc:v1 槽。
  const custodianCredentialPort: PayswapAccountCredentialPort = custodianBridge
    ? {
        // 占位密钥带 sk_test_ 前缀：adapter 的 mode 推导（derivePayswapSecretKeyMode）
        // 照常成立（P2 仅 test 模式连接）；真实 Bearer 由 custodian 服务端按槽补。
        // 槽后缀（":<存储键>"）供 wrapper 解析 —— 存储键非秘密（provider + 随机
        // 连接 id + 种类）。
        load: async (key: string) => `sk_test_${CUSTODIAN_SECRET_MARKER}:${key}`,
        save: async (key, value) => {
          await custodianBridge.push(value, key);
        },
        delete: (key) => legacyCredentialPort.delete(key),
      }
    : custodianRequired
      ? createCustodianRequiredRefusingCredentialPort({
          deleteOnlyDelete: (key) => legacyCredentialPort.delete(key),
        })
      : legacyCredentialPort;
  const connectionStore = createPayswapConnectionRecordStore({
    resolveStorePath: dependencies.resolveStorePath,
  });
  // ADR-P2-3：custodian 在位 → apiClient 包装为标记路由 transport —— 携占位
  // Bearer（"custodian-managed" + 可选槽后缀）的 GET 转发托管代理（服务端按槽
  // 补真 Bearer + 路径闭集 + pid 门）；其余 fetch 原样（行为不变）。代理应答以
  // status/body 重铸 Response（两 adapter 只消费 status/json —— 形状契约不变）。
  const apiClient: ApiClient | undefined = custodianBridge
    ? {
        async request(input, requestInit) {
          const url = typeof input === "string" ? input : input.toString();
          const auth = readAuthorizationHeader(requestInit);
          const markerIndex = auth.indexOf(CUSTODIAN_SECRET_MARKER);
          if (markerIndex < 0) {
            const fallback = dependencies.apiClient ?? { request: (i, r) => fetch(i, r) };
            return fallback.request(input, requestInit);
          }
          // v1.1 槽解析：标记后的 ":<存储键>" 后缀（load 编码）；无后缀 = 旧版
          // 单槽（旧桌面 wire 兼容）。
          const slot = auth.slice(markerIndex + CUSTODIAN_SECRET_MARKER.length).replace(/^:/, "");
          const parsed = new URL(url);
          const reply = await custodianBridge.get(parsed.pathname + parsed.search, slot, parsed.host);
          return new Response(reply.body, {
            status: reply.status === 0 ? 502 : reply.status,
          });
        },
      }
    : dependencies.apiClient;
  const readBackAccount = createPayswapAccountReadBackRouter({
    byProvider: {
      stripe: createStripeAccountReadBackPort({
        apiClient,
        accountUrl: dependencies.stripeApiBase
          ? `${dependencies.stripeApiBase.replace(/\/+$/, "")}/v1/account`
          : undefined,
      }),
      paystack: createPaystackAccountReadBackPort({
        // ADR-P2-3 纪律：custodian 通道是 Stripe 限定的（P2 已验收边界）——
        // Paystack 的标记路由包装同样无害（adapter 的装配防线在零网络触达下
        // typed 拒绝标记凭据），故传入同一 wrapper 保持单一 transport 面。
        apiClient,
        balanceUrl: dependencies.paystackApiBase
          ? `${dependencies.paystackApiBase.replace(/\/+$/, "")}/balance`
          : undefined,
      }),
      paypal: createPaypalAccountReadBackPort({
        // v1.2：托管 token 交换端口（PayPal 刷新在托管下经服务端双槽 Basic 完成；
        // URL 闭集服务端强制）。
        apiClient,
        custodianTokenPost: custodianBridge
          ? (params: { mode: "test" | "live"; clientSlot: string; secretSlot: string }) => custodianBridge.post(
              PAYSWAP_PAYPAL_AUTH_SPEC.acquisition.apiBaseUrl[params.mode] +
                PAYSWAP_PAYPAL_AUTH_SPEC.acquisition.tokenPath,
              params.clientSlot,
              params.secretSlot,
              "grant_type=client_credentials",
            )
          : undefined,
      }),
    },
  });
  // v1.3 托管 token+data 代理端口（PayPal 数据面托管臂；custodian token-get op）。
  const paypalTokenGet: PayswapPaypalCustodianTokenGet | undefined = custodianBridge
    ? (params) => custodianBridge.tokenGet(
        PAYSWAP_PAYPAL_AUTH_SPEC.acquisition.apiBaseUrl[params.mode] +
          PAYSWAP_PAYPAL_AUTH_SPEC.acquisition.tokenPath,
        params.clientSlot,
        params.secretSlot,
        params.dataUrl,
      )
    : undefined;
  const readAccountData = createPayswapAccountDataReadRouter({
    byProvider: {
      stripe: createStripeAccountDataReadPort({
        apiClient,
        apiBase: dependencies.stripeApiBase,
      }),
      paystack: createPaystackAccountDataReadPort({
        // ADR-P2-3 纪律：同读回面 —— custodian 标记凭据在 adapter 装配防线零
        // 触达拒绝（Stripe 限定通道绝不借道给 Paystack 数据面）。
        apiClient,
        apiBase: dependencies.paystackApiBase,
      }),
      paypal: createPaypalAccountDataReadPort({
        // v1.3：托管下数据面走 token+data 代理（custodian token-get op：服务端
        // 交换 token + GET 数据端点；access_token 瞬态绝不出代理；URL 闭集
        // 服务端强制）。代理端口从桥注入。
        apiClient,
        custodianTokenGet: paypalTokenGet,
      }),
    },
  });
  // P8.3（法则 7）：已安装 adapter 的账户半 —— 绑到同一个连接记录 store；账户服务
  // 经它认识 namespaced provider。缺席 = 不装配（下方不传，行为与此前一字不变）。
  const rawAssembly = dependencies.installedAdapters;
  const customPort = dependencies.customPspPort ?? custodianBridge?.customPsp;
  const customProvisionPort = dependencies.customPspProvisionPort ?? custodianBridge?.provisionCustomPsp;
  const probe = dependencies.customPspProbePort ?? custodianBridge?.probeCustomPsp;
  const custom = customPort && rawAssembly ? createCustomPspTransport(customPort,connectionStore,rawAssembly,customProvisionPort,probe) : null;
  const paypalSandboxTransport =
    rawAssembly?.enableSandboxProviderTransports === true
      ? createPaypalSandboxInstalledTransport({
          connectionStore,
          credentialPort: custodianCredentialPort,
          ...(custodianBridge ? { custodianBridge } : {}),
          ...(apiClient ? { apiClient } : {}),
          ...(rawAssembly.paypalSandboxApiBase ? { apiBase: rawAssembly.paypalSandboxApiBase } : {}),
        })
      : null;
  const paystackSandboxTransport =
    rawAssembly?.enableSandboxProviderTransports === true
      ? createPaystackSandboxInstalledTransport({
          connectionStore,
          credentialPort: custodianCredentialPort,
          ...(custodianBridge ? { custodianBridge } : {}),
          ...(apiClient ? { apiClient } : {}),
          ...(dependencies.paystackApiBase ? { apiBase: dependencies.paystackApiBase } : {}),
        })
      : null;
  const assembly: PayswapInstalledAdapterAssembly | undefined =
    rawAssembly === undefined
      ? undefined
      : {
          ...rawAssembly,
          services: [
            ...rawAssembly.services,
            ...(custom ? [custom.accounts] : []),
            ...(paypalSandboxTransport ? [paypalSandboxTransport.accounts] : []),
            ...(paystackSandboxTransport ? [paystackSandboxTransport.accounts] : []),
          ],
          transports: [
            ...rawAssembly.transports,
            ...(custom ? [custom.readTransport] : []),
            ...(paypalSandboxTransport ? [paypalSandboxTransport.readTransport] : []),
            ...(paystackSandboxTransport ? [paystackSandboxTransport.readTransport] : []),
          ],
          writeTransports: [
            ...(rawAssembly.writeTransports ?? []),
            ...(custom ? [custom.writeTransport] : []),
            ...(paypalSandboxTransport ? paypalSandboxTransport.writeTransports : []),
            ...(paystackSandboxTransport ? paystackSandboxTransport.writeTransports : []),
          ],
        };
  const installedAccounts =
    assembly === undefined
      ? undefined
      : createPayswapInstalledAdapterAccounts({
          installedReleases: assembly.installedReleases,
          catalogue: assembly.catalogue,
          services: assembly.services,
          connectionStore,
          consents: assembly.consents,
          ...(dependencies.now ? { now: dependencies.now } : {}),
          ...(dependencies.mintConnectionId ? { mintConnectionId: dependencies.mintConnectionId } : {}),
        });
  const accountService = createPayswapAccountService({
    credentialPort: custodianCredentialPort,
    // P3 provider half：Paystack + PayPal authSpec 注册（官方证据 pin 在 shared；
    // Stripe 缺省行为不变 —— 三规格并注册，connect/refresh 按 providerId 分派）。
    authSpecs: [PAYSWAP_STRIPE_AUTH_SPEC, PAYSWAP_PAYSTACK_AUTH_SPEC, PAYSWAP_PAYPAL_AUTH_SPEC],
    // ADR-P2-3：桥必须转发给服务 —— revoke 臂的托管清除（drop）依赖它。此前
    // 装配漏传：服务的 custodianBridge 恒为 undefined，custodian 连接的撤销从未
    // 真正清托管（?. 静默吞掉）—— 本修复使「撤销必证实清除」成立。
    custodianBridge,
    connectionStore,
    readBackAccount,
    readAccountData,
    now: dependencies.now,
    mintConnectionId: dependencies.mintConnectionId,
    ...(installedAccounts === undefined ? {} : { installedAccounts }),
  });
  // P8.3：reader 面 —— 绑到上面的同一个账户半；transport 与目录只来自宿主供给。
  // 写路径同理（注册环在其上跑 —— 法则见 services CONTRACT「The registration loop」）：
  // 同一记录、目录与账户半，lookup 即上面 reader 的 lookup，写 transport 只来自宿主供给。
  const installedPath =
    assembly !== undefined && installedAccounts !== undefined
      ? { assembly, accounts: installedAccounts.accounts }
      : null;
  const installedAdapterReader =
    installedPath === null
      ? null
      : createPayswapInstalledAdapterReader({
          installedReleases: installedPath.assembly.installedReleases,
          catalogue: installedPath.assembly.catalogue,
          transports: installedPath.assembly.transports,
          accounts: installedPath.accounts,
        });
  const installedAdapterWrites: PayswapInstalledWritePath | null =
    installedPath === null || installedAdapterReader === null
      ? null
      : {
          installedReleases: installedPath.assembly.installedReleases,
          catalogue: installedPath.assembly.catalogue,
          writeTransports: installedPath.assembly.writeTransports ?? [],
          services: installedPath.assembly.services,
          connectionStore,
          accounts: installedPath.accounts,
          lookup: installedAdapterReader.lookup,
        };
  // P8 wave J GAP-1（法则 6）：写能力证据读取半 —— 与读回端口同一凭据端口
  // （custodianCredentialPort）与同一 transport（apiClient —— 托管下为标记路由
  // wrapper）。Stripe 落地；未注册的 provider 答 null（写半无证据，不猜）。
  // J-FIX-1（TL handoff 2026-12-13 §4）：托管桥在位 → 桥的 describe 面作为托管
  // 自有凭据权威读取半接线 —— 凭据权威由托管元数据建立（push 时分类），占位符
  // 永不自证权威；无桥（legacy 拓扑）= 既有保守自分类逐字不变。
  // J-FIX-2 PayPal 波：PayPal 写能力证据端口（托管代理通道 —— v1.2 post 铸 token
  // 读 scope（token 瞬态即弃）+ v1.3 tokenGet balances/userinfo）。非托管拓扑 =
  // 端口缺席 → PayPal 写半诚实 unknown（托管通道是 PayPal 凭据对的唯一取用面）。
  const paypalCapabilityEvidence = custodianBridge
    ? createPaypalCapabilityEvidencePort({
        post: (url, userSlot, passSlot, body) => custodianBridge.post(url, userSlot, passSlot, body),
        tokenGet: (tokenUrl, userSlot, passSlot, dataUrl) =>
          custodianBridge.tokenGet(tokenUrl, userSlot, passSlot, dataUrl),
      })
    : null;
  const readWriteCapabilityEvidence = createPayswapWriteCapabilityEvidenceReader({
    connectionStore,
    credentialPort: custodianCredentialPort,
    byProvider: {
      stripe: createStripeWriteCapabilityEvidencePort({
        apiClient,
        accountUrl: dependencies.stripeApiBase
          ? `${dependencies.stripeApiBase.replace(/\/+$/, "")}/v1/account`
          : undefined,
      }),
    },
    ...(custodianBridge
      ? {
          credentialAuthority: (storageKey: string) => custodianBridge.describe(storageKey),
          ...(dependencies.now ? { now: dependencies.now } : {}),
        }
      : {}),
  });
  // per-provider 写能力证据分发（single face —— resolver 工厂只认这一个入口）：
  // stripe → J-FIX-1 读取半；paypal → J-FIX-2 PayPal 波端口；paystack → typed
  // capability gap 维持（官方无能力面 —— 不发明等价旗，readBackAccount 已钉）。
  const writeCapabilityEvidenceDispatch = async (
    connectionId: string,
  ): Promise<PayswapWriteCapabilityEvidence | null> => {
    const record = await connectionStore.find(connectionId);
    if (record === null || record.status === "revoked") return null;
    if (record.providerId === "paypal") {
      if (paypalCapabilityEvidence === null) return null;
      const outcome = await paypalCapabilityEvidence({
        providerId: "paypal",
        mode: record.mode,
        clientIdSlot: payswapPspSecretCredentialKey("paypal", record.connectionId, "client-id"),
        clientSecretSlot: payswapPspSecretCredentialKey("paypal", record.connectionId, "client-secret"),
      });
      return outcome.kind === "evidenced" ? outcome.evidence : null;
    }
    if (record.providerId === "stripe") return readWriteCapabilityEvidence(connectionId);
    // P8.3：已安装 adapter 的账户 —— 证据只来自已安装写路径（连接 / 现行 release / 编译 /
    // provider 再确认 / 服务面的写 / 账户许可），法则住 installedEligibility.ts。无写路径
    // 的宿主（发行版）对命名空间 provider 诚实答 null。
    if (isPayswapExtensionProviderId(record.providerId) && installedAdapterWrites !== null) {
      const evidence = await readPayswapInstalledAccountWriteEvidence(installedAdapterWrites, connectionId);
      return evidence === null ? null : evidence.evidence;
    }
    return null;
  };
  // J-FIX-2（TL handoff 2026-12-13 §4）：交易绑定证据读取半 —— 同一凭据端口 +
  // 同一 transport（托管下为标记路由 wrapper）；Stripe 落地（charges/{id} +
  // refunds?charge= 只读面）。结局映射：bound → 事务投影；unbound → owned:false
  // 投影（门答 binding_invalid）；auth-failed / unavailable / 连接缺席或撤销 /
  // 秘密缺失 → null（门答 binding_missing）。永不裁决 —— 裁决在能力门。
  const stripeTransactionEvidence = createStripeTransactionEvidencePort({
    apiClient,
    ...(dependencies.stripeApiBase
      ? { apiBase: dependencies.stripeApiBase.replace(/\/+$/, "") }
      : {}),
  });
  const transactionEvidence = async (input: {
    connectionId: string;
    providerId: string;
    mode: "test" | "live";
    canonicalKind: "charge" | "collection";
    providerObjectId: string;
  }): Promise<PayswapResolvedTransaction | null> => {
    const record = await connectionStore.find(input.connectionId);
    if (record === null || record.status === "revoked" || record.providerId !== input.providerId) return null;
    if (
      input.providerId === PAYSWAP_PAYPAL_SANDBOX_PROVIDER_ID &&
      paypalSandboxTransport !== null &&
      record.mode === "test" &&
      record.status === "connected"
    ) {
      return paypalSandboxTransport.resolveTransaction({
        connectionId: input.connectionId,
        providerObjectId: input.providerObjectId,
        canonicalKind: input.canonicalKind,
      });
    }
    if (
      input.providerId === PAYSWAP_PAYSTACK_SANDBOX_PROVIDER_ID &&
      paystackSandboxTransport !== null &&
      record.mode === "test" &&
      record.status === "connected"
    ) {
      return paystackSandboxTransport.resolveTransaction({
        connectionId: input.connectionId,
        providerObjectId: input.providerObjectId,
        canonicalKind: input.canonicalKind,
      });
    }
    const secretKind = record.secretKinds[0];
    if (secretKind === undefined) return null;
    const secret = await custodianCredentialPort.load(
      payswapPspSecretCredentialKey(record.providerId, record.connectionId, secretKind),
    );
    if (secret === null) return null;
    // J-FIX-9：collection 目标的受信解析半住端口内（payment_intent 现读 →
    // latest_charge → charge 现读，两段权威读回 + id 回显比对）—— runtime 不猜。
    // unbound → owned:false 投影（门答 binding_invalid，typed fail-closed）。
    const outcome = await stripeTransactionEvidence({
      providerId: input.providerId,
      secretKind: "api-key",
      secret,
      mode: input.mode,
      canonicalKind: input.canonicalKind,
      providerObjectId: input.providerObjectId,
    });
    if (outcome.kind === "bound") return outcome.transaction;
    if (outcome.kind === "unbound") {
      return {
        providerObjectId: input.providerObjectId,
        canonicalKind: input.canonicalKind,
        owned: false,
        lifecyclePermitsRefund: false,
        currency: null,
      };
    }
    return null;
  };
  return {
    accountService,
    accountOverviewReader: () => accountService.listConnections(),
    accountDetailReader: (connectionId: string) => accountService.getOverviewData({ connectionId }),
    writeCapabilityEvidence: writeCapabilityEvidenceDispatch,
    transactionEvidence,
    async stripeRefundCapacity(input: StripeRefundReceipt) {
      if (!apiClient) return null;
      const id = input.plan.connectedAccountId;
      const before = await connectionStore.find(id);
      if (!before || before.status !== "connected" || before.providerId !== "stripe" ||
          before.mode !== "test") return null;
      const kind = before.secretKinds[0];
      if (kind !== "api-key") return null;
      const secret = await custodianCredentialPort.load(payswapPspSecretCredentialKey("stripe", id, kind));
      if (!secret) return null;
      const result = await readStripeRefundCapacity(
        input, secret, apiClient, dependencies.stripeApiBase ?? "https://api.stripe.com",
      );
      const after = await connectionStore.find(id);
      return after?.status === "connected" && after.mode === "test" && after.providerId === "stripe" &&
        before.updatedAt === after.updatedAt ? result : null;
    },
    installedAdapterReader,
    installedAdapterWrites,
  };
}
