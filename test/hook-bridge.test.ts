import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const scriptPath = path.resolve(import.meta.dirname, "..", "scripts", "hook-bridge.mjs");

function cleanEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.toUpperCase().startsWith("ANTIGRAVITY_")) continue;
    if (key === "CN_TRANSLATOR_BRIDGE_DIR" || key === "CN_TRANSLATOR_DATA_DIR" || key === "PLUGIN_DATA") continue;
    env[key] = value;
  }
  return { ...env, ...extra };
}

function runHook(env: NodeJS.ProcessEnv, payload: unknown): Record<string, unknown> {
  const stdout = execFileSync("node", [scriptPath], {
    input: typeof payload === "string" ? payload : JSON.stringify(payload),
    env,
    encoding: "utf8",
  });
  return JSON.parse(stdout.trim() || "{}");
}

describe("hook-bridge.mjs", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "cn-translator-hook-"));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("persists session metadata, ls-runtime (0600), title-queue on SessionStart/Stop, and injects conversationId", () => {
    const env = cleanEnv({
      CN_TRANSLATOR_DATA_DIR: tempDir,
      ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:54321",
      ANTIGRAVITY_CSRF_TOKEN: "csrf-token-123",
      ANTIGRAVITY_APP_DATA_DIR: "/tmp/app-data",
    });
    const bridgeDir = path.join(tempDir, "bridge");

    const startOut = runHook(env, {
      hookEventName: "SessionStart",
      conversationId: "conv-hook",
      transcriptPath: "/tmp/brain/conv-hook/.system_generated/logs/transcript.jsonl",
      artifactDirectoryPath: "/tmp/brain/conv-hook",
      workspacePaths: ["/tmp/repo"],
      cwd: "/tmp/repo",
      modelName: "gemini-test",
      lastUserInput: "Translate titles",
      stepIdx: 3,
    });
    expect(startOut).toEqual({});

    const saved = JSON.parse(fs.readFileSync(path.join(bridgeDir, "conversations", "conv-hook.json"), "utf8"));
    expect(saved).toMatchObject({
      conversationId: "conv-hook",
      transcriptPath: "/tmp/brain/conv-hook/.system_generated/logs/transcript.jsonl",
      artifactDirectoryPath: "/tmp/brain/conv-hook",
      workspacePaths: ["/tmp/repo"],
      cwd: "/tmp/repo",
      modelName: "gemini-test",
      lastUserInput: "Translate titles",
      stepIdx: 3,
    });
    const latest = JSON.parse(fs.readFileSync(path.join(bridgeDir, "latest.json"), "utf8"));
    expect(latest.conversationId).toBe("conv-hook");

    const runtimePath = path.join(bridgeDir, "ls-runtime.json");
    const runtime = JSON.parse(fs.readFileSync(runtimePath, "utf8"));
    expect(runtime.lsAddress).toBe("127.0.0.1:54321");
    expect(runtime.csrfToken).toBe("csrf-token-123");
    expect(runtime.appDataDir).toBe("/tmp/app-data");
    if (process.platform !== "win32") {
      expect(fs.statSync(runtimePath).mode & 0o777).toBe(0o600);
    }

    const queueFile = path.join(bridgeDir, "title-queue", "conv-hook.json");
    expect(fs.existsSync(queueFile)).toBe(true);
    fs.rmSync(queueFile, { force: true });

    const stopOut = runHook(env, { hookEventName: "Stop", conversationId: "conv-hook" });
    expect(stopOut).toEqual({});
    expect(fs.existsSync(queueFile)).toBe(true);
    const queued = JSON.parse(fs.readFileSync(queueFile, "utf8"));
    expect(queued).toMatchObject({ conversationId: "conv-hook", reason: "Stop" });

    expect(runHook(env, { hookEventName: "PreInvocation", conversationId: "conv-hook" })).toEqual({});
    expect(runHook(env, { hookEventName: "PostInvocation", conversationId: "conv-hook" })).toEqual({});

    const preInject = runHook(env, {
      hookEventName: "PreToolUse",
      conversationId: "conv-hook",
      toolCall: { name: "mcp_antigravity-cn-translator_translator_titles", args: { action: "list" } },
    });
    expect(preInject).toEqual({ decision: "allow", overwrite: { conversationId: "conv-hook" } });

    const preExisting = runHook(env, {
      hookEventName: "PreToolUse",
      conversationId: "conv-hook",
      toolCall: {
        name: "mcp_antigravity-cn-translator_translator_titles",
        args: { action: "list", conversationId: "explicit" },
      },
    });
    expect(preExisting).toEqual({ decision: "allow" });

    const preUpdate = runHook(env, {
      hookEventName: "PreToolUse",
      conversationId: "conv-hook",
      toolCall: { name: "mcp_antigravity-cn-translator_translator_update", args: { action: "check" } },
    });
    expect(preUpdate).toEqual({ decision: "allow" });

    const preOther = runHook(env, {
      hookEventName: "PreToolUse",
      conversationId: "conv-hook",
      toolCall: { name: "run_command", args: {} },
    });
    expect(preOther).toEqual({ decision: "allow" });
  });

  it("does not write ls-runtime when env credentials are absent and tolerates empty/invalid stdin", () => {
    const env = cleanEnv({ CN_TRANSLATOR_DATA_DIR: tempDir });
    expect(runHook(env, { hookEventName: "SessionStart", conversationId: "conv-no-creds" })).toEqual({});
    expect(fs.existsSync(path.join(tempDir, "bridge", "ls-runtime.json"))).toBe(false);
    expect(runHook(env, "")).toEqual({});
    expect(runHook(env, "not-json")).toEqual({});
  });
});
