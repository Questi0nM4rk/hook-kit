// SecurityOptions.onInternalError: every internal failure produces a terminal
// from one policy (deny by default), with a reason naming the error code and
// a decision record tagged reasonKind "internal-error". Drives the real paths:
// evaluate() with a throwing rule / throwing observer / failing flush, and
// run() with a failing adapter, a log path that is a directory, an invalid
// policy value and an entrypoint load failure.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ccErrorOutput, parseHookInput } from "../../src/adapters/claude-code.js";
import { rawAdapter } from "../../src/adapters/raw.js";
import { deny } from "../../src/core/decision.js";
import { HookInputError } from "../../src/core/errors.js";
import { type EscalationDecision, STRICT_BUT_ASKS } from "../../src/core/security.js";
import { evaluate } from "../../src/engine/index.js";
import type { ProtocolAdapter } from "../../src/index.js";
import { run } from "../../src/index.js";
import { TmpdirStore } from "../../src/state/tmpdir-store.js";
import { mockObserver } from "../../src/testing/mock-observer.js";
import { bashEvent, moduleWith, parseCcStdout } from "../_helpers.js";

const POLICY_ENV = "HOOK_KIT_ON_INTERNAL_ERROR";
const throwingRule = {
  kind: "boom",
  evaluate: (): never => {
    throw new TypeError("rule bug");
  },
};

function security(onInternalError: EscalationDecision): { security: typeof STRICT_BUT_ASKS } {
  return { security: { ...STRICT_BUT_ASKS, onInternalError } };
}

describe("evaluate() — a rule that throws", () => {
  test("default is deny: terminal names the code, annotation survives, record is engine-produced", async () => {
    const obs = mockObserver();
    const outcome = await evaluate(bashEvent("echo hi"), [moduleWith([throwingRule])], {
      observers: [obs],
    });
    expect(outcome.terminal?.kind).toBe("deny");
    expect(
      outcome.terminal && "reason" in outcome.terminal ? outcome.terminal.reason : "",
    ).toContain("RuleEvaluationError");
    expect(outcome.annotations.some((a) => a.kind === "error")).toBe(true);
    const rec = obs.records.find((r) => r.reasonKind === "internal-error");
    expect(rec?.decision).toBe("deny");
    expect(rec?.ruleId).toBe("<engine>:internal-error");
  });

  test("ask yields an ask terminal", async () => {
    const outcome = await evaluate(
      bashEvent("echo hi"),
      [moduleWith([throwingRule])],
      security("ask"),
    );
    expect(outcome.terminal?.kind).toBe("ask");
  });

  test("allow keeps the command running: annotation only, no internal-error record", async () => {
    const obs = mockObserver();
    const outcome = await evaluate(bashEvent("echo hi"), [moduleWith([throwingRule])], {
      ...security("allow"),
      observers: [obs],
    });
    expect(outcome.terminal).toBeNull();
    expect(outcome.annotations.some((a) => a.kind === "error")).toBe(true);
    expect(obs.records.some((r) => r.reasonKind === "internal-error")).toBe(false);
  });

  test("a rule's own deny still wins and keeps its reason", async () => {
    const outcome = await evaluate(bashEvent("echo hi"), [
      moduleWith([throwingRule, { kind: "d", evaluate: () => deny("rule says no") }]),
    ]);
    expect(outcome.terminal).toEqual({ kind: "deny", reason: "rule says no" });
  });
});

describe("evaluate() — an observer that throws", () => {
  const noteRule = { kind: "n", evaluate: () => ({ kind: "note", message: "hi" }) as const };
  for (const [policy, kind] of [
    [undefined, "deny"],
    ["ask", "ask"],
    ["allow", undefined],
  ] as const) {
    test(`policy ${policy ?? "default"} → ${kind ?? "no terminal"}`, async () => {
      const outcome = await evaluate(bashEvent("echo hi"), [moduleWith([noteRule])], {
        observers: [mockObserver({ throwOn: () => true })],
        ...(policy === undefined ? {} : security(policy)),
      });
      expect(outcome.terminal?.kind).toBe(kind);
      expect(outcome.annotations.some((a) => a.kind === "error")).toBe(true);
    });
  }
});

describe("evaluate() — a state store that fails", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "hook-kit-internal-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("flush failure denies by default", async () => {
    const store = new TmpdirStore({ namespace: "t", sessionId: "s", root: join(dir, "missing") });
    const outcome = await evaluate(bashEvent("echo hi"), [moduleWith([])], { state: store });
    expect(outcome.terminal?.kind).toBe("deny");
  });

  test("a corrupt state file denies once, then the flush has healed it", async () => {
    const file = join(dir, "hook-kit-t-s.json");
    writeFileSync(file, "{not json");
    const store = new TmpdirStore({ namespace: "t", sessionId: "s", root: dir });
    const first = await evaluate(bashEvent("echo hi"), [moduleWith([])], { state: store });
    expect(first.terminal?.kind).toBe("deny");
    expect(first.terminal && "reason" in first.terminal ? first.terminal.reason : "").toContain(
      "JsonParseError",
    );
    const second = await evaluate(bashEvent("echo hi"), [moduleWith([])], { state: store });
    expect(second.terminal).toBeNull();
    expect(readFileSync(file, "utf8")).toBe("{}");
  });
});

// run() reads the policy and the decision-log path from process.env.
async function withEnvAsync(
  vars: Record<string, string | undefined>,
  fn: () => Promise<void>,
): Promise<void> {
  const prev = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) {
      Reflect.deleteProperty(process.env, k);
    } else {
      process.env[k] = v;
    }
  }
  try {
    await fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) {
        Reflect.deleteProperty(process.env, k);
      } else {
        process.env[k] = v;
      }
    }
  }
}

function failingReadAdapter(): { adapter: ProtocolAdapter; handled: unknown[][] } {
  const handled: unknown[][] = [];
  const adapter: ProtocolAdapter = {
    readInput: () => Promise.reject(new Error("stdin broken")),
    writeOutput: () => {
      throw new Error("should not be called");
    },
    handleError: (e, policy) => {
      handled.push([e, policy]);
    },
  };
  return { adapter, handled };
}

describe("run() — failures outside the engine", () => {
  for (const policy of ["deny", "ask", "allow"] as const) {
    test(`readInput failure reaches handleError with policy ${policy}`, async () => {
      const { adapter, handled } = failingReadAdapter();
      await withEnvAsync({ [POLICY_ENV]: policy }, () => run([], adapter));
      expect(handled).toHaveLength(1);
      expect((handled[0]?.[0] as Error).message).toContain("stdin broken");
      expect(handled[0]?.[1]).toBe(policy);
    });
  }

  test("an invalid policy value fails the run with ConfigError and policy deny", async () => {
    const { adapter, state } = rawAdapter(bashEvent("echo hi"));
    await withEnvAsync({ [POLICY_ENV]: "bogus" }, () => run([], adapter));
    expect(state.errored).toBe(true);
    expect((state.error as { code: string }).code).toBe("ConfigError");
  });

  test("a startupError (entrypoint load failure) is handled, not evaluated", async () => {
    const { adapter, state } = rawAdapter(bashEvent("echo hi"));
    await withEnvAsync({ [POLICY_ENV]: undefined }, () =>
      run([], adapter, { startupError: new Error("load boom") }),
    );
    expect((state.error as { code: string }).code).toBe("InternalError");
  });

  for (const [policy, kind] of [
    [undefined, "deny"],
    ["ask", "ask"],
    ["allow", undefined],
  ] as const) {
    test(`decision log path is a directory, policy ${policy ?? "default"} → ${kind ?? "allow"}`, async () => {
      const dir = mkdtempSync(join(tmpdir(), "hook-kit-logdir-"));
      try {
        const { adapter, state } = rawAdapter(bashEvent("echo hi"));
        await withEnvAsync({ HOOK_KIT_DECISION_LOG: dir, [POLICY_ENV]: policy }, () =>
          run([], adapter),
        );
        expect(state.outcome.terminal?.kind).toBe(kind);
        expect(
          state.outcome.annotations.some(
            (a) => a.kind === "error" && a.errorCode === "FileWriteError",
          ),
        ).toBe(true);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});

describe("Claude Code adapter — malformed input", () => {
  const missingTranscript = JSON.stringify({
    session_id: "s",
    cwd: "/tmp",
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_input: { command: "ls" },
  });

  test("a missing transcript_path is a HookInputError", () => {
    expect(() => parseHookInput(missingTranscript)).toThrow(HookInputError);
    expect(() => parseHookInput("")).toThrow(HookInputError);
    expect(() => parseHookInput("{")).toThrow(HookInputError);
  });

  test("deny (default) → stderr + exit 2; ask → native ask; allow → exit 0", () => {
    const err = new HookInputError(new Error("missing transcript_path"));
    const denied = ccErrorOutput(err);
    expect(denied.exitCode).toBe(2);
    expect(denied.stderr).toContain("HookInputError");
    expect(denied.stderr).toContain("internal error HookInputError");

    const asked = ccErrorOutput(err, "ask");
    expect(asked.exitCode).toBe(0);
    expect(parseCcStdout(asked.stdout).hookSpecificOutput.permissionDecision).toBe("ask");

    const allowed = ccErrorOutput(err, "allow");
    expect(allowed.exitCode).toBe(0);
    expect(allowed.stdout).toBe("");
    expect(allowed.stderr).toContain("HookInputError");
  });
});
