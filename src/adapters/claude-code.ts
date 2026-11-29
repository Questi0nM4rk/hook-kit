// ProtocolAdapter implementation. Contract spec: docs/ADAPTERS.md.
// Cross-reference + anti-patterns + error-handling boundaries live there.
// Claude Code protocol adapter
// See docs/SPEC.md § Protocol Adapters for the CC mapping table

import { writeSync } from "node:fs";
import { z } from "zod";
import {
  type ErrorAnnotation,
  formatErrorAnnotation,
  formatNonErrorAnnotation,
  type NonErrorAnnotation,
  partitionAnnotations,
} from "../core/annotations.js";
import { formatErrorLine, HookInputError, toHookKitError } from "../core/errors.js";
import { type EscalationDecision, internalErrorTerminal } from "../core/security.js";
import type { EvaluationOutcome, HookEvent, Terminal } from "../core/types.js";
import { callAskpass } from "../escalation/askpass.js";
import { enrichGit, gitEnrichmentEnabled } from "../escalation/enrich-git.js";
import { createAskRequest } from "../escalation/envelope.js";
import type { ProtocolAdapter } from "./types.js";

const HARNESS = { name: "claude-code" } as const;

const HookInputSchema = z.object({
  session_id: z.string(),
  transcript_path: z.string(),
  cwd: z.string(),
  hook_event_name: z.string(),
  tool_name: z.string().optional(),
  tool_input: z.record(z.string(), z.unknown()).optional(),
});

/** Events that judge a tool call: without a tool they cannot be judged. Every
 *  other event (Stop, SubagentStop, SessionStart, …) has no tool and reaches
 *  the modules with an empty `toolName` and `toolInput`. */
const TOOL_EVENTS: ReadonlySet<string> = new Set(["PreToolUse", "PostToolUse"]);

/** What the adapter would write/exit, separated from the side effects so
 *  tests can assert against a value without mocking process.* .
 *  @stable @since 1.0.0 */
export interface CcOutput {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

const EMPTY: CcOutput = { stdout: "", stderr: "", exitCode: 0 };

function joinNonErrorAnnotations(annotations: readonly NonErrorAnnotation[]): string {
  // Explicit arrow — Array.map's `(element, index)` would otherwise pass
  // the index as the formatter's optional `defaultLabel` parameter.
  return annotations.map((a) => formatNonErrorAnnotation(a)).join("\n");
}

/** Concatenate error-annotation lines onto an existing CcOutput's stderr.
 *  Error annotations stay OUT of CC's additionalContext / askpass envelope
 *  — they're hook-infra failures, not rule output the agent should see.
 *  They go to stderr so the operator sees them in their terminal. */
function appendErrorsToStderr(out: CcOutput, errors: readonly ErrorAnnotation[]): CcOutput {
  if (errors.length === 0) {
    return out;
  }
  const lines = errors.map((e) => `${formatErrorAnnotation(e)}\n`).join("");
  return { ...out, stderr: out.stderr + lines };
}

function withLabel(message: string, label?: string): string {
  return label === undefined ? message : `${label} ${message}`;
}

/**
 * Sync mapping from outcome → CcOutput for the non-ask paths.
 *
 * - terminal=deny     → CC permissionDecision: "deny" (Pre) or stderr+exit2
 * - terminal=null +   → CC additionalContext carrying the joined annotation
 *   warning/note         block (no permission change, harness lets it run)
 * - terminal=ask → caller must use `resolveCcOutput` (async, routes via
 *                       askpass). This sync path returns a deny-shaped error
 *                       so misuse is loud.
 *
 * `error` annotations are routed to stderr regardless of terminal — they
 * never enter additionalContext or the askpass envelope.
 * @stable @since 1.0.0
 */
export function decideCcOutput(outcome: EvaluationOutcome, event: HookEvent): CcOutput {
  const { others, errors } = partitionAnnotations(outcome.annotations);
  const { terminal } = outcome;

  let base: CcOutput;
  if (terminal?.kind === "deny") {
    base = denyOutput(withLabel(terminal.reason, terminal.label), event.eventName);
  } else if (terminal?.kind === "ask") {
    // Sync path: deny with a hint to use the async resolver. Production code
    // (claudeCodeAdapter.writeOutput) ALWAYS goes through resolveCcOutput.
    const reason = withLabel(
      `[hook-kit] ask decision reached the sync path; use resolveCcOutput. Original: ${terminal.reason}`,
      terminal.label,
    );
    base = denyOutput(reason, event.eventName);
  } else if (others.length > 0) {
    base = annotationsOutput(others, event.eventName);
  } else {
    base = EMPTY;
  }

  return appendErrorsToStderr(base, errors);
}

/** @stable @since 1.0.0 */
export interface ResolveCcOutputOptions {
  /** Override the askpass binary path (defaults to env $HOOK_KIT_ASKPASS). */
  readonly askpassPath?: string;
  /** Override the askpass timeout in ms (defaults to 60_000). */
  readonly timeoutMs?: number;
}

/**
 * Full async mapping. Routes ask outcomes through the askpass channel
 * and translates the response back into a CcOutput. Non-ask outcomes
 * delegate to decideCcOutput synchronously.
 *
 * harness-ask responses produce CC's native `permissionDecision: "ask"` for
 * PreToolUse, letting CC's UI block indefinitely. PostToolUse and the other
 * events cannot ask, so there harness-ask is a deny carrying the reason.
 *
 * When non-error annotations accompany the terminal, they bundle into the
 * JSON output:
 *   - deny      → annotations DROPPED (deny is final, command does not run)
 *   - ask  → annotations included as additionalContext so the user
 *                 reviewing the ask sees them; also included in the askpass
 *                 envelope for broker-mode reviewers.
 *   - null      → annotations alone → additionalContext, exit 0
 *
 * `error` annotations always route to stderr regardless of terminal.
 * @stable @since 1.0.0
 */
export async function resolveCcOutput(
  outcome: EvaluationOutcome,
  event: HookEvent,
  opts: ResolveCcOutputOptions = {},
): Promise<CcOutput> {
  const { others, errors } = partitionAnnotations(outcome.annotations);

  if (outcome.terminal?.kind !== "ask") {
    return decideCcOutput(outcome, event);
  }

  const git = gitEnrichmentEnabled() ? await enrichGit(event.cwd) : undefined;
  const ask = outcome.terminal;
  const annotationsBlock = others.length > 0 ? joinNonErrorAnnotations(others) : undefined;
  const request = createAskRequest({
    sessionId: event.sessionId,
    toolName: event.toolName,
    toolInput: event.toolInput,
    reason: ask.reason,
    harness: HARNESS,
    cwd: event.cwd,
    transcriptPath: event.transcriptPath,
    ...(ask.label === undefined ? {} : { label: ask.label }),
    ...(annotationsBlock === undefined ? {} : { annotations: annotationsBlock }),
    ...(git === undefined ? {} : { git }),
  });
  const askOpts: { askpassPath?: string; timeoutMs?: number } = {};
  if (opts.askpassPath !== undefined) {
    askOpts.askpassPath = opts.askpassPath;
  }
  if (opts.timeoutMs !== undefined) {
    askOpts.timeoutMs = opts.timeoutMs;
  }
  const response = await callAskpass({ request, ...askOpts });

  let base: CcOutput;
  if (response.decision === "allow") {
    // Approved by broker — silent allow, with non-error annotations surfaced
    // to CC so the agent can still see them above its tool output.
    base = annotationsBlock === undefined ? EMPTY : annotationsOutput(others, event.eventName);
  } else if (response.decision === "harness-ask") {
    base = harnessAskOutput(ask, others, event);
  } else {
    // deny — propagate the askpass's reason if it offered one, else fall back.
    const reason = withLabel(response.reason ?? `[hook-kit] denied: ${ask.reason}`, ask.label);
    base = denyOutput(reason, event.eventName);
  }
  return appendErrorsToStderr(base, errors);
}

function harnessAskOutput(
  ask: Extract<Terminal, { kind: "ask" }>,
  annotations: readonly NonErrorAnnotation[],
  event: HookEvent,
): CcOutput {
  const reasonLine = withLabel(ask.reason, ask.label);
  const message =
    annotations.length > 0 ? `${reasonLine}\n${joinNonErrorAnnotations(annotations)}` : reasonLine;

  if (event.eventName === "PreToolUse") {
    return {
      stdout: JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "ask",
          permissionDecisionReason: message,
        },
      }),
      stderr: "",
      exitCode: 0,
    };
  }
  // Only PreToolUse can ask the person. Anywhere else an ask nobody can
  // answer is a deny with its reason: "cannot ask" never passes.
  return denyOutput(message, event.eventName);
}

function annotationsOutput(
  annotations: readonly NonErrorAnnotation[],
  eventName: string,
): CcOutput {
  return {
    stdout: JSON.stringify({
      hookSpecificOutput: {
        hookEventName: eventName,
        additionalContext: joinNonErrorAnnotations(annotations),
      },
    }),
    stderr: "",
    exitCode: 0,
  };
}

function denyOutput(reason: string, eventName: string): CcOutput {
  if (eventName === "PreToolUse") {
    return {
      stdout: JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: reason,
        },
      }),
      stderr: "",
      exitCode: 0,
    };
  }
  // PostToolUse, SessionStart, Stop, etc. — stderr + exit 2 is the only hard-deny path
  return { stdout: "", stderr: `${reason}\n`, exitCode: 2 };
}

/**
 * What the adapter emits when its own machinery failed (unreadable input, a
 * throw in evaluate or writeOutput) under `policy`: `deny` → stderr + exit 2
 * (CC blocks the call and shows stderr to the agent), `ask` → a native
 * `permissionDecision: "ask"`, `allow` → the error line only, exit 0. The
 * event is unknown at this point, so the output never depends on it.
 * @experimental @since 0.9.0
 */
export function ccErrorOutput(
  error: unknown,
  policy: EscalationDecision = "deny",
  eventName = "PreToolUse",
): CcOutput {
  const err = toHookKitError(error, "claude-code adapter");
  const errorLine = formatErrorLine(err);
  const terminal = internalErrorTerminal(policy, [err]);
  if (terminal === null) {
    return { stdout: "", stderr: errorLine, exitCode: 0 };
  }
  // Only PreToolUse can ask the person: an ask on any other event, or on one
  // that was never read, is a deny.
  if (terminal.kind === "deny" || eventName !== "PreToolUse") {
    return { stdout: "", stderr: `${errorLine}${terminal.reason}\n`, exitCode: 2 };
  }
  return {
    stdout: JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "ask",
        permissionDecisionReason: terminal.reason,
      },
    }),
    stderr: errorLine,
    exitCode: 0,
  };
}

/**
 * Parse a raw stdin string into a HookEvent. Throws a `HookInputError` on
 * empty or non-conforming input — `run()` routes it to `handleError`, which
 * denies under the default `onInternalError` policy.
 *
 * `HookEvent.raw` carries the original parsed JSON (pre-Zod) so custom
 * rules can read extra fields the harness layered on top of the
 * documented schema.
 * @stable @since 1.0.0
 */
export function parseHookInput(rawText: string): HookEvent {
  const trimmed = rawText.trim();
  if (trimmed === "") {
    throw new HookInputError(new Error("empty stdin"));
  }
  let json: unknown;
  let parsed: z.infer<typeof HookInputSchema>;
  try {
    json = JSON.parse(trimmed);
    parsed = HookInputSchema.parse(json);
  } catch (cause) {
    throw new HookInputError(cause);
  }
  if (
    TOOL_EVENTS.has(parsed.hook_event_name) &&
    (parsed.tool_name === undefined || parsed.tool_name === "" || parsed.tool_input === undefined)
  ) {
    throw new HookInputError(
      new Error(`${parsed.hook_event_name} event without tool_name and tool_input`),
    );
  }
  const original =
    typeof json === "object" && json !== null && !Array.isArray(json)
      ? (json as Readonly<Record<string, unknown>>)
      : ({} as Readonly<Record<string, unknown>>);
  return {
    eventName: parsed.hook_event_name,
    sessionId: parsed.session_id,
    cwd: parsed.cwd,
    transcriptPath: parsed.transcript_path,
    toolName: parsed.tool_name ?? "",
    toolInput: parsed.tool_input ?? {},
    raw: original,
  };
}

async function readAllStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString("utf8");
}

const STDOUT_FD = 1;
const STDERR_FD = 2;
const DENY_EXIT = 2;
const RETRY_MS = 5;
/** How long a full, non-blocking pipe may refuse the answer before the guard
 *  gives up and denies by its exit code. */
const WRITE_DEADLINE_MS = 10_000;

/** Write all of `text` to a descriptor before returning. `process.stdout.write`
 *  is asynchronous on a pipe, and `process.exit` drops what it has not flushed:
 *  a deny JSON lost that way leaves exit 0 and an empty stdout, which Claude
 *  Code reads as allow. A synchronous write cannot be lost that way. A
 *  non-blocking pipe that is full answers EAGAIN, and a write may take
 *  nothing: wait and write again, until the deadline. */
function writeAll(fd: number, text: string): void {
  const bytes = Buffer.from(text, "utf8");
  const pause = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  const deadline = Date.now() + WRITE_DEADLINE_MS;
  let at = 0;
  while (at < bytes.length) {
    let written = 0;
    try {
      written = writeSync(fd, bytes, at);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EAGAIN") {
        throw err;
      }
    }
    at += written;
    if (written === 0) {
      if (Date.now() > deadline) {
        throw new Error(
          `descriptor ${String(fd)} took no data for ${String(WRITE_DEADLINE_MS)} ms`,
        );
      }
      Atomics.wait(pause, 0, 0, RETRY_MS);
    }
  }
}

/** Hand the answer to the harness and end the process. An answer that cannot
 *  be written is never an allow: the exit code becomes a deny. Nothing here
 *  may throw past `process.exit`, so the exit code always stands. */
function emit(out: CcOutput): never {
  let exitCode = out.exitCode;
  let stderr = out.stderr;
  try {
    writeAll(STDOUT_FD, out.stdout);
  } catch (err) {
    exitCode = DENY_EXIT;
    stderr += `[hook-kit] denied: the answer could not be written (${String(err)})\n`;
  }
  try {
    writeAll(STDERR_FD, stderr);
  } catch {
    // stderr is gone, so the reason reaches nobody and there is no channel
    // left to say so. The answer on stdout and the exit code still decide.
  }
  process.exit(exitCode);
}

/** @stable @since 1.0.0 */
export const claudeCodeAdapter: ProtocolAdapter = {
  async readInput(): Promise<HookEvent> {
    const raw = await readAllStdin();
    return parseHookInput(raw);
  },
  async writeOutput(outcome: EvaluationOutcome, event: HookEvent): Promise<void> {
    emit(await resolveCcOutput(outcome, event));
  },
  handleError(error: unknown, policy?: EscalationDecision, event?: HookEvent): void {
    emit(ccErrorOutput(error, policy, event?.eventName));
  },
};

export type { ProtocolAdapter } from "./types.js";
