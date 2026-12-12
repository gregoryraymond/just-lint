// The recipe tree, built from `just --dump --dump-format json`. No VS Code
// APIs here, so it can be tested with plain Node.

/** A parameter as `just --dump --dump-format json` describes it. */
export interface DumpParameter {
  name: string;
  /** "singular", "plus" (`+args`) or "star" (`*args`). */
  kind: string;
  default: string | null;
  export?: boolean;
  /** `[arg(..., long=...)]` / `short=...`: an option, not a positional. */
  long?: string | null;
  short?: string | null;
  /** `[arg(..., value=...)]`: a flag that takes no value. */
  value?: string | null;
  flag?: boolean;
  help?: string | null;
  pattern?: string | null;
}

export type DumpAttribute = string | Record<string, unknown>;

export interface DumpRecipe {
  name: string;
  namepath?: string;
  doc: string | null;
  private: boolean;
  attributes: DumpAttribute[];
  parameters: DumpParameter[];
  dependencies: { recipe: string }[];
}

export interface DumpAlias {
  name: string;
  target: string;
  attributes?: DumpAttribute[];
}

export interface DumpModule {
  source?: string;
  doc?: string | null;
  module_path?: string;
  first?: string | null;
  recipes: Record<string, DumpRecipe>;
  aliases?: Record<string, DumpAlias>;
  modules?: Record<string, DumpModule>;
}

export interface Recipe {
  name: string;
  /** Words to pass to `just` to run it: `["tools", "lint"]` for `tools::lint`. */
  path: string[];
  doc?: string;
  groups: string[];
  private: boolean;
  parameters: DumpParameter[];
  dependencies: string[];
  aliases: string[];
  /** The recipe `just` runs with no arguments. */
  isDefault: boolean;
  /** The file that declares the module (the recipe may be in an import of it). */
  source?: string;
}

export interface Group {
  /** `undefined` for recipes without a `[group]`. */
  name?: string;
  recipes: Recipe[];
}

export interface Module {
  name: string;
  path: string[];
  doc?: string;
  source?: string;
  groups: Group[];
  modules: Module[];
}

export interface Options {
  showPrivate: boolean;
}

/** Group names in a recipe's attributes (`[group('dev')]`). */
export function groupsOf(attributes: DumpAttribute[]): string[] {
  const out: string[] = [];
  for (const a of attributes) {
    if (typeof a === "object" && a !== null && typeof a.group === "string") {
      out.push(a.group);
    }
  }
  return out.sort((a, b) => a.localeCompare(b));
}

function isPrivate(r: DumpRecipe): boolean {
  return r.private || r.name.startsWith("_") || r.attributes.includes("private");
}

/** Build the tree for one module (the root justfile is the module with path []). */
export function buildModule(dump: DumpModule, name: string, path: string[], options: Options): Module {
  const aliases = new Map<string, string[]>();
  for (const a of Object.values(dump.aliases ?? {})) {
    const list = aliases.get(a.target) ?? [];
    list.push(a.name);
    aliases.set(a.target, list);
  }
  const byGroup = new Map<string | undefined, Recipe[]>();
  for (const r of Object.values(dump.recipes)) {
    if (!options.showPrivate && isPrivate(r)) {
      continue;
    }
    const recipe: Recipe = {
      name: r.name,
      path: [...path, r.name],
      doc: r.doc ?? undefined,
      groups: groupsOf(r.attributes),
      private: isPrivate(r),
      parameters: r.parameters,
      dependencies: r.dependencies.map((d) => d.recipe),
      aliases: (aliases.get(r.name) ?? []).sort(),
      isDefault: dump.first === r.name,
      source: dump.source,
    };
    // A recipe in several groups is listed in each, like `just --list`.
    for (const g of recipe.groups.length ? recipe.groups : [undefined]) {
      const list = byGroup.get(g) ?? [];
      list.push(recipe);
      byGroup.set(g, list);
    }
  }
  const groups: Group[] = [...byGroup.entries()]
    .map(([g, recipes]) => ({ name: g, recipes: recipes.sort((a, b) => a.name.localeCompare(b.name)) }))
    // Recipes without a group first, then groups by name, as `just --list` does.
    .sort((a, b) => (a.name === undefined ? -1 : b.name === undefined ? 1 : a.name.localeCompare(b.name)));
  const modules = Object.entries(dump.modules ?? {})
    .map(([n, m]) => buildModule(m, n, [...path, n], options))
    .sort((a, b) => a.name.localeCompare(b.name));
  return { name, path, doc: dump.doc ?? undefined, source: dump.source, groups, modules };
}

export function parseDump(json: string, options: Options): Module {
  return buildModule(JSON.parse(json) as DumpModule, "", [], options);
}

/** Every recipe of a module tree, once each. */
export function allRecipes(m: Module): Recipe[] {
  const seen = new Set<string>();
  const out: Recipe[] = [];
  const walk = (m: Module) => {
    for (const g of m.groups) {
      for (const r of g.recipes) {
        const key = r.path.join("::");
        if (!seen.has(key)) {
          seen.add(key);
          out.push(r);
        }
      }
    }
    m.modules.forEach(walk);
  };
  walk(m);
  return out;
}

/** Whether a parameter is passed as `--long`/`-s` rather than by position. */
export function isOption(p: DumpParameter): boolean {
  return !!(p.long || p.short);
}

/** The parameter list as `just --list` shows it: `target="release" *flags`. */
export function signature(params: DumpParameter[]): string {
  return params
    .map((p) => {
      const sigil = p.kind === "plus" ? "+" : p.kind === "star" ? "*" : "";
      const dollar = p.export ? "$" : "";
      const option = p.long ? `--${p.long} ` : p.short ? `-${p.short} ` : "";
      const def = p.default === null || p.default === undefined ? "" : `=${JSON.stringify(p.default)}`;
      return `${option}${sigil}${dollar}${p.name}${def}`;
    })
    .join(" ");
}

/** What the user entered for one parameter; `undefined` means "use the default". */
export type Answer = string | string[] | boolean | undefined;

/**
 * The arguments after `just` for running `recipe` with `answers` (one per
 * parameter, in order). Positional parameters after one left to its default
 * cannot be given, so they fall back to their defaults too.
 */
export function runArgs(recipe: Recipe, answers: Answer[]): string[] {
  const options: string[] = [];
  const positional: string[] = [];
  let skipped = false;
  recipe.parameters.forEach((p, i) => {
    const a = answers[i];
    if (isOption(p)) {
      const name = p.long ? `--${p.long}` : `-${p.short}`;
      if (p.value !== null && p.value !== undefined) {
        // A flag: present or not.
        if (a === true) {
          options.push(name);
        }
      } else if (typeof a === "string" && a !== "") {
        options.push(name, a);
      }
      return;
    }
    if (a === undefined || skipped) {
      skipped = true;
      return;
    }
    if (Array.isArray(a)) {
      positional.push(...a);
    } else if (typeof a === "string") {
      positional.push(a);
    }
  });
  return [...recipe.path, ...options, ...positional];
}

/** Split what was typed for a variadic parameter into words, honouring quotes. */
export function splitWords(text: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: string | undefined;
  let any = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === quote) {
        quote = undefined;
      } else if (c === "\\" && quote === '"' && i + 1 < text.length) {
        cur += text[++i];
      } else {
        cur += c;
      }
    } else if (c === "'" || c === '"') {
      quote = c;
      any = true;
    } else if (c === "\\" && i + 1 < text.length) {
      cur += text[++i];
      any = true;
    } else if (/\s/.test(c)) {
      if (any) {
        out.push(cur);
      }
      cur = "";
      any = false;
    } else {
      cur += c;
      any = true;
    }
  }
  if (any) {
    out.push(cur);
  }
  return out;
}

/** Files imported by a justfile's source (`import 'x.just'`, `import? 'y'`), relative paths. */
export function imports(source: string): string[] {
  const out: string[] = [];
  for (const line of source.split(/\r?\n/)) {
    const m = /^import\??\s+(?:'([^']*)'|"((?:[^"\\]|\\.)*)")/.exec(line);
    if (m) {
      out.push(m[1] ?? m[2]);
    }
  }
  return out;
}

/** 0-based line of the header of recipe `name` in justfile source, if it is there. */
export function locate(source: string, name: string): number | undefined {
  const lines = source.split(/\r?\n/);
  const escaped = name.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&");
  // `name`, `@name`, then parameters or `:`; not `name :=` (an assignment).
  const header = new RegExp(`^@?${escaped}(?=[\\s:])(?!\\s*:=)`);
  for (let i = 0; i < lines.length; i++) {
    // Recipe bodies (and continuation lines) are indented, so never match.
    if (header.test(lines[i])) {
      return i;
    }
  }
  return undefined;
}

/** The command that installs just-shellcheck with cargo. */
export const INSTALL_ARGS = [
  "install",
  "--locked",
  "--git",
  "https://github.com/gregoryraymond/just-shellcheck",
  "just-shellcheck",
];
