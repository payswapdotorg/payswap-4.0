#!/usr/bin/env node
/**
 * Compile-checks apps/zcode-cli/native/payswap-broker-peer-windows/Program.cs
 * using the same csc.exe flags as prepare-payswap-broker-peer-helper.mjs
 * (/warnaserror+, /target:exe, /platform:x64, System.Core.dll, System.ServiceProcess.dll).
 *
 * Output is written to a temporary directory and cleaned up immediately so the
 * worktree stays clean. On non-Windows hosts (or where csc.exe is unavailable),
 * degrades cleanly with a skip notice unless PAYSWAP_REQUIRE_CSC=1.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const sourceRoot = join(repoRoot, "apps", "zcode-cli", "native", "payswap-broker-peer-windows");
const requireCsc = process.env.PAYSWAP_REQUIRE_CSC === "1";

function resolveCsc() {
  const candidates = [
    process.env.ZCODE_CSC_PATH?.trim(),
    "C:/Windows/Microsoft.NET/Framework64/v4.0.30319/csc.exe",
    "C:/Windows/Microsoft.NET/Framework/v4.0.30319/csc.exe",
  ].filter(Boolean);
  return candidates.find((p) => existsSync(p)) ?? null;
}

if (process.platform !== "win32") {
  if (requireCsc) {
    console.error("[check-windows-helper-compile] PAYSWAP_REQUIRE_CSC=1 set on non-Windows host.");
    process.exit(1);
  }
  console.warn(
    "WARNING: [check-windows-helper-compile] SKIPPED on non-Windows host (" +
      process.platform +
      "); Program.cs was NOT compiled here. Windows CI enforces PAYSWAP_REQUIRE_CSC=1.",
  );
  process.exit(0);
}

const cscPath = resolveCsc();
if (!cscPath) {
  if (requireCsc) {
    console.error("[check-windows-helper-compile] csc.exe not found (set ZCODE_CSC_PATH).");
    process.exit(1);
  }
  console.warn(
    "WARNING: [check-windows-helper-compile] SKIPPED because csc.exe was not found on this host; Program.cs was NOT compiled. Set PAYSWAP_REQUIRE_CSC=1 / ZCODE_CSC_PATH to enforce.",
  );
  process.exit(0);
}

for (const file of ["Program.cs", "app.manifest"]) {
  if (!existsSync(join(sourceRoot, file))) {
    console.error(`[check-windows-helper-compile] missing ${file} in ${sourceRoot}`);
    process.exit(1);
  }
}

const outDir = mkdtempSync(join(tmpdir(), "payswap-helper-compile-check-"));
const outExe = join(outDir, "payswap-broker-peer-helper.exe");
try {
  const res = spawnSync(
    cscPath,
    [
      "/nologo",
      "/optimize+",
      "/target:exe",
      "/platform:x64",
      "/warnaserror+",
      "/win32manifest:app.manifest",
      "/reference:System.Core.dll",
      "/reference:System.ServiceProcess.dll",
      `/out:${outExe}`,
      "Program.cs",
    ],
    { cwd: sourceRoot, encoding: "utf8" },
  );
  if (res.error) {
    console.error(`[check-windows-helper-compile] failed to spawn csc.exe: ${res.error.message}`);
    process.exit(1);
  }
  if (res.status !== 0) {
    console.error("[check-windows-helper-compile] Program.cs failed to compile (/warnaserror+):");
    if (res.stdout) console.error(res.stdout.trim());
    if (res.stderr) console.error(res.stderr.trim());
    process.exit(res.status ?? 1);
  }
  if (!existsSync(outExe)) {
    console.error("[check-windows-helper-compile] csc.exe exited 0 but produced no output binary.");
    process.exit(1);
  }
  console.log("[check-windows-helper-compile] Program.cs compiled cleanly (/warnaserror+).");
} finally {
  rmSync(outDir, { recursive: true, force: true });
}
