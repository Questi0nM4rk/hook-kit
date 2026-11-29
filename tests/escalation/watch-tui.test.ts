// biome-ignore-all lint/performance/noAwaitInLoops: keys are fed one per turn of the loop, and a frame is awaited by polling: both are sequential by nature.
// `hook-kit watch` through its real path minus the terminal: a real spool, the
// real broker waiting on it, keys fed through a stream, frames captured as text.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { brokerAskpass, listPending, submitDecision } from "../../src/escalation/broker.js";
import { type AskResponse, createAskRequest } from "../../src/escalation/envelope.js";
import { runWatchTui } from "../../src/escalation/watch-tui.js";
import { keysOf } from "../../src/lib/tui.js";

const POLL_MS = 5;
const SESSION = "s1";
const ESC = "\u001B";
const ENTER = "\r";
const CTRL_C = "\u0003";
const CTRL_D = "\u0004";

describe("hook-kit watch", () => {
  let root: string;
  let input: PassThrough;
  let frames: string[];
  let watch: Promise<void>;

  /** Wait until the newest frame holds `text`. */
  async function shows(text: string): Promise<string> {
    for (;;) {
      const last = frames.at(-1) ?? "";
      if (last.includes(text)) {
        return last;
      }
      await new Promise((resolve) => {
        setTimeout(resolve, POLL_MS);
      });
    }
  }

  /** Feed keys one per turn of the loop, as a person's keypresses arrive. */
  async function press(script: string): Promise<void> {
    for (const key of keysOf(script)) {
      input.write(key);
      await new Promise((resolve) => {
        setTimeout(resolve, POLL_MS);
      });
    }
  }

  /** A guard asks: the broker stages the request and waits for a decision. */
  function guardAsks(command: string): Promise<AskResponse> {
    const request = createAskRequest({
      sessionId: SESSION,
      toolName: "Bash",
      toolInput: { command },
      reason: "needs a person",
    });
    return brokerAskpass(JSON.stringify(request), { root, pollMs: POLL_MS });
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "hook-kit-watch-"));
    input = new PassThrough();
    frames = [];
    watch = runWatchTui({
      sessionFilter: SESSION,
      root,
      pollMs: POLL_MS,
      input,
      output: new PassThrough().resume(),
      onFrame: (plain) => frames.push(plain),
    });
  });

  afterEach(async () => {
    // ctrl-c quits from the list and from a reason, so a failed test still ends
    await press(CTRL_C);
    await watch;
    rmSync(root, { recursive: true, force: true });
  });

  test("a allows the highlighted request, with the typed reason", async () => {
    const answer = guardAsks("git push --force");
    await shows("git push --force");
    await press("a");
    await shows("ALLOW");
    await press(`ok by me${ENTER}`);
    expect(await answer).toMatchObject({ decision: "allow", reason: "ok by me" });
    await shows("no pending requests");
  });

  test("d denies it, and q or Q inside a reason is a letter, not quit", async () => {
    const answer = guardAsks("rm -rf build");
    await shows("rm -rf build");
    await press(`dQuite quick${ENTER}`);
    expect(await answer).toMatchObject({ decision: "deny", reason: "Quite quick" });
  });

  test("esc leaves the reason without a decision, and the list stays open", async () => {
    const answer = guardAsks("touch x");
    await shows("touch x");
    await press("a");
    await shows("ALLOW");
    // Esc and Enter in one chunk reach readline as one meta+return key: the
    // Enter must not confirm what the Esc cancelled.
    await press("no");
    input.write(`${ESC}${ENTER}`);
    await shows("a allow");
    expect(listPending(SESSION, { root })).toHaveLength(1);
    await press(`d${ENTER}`);
    const response = await answer;
    expect(response.decision).toBe("deny");
    expect(response.reason).toBeUndefined();
  });

  test("j and k move between two requests, and the action takes the highlighted one", async () => {
    const first = guardAsks("echo first");
    await shows("echo first");
    const second = guardAsks("echo second");
    await shows("echo second");
    await press(`jkjd${ENTER}`);
    expect((await second).decision).toBe("deny");
    await press(`jka${ENTER}`);
    expect((await first).decision).toBe("allow");
  });

  test("a reason belongs to the request it was opened on, also when that one is answered elsewhere", async () => {
    const first = guardAsks("echo first");
    await shows("echo first");
    const second = guardAsks("echo second");
    await shows("echo second");
    await press("a");
    await shows("ALLOW");
    const [opened] = listPending(SESSION, { root }).filter(
      (request) => request.toolInput.command === "echo first",
    );
    if (opened === undefined) {
      throw new Error("the first request is not pending");
    }
    submitDecision(SESSION, opened.id, "deny", "someone else", { root });
    expect((await first).decision).toBe("deny");
    await press(`mine${ENTER}`);
    await shows(`${opened.id} was already decided`);
    expect(listPending(SESSION, { root }).map((r) => r.toolInput.command)).toEqual(["echo second"]);
    await press(`d${ENTER}`);
    expect((await second).decision).toBe("deny");
  });

  test("q ends watch from the list", async () => {
    await shows("no pending requests");
    await press("q");
    await watch;
  });

  test("ctrl-d ends watch", async () => {
    await shows("no pending requests");
    await press(CTRL_D);
    await watch;
  });

  test("the frame: title, the request, its details, the key map, parted by blank lines", async () => {
    const answer = guardAsks("git push --force");
    const frame = await shows("git push --force");
    const lines = frame.split("\n");
    expect(lines[0]).toBe("hook-kit watch  1 pending  1 listening");
    expect(lines[1]).toBe("");
    expect(lines[2]).toMatch(/^› s1 {18}\S+ {2}\d+s {4}Bash {6}git push --force$/);
    expect(lines[3]).toBe("");
    expect(frame).toContain("  reason       needs a person");
    expect(lines.at(-2)).toBe("");
    expect(lines.at(-1)).toBe(
      "↑/↓ or j/k move   a allow   d deny   e escalate   esc or q cancel   ? help",
    );
    await press(`d${ENTER}`);
    await answer;
  });
});
