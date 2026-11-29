import type { EscalationDecision } from "../core/security.js";
import type { EvaluationOutcome, HookEvent } from "../core/types.js";

/**
 * A ProtocolAdapter owns three responsibilities:
 *  - reading a HookEvent from whatever input channel the harness provides
 *  - serializing an EvaluationOutcome (terminal + annotations) to whatever
 *    output channel the harness expects
 *  - handling top-level errors under the `onInternalError` policy it is given
 *    (default `deny`: fail closed)
 *
 * The CC adapter calls `process.exit` from `writeOutput` and `handleError`
 * (so they "never" return at runtime) — but the type permits void returns
 * so library/test adapters can collect the result in memory instead.
 * @stable @since 1.0.0
 */
export interface ProtocolAdapter {
  readInput(): Promise<HookEvent>;
  writeOutput(outcome: EvaluationOutcome, event: HookEvent): Promise<void> | void;
  /** `policy` is the resolved `SecurityOptions.onInternalError`; `deny` when
   *  omitted. Implementations fail closed unless the policy says otherwise.
   *  @experimental @since 0.9.0 */
  handleError(
    error: unknown,
    policy?: EscalationDecision,
    /** The event being judged, when it was read: an adapter needs it to
     *  answer in that event's shape. */
    event?: HookEvent,
  ): Promise<void> | void;
}
