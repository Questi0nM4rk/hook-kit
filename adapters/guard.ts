// Ask a compiled hook-kit guard binary (`hook-kit build … --adapter cc-tools`)
// to judge one tool call. The guard reads a Claude Code PreToolUse event on
// stdin; Claude Code's event and tool names are the vocabulary every harness
// adapter translates to. This file has no dependencies, so a harness can load
// it from a plugin directory as it is.

import { spawn } from "node:child_process";

export interface ToolCall {
  readonly sessionId: string;
  readonly cwd: string;
  /** Claude Code tool name: Bash, Write, Edit, Read, or the harness's own. */
  readonly toolName: string;
  readonly toolInput: Readonly<Record<string, unknown>>;
}

export type Verdict =
  | { readonly decision: "allow" }
  | { readonly decision: "deny" | "ask"; readonly reason: string };

const DENY_EXIT = 2;

function deny(reason: string): Verdict {
  return { decision: "deny", reason };
}

/** Read the guard's answer. Everything that is not a clean allow, a deny or an
 *  ask is a deny that names what was found: a guard that cannot answer never
 *  lets the call through. */
export function readVerdict(exitCode: number | null, stdout: string, stderr: string): Verdict {
  if (exitCode === DENY_EXIT) {
    return deny(stderr.trim() || "[hook-kit] the guard denied without a reason");
  }
  if (exitCode !== 0) {
    return deny(`[hook-kit] the guard exited with ${String(exitCode)}: ${stderr.trim()}`);
  }
  if (stdout.trim() === "") {
    return { decision: "allow" };
  }
  let output: unknown;
  try {
    output = JSON.parse(stdout);
  } catch {
    return deny(`[hook-kit] the guard printed no JSON: ${stdout.trim()}`);
  }
  const specific = (output as { hookSpecificOutput?: Record<string, unknown> } | null)
    ?.hookSpecificOutput;
  const decision = specific?.permissionDecision;
  const reason = specific?.permissionDecisionReason;
  if (decision === undefined && typeof specific?.additionalContext === "string") {
    return { decision: "allow" }; // warnings and notes only: the call runs
  }
  if ((decision === "deny" || decision === "ask") && typeof reason === "string") {
    return { decision, reason };
  }
  return deny(`[hook-kit] the guard printed an answer nobody can read: ${stdout.trim()}`);
}

/** Run the guard on one tool call and wait for its verdict. */
export function judge(guardPath: string, call: ToolCall): Promise<Verdict> {
  return new Promise((resolve) => {
    const child = spawn(guardPath, [], { cwd: call.cwd, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      resolve(deny(`[hook-kit] the guard ${guardPath} did not start: ${err.message}`));
    });
    child.on("close", (code) => {
      resolve(readVerdict(code, stdout, stderr));
    });
    // A guard that exits before it reads leaves a broken pipe; its exit code
    // already decides, so the write error carries nothing new.
    child.stdin.on("error", () => undefined);
    child.stdin.end(
      JSON.stringify({
        session_id: call.sessionId,
        transcript_path: "",
        cwd: call.cwd,
        hook_event_name: "PreToolUse",
        tool_name: call.toolName,
        tool_input: call.toolInput,
      }),
    );
  });
}
