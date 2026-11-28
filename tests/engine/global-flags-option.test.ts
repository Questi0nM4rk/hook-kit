// A4 (0.6.0): `EvaluateOptions.shellAstOpts.globalFlags` is passed through
// to every `unwrapCall(call, opts)` site. Consumers register per-tool
// value-taking flags so commands like `terraform -chdir=./infra apply` resolve
// `apply` as args[0] instead of being shifted by the unconsumed -chdir value.
//
// shell-ast ships a built-in GLOBAL_VALUE_FLAGS table for common tools.
// Anything outside it needs registration — this is the path. `acmectl` and
// `acmepkg` are invented names, so shell-ast never ships them and the
// registration stays the thing under test.

import { describe, expect, test } from "bun:test";
import { cmd } from "../../src/builders/command.js";
import { runModule } from "../../src/engine/index.js";
import { modOf } from "../_helpers.js";

describe("shellAstOpts.globalFlags pass-through (A4)", () => {
  test("unregistered tool: --load-restrictor X shifts build out of args[0] (no match)", async () => {
    // Without globalFlags registration, shell-ast treats --load-restrictor as a
    // boolean flag (space form), so its value 'LoadRestrictionsNone' lands at
    // u.args[0] and 'build' shifts to args[1]. cmd("acmectl","build") requires
    // args[0]==="build" — NO match.
    const mod = modOf(cmd("acmectl", "build").deny("blocked"));
    const out = await runModule({
      module: mod,
      command: "acmectl --load-restrictor LoadRestrictionsNone build /overlay", // space form
    });
    expect(out.terminal).toBeNull();
  });

  test("unregistered tool WITH registration: space form fires correctly", async () => {
    const mod = modOf(cmd("acmectl", "build").deny("blocked"));
    const out = await runModule({
      module: mod,
      command: "acmectl --load-restrictor LoadRestrictionsNone build /overlay",
      shellAstOpts: { globalFlags: { acmectl: ["--load-restrictor"] } },
    });
    // With registration: --load-restrictor consumes its value; args[0] = "build"
    expect(out.terminal?.kind).toBe("deny");
  });

  test("built-in tool needs no registration: terraform -chdir resolves (0.8.0)", async () => {
    // shell-ast 0.8.0 added terraform to GLOBAL_VALUE_FLAGS, so -chdir is consumed
    // without any globalFlags registration — args[0] = "apply". (Pre-0.8.0 this
    // required registration; the test now documents the built-in coverage.)
    const mod = modOf(cmd("terraform", "apply").deny("blocked"));
    const out = await runModule({
      module: mod,
      command: "terraform -chdir ./infra apply", // space form, NO registration
    });
    expect(out.terminal?.kind).toBe("deny");
  });

  test("= form fires regardless of registration", async () => {
    // = form is special-cased by resolveFlags independently of the value-flag
    // table, so it resolves even for an unregistered tool. acmectl (still
    // unregistered) keeps this discriminating — terraform would now resolve via
    // its built-in table entry and no longer isolate the = form path.
    const mod = modOf(cmd("acmectl", "build").deny("blocked"));
    const out = await runModule({
      module: mod,
      command: "acmectl --load-restrictor=LoadRestrictionsNone build /overlay",
    });
    expect(out.terminal?.kind).toBe("deny");
  });

  test("registered globalFlags merge with built-in (git -C still works)", async () => {
    const mod = modOf(cmd("git", "worktree", "add").deny("blocked"));
    const out = await runModule({
      module: mod,
      command: "git -C /tmp worktree add /tmp/x main",
      shellAstOpts: { globalFlags: { acmectl: ["--load-restrictor"] } }, // unrelated, still-unregistered
    });
    // built-in git table still active even when extra tool registered
    expect(out.terminal?.kind).toBe("deny");
  });

  test("multiple tools registered at once", async () => {
    const acmepkgMod = modOf(cmd("acmepkg", "install").deny("blocked"));
    const acmectlMod = modOf(cmd("acmectl", "build").warning("acmectl build"));
    const opts = {
      shellAstOpts: {
        globalFlags: {
          acmepkg: ["--namespace"],
          acmectl: ["--load-restrictor"],
        },
      },
    };

    const acmepkgOut = await runModule({
      module: acmepkgMod,
      command: "acmepkg --namespace kube-system install mychart",
      ...opts,
    });
    expect(acmepkgOut.terminal?.kind).toBe("deny");

    const kOut = await runModule({
      module: acmectlMod,
      command: "acmectl --load-restrictor LoadRestrictionsNone build /overlay",
      ...opts,
    });
    expect(kOut.annotations.find((a) => a.kind === "warning")).toBeDefined();
  });

  test("opts threaded through inline-shell recursion", async () => {
    // bash -c "acmectl --load-restrictor X build" — engine recurses into the
    // inner script and runs the same modules. The shellAstOpts must follow.
    // Re-pointed terraform -> acmectl: terraform is built-in to shell-ast 0.8.0,
    // so its registration is a no-op and this test would pass even if threading
    // were broken. acmectl is still unregistered, so reaching a deny PROVES the
    // registration threaded through the recursion.
    const mod = modOf(cmd("acmectl", "build").deny("blocked"));
    const out = await runModule({
      module: mod,
      command: 'bash -c "acmectl --load-restrictor LoadRestrictionsNone build /overlay"',
      shellAstOpts: { globalFlags: { acmectl: ["--load-restrictor"] } },
    });
    expect(out.terminal?.kind).toBe("deny");
  });

  test("opts threaded through sudo unwrap", async () => {
    // sudo acmectl --load-restrictor X build — wrapped variant. unwrapCall(call,
    // opts) re-resolves the inner with the same opts. Re-pointed terraform ->
    // acmectl (still unregistered) so the deny actually proves the threading;
    // terraform would now resolve via its built-in table regardless.
    const mod = modOf(cmd("acmectl", "build").deny("blocked"));
    const out = await runModule({
      module: mod,
      command: "sudo acmectl --load-restrictor LoadRestrictionsNone build /overlay",
      shellAstOpts: { globalFlags: { acmectl: ["--load-restrictor"] } },
    });
    expect(out.terminal?.kind).toBe("deny");
  });
});
