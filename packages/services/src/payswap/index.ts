/**
 * `services-payswap` —— PaySwap 账户服务的 services 侧公共入口（P2.2，
 * deliverable 06 §2.2；deliverable 05 §5 认证面的 host-service 半）。
 *
 * 公共面（architecture-governance managed 模块的 publicEntrypoint 桶）：
 * - 账户服务工厂 `createPayswapAccountService`（connect/revoke/listConnections 的
 *   单一写者；秘密只落 ICredentialService 的 payswap:psp:* 键）。
 * - 连接记录 store 工厂 `createPayswapConnectionRecordStore`（非秘密元数据 JSON
 *   store：0600 原子写 + 跨进程文件锁 + corrupt-refuse-overwrite）。
 * - 真实 Stripe 读回 adapter `createStripeAccountReadBackPort`（slice 3，doc 06
 *   §2.9 provider 运行时；`PayswapAccountReadBackPort` 的 Stripe 实现 ——
 *   GET /v1/account + Bearer，401 唯一 auth-failed 证据，其余 unknown ≠
 *   expired；秘密只进 Authorization 头）。
 *
 * 法则（schema/模板/投影/authSpec/typed refusal）住 `@zcode/shared/payswap` 的
 * account-connection.ts —— 本模块与 law 级测试共用同一份实现，永不漂移。
 * host 侧装配（additive RPC channel、平台壳连接 UI、desktop 入口接线）随 P2.2
 * 后续切片（D12.7 纪律：法则与模块先行，入口接线随活的窗口证明）。
 */

export {
  createCustodianRequiredRefusingCredentialPort,
  createPayswapAccountService,
  createPayswapCustodianUnavailableError,
  CUSTODIAN_SECRET_MARKER,
  type PayswapAccountCredentialPort,
  type PayswapAccountService,
  type PayswapAccountServiceDependencies,
  type PayswapCustodianAuthorityMetadata,
  type PayswapCustodianAuthorityOutcome,
} from "./accounts/accountService.js";
export {
  createPayswapConnectionRecordStore,
  createPayswapConnectionsStoreCorruptError,
  isPayswapConnectionsStoreCorruptError,
  PAYSWAP_CONNECTIONS_STORE_CORRUPT_CODE,
  PAYSWAP_CONNECTIONS_STORE_FILE_NAME,
  type PayswapConnectionRecordStore,
  type PayswapConnectionRecordStoreDependencies,
} from "./accounts/connectionRecordStore.js";
export {
  createStripeAccountReadBackPort,
  type PayswapStripeReadBackDependencies,
} from "./providers/stripe/readBackAccount.js";
export {
  createPaystackAccountReadBackPort,
  type PayswapPaystackReadBackDependencies,
} from "./providers/paystack/readBackAccount.js";
export {
  createPaypalAccountReadBackPort,
  type PayswapPaypalCustodianTokenPost,
  type PayswapPaypalReadBackDependencies,
} from "./providers/paypal/readBackAccount.js";
export {
  createPaypalAccountDataReadPort,
  type PayswapPaypalDataReadDependencies,
} from "./providers/paypal/readAccountData.js";
export {
  createPaystackAccountDataReadPort,
  type PayswapPaystackDataReadDependencies,
} from "./providers/paystack/readAccountData.js";
export {
  createPayswapAccountDataReadRouter,
  type PayswapAccountDataReadRouterDependencies,
} from "./providers/readAccountDataRouter.js";
export {
  createPayswapCapabilityRegistry,
  derivePayswapCapabilityRecord,
  PAYSWAP_CAPABILITY_OPERATION_VOCABULARY,
  payswapCapabilityRestrictionSchema,
  payswapCapabilityRecordSchema,
  type PayswapCapabilityDerivationInput,
  type PayswapOperationCapability,
  type PayswapCapabilityOperationStatus,
  type PayswapCapabilityRecord,
  type PayswapCapabilityRegistry,
  type PayswapCapabilityRestriction,
} from "./capability/capabilityRegistry.js";
// P8 wave J GAP-1：写能力证据 —— provider 无关的纯派生半 + 证据 strict schema。
export {
  derivePayswapWriteOperationCapabilities,
  payswapWriteCapabilityEvidenceSchema,
  payswapWriteCredentialEvidenceSchema,
  payswapWriteOperationEvidenceSchema,
  type PayswapWriteCapabilityEvidence,
  type PayswapWriteCredentialEvidence,
  type PayswapWriteOperationEvidence,
} from "./capability/writeCapabilityEvidence.js";
// P8 wave J GAP-1：写能力证据端口（provider 中性类型面）。J-FIX-1：托管权威裁决
// 随端口输入下行（读取半复核 → 端口落地）。
export type {
  PayswapCredentialAuthorityVerdict,
  PayswapWriteCapabilityEvidenceInput,
  PayswapWriteCapabilityEvidenceOutcome,
  PayswapWriteCapabilityEvidencePort,
} from "./providers/writeCapabilityEvidencePort.js";
export {
  captureStripeWriteOperationEvidence,
  classifyStripeWriteCredential,
  createStripeWriteCapabilityEvidencePort,
  type PayswapStripeWriteCapabilityEvidenceDependencies,
} from "./providers/stripe/writeCapabilityEvidence.js";
// J-FIX-2：交易对象证据端口（Stripe 落地 —— charges/{id} + refunds?charge= 只读面）。
export {
  createStripeTransactionEvidencePort,
  type PayswapStripeTransactionEvidenceDependencies,
  type PayswapTransactionEvidenceInput,
  type PayswapTransactionEvidenceOutcome,
} from "./providers/stripe/transactionEvidence.js";
// wave J continuation：PayPal 写能力证据端口（scope 映射 + balances 币种锚 + userinfo 身份）。
export {
  createPaypalCapabilityEvidencePort,
  type PaypalCapabilityEvidenceInput,
  type PaypalCapabilityEvidenceOutcome,
  type PayswapPaypalCapabilityEvidenceDependencies,
} from "./providers/paypal/capabilityEvidence.js";
export {
  createPayswapWriteCapabilityEvidenceReader,
  type PayswapWriteCapabilityEvidenceReaderDependencies,
} from "./accounts/writeCapabilityEvidenceReader.js";
export {
  evaluatePayswapEligibility,
  payswapEligibilityAnswerSchema,
  payswapEligibilityConstraintsSchema,
  payswapEligibilityQuerySchema,
  PAYSWAP_ELIGIBILITY_REFUSAL_CODES,
  type PayswapEligibilityAnswer,
  type PayswapEligibilityEvaluationInput,
  type PayswapEligibilityQuery,
  type PayswapEligibilityRefusalCode,
} from "./eligibility/eligibilityEngine.js";
// PaySwap P4 wave 4：money-movement intent 编译器 + 进程内不可变 intent 注册表
// （shared CONTRACT「P4 wave 4」—— 纯确定性编译，draft-vs-evidence 分离；
// broker check_eligibility 接线随 wave-4 PR(b)）。
export {
  compilePayswapIntent,
  PAYSWAP_INTENT_KINDS,
  PAYSWAP_INTENT_OPERATION_MAP,
  PAYSWAP_INTENT_REFUSAL_CODES,
  payswapFinancialIntentSchema,
  payswapIntentDraftSchema,
  type PayswapClarificationRequest,
  type PayswapFinancialIntent,
  type PayswapIntentCompileInput,
  type PayswapIntentCompileOutcome,
  type PayswapIntentDraft,
  type PayswapIntentKind,
  type PayswapIntentRefusalCode,
} from "./intent/intentCompiler.js";
export {
  createPayswapIntentRegistry,
  type PayswapIntentRegistry,
} from "./intent/intentRegistry.js";
// PaySwap P5 wave A2：intent 运行时（compile → declare → check 编排；scope =
// (principalId, workspaceKey) host 解析，缺席即不披露；进程本地注册表 —— P7
// 才有 persistence；desktop main 装配（D3），broker 进程不持有注册表状态）。
export {
  createPayswapIntentRuntime,
  type PayswapIntentRuntime,
  type PayswapIntentRuntimeDependencies,
  type PayswapIntentScopeResolution,
} from "./intent/intentRuntime.js";
export { buildPayswapDirectOperationCandidate } from "./intent/directOperationDecision.js";
export {
  createPayswapAccountReadBackRouter,
  type PayswapAccountReadBackRouterDependencies,
} from "./providers/readBackRouter.js";
export {
  createStripeAccountDataReadPort,
  type PayswapStripeDataReadDependencies,
} from "./providers/stripe/readAccountData.js";
export {
  createPayswapAccountRuntime,
  type PayswapAccountRuntime,
  type PayswapAccountRuntimeDependencies,
  type PayswapCustodianBridge,
} from "./runtime.js";
export {
  PAYSWAP_X402_CONSUMED_CREDENTIAL_RETENTION_MAX,
  createPayswapProtocolChallengeRegistry,
  type PayswapChallengeConsumeOutcome,
  type PayswapMppChallengeConsumeInput,
  type PayswapMppChallengeIssueInput,
  type PayswapMppChallengeRegistryFace,
  type PayswapProtocolChallengeRecord,
  type PayswapProtocolChallengeRegistry,
  type PayswapX402AdvertiseInput,
  type PayswapX402CredentialConsume,
  type PayswapX402PaymentRegistryFace,
  type PayswapX402RequirementsMatch,
  type PayswapX402RequirementsRecord,
} from "./protocols/challengeRegistry.js";
export {
  createPayswapHostEvidenceAuthority,
  type PayswapHostEvidenceAuthority,
  type PayswapHostEvidenceClaim,
} from "./protocols/evidenceAuthority.js";
export {
  createPayswapProtocolHost,
  type PayswapProtocolHost,
  type PayswapProtocolHostInboundOutcome,
  type PayswapProtocolHostOptions,
} from "./protocols/host.js";
export {
  createPayswapProtocolRuntime,
  type PayswapProtocolRuntime,
  type PayswapProtocolRuntimeDependencies,
} from "./protocols/protocolRuntime.js";
export {
  createPayswapProtocolTrustContext,
  type PayswapProtocolTrustContextInput,
} from "./protocols/verification/trustContext.js";
export {
  verifyPayswapX402Eip3009Authorization,
  x402Eip712Digest,
  x402Eip712DomainSeparator,
  x402Eip3009StructHash,
  type PayswapX402Eip3009VerificationOutcome,
} from "./protocols/verification/x402Eip3009Verifier.js";
export {
  verifyPayswapAp2Mandate,
  type PayswapAp2VerificationOutcome,
} from "./protocols/verification/ap2MandateVerifier.js";
export {
  verifyPayswapMppEvmSessionVoucher,
  mppEvmSessionVoucherDigest,
  type PayswapMppEvmVoucherVerificationOutcome,
} from "./protocols/verification/mppEvmVerifier.js";
export {
  createPayswapProtocolVerificationRegistry,
  type PayswapProtocolVerificationClaim,
  type PayswapProtocolVerificationEvidence,
  type PayswapProtocolVerificationRegistry,
} from "./protocols/verification/verificationEvidence.js";
export { admitPayswapVerifiedInboundIntent } from "./protocols/verification/verifyInboundGate.js";
export { PAYSWAP_ADMISSION_EVIDENCE_FRESHNESS_BOUND_MS } from "./protocols/verification/verifyInboundGate.js";
export {
  evaluatePayswapRoutes,
  type PayswapRouteEvaluation,
  type PayswapRouteEvaluationInput,
  type PayswapRouteFxConversionEvidence,
  type PayswapRouteLegVerdict,
  type PayswapRouteVerdict,
  type PayswapRouteVerdictBlocker,
  type PayswapRouteVerdictCost,
  payswapRouteEvaluationSchema,
} from "./route/routeEvaluation.js";
export {
  discoverPayswapRoutes,
  type PayswapRouteDiscoveryInput,
  type PayswapRouteDiscoveryOutcome,
} from "./route/routeDiscovery.js";
export {
  discoverPayswapOpportunities,
  type PayswapObligationInput,
  type PayswapOpportunityDiscoveryInput,
  type PayswapOpportunityEngineOutcome,
} from "./opportunity/opportunityEngine.js";
export {
  comparePayswapChainVsPspRoutes,
  type PayswapChainVsPspComparisonInput,
  type PayswapChainVsPspComparisonResult,
} from "./opportunity/chainVsPspComparison.js";
export {
  createPayswapOfferRegistry,
  PayswapOfferLifecycleError,
  payswapOfferLifecycleErrorCode,
  type PayswapOfferRegistry,
} from "./route/offerRegistry.js";

export {
  assemblePayswapIntentGrantMint,
  PAYSWAP_GRANT_ASSEMBLY_REFUSAL_CODES,
  type PayswapGrantAssemblyRefusalCode,
  type PayswapIntentGrantAssemblyInput,
  type PayswapIntentGrantAssemblyVerdict,
  type PayswapIntentBindingRef,
} from "./authorization/grantAssembly.js";

export {
  createPayswapExecutionAuthority,
  PAYSWAP_EXECUTION_REFUSAL_CODES,
  type PayswapExecutionAuthority,
  type PayswapExecutionAttemptInput,
  type PayswapExecutionEvidenceInput,
  type PayswapExecutionRefusalCode,
  type PayswapExecutionStage,
  type PayswapExecutionVerdict,
} from "./authorization/executionAuthority.js";

export {
  findGreenPayswapExecutionGrant,
  type PayswapGreenGrantSearch,
} from "./authorization/executionAuthority.js";
export {
  createPayswapExecutionSaga,
  type PayswapExecutedLegRecord,
  type PayswapExecutionEvidenceFailure,
  type PayswapExecutionEvidenceFailureCode,
  type PayswapExecutionSaga,
  type PayswapExecutionSagaDependencies,
  type PayswapExecutionSagaVerdict,
} from "./execution/executionSaga.js";
export {
  type PayswapExecutionLegOutcome,
  type PayswapExecutionLegPort,
  type PayswapExecutionLegSubmission,
} from "./execution/executionPort.js";
export {
  createPayswapExecutionEvidenceLedger,
  isPayswapEvidenceChainTamperedError,
  PayswapEvidenceChainTamperedError,
  type PayswapEvidenceAppendInput,
  type PayswapEvidenceAppendResult,
  type PayswapEvidenceEventKind,
  type PayswapEvidenceEventRecord,
  type PayswapEvidenceStage,
  type PayswapExecutionEvidenceLedger,
  type PayswapReconciliationVerdict,
} from "./execution/evidenceLedger.js";
export {
  reconcilePayswapExecution,
  type PayswapExecutionReadBackPort,
  type PayswapReadBackOutcome,
  type PayswapSettledAmount,
  type PayswapReconciledLeg,
  type PayswapReconciliationOutcome,
} from "./execution/readBack.js";
export {
  createPayswapPlannedOperationStore,
  createPayswapProviderLegPort,
  PAYSWAP_LEG_BRIDGE_FAILURE_CODES,
  type PayswapDispatchOutcomeRecord,
  type PayswapLegBridgeFailureCode,
  type PayswapPlannedOperationStore,
  type PayswapProviderLegPortDeps,
} from "./execution/p8ProviderLegPort.js";
export { planDigestOf } from "./durableStatePlannedOperations.js";
// P8 §6（New Task 写管线）：Stripe 写适配层 —— 桌面写宿主链的 provider adapter 注册半
// （adapter 只做映射；凭据解析/账户定位依赖由装配侧注入 —— 见模块头法则）。
export {
  createStripeWriteAdapter,
  PAYSWAP_STRIPE_WRITE_OPERATIONS,
  type PayswapStripeCredentialSlot,
  type PayswapStripeWriteDependencies,
} from "./providers/stripe/writeOperations.js";
export {
  createPayswapProviderReadBackPort,
  PAYSWAP_READ_BACK_BRIDGE_NOTE_PREFIX,
  type PayswapProviderReadBackPortDeps,
} from "./execution/p8ReadBackPort.js";
export {
  verifyPayswapDecisionBinding,
  buildPayswapExecutionAttemptInput,
  PAYSWAP_EXECUTION_BINDING_REFUSAL_CODES,
  type PayswapExecutionBindingRefs,
  type PayswapExecutionBindingRefusalCode,
  type PayswapExecutionBindingVerdict,
} from "./execution/p8ExecutionBinding.js";
export {
  assemblePayswapParticipantGrantMint,
  type PayswapParticipantGrantAssemblyInput,
  type PayswapParticipantGrantAssemblyRefusalCode,
  type PayswapParticipantGrantAssemblyVerdict,
} from "./authorization/grantAssembly.js";
export {
  createPayswapMultiPrincipalJourney,
  type PayswapJourneyDeclarationVerdict,
  type PayswapJourneyGrantIssued,
  type PayswapJourneyIssuanceRefusalCode,
  type PayswapJourneyIssuanceVerdict,
  type PayswapJourneyProvenance,
  type PayswapMultiPrincipalJourney,
} from "./journey/serverJourney.js";
export {
  createPayswapWorkspaceOverview,
  type PayswapWorkspaceOverview,
  type PayswapWorkspaceOverviewDependencies,
} from "./workspace/workspaceOverview.js";
// PaySwap P8 wave D（shared CONTRACT「P8 wave D —— 持久化基座」）：durable state
// store —— node:sqlite 自有 DB + 共享迁移框架同步原语；持久意图/出处（Finding B）、
// durable exactly-once 验证消费（Finding A 升级）、append-only 证据账本（Finding C
// 升级：多重锚定 + 逐行哈希链）。
export {
  createPayswapDurableStateStore,
  payswapDurableStateDatabasePath,
  PAYSWAP_DURABLE_STATE_DATABASE_FILE_NAME,
  type PayswapDurableEvidenceRecordsResult,
  type PayswapDurableIntentDeclarationInput,
  type PayswapDurableIntentDeclarationResult,
  type PayswapDurableIntentRecord,
  type PayswapDurableStateStore,
  type PayswapDurableVerificationConsumptionInput,
  type PayswapDurableVerificationConsumptionRecord,
  type PayswapDurableVerificationConsumptionResult,
} from "./durableState.js";
export {
  type PayswapDurableAdmissionConsumptionInput,
  type PayswapDurableAdmissionConsumptionPort,
  type PayswapDurableAdmissionConsumptionRecord,
  type PayswapDurableAdmissionConsumptionResult,
  type PayswapDurableAdmissionIntentLookupResult,
} from "./durableState.js";
export {
  type PayswapDurableIntentProjection,
  type PayswapDurableIntentProjectionPort,
  type PayswapDurableIntentProjectionRecord,
  type PayswapDurableIntentProjectionsResult,
} from "./durableState.js";
export {
  createPayswapDurableExecutionEvidenceLedger,
  type PayswapDurableExecutionEvidenceLedger,
} from "./durableStateEvidenceLedger.js";
export {
  createPayswapDurableStateProduction,
  type PayswapDurableStateProduction,
  type PayswapProductionExecutionSagaDependencies,
} from "./durableStateProduction.js";
export { createPayswapAdapterInstaller } from "./adapterInstaller.js";
// P8.3：一个读经已安装 release 执行 —— 每次调用重验 release、三项决定分别询问
//（安装 / 账户连接 / 账户对该 release 该操作的同意）、输入输出按 release 的字段极限裁剪、
// transport 只来自宿主。拒绝码闭集与读的 wire 形状住 shared（adapter-read）；拒绝永不触达 transport。
export {
  createPayswapInstalledAdapterReader,
  type PayswapInstalledAccountResolution,
  type PayswapInstalledAdapterAccount,
  type PayswapInstalledAdapterReader,
  type PayswapInstalledAdapterReaderDependencies,
  type PayswapInstalledLookupInput,
  type PayswapInstalledReadInput,
  type PayswapProfileReadRequest,
  type PayswapProfileReadTransport,
} from "./installedAdapterReader.js";
// P8.3：账户对一个已安装 adapter 的许可（durable，INSERT-only）与账户半 —— 只有运行中的
// adapter 能得到账户；安装不授予任何东西；provider 确认账户后才 connected；许可先于记录。
export {
  createPayswapAdapterConsentStore,
  type PayswapAdapterConsentCurrent,
  type PayswapAdapterConsentGrantResult,
  type PayswapAdapterConsentIssue,
  type PayswapAdapterConsentIssueCode,
  type PayswapAdapterConsentStore,
} from "./adapterConsentStore.js";
export {
  createPayswapInstalledAdapterAccounts,
  type PayswapInstalledAdapterAccounts,
  type PayswapInstalledAdapterAccountsDependencies,
  type PayswapInstalledServiceAccounts,
  type PayswapInstalledServiceVerification,
} from "./accounts/installedAdapterAccounts.js";
// P8.3：经已安装 release 的写 —— adapter（每次调用重新解析与编译）、注册环（写面每次构建
// 注册表时在其上跑，安装与移除决定哪个 adapter 运行）与「release 此刻仍在运行」的宿主答案
// （腿端口的 isReleaseRunning 生产装配半）。法则见 services CONTRACT「A write through an
// installed release」。
export {
  PAYSWAP_INSTALLED_WRITE_FAILURE_CODES,
  createPayswapInstalledWriteAdapter,
  type PayswapInstalledWriteAdapterDependencies,
  type PayswapInstalledWriteAssembly,
  type PayswapInstalledWriteFailureCode,
  type PayswapInstalledWritePermission,
  type PayswapProfileWriteAnswer,
  type PayswapProfileWriteRequest,
  type PayswapProfileWriteTransport,
  type PayswapUnservedWrite,
} from "./installedWriteAdapter.js";
export {
  askPayswapInstalledWritePermission,
  readPayswapInstalledApprovalBinding,
  readPayswapInstalledReleaseEnvironment,
  registerPayswapInstalledWriteAdapters,
  type PayswapInstalledApprovalBinding,
  type PayswapInstalledWritePath,
  type PayswapRegisteredInstalledWrite,
} from "./installedWriteRegistration.js";
// P8.3：已安装 adapter 账户的写能力证据 —— 五项事实各自现问（连接 test 且 connected、
// release 现行且编译、provider 再确认账户与其支持的币种 / 国家 / 限额、写在宿主可服务、
// 账户许可），只产证据不产记录；记录经与内置 provider 同一个纯推导。法则见 services
// CONTRACT「The capability record of an installed adapter's account」。
export {
  payswapInstalledWriteLimitMinor,
  readPayswapInstalledAccountWriteEvidence,
  type PayswapInstalledAccountWriteEvidence,
  type PayswapInstalledEligibilityPath,
} from "./installedEligibility.js";
export { createPayswapReleaseRunningReader } from "./installedReleaseRunning.js";
export { PAYSWAP_DURABLE_STATE_TABLES } from "./durableStateSchema.js";
// PaySwap P8 wave G（shared CONTRACT「P8 wave G」）：recipient/beneficiary registry
// 持久化面 —— 声明修订 / 独立验证证据 / 撤销墓碑（三表 INSERT-only）；声明与验证
// 结构分离；验证恰钉当前修订（material 修订即旧验证失效）；撤销终局压倒一切。
export {
  type PayswapDurableRecipientDeclarationInput,
  type PayswapDurableRecipientDeclarationRecord,
  type PayswapDurableRecipientDeclarationResult,
  type PayswapDurableRecipientEvidence,
  type PayswapDurableRecipientFaces,
  type PayswapDurableRecipientResolvedRecord,
  type PayswapDurableRecipientResolvedResult,
  type PayswapDurableRecipientRevisionRecord,
  type PayswapDurableRecipientRevisionsResult,
  type PayswapDurableRecipientRevocationInput,
  type PayswapDurableRecipientRevocationRecord,
  type PayswapDurableRecipientRevocationResult,
  type PayswapDurableRecipientVerificationInput,
  type PayswapDurableRecipientVerificationRecord,
  type PayswapDurableRecipientVerificationResult,
} from "./durableStateRecipient.js";
// PaySwap P8 wave H（shared CONTRACT「P8 wave H」）：protected-data 生命周期
// 持久化面 —— 门状态迁移审计 + 首次披露标记（两表 INSERT-only）；门裁决 = state
// 纯派生；最新迁移制胜（语义权威在 host）；granted-then-revoked 审计链。
export {
  PROTECTED_DATA_TRANSITIONS,
  type PayswapProtectedDataAccess,
  type PayswapProtectedDataAuditResult,
  type PayswapProtectedDataDisclosureInput,
  type PayswapProtectedDataDisclosureRecord,
  type PayswapProtectedDataDisclosureResult,
  type PayswapProtectedDataStateKind,
  type PayswapProtectedDataStateResult,
  type PayswapProtectedDataStateView,
  type PayswapProtectedDataTransition,
  type PayswapProtectedDataTransitionInput,
  type PayswapProtectedDataTransitionRecord,
  type PayswapProtectedDataTransitionResult,
  type PayswapDurableProtectedDataFaces,
  type PayswapDurableProtectedDataFacesDependencies,
} from "./durableStateProtectedData.js";
// PaySwap P8 wave I-a（shared CONTRACT「P8 wave I-a」）：统一资金移动控制面投影 ——
// handoff §8 十一态闭集显示词汇（I-a 更正 + consent-refused）的单遍首中投影
// （basis 九域机器可读）；fail-closed 自身输入先于门；门 = 组装必经第一步
// resolveProtectedDataState（§7 生产读缝服务半）；recipient 验证恒经
// resolveRecipientRecord 当席解析；纯读面零写入。
export {
  CONTROL_SURFACE_CONSENT_STATES,
  CONTROL_SURFACE_DISPLAY_STATES,
  CONTROL_SURFACE_EXECUTION_STAGES,
  CONTROL_SURFACE_RECIPIENT_REFUSAL_CODES,
  CONTROL_SURFACE_RECONCILIATION_VERDICTS,
  type PayswapControlSurfaceAssembleInput,
  type PayswapControlSurfaceAssembleResult,
  type PayswapControlSurfaceCandidateInput,
  type PayswapControlSurfaceConsentSnapshot,
  type PayswapControlSurfaceConsentState,
  type PayswapControlSurfaceDisplayState,
  type PayswapControlSurfaceExecutionSnapshot,
  type PayswapControlSurfaceExecutionStage,
  type PayswapControlSurfaceGrantSnapshot,
  type PayswapControlSurfaceItem,
  type PayswapControlSurfaceItemBasis,
  type PayswapControlSurfaceOfferSnapshot,
  type PayswapControlSurfaceRecipientRefusalCode,
  type PayswapControlSurfaceReconciliationSnapshot,
  type PayswapControlSurfaceReconciliationVerdict,
  type PayswapControlSurfaceView,
  type PayswapDurableControlSurfaceFaces,
  type PayswapDurableControlSurfaceFacesDependencies,
} from "./durableStateControlSurface.js";

// PaySwap P8 wave I-b（shared CONTRACT「P8 wave I-b」）：控制面生产组装半 ——
// host 权威读取半 + host 上下文 → wave I-a `store.assembleControlSurface` 原样消费
// （不是第二引擎）；grant 有效性恒从 P7 grant ledger 绑定推导（单一匹配实现复用）；
// journey/host 快照经注入读取面（缺席 = 诚实空 basis，永不伪造 authorized）。
export {
  createPayswapControlSurfaceAssembly,
  derivePayswapControlSurfaceGrantSnapshot,
  PayswapControlSurfaceAssemblyError,
  type PayswapControlSurfaceAssembleParams,
  type PayswapControlSurfaceAssemblyDependencies,
  type PayswapControlSurfaceAssemblyResult,
  type PayswapControlSurfaceAuthorityReaders,
} from "./controlSurfaceAssembly.js";

export {
  PAYSWAP_PAYPAL_SANDBOX_API_BASE,
  PAYSWAP_PAYPAL_SANDBOX_BINDING_BYTES,
  PAYSWAP_PAYPAL_SANDBOX_BINDING_DIGEST,
  PAYSWAP_PAYPAL_SANDBOX_PROVIDER_ID,
  PAYSWAP_PAYPAL_SANDBOX_SERVICE,
  PAYSWAP_PAYSTACK_SANDBOX_API_BASE,
  PAYSWAP_PAYSTACK_SANDBOX_BINDING_BYTES,
  PAYSWAP_PAYSTACK_SANDBOX_BINDING_DIGEST,
  PAYSWAP_PAYSTACK_SANDBOX_PROVIDER_ID,
  PAYSWAP_PAYSTACK_SANDBOX_SERVICE,
  PAYSWAP_SANDBOX_ADAPTER_CATALOGUE_BINDINGS,
} from "./sandboxAdapterCatalogue.js";
export {
  createPaypalSandboxInstalledTransport,
  type PaypalSandboxInstalledTransportDeps,
} from "./providers/paypal/sandboxInstalledTransport.js";
export {
  createPaystackSandboxInstalledTransport,
  type PaystackSandboxInstalledTransportDeps,
} from "./providers/paystack/sandboxInstalledTransport.js";
export {
  PAYSWAP_BASE_SEPOLIA_USDC_ASSET,
  PAYSWAP_BASE_SEPOLIA_USDC_BINDING,
  PAYSWAP_BASE_SEPOLIA_USDC_BINDING_BYTES,
  PAYSWAP_BASE_SEPOLIA_USDC_BINDING_DIGEST,
  PAYSWAP_BASE_SEPOLIA_USDC_CHAIN_ID,
  PAYSWAP_BASE_SEPOLIA_USDC_CONTRACT,
  PAYSWAP_BASE_SEPOLIA_USDC_PROVIDER_ID,
  PAYSWAP_BASE_SEPOLIA_USDC_SERVICE,
  PAYSWAP_CHAIN_RAIL_ADAPTER_CATALOGUE_BINDINGS,
} from "./chainRailCatalogue.js";
export {
  createPayswapChainOwnershipChallenge,
  verifyPayswapChainMerchantBinding,
  verifyPayswapChainOwnershipChallenge,
  type PayswapChainMerchantBindingResult,
  type PayswapChainMerchantIdentity,
  type PayswapChainOwnershipVerifyRefusalCode,
  type PayswapChainOwnershipVerifyResult,
  type PayswapChainSignatureVerifier,
} from "./chainRailIdentity.js";
export {
  createPayswapChainReturnLedger,
  type PayswapChainRecordedCollection,
  type PayswapChainRecordedReturn,
  type PayswapChainReturnLedger,
  type PayswapChainReturnReserveRefusalCode,
  type PayswapChainReturnReserveResult,
} from "./chainRailRefundLedger.js";
export {
  createBaseSepoliaUsdcTransport,
  type BaseSepoliaCustodyApiPort,
  type BaseSepoliaPaymentLookupResult,
  type BaseSepoliaPaymentRequestResult,
  type BaseSepoliaReturnTransferResult,
  type BaseSepoliaRpcPort,
  type BaseSepoliaUsdcTransportDeps,
} from "./providers/chain/baseSepoliaUsdcTransport.js";
export * from "./contractAdapter/index.js";
