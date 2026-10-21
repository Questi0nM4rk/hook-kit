// Fixture entrypoint for decision-log.test.ts: a real runShell() with one deny and one ask rule.
import { cmd } from "../../../src/builders/command.js";
import { createModule } from "../../../src/core/module.js";
import { runShell } from "../../../src/wrapper/hk.js";

const mod = createModule({ id: "fx", name: "fx", events: ["PreToolUse"], matchers: ["Bash"] }, [
  cmd("rm").withFlag("--recursive").deny("no rm -r", "[fx]"),
  cmd("git", "push").ask("push?", "[fx]"),
]);
await runShell([mod]);
