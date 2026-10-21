// JSONL decision log — a DecisionObserver that appends one JSON line per
// decision, plus one `evaluation` summary line per evaluation so a dashboard
// can count allows (an allow produces no DecisionEventRecord at all).
// Contract: docs/SPEC.md § Observability → JSONL decision log (EXPERIMENTAL).

import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { FileWriteError, HookKitError } from "../core/errors.js";
import type {
  DecisionEventRecord,
  DecisionObserver,
  EvaluationOutcome,
  HookEvent,
} from "../core/types.js";
import { type EvaluateOptions, hashToolInput } from "./index.js";

/** Summary line written once per evaluation (after the decision lines).
 *  @experimental @since 0.9.0 */
export interface EvaluationRecord {
  readonly kind: "evaluation";
  readonly timestamp: number;
  /** Final outcome: the terminal's kind, or `allow` when there is none. */
  readonly decision: "allow" | "ask" | "deny";
  readonly eventName: string;
  readonly toolName: string;
  readonly sessionId: string;
  readonly cwd: string;
  readonly toolInputHash: string;
  readonly durationMs: number;
  /** Distinct ruleIds that produced a decision record during this evaluation. */
  readonly ruleIds: readonly string[];
}

/** A DecisionObserver that appends JSONL, plus `summarize` for the per-evaluation line.
 *  @experimental @since 0.9.0 */
export interface JsonlDecisionLog extends DecisionObserver {
  /** Append the `evaluation` summary line and reset the collected ruleIds.
   *  Call once after `evaluate()`; one instance serves one evaluation at a time.
   *  Throws FileWriteError when the append fails. */
  summarize(event: HookEvent, outcome: EvaluationOutcome, durationMs: number): void;
}

function appendLine(path: string, value: object): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, `${JSON.stringify(value)}\n`);
  } catch (cause) {
    throw new FileWriteError(path, cause);
  }
}

/** Observer that appends `{"kind":"decision", ...DecisionEventRecord}` per
 *  decision to `path` (parent dirs created, append-only, one write per line).
 *  @experimental @since 0.9.0 */
export function jsonlDecisionLog(path: string): JsonlDecisionLog {
  let ruleIds = new Set<string>();
  return {
    onDecision(record: DecisionEventRecord): void {
      ruleIds.add(record.ruleId);
      appendLine(path, { kind: "decision", ...record });
    },
    summarize(event, outcome, durationMs): void {
      const line: EvaluationRecord = {
        kind: "evaluation",
        timestamp: Date.now(),
        decision: outcome.terminal?.kind ?? "allow",
        eventName: event.eventName,
        toolName: event.toolName,
        sessionId: event.sessionId,
        cwd: event.cwd,
        toolInputHash: hashToolInput(event.toolInput),
        durationMs,
        ruleIds: [...ruleIds],
      };
      ruleIds = new Set();
      appendLine(path, line);
    },
  };
}

/** Entry-point wiring for `HOOK_KIT_DECISION_LOG=<path>`: returns the options
 *  with the log attached as an observer, and `finish` to call right after
 *  `evaluate()`. With the env unset, options pass through and `finish` is a
 *  no-op returning `null`. A failed summary write is RETURNED as the typed
 *  error, for the caller to apply `onInternalError` to (the log is part of
 *  the audit trail, so its failure is an internal error, not a warning).
 *  @experimental @since 0.9.0 */
export function withEnvDecisionLog<T extends EvaluateOptions>(
  opts: T,
  env: Readonly<Record<string, string | undefined>> = process.env,
): {
  readonly opts: T;
  readonly finish: (
    event: HookEvent,
    outcome: EvaluationOutcome,
    startedAt: number,
  ) => HookKitError | null;
} {
  const path = env.HOOK_KIT_DECISION_LOG;
  if (path === undefined || path === "") {
    return {
      opts,
      finish: (): null => null,
    };
  }
  const log = jsonlDecisionLog(path);
  return {
    opts: { ...opts, observers: [...(opts.observers ?? []), log] },
    finish: (event, outcome, startedAt): HookKitError | null => {
      try {
        log.summarize(event, outcome, Math.round(performance.now() - startedAt));
        return null;
      } catch (err) {
        if (err instanceof HookKitError) {
          return err;
        }
        throw err;
      }
    },
  };
}
