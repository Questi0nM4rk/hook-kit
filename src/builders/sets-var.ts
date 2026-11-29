// setsVar() builder — "this command sets variable X"
// See docs/SPEC.md § Rule Builders

import {
  type CallExprNode,
  findAll,
  findAssignments,
  findCalls,
  resolvedCmd,
  unwrapCall,
  type Word,
  wordToParts,
} from "@questi0nm4rk/shell-ast";
import {
  ask as askDecision,
  deny as denyDecision,
  note as noteDecision,
  warning as warningDecision,
} from "../core/decision.js";
import { escalateUncertain } from "../core/security.js";
import type { Decision, EvalContext, HookEvent, Rule } from "../core/types.js";

type Ast = NonNullable<Awaited<ReturnType<EvalContext["getBashAst"]>>>;
type Found = "sets" | "unsure" | "no";

/** Builtins that declare a variable, and so can export it. */
const DECLARATIONS: ReadonlySet<string> = new Set([
  "export",
  "declare",
  "typeset",
  "readonly",
  "local",
]);
/** Builtins that give a variable a value without an assignment. */
const SETTERS: ReadonlySet<string> = new Set(["read", "mapfile", "readarray", "getopts", "let"]);
/** Options by which a launcher hands a variable to what it starts
 *  (`docker run -e X=1`, `systemd-run -E X=1`, `--env=X=1`, `--setenv X=1`). */
const ENV_OPTION = /^(?:-e|-E|--env|--setenv)$/;
const ENV_OPTION_ATTACHED = /^(?:-e|-E|--env=|--setenv=)/;
/** Commands whose `-e NAME=…` is a pattern or a text, not an environment. */
const TEXT_TOOLS: ReadonlySet<string> = new Set([
  "grep",
  "egrep",
  "fgrep",
  "rg",
  "sed",
  "awk",
  "echo",
  "printf",
]);

/** What a word is as far as the source says: its text up to the first part
 *  that is not a literal, and whether the whole word is that text. */
interface Text {
  readonly prefix: string;
  readonly whole: boolean;
}

function textOf(word: Word): Text {
  let prefix = "";
  for (const part of wordToParts(word)) {
    if (part.kind !== "literal") {
      // a quoted word with an expansion is one dynamic part: its source up
      // to the expansion is still text (`"X=$Y"` starts with `X=`)
      const [head = ""] = part.sourceText.split(/[$`]/);
      return { prefix: prefix + head.replace(/^"/, ""), whole: false };
    }
    prefix += part.value;
  }
  return { prefix, whole: true };
}

/** A declaration word that is not a literal could still name the variable,
 *  unless the text before its dynamic part already names another one. */
function couldName(text: Text): boolean {
  return !(text.whole || text.prefix.includes("="));
}

/** `set -a`, `set -eua`, `set -o allexport`: every later assignment is
 *  exported. Words after `--` are positional parameters, not options. */
function turnsAllexportOn(words: readonly Text[]): boolean {
  const end = words.findIndex((word) => word.prefix === "--");
  const options = end === -1 ? words : words.slice(0, end);
  return options.some(
    (word, i) =>
      /^-[a-zA-Z]*a/.test(word.prefix) ||
      (word.prefix === "allexport" && options[i - 1]?.prefix === "-o"),
  );
}

/** The flag letters of a declaration (`-gx` → g, x). */
function flagsOf(words: readonly Text[]): string {
  return words
    .filter((word) => word.prefix.startsWith("-"))
    .map((word) => word.prefix.slice(1))
    .join("");
}

/** What a script does to one variable, gathered over the whole script. */
class Scan {
  sets = false;
  unsure = false;
  /** allexport is turned on somewhere in the script */
  allexport = false;
  /** `read X`, `for X in …`, `${X:=…}`: a value without an assignment, which
   *  reaches a command only when allexport is on */
  quietlySet = false;
  /** the script reads a file as shell text (`source f`, `. f`), which may
   *  assign anything */
  sources = false;

  private readonly name: string;
  private readonly assigned: string;
  private readonly shellAstOpts: EvalContext["shellAstOpts"];

  constructor(name: string, shellAstOpts: EvalContext["shellAstOpts"]) {
    this.name = name;
    this.assigned = `${name}=`;
    this.shellAstOpts = shellAstOpts;
  }

  private binds(text: Text): boolean {
    return text.prefix.startsWith(this.assigned);
  }

  /** The words of a declaration after its name: `-x X`, `X=1`, `"$N=1"`.
   *  `declare -p X` prints and `export -n X` un-exports: neither sets. A
   *  nameref to the variable (`declare -n ref=X`) lets any later write set it. */
  declaration(variant: string, words: readonly Text[]): void {
    const flags = flagsOf(words);
    const onlyReads = flags.includes("p") || (variant === "export" && flags.includes("n"));
    const nameref = variant !== "export" && flags.includes("n");
    for (const word of words) {
      const names = word.whole && word.prefix === this.name && !onlyReads;
      this.sets ||= this.binds(word) || names;
      this.unsure ||=
        couldName(word) || (nameref && word.whole && word.prefix.endsWith(`=${this.name}`));
    }
  }

  /** A call as the shell runs it, after any wrapper: `cmd` and its words. */
  private command(cmd: string, words: readonly Text[]): void {
    if (DECLARATIONS.has(cmd)) {
      this.declaration(cmd, words);
    }
    this.allexport ||= cmd === "set" && turnsAllexportOn(words);
    const named = words.some(
      (word) => word.prefix === this.name || word.prefix.startsWith(`${this.name}[`),
    );
    const printfInto = cmd === "printf" && words.some((word) => word.prefix === "-v");
    this.quietlySet ||= named && (SETTERS.has(cmd) || printfInto);
    this.sets ||= cmd === "let" && words.some((word) => this.binds(word));
    if (!TEXT_TOOLS.has(cmd)) {
      this.sets ||= words.some(
        (word, i) =>
          (this.binds(word) && ENV_OPTION.test(words[i - 1]?.prefix ?? "")) ||
          (ENV_OPTION_ATTACHED.test(word.prefix) &&
            this.binds({ ...word, prefix: word.prefix.replace(ENV_OPTION_ATTACHED, "") })),
      );
    }
  }

  call(call: CallExprNode): void {
    const unwrapped = unwrapCall(call, this.shellAstOpts);
    if (unwrapped === null) {
      return;
    }
    const words = call.args.slice(1);
    if (unwrapped.kind === "plain") {
      this.command(resolvedCmd(unwrapped) ?? "", words.map(textOf));
      return;
    }
    this.sources ||= unwrapped.wrapper === "source" || unwrapped.wrapper === ".";
    // A wrapper's own words can assign (`env X=1 cmd`, `sudo X=1 cmd`); the
    // words after the command it runs are that command's arguments.
    const inner = unwrapped.kind === "wrapped" ? unwrapped.innerRaw.args : [];
    const innerAt = inner[0]?.pos.offset ?? Number.POSITIVE_INFINITY;
    // `<=`: where the wrapper takes `X=1` itself for the command (`sudo X=1 cmd`)
    this.sets ||= words.some((word) => word.pos.offset <= innerAt && this.binds(textOf(word)));
    if (unwrapped.kind === "wrapped") {
      // the command a wrapper runs may be a wrapper again: `sudo env X=1 cmd`
      this.call(unwrapped.innerRaw);
    }
  }
}

/**
 * Whether the script puts `name` into the environment of a command, read from
 * the script's own text:
 *
 * - `sets`: an assignment (`X=1 cmd`, `X=1`, `X+=1`, `X=(…)`, `X=$Y`), a
 *   declaration (`export X`, `declare -x X`, `builtin export X=1`), a `X=…`
 *   word of a wrapper (`env X=1 cmd`, `sudo X=1 cmd`), an environment option
 *   of a launcher (`docker run -e X=1`), or a quiet setter (`read X`,
 *   `for X in`, `${X:=…}`, `printf -v X`) while allexport is on.
 * - `unsure`: a declaration whose word is not a literal (`export $N=1`), a
 *   nameref to the variable, or allexport together with arithmetic or a
 *   sourced file (`set -a; . ./env`).
 *
 * A quiet setter alone sets a shell variable no command inherits: it reaches
 * one only through `export` or allexport, and both are seen here. A file the
 * script sources or runs is not read: without allexport it can still export
 * the variable itself, as any program the script starts can.
 */
function findsVariable(ast: Ast, name: string, opts: EvalContext["shellAstOpts"]): Found {
  const scan = new Scan(name, opts);
  scan.sets = findAssignments(ast).some((assign) => assign.name?.value === name && !assign.naked);
  for (const decl of findAll(ast, "DeclClause")) {
    const words = decl.args.map((arg): Text => {
      const value = arg.value === null ? { prefix: "", whole: true } : textOf(arg.value);
      if (arg.name === null) {
        return value;
      }
      return arg.naked
        ? { prefix: arg.name.value, whole: true }
        : { prefix: `${arg.name.value}=${value.prefix}`, whole: value.whole };
    });
    scan.declaration(decl.variant.value, words);
  }
  for (const call of findCalls(ast)) {
    scan.call(call);
  }
  scan.quietlySet ||=
    findAll(ast, "WordIter").some((loop) => loop.name.value === name) ||
    findAll(ast, "ParamExp").some(
      (exp) => exp.param?.value === name && exp.exp?.op.includes("=") === true,
    );
  if (scan.sets || (scan.allexport && scan.quietlySet)) {
    return "sets";
  }
  const arithmetic =
    findAll(ast, "ArithmCmd").length +
    findAll(ast, "ArithmExp").length +
    findAll(ast, "LetClause").length;
  // With allexport on, what assigns out of sight exports too: arithmetic,
  // and a sourced file. Without such a thing after it, `set -a` sets nothing.
  return scan.unsure || (scan.allexport && (arithmetic > 0 || scan.sources)) ? "unsure" : "no";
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
 * (`export $N=1`, a nameref), a deny or ask rule escalates per
 * `SecurityOptions.uncertaintyDecision`. The name matches whole: `XX=1` and
 * `X_OLD=1` are other variables, and `grep X= file` only reads.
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
              `cannot verify that ${name} is not set (a dynamic declaration, a nameref or allexport)`,
            )
          : null;
      },
    };
  }
}
