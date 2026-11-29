// OpenCode (2.x) plugin: every tool call is judged by a hook-kit guard binary
// before it runs. Load it from opencode.json(c):
//
//   "plugins": [{ "package": "<hook-kit>/adapters/opencode",
//                 "options": { "guard": "dist/guard" } }]
//
// `guard` is the guard binary, absolute or relative to the project directory.
//
// deny → the call fails with the guard's reason. ask → OpenCode's own
// permission prompt, with the reason as its message. No guard → every call is
// denied.

import { resolve } from "node:path";
import { judge, type ToolCall } from "../guard.ts";

/** The slice of OpenCode's plugin context this plugin uses. */
interface Context {
  readonly options: Readonly<Record<string, unknown>>;
  readonly location: { readonly directory: string };
  readonly tool: {
    hook(name: "execute.before", callback: (event: ToolEvent) => Promise<void>): Promise<unknown>;
  };
  readonly permission: {
    hook(name: "evaluate", callback: (event: PermissionEvent) => void): Promise<unknown>;
    assert(request: {
      sessionID: string;
      agent: string;
      source: { type: "tool"; messageID: string; id: string };
      action: string;
      resources: string[];
    }): Promise<unknown>;
  };
}

export interface ToolEvent {
  readonly tool: string;
  readonly sessionID: string;
  readonly agent: string;
  readonly messageID: string;
  readonly id: string;
  readonly input: unknown;
}

interface PermissionEvent {
  readonly action: string;
  readonly resources: readonly string[];
  effect: "allow" | "ask" | "deny";
  message?: string;
}

/** The permission action this plugin asks under, so its own `evaluate` hook
 *  can tell its asks from OpenCode's. */
const ASK_ACTION = "hook-kit";

function withFilePath(input: Record<string, unknown>, cwd: string): Record<string, unknown> {
  const { path, ...rest } = input;
  return typeof path === "string" ? { ...rest, file_path: resolve(cwd, path) } : input;
}

/** OpenCode's tool call in Claude Code's vocabulary. A tool with no Claude
 *  Code counterpart keeps its own name and input. */
export function toToolCall(event: ToolEvent, cwd: string): ToolCall {
  const input =
    typeof event.input === "object" && event.input !== null
      ? (event.input as Record<string, unknown>)
      : {};
  const base = { sessionId: event.sessionID, cwd };
  switch (event.tool) {
    case "shell":
      return { ...base, toolName: "Bash", toolInput: input };
    case "write":
      return { ...base, toolName: "Write", toolInput: withFilePath(input, cwd) };
    case "read":
      return { ...base, toolName: "Read", toolInput: withFilePath(input, cwd) };
    case "edit": {
      const { oldString, newString, ...rest } = withFilePath(input, cwd);
      return {
        ...base,
        toolName: "Edit",
        toolInput: { ...rest, old_string: oldString, new_string: newString },
      };
    }
    default:
      return { ...base, toolName: event.tool, toolInput: input };
  }
}

// biome-ignore lint/style/noDefaultExport: OpenCode loads a plugin by its default export.
export default {
  id: "hook-kit.guard",
  async setup(ctx: Context): Promise<void> {
    const cwd = ctx.location.directory;
    const option = ctx.options.guard;
    const guard = typeof option === "string" && option !== "" ? resolve(cwd, option) : undefined;

    await ctx.permission.hook("evaluate", (event) => {
      if (event.action === ASK_ACTION) {
        event.effect = "ask";
        event.message = event.resources.join("\n");
      }
    });

    await ctx.tool.hook("execute.before", async (event) => {
      if (guard === undefined) {
        throw new Error('[hook-kit] denied: the plugin option "guard" names no guard binary');
      }
      const verdict = await judge(guard, toToolCall(event, cwd));
      if (verdict.decision === "deny") {
        throw new Error(verdict.reason);
      }
      if (verdict.decision === "ask") {
        // Resolves when the person allows it; rejects, and so blocks the call,
        // when they do not.
        await ctx.permission.assert({
          sessionID: event.sessionID,
          agent: event.agent,
          source: { type: "tool", messageID: event.messageID, id: event.id },
          action: ASK_ACTION,
          resources: [verdict.reason],
        });
      }
    });
  },
};
