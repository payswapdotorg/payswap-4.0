// Agent bundle 的暂存动作：把 apps/zcode-cli/packages/cli/dist/zcode.cjs 放进
// bundled-agents/<平台>/glm，并写 meta。
//
// dev 与打包**必须**用同一份暂存实现。
// 只有打包链（prepare-agent-node-bundle.mjs）会暂存是不够的，dev 链
// （scripts/build-desktop-agent-cli.mjs）不会；而 dev 未打包时的 agent 二进制由
// desktopRuntimeEnv.ts 的 resolveBundledZCodeAgentBinaryPath() 解析，候选**只有**
// bundled-agents/，没有 cli/dist/。于是 dev 一直跑着上一次打包时留下的那份 ——
// 实测陈旧 3 天，任何 agent CLI 侧改动在 dev 里静默不生效，排查时会把「改动没生效」
// 误判成「代码没起作用」。两边共用这一份，dev 与打包不可能再各自漂移。
import { copyFileSync, cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

export const AGENT_BUNDLE_SOURCE_RELATIVE = "apps/zcode-cli/packages/cli/dist/zcode.cjs";

/**
 * 修复原因（2026-10-24 真机）：node_repl MCP server（含内联的 CUA agent runtime）
 * 不在 zcode.cjs 里 —— agent 从 ~/.zcode plugin cache 启动它。dev 的 zcode.cjs 是
 * 纯 esbuild bundle（无 SEA 资产），bootstrap 的 filesystem seed rootCandidates 又
 * 解析不到 apps/zcode-cli/packages/node-repl-host（cwd 是工作区不是仓库布局），
 * 于是 dev agent 只能消费 cache 现有内容；cache 的唯一写入者是生产版 agent 的
 * SEA seed（内嵌旧副本），agent 侧改动在 dev 里永远跑不上。
 * 与生产包布局对齐：把源码包 stage 到 glm/packages/node-repl-host，dev agent 的
 * entrypointDir + rootCandidates[0] 即可命中，每次 dev 启动 seed 都从这份最新
 * 构建刷新 cache（生产版翻写只影响它自己后续起的会话——node_repl server 进程
 * 加载代码后不受 cache 变化影响）。
 * 打包链（prepare-agent-node-bundle.mjs）随后会用更完整的 officialPluginPackages
 * 逻辑重 stage 同一目录，这里重复暂存同源内容无害。
 */
const STAGED_NODE_REPL_HOST_ENTRIES = ["dist", ".zcode-plugin", "package.json", "README.md", "scripts"];

// PaySwap 官方插件（P1-C 插件生命周期 E2E 前置）：S0b 基线（已安装未启用 →
// 启动即种子 INSTALLED+DISABLED）与 marketplace 安装管线依赖 rootCandidates[0]
// 从 agent entrypointDir（glm/）解析 packages/payswap-plugin。与 node-repl-host
// 同一理由：dev 链不暂存就会跑上一次打包残留（或根本没有）的旧插件。
const STAGED_PAYSWAP_PLUGIN_ENTRIES = ["dist", ".zcode-plugin", "package.json"];

export function resolveAgentBundlePaths({ repoRoot, platformKey }) {
  const glmDir = resolve(repoRoot, "packages", "desktop", "bundled-agents", platformKey, "glm");
  return {
    cliBundlePath: resolve(repoRoot, AGENT_BUNDLE_SOURCE_RELATIVE),
    glmDir,
    stagedBundlePath: resolve(glmDir, "zcode.cjs"),
    stagedMetaPath: resolve(glmDir, ".node-bundle-meta.json"),
  };
}

/**
 * 干净重建 glm 目录再拷贝。清空是刻意的：electron-builder 整目录拷贝
 * bundled-agents/<平台>/glm → resources/glm，本地工作树里上一次构建残留的原生二进制
 * （zcode-agent / zcode-acp 等）和旧 meta 会被一并打进安装包（CI 干净检出不会有，本地会）。
 */
export function stageAgentBundle({ repoRoot, platformKey, log = console.log }) {
  const { cliBundlePath, glmDir, stagedBundlePath, stagedMetaPath } = resolveAgentBundlePaths({
    repoRoot,
    platformKey,
  });
  if (!existsSync(cliBundlePath)) {
    throw new Error(`[stage:agent-bundle] agent bundle 源产物不存在：${cliBundlePath}`);
  }
  rmSync(glmDir, { recursive: true, force: true });
  mkdirSync(glmDir, { recursive: true });
  copyFileSync(cliBundlePath, stagedBundlePath);
  // J-MVP-5（installed-app 模型配置修复）：agent 运行时按**入口相对路径**解析
  // ZCode Built-in Provider Config（`provider-runtime-env.ts` 候选 1 =
  // <entryDir>/provider/zcode-builtin.json）。dev 布局里 CLI dist 自带 provider/，
  // 但这里只拷 zcode.cjs —— 打包后的 resources/glm 缺 provider/，候选 2（上跳五级
  // 的安装布局路径）也不存在 → agent 侧 "Bundled 与 Active 均不可用" → 模型配置
  // 永远加载失败（现象 = 设置页 "Model configuration failed to load"）。
  // 修法：与 CLI 构建产物同源暂存 provider/zcode-builtin.json（fail-closed：源缺失
  // = CLI 构建未完成，交给打包链报错，不产残缺种子）。
  const providerConfigSource = resolve(
    dirname(cliBundlePath),
    "provider",
    "zcode-builtin.json",
  );
  if (!existsSync(providerConfigSource)) {
    throw new Error(
      `[stage:agent-bundle] CLI 构建产物缺少 provider/zcode-builtin.json：${providerConfigSource}`,
    );
  }
  mkdirSync(resolve(glmDir, "provider"), { recursive: true });
  copyFileSync(providerConfigSource, resolve(glmDir, "provider", "zcode-builtin.json"));
  const meta = {
    runtime: "electron-node",
    entry: "zcode.cjs",
    platform: platformKey,
    source: AGENT_BUNDLE_SOURCE_RELATIVE,
  };
  writeFileSync(stagedMetaPath, `${JSON.stringify(meta, null, 2)}\n`, "utf8");
  // node-repl-host 暂存（见 STAGED_NODE_REPL_HOST_ENTRIES 注释）：dist 缺失说明调用方
  // 还没构建它（build-desktop-agent-cli 的 defaultBuildFilters 会先建再 stage），跳过
  // 并留给打包链报错，不在共享实现里重复校验。
  const nodeReplHostSource = resolve(repoRoot, "apps", "zcode-cli", "packages", "node-repl-host");
  const nodeReplHostTarget = resolve(glmDir, "packages", "node-repl-host");
  if (existsSync(resolve(nodeReplHostSource, "dist", "mcp", "server.js"))) {
    mkdirSync(nodeReplHostTarget, { recursive: true });
    for (const entry of STAGED_NODE_REPL_HOST_ENTRIES) {
      const sourcePath = resolve(nodeReplHostSource, entry);
      if (existsSync(sourcePath)) {
        cpSync(sourcePath, resolve(nodeReplHostTarget, entry), { recursive: true });
      }
    }
    log(`[stage:agent-bundle] staged node-repl-host runtime for dev self-seed`);
  }
  // PaySwap 官方插件暂存：dist/server.mjs 缺失说明调用方还没构建它
  // （build-desktop-agent-cli 的 requiredDevPluginRuntimeBuilds 会先建），跳过并
  // 留给打包链 fail-closed（prepare-agent-node-bundle 的 requiredRuntimePaths），
  // 不产出残缺种子。
  const payswapSource = resolve(repoRoot, "apps", "zcode-cli", "packages", "payswap-plugin");
  const payswapTarget = resolve(glmDir, "packages", "payswap-plugin");
  if (existsSync(resolve(payswapSource, "dist", "server.mjs"))) {
    mkdirSync(payswapTarget, { recursive: true });
    for (const entry of STAGED_PAYSWAP_PLUGIN_ENTRIES) {
      const sourcePath = resolve(payswapSource, entry);
      if (existsSync(sourcePath)) {
        cpSync(sourcePath, resolve(payswapTarget, entry), { recursive: true });
      }
    }
    log(`[stage:agent-bundle] staged payswap-plugin runtime for dev self-seed`);
  }
  log(`[stage:agent-bundle] staged ${stagedBundlePath}`);
  return { stagedBundlePath, stagedMetaPath };
}
