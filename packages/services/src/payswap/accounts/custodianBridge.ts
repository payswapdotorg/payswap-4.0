/**
 * ADR-P2-3 custodian 桥（可选注入）：在位时密钥只入托管（SYSTEM 服务内存 + 其
 * SYSTEM-DPAPI blob），main 不持明文、不落 enc:v1 槽。语义：
 *   - push = credentialPort.save 的托管形态（connect 时恰一次，槽 = 凭据存储键）；
 *   - load = 占位标记（"custodian-managed" + 槽后缀）—— 读取经 apiClient 标记
 *     路由进托管有界代理（服务端按槽补真 Bearer）；
 *   - drop = revoke 时按记录声明的秘密种类逐槽清托管（内存 + blob 全删）。
 * v1.1 命名槽：slot = 凭据存储键（provider + 随机连接 id + 种类 —— 非秘密）；
 * slot 缺省（undefined）= 旧版单槽（wire 行为逐字不变 —— 既有电池/还原面全绿）。
 */
export interface PayswapCustodianBridge {
  customPsp?: import("@zcode/shared/payswap").CustomPspPort;
  provisionCustomPsp?: import("@zcode/shared/payswap").CustomPspProvisionPort;
  probeCustomPsp?: import("@zcode/shared/payswap").CustomPspProbePort;
  push(key: string, slot?: string): Promise<void>;
  /** v1.2：host 可选（缺省 api.stripe.com —— 旧 wire 逐字不变）；per-host 路径
   *  闭集在服务端强制（PayStack = /balance|/transaction|/customer|/dispute）。
   *  J-MVP-2（Fix B）：account 可选（`acct_…` —— Stripe-Account 头；服务端校验
   *  形状后只进该头，绝不落日志/blob）。 */
  get(path: string, slot?: string, host?: string, account?: string): Promise<{ status: number; body: string }>;
  /** v1.2 PayPal token 交换代理：URL 闭集在服务端强制（恰两枚官方 token URL）；
   *  Basic 凭据从两个命名槽现读 —— 明文绝不经桌面。应答 {status, body}。
   *  body = 非秘密 form 体（grant_type=client_credentials —— 有界透传）。 */
  post(url: string, userSlot: string, passSlot: string, body: string): Promise<{ status: number; body: string }>;
  /** v1.3 token+data 代理：token 交换 + 数据 GET 服务端完成（access_token 瞬态）。 */
  tokenGet(tokenUrl: string, userSlot: string, passSlot: string, dataUrl: string): Promise<{ status: number; body: string }>;
  /**
   * Stripe 写面托管 POST —— 服务端仅放行 Checkout 与受限测试退款。
   * Bearer 从命名槽现读（明文
   * 绝不经桌面）；Idempotency-Key / Stripe-Account 经服务端形状校验后只进对应头。
   * body = 非秘密 form 体（金额/币种/落地面 —— 有界透传，绝不携带凭据材料）。
   * 缺席（可选方法）= 该桥版本不提供 Stripe 写面（桌面写 transport 装配时诚实
   * 拒绝，绝不借道 PayPal post 面）。
   */
  stripePost?(input: {
    readonly path: string;
    readonly slot: string;
    readonly account: string | null;
    readonly idempotencyKey: string;
    readonly body: string;
  }): Promise<{ status: number; body: string }>;
  /**
   * Paystack test-mode write POST via custodian — server enforces sk_test_ prefix and
   * strict path allow-list (/transaction/initialize, /refund).
   */
  paystackPost?(input: {
    readonly path: string;
    readonly slot: string;
    readonly body: string;
  }): Promise<{ status: number; body: string }>;
  /**
   * PayPal Sandbox write POST via custodian — server enforces api-m.sandbox.paypal.com
   * only, exchanges OAuth2 client_credentials transiently, and enforces strict Orders/
   * Captures/Refunds path allow-list with PayPal-Request-Id header.
   */
  paypalSandboxPost?(input: {
    readonly tokenUrl: string;
    readonly userSlot: string;
    readonly passSlot: string;
    readonly path: string;
    readonly idempotencyKey: string;
    readonly body: string;
  }): Promise<{ status: number; body: string }>;
  /** Bounded Privy proxy via custodian (https://api.privy.io, Base Sepolia 84532, service-side P-256 signing). */
  privyRequest?(input: {
    readonly method: "GET" | "POST";
    readonly path: string;
    readonly appId: string;
    readonly secretSlot: string;
    readonly authSlot?: string;
    readonly idempotencyKey?: string;
    readonly body?: string;
    readonly sign?: boolean;
  }): Promise<{ status: number; body: string }>;
  drop(slot?: string): Promise<void>;
  /**
   * v1.4（J-FIX-1，TL handoff 2026-12-13 §4）—— 托管自有凭据权威元数据：push 时
   * 服务对**自己收下的明文**按已记载键形状表分类（stripe 槽：sk_* = secret 全权限、
   * rk_* = restricted、test/live；非 stripe 槽 = unknown —— 不猜）并绑定槽记录
   * （revision 每次 push 递增；recordedAt = 服务时钟）。describe 应答该元数据；
   * 宿主据此建立/拒绝凭据权威，**永不从合成占位符推断**。三值结局（不可用 ≠ 缺席
   * ≠ 在案）。
   */
  describe(slot: string): Promise<PayswapCustodianAuthorityOutcome>;
}

/** 托管凭据权威元数据（非秘密 —— 键形状/模式/修订/时刻；零明文材料）。 */
export interface PayswapCustodianAuthorityMetadata {
  /** 槽回显 —— 消费方必须与本方请求的存储键逐字比对（伪造/误路由复核）。 */
  readonly slot: string;
  /** 托管在 push 时记录的键类别（已记载形状表；unknown = 无已记载类别 —— 不猜）。 */
  readonly credentialClass: "secret" | "restricted" | "unknown";
  /** 键前缀编码的环境（unknown 类别时为 null —— 形状未记载）。 */
  readonly mode: "test" | "live" | null;
  /** 槽内 push 修订（每次重推 +1 —— 轮换使旧权威失效）。 */
  readonly revision: number;
  /** 服务记录时刻（ISO 8601；新鲜度上界由消费方执行）。 */
  readonly recordedAt: string;
}

export type PayswapCustodianAuthorityOutcome =
  | { readonly kind: "described"; readonly metadata: PayswapCustodianAuthorityMetadata }
  | { readonly kind: "absent" }
  | { readonly kind: "unavailable"; readonly detail: string };
