// Commands a script runs without showing them as a call of its own: a script
// a shell reads from stdin, a `find -exec` clause, the body of an alias. A
// rule must see them, and what is not written in the command must not pass.

import { describe, expect, test } from "bun:test";
import { cmd } from "../../src/builders/command.js";
import { setsVar } from "../../src/builders/sets-var.js";
import { STRICT_DENY } from "../../src/core/security.js";
import { runModule } from "../../src/engine/index.js";
import { moduleWith } from "../_helpers.js";

/** find's own terminator for an -exec clause, as it is typed in a shell. */
const END = String.raw`\;`;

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
      [`find . -name '*.tmp' -exec rm {} ${END}`]: rm,
      "sudo find . -name x -exec rm -f {} +": rm,
      [`sudo nice find . -name x -exec rm {} ${END}`]: rm,
      [`find . -exec ls {} ${END} -exec rm {} ${END}`]: rm,
      "alias r='rm -rf'\nr /tmp/x": rm,
      "echo 'ls /tmp' | sh": "pass",
      [`find . -name '*.tmp' -exec ls {} ${END}`]: "pass",
      "alias l='ls -la'\nl /tmp": "pass",
      "git log | head": "pass",
      "echo hi | cat": "pass",
      "cat f | wc -l": "pass",
    };
    expect(await verdicts(rules, Object.keys(cases))).toEqual(cases);
  });

  test("text before a hidden command may hold any character", async () => {
    // shell-ast counts offsets in bytes; `é` is two of them
    const cases = {
      [`echo café; find . -exec printf %s {} ${END}`]: "pass",
      [`echo café; find . -exec rm {} ${END}`]: rm,
      "echo café\nalias p='printf %s'\np 'hi'": "pass",
    };
    expect(await verdicts(rules, Object.keys(cases))).toEqual(cases);
  });

  test("a script that is not written in the command asks, and denies under STRICT_DENY", async () => {
    const found = "a find -exec clause is not a literal — cannot inspect";
    const cases = {
      "cat script.sh | bash": unread,
      "bash < script.sh": unread,
      // the file found is the command, or part of a script
      [`find . -exec {} ${END}`]: found,
      [`find . -exec sh -c 'rm {}' ${END}`]: found,
      [`find . -exec env sh -c 'printf %s {}' ${END}`]: found,
    };
    const asks = Object.fromEntries(Object.entries(cases).map(([c, r]) => [c, `ask: ${r}`]));
    const denies = Object.fromEntries(Object.entries(cases).map(([c, r]) => [c, `deny: ${r}`]));
    expect(await verdicts(rules, Object.keys(cases))).toEqual(asks);
    expect(await verdicts(rules, Object.keys(cases), STRICT_DENY)).toEqual(denies);
  });
});

describe("setsVar", () => {
  const rules = [setsVar("X").deny("sets X")];
  const sets = "deny: sets X";
  const unsure =
    "ask: cannot verify that X is not set (a dynamic declaration, a nameref or allexport)";

  test("every spelling that puts the variable into a command's environment", async () => {
    const cases = {
      "X=1 git commit": sets,
      "X=1": sets,
      "X+=1": sets,
      "X=$Y git commit": sets,
      "env X=1 git commit": sets,
      'env "X=$Y" git commit': sets,
      "sudo /usr/bin/env -u Y X=1 git commit": sets,
      "sudo X=1 git commit": sets,
      "xargs env X=1 git commit": sets,
      "export X=1": sets,
      "export X": sets,
      'export "X=1"': sets,
      "declare -x X": sets,
      "declare -gx X=1": sets,
      "typeset X=1": sets,
      "readonly X=1": sets,
      "local X=1": sets,
      "builtin export X=1": sets,
      "command declare -x X": sets,
      "docker run -e X=1 img": sets,
      "docker run --env=X=1 img": sets,
      "systemd-run -E X=1 cmd": sets,
      "bash -c 'X=1 git commit'": sets,
      "bash <<< 'X=1 git commit'": sets,
      "echo 'export X=1' | sh": sets,
      "alias g='X=1 git'\ng commit": sets,
      // allexport makes a quiet setter an export
      "set -a; read X <<< 1; git commit": sets,
      "set -eua; for X in 1; do git commit; done": sets,
      "set -o allexport; : ${X:=1}; git commit": sets,
      // where a script branches, source order is not run order
      "f() { read X <<< 1; }; set -a; f; printenv X": sets,
      "set -a; false && set +a; read X <<< 1; printenv X": sets,
      "set -a; if false; then set +a; fi; read X <<< 1": sets,
      "for i in 1 2; do read X <<< 1; set -a; done": sets,
      'export "X"+=1': sets,
    };
    expect(await verdicts(rules, Object.keys(cases))).toEqual(cases);
  });

  test("what the text cannot say escalates", async () => {
    const cases = {
      "export $NAME=1": unsure,
      'declare "$NAME=1"': unsure,
      "builtin export $NAME=1": unsure,
      "declare -n ref=X; ref=1": unsure,
      "set -a; (( X = 1 )); git commit": unsure,
      "set -a; let X=1; git commit": unsure,
      // allexport and a file read as shell text: its assignments are exported
      "set -a; source .env; git commit": unsure,
      "set -a; . ./env": unsure,
      // allexport cannot be handed to a script judged in its own frame
      "bash -a -c 'read X <<< 1; printenv X'": unsure,
      "set -a; eval 'read X <<< 1'; printenv X": unsure,
      'docker run --env "$SPEC" img': unsure,
    };
    expect(await verdicts(rules, Object.keys(cases))).toEqual(cases);
  });

  test("other variables, reads and the name as plain text pass", async () => {
    const cases = {
      "XX=1 git commit": "pass",
      "X_OLD=1 ls": "pass",
      "env XX=1 git commit": "pass",
      "echo X=1": "pass",
      "git commit -m 'X=1'": "pass",
      "grep -r 'X=' src": "pass",
      "grep -e X=1 file": "pass",
      "env grep X= -r .": "pass",
      "declare -p X": "pass",
      "export -n X": "pass",
      "unset X": "pass",
      "read X <<< 1": "pass",
      "set -euo pipefail; ls": "pass",
      "set -- -a": "pass",
      "set -a; set +a; FOO=bar npm test": "pass",
      // allexport with nothing after it that could assign
      "set -a; pwd": "pass",
      "set -a; set +a; read X <<< 1; printenv X": "pass",
      "declare -f X": "pass",
      "builtin let X=1": "pass",
      "git log -- -e X=1": "pass",
      "bash -c 'echo ok' X=1": "pass",
      "docker run -e X img": "pass",
      "source .venv/bin/activate": "pass",
      "export Y=$Z": "pass",
      'export "Y=$Z"': "pass",
      "declare -a arr": "pass",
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
