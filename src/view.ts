// What the structured view shows, as plain data: built from the source
// structure, `just --dump` and the diagnostics. No VS Code APIs here.

import * as path from "path";
import { Module, Recipe, signature } from "./model";
import { Block, Structure, blockAt, parseStructure } from "./structure";
import { InterpreterSettings, LinterPlugin, LinterStatus, interpreterSettings, languageOf, pluginFor } from "./linters";

export type Severity = "error" | "warning" | "info" | "hint";

/** A diagnostic, as plain data (0-based lines and UTF-16 columns). */
export interface PlainDiag {
  id: string;
  line: number;
  col: number;
  endLine: number;
  endCol: number;
  severity: Severity;
  code: string;
  message: string;
  source?: string;
}

/** A quick fix the extension can apply. */
export interface ActionView {
  id: string;
  title: string;
  /** A safe fix (applied by the recipe's Fix button). */
  preferred: boolean;
}

/** A justfile, imported file or module file the view needs. */
export interface FileInfo {
  /** Absolute path. */
  path: string;
  text: string;
  diagnostics: PlainDiag[];
}

export interface DiagView {
  id: string;
  severity: Severity;
  code: string;
  message: string;
  help?: string;
  /** Columns on this line to underline, when the diagnostic is on one line. */
  startCol?: number;
  endCol?: number;
  actions: ActionView[];
}

export interface LineView {
  /** 0-based line number. */
  n: number;
  text: string;
  diags: DiagView[];
}

export type Status = "ok" | "warning" | "error" | "unknown";

export interface Counts {
  errors: number;
  warnings: number;
  infos: number;
}

export interface RecipeView {
  /** Stable across renders, to keep panels open. */
  key: string;
  name: string;
  /** Words after `just` to run it. */
  path: string[];
  signature: string;
  doc?: string;
  groups: string[];
  aliases: string[];
  dependencies: string[];
  isDefault: boolean;
  private: boolean;
  file: string;
  /** The header line, to go to. */
  line: number;
  status: Status;
  counts: Counts;
  /** Diagnostics with a safe fix. */
  fixable: number;
  lines: LineView[];
  /** Whether `just --dump` knows the recipe (false: shown from the source only). */
  known: boolean;
  /** What runs it (`bash`, `python`, ...). */
  language: string;
  /** The linter plugin for its language, if one is installed. */
  linter?: string;
  /** Whether that linter works now, so a clean recipe really is clean. */
  linted: boolean;
}

export interface SectionView {
  key: string;
  kind: "module" | "import";
  title: string;
  /** Path shown next to the title, relative to the justfile. */
  subtitle: string;
  doc?: string;
  /** File to open; undefined when it was not found. */
  file?: string;
  /** Where the file would be, when it was not found (for "Create file"). */
  missing?: string;
  status: Status;
  counts: Counts;
  recipes: RecipeView[];
  sections: SectionView[];
  /** Words after `just` for the module's recipes (`["tools"]`). */
  path: string[];
}

/** An installed linter plugin, as the header shows it. */
export interface PluginView {
  id: string;
  extension: string;
  name: string;
  languages: string[];
  state: LinterStatus["state"] | "unknown";
  summary: string;
  installLabel?: string;
  /** Whether a recipe in this view is in one of its languages. */
  used: boolean;
}

export interface ViewModel {
  file: string;
  title: string;
  /** The comment at the top of the justfile, when it is not a recipe's or module's doc. */
  doc?: string;
  /** The recipe `just` with no arguments runs. */
  defaultRecipe?: { key: string; name: string };
  /** `just --dump` failed: its first error line. */
  error?: string;
  /** The document has unsaved changes, so names, docs and parameters may lag. */
  dirty: boolean;
  plugins: PluginView[];
  /** Languages of recipes here that no installed plugin lints. */
  uncovered: string[];
  status: Status;
  counts: Counts;
  fixable: number;
  /** Diagnostics outside any recipe (settings, assignments, ...). */
  topLevel: LineView[];
  /** The whole root file, every line with its diagnostics (the raw mode). */
  raw: LineView[];
  /** The root file's recipes by header line, for the raw mode's gutter. */
  headers: { line: number; key: string; name: string; status: Status; counts: Counts }[];
  recipes: RecipeView[];
  sections: SectionView[];
}

/**
 * The comment block at the top of a justfile (after a `#!` line and blank
 * lines), as the file's description. A block directly above a line is that
 * line's doc (a recipe's or a module's) instead, so it needs a blank line or
 * the end of the file after it. Comment lines that are directives (for
 * just-shellcheck, ShellCheck or an editor) are left out; an empty comment
 * line starts a new paragraph.
 */
export function fileDoc(lines: string[]): string | undefined {
  let i = lines[0]?.startsWith("#!") ? 1 : 0;
  while (i < lines.length && lines[i].trim() === "") i++;
  const paragraphs: string[][] = [[]];
  for (; i < lines.length && /^\s*#/.test(lines[i]); i++) {
    const line = lines[i].trim().replace(/^#+\s?/, "").trim();
    if (/^(just-shellcheck|shellcheck)\b|^(vim?|ex):|^-\*-/i.test(line)) continue;
    if (line) paragraphs[paragraphs.length - 1].push(line);
    else paragraphs.push([]);
  }
  if (i < lines.length && lines[i].trim() !== "") return undefined;
  const doc = paragraphs
    .map((p) => p.join(" "))
    .filter((p) => p)
    .join("\n");
  return doc || undefined;
}

/** Where `mod name` (with an optional path) can be, as just looks for it. */
export function moduleCandidates(dir: string, name: string, given?: string): string[] {
  if (given) {
    const p = path.resolve(dir, given);
    return [p, path.join(p, "mod.just"), path.join(p, "justfile"), path.join(p, ".justfile")];
  }
  return [
    path.join(dir, `${name}.just`),
    path.join(dir, name, "mod.just"),
    path.join(dir, name, "justfile"),
    path.join(dir, name, ".justfile"),
  ];
}

export function importPath(fromFile: string, p: string, home?: string): string {
  const expanded = home && /^~(?=[/\\])/.test(p) ? home + p.slice(1) : p;
  return path.resolve(path.dirname(fromFile), expanded);
}

/** Every file a view of `root` reads, given what was loaded so far. */
export function filesNeeded(root: FileInfo, dump: Module | undefined, loaded: (p: string) => FileInfo | undefined, home?: string): string[] {
  const out = new Set<string>();
  const visit = (file: FileInfo, mod: Module | undefined, depth: number) => {
    if (depth > 8) return;
    const s = parseStructure(file.text);
    for (const i of s.imports) {
      const p = importPath(file.path, i.path, home);
      out.add(p);
      const f = loaded(p);
      if (f) visit(f, mod, depth + 1);
    }
    for (const decl of s.modules) {
      const sub = mod?.modules.find((x) => x.name === decl.name);
      const m = { name: decl.name, src: sub?.source, sub };
      const candidates = m.src ? [m.src] : moduleCandidates(path.dirname(file.path), m.name, decl.path);
      candidates.forEach((c) => out.add(c));
      const f = candidates.map(loaded).find(Boolean);
      if (f) visit(f, m.sub, depth + 1);
    }
  };
  visit(root, dump, 0);
  return [...out];
}

const RANK: Record<Severity, number> = { error: 3, warning: 2, info: 1, hint: 0 };

function count(diags: PlainDiag[]): Counts {
  return {
    errors: diags.filter((d) => d.severity === "error").length,
    warnings: diags.filter((d) => d.severity === "warning").length,
    infos: diags.filter((d) => d.severity === "info" || d.severity === "hint").length,
  };
}

function addCounts(a: Counts, b: Counts): Counts {
  return { errors: a.errors + b.errors, warnings: a.warnings + b.warnings, infos: a.infos + b.infos };
}

function statusOf(c: Counts, linted: boolean): Status {
  return c.errors ? "error" : c.warnings ? "warning" : linted ? "ok" : "unknown";
}

/** The message and help of a diagnostic ("message\nhelp: ..."). */
function splitHelp(message: string): { message: string; help?: string } {
  const i = message.indexOf("\nhelp: ");
  return i < 0 ? { message } : { message: message.slice(0, i), help: message.slice(i + 7) };
}

function diagView(d: PlainDiag, line: number, actions: (id: string) => ActionView[]): DiagView {
  const { message, help } = splitHelp(d.message);
  const oneLine = d.line === d.endLine && d.line === line;
  return {
    id: d.id,
    severity: d.severity,
    code: d.code,
    message,
    help,
    startCol: oneLine ? d.col : undefined,
    endCol: oneLine ? d.endCol : undefined,
    actions: actions(d.id),
  };
}

/** Lines `from..to` of `text`, with the diagnostics that start on each. */
function lineViews(text: string[], from: number, to: number, diags: PlainDiag[], actions: (id: string) => ActionView[]): LineView[] {
  const out: LineView[] = [];
  for (let n = from; n <= to && n < text.length; n++) {
    const here = diags
      .filter((d) => d.line === n)
      .sort((a, b) => RANK[b.severity] - RANK[a.severity] || a.col - b.col)
      .map((d) => diagView(d, n, actions));
    out.push({ n, text: text[n], diags: here });
  }
  return out;
}

export interface BuildInput {
  root: FileInfo;
  /** The root module from `just --dump` (all recipes, private included). */
  dump?: Module;
  error?: string;
  dirty: boolean;
  plugins: { plugin: LinterPlugin; status?: LinterStatus }[];
  platform?: string;
  /** A file loaded for the view, by absolute path. */
  file: (p: string) => FileInfo | undefined;
  actions: (diagId: string) => ActionView[];
  home?: string;
}

interface Scope {
  recipes: RecipeView[];
  sections: SectionView[];
  counts: Counts;
  fixable: number;
  topLevel: LineView[];
}

export function buildView(input: BuildInput): ViewModel {
  const languages = new Set<string>();
  const rootDir = path.dirname(input.root.path);
  const seen = new Set<string>();

  const recipeView = (
    file: FileInfo,
    lines: string[],
    block: Block,
    dumped: Recipe | undefined,
    modPath: string[],
    settings: InterpreterSettings,
  ): RecipeView => {
    const diags = file.diagnostics.filter((d) => d.line >= block.start && d.line <= block.end);
    const language = languageOf(lines.slice(block.start, block.end + 1), block.header - block.start, settings, input.platform);
    languages.add(language);
    const plugin = pluginFor(language, input.plugins);
    const linted = plugin?.status?.state === "ready" || plugin?.status?.state === "partial";
    const counts = count(diags);
    const views = lineViews(lines, block.start, block.end, diags, input.actions);
    const fixable = diags.filter((d) => input.actions(d.id).some((a) => a.preferred)).length;
    return {
      key: `${file.path}#${block.name}`,
      name: block.name,
      path: dumped?.path ?? [...modPath, block.name],
      signature: dumped ? signature(dumped.parameters) : lines.slice(block.header, block.headerEnd + 1).join(" ").replace(/^@?[\w-]+\s*/, "").replace(/:.*$/, "").trim(),
      doc: dumped?.doc,
      groups: dumped?.groups ?? [],
      aliases: dumped?.aliases ?? [],
      dependencies: dumped?.dependencies ?? [],
      isDefault: dumped?.isDefault ?? false,
      private: dumped?.private ?? (block.name.startsWith("_") || lines.slice(block.start, block.header).some((l) => /^\[.*\bprivate\b/.test(l))),
      file: file.path,
      line: block.header,
      status: statusOf(counts, linted),
      counts,
      fixable,
      lines: views,
      known: !!dumped,
      language,
      linter: plugin?.plugin.name,
      linted,
    };
  };

  /** Recipes, imports and modules of one file (and of the module it belongs to). */
  const scope = (file: FileInfo, mod: Module | undefined, modPath: string[], depth: number, inherited?: InterpreterSettings): Scope => {
    seen.add(file.path);
    const lines = file.text.split(/\r?\n/);
    const s: Structure = parseStructure(file.text);
    // Imports share their justfile's settings; modules have their own.
    const settings = { ...inherited, ...interpreterSettings(file.text) };
    const byName = new Map<string, Recipe>();
    for (const g of mod?.groups ?? []) for (const r of g.recipes) byName.set(r.name, r);
    const recipes = s.recipes.map((b) => recipeView(file, lines, b, byName.get(b.name), modPath, settings));
    let counts = recipes.reduce((c, r) => addCounts(c, r.counts), count([]));
    let fixable = recipes.reduce((n, r) => n + r.fixable, 0);
    const outside = file.diagnostics.filter((d) => !blockAt(s.recipes, d.line));
    counts = addCounts(counts, count(outside));
    const topLevel: LineView[] = [];
    for (const n of [...new Set(outside.map((d) => d.line))].sort((a, b) => a - b)) {
      topLevel.push(...lineViews(lines, n, n, outside, input.actions));
    }
    const sections: SectionView[] = [];
    if (depth < 8) {
      for (const i of s.imports) {
        const p = importPath(file.path, i.path, input.home);
        const f = input.file(p);
        const inner = f && !seen.has(p) ? scope(f, mod, modPath, depth + 1, settings) : undefined;
        sections.push(section("import", `${file.path}>import:${i.path}`, i.path, p, f?.path, undefined, inner, modPath));
        if (inner) {
          counts = addCounts(counts, inner.counts);
          fixable += inner.fixable;
        }
      }
      // Modules belong to the file whose `mod` line declares them (a module
      // declared in an import is listed under that import).
      const mods = s.modules.map((d) => {
        const m = mod?.modules.find((x) => x.name === d.name);
        return { name: d.name, sub: m, src: m?.source, doc: m?.doc };
      });
      for (const m of mods) {
        const decl = s.modules.find((d) => d.name === m.name);
        const candidates = m.src ? [m.src] : moduleCandidates(path.dirname(file.path), m.name, decl?.path);
        const f = candidates.map(input.file).find(Boolean);
        const p = [...modPath, m.name];
        const inner = f && !seen.has(f.path) ? scope(f, m.sub, p, depth + 1) : undefined;
        sections.push(section("module", `${file.path}>mod:${m.name}`, m.name, f?.path ?? candidates[0], f?.path, m.doc, inner, p));
        if (inner) {
          counts = addCounts(counts, inner.counts);
          fixable += inner.fixable;
        }
      }
    }
    return { recipes, sections, counts, fixable, topLevel };
  };

  const section = (
    kind: "module" | "import",
    key: string,
    title: string,
    shownPath: string,
    file: string | undefined,
    doc: string | undefined,
    inner: Scope | undefined,
    modPath: string[],
  ): SectionView => {
    const counts = inner?.counts ?? count([]);
    // A module's or import's top-level diagnostics count, and show on its recipes' file.
    return {
      key,
      kind,
      title,
      subtitle: path.relative(rootDir, shownPath) || path.basename(shownPath),
      doc,
      file,
      missing: file ? undefined : shownPath,
      status: file ? statusOf(counts, (inner?.recipes ?? []).every((r) => r.linted)) : "unknown",
      counts,
      recipes: inner?.recipes ?? [],
      sections: inner?.sections ?? [],
      path: modPath,
    };
  };

  const root = scope(input.root, input.dump, [], 0);
  const rootLines = input.root.text.split(/\r?\n/);
  const all = (sc: { recipes: RecipeView[]; sections: SectionView[] }): RecipeView[] => [
    ...sc.recipes,
    ...sc.sections.flatMap((x) => all(x)),
  ];
  const everyRecipe = all(root);
  const plugins: PluginView[] = input.plugins.map(({ plugin, status }) => ({
    id: plugin.id,
    extension: plugin.extension,
    name: plugin.name,
    languages: plugin.languages,
    state: status?.state ?? "unknown",
    summary: status?.summary ?? "checking...",
    installLabel: status?.installLabel,
    used: plugin.languages.some((l) => languages.has(l)),
  }));
  const uncovered = [...languages].filter((l) => !input.plugins.some((p) => p.plugin.languages.includes(l))).sort();
  const def = everyRecipe.find((r) => r.isDefault && r.path.length === 1);
  return {
    file: input.root.path,
    title: path.basename(input.root.path),
    doc: fileDoc(rootLines),
    defaultRecipe: def && { key: def.key, name: def.name },
    error: input.error,
    dirty: input.dirty,
    plugins,
    uncovered,
    status: statusOf(root.counts, everyRecipe.length > 0 && everyRecipe.every((r) => r.linted)),
    counts: root.counts,
    fixable: root.fixable,
    topLevel: root.topLevel,
    raw: lineViews(rootLines, 0, rootLines.length - 1, input.root.diagnostics, input.actions),
    headers: root.recipes.map((r) => ({ line: r.line, key: r.key, name: r.name, status: r.status, counts: r.counts })),
    recipes: root.recipes,
    sections: root.sections,
  };
}

/**
 * Whether a quick fix titled `title`, found for a diagnostic with code `code`,
 * is that diagnostic's, when the provider did not say. Titles that name a code
 * (`Fix: apply the fix for SC2086`, `Disable JS003 for this line`) name their
 * diagnostic's; `nearCodes` are the codes of the diagnostics the provider saw.
 */
export function actionMatchesCode(title: string, code: string, nearCodes: string[]): boolean {
  const token = (c: string) => c.split(/\s+/)[0];
  const mentions = (c: string) => token(c) !== "" && new RegExp(`(^|[^\\w])${token(c).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^\\w])`).test(title);
  if (mentions(code)) return true;
  // It names another diagnostic's code: it is that one's.
  return !nearCodes.some((c) => token(c) !== token(code) && mentions(c));
}
