// biome-ignore-all lint/performance/noAwaitInLoops: keys are fed one per turn of the loop, and a frame is awaited by polling: both are sequential by nature.
// `hook-kit watch` through its real path minus the terminal: a real spool, the
// real broker waiting on it, keys fed through a stream, frames captured as text.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { brokerAskpass } from "../../src/escalation/broker.js";
import { type AskResponse, createAskRequest } from "../../src/escalation/envelope.js";
import { runWatchTui } from "../../src/escalation/watch-tui.js";
import { keysOf } from "../../src/lib/tui.js";

const POLL_MS = 5;
const SESSION = "s1";
const ESC = "\u001B";
const ENTER = "\r";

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
    await press("q");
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

  test("d denies it, and q inside a reason is a letter, not quit", async () => {
    const answer = guardAsks("rm -rf build");
    await shows("rm -rf build");
    await press(`dquite risky${ENTER}`);
    expect(await answer).toMatchObject({ decision: "deny", reason: "quite risky" });
  });

  test("esc leaves the reason without a decision, and the list stays open", async () => {
    const answer = guardAsks("touch x");
    await shows("touch x");
    await press("a");
    await shows("ALLOW");
    await press(`no${ESC}`);
    await shows("a allow");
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
    await press(`jd${ENTER}`);
    expect((await second).decision).toBe("deny");
    await press(`a${ENTER}`);
    expect((await first).decision).toBe("allow");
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
