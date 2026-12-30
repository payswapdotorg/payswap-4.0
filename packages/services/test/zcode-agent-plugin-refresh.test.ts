/**
 * Desktop CONTRACT, "A plugin is available from the next task": the enabled set and its
 * configuration are read once per agent process, so after a plugin changes every idle agent
 * process is retired and its workspace restarts under the configuration that runs now.
 * A process with a request in flight, or whose storage start-up has not settled, is left alone.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { zCodeAgentProcessIsIdle } from "../src/zcode-agent/zcodeAgentProcessManager.js";

function process(overrides: Partial<Parameters<typeof zCodeAgentProcessIsIdle>[0]> = {}) {
  return {
    exited: false,
    client: { pendingOperationRequestCount: 0, storageStartup: { isWaiting: false } },
    ...overrides,
  };
}

describe("which agent processes are retired after a plugin changes", () => {
  it("idle means alive, nothing in flight and storage start-up settled", () => {
    expect(zCodeAgentProcessIsIdle(process())).toBe(true);
    expect(zCodeAgentProcessIsIdle(process({ exited: true }))).toBe(false);
    expect(zCodeAgentProcessIsIdle(process({ client: { pendingOperationRequestCount: 1, storageStartup: { isWaiting: false } } }))).toBe(false);
    expect(zCodeAgentProcessIsIdle(process({ client: { pendingOperationRequestCount: 0, storageStartup: { isWaiting: true } } }))).toBe(false);
  });

  // The service spawns real agent processes; its assembly is pinned the way the reader bridge's is.
  it("every plugin change that a task can see retires the idle processes once the change is recorded", () => {
    const source = readFileSync(join(import.meta.dirname, "../src/zcode-agent/zcodeAgentService.ts"), "utf8").replace(/\r\n/g, "\n");
    const method = (name: string) => {
      const start = source.indexOf(`async ${name}(`);
      if (start === -1) throw new Error(`no method ${name}`);
      const end = source.indexOf("\n    async ", start + 1);
      return source.slice(start, end === -1 ? undefined : end);
    };
    for (const name of ["setPluginEnabled", "uninstallPlugin", "updatePlugin", "restoreBuiltinPlugin", "resetPluginConfig"]) {
      expect(method(name), name).toMatch(/await client\.request\([\s\S]*zcodeProtocolMethods\./);
      // After the change is recorded, before the answer returns — never before the request.
      expect(method(name), name).toMatch(/\);\n(?:\s*\/\/[^\n]*\n)*\s*processManager\.disposeIdle\(\);\n\s*return result;/);
    }
    // A dry run changes nothing and retires nothing.
    for (const name of ["installPlugin", "configurePlugin"]) {
      expect(method(name), name).toMatch(/if \(!params\.dryRun\) processManager\.disposeIdle\(\);/);
    }
    // Reads never retire anything.
    for (const name of ["listPlugins", "describePlugin", "validatePlugin"]) {
      if (source.includes(`async ${name}(`)) expect(method(name), name).not.toMatch(/disposeIdle/);
    }
  });
});
