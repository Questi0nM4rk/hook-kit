// The guard as a consumer builds and runs it: two rule files that two separate
// tools ship, compiled by the real `hook-kit build` CLI into one binary, driven
// with Claude Code hook events on stdin.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeSandbox } from "./_sandbox.js";
import { type HkResult, HOOK_KIT_ROOT, runBin, stageBinary, symlinkDeps } from "./_staged.js";

const TOOL_A_RULES = `
import { cmd, createModule, setsVar } from "@questi0nm4rk/hook-kit";

export default [
  createModule({ id: "tool-a", name: "tool a", events: ["PreToolUse"], matchers: ["Bash"] }, [
    cmd("rm").deny("rm is blocked", "[tool-a]"),
    setsVar("TOOL_A_ALLOW").deny("only the person sets TOOL_A_ALLOW", "[tool-a]"),
    cmd("echo").argIncludes("blocked-marker").deny("marker is blocked", "[tool-a]"),
  ]),
];
`;

const TOOL_B_RULES = `
import { ask, createModule, custom, deny } from "@questi0nm4rk/hook-kit";

export default () => [
  createModule({ id: "tool-b-stop", name: "stop gate", events: ["Stop"] }, [
    custom("stop-gate", (event) =>
      event.raw.stop_hook_active === true ? null : deny("the checks have not run", "[tool-b]"),
    ),
  ]),
  createModule({ id: "tool-b-subagent", name: "subagent gate", events: ["SubagentStop"] }, [
    custom("subagent-gate", () => ask("a person must confirm", "[tool-b]")),
  ]),
  createModule({ id: "tool-b-write", name: "broken", events: ["PreToolUse"], matchers: ["Write"] }, [
    custom("broken", () => {
      throw new Error("rule bug");
    }),
  ]),
];
`;

const BUILD_TIMEOUT_MS = 120_000;
const BASE = { session_id: "s1", transcript_path: "/tmp/t.jsonl", cwd: "/tmp" };

function preToolUse(toolName: string, toolInput: Record<string, unknown>): string {
  return JSON.stringify({
    ...BASE,
    hook_event_name: "PreToolUse",
    tool_name: toolName,
    tool_input: toolInput,
  });
}

describe("one guard binary from two rule files", () => {
  let root: string;
  let bin: string;
  let sandbox: ReturnType<typeof makeSandbox>;
  let run: (stdin: string) => Promise<HkResult>;

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "hook-kit-guard-e2e-"));
    const entries: string[] = [];
    for (const [tool, source] of [
      ["tool-a", TOOL_A_RULES],
      ["tool-b", TOOL_B_RULES],
    ] as const) {
      const dir = join(root, tool);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "rules.ts"), source, "utf8");
      symlinkDeps(dir);
      entries.push(join(dir, "rules.ts"));
    }
    bin = join(root, "guard");
    const build = Bun.spawn(
      [
        "bun",
        join(HOOK_KIT_ROOT, "src", "build", "cli.ts"),
        "build",
        ...entries,
        "--out",
        bin,
        "--adapter",
        "cc-tools",
        "--security",
        "strict-deny",
      ],
      { cwd: root, stdout: "pipe", stderr: "pipe" },
    );
    const [stderr, exit] = await Promise.all([new Response(build.stderr).text(), build.exited]);
    if (exit !== 0) {
      throw new Error(`hook-kit build failed (${String(exit)}): ${stderr}`);
    }
    sandbox = makeSandbox();
    run = (stdin) => runBin(bin, stdin, { cwd: sandbox.dir });
  }, BUILD_TIMEOUT_MS);

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
    sandbox.cleanup();
  });

  test("a denied Bash command answers with a deny JSON", async () => {
    const out = await run(preToolUse("Bash", { command: "rm -rf /tmp/x" }));
    expect(out.exit).toBe(0);
    expect(JSON.parse(out.stdout)).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: "[tool-a] rm is blocked",
      },
    });
  });

  test("an allowed Bash command passes in silence", async () => {
    const out = await run(preToolUse("Bash", { command: "ls /tmp" }));
    expect(out).toEqual({ exit: 0, stdout: "", stderr: "" });
  });

  test("a Stop event reaches the stop rule and is blocked with its reason", async () => {
    const out = await run(JSON.stringify({ ...BASE, hook_event_name: "Stop" }));
    expect(out.exit).toBe(2);
    expect(out.stderr).toBe("[tool-b] the checks have not run\n");
  });

  test("a Stop event the stop rule lets go passes", async () => {
    const out = await run(
      JSON.stringify({ ...BASE, hook_event_name: "Stop", stop_hook_active: true }),
    );
    expect(out).toEqual({ exit: 0, stdout: "", stderr: "" });
  });

  test("an ask on an event that cannot ask the person is a deny with the reason", async () => {
    const out = await run(JSON.stringify({ ...BASE, hook_event_name: "SubagentStop" }));
    expect(out.exit).toBe(2);
    expect(out.stderr).toBe("[tool-b] a person must confirm\n");
  });

  test("a rule that throws denies and names the cause", async () => {
    const out = await run(preToolUse("Write", { file_path: "/tmp/a", content: "x" }));
    expect(out.exit).toBe(0);
    const reason = (
      JSON.parse(out.stdout) as {
        hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string };
      }
    ).hookSpecificOutput;
    expect(reason.permissionDecision).toBe("deny");
    expect(out.stderr + reason.permissionDecisionReason).toContain("rule bug");
  });

  test("an event the adapter cannot read denies and names the cause", async () => {
    const out = await run("{not json");
    expect(out.exit).toBe(2);
    expect(out.stderr).toContain("HookInputError");
  });

  test("a PreToolUse event without a tool denies", async () => {
    const out = await run(JSON.stringify({ ...BASE, hook_event_name: "PreToolUse" }));
    expect(out.exit).toBe(2);
    expect(out.stderr).toContain("PreToolUse event without tool_name and tool_input");
  });

  test("a PreToolUse event with an empty tool name denies", async () => {
    const out = await run(preToolUse("", {}));
    expect(out.exit).toBe(2);
    expect(out.stderr).toContain("PreToolUse event without tool_name and tool_input");
  });

  test("a command name that is not a literal is denied, whatever the rules", async () => {
    const out = await run(preToolUse("Bash", { command: "sudo env $CMD -rf /x" }));
    expect(JSON.parse(out.stdout)).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: "command word is dynamic (env) — cannot verify",
      },
    });
  });

  test("a command shell-ast cannot parse is denied under strict-deny", async () => {
    const out = await run(preToolUse("Bash", { command: "echo 'unterminated" }));
    expect(JSON.parse(out.stdout)).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: "[hook-kit] command could not be parsed — cannot verify",
      },
    });
  });

  test('a script the engine cannot read (env -S "$X") is denied under strict-deny', async () => {
    const out = await run(preToolUse("Bash", { command: 'env -S "$X"' }));
    const answer = (
      JSON.parse(out.stdout) as {
        hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string };
      }
    ).hookSpecificOutput;
    expect(answer.permissionDecision).toBe("deny");
    expect(answer.permissionDecisionReason).toContain("opaque inline-shell body (env");
  });

  test("words after an env -S string are judged with it", async () => {
    const denied = await run(preToolUse("Bash", { command: 'env -S "echo" blocked-marker' }));
    expect(denied.stdout).toContain('"permissionDecisionReason":"[tool-a] marker is blocked"');
    const allowed = await run(preToolUse("Bash", { command: 'env -S "bash -c" "echo hello"' }));
    expect(allowed).toEqual({ exit: 0, stdout: "", stderr: "" });
  });

  /** "pass" only for a silent exit 0; otherwise the decision and its reason. */
  async function verdict(command: string): Promise<string> {
    const out = await run(preToolUse("Bash", { command }));
    if (out.exit === 0 && out.stdout === "" && out.stderr === "") {
      return "pass";
    }
    if (out.stdout === "") {
      return `exit ${String(out.exit)}: ${out.stderr.trim()}`;
    }
    const answer = (
      JSON.parse(out.stdout) as {
        hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string };
      }
    ).hookSpecificOutput;
    return `${answer.permissionDecision}: ${answer.permissionDecisionReason}`;
  }

  test("a guarded variable is seen in both spellings, and unread cases deny", async () => {
    const sets = "deny: [tool-a] only the person sets TOOL_A_ALLOW";
    expect(await verdict("TOOL_A_ALLOW=1 git commit")).toBe(sets);
    expect(await verdict("env TOOL_A_ALLOW=1 git commit")).toBe(sets);
    expect(await verdict("export $NAME=1")).toBe(
      "deny: [tool-a] cannot verify that TOOL_A_ALLOW is not set (a dynamic declaration, a nameref or allexport)",
    );
    expect(await verdict("FOO=bar ls")).toBe("pass");
  });

  test("a command hidden in a stdin script is judged, an unread one denied", async () => {
    expect(await verdict("bash <<< 'rm -rf /tmp/x'")).toBe("deny: [tool-a] rm is blocked");
    expect(await verdict("cat script.sh | bash")).toBe(
      "deny: the script bash reads from stdin is not a literal — cannot inspect",
    );
    expect(await verdict("echo 'ls /tmp' | sh")).toBe("pass");
  });

  describe("the answer and the event always arrive whole, or the call is denied", () => {
    const denied = preToolUse("Bash", { command: "rm -rf /tmp/x" });

    /** Run a shell line that starts the guard; the event is in the file $EVENT. */
    async function sh(line: string): Promise<HkResult> {
      const eventFile = join(root, "event.json");
      writeFileSync(eventFile, denied, "utf8");
      const proc = Bun.spawn(["sh", "-c", line], {
        cwd: sandbox.dir,
        env: { ...process.env, GUARD: bin, EVENT: eventFile },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exit] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { exit, stdout, stderr };
    }

    test("a stdout pipe that is full when the guard answers still gets the deny", async () => {
      // 64 KiB of filler fills the pipe, then the guard runs with it as stdout
      // while nobody reads. The reader starts only after the guard has had
      // far longer than it needs to decide, so the answer meets a full pipe.
      // An answer written without waiting for the pipe was dropped at exit:
      // exit 0, no JSON, which Claude Code reads as allow.
      const out = await sh(
        '(head -c 65536 /dev/zero; "$GUARD" < "$EVENT"; echo "guard exit=$?" >&2) | (sleep 1.5; cat)',
      );
      expect(out.stderr).toContain("guard exit=0");
      expect(JSON.parse(out.stdout.replaceAll("\u0000", ""))).toMatchObject({
        hookSpecificOutput: { permissionDecision: "deny" },
      });
    });

    test("no stdin, a closed stdin and an event cut short each deny with the cause", async () => {
      const cut = "malformed hook input";
      for (const line of [
        '"$GUARD" < /dev/null',
        '"$GUARD" <&-',
        'head -c 40 "$EVENT" | "$GUARD"',
        '(sleep 0.2; head -c 40 "$EVENT") | "$GUARD"',
      ]) {
        // biome-ignore lint/performance/noAwaitInLoops: four short runs of one binary, kept in order so a failure names its line.
        const out = await sh(line);
        expect({ line, exit: out.exit, stdout: out.stdout }).toEqual({ line, exit: 2, stdout: "" });
        expect(out.stderr).toContain(cut);
      }
    });

    test("an event that arrives late or in two pieces is still judged", async () => {
      const out = await sh('(head -c 40 "$EVENT"; sleep 0.3; tail -c +41 "$EVENT") | "$GUARD"');
      expect(out.exit).toBe(0);
      expect(JSON.parse(out.stdout)).toMatchObject({
        hookSpecificOutput: { permissionDecision: "deny" },
      });
    });
  });

  test("a build without --security is refused", async () => {
    const build = Bun.spawn(
      ["bun", join(HOOK_KIT_ROOT, "src", "build", "cli.ts"), "build", "x.ts", "--out", "x"],
      { cwd: root, stdout: "pipe", stderr: "pipe" },
    );
    const [stderr, exit] = await Promise.all([new Response(build.stderr).text(), build.exited]);
    expect(exit).toBe(1);
    expect(stderr).toContain("--security is required, one of: strict-deny, strict-but-asks");
  });
});

describe("a rule file that fails to load denies", () => {
  const event = preToolUse("Bash", { command: "echo probe" });

  async function verdictOf(hooksFixture: string): Promise<HkResult> {
    const guard = await stageBinary({ hooksFixture, adapter: "cc-tools" });
    try {
      return await guard.runStdin(event);
    } finally {
      guard.cleanup();
    }
  }

  test(
    "an init that throws undefined",
    async () => {
      const out = await verdictOf("export default async () => { throw undefined; };");
      expect(out.exit).toBe(2);
      expect(out.stderr).toContain("the entrypoint failed without an error");
    },
    BUILD_TIMEOUT_MS,
  );

  test(
    "a rule whose answer never comes",
    async () => {
      const out = await verdictOf(`
        import { createModule, custom } from "@questi0nm4rk/hook-kit";
        export default [
          createModule({ id: "m", name: "m", events: ["PreToolUse"] }, [
            custom("never", () => new Promise(() => {})),
          ]),
        ];
      `);
      expect(out.exit).toBe(2);
      expect(out.stdout).toBe("");
      expect(out.stderr).toContain("the guard ended without an answer");
    },
    BUILD_TIMEOUT_MS,
  );

  test(
    "a rule file that leaves a rejected promise behind",
    async () => {
      const out = await verdictOf(`
        Promise.reject(new Error("stray rejection"));
        export default [];
      `);
      expect(out.exit).toBe(2);
      expect(out.stderr).toContain("stray rejection");
    },
    BUILD_TIMEOUT_MS,
  );

  test(
    "an init that never finishes",
    async () => {
      const out = await verdictOf("export default () => new Promise(() => {});");
      expect(out.exit).toBe(2);
      expect(out.stderr).toContain("the entrypoint never finished loading");
    },
    BUILD_TIMEOUT_MS,
  );
});
