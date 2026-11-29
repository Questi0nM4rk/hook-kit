// The OpenCode and Pi adapters against a real guard binary: a harness tool
// call goes in, the guard's verdict comes back.
//
// The OpenCode events are a recording of `ctx.tool.hook("execute.before")`
// from a live OpenCode 2.3.2 run (tests/adapters/fixtures). The Pi events are
// written from the input types of @earendil-works/pi-coding-agent 1.7.0
// (dist/core/tools/*.d.ts); no live Pi run recorded them.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { judge, type Verdict } from "../../adapters/guard.js";
import { type ToolEvent, toToolCall } from "../../adapters/opencode/index.js";
import { piGuard, type ToolCallEvent } from "../../adapters/pi/index.js";
import { HOOK_KIT_ROOT, type StagedBinary, stageBinary } from "./_staged.js";

const RULES = `
import { cmd, createModule, custom, deny, path } from "@questi0nm4rk/hook-kit";

export default [
  createModule({ id: "g", name: "g", events: ["PreToolUse"] }, [
    cmd("rm").deny("rm is blocked"),
    cmd("touch").ask("touch needs a person"),
    path(/secret\\.txt$/).onWrite().deny("secret.txt is protected"),
    custom("forbidden-text", (event) =>
      event.toolName === "Edit" && String(event.toolInput.new_string).includes("FORBIDDEN")
        ? deny("forbidden text")
        : null,
    ),
  ]),
];
`;

const BUILD_TIMEOUT_MS = 120_000;
const ALLOW: Verdict = { decision: "allow" };

describe("harness adapters", () => {
  let guard: StagedBinary;

  beforeAll(async () => {
    guard = await stageBinary({
      hooksFixture: RULES,
      adapter: "cc-tools",
      prefix: "hook-kit-harness-",
    });
  }, BUILD_TIMEOUT_MS);

  afterAll(() => {
    guard.cleanup();
  });

  test("OpenCode: recorded tool calls get the guard's verdicts", async () => {
    const recorded = readFileSync(
      join(HOOK_KIT_ROOT, "tests/adapters/fixtures/opencode-2.3.2-execute-before.jsonl"),
      "utf8",
    )
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as ToolEvent);

    const verdicts = await Promise.all(
      recorded.map((event) => judge(guard.binPath, toToolCall(event, guard.sandboxDir))),
    );
    expect(verdicts).toEqual([
      ALLOW, // shell: echo hello-probe
      { decision: "deny", reason: "rm is blocked" }, // shell: rm -f nothing-here.txt
      { decision: "deny", reason: "secret.txt is protected" }, // write secret.txt
      ALLOW, // write ok.txt
      ALLOW, // edit ok.txt
    ]);
  });

  describe("Pi", () => {
    /** Drive the extension the way Pi does: register, then fire `tool_call`. */
    async function toolCall(
      event: ToolCallEvent,
      ui: { hasUI: boolean; answer?: boolean },
      guardPath: string = guard.binPath,
    ): Promise<{ block: true; reason: string } | undefined> {
      const extension = piGuard(guardPath);
      let handler: Parameters<Parameters<typeof extension>[0]["on"]>[1] | undefined;
      extension({
        on: (_name, registered) => {
          handler = registered;
        },
      });
      if (handler === undefined) {
        throw new Error("the extension registered no tool_call handler");
      }
      return handler(event, {
        hasUI: ui.hasUI,
        cwd: guard.sandboxDir,
        ui: { confirm: () => Promise.resolve(ui.answer === true) },
        sessionManager: { getSessionId: () => "pi-session" },
      });
    }

    const headless = { hasUI: false };

    test("an allowed call runs, a denied one is blocked with the reason", async () => {
      expect(await toolCall({ toolName: "bash", input: { command: "ls" } }, headless)).toBe(
        undefined,
      );
      expect(
        await toolCall({ toolName: "bash", input: { command: "rm -rf x" } }, headless),
      ).toEqual({ block: true, reason: "rm is blocked" });
      expect(
        await toolCall(
          { toolName: "write", input: { path: "secret.txt", content: "x" } },
          headless,
        ),
      ).toEqual({ block: true, reason: "secret.txt is protected" });
    });

    test("every replacement of one edit is judged", async () => {
      const edits = [
        { oldText: "a", newText: "b" },
        { oldText: "c", newText: "FORBIDDEN" },
      ];
      expect(
        await toolCall({ toolName: "edit", input: { path: "notes.txt", edits } }, headless),
      ).toEqual({ block: true, reason: "forbidden text" });
    });

    test("an ask is the person's answer, and a block when nobody can be asked", async () => {
      const touch = { toolName: "bash", input: { command: "touch x" } };
      expect(await toolCall(touch, { hasUI: true, answer: true })).toBe(undefined);
      expect(await toolCall(touch, { hasUI: true, answer: false })).toEqual({
        block: true,
        reason: "touch needs a person (the person said no)",
      });
      expect(await toolCall(touch, headless)).toEqual({
        block: true,
        reason: "touch needs a person (nobody can be asked in this run)",
      });
    });

    test("a guard path nobody can run blocks the call instead of failing the handler", async () => {
      const blocked = await toolCall(
        { toolName: "bash", input: { command: "ls" } },
        headless,
        "bad\u0000path",
      );
      expect(blocked?.block).toBe(true);
      expect(blocked?.reason).toContain("[hook-kit]");
    });

    test("a guard that is not there blocks every call", async () => {
      const blocked = await toolCall(
        { toolName: "bash", input: { command: "ls" } },
        headless,
        "no-such-guard",
      );
      expect(blocked?.reason).toContain("did not start");
    });
  });

  test("a guard that cannot start denies and names the cause", async () => {
    const verdict = await judge("/nonexistent/guard", {
      sessionId: "s",
      cwd: guard.sandboxDir,
      toolName: "Bash",
      toolInput: { command: "ls" },
    });
    expect(verdict.decision).toBe("deny");
    expect(verdict).toHaveProperty(
      "reason",
      expect.stringContaining("the guard /nonexistent/guard did not start"),
    );
  });
});
