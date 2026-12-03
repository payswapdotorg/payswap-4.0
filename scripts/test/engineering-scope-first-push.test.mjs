/**
 * Out-of-band tooling battery —— firstPushBase 的 fork 缺陷（payswapdotorg fork 无
 * origin/staging）：scripts/engineering-tests/scope.mjs 的首次推送基线只认
 * origin/staging，缺失时严格报错（上游法则注释：不猜测其他分支）。本 fork 的每次
 * 首次推送都撞该错误，只能靠调用方 ZCODE_PRE_PUSH_BASE 覆盖。
 *
 * 被测法则：
 * 1. origin/staging 在场 → 首推基线 = merge-base(origin/staging, HEAD)（上游法则原样）。
 * 2. origin/staging 缺席 → 回退到远端真实默认分支（origin/HEAD 符号解析 → origin/main）
 *    —— 不是猜测任意分支，是仓库自身的实际集成线；上游仓库行为不变。
 * 3. 三个候选全部缺席 → 严格报错（不乐观默认 —— 法则精神保留）。
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { resolveScope } from "../engineering-tests/scope.mjs";

const ZERO = "0".repeat(40);

function gitIn(root, ...args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
}

function makeRepo({ withStaging = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), "payswap-scope-first-push-"));
  gitIn(root, "init", "-q", "--initial-branch=main");
  gitIn(root, "config", "user.email", "fixture@example.invalid");
  gitIn(root, "config", "user.name", "fixture");
  writeFileSync(join(root, "base.txt"), "base\n", "utf8");
  gitIn(root, "add", "base.txt");
  gitIn(root, "commit", "-q", "-m", "base");
  const base = gitIn(root, "rev-parse", "HEAD");
  gitIn(root, "update-ref", "refs/remotes/origin/main", base);
  if (withStaging) {
    gitIn(root, "update-ref", "refs/remotes/origin/staging", base);
  }
  writeFileSync(join(root, "feat.txt"), "feat\n", "utf8");
  gitIn(root, "add", "feat.txt");
  gitIn(root, "commit", "-q", "-m", "feat");
  const head = gitIn(root, "rev-parse", "HEAD");
  return { root, base, head, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function firstPushStdin(head) {
  return `refs/heads/feat/x ${head} refs/heads/feat/x ${ZERO}`;
}

test("first push with origin/staging present bases on the staging merge-base (upstream law preserved)", async () => {
  const fixture = makeRepo({ withStaging: true });
  try {
    const scope = await resolveScope(
      fixture.root,
      { scope: "push" },
      { ZCODE_PRE_PUSH_STDIN: firstPushStdin(fixture.head) },
    );
    assert.deepEqual(scope.bases, [fixture.base]);
  } finally {
    fixture.cleanup();
  }
});

test("first push without origin/staging falls back to the remote default branch (fork defect: today this throws)", async () => {
  const fixture = makeRepo();
  try {
    const scope = await resolveScope(
      fixture.root,
      { scope: "push" },
      { ZCODE_PRE_PUSH_STDIN: firstPushStdin(fixture.head) },
    );
    assert.deepEqual(scope.bases, [fixture.base]);
  } finally {
    fixture.cleanup();
  }
});

test("first push with no integration ref at all still rejects strictly (no optimistic default)", async () => {
  const fixture = makeRepo();
  try {
    gitIn(fixture.root, "update-ref", "-d", "refs/remotes/origin/main");
    await assert.rejects(() =>
      resolveScope(fixture.root, { scope: "push" }, { ZCODE_PRE_PUSH_STDIN: firstPushStdin(fixture.head) }),
    );
  } finally {
    fixture.cleanup();
  }
});
