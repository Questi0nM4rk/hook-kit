// onInternalError through the real compiled binaries: a rule that throws, a
// decision-log path that is a directory, malformed harness input, an invalid
// policy value and an entrypoint that fails to load — each under the default
// (deny), `ask` and `allow`. Logic of the policy itself is in
// tests/engine/internal-error-policy.test.ts; this file proves the exit codes
// and streams the harness meets.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { parseCcStdout } from "../_helpers.js";
import { type StagedBinary, stageBinary } from "./_staged.js";

const BUILD_TIMEOUT_MS = 60_000;
const POLICY_ENV = "HOOK_KIT_ON_INTERNAL_ERROR";

// `echo boom` throws inside the rule; everything else is allowed.
const THROWING_HOOKS_TS = `
import { createModule } from "@questi0nm4rk/hook-kit";

export default [
  createModule(
    { id: "fixture", name: "fixture", events: ["PreToolUse"], matchers: ["Bash"] },
    [
      {
        kind: "boom",
        evaluate: (event) => {
          if (String(event.toolInput.command).includes("boom")) {
            throw new Error("rule bug");
          }
          return null;
        },
      },
    ],
  ),
];
`;

const LOAD_FAILURE_HOOKS_TS = `
throw new Error("entrypoint exploded at load");
export default [];
`;

function ccInput(command: string, withTranscript = true): string {
  return JSON.stringify({
    session_id: "s1",
    ...(withTranscript ? { transcript_path: "/tmp/t.jsonl" } : {}),
    cwd: "/tmp",
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_input: { command },
  });
}

describe("compiled hk (shell wrapper) — internal errors", () => {
  let hk: StagedBinary;
  beforeAll(async () => {
    hk = await stageBinary({ hooksFixture: THROWING_HOOKS_TS, adapter: "shell" });
  }, BUILD_TIMEOUT_MS);
  afterAll(() => {
    hk.cleanup();
  });

  test("a clean command still runs under the default", async () => {
    const r = await hk.run("echo ran");
    expect(r.exit).toBe(0);
    expect(r.stdout).toContain("ran");
  });

  test("rule throws: deny by default, command does not run", async () => {
    const r = await hk.run("echo boom");
    expect(r.exit).toBe(2);
    expect(r.stdout).not.toContain("boom");
    expect(r.stderr).toContain("RuleEvaluationError");
    expect(r.stderr).toContain("denied: [hook-kit] internal error RuleEvaluationError");
  });

  test("rule throws: ask exits 1 with the reason, command does not run", async () => {
    const r = await hk.run("echo boom", { [POLICY_ENV]: "ask" });
    expect(r.exit).toBe(1);
    expect(r.stdout).toContain("needs review: [hook-kit] internal error RuleEvaluationError");
  });

  test("rule throws: allow keeps the command running, error line on stderr", async () => {
    const r = await hk.run("echo boom", { [POLICY_ENV]: "allow" });
    expect(r.exit).toBe(0);
    expect(r.stdout).toContain("boom");
    expect(r.stderr).toContain("RuleEvaluationError");
  });

  test("decision log path is a directory: deny / ask / allow", async () => {
    const env = { HOOK_KIT_DECISION_LOG: hk.sandboxDir };
    const denied = await hk.run("echo ran", env);
    expect(denied.exit).toBe(2);
    expect(denied.stdout).not.toContain("ran");
    expect(denied.stderr).toContain("FileWriteError");

    const asked = await hk.run("echo ran", { ...env, [POLICY_ENV]: "ask" });
    expect(asked.exit).toBe(1);
    expect(asked.stdout).toContain("needs review");

    const allowed = await hk.run("echo ran", { ...env, [POLICY_ENV]: "allow" });
    expect(allowed.exit).toBe(0);
    expect(allowed.stdout).toContain("ran");
    expect(allowed.stderr).toContain("FileWriteError");
  });

  test("an invalid policy value is an internal error and denies, even a clean command", async () => {
    const r = await hk.run("echo ran", { [POLICY_ENV]: "bogus" });
    expect(r.exit).toBe(2);
    expect(r.stdout).not.toContain("ran");
    expect(r.stderr).toContain("ConfigError");
  });
});

describe("compiled hk — entrypoint fails to load", () => {
  let hk: StagedBinary;
  beforeAll(async () => {
    hk = await stageBinary({ hooksFixture: LOAD_FAILURE_HOOKS_TS, adapter: "shell" });
  }, BUILD_TIMEOUT_MS);
  afterAll(() => {
    hk.cleanup();
  });

  test("deny by default (exit 2), ask exits 1, allow runs the command", async () => {
    const denied = await hk.run("echo ran");
    expect(denied.exit).toBe(2);
    expect(denied.stdout).not.toContain("ran");
    expect(denied.stderr).toContain("entrypoint exploded at load");

    expect((await hk.run("echo ran", { [POLICY_ENV]: "ask" })).exit).toBe(1);

    const allowed = await hk.run("echo ran", { [POLICY_ENV]: "allow" });
    expect(allowed.exit).toBe(0);
    expect(allowed.stdout).toContain("ran");
  });
});

describe("compiled cc-tools binary — internal errors", () => {
  let cc: StagedBinary;
  beforeAll(async () => {
    cc = await stageBinary({
      hooksFixture: THROWING_HOOKS_TS,
      adapter: "cc-tools",
      binName: "hooks",
    });
  }, BUILD_TIMEOUT_MS);
  afterAll(() => {
    cc.cleanup();
  });

  test("input without transcript_path: deny (exit 2) by default", async () => {
    const r = await cc.runStdin(ccInput("echo ran", false));
    expect(r.exit).toBe(2);
    expect(r.stderr).toContain("HookInputError");
    expect(r.stderr).toContain("transcript_path");
  });

  test("input without transcript_path: ask denies (the event is unknown, so nobody can be asked), allow exits 0", async () => {
    const asked = await cc.runStdin(ccInput("echo ran", false), {
      [POLICY_ENV]: "ask",
    });
    expect({ exit: asked.exit, stdout: asked.stdout }).toEqual({ exit: 2, stdout: "" });
    expect(asked.stderr).toContain("HookInputError");

    const allowed = await cc.runStdin(ccInput("echo ran", false), {
      [POLICY_ENV]: "allow",
    });
    expect(allowed.exit).toBe(0);
    expect(allowed.stdout).toBe("");
    expect(allowed.stderr).toContain("HookInputError");
  });

  test("rule throws: the call is denied by default, allowed under allow", async () => {
    const denied = await cc.runStdin(ccInput("echo boom"));
    const out = parseCcStdout(denied.stdout).hookSpecificOutput;
    expect(out.permissionDecision).toBe("deny");
    expect(out.permissionDecisionReason).toContain("RuleEvaluationError");

    const allowed = await cc.runStdin(ccInput("echo boom"), { [POLICY_ENV]: "allow" });
    expect(allowed.exit).toBe(0);
    expect(allowed.stdout).toBe("");
    expect(allowed.stderr).toContain("RuleEvaluationError");
  });
});
