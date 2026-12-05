import { build } from "esbuild";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// 把插件打包为 dist/server.mjs + dist/ui/workspace.html（server 与 office-runtime 同参数：
// bundle + platform node + esm + node24 + createRequire banner；页面为 IIFE 内联进
// workspace.html —— 沙箱 CSP 允许内联脚本，页面零外链依赖，与 site-plugin 的面板同形）。
// dist/ 是构建产物（git 忽略），由官方插件 seed 按 requiredSeedPaths 校验完整性。
const target = dirname(fileURLToPath(import.meta.url));
const root = join(target, "..");
const dist = join(root, "dist");

await rm(dist, { recursive: true, force: true });
await mkdir(join(dist, "ui"), { recursive: true });

await build({
  entryPoints: [join(root, "src/main.ts")],
  outfile: join(dist, "server.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  legalComments: "none",
  banner: {
    js: 'import { createRequire as __createRequire } from "node:module"; const require=__createRequire(import.meta.url);',
  },
  logOverride: { "direct-eval": "silent" },
});

const panel = await build({
  entryPoints: [join(root, "src/ui/workspace/main.ts")],
  bundle: true,
  format: "iife",
  platform: "browser",
  target: "es2022",
  minify: true,
  legalComments: "none",
  write: false,
  // 浏览器 IIFE 无 process —— SDK/zod 的 NODE_ENV 分支在构建期定值（site-plugin 同参）。
  define: { "process.env.NODE_ENV": '"production"' },
  logOverride: { "direct-eval": "silent" },
});
const html = (await readFile(join(root, "src/ui/workspace/workspace.html"), "utf8")).replace(
  "/*__SCRIPT__*/",
  () => panel.outputFiles[0].text.replaceAll("</script", "<\\/script"),
);
await writeFile(join(dist, "ui", "workspace.html"), html);

process.stdout.write(`payswap-plugin: built dist/server.mjs + dist/ui/workspace.html\n`);
