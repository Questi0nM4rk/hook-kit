// run() — orchestrates read → evaluate → write through a ProtocolAdapter.
// See docs/SPEC.md § Protocol Adapters.

import { preloadWasm, WasmLoadError, WasmRuntimeError } from "@questi0nm4rk/shell-ast";
import type { ProtocolAdapter } from "./adapters/types.js";
import {
  formatErrorLine,
  type HookKitError,
  ShellAstParseError,
  toHookKitError,
} from "./core/errors.js";
import { STRICT_BUT_ASKS, withEnvSecurity } from "./core/security.js";
import type { EvaluationOutcome, HookEvent, HookModule } from "./core/types.js";
import { withEnvDecisionLog } from "./engine/decision-log.js";
import { type EvaluateOptions, evaluate, withInternalFailure } from "./engine/index.js";
import { emitVerbose, isVerbose } from "./engine/trace.js";

/** @stable @since 1.0.0 */
export interface RunOptions extends EvaluateOptions {
  /** An error from before `run()` could start (the compiled binary's
   *  entrypoint failed to load). Treated as an internal error under
   *  `security.onInternalError` instead of crashing with exit 1.
   *  @experimental @since 0.9.0 */
  readonly startupError?: unknown;
}

/** Stand-in event for a failure before any event exists (unreadable input),
 *  so the decision log still gets a record. */
const NO_EVENT: HookEvent = {
  eventName: "unknown",
  sessionId: "",
  cwd: "",
  transcriptPath: "",
  toolName: "",
  toolInput: {},
  raw: {},
};

/**
 * The compiled-binary entry point. Reads input via the adapter, runs the
 * engine against the supplied modules, and hands the EvaluationOutcome to
 * the adapter. Any failure in either step (and in the decision log, the
 * entrypoint load, or an invalid `HOOK_KIT_ON_INTERNAL_ERROR`) is an
 * internal error: it is recorded and routed to `adapter.handleError(error,
 * policy)` with `security.onInternalError` (default `deny`, fail closed).
 *
 * When `HOOK_KIT_VERBOSE=1` is set, a single trace line is emitted to stderr
 * after evaluation: event, tool, session, module count, final outcome, time.
 * @stable @since 1.0.0
 */
export async function run(
  modules: readonly HookModule[],
  adapter: ProtocolAdapter,
  opts: RunOptions = {},
): Promise<void> {
  // Warm shell-ast's WASM during startup so the first cmd/pipe/redirect rule
  // doesn't pay cold-init in its hot path. On infra failure, write a typed
  // error line directly to stderr — there's no EvaluationOutcome to attach
  // an annotation to yet, but the failure must remain visible.
  let engineDown: ShellAstParseError | undefined;
  await preloadWasm().catch((err: unknown) => {
    if (err instanceof WasmLoadError || err instanceof WasmRuntimeError) {
      engineDown = new ShellAstParseError("(preload)", err);
      process.stderr.write(formatErrorLine(engineDown));
    }
  });

  const { startupError, ...evalOpts } = opts;
  const configured = withEnvSecurity(evalOpts);
  const decisionLog = withEnvDecisionLog(configured.opts);
  const policy = (decisionLog.opts.security ?? STRICT_BUT_ASKS).onInternalError;

  // Every internal failure ends here: log it, then let the adapter render it.
  const failInternal = async (err: HookKitError, event: HookEvent): Promise<void> => {
    withInternalFailure({ terminal: null, annotations: [] }, event, err, decisionLog.opts);
    await adapter.handleError(err, policy, event);
  };

  let event: HookEvent;
  try {
    event = await adapter.readInput();
  } catch (error) {
    await failInternal(toHookKitError(error, "readInput"), NO_EVENT);
    return;
  }

  if (configured.configError !== null) {
    await failInternal(configured.configError, event);
    return;
  }
  if (startupError !== undefined) {
    await failInternal(toHookKitError(startupError, "load entrypoint"), event);
    return;
  }

  // A shell parser that did not load can inspect nothing. Under `deny-all`
  // that denies every event, not only the Bash ones that would notice.
  const security = decisionLog.opts.security ?? STRICT_BUT_ASKS;
  if (engineDown !== undefined && security.onEngineUnavailable === "deny-all") {
    withInternalFailure({ terminal: null, annotations: [] }, event, engineDown, decisionLog.opts);
    await adapter.handleError(engineDown, "deny", event);
    return;
  }

  const verbose = isVerbose();
  const startedAt = verbose ? performance.now() : 0;

  const logStartedAt = performance.now();
  let outcome: EvaluationOutcome;
  try {
    outcome = await evaluate(event, modules, decisionLog.opts);
  } catch (error) {
    await failInternal(toHookKitError(error, "evaluate"), event);
    return;
  }
  const logError = decisionLog.finish(event, outcome, logStartedAt);
  if (logError !== null) {
    outcome = withInternalFailure(outcome, event, logError, decisionLog.opts);
  }

  if (verbose) {
    const durationMs = Math.round(performance.now() - startedAt);
    emitVerbose(event, outcome, modules.length, durationMs);
  }

  try {
    await adapter.writeOutput(outcome, event);
  } catch (error) {
    await failInternal(toHookKitError(error, "writeOutput"), event);
  }
}
