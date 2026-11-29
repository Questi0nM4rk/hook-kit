// Binary entrypoint generator + hooks.json emitter
// See docs/SPEC.md § Build CLI

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { HookModule } from "../core/types.js";

/** Build modes for `hook-kit build`.
 *  - `shell` (default): produces an `hk` shell wrapper. Agent-agnostic.
 *  - `cc-tools`: produces a Claude Code tool-call adapter binary for
 *    Edit/Write/NotebookEdit/Read events that bypass the shell. Opt-in. */
export type AdapterName = "shell" | "cc-tools";

export const SUPPORTED_ADAPTERS: readonly AdapterName[] = ["shell", "cc-tools"];

/** The security profile compiled into the binary: what happens to a command
 *  the engine cannot certify (unparsable, a dynamic value, an opaque inline
 *  script). `strict-deny` denies it; `strict-but-asks` asks the person. An
 *  internal error denies under both. */
export type SecurityProfileName = "strict-deny" | "strict-but-asks";

export const SECURITY_PROFILES: Readonly<Record<SecurityProfileName, string>> = {
  "strict-deny": "STRICT_DENY",
  "strict-but-asks": "STRICT_BUT_ASKS",
};

interface AdapterWiring {
  readonly entrypointBody: (entrypoints: readonly string[], profile: string) => string;
}

// User entrypoints are loaded via dynamic `import().then(…)` rather than a
// static `import default from …` so each default export can be either:
//   1. A synchronous module array  (`export default [createModule(…)]`)
//   2. An async-or-sync function   (`export default async () => [createModule(…)]`)
//
// (2) lets the user perform async init (e.g. read a config file) without
// putting top-level await in their hooks.ts — `bun build --compile --bytecode`
// rejects TLA in any module reachable from the entrypoint, so the async work
// must live inside an exported function that the wrapper calls after import.
// (BUG-003 in docs/BUGS.md.)
//
// Several entrypoints (rule files that separate tools ship) are loaded in the
// order given and their modules joined into one list for one binary.
/** How long a rule file's init may take before the guard denies. */
const LOAD_TIMEOUT_MS = 10_000;
const MS_PER_S = 1000;

function dynamicLoadAndDispatch(
  entrypoints: readonly string[],
  dispatch: string,
  dispatchOnLoadError: string,
  noAnswer: string,
): string {
  return [
    "const load = (path) => async (mod) => {",
    "  const exported = mod.default;",
    '  const modules = typeof exported === "function" ? await exported() : exported;',
    "  if (!Array.isArray(modules)) {",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: source text of the generated wrapper, interpolated when the binary runs.
    "    throw new Error(`${path}: the default export is not an array of hook modules`);",
    "  }",
    "  return modules;",
    "};",
    // An entrypoint whose init never settles would let the process end with
    // exit 0 and no verdict: when the event loop runs dry before the load
    // finished, that is a failed load too.
    "let settled = false;",
    "const fail = (err) => {",
    "  settled = true;",
    `  return ${dispatchOnLoadError};`,
    "};",
    // Every way to end without an answer is a deny. The adapter ends the
    // process itself once it has written one, so an event loop that runs dry
    // (an init or a rule whose promise never settles), an uncaught exception
    // and an unhandled rejection all mean nobody answered: exit 0 with an
    // empty stdout would be an allow, and exit 1 does not block either.
    `const noAnswer = (err) => ${noAnswer};`,
    'process.once("beforeExit", () => {',
    '  noAnswer(new Error(settled ? "the guard ended without an answer" : "the entrypoint never finished loading"));',
    "});",
    'process.on("uncaughtException", noAnswer);',
    'process.on("unhandledRejection", noAnswer);',
    // The same failure when something the init started (a timer, a socket)
    // keeps the event loop alive: without this the guard would hang.
    "setTimeout(() => {",
    `  if (!settled) fail(new Error("the entrypoint did not finish loading in ${String(LOAD_TIMEOUT_MS / MS_PER_S)} s"));`,
    `}, ${String(LOAD_TIMEOUT_MS)}).unref();`,
    "Promise.all([",
    ...entrypoints.map((e) => `  import(${JSON.stringify(e)}).then(load(${JSON.stringify(e)})),`),
    "]).then(",
    "  (lists) => {",
    "    settled = true;",
    "    const modules = lists.flat();",
    `    ${dispatch}`,
    "  },",
    // A failed load (import, async init, wrong export) is an internal error:
    // the dispatcher runs with no modules and the error, so onInternalError
    // (default deny) decides instead of the process exiting 1.
    // `throw undefined` must still count as a failure.
    '  (err) => fail(err ?? new Error("the entrypoint failed without an error")),',
    ");",
    "",
  ].join("\n");
}

const ADAPTER_WIRING: Readonly<Record<AdapterName, AdapterWiring>> = {
  shell: {
    entrypointBody: (entrypoints, profile) =>
      [
        "// Generated by hook-kit build — do not edit",
        `import { ${profile} as security } from "@questi0nm4rk/hook-kit";`,
        'import { runShell } from "@questi0nm4rk/hook-kit/wrapper/hk";',
        "",
        dynamicLoadAndDispatch(
          entrypoints,
          "runShell(modules, { security });",
          "runShell([], { security, startupError: err })",
          "runShell([], { security, startupError: err })",
        ),
      ].join("\n"),
  },
  "cc-tools": {
    entrypointBody: (entrypoints, profile) =>
      [
        "// Generated by hook-kit build — do not edit",
        `import { run, ${profile} as security } from "@questi0nm4rk/hook-kit";`,
        'import { claudeCodeAdapter } from "@questi0nm4rk/hook-kit/adapters/claude-code";',
        "",
        dynamicLoadAndDispatch(
          entrypoints,
          "run(modules, claudeCodeAdapter, { security });",
          "run([], claudeCodeAdapter, { security, startupError: err })",
          "claudeCodeAdapter.handleError(err)",
        ),
      ].join("\n"),
  },
};

export interface BundleOptions {
  /** Paths (relative or absolute) to the rule files, each default-exporting a
   *  `HookModule[]` or a function that returns one. Resolved relative to cwd.
   *  Their modules are joined in this order into one binary. */
  readonly entrypoints: readonly string[];
  /** Where the compiled binary lands. Resolved relative to cwd. */
  readonly out: string;
  /** Which build mode. Defaults to `shell`. */
  readonly adapter: AdapterName;
  /** The security profile the binary runs with. No default: the consumer
   *  chooses whether an uncertain command is denied or asked. */
  readonly security: SecurityProfileName;
  /** Optional `bun build --target=<value>` for cross-compilation
   *  (e.g. `bun-linux-arm64`, `bun-darwin-x64`). When omitted, bun
   *  builds for the host platform. Passed through verbatim — bun's own
   *  error surfaces if the value is unrecognized. */
  readonly target?: string;
}

/**
 * Generate the wrapper TS source the compiled binary starts from. The shape
 * differs per build mode: `shell` wires runShell() (no harness JSON),
 * `cc-tools` wires run() through the CC adapter for tool-call events.
 *
 * The user's entrypoint is loaded via dynamic `import()` so it may use
 * top-level await (BUG-003 in docs/BUGS.md).
 */
export function generateEntrypoint(opts: BundleOptions): string {
  return ADAPTER_WIRING[opts.adapter].entrypointBody(
    opts.entrypoints,
    SECURITY_PROFILES[opts.security],
  );
}

// ───────────────────────────── hooks.json ──────────────────────────────

export interface HooksJsonOptions {
  /** Absolute or `${CLAUDE_PLUGIN_ROOT}`-relative path to the binary. */
  readonly binaryPath: string;
  /** Per-hook timeout in seconds. */
  readonly timeout: number;
}

interface HookEntry {
  matcher: string;
  hooks: { type: "command"; command: string; timeout: number }[];
}

export interface HooksJson {
  hooks: Record<string, HookEntry[]>;
}

/**
 * Emit a CC hooks.json shape from the supplied modules. Each module produces
 * one entry per declared event. Disabled modules are skipped. Empty matchers
 * are preserved (the binary handles its own internal routing).
 */
export function generateHooksJson(
  modules: readonly HookModule[],
  opts: HooksJsonOptions,
): HooksJson {
  const hooks: Record<string, HookEntry[]> = {};
  for (const mod of modules) {
    if (mod.enabled === false) {
      continue;
    }
    const matcher = mod.matchers?.join("|") ?? "";
    for (const event of mod.events) {
      const list = hooks[event] ?? [];
      list.push({
        matcher,
        hooks: [
          {
            type: "command",
            command: opts.binaryPath,
            timeout: opts.timeout,
          },
        ],
      });
      hooks[event] = list;
    }
  }
  return { hooks };
}

// ─────────────────────────── runBuild() ────────────────────────────────

export interface BuildResult {
  /** Absolute path to the produced binary. */
  readonly binPath: string;
  /** stdout from the underlying bun build invocation. */
  readonly stdout: string;
  /** stderr from the underlying bun build invocation. */
  readonly stderr: string;
}

/**
 * Compile a hook-kit binary from a user entrypoint. Generates a thin wrapper
 * in a temp directory, runs `bun build --compile --bytecode`, and cleans up.
 * Throws on a non-zero exit from bun build (the caller decides how to surface).
 */
export async function runBuild(opts: BundleOptions): Promise<BuildResult> {
  const absEntries = opts.entrypoints.map((e) => (isAbsolute(e) ? e : resolve(process.cwd(), e)));
  const first = absEntries[0];
  if (first === undefined) {
    throw new BuildError("no entrypoint given", { stdout: "", stderr: "" });
  }
  const absOut = isAbsolute(opts.out) ? opts.out : resolve(process.cwd(), opts.out);

  // Place the wrapper beside the first entrypoint so bun's node_modules
  // resolution walks up into that package and finds hook-kit there.
  // A sibling tmpdir wouldn't see the user's deps.
  const pluginDir = dirname(first);
  const work = mkdtempSync(join(pluginDir, ".hook-kit-build-"));
  const wrapperPath = join(work, "entry.ts");
  try {
    writeFileSync(
      wrapperPath,
      generateEntrypoint({ ...opts, entrypoints: absEntries, out: absOut }),
      "utf8",
    );

    const cmd = ["bun", "build", wrapperPath, "--compile", "--bytecode", "--outfile", absOut];
    if (opts.target !== undefined && opts.target !== "") {
      cmd.push(`--target=${opts.target}`);
    }
    const proc = Bun.spawn(cmd, {
      cwd: pluginDir,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);

    if (exitCode !== 0) {
      throw new BuildError(`bun build exited with code ${String(exitCode)}`, { stdout, stderr });
    }
    return { binPath: absOut, stdout, stderr };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

export class BuildError extends Error {
  readonly stdout: string;
  readonly stderr: string;
  constructor(message: string, opts: { stdout: string; stderr: string }) {
    super(message);
    this.name = "BuildError";
    this.stdout = opts.stdout;
    this.stderr = opts.stderr;
  }
}
