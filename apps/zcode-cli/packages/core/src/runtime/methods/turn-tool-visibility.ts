import { isPayswapGatewayTool, requireFinancialAccess } from "@zcode/shared/payswap-customer-action-desktop";
import type { AgentRuntimeInternal } from "../internal.js";
import {
  AUTOMATION_MUTATION_TOOL_NAMES,
  AUTOMATION_SELF_PAUSE_TOOL_NAME,
  OFF_PEAK_MUTATION_TOOL_NAMES,
  isAutomationMutationRestrictedTurn,
  isOffPeakCreateRestrictedTurn,
  type RegularTurnLoopState,
} from "./turn-loop-state.js";

export function getTurnTools(runtime: AgentRuntimeInternal, state: RegularTurnLoopState) {
  const disallowed = buildTurnDisallowedTools(state);
  if (state.automationCreateLimitReached) return [];
  const tools = runtime.getTools(state.model);
  const allowed = disallowed ? tools.filter((tool) => !disallowed.has(tool.name)) : tools;
  if (!state.paymentTurn) return allowed;
  requireFinancialAccess(runtime.readPayswapActive);
  // 没有通用搜索、文件、Shell、浏览器或带倒计时的问答工具。只暴露实际网关。
  const gateway = allowed.filter((tool) =>
    isPayswapGatewayTool(tool.name, runtime.registry.getMetadata(tool.name)?.mcpPresentation),
  );
  if (!gateway.length) {
    throw new Error("PaySwap gateway unavailable. Check Payment connections, quit other Preview instances and reopen this task. No payment was submitted by this step.");
  }
  return gateway;
}

function buildTurnDisallowedTools(state: RegularTurnLoopState): Set<string> | null {
  const tools = new Set(state.toolDisallowlist ?? []);
  if (isAutomationMutationRestrictedTurn(state)) {
    // 修复原因：定时任务执行轮只应运行任务 prompt，不能反过来管理自己的定义。
    // 保留 CronList 供只读查询；所有 mutation 在 provider 请求边界统一隐藏。
    for (const toolName of AUTOMATION_MUTATION_TOOL_NAMES) {
      tools.add(toolName);
    }
  }
  if (!state.automationId?.trim()) {
    // CronPauseSelf 的唯一目标是 Host 准入注入的本轮 automationId；普通用户轮、
    // 只有 denylist / queryId 兜底信号的轮都没有可暂停的任务，必须在 provider 边界隐藏。
    // 不并入 AUTOMATION_MUTATION_TOOL_NAMES：那组是“执行轮隐藏”，这里是“非执行轮隐藏”。
    tools.add(AUTOMATION_SELF_PAUSE_TOOL_NAME);
  }
  if (isOffPeakCreateRestrictedTurn(state)) {
    // D49：闲时执行轮禁止再创建闲时任务（免费池自我放大）；OffPeakList 只读保留。
    // 注意 automation 执行轮不进此分支——cron turn 按 D49-3 放行 OffPeakCreate。
    for (const toolName of OFF_PEAK_MUTATION_TOOL_NAMES) {
      tools.add(toolName);
    }
  }
  return tools.size > 0 ? tools : null;
}
