// biome-ignore-all lint/style/noMagicNumbers: this file is hook-kit's copy of the qsm TUI kit (the template's lib/tui.ts) and stays as the template has it.
// biome-ignore-all lint/performance/noAwaitInLoops: same copy; the scripted driver feeds one key per turn of the loop on purpose.
/* eslint-disable @typescript-eslint/no-unnecessary-condition -- same copy: `settled` changes between awaits, which the rule cannot see. */
// The one TUI kit of every qsm tool, on @clack/core at one exact version: one palette of named
// roles, one key map, one way to show a question with its options and the recommended one. clack
// reads the keys and runs the prompt; this file decides every character that is drawn, so two
// tools look alike. `frame` is a pure function of a view, which is what a capture compares.

import { PassThrough, type Readable, type Writable } from "node:stream";
import { isCancel, MultiSelectPrompt, SelectPrompt, TextPrompt } from "@clack/core";

/** The palette: the SGR code of each role. A tool names a role, never a colour. */
const PALETTE = {
  title: "1",
  accent: "36",
  good: "32",
  warn: "33",
  danger: "31",
  muted: "2",
} as const;

/** What a painted text is: `good` an approval, `warn` a thing to look at twice, `danger` a
 * refusal, `accent` the thing in focus, `muted` what explains, `title` what is asked. */
export type Role = keyof typeof PALETTE;

/** The key map, shown under every question. clack maps the arrows, j and k, space, enter and
 * escape. `q` cancels and `?` shows the help only where a list is shown: where text is typed they
 * are letters, and only escape cancels. */
const KEY_MAP = "↑/↓ or j/k move   space tick   enter confirm   esc or q cancel   ? help";
const KEY_HELP = [
  "↑ or k, ↓ or j   move between the options",
  "space            tick or untick an option, where a question takes several",
  "enter            confirm the highlighted option, or the ticked ones",
  "esc or q         cancel without an answer",
  "?                show or hide this help",
];

export interface TuiOption {
  readonly id: string;
  readonly label: string;
  /** why a person would pick it, one line */
  readonly reason: string;
}

export interface TuiQuestion {
  readonly id: string;
  /** `one` takes exactly one option, `many` any number of them */
  readonly kind: "one" | "many";
  readonly prompt: string;
  readonly options: readonly TuiOption[];
  /** the option ids detection recommends */
  readonly recommended: readonly string[];
}

/** Everything one frame shows. */
export interface TuiView {
  readonly question: TuiQuestion;
  /** index of the highlighted option */
  readonly at: number;
  /** ids ticked so far, for `many` */
  readonly ticked: readonly string[];
  readonly help: boolean;
  /** the answer, once confirmed: the frame then shows it on one line */
  readonly answer?: readonly string[];
}

/** `text` in the colour of `role`, or as it is when `color` is false. */
export function paint(text: string, role: Role, color: boolean): string {
  return color ? `\u001B[${PALETTE[role]}m${text}\u001B[0m` : text;
}

function tickBox(view: TuiView, id: string): string {
  if (view.question.kind === "one") {
    return "";
  }
  return view.ticked.includes(id) ? "[x]" : "[ ]";
}

function optionLines(view: TuiView, index: number, color: boolean): string[] {
  const option = view.question.options[index];
  if (option === undefined) {
    return [];
  }
  const here = index === view.at;
  const box = tickBox(view, option.id);
  const label = here ? paint(option.label, "accent", color) : option.label;
  // a badge keeps two spaces from the label it follows: two painted bodies never touch
  const badge = view.question.recommended.includes(option.id)
    ? `  ${paint("recommended", "good", color)}`
    : "";
  const head = [here ? "›" : " ", box, label].filter((part) => part !== "").join(" ");
  const indent = " ".repeat(box === "" ? 2 : 6);
  return [`${head}${badge}`, `${indent}${paint(option.reason, "muted", color)}`];
}

/** One frame: the prompt, a blank line, each option with its reason under it, a blank line, the
 * key map. A confirmed question is one line. With `color` false the frame is plain text. */
export function frame(view: TuiView, color: boolean): string {
  const { question } = view;
  if (view.answer !== undefined) {
    const picked = view.answer.length === 0 ? "none" : view.answer.join(", ");
    return `${paint("✓", "good", color)} ${question.prompt}  ${paint(picked, "accent", color)}`;
  }
  const options = question.options.flatMap((_, index) => optionLines(view, index, color));
  const footer = view.help ? KEY_HELP : [KEY_MAP];
  return [
    paint(question.prompt, "title", color),
    "",
    ...options,
    "",
    ...footer.map((line) => paint(line, "muted", color)),
  ].join("\n");
}

export interface TuiIo {
  /** where keys come from; the terminal when absent */
  readonly input?: Readable;
  /** where clack draws; the terminal when absent */
  readonly output?: Writable;
  /** called with every frame as plain text, for a capture */
  readonly onFrame?: (plain: string) => void;
}

function isStrings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((one) => typeof one === "string");
}

/** Asks one question and returns the ids picked, or null when the person cancelled. */
export async function ask(question: TuiQuestion, io: TuiIo = {}): Promise<string[] | null> {
  let help = false;
  let answer: readonly string[] | undefined;
  const ids = question.options.map((option) => option.id);
  const draw = (at: number, ticked: readonly string[]): string => {
    const view = { question, at, ticked, help, ...(answer === undefined ? {} : { answer }) };
    io.onFrame?.(frame(view, false));
    return frame(view, true);
  };
  const cancel = new AbortController();
  const streams = {
    signal: cancel.signal,
    ...(io.input === undefined ? {} : { input: io.input }),
    ...(io.output === undefined ? {} : { output: io.output }),
  };
  const options = ids.map((value) => ({ value }));
  const prompt =
    question.kind === "one"
      ? new SelectPrompt({
          ...streams,
          options,
          ...(question.recommended[0] === undefined
            ? {}
            : { initialValue: question.recommended[0] }),
          render() {
            answer =
              this.state === "submit" && typeof this.value === "string" ? [this.value] : answer;
            return draw(this.cursor, []);
          },
        })
      : new MultiSelectPrompt({
          ...streams,
          options,
          initialValues: [...question.recommended],
          required: false,
          render() {
            const ticked = isStrings(this.value) ? this.value : [];
            // in the order the question lists them, whatever order they were ticked in
            answer = this.state === "submit" ? ids.filter((id) => ticked.includes(id)) : answer;
            return draw(this.cursor, ticked);
          },
        });
  let quit = false;
  prompt.on("key", (char) => {
    help = char === "?" ? !help : help;
    if (char === "q") {
      // a list takes no text, so the letter is free to mean cancel here, and only here
      quit = true;
      cancel.abort();
    }
  });
  const value = await prompt.prompt();
  return quit || isCancel(value) || answer === undefined ? null : [...answer];
}

/** Asks for one line of text and returns it, or null when the person cancelled with escape.
 * Every letter is text here, `q` and `?` included. */
export async function askText(prompt: string, io: TuiIo = {}): Promise<string | null> {
  const draw = (typed: string, done: boolean): string => {
    const line = done
      ? `✓ ${prompt}  ${typed}`
      : `${prompt}\n\n› ${typed}\n\nenter confirm   esc cancel`;
    io.onFrame?.(line);
    return done
      ? `${paint("✓", "good", true)} ${prompt}  ${paint(typed, "accent", true)}`
      : `${paint(prompt, "title", true)}\n\n› ${typed}\n\n${paint("enter confirm   esc cancel", "muted", true)}`;
  };
  const text = new TextPrompt({
    ...(io.input === undefined ? {} : { input: io.input }),
    ...(io.output === undefined ? {} : { output: io.output }),
    render() {
      return this.state === "submit"
        ? draw(typeof this.value === "string" ? this.value : "", true)
        : draw(this.userInputWithCursor, false);
    },
  });
  const value = await text.prompt();
  return typeof value === "string" ? value : null;
}

/** One key per element: an arrow's escape sequence stays whole. */
export function keysOf(script: string): string[] {
  const keys: string[] = [];
  for (let at = 0; at < script.length; ) {
    const arrow = script.startsWith("\u001B[", at) ? script.slice(at, at + 3) : "";
    const key = arrow.length === 3 ? arrow : script.slice(at, at + 1);
    keys.push(key);
    at += key.length;
  }
  return keys;
}

/**
 * Runs one prompt with scripted keys and no terminal: `run` gets the streams to hand its prompt,
 * each key is fed only after the one before it was handled, and `keys` loses the ones the prompt
 * used. When the keys run out before the prompt ends, it is ended as Ctrl-C would. This drives
 * `ask`, `askText` and a tool's own clack `Prompt` alike.
 */
export async function withScriptedKeys<T>(
  keys: string[],
  run: (io: { readonly input: Readable; readonly output: Writable }) => Promise<T>,
): Promise<T> {
  const input = new PassThrough();
  const output = new PassThrough().resume();
  let settled = false;
  const pending = run({ input, output }).finally(() => {
    settled = true;
  });
  for (let key = keys.shift(); key !== undefined; key = settled ? undefined : keys.shift()) {
    input.write(key);
    // the prompt reads the key on a later turn of the loop; wait for that turn
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
  }
  if (!settled) {
    input.write("\u0003");
  }
  return pending;
}

/** Asks one question with scripted keys, for a capture; null when the keys ran out or cancelled. */
export function askScripted(
  question: TuiQuestion,
  keys: string[],
  onFrame: (plain: string) => void,
): Promise<string[] | null> {
  return withScriptedKeys(keys, (io) => ask(question, { ...io, onFrame }));
}
