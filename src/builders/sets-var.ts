// setsVar() builder — "this command sets variable X"
// See docs/SPEC.md § Rule Builders

import { findAssignments, findCalls, wordToLit } from "@questi0nm4rk/shell-ast";
import {
  ask as askDecision,
  deny as denyDecision,
  note as noteDecision,
  warning as warningDecision,
} from "../core/decision.js";
import type { Decision, EvalContext, HookEvent, Rule } from "../core/types.js";

type Ast = NonNullable<Awaited<ReturnType<EvalContext["getBashAst"]>>>;

/** True when the script gives `name` a value in any spelling the shell has:
 *  an assignment (`X=1 git commit`, `X=1`, `export X=1`) or a word of `env`
 *  (`env X=1 git commit`, `sudo env -u Y X=1 git commit`). */
function setsVariable(ast: Ast, name: string): boolean {
  if (findAssignments(ast).some((assign) => assign.name?.value === name)) {
    return true;
  }
  return findCalls(ast).some((call) => {
    const words = call.args.map((word) => wordToLit(word));
    const envAt = words.findIndex((word) => word?.split("/").pop() === "env");
    return envAt !== -1 && words.slice(envAt + 1).some((word) => word?.startsWith(`${name}=`));
  });
}

/**
 * Build a rule that fires on any command that sets the variable `name`,
 * whatever command it sets it for:
 *
 *   setsVar("QSM_STACK_ALLOW").deny("only the person sets QSM_STACK_ALLOW")
 *
 * Covers `X=1 cmd`, a bare `X=1`, `export X=1` and `env X=1 cmd`, also behind
 * `sudo` and inside `bash -c '…'` (the engine's inline-shell recursion).
 * @experimental @since 0.9.0
 */
export function setsVar(name: string): SetsVarRuleBuilder {
  return new SetsVarRuleBuilder(name);
}

class SetsVarRuleBuilder {
  // biome-ignore lint/style/noParameterProperties: fluent-DSL builder state; explicit field+constructor doubles boilerplate per chainable.
  constructor(private readonly name: string) {}

  deny(reason: string, label?: string): Rule {
    return this.buildRule(denyDecision(reason, label));
  }

  ask(reason: string, label?: string): Rule {
    return this.buildRule(askDecision(reason, label));
  }

  warning(message: string, label?: string): Rule {
    return this.buildRule(warningDecision(message, label));
  }

  note(message: string, label?: string): Rule {
    return this.buildRule(noteDecision(message, label));
  }

  private buildRule(decision: NonNullable<Decision>): Rule {
    const name = this.name;
    return {
      kind: "sets-var",
      async evaluate(_event: HookEvent, ctx: EvalContext): Promise<Decision> {
        const ast = await ctx.getBashAst();
        return ast !== null && setsVariable(ast, name) ? decision : null;
      },
    };
  }
}
