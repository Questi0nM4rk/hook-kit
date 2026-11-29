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
/** Shells whose own `-a` flag turns allexport on for the script they run. */
const SHELLS: ReadonlySet<string> = new Set(["bash", "sh", "zsh", "dash", "ksh"]);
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
/** Nodes that make a script run in another order than it is written. */
const BRANCHING = [
  "FuncDecl",
  "IfClause",
  "WhileClause",
  "ForClause",
  "CaseClause",
  "BinaryCmd",
  "Subshell",
  "CmdSubst",
  "CoprocClause",
] as const;

/** Declaration flags that only show something: `-p` a variable, `-f`/`-F` a function. */
const SHOWS = /[pfF]/;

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

/** A word that is not a literal could still name the variable, unless the
 *  text before its dynamic part already names another one. */
function couldName(text: Text): boolean {
  return !(text.whole || text.prefix.includes("="));
}

/** The words of a call that are its options: those before a lone `--`. */
function optionsOf(words: readonly Text[]): readonly Text[] {
  const end = words.findIndex((word) => word.prefix === "--");
  return end === -1 ? words : words.slice(0, end);
}

/** What a `set` call does to allexport: `-a`, `-eua`, `-o allexport` turn it
 *  on, `+a`, `+o allexport` turn it off. Undefined when it does neither. */
function allexportAfter(words: readonly Text[]): boolean | undefined {
  let state: boolean | undefined;
  const options = optionsOf(words);
  options.forEach((word, i) => {
    const named = word.prefix === "allexport" ? options[i - 1]?.prefix : undefined;
    if (/^-[a-zA-Z]*a/.test(word.prefix) || named === "-o") {
      state = true;
    } else if (/^\+[a-zA-Z]*a/.test(word.prefix) || named === "+o") {
      state = false;
    }
  });
  return state;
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
  /** where allexport is switched, in source order */
  readonly switches: { readonly at: number; readonly on: boolean }[] = [];
  /** where something assigns without an assignment node: `read X`, `for X`,
   *  `${X:=…}` name the variable (`named`); arithmetic, a sourced file and an
   *  inline script may assign it out of sight. Each reaches a command only
   *  while allexport is on. */
  readonly quiet: { readonly at: number; readonly named: boolean }[] = [];

  private readonly name: string;
  private readonly shellAstOpts: EvalContext["shellAstOpts"];

  constructor(name: string, shellAstOpts: EvalContext["shellAstOpts"]) {
    this.name = name;
    this.shellAstOpts = shellAstOpts;
  }

  /** `X=…` or `X+=…` at the start of a word. */
  private binds(text: Text): boolean {
    return text.prefix.startsWith(`${this.name}=`) || text.prefix.startsWith(`${this.name}+=`);
  }

  /** The words of a declaration after its name: `-x X`, `X=1`, `"$N=1"`.
   *  `declare -p X` and `declare -f X` print, `export -n X` un-exports: none
   *  sets. A nameref to the variable (`declare -n ref=X`) lets any later
   *  write set it. */
  declaration(variant: string, words: readonly Text[]): void {
    const flags = flagsOf(words);
    const onlyReads = SHOWS.test(flags) || (variant === "export" && flags.includes("n"));
    const nameref = variant !== "export" && flags.includes("n");
    for (const word of words) {
      const names = word.whole && word.prefix === this.name && !onlyReads;
      this.sets ||= this.binds(word) || names;
      this.unsure ||=
        couldName(word) || (nameref && word.whole && word.prefix.endsWith(`=${this.name}`));
    }
  }

  /** A call as the shell runs it, after any wrapper: `cmd` and its words. */
  private command(cmd: string, words: readonly Text[], at: number): void {
    if (DECLARATIONS.has(cmd)) {
      this.declaration(cmd, words);
    }
    const on = cmd === "set" ? allexportAfter(words) : undefined;
    if (on !== undefined) {
      this.switches.push({ at, on });
    }
    const named = words.some(
      (word) =>
        word.prefix === this.name || word.prefix.startsWith(`${this.name}[`) || this.binds(word),
    );
    const printfInto = cmd === "printf" && words.some((word) => word.prefix === "-v");
    if (named && (SETTERS.has(cmd) || printfInto)) {
      this.quiet.push({ at, named: true });
    }
    if (!TEXT_TOOLS.has(cmd)) {
      this.launcherOptions(optionsOf(words));
    }
  }

  /** `-e X=1`, `--env=X=1`, `-eX=1`; `-e "$SPEC"` cannot be read. */
  private launcherOptions(options: readonly Text[]): void {
    options.forEach((word, i) => {
      const attached = ENV_OPTION_ATTACHED.test(word.prefix);
      if (!(attached || ENV_OPTION.test(options[i - 1]?.prefix ?? ""))) {
        return;
      }
      const value = attached
        ? { ...word, prefix: word.prefix.replace(ENV_OPTION_ATTACHED, "") }
        : word;
      this.sets ||= this.binds(value);
      this.unsure ||= couldName(value);
    });
  }

  call(call: CallExprNode): void {
    const unwrapped = unwrapCall(call, this.shellAstOpts);
    if (unwrapped === null) {
      return;
    }
    const at = call.pos.offset;
    const words = call.args.slice(1);
    if (unwrapped.kind === "plain") {
      this.command(resolvedCmd(unwrapped) ?? "", words.map(textOf), at);
      return;
    }
    const wrapper = unwrapped.wrapper.split("/").pop() ?? "";
    if (wrapper === "source" || wrapper === ".") {
      // a file read as shell text: what it assigns is out of sight
      this.quiet.push({ at, named: false });
      return;
    }
    if (unwrapped.kind === "wrapped") {
      // A wrapper's own words can assign (`env X=1 cmd`, `sudo X=1 cmd`); the
      // words after the command it runs are that command's arguments. `<=`:
      // where the wrapper takes `X=1` itself for the command (`sudo X=1 cmd`).
      const innerAt = unwrapped.innerRaw.args[0]?.pos.offset ?? Number.POSITIVE_INFINITY;
      this.sets ||= words.some((word) => word.pos.offset <= innerAt && this.binds(textOf(word)));
      // the command a wrapper runs may be a wrapper again: `sudo env X=1 cmd`
      this.call(unwrapped.innerRaw);
      return;
    }
    // A script: the engine judges a literal one in its own frame, where an
    // assignment is seen. Its words after the script are positional
    // parameters. What this frame cannot hand on is allexport: with it on,
    // here or by the shell's own `-a`, the script's quiet setters export.
    if (unwrapped.kind === "wrapped-opaque") {
      this.sets ||= words.some((word) => this.binds(textOf(word)));
    }
    const shellAllexport =
      SHELLS.has(wrapper) && unwrapped.flags.some((f) => /^-[a-zA-Z]*a/.test(f));
    if (shellAllexport) {
      this.switches.push({ at, on: true });
    }
    this.quiet.push({ at: at + 1, named: false });
    if (shellAllexport) {
      this.switches.push({ at: at + 2, on: false });
    }
  }

  /** Whether allexport is on where the node at `offset` runs. */
  exportsAt(offset: number): boolean {
    const before = this.switches.filter((s) => s.at < offset).sort((a, b) => a.at - b.at);
    return before.at(-1)?.on === true;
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
 *   `for X in`, `${X:=…}`, `printf -v X`, `let X=1`) while allexport is on.
 * - `unsure`: a declaration or a launcher option whose word is not a literal
 *   (`export $N=1`, `docker run -e "$SPEC"`), a nameref to the variable, or,
 *   while allexport is on, arithmetic, a sourced file or an inline script
 *   (`set -a; . ./env`, `bash -a -c '…'`). "While it is on" follows the
 *   source order in a straight line of commands; in a script that branches
 *   (a function, a loop, `&&`, a pipe), allexport turned on anywhere counts
 *   everywhere.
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
      const assigns = arg.append ? "+=" : "=";
      return arg.naked
        ? { prefix: arg.name.value, whole: true }
        : { prefix: `${arg.name.value}${assigns}${value.prefix}`, whole: value.whole };
    });
    scan.declaration(decl.variant.value, words);
  }
  for (const call of findCalls(ast)) {
    scan.call(call);
  }
  for (const loop of findAll(ast, "WordIter")) {
    scan.quiet.push({ at: loop.pos.offset, named: loop.name.value === name });
  }
  for (const exp of findAll(ast, "ParamExp")) {
    if (exp.param?.value === name && exp.exp?.op.includes("=") === true) {
      scan.quiet.push({ at: exp.pos.offset, named: true });
    }
  }
  for (const type of ["ArithmCmd", "ArithmExp", "LetClause"] as const) {
    for (const node of findAll(ast, type)) {
      scan.quiet.push({ at: node.pos.offset, named: false });
    }
  }
  // Source order is run order only in a straight line of commands. With a
  // function, a loop, a conditional, `&&`, a pipe or a subshell in the script,
  // a setter written before `set -a` may run after it, and a `set +a` may not
  // run at all: there, allexport turned on anywhere counts everywhere.
  const straight = BRANCHING.every((type) => findAll(ast, type).length === 0);
  const anywhere = !straight && scan.switches.some((s) => s.on);
  const exported = scan.quiet.filter((q) => anywhere || scan.exportsAt(q.at));
  if (scan.sets || exported.some((q) => q.named)) {
    return "sets";
  }
  return scan.unsure || exported.length > 0 ? "unsure" : "no";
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
