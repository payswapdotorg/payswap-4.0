/**
 * services-payswap 模块清单（architecture-governance managed 模块）。
 * 层：app。修改 requires 时同步更新 architecture-policy.yaml（检查器会校验两者一致）。
 */
export const servicesPayswapModule = {
  id: "services-payswap",
  requires: ["services", "shared", "shared-payswap", "sqlite-migrations"],
  provides: ["services-payswap"],
  publicEntrypoints: ["index.ts", "contract.ts"],
} as const;
