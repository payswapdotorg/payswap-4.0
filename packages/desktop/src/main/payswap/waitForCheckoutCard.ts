
import type { PayswapProposalRecord } from "@zcode/shared/payswap";
import type { PayswapWindowChannel } from "./paymentWindows.js";

// 等待只是为了让一次 New Task 在商家点卡后继续。此处从不接受批准、创建授权或调提供商。
// 返回 recheck 后仍须重新读取原始 proposal、grant 和全部执行条件。
export async function waitForCheckoutCard(
  proposalId: string,
  scope: { workspaceKey: string; sessionId: string; principalId: string },
  channel: Pick<PayswapWindowChannel, "owns">,
  read: () => readonly PayswapProposalRecord[],
  pause: () => Promise<void> = () => new Promise((resolve) => setTimeout(resolve, 300)),
): Promise<"pending" | "closed" | "recheck"> {
  const find = () => read().find((row) => row.proposalId === proposalId);
  const card = find();
  const terms = card?.tuple.checkout;
  if (!card || card.status !== "pending" || terms?.provider !== "stripe" ||
      terms.environment !== "sandbox") return "recheck";
  const key = card.tuple.route.legs[0]?.idempotencyKey;
  if (!key || card.workspaceId !== scope.workspaceKey || card.issuingPrincipal !== scope.principalId) {
    return "closed";
  }
  // 30 秒后保持 pending。只检查原卡，不能借用另一笔等额付款的确认。
  const deadline = Date.now() + 30_000;
  for (let remaining = 100; remaining >= 0; remaining--) {
    const current = find();
    if (!current || current.expiresAt <= Date.now() || !channel.owns(scope, key)) return "closed";
    if (current.status === "approved") return "recheck";
    if (current.status !== "pending") return "closed";
    if (!remaining || Date.now() >= deadline) break;
    await pause();
  }
  return "pending";
}
