// `hook-kit watch`: the place a person answers asks. A list of pending
// requests, the selected one's details, and three actions that each take an
// optional typed reason. Drawn with the qsm TUI kit (src/lib/tui.ts) on
// @clack/core: `watchFrame` is a pure function of a view, clack reads the keys.

import type { Readable, Writable } from "node:stream";
import { getColumns, Prompt } from "@clack/core";
import { paint, type Role } from "../lib/tui.js";
import { listPending, listSessions, submitDecision } from "./broker.js";
import type { AskRequest } from "./envelope.js";
import { forwardUp } from "./forward.js";
import { registerListener } from "./listeners.js";

export type DecideAction = "allow" | "deny" | "escalate-up";

export interface PendingRow {
  readonly request: AskRequest;
  readonly observedAt: number;
}

export type WatchMode =
  | { readonly kind: "list" }
  | {
      readonly kind: "reason";
      readonly action: DecideAction;
      /** The request the action is for: it stays this one when the list moves. */
      readonly request: AskRequest;
      readonly text: string;
    };

/** Everything one frame shows. */
export interface WatchView {
  readonly rows: readonly PendingRow[];
  /** index of the highlighted row */
  readonly at: number;
  readonly mode: WatchMode;
  readonly listeners: number;
  readonly help: boolean;
  /** the result of the last action */
  readonly status?: { readonly text: string; readonly role: Role };
}

/** The action letters of this tool, beside the kit's key map. */
const ACTIONS: Readonly<Record<string, DecideAction>> = {
  a: "allow",
  d: "deny",
  e: "escalate-up",
};
const ACTION_ROLE: Readonly<Record<DecideAction, Role>> = {
  allow: "good",
  deny: "danger",
  "escalate-up": "warn",
};

const KEY_MAP = "↑/↓ or j/k move   a allow   d deny   e escalate   esc or q cancel   ? help";
const KEY_HELP = [
  "↑ or k, ↓ or j   move between the requests",
  "a                allow the highlighted request",
  "d                deny it",
  "e                escalate it to the parent session",
  "enter            confirm the action, with the reason typed so far",
  "esc              leave a reason without a decision",
  "esc or q         quit, from the list",
  "?                show or hide this help",
];
const REASON_KEYS = "type a reason (optional)   enter confirm   esc cancel";

const MS_PER_SECOND = 1000;
const SECONDS_PER_MINUTE = 60;
const MINUTES_PER_HOUR = 60;
const GIT_SHORT_SHA_LEN = 7;
const COL_SESSION = 18;
const COL_REQID = 10;
const COL_AGE = 4;
const COL_TOOL = 8;
/** Two blank cells between neighbours: two bodies never touch. */
const GAP = "  ";
const LABEL_WIDTH = 11;
const MIN_TEXT_WIDTH = 8;
const FALLBACK_WIDTH = 80;
const DEFAULT_POLL_MS = 250;

function fmtAge(ms: number): string {
  const s = Math.floor(ms / MS_PER_SECOND);
  if (s < SECONDS_PER_MINUTE) {
    return `${String(s)}s`;
  }
  const m = Math.floor(s / SECONDS_PER_MINUTE);
  return m < MINUTES_PER_HOUR ? `${String(m)}m` : `${String(Math.floor(m / MINUTES_PER_HOUR))}h`;
}

function truncate(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, Math.max(0, max - 1))}…`;
}

/** What the request wants to do: the command, the file, or the raw input. */
function subject(req: AskRequest): string {
  for (const key of ["command", "file_path", "notebook_path", "path"]) {
    const value = req.toolInput[key];
    if (typeof value === "string") {
      return value;
    }
  }
  return JSON.stringify(req.toolInput);
}

function fmtGit(g: NonNullable<AskRequest["git"]>): string {
  return [
    g.branch,
    g.dirty === true ? "(dirty)" : undefined,
    `@ ${g.sha.slice(0, GIT_SHORT_SHA_LEN)}`,
    g.remote === undefined ? undefined : `origin: ${g.remote}`,
  ]
    .filter((part) => part !== undefined)
    .join(" ");
}

function fmtExpires(iso: string, now: number): string {
  const expires = Date.parse(iso);
  if (Number.isNaN(expires)) {
    return iso;
  }
  return expires <= now ? "expired" : `in ${fmtAge(expires - now)}`;
}

/** Where and how a frame is drawn. */
interface Canvas {
  readonly width: number;
  readonly now: number;
  readonly color: boolean;
}

function rowLine(row: PendingRow, here: boolean, { width, now, color }: Canvas): string {
  const fixed = [
    truncate(row.request.sessionId, COL_SESSION).padEnd(COL_SESSION),
    truncate(row.request.id, COL_REQID).padEnd(COL_REQID),
    fmtAge(now - row.observedAt).padEnd(COL_AGE),
    truncate(row.request.toolName, COL_TOOL).padEnd(COL_TOOL),
  ].join(GAP);
  const budget = Math.max(MIN_TEXT_WIDTH, width - fixed.length - 2 * GAP.length);
  const cells = `${fixed}${GAP}${truncate(subject(row.request), budget)}`;
  return here ? `› ${paint(cells, "accent", color)}` : `  ${cells}`;
}

function detailLines(req: AskRequest, width: number, now: number, c: boolean): string[] {
  const annotations = (req.annotations ?? "").split("\n").filter((line) => line !== "");
  const fields: [string, string | undefined][] = [
    [
      "harness",
      req.harness.version === undefined
        ? req.harness.name
        : `${req.harness.name} ${req.harness.version}`,
    ],
    ["project", req.cwd === "" ? undefined : req.cwd],
    ["git", req.git === undefined ? undefined : fmtGit(req.git)],
    ["transcript", req.transcriptPath === "" ? undefined : req.transcriptPath],
    ["origin", `pid ${String(req.pid)} @ ${req.host} (${req.user})`],
    ["expires", fmtExpires(req.expiresAt, now)],
    ["label", req.label],
    ["reason", req.reason === "" ? undefined : req.reason],
    ["command", subject(req)],
    ...annotations.map((line, i): [string, string] => [i === 0 ? "annotations" : "", line]),
  ];
  const budget = Math.max(MIN_TEXT_WIDTH, width - LABEL_WIDTH - 2 * GAP.length);
  return fields.flatMap(([name, value]) =>
    value === undefined
      ? []
      : [`${GAP}${paint(name.padEnd(LABEL_WIDTH), "muted", c)}${GAP}${truncate(value, budget)}`],
  );
}

function footer(view: WatchView, c: boolean): string[] {
  if (view.mode.kind === "reason") {
    const { action, request, text } = view.mode;
    return [
      `${paint(action.toUpperCase(), ACTION_ROLE[action], c)}${GAP}${request.id} (${request.toolName})`,
      `> ${text}_`,
      "",
      paint(REASON_KEYS, "muted", c),
    ];
  }
  const status =
    view.status === undefined ? [] : [paint(view.status.text, view.status.role, c), ""];
  return [...status, ...(view.help ? KEY_HELP : [KEY_MAP]).map((line) => paint(line, "muted", c))];
}

/** One frame: the title with the counts, the requests, the highlighted one's
 *  details, then the last result and the key map, or the reason being typed.
 *  Blocks are parted by a blank line. With `color` false it is plain text. */
export function watchFrame(view: WatchView, color: boolean, width: number, now: number): string {
  const selected = view.rows[view.at];
  const counts = `${String(view.rows.length)} pending${GAP}${String(view.listeners)} listening`;
  const rows =
    view.rows.length === 0
      ? [`${GAP}${paint("no pending requests, waiting", "muted", color)}`]
      : view.rows.map((row, i) => rowLine(row, i === view.at, { width, now, color }));
  const details =
    selected === undefined ? [] : ["", ...detailLines(selected.request, width, now, color)];
  return [
    `${paint("hook-kit watch", "title", color)}${GAP}${paint(counts, "muted", color)}`,
    "",
    ...rows,
    ...details,
    "",
    ...footer(view, color),
  ].join("\n");
}

function isCtrl(key: PressedKey, name: string): boolean {
  return key.ctrl === true && key.name === name;
}

/** Keys that end `watch` beside clack's own cancel keys: `q` where the list is
 *  shown (the kit's key map), and ctrl-d, on which readline closes its input
 *  and would leave `watch` deaf. */
function endsWatch(mode: WatchMode, char: string | undefined, key: PressedKey): boolean {
  return isCtrl(key, "d") || (mode.kind === "list" && char === "q");
}

/** An action letter on a highlighted request opens its reason. */
function openReason(
  char: string | undefined,
  request: AskRequest | undefined,
): WatchMode | undefined {
  const action = ACTIONS[char ?? ""];
  return action === undefined || request === undefined
    ? undefined
    : { kind: "reason", action, request, text: "" };
}

type ReasonMode = Extract<WatchMode, { kind: "reason" }>;

interface PressedKey {
  readonly name?: string | undefined;
  readonly ctrl?: boolean | undefined;
  readonly meta?: boolean | undefined;
}

/** One key while a reason is typed. Esc leaves the reason; so does a key that
 *  arrives glued to an Esc (readline reports Esc then Enter as meta+return),
 *  which must never confirm what the Esc just cancelled. */
function typeReason(
  mode: ReasonMode,
  char: string | undefined,
  key: PressedKey,
): { readonly mode: WatchMode; readonly confirm: boolean } {
  if (key.name === "escape" || key.meta === true) {
    return { mode: { kind: "list" }, confirm: false };
  }
  if (key.name === "return") {
    return { mode, confirm: true };
  }
  if (key.name === "backspace") {
    // by grapheme, so an emoji goes whole
    const kept = [...new Intl.Segmenter().segment(mode.text)].slice(0, -1);
    return { mode: { ...mode, text: kept.map((g) => g.segment).join("") }, confirm: false };
  }
  if (char !== undefined && char >= " " && key.ctrl !== true) {
    return { mode: { ...mode, text: mode.text + char }, confirm: false };
  }
  return { mode, confirm: false };
}

export interface RunWatchTuiOptions {
  readonly sessionFilter?: string;
  readonly childrenOf?: string;
  readonly pollMs?: number;
  /** The spool root; ~/.cache/hook-kit/sessions when absent. */
  readonly root?: string;
  /** where keys come from; the terminal when absent */
  readonly input?: Readable;
  /** where clack draws; the terminal when absent */
  readonly output?: Writable;
  /** called with every frame as plain text, for a capture */
  readonly onFrame?: (plain: string) => void;
}

/** clack ends a prompt on enter and on a cancel key (esc, q, Q, ctrl-c).
 *  `watch` stays open on enter, and on esc pressed while a reason is typed:
 *  there only ctrl-c quits. */
class WatchPrompt extends Prompt<undefined> {
  /** Whether the key being handled may end `watch`; set on every key. */
  quits = true;

  protected override _shouldSubmit(): boolean {
    return false;
  }

  protected override close(): void {
    if (this.state === "cancel" && !this.quits) {
      this.state = "active";
      this.redraw();
      return;
    }
    super.close();
  }

  /** clack redraws on a key; `resize` is its own hook for a redraw without one. */
  redraw(): void {
    this.output.emit("resize");
  }

  /** Make the key being handled end `watch`, as a cancel key does. */
  quit(): void {
    this.quits = true;
    this.state = "cancel";
  }
}

/** The pending requests of every watched session, oldest first. A session
 *  seen for the first time gets this process's listener marker. */
function readRows(
  opts: RunWatchTuiOptions,
  attached: Map<string, () => void>,
  previous: readonly PendingRow[],
): PendingRow[] {
  const root = opts.root === undefined ? {} : { root: opts.root };
  const children = opts.childrenOf === undefined ? {} : { childrenOf: opts.childrenOf };
  const sessions =
    opts.sessionFilter === undefined
      ? listSessions({ ...root, ...children }).map((s) => s.sessionId)
      : [opts.sessionFilter];
  const seen = new Map(previous.map((row) => [row.request.id, row.observedAt]));
  return sessions
    .flatMap((sessionId) => {
      if (!attached.has(sessionId)) {
        attached.set(sessionId, registerListener(sessionId, "watch", root));
      }
      return listPending(sessionId, root);
    })
    .map((request) => ({ request, observedAt: seen.get(request.id) ?? Date.now() }))
    .sort((a, b) => a.observedAt - b.observedAt);
}

/** Runs `watch` until the person quits. Listener markers are released at the end. */
export async function runWatchTui(opts: RunWatchTuiOptions = {}): Promise<void> {
  const root = opts.root === undefined ? {} : { root: opts.root };
  const attached = new Map<string, () => void>();
  let rows: PendingRow[] = [];
  let at = 0;
  let mode: WatchMode = { kind: "list" };
  let help = false;
  let status: WatchView["status"];

  const refresh = (): void => {
    rows = readRows(opts, attached, rows);
    at = Math.min(at, Math.max(0, rows.length - 1));
  };

  const prompt = new WatchPrompt(
    {
      ...(opts.input === undefined ? {} : { input: opts.input }),
      ...(opts.output === undefined ? {} : { output: opts.output }),
      render() {
        const view = {
          rows,
          at,
          mode,
          listeners: attached.size,
          help,
          ...(status ? { status } : {}),
        };
        const width = opts.output === undefined ? getColumns(process.stdout) : FALLBACK_WIDTH;
        opts.onFrame?.(watchFrame(view, false, width, Date.now()));
        return watchFrame(view, true, width, Date.now());
      },
    },
    false,
  );

  const decide = ({ action, request, text }: ReasonMode): void => {
    const { sessionId, id } = request;
    // Another listener may have answered while the reason was typed.
    if (!listPending(sessionId, root).some((pending) => pending.id === id)) {
      status = { text: `${id} was already decided`, role: "warn" };
      refresh();
      return;
    }
    if (action === "escalate-up") {
      status = { text: `escalating ${id}`, role: "muted" };
      forwardUp(sessionId, id, root).then(
        (result) => {
          const missing = result.kind === "missing-pending";
          status = { text: `escalate ${id}: ${result.kind}`, role: missing ? "danger" : "good" };
          prompt.redraw();
        },
        (err: unknown) => {
          status = { text: `escalate ${id} failed: ${String(err)}`, role: "danger" };
          prompt.redraw();
        },
      );
      return;
    }
    const first = submitDecision(sessionId, id, action, text === "" ? undefined : text, {
      ...root,
      by: `tui:pid${String(process.pid)}`,
    });
    status = first
      ? { text: `${action} ${id}`, role: ACTION_ROLE[action] }
      : { text: `${id} was already decided`, role: "warn" };
    refresh();
  };

  prompt.on("cursor", (action) => {
    if (mode.kind !== "list") {
      return;
    }
    at = action === "up" ? Math.max(0, at - 1) : at;
    at = action === "down" ? Math.min(Math.max(0, rows.length - 1), at + 1) : at;
  });

  prompt.on("key", (char, key) => {
    if (endsWatch(mode, char, key)) {
      prompt.quit();
      return;
    }
    if (mode.kind === "list") {
      prompt.quits = true;
      help = char === "?" ? !help : help;
      mode = openReason(char, rows[at]?.request) ?? mode;
      status = mode.kind === "reason" ? undefined : status;
      return;
    }
    prompt.quits = isCtrl(key, "c");
    const typed = typeReason(mode, char, key);
    if (typed.confirm) {
      decide(mode);
    }
    mode = typed.confirm ? { kind: "list" } : typed.mode;
  });

  refresh();
  const timer = setInterval(() => {
    refresh();
    prompt.redraw();
  }, opts.pollMs ?? DEFAULT_POLL_MS);
  try {
    await prompt.prompt();
  } finally {
    clearInterval(timer);
    for (const release of attached.values()) {
      release();
    }
  }
}
