/**
 * PaySwap P8.3 —— installed releases：已安装 release 的生命周期法则（durable、INSERT-only）。
 *
 * 规范全文 = docs/payswap/p9/provider-admission.md「Installed releases」；
 * 立法 = 本目录 CONTRACT.md「P8.3 —— installed releases」。违反下列法则即实现缺陷。
 *
 * 1. **安装即验证**：`install(bundle)` 只在 release 法则给出 resolved / revoked 时写行；refused
 *    原样透传、零写入。验证所需的 `currentFor` 由本存储供给 —— 该 provider 迄今验证过的最高
 *    policy revision 及其策略摘要，**跨越 remove 与重装保留**：回滚在任何生命周期动作之后都被拒。
 * 2. **状态由事件折叠派生**：absent → (install) active ⇄ (pause / resume) paused；
 *    active|paused → (revoke) revoked-by-user；任意已装状态 → (remove) removed；
 *    任意 → (policy-revoked) revoked-by-policy。同一事实不存两处。
 * 3. **用户撤销对其 revision 终局**：同 revision 再装 = `release_revision_revoked`；只有更高
 *    revision 可装。remove 之后同一 bundle 可重装（全新安装）。
 * 4. **使用时重验**：`resolve` / `activeReleases` / `resume` 对现行 bundle 按当前的信任锚、
 *    当前时间、当前平台重新验证；过期、锚被撤、平台变更 —— 一律不运行，但记录不改写。
 * 5. **时间与信任皆注入**：`now()` / `platform` / `trustAnchors` 由宿主装配供给；本模块不读
 *    时钟、不读环境。
 * 6. **不动过去**：收据、证据、计划操作、customer 动作、恢复冻结各有其表；此处任何事件都不写它们。
 * 7. **对任何输入不抛**（库关闭除外 —— 沿用 store 的 assertOpen 纪律）；拒绝码闭集
 *    `PAYSWAP_INSTALLED_RELEASE_ISSUE_CODES`，release 法则自身的拒绝原样透传。
 */

import {
  PAYSWAP_RELEASE_PLATFORM_PATTERN,
  parsePayswapProviderId,
  parsePayswapReleaseTrustAnchor,
  verifyPayswapReleaseBundle,
  type PayswapExtensionProviderId,
  type PayswapExtensionReleaseRef,
  type PayswapReleaseIssueCode,
  type PayswapReleasePolicy,
  type PayswapReleasePolicySummary,
  type PayswapReleaseTrustAnchor,
  type PayswapResolvedRelease,
} from "@zcode/shared/payswap";
import type { PayswapDurableStateStore } from "./durableState.js";
import type {
  PayswapReleaseEventKind,
  PayswapReleaseEventRecord,
} from "./durableStateInstalledReleases.js";

/** store 面的 typed 拒绝码闭集（与 release 法则的拒绝码族并存、不重名）。 */
export const PAYSWAP_INSTALLED_RELEASE_ISSUE_CODES = [
  "release_event_input_invalid",
  "release_store_tampered",
  "release_not_installed",
  "release_paused",
  "release_revoked",
  "release_state_conflict",
  "release_revision_revoked",
] as const;
export type PayswapInstalledReleaseIssueCode = (typeof PAYSWAP_INSTALLED_RELEASE_ISSUE_CODES)[number];

/** 本层的拒绝：store 自己的码，或 release 法则的拒绝原样透传。 */
export interface PayswapInstalledReleaseIssue {
  readonly code: PayswapInstalledReleaseIssueCode | PayswapReleaseIssueCode;
  readonly path: string;
  readonly detail: string;
}

/** 一个已安装 release 的身份事实（读自 install 行，不需重新验证）。 */
export interface PayswapInstalledRelease {
  readonly ref: PayswapExtensionReleaseRef;
  readonly policyDigest: string;
  readonly installedAt: string;
}

export type PayswapInstalledReleaseState =
  | { readonly kind: "absent" }
  | { readonly kind: "active"; readonly installed: PayswapInstalledRelease }
  | { readonly kind: "paused"; readonly installed: PayswapInstalledRelease }
  | {
      readonly kind: "revoked";
      readonly by: "user" | "policy";
      readonly installed: PayswapInstalledRelease | null;
    }
  | { readonly kind: "removed" };

export type PayswapInstalledReleaseStateResult =
  | { readonly kind: "state"; readonly state: PayswapInstalledReleaseState }
  | { readonly kind: "refused"; readonly code: "release_store_tampered" };

export type PayswapInstallResult =
  | {
      readonly kind: "installed";
      /** new = 本机首次见到该策略；reinstalled = 已知的策略在 remove 之后重新安装。 */
      readonly status: "new" | "unchanged" | "reinstalled";
      readonly state: PayswapInstalledReleaseState;
      readonly release: PayswapResolvedRelease;
    }
  | { readonly kind: "revoked"; readonly state: PayswapInstalledReleaseState; readonly policy: PayswapReleasePolicy }
  | { readonly kind: "refused"; readonly issues: readonly PayswapInstalledReleaseIssue[] };

export type PayswapLifecycleResult =
  | { readonly kind: "changed" | "unchanged"; readonly state: PayswapInstalledReleaseState }
  | { readonly kind: "refused"; readonly issues: readonly PayswapInstalledReleaseIssue[] };

export type PayswapResolveResult =
  | {
      readonly kind: "active";
      readonly release: PayswapResolvedRelease;
      readonly sequence: number;
      /** Latest event that ended grants, independent of version and wall clock. */
      readonly consentBarrier: number;
    }
  | {
      readonly kind: "inactive";
      readonly state: PayswapInstalledReleaseState;
      readonly issues: readonly PayswapInstalledReleaseIssue[];
    };

export interface PayswapInstalledReleaseEntry {
  readonly providerId: PayswapExtensionProviderId;
  readonly state: PayswapInstalledReleaseState;
}

export interface PayswapInstalledReleaseStore {
  /** Same policy and revision checks as install, without appending an event. */
  readonly inspect: (bundle: Uint8Array) => ReturnType<typeof verifyPayswapReleaseBundle>;
  readonly install: (bundle: Uint8Array) => PayswapInstallResult;
  readonly pause: (providerId: string) => PayswapLifecycleResult;
  readonly resume: (providerId: string) => PayswapLifecycleResult;
  readonly revoke: (providerId: string) => PayswapLifecycleResult;
  readonly remove: (providerId: string) => PayswapLifecycleResult;
  /** 现行状态（不重新验证；库被篡改 = refused）。 */
  readonly state: (providerId: string) => PayswapInstalledReleaseStateResult;
  /** 现行 release，按当前的信任、时间、平台重新验证；不运行时给出原因。 */
  readonly resolve: (providerId: string) => PayswapResolveResult;
  /** 重启恢复集：此刻应当运行的全部 release（逐个重新验证）。 */
  readonly activeReleases: () => readonly PayswapResolvedRelease[];
  /** 有过事件的全部 provider 及其现行状态（UI 投影；被篡改的 provider 标为 refused）。 */
  readonly list: () => readonly (
    | PayswapInstalledReleaseEntry
    | { readonly kind: "refused"; readonly providerId: string; readonly code: "release_store_tampered" }
  )[];
}

export interface PayswapInstalledReleaseStoreDependencies {
  readonly faces: Pick<
    PayswapDurableStateStore,
    "appendReleaseEvent" | "listReleaseEvents" | "listReleaseProviders"
  >;
  /** 宿主装配供给；空集 = 本机不信任任何 release 授权方（可分发包的缺省）。 */
  readonly trustAnchors: readonly PayswapReleaseTrustAnchor[];
  readonly platform: string;
  /** 毫秒纪元时间；本模块不读时钟。 */
  readonly now: () => number;
}

type Events = readonly PayswapReleaseEventRecord[];

const ABSENT: PayswapInstalledReleaseState = Object.freeze({ kind: "absent" });
const REMOVED: PayswapInstalledReleaseState = Object.freeze({ kind: "removed" });

function issue(
  code: PayswapInstalledReleaseIssueCode,
  path: string,
  detail: string,
): PayswapInstalledReleaseIssue {
  return { code, path, detail };
}

function refused(...issues: readonly PayswapInstalledReleaseIssue[]): { readonly kind: "refused"; readonly issues: readonly PayswapInstalledReleaseIssue[] } {
  return { kind: "refused", issues: Object.freeze([...issues]) };
}

const INPUT_INVALID = refused(issue("release_event_input_invalid", "", "the input is not well-formed"));
const STORE_TAMPERED = refused(issue("release_store_tampered", "", "a recorded release no longer matches its digest"));
const NOT_INSTALLED = refused(issue("release_not_installed", "", "no release is installed for this provider"));
const STATE_CONFLICT = refused(issue("release_state_conflict", "", "this action does not apply to the provider's current state"));

function installedOf(event: PayswapReleaseEventRecord): PayswapInstalledRelease | null {
  if (event.releaseRef === null || event.policyDigest === null) return null;
  return Object.freeze({
    ref: event.releaseRef,
    policyDigest: event.policyDigest,
    installedAt: event.at,
  });
}

/** 状态由事件折叠派生（规范「Events and states」表，逐行照搬）。 */
export function derivePayswapInstalledReleaseState(events: Events): PayswapInstalledReleaseState {
  let state: PayswapInstalledReleaseState = ABSENT;
  const carried = (): PayswapInstalledRelease | null =>
    state.kind === "active" || state.kind === "paused" || state.kind === "revoked" ? state.installed : null;
  for (const event of events) {
    switch (event.event) {
      case "install": {
        const installed = installedOf(event);
        if (installed !== null) state = Object.freeze({ kind: "active", installed });
        break;
      }
      case "pause":
        if (state.kind === "active") state = Object.freeze({ kind: "paused", installed: state.installed });
        break;
      case "resume":
        if (state.kind === "paused") state = Object.freeze({ kind: "active", installed: state.installed });
        break;
      case "revoke":
        if (state.kind === "active" || state.kind === "paused") {
          state = Object.freeze({ kind: "revoked", by: "user", installed: state.installed });
        }
        break;
      case "remove":
        if (state.kind !== "absent") state = REMOVED;
        break;
      case "policy-revoked":
        state = Object.freeze({ kind: "revoked", by: "policy", installed: carried() });
        break;
    }
  }
  return state;
}

/** 迄今验证过的最高 policy revision 及其策略摘要 —— 回滚法则的对照项。 */
export function payswapInstalledReleaseSummary(events: Events): PayswapReleasePolicySummary | null {
  let summary: PayswapReleasePolicySummary | null = null;
  for (const event of events) {
    if (event.policyRevision === null || event.policyDigest === null) continue;
    if (summary === null || event.policyRevision >= summary.revision) {
      summary = Object.freeze({ revision: event.policyRevision, policyDigest: event.policyDigest });
    }
  }
  return summary;
}

function latestInstallBundle(events: Events): Uint8Array | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.event === "install") return event.bundle;
  }
  return null;
}

type Read = { readonly kind: "events"; readonly events: Events } | { readonly kind: "refused" };

/**
 * 生命周期法则。IO 全经 `faces`；本模块无自有状态 —— 两个实例指向同一库文件即等同
 * （重启 = 同一文件、全新实例）。
 */
export function createPayswapInstalledReleaseStore(
  dependencies: PayswapInstalledReleaseStoreDependencies,
): PayswapInstalledReleaseStore {
  const raw = dependencies as unknown;
  const record = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  function broken(): never {
    throw new Error("PaySwap installed release store requires its faces, well-formed trust anchors, a platform and a clock");
  }
  // 信任锚：缺省为空（fail-closed）。在场则必须逐个形状合法 —— 配置错误使构造失败，
  // 绝不静默跳过（与 release 法则「说不清自己的信任就什么都不验证」同一条纪律）。
  const anchors: PayswapReleaseTrustAnchor[] = [];
  if (record.trustAnchors !== undefined) {
    if (!Array.isArray(record.trustAnchors)) broken();
    for (const entry of record.trustAnchors) {
      const anchor = parsePayswapReleaseTrustAnchor(entry);
      if (anchor === null) broken();
      anchors.push(anchor);
    }
  }
  const faces = record.faces;
  if (
    typeof faces !== "object" ||
    faces === null ||
    typeof (faces as Record<string, unknown>).appendReleaseEvent !== "function" ||
    typeof (faces as Record<string, unknown>).listReleaseEvents !== "function" ||
    typeof (faces as Record<string, unknown>).listReleaseProviders !== "function"
  ) {
    broken();
  }
  const rawPlatform = record.platform;
  if (typeof rawPlatform !== "string" || !PAYSWAP_RELEASE_PLATFORM_PATTERN.test(rawPlatform)) broken();
  const platform = rawPlatform;
  const suppliedClock: unknown = record.now;
  if (typeof suppliedClock !== "function") broken();
  const store = faces as PayswapInstalledReleaseStoreDependencies["faces"];
  const clock = suppliedClock as () => number;

  function readEvents(providerId: string): Read {
    const listed = store.listReleaseEvents(providerId);
    return listed.status === "ok" ? { kind: "events", events: listed.events } : { kind: "refused" };
  }

  function verify(bundle: Uint8Array): ReturnType<typeof verifyPayswapReleaseBundle> {
    return verifyPayswapReleaseBundle(bundle, {
      trustAnchors: anchors,
      now: clock(),
      platform,
      // 读不出的历史（被篡改）= 无从对照：验证本身可能通过，但写入之前必被下方拒绝。
      currentFor: (providerId) => {
        const read = readEvents(providerId);
        return read.kind === "events" ? (payswapInstalledReleaseSummary(read.events) ?? null) : null;
      },
    });
  }

  function extensionId(providerId: unknown): PayswapExtensionProviderId | null {
    const identity = parsePayswapProviderId(providerId);
    return identity !== null && identity.kind === "extension" ? identity.providerId : null;
  }

  function append(
    providerId: PayswapExtensionProviderId,
    event: PayswapReleaseEventKind,
    policy: { readonly revision: number; readonly digest: string; readonly ref: PayswapExtensionReleaseRef | null; readonly bundle: Uint8Array } | null,
  ): readonly PayswapInstalledReleaseIssue[] | null {
    const appended = store.appendReleaseEvent({
      providerId,
      event,
      at: new Date(clock()).toISOString(),
      ...(policy === null
        ? {}
        : {
            policyRevision: policy.revision,
            policyDigest: policy.digest,
            releaseRef: policy.ref,
            bundle: policy.bundle,
          }),
    });
    return appended.status === "recorded" ? null : INPUT_INVALID.issues;
  }

  function install(bundle: Uint8Array): PayswapInstallResult {
    const verification = verify(bundle);
    if (verification.kind === "refused") return { kind: "refused", issues: verification.issues };
    const providerId =
      verification.kind === "revoked"
        ? verification.policy.providerId
        : verification.release.ref.providerId;
    const read = readEvents(providerId);
    if (read.kind === "refused") return { kind: "refused", issues: STORE_TAMPERED.issues };
    const state = derivePayswapInstalledReleaseState(read.events);

    if (verification.kind === "revoked") {
      const { policy, policyDigest, status } = verification;
      if (status === "unchanged" && state.kind === "revoked" && state.by === "policy") {
        return { kind: "revoked", state, policy };
      }
      const carried = state.kind === "active" || state.kind === "paused" || state.kind === "revoked" ? state.installed : null;
      const failed = append(providerId, "policy-revoked", { revision: policy.revision, digest: policyDigest, ref: null, bundle });
      if (failed !== null) return { kind: "refused", issues: failed };
      return {
        kind: "revoked",
        state: Object.freeze({ kind: "revoked", by: "policy", installed: carried }),
        policy,
      };
    }

    const { release, status } = verification;
    // 用户撤销对其 revision 终局：只有更高的 revision 才能重新赢得信任。
    if (
      state.kind === "revoked" &&
      state.by === "user" &&
      state.installed !== null &&
      release.ref.policyRevision <= state.installed.ref.policyRevision
    ) {
      return {
        kind: "refused",
        issues: [
          issue(
            "release_revision_revoked",
            "revision",
            `revision ${release.ref.policyRevision} was revoked by the user; only a later revision can be installed`,
          ),
        ],
      };
    }
    // 已知且现行的策略：不添行、不改状态。
    if (status === "unchanged" && state.kind === "active") {
      return { kind: "installed", status: "unchanged", state, release };
    }
    const failed = append(providerId, "install", {
      revision: release.ref.policyRevision,
      digest: release.policyDigest,
      ref: release.ref,
      bundle,
    });
    if (failed !== null) return { kind: "refused", issues: failed };
    return {
      kind: "installed",
      status: status === "unchanged" ? "reinstalled" : "new",
      state: Object.freeze({
        kind: "active",
        installed: Object.freeze({
          ref: release.ref,
          policyDigest: release.policyDigest,
          installedAt: new Date(clock()).toISOString(),
        }),
      }),
      release,
    };
  }

  type Action = "pause" | "resume" | "revoke" | "remove";

  function lifecycle(providerId: unknown, action: Action): PayswapLifecycleResult {
    const id = extensionId(providerId);
    if (id === null) return INPUT_INVALID;
    const read = readEvents(id);
    if (read.kind === "refused") return STORE_TAMPERED;
    const state = derivePayswapInstalledReleaseState(read.events);
    const installed = state.kind === "active" || state.kind === "paused" || state.kind === "revoked" ? state.installed : null;
    const notInstalled = state.kind === "absent" || state.kind === "removed";
    // 箭头函数在收窄之后创建：`id` 的非空收窄随之保留。
    const record = (event: PayswapReleaseEventKind, next: PayswapInstalledReleaseState): PayswapLifecycleResult => {
      const failed = append(id, event, null);
      return failed === null ? { kind: "changed", state: next } : { kind: "refused", issues: failed };
    };

    switch (action) {
      case "pause":
        if (state.kind === "paused") return { kind: "unchanged", state };
        if (notInstalled) return NOT_INSTALLED;
        if (state.kind !== "active") return STATE_CONFLICT;
        return record("pause", Object.freeze({ kind: "paused", installed: state.installed }));
      case "resume":
        if (state.kind === "active") return { kind: "unchanged", state };
        if (notInstalled) return NOT_INSTALLED;
        if (state.kind !== "paused") return STATE_CONFLICT;
        // 恢复前重验：暂停期间策略可能已过期、锚可能已被撤。
        {
          const bundle = latestInstallBundle(read.events);
          if (bundle === null) return STORE_TAMPERED;
          const verification = verify(bundle);
          if (verification.kind === "refused") return { kind: "refused", issues: verification.issues };
          if (verification.kind !== "resolved") return STATE_CONFLICT;
          return record("resume", Object.freeze({ kind: "active", installed: state.installed }));
        }
      case "revoke":
        if (state.kind === "revoked") return { kind: "unchanged", state };
        if (notInstalled) return NOT_INSTALLED;
        return record("revoke", Object.freeze({ kind: "revoked", by: "user", installed }));
      case "remove":
        if (notInstalled) return { kind: "unchanged", state };
        return record("remove", REMOVED);
    }
  }

  function state(providerId: unknown): PayswapInstalledReleaseStateResult {
    const id = extensionId(providerId);
    if (id === null) {
      return { kind: "state", state: ABSENT };
    }
    const read = readEvents(id);
    if (read.kind === "refused") return { kind: "refused", code: "release_store_tampered" };
    return { kind: "state", state: derivePayswapInstalledReleaseState(read.events) };
  }

  function resolve(providerId: unknown): PayswapResolveResult {
    const id = extensionId(providerId);
    if (id === null) {
      return { kind: "inactive", state: ABSENT, issues: INPUT_INVALID.issues };
    }
    const read = readEvents(id);
    if (read.kind === "refused") {
      return { kind: "inactive", state: ABSENT, issues: STORE_TAMPERED.issues };
    }
    const current = derivePayswapInstalledReleaseState(read.events);
    if (current.kind === "active") {
      const bundle = latestInstallBundle(read.events);
      if (bundle === null) return { kind: "inactive", state: current, issues: STORE_TAMPERED.issues };
      const verification = verify(bundle);
      if (verification.kind === "resolved") {
        const barrier = read.events.findLast(
          ({ event }) => event === "remove" || event === "revoke" || event === "policy-revoked",
        );
        return {
          kind: "active",
          release: verification.release,
          sequence: read.events.at(-1)!.seq,
          consentBarrier: barrier?.seq ?? 0,
        };
      }
      if (verification.kind === "revoked") {
        // 存的是批准 bundle，现行策略却已是撤销：与 revoked 同一条拒绝。
        return { kind: "inactive", state: current, issues: [issue("release_revoked", "", "the provider's release was revoked")] };
      }
      return { kind: "inactive", state: current, issues: verification.issues };
    }
    if (current.kind === "paused") return { kind: "inactive", state: current, issues: [issue("release_paused", "", "the provider is paused")] };
    if (current.kind === "revoked") return { kind: "inactive", state: current, issues: [issue("release_revoked", "", "the provider's release was revoked")] };
    return { kind: "inactive", state: current, issues: NOT_INSTALLED.issues };
  }

  return {
    inspect: verify,
    install,
    pause: (providerId) => lifecycle(providerId, "pause"),
    resume: (providerId) => lifecycle(providerId, "resume"),
    revoke: (providerId) => lifecycle(providerId, "revoke"),
    remove: (providerId) => lifecycle(providerId, "remove"),
    state,
    resolve,
    activeReleases(): readonly PayswapResolvedRelease[] {
      const active: PayswapResolvedRelease[] = [];
      for (const providerId of store.listReleaseProviders().providerIds) {
        const resolved = resolve(providerId);
        if (resolved.kind === "active") active.push(resolved.release);
      }
      return active;
    },
    list() {
      return store.listReleaseProviders().providerIds.map((providerId) => {
        const id = extensionId(providerId);
        if (id === null) return { kind: "refused" as const, providerId, code: "release_store_tampered" as const };
        const read = readEvents(id);
        if (read.kind === "refused") return { kind: "refused" as const, providerId, code: "release_store_tampered" as const };
        return { providerId: id, state: derivePayswapInstalledReleaseState(read.events) };
      });
    },
  };
}
