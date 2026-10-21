/**
 * Security uncertainty path — config surface (issue #14).
 *
 * `SecurityOptions` turns the *uncertain* cases — dynamic values, unparsable
 * commands, recursion-depth exhaustion, engine unavailability — into an
 * explicit, configurable escalation instead of a silent allow. Hook-INFRA
 * failures (a rule throws, state I/O, observer or log write, malformed
 * harness input, entrypoint load) go through one knob, `onInternalError`,
 * which fails CLOSED by default; see docs/SPEC.md § Iron Laws.
 *
 * This file is the config object + the two shipped profiles. The matchers
 * (cmd / redirect / flagValue* / argMatches) consume it via `EvalContext`;
 * each finding (SA-01..SA-10) routes its unresolved case through `escalate`.
 */

import { ask, deny } from "./decision.js";
import { ConfigError, type HookKitError } from "./errors.js";
import type { Decision, Terminal } from "./types.js";

/** Decisions produced by {@link escalate} are tracked by object identity so the
 *  engine can tag observer records `reasonKind: "uncertainty"` (SA-10) without
 *  adding a field to the public `Decision` type. A WeakSet keeps it leak-free. */
const uncertaintyDecisions = new WeakSet<object>();

/** True if `decision` was produced by {@link escalate} (an uncertainty
 *  escalation) rather than a rule's own `.deny()` / `.ask()`.
 *  @experimental @since 0.9.0 */
export function isUncertaintyDecision(decision: Decision): boolean {
  return decision !== null && uncertaintyDecisions.has(decision);
}

/** What to emit when a value can't be statically certified. `allow` keeps the
 *  legacy fail-open behavior (silent, command runs).
 *
 * @experimental @since 0.9.0 */
export type EscalationDecision = "ask" | "deny" | "allow";

/** Behavior when the shell-AST engine itself is unavailable (WASM load /
 *  runtime failure) — a coverage-loss signal, not a single unresolved value.
 *  `deny-all` fails closed; `allow-all` preserves the pre-0.9 silent path.
 *
 * @experimental @since 0.9.0 */
export type EngineUnavailablePolicy = "deny-all" | "allow-all";

/**
 * Per-evaluation security policy. Slots into `EvaluateOptions.security` and is
 * default-filled to {@link STRICT_BUT_ASKS} at engine entry, so matchers always
 * read a fully-resolved object off `EvalContext`.
 *
 * @experimental @since 0.9.0
 */
export interface SecurityOptions {
  /** A value a rule targets is DYNAMIC (`$var`, `$(…)`, backticks). Default `ask`. */
  readonly uncertaintyDecision: EscalationDecision;
  /** shell-ast produced no AST for the command. Default `ask`. */
  readonly onUnparsable: EscalationDecision;
  /** Inline-shell recursion hit `MAX_RECURSE_DEPTH`. Default `ask`. */
  readonly onDepthExceeded: EscalationDecision;
  /** The shell-AST engine could not load/run at all. Default `deny-all`. */
  readonly onEngineUnavailable: EngineUnavailablePolicy;
  /** hook-kit's own machinery failed: a rule threw, the state store or an
   *  observer / decision-log write failed, shell-ast failed for a reason other
   *  than syntax or a dead engine, the harness input was malformed, or the
   *  entrypoint did not load. `deny` (default) and `ask` produce a terminal
   *  whose reason names the error code; `allow` keeps the error annotation
   *  only (the command runs). A dead WASM engine is governed by
   *  `onEngineUnavailable`, not this knob. Env override for compiled binaries:
   *  `HOOK_KIT_ON_INTERNAL_ERROR=deny|ask|allow`; an invalid value denies.
   *  @experimental @since 0.9.0 */
  readonly onInternalError: EscalationDecision;
}

/**
 * Recommended default. Everything the parser cannot certify escalates to
 * `ask`; a dead engine fails closed. Interactive use where a human (or an
 * askpass listener) can answer the ask.
 * @experimental @since 0.9.0
 */
export const STRICT_BUT_ASKS: SecurityOptions = {
  uncertaintyDecision: "ask",
  onUnparsable: "ask",
  onDepthExceeded: "ask",
  onEngineUnavailable: "deny-all",
  onInternalError: "deny",
};

/**
 * Unattended-fleet profile: every escalation hard-denies (no listener to
 * answer an ask, so an unanswerable ask would just hang on the hook timeout).
 * @experimental @since 0.9.0
 */
export const STRICT_DENY: SecurityOptions = {
  uncertaintyDecision: "deny",
  onUnparsable: "deny",
  onDepthExceeded: "deny",
  onEngineUnavailable: "deny-all",
  onInternalError: "deny",
};

/**
 * Map a resolved {@link EscalationDecision} knob value to the decision the
 * engine should emit. The single emit point for the uncertainty path: each
 * finding reads its own knob and calls this, so the ask/deny/allow mapping
 * isn't re-derived per matcher.
 *
 *   escalate(ctx.security.uncertaintyDecision, "dynamic command word")  // SA-01
 *   escalate(ctx.security.onUnparsable, "command did not parse")        // SA-03
 *
 * `allow` returns `null` — the legacy fail-open silent path, where the command
 * runs and nothing is surfaced.
 * @experimental @since 0.9.0
 */
export function escalate(
  kind: EscalationDecision,
  reason: string,
  label?: string,
): Terminal | null {
  if (kind === "allow") {
    return null;
  }
  const decision = kind === "deny" ? deny(reason, label) : ask(reason, label);
  uncertaintyDecisions.add(decision);
  return decision;
}

/**
 * Builder-side entry to the uncertainty path. A matcher that finds it cannot
 * statically certify a value it targets (dynamic command word, dynamic redirect
 * target, opaque wrapper, dynamic flag value) calls this with the rule's own
 * `decision`. Only TERMINAL rules (`deny` / `ask`) escalate — annotation rules
 * (`warning` / `note`) are advisory, not gates, so promoting them would be a
 * severity inversion. Returns the escalation `Terminal`, or `null` when the rule
 * is non-terminal or `uncertaintyDecision` is `allow`.
 *
 * Single helper so the "is-terminal + escalate + thread the label" dance isn't
 * re-coded per matcher (SA-01 / SA-05 / SA-06 / SA-09 and the redirect/pipe
 * uncertainty paths all route through it).
 * @experimental @since 0.9.0
 */
export function escalateUncertain(
  decision: Decision,
  security: SecurityOptions,
  reason: string,
): Terminal | null {
  if (decision === null || (decision.kind !== "deny" && decision.kind !== "ask")) {
    return null;
  }
  return escalate(security.uncertaintyDecision, reason, decision.label);
}

/** Terminal for internal failures under `kind`: `deny` / `ask` with a reason
 *  naming every error code; `allow` returns `null` (annotation only). Not an
 *  uncertainty escalation, so it is not tracked by {@link isUncertaintyDecision};
 *  the engine tags its observer record `reasonKind: "internal-error"`.
 *  @internal */
export function internalErrorTerminal(
  kind: EscalationDecision,
  errors: readonly HookKitError[],
): Terminal | null {
  const first = errors[0];
  if (kind === "allow" || first === undefined) {
    return null;
  }
  const codes = [...new Set(errors.map((e) => e.code))].join(", ");
  const more = errors.length > 1 ? ` (+${String(errors.length - 1)} more)` : "";
  const reason = `[hook-kit] internal error ${codes}: ${first.message}${more}`;
  return kind === "deny" ? deny(reason) : ask(reason);
}

/** Env var that overrides `SecurityOptions.onInternalError` in compiled binaries. */
export const ON_INTERNAL_ERROR_ENV = "HOOK_KIT_ON_INTERNAL_ERROR";

/** Apply `HOOK_KIT_ON_INTERNAL_ERROR` over `opts.security`. Unset or empty →
 *  `opts` unchanged. An invalid value forces `deny` and returns the
 *  {@link ConfigError} for the caller to fail with (the invalid policy is
 *  itself an internal error).
 *  @internal */
export function withEnvSecurity<T extends { readonly security?: SecurityOptions }>(
  opts: T,
  env: Readonly<Record<string, string | undefined>> = process.env,
): { readonly opts: T; readonly configError: ConfigError | null } {
  const value = env[ON_INTERNAL_ERROR_ENV];
  if (value === undefined || value === "") {
    return { opts, configError: null };
  }
  const base = opts.security ?? STRICT_BUT_ASKS;
  if (value === "deny" || value === "ask" || value === "allow") {
    return { opts: { ...opts, security: { ...base, onInternalError: value } }, configError: null };
  }
  return {
    opts: { ...opts, security: { ...base, onInternalError: "deny" } },
    configError: new ConfigError(ON_INTERNAL_ERROR_ENV, value, "deny | ask | allow"),
  };
}
