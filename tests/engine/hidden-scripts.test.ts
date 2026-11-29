// Commands a script runs without showing them as a call of its own: a script
// a shell reads from stdin, a `find -exec` clause, the body of an alias. A
// rule must see them, and what is not written in the command must not pass.

import { describe, expect, test } from "bun:test";
import { cmd } from "../../src/builders/command.js";
import { setsVar } from "../../src/builders/sets-var.js";
import { STRICT_DENY } from "../../src/core/security.js";
import { runModule } from "../../src/engine/index.js";
import { moduleWith } from "../_helpers.js";

/** "pass", or the kind and reason of the terminal. */
async function verdicts(
  rules: Parameters<typeof moduleWith>[0],
  commands: readonly string[],
  security?: typeof STRICT_DENY,
): Promise<Record<string, string>> {
  const outs = await Promise.all(
    commands.map((command) =>
      runModule({ module: moduleWith(rules), command, ...(security ? { security } : {}) }),
    ),
  );
  return Object.fromEntries(
    commands.map((command, i) => {
      const terminal = outs[i]?.terminal;
      return [command, terminal ? `${terminal.kind}: ${terminal.reason}` : "pass"];
    }),
  );
}

describe("hidden scripts", () => {
  const rules = [cmd("rm").deny("rm blocked")];
  const rm = "deny: rm blocked";
  const unread = "the script bash reads from stdin is not a literal — cannot inspect";

  test("a literal script is judged like the command itself", async () => {
    const cases = {
      "bash <<< 'rm -rf /tmp/x'": rm,
      "echo 'rm -rf /tmp/x' | sh": rm,
      "sh <<EOF\nrm -rf /tmp/x\nEOF": rm,
      "find . -name '*.tmp' -exec rm {} ;": rm,
      "sudo find . -name x -exec rm -f {} +": rm,
      "alias r='rm -rf'\nr /tmp/x": rm,
      "echo 'ls /tmp' | sh": "pass",
      "find . -name '*.tmp' -exec ls {} ;": "pass",
      "alias l='ls -la'\nl /tmp": "pass",
      "git log | head": "pass",
    };
    expect(await verdicts(rules, Object.keys(cases))).toEqual(cases);
  });

  test("a script that is not written in the command asks, and denies under STRICT_DENY", async () => {
    const commands = ["cat script.sh | bash", "bash < script.sh"];
    expect(await verdicts(rules, commands)).toEqual({
      "cat script.sh | bash": `ask: ${unread}`,
      "bash < script.sh": `ask: ${unread}`,
    });
    expect(await verdicts(rules, commands, STRICT_DENY)).toEqual({
      "cat script.sh | bash": `deny: ${unread}`,
      "bash < script.sh": `deny: ${unread}`,
    });
  });
});

describe("setsVar", () => {
  const rules = [setsVar("X").deny("sets X")];
  const sets = "deny: sets X";
  const unsure = "ask: cannot verify that X is not set (a dynamic declaration, or allexport)";

  test("every spelling that puts the variable into a command's environment", async () => {
    const cases = {
      "X=1 git commit": sets,
      "X=1": sets,
      "X+=1": sets,
      "env X=1 git commit": sets,
      "sudo /usr/bin/env -u Y X=1 git commit": sets,
      "sudo X=1 git commit": sets,
      "xargs env X=1 git commit": sets,
      "export X=1": sets,
      "export X": sets,
      'export "X=1"': sets,
      "declare -x X": sets,
      "typeset X=1": sets,
      "readonly X=1": sets,
      "local X=1": sets,
      "bash -c 'X=1 git commit'": sets,
      "bash <<< 'X=1 git commit'": sets,
      "echo 'export X=1' | sh": sets,
      "alias g='X=1 git'\ng commit": sets,
    };
    expect(await verdicts(rules, Object.keys(cases))).toEqual(cases);
  });

  test("what the text cannot say escalates", async () => {
    const cases = {
      "export $NAME=1": unsure,
      'declare "$NAME=1"': unsure,
      "set -a; read X <<< 1; git commit": unsure,
      "set -o allexport": unsure,
    };
    expect(await verdicts(rules, Object.keys(cases))).toEqual(cases);
  });

  test("other variables and the name as plain text pass", async () => {
    const cases = {
      "XX=1 git commit": "pass",
      "X_OLD=1 ls": "pass",
      "env XX=1 git commit": "pass",
      "echo X=1": "pass",
      "git commit -m 'X=1'": "pass",
      "grep -r 'X=' src": "pass",
      "read X <<< 1": "pass",
      "set -euo pipefail; ls": "pass",
      "export Y=$Z": "pass",
      "FOO=bar npm test": "pass",
    };
    expect(await verdicts(rules, Object.keys(cases))).toEqual(cases);
  });

  test("a note rule stays a note and never escalates", async () => {
    const out = await runModule({
      module: moduleWith([setsVar("X").note("X is set")]),
      command: "export $NAME=1",
    });
    expect(out.terminal).toBeNull();
  });
});

describe("env -S", () => {
  // `env` splits its -S string into plain words and runs no shell: `;` and `>`
  // are arguments of the command, not shell syntax.
  test("the split words are judged as the command env runs", async () => {
    expect(await verdicts([cmd("rm").deny("rm blocked")], ["env -S 'echo ;' rm"])).toEqual({
      "env -S 'echo ;' rm": "pass",
    });
    const marker = [cmd("echo").argIncludes("blocked-marker").deny("marker blocked")];
    expect(await verdicts(marker, ["env -S 'echo >' blocked-marker"])).toEqual({
      "env -S 'echo >' blocked-marker": "deny: marker blocked",
    });
  });

  test("a string env would not run as written is never passed", async () => {
    const rules = [cmd("rm").deny("rm blocked")];
    const reason = "opaque inline-shell body (env with a dynamic script) — cannot inspect";
    expect(await verdicts(rules, ["env -S 'rm $X'"])).toEqual({
      "env -S 'rm $X'": `ask: ${reason}`,
    });
    expect(await verdicts(rules, ["env -S 'rm $X'"], STRICT_DENY)).toEqual({
      "env -S 'rm $X'": `deny: ${reason}`,
    });
  });
});
