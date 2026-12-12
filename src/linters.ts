// Linter plugins and recipe languages. No VS Code APIs here.
//
// just runs recipes in many languages, and each language gets its own linter
// extension. A linter extension declares itself in its package.json:
//
//   "contributes": {
//     "justLinters": [{
//       "id": "shellcheck",
//       "name": "ShellCheck",
//       "languages": ["sh", "bash", "dash", "ksh", "busybox"],
//       "diagnosticSources": ["shellcheck", "just-shellcheck"],
//       "commands": {
//         "status": "justShellcheck.status",
//         "install": "justShellcheck.install",
//         "lint": "justShellcheck.lint"
//       }
//     }]
//   }
//
// `status` returns a LinterStatus; `install` installs what is missing (asking
// the user, explaining the choices) and returns the LinterStatus afterwards;
// `lint` takes a document URI and lints it. Diagnostics are published as
// usual, with one of `diagnosticSources` as their source, and fixes are
// ordinary quick fixes (preferred when safe to apply without review).

export interface LinterStatus {
  /** ready: linting works; partial: some checks are missing; missing: not installed. */
  state: "ready" | "partial" | "missing";
  summary: string;
  version?: string;
  /** What `install` would do now, as a button label. */
  installLabel?: string;
}

export interface LinterPlugin {
  /** The extension that provides it. */
  extension: string;
  id: string;
  name: string;
  description?: string;
  /** Recipe languages it lints (normalized interpreter names, see `languageOf`). */
  languages: string[];
  diagnosticSources: string[];
  commands: { status?: string; install?: string; lint?: string };
}

const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");

/** The linter plugins an extension's package.json declares; malformed entries are skipped. */
export function linterPlugins(extension: string, packageJSON: unknown): LinterPlugin[] {
  const list = (packageJSON as { contributes?: { justLinters?: unknown } })?.contributes?.justLinters;
  if (!Array.isArray(list)) {
    return [];
  }
  const out: LinterPlugin[] = [];
  for (const e of list as Record<string, unknown>[]) {
    if (typeof e?.id !== "string" || typeof e.name !== "string" || !isStringArray(e.languages)) {
      continue;
    }
    const c = (e.commands ?? {}) as Record<string, unknown>;
    const cmd = (k: string) => (typeof c[k] === "string" ? (c[k] as string) : undefined);
    out.push({
      extension,
      id: e.id,
      name: e.name,
      description: typeof e.description === "string" ? e.description : undefined,
      languages: e.languages.map((l) => l.toLowerCase()),
      diagnosticSources: isStringArray(e.diagnosticSources) ? e.diagnosticSources : [],
      commands: { status: cmd("status"), install: cmd("install"), lint: cmd("lint") },
    });
  }
  return out;
}

/** The settings that decide which program runs a recipe. */
export interface InterpreterSettings {
  /** `set shell := [...]`: runs linewise recipes. */
  shell?: string[];
  /** `set windows-shell := [...]`: the same, on Windows. */
  windowsShell?: string[];
  /** `set script-interpreter := [...]`: runs `[script]` recipes without arguments. */
  scriptInterpreter?: string[];
}

function stringList(text: string): string[] | undefined {
  const items = text.match(/'[^']*'|"(?:[^"\\]|\\.)*"/g);
  return items?.map((i) => (i.startsWith("'") ? i.slice(1, -1) : i.slice(1, -1).replace(/\\(.)/g, "$1")));
}

/** The interpreter settings in justfile source. */
export function interpreterSettings(text: string): InterpreterSettings {
  const out: InterpreterSettings = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^set\s+(shell|windows-shell|script-interpreter)\s*:=\s*\[(.*)\]/.exec(line);
    if (!m) continue;
    const list = stringList(m[2]);
    if (!list?.length) continue;
    if (m[1] === "shell") out.shell = list;
    else if (m[1] === "windows-shell") out.windowsShell = list;
    else out.scriptInterpreter = list;
  }
  return out;
}

/**
 * A normalized language name for an interpreter: its file name without
 * directory, `.exe` or version (`/usr/bin/python3.12` -> `python`), with a few
 * aliases (`nodejs` -> `node`, `pwsh` -> `powershell`).
 */
export function normalizeInterpreter(program: string): string {
  let name = program.split(/[\\/]/).pop() ?? program;
  name = name.toLowerCase().replace(/\.exe$/, "");
  const aliases: Record<string, string> = {
    nodejs: "node",
    pwsh: "powershell",
    "powershell.exe": "powershell",
    pypy: "python",
    pypy3: "python",
    rscript: "r",
    nu: "nushell",
  };
  if (aliases[name]) return aliases[name];
  const base = name.replace(/[\d.]+$/, "");
  return aliases[base] ?? (base || name);
}

/** The program a shebang line runs: `#!/usr/bin/env -S python3 -u` -> `python3`. */
export function shebangProgram(line: string): string | undefined {
  const words = line.replace(/^#!\s*/, "").trim().split(/\s+/).filter(Boolean);
  if (!words.length) return undefined;
  if (/(^|[\\/])env$/.test(words[0])) {
    const rest = words.slice(1).filter((w) => !w.startsWith("-") && !/^\w+=/.test(w));
    return rest[0];
  }
  return words[0];
}

/**
 * The language of a recipe, given its block's lines (comments and attributes
 * above it, header, body) and the settings that apply: what just runs it with.
 */
export function languageOf(blockLines: string[], headerIndex: number, settings: InterpreterSettings, platform = "linux"): string {
  for (const l of blockLines.slice(0, headerIndex)) {
    const m = /^\[\s*(?:[^\]]*,\s*)?script\s*(\(([^)]*)\))?/.exec(l.trim());
    if (m) {
      const args = m[2] !== undefined ? stringList(m[2]) : undefined;
      return normalizeInterpreter(args?.[0] ?? settings.scriptInterpreter?.[0] ?? "sh");
    }
  }
  const body = blockLines.slice(headerIndex + 1).find((l) => l.trim() !== "");
  if (body && body.trim().startsWith("#!")) {
    const program = shebangProgram(body.trim());
    if (program) return normalizeInterpreter(program);
  }
  const shell = platform === "win32" && settings.windowsShell ? settings.windowsShell : settings.shell;
  return normalizeInterpreter(shell?.[0] ?? "sh");
}

/** The plugin that lints `language`, preferring one that works now. */
export function pluginFor(language: string, plugins: { plugin: LinterPlugin; status?: LinterStatus }[]) {
  const covering = plugins.filter((p) => p.plugin.languages.includes(language));
  const rank = (s?: LinterStatus) => (s?.state === "ready" ? 0 : s?.state === "partial" ? 1 : 2);
  return covering.sort((a, b) => rank(a.status) - rank(b.status))[0];
}

/** The top-level setting sections an extension contributes (`justShellcheck` for `justShellcheck.executablePath`). */
export function settingSections(packageJSON: unknown): string[] {
  const c = (packageJSON as { contributes?: { configuration?: unknown } })?.contributes?.configuration;
  const blocks = (Array.isArray(c) ? c : c ? [c] : []) as { properties?: Record<string, unknown> }[];
  return [...new Set(blocks.flatMap((b) => Object.keys(b?.properties ?? {}).map((k) => k.split(".")[0])))];
}
