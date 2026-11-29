// Pi extension: every tool call is judged by a hook-kit guard binary before it
// runs. Load it with `pi -e <hook-kit>/adapters/pi/index.ts`, or link the
// directory into ~/.pi/agent/extensions/. HOOK_KIT_GUARD names the guard
// binary by its absolute path.
//
// deny → the call is blocked with the guard's reason. ask → Pi's own confirm
// dialog; a run with no dialog (print, json) blocks. No guard → every call is
// blocked.

import { resolve } from "node:path";
import { judge, type ToolCall, type Verdict } from "../guard.ts";

/** The slices of Pi's extension API this extension uses. */
export interface ToolCallEvent {
  readonly toolName: string;
  readonly input: Readonly<Record<string, unknown>>;
}

interface Context {
  readonly hasUI: boolean;
  readonly cwd: string;
  readonly ui: { confirm(title: string, message: string): Promise<boolean> };
  readonly sessionManager: { getSessionId(): string };
}

interface Block {
  readonly block: true;
  readonly reason: string;
}

interface ExtensionApi {
  on(
    event: "tool_call",
    handler: (event: ToolCallEvent, ctx: Context) => Promise<Block | undefined>,
  ): void;
}

function withFilePath(
  input: Readonly<Record<string, unknown>>,
  cwd: string,
): Record<string, unknown> {
  const { path, ...rest } = input;
  return typeof path === "string" ? { ...rest, file_path: resolve(cwd, path) } : { ...input };
}

/** Pi's tool call in Claude Code's vocabulary. Pi's `edit` carries a list of
 *  replacements, so it becomes one Edit call per replacement. A tool with no
 *  Claude Code counterpart keeps its own name and input. */
export function toToolCalls(event: ToolCallEvent, cwd: string, sessionId: string): ToolCall[] {
  const base = { sessionId, cwd };
  switch (event.toolName) {
    case "bash":
      return [{ ...base, toolName: "Bash", toolInput: event.input }];
    case "write":
      return [{ ...base, toolName: "Write", toolInput: withFilePath(event.input, cwd) }];
    case "read":
      return [{ ...base, toolName: "Read", toolInput: withFilePath(event.input, cwd) }];
    case "edit": {
      const { edits, ...rest } = withFilePath(event.input, cwd);
      if (!Array.isArray(edits)) {
        return [{ ...base, toolName: "Edit", toolInput: rest }];
      }
      return (edits as { oldText?: unknown; newText?: unknown }[]).map((edit) => ({
        ...base,
        toolName: "Edit",
        toolInput: { ...rest, old_string: edit.oldText, new_string: edit.newText },
      }));
    }
    default:
      return [{ ...base, toolName: event.toolName, toolInput: event.input }];
  }
}

/** Judge every call: a deny wins, otherwise the first ask stands. */
async function judgeAll(guard: string, calls: readonly ToolCall[]): Promise<Verdict> {
  const verdicts = await Promise.all(calls.map((call) => judge(guard, call)));
  return (
    verdicts.find((v) => v.decision === "deny") ??
    verdicts.find((v) => v.decision === "ask") ?? { decision: "allow" }
  );
}

// biome-ignore lint/style/noDefaultExport: Pi loads an extension by its default export.
export default function hookKitGuard(pi: ExtensionApi): void {
  pi.on("tool_call", async (event, ctx) => {
    const guard = process.env.HOOK_KIT_GUARD;
    if (guard === undefined || guard === "") {
      return { block: true, reason: "[hook-kit] denied: HOOK_KIT_GUARD names no guard binary" };
    }
    const calls = toToolCalls(event, ctx.cwd, ctx.sessionManager.getSessionId());
    const verdict = await judgeAll(guard, calls);
    if (verdict.decision === "allow") {
      return;
    }
    if (verdict.decision === "deny") {
      return { block: true, reason: verdict.reason };
    }
    if (!ctx.hasUI) {
      return { block: true, reason: `${verdict.reason} (nobody can be asked in this run)` };
    }
    const allowed = await ctx.ui.confirm("hook-kit", verdict.reason);
    return allowed ? undefined : { block: true, reason: `${verdict.reason} (the person said no)` };
  });
}
