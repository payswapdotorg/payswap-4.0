/**
 * PaySwap P8.3 —— 「这个 release 此刻是否仍在运行」的宿主答案：腿端口
 * `createPayswapProviderLegPort` 的 `isReleaseRunning` 的生产装配半。
 *
 * 法则（normative）：
 * - **只读 installed release 记录**：答案来自 `PayswapInstalledReleaseStore.resolve` —— 它按
 *   当前的信任锚、时间与平台重新验证存储的 bundle。本模块不另存状态、不缓存：每次都问，
 *   所以暂停、更新、撤销、移除在下一次提问时即刻生效。
 * - **「在运行」= 此刻 active，且就是这一个 release**：provider、version、definition digest、
 *   policy revision 与记录里现行的那一个全等。更新之后，旧 release 永远答否，新的才答是。
 * - **暂停期间答否，恢复后答是**：暂停可逆 —— 它挡住暂停期间的派发；恢复没有改变任何
 *   将要运行的东西。撤销与移除不可逆：恒答否。
 * - **一切不确定都答否**：过期、不再受信、平台不符、记录被篡改 —— `resolve` 对这些都答
 *   inactive，这里原样答否（fail-closed）。形状不合的参数同样答否。
 * - **问了安装就一并判安装**（第二参数）：release 的四个字段标识字节，不标识安装 —— 同一字节包
 *   移除后再装是另一次安装。给出 `consentBarrier`（规划批准时所依的那一次移除/撤销序号）时，
 *   记录现行屏障与它不等即答否。暂停与恢复不动屏障。不问安装（省略第二参数）只判 release。
 */

import { parsePayswapExtensionReleaseRef, type PayswapExtensionReleaseRef } from "@zcode/shared/payswap";
import type { PayswapInstalledReleaseStore } from "./installedReleaseStore.js";

export function createPayswapReleaseRunningReader(
  installedReleases: Pick<PayswapInstalledReleaseStore, "resolve">,
): (release: PayswapExtensionReleaseRef, consentBarrier?: number) => boolean {
  return (release, consentBarrier) => {
    const asked = parsePayswapExtensionReleaseRef(release);
    if (asked === null) return false;
    const current = installedReleases.resolve(asked.providerId);
    if (current.kind !== "active") return false;
    if (consentBarrier !== undefined && current.consentBarrier !== consentBarrier) return false;
    const running = current.release.ref;
    return (
      running.providerId === asked.providerId &&
      running.version === asked.version &&
      running.definitionDigest === asked.definitionDigest &&
      running.policyRevision === asked.policyRevision
    );
  };
}
