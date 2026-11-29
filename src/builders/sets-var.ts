// setsVar() builder — "this command sets variable X"
// See docs/SPEC.md § Rule Builders

import { findAssignments, findCalls, unwrapCall, wordToLit } from "@questi0nm4rk/shell-ast";
import {
  ask as askDecision,
  deny as denyDecision,
  note as noteDecision,
  warning as warningDecision,
} from "../core/decision.js";
import { escalateUncertain } from "../core/security.js";
import type { Decision, EvalContext, HookEvent, Rule } from "../core/types.js";

type Ast = NonNullable<Awaited<ReturnType<EvalContext["getBashAst"]>>>;

/** `set -a`, `set -ea`, `set -o allexport`: from here every assignment is exported. */
function turnsAllexportOn(words: readonly (string | null)[]): boolean {
  return (
    words[0] === "set" &&
    words.some(
      (word, i) =>
        (word !== null && /^-[a-zA-Z]*a/.test(word)) ||
        (word === "allexport" && words[i - 1] === "-o"),
    )
  );
}

/**
 * Whether the script puts `name` into the environment of a command, read from
 * the script's own text:
 *
 * - `sets`: an assignment (`X=1 cmd`, `X=1`, `X+=1`, `X=(…)`), a declaration
 *   (`export X`, `export X=1`, `declare -x X`, `typeset`, `readonly`, `local`),
 *   or a `X=…` word of a wrapper (`env X=1 cmd`, `sudo X=1 cmd`, `nice env …`).
 * - `unsure`: a declaration whose word is not a literal (`export $N=1`), or
 *   allexport turned on, after which `read X`, `printf -v X` or a `for X` loop
 *   export too.
 *
 * `read`, `printf -v`, `for`, `let` and `$(( ))` alone set a shell variable no
 * command inherits: it reaches one only through `export` or allexport, which
 * are both seen here. A file the script sources or runs is not read at all.
 */
function findsVariable(
  ast: Ast,
  name: string,
  shellAstOpts: EvalContext["shellAstOpts"],
): "sets" | "unsure" | "no" {
  const assigned = `${name}=`;
  let unsure = false;
  for (const assign of findAssignments(ast)) {
    const word = assign.name === null && assign.value !== null ? wordToLit(assign.value) : "";
    if (assign.name?.value === name || word?.startsWith(assigned) === true) {
      return "sets";
    }
    unsure ||= word === null;
  }
  for (const call of findCalls(ast)) {
    const words = call.args.map((arg) => wordToLit(arg));
    const wrapped = unwrapCall(call, shellAstOpts)?.kind !== "plain";
    if (wrapped && words.some((word) => word?.startsWith(assigned))) {
      return "sets";
    }
    unsure ||= turnsAllexportOn(words);
  }
  return unsure ? "unsure" : "no";
}

/**
 * Build a rule that fires on any command that sets the variable `name` for a
 * command, whatever command that is:
 *
 *   setsVar("QSM_STACK_ALLOW").deny("only the person sets QSM_STACK_ALLOW")
 *
 * Covers `X=1 cmd`, a bare `X=1`, `export X=1`, `declare -x X` and `env X=1
 * cmd`, also behind `sudo`, inside `bash -c '…'` and in a script a shell reads
 * from stdin (the engine's recursion). Where the script's text cannot say
 * (`export $N=1`, `set -a`), a deny or ask rule escalates per
 * `SecurityOptions.uncertaintyDecision`. The name matches whole: `XX=1` and
 * `X_OLD=1` are other variables.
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
        const found = ast === null ? "no" : findsVariable(ast, name, ctx.shellAstOpts);
        if (found === "sets") {
          return decision;
        }
        return found === "unsure"
          ? escalateUncertain(
              decision,
              ctx.security,
              `cannot verify that ${name} is not set (a dynamic declaration, or allexport)`,
            )
          : null;
      },
    };
  }
}
