// HOOK_KIT_DECISION_LOG end to end: the real runShell() in a subprocess,
// then the JSONL file read back.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const FIXTURE = join(import.meta.dir, "fixtures", "decision-log-hk.ts");
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hk-declog-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function hk(logPath: string, command: string): { code: number; stderr: string } {
  const p = Bun.spawnSync(["bun", FIXTURE, "-c", command], {
    env: { ...process.env, HOOK_KIT_DECISION_LOG: logPath },
  });
  return { code: p.exitCode, stderr: p.stderr.toString() };
}

function lines(path: string): Record<string, unknown>[] {
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe("HOOK_KIT_DECISION_LOG", () => {
  test("deny, ask and allow each leave a decision line (not allow) and one evaluation line", () => {
    const log = join(dir, "nested", "d.jsonl");
    expect(hk(log, "rm -r /x").code).toBe(2);
    expect(hk(log, "git push").code).toBe(1);
    expect(hk(log, "true").code).toBe(0);

    const rows = lines(log);
    expect(rows.map((r) => `${String(r.kind)}:${String(r.decision)}`)).toEqual([
      "decision:deny",
      "evaluation:deny",
      "decision:ask",
      "evaluation:ask",
      "evaluation:allow",
    ]);
    expect(rows[0]).toMatchObject({ ruleId: "fx:command:0", label: "[fx]", reasonKind: "rule" });
    expect(rows[1]).toMatchObject({ toolName: "Bash", ruleIds: ["fx:command:0"] });
    expect(rows[4]).toMatchObject({ ruleIds: [] });
    expect(rows[4]?.toolInputHash).toMatch(/^[0-9a-f]{64}$/);
    expect(typeof rows[4]?.durationMs).toBe("number");
  });

  test("a failed write is visible on stderr and does not change the decision", () => {
    const blocker = join(dir, "file");
    writeFileSync(blocker, "x");
    const r = hk(join(blocker, "d.jsonl"), "rm -r /x");
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("error: ObserverError");
    expect(r.stderr).toContain("error: FileWriteError");
  });
});
