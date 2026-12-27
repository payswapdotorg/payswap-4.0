#!/usr/bin/env node
// 规则改了以后，旧说法常留在别的文档里（同一条规则在多处复述）。这里登记已作废的说法，
// 在当前事实文档里出现即失败。历史计划与重构记录保留当时的写法，不检查。
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const SCAN_ROOTS = ["docs", "apps/zcode-cli/docs"];
const EXCLUDED_PREFIXES = ["docs/plans/", "docs/v4-refactor/"];

const STALE_PHRASES = [
  {
    pattern: /drain (exactly|at most) one guide|one guided drain|最多一条进入同一 turn/i,
    rule: "同一边界一次取出全部已等待的 guide（turn-steering.md「Drain 边界」）",
  },
  {
    pattern: /triggerInputId/,
    rule: "工作段按 guided user 的 triggerEntityId 切分",
  },
  {
    pattern: /hook additional context 拼/i,
    rule: "工具 Hook 文本是批次后的 tool_hook_context 附件，不拼进 tool result（hooks.md「聚合规则」）",
  },
  {
    // 只匹配旧矩阵的加粗原句；更正说明里不加粗的转述不受影响。
    pattern: /\*\*no scope or permission model\*\*/,
    rule: "Paystack 有受限密钥（rk_，resource:read / resource:write）；见 docs/payswap/p8/provider-matrix.md §5 与 provider-facts/paystack-write.md §9（2026-12-27 更正）",
  },
  {
    // 只匹配「68 字符派生仍是现行规则」的现在时陈述；历史记录（过去时/括号转述）不受影响。
    pattern: /psw-`?\s*\+\s*64 hex\s*=\s*68|derivePaystackReference`? derives `?psw-|The adapter derives 68/i,
    rule: "Paystack transfer reference 已更正：新转账在规划时铸出 psw- + UUID（40 字符）、随规划入册、恢复逐字复用；68 字符派生值只作 legacy lookup，新发送一律拒绝；见 docs/payswap/provider-facts/paystack-write.md §6 与 docs/payswap/p8/provider-matrix.md §5（2026-12-27 更正）",
  },
];

async function listMarkdownFiles(dir) {
  const entries = await readdir(join(REPO_ROOT, dir), { withFileTypes: true });
  const nested = await Promise.all(
    entries.map(async (entry) => {
      const path = `${dir}/${entry.name}`;
      if (EXCLUDED_PREFIXES.some((prefix) => `${path}/`.startsWith(prefix))) return [];
      if (entry.isDirectory()) return listMarkdownFiles(path);
      return entry.name.endsWith(".md") ? [path] : [];
    }),
  );
  return nested.flat();
}

const files = (await Promise.all(SCAN_ROOTS.map(listMarkdownFiles))).flat();
const findings = [];
for (const file of files) {
  const lines = (await readFile(join(REPO_ROOT, file), "utf8")).split("\n");
  lines.forEach((line, index) => {
    for (const { pattern, rule } of STALE_PHRASES) {
      if (pattern.test(line)) findings.push(`${file}:${index + 1}: ${line.trim()}\n  -> ${rule}`);
    }
  });
}

if (findings.length > 0) {
  console.error(`Stale doc phrases found (${findings.length}):\n${findings.join("\n")}`);
  process.exit(1);
}
console.log(`No stale doc phrases in ${files.length} files.`);
