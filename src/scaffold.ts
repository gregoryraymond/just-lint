// The text for new recipes and modules, and where it goes in a justfile.
// No VS Code APIs here.

import { parseStructure } from "./structure";

/** Recipe and module names just accepts. */
const NAME = /^[A-Za-z_][A-Za-z0-9_-]*$/;

const RESERVED = new Set(["alias", "export", "import", "mod", "set", "unexport", "if", "else", "true", "false"]);

/** Why `name` cannot be a new recipe (or module) in `text`, or undefined if it can. */
export function nameProblem(name: string, text: string, kind: "recipe" | "module"): string | undefined {
  if (!name) return "Give it a name";
  if (!NAME.test(name)) return "Use letters, digits, `-` and `_`, starting with a letter or `_`";
  if (RESERVED.has(name)) return `\`${name}\` is a just keyword`;
  const s = parseStructure(text);
  if (kind === "recipe" && s.recipes.some((r) => r.name === name)) return `There is already a recipe called \`${name}\` here`;
  if (kind === "module" && s.modules.some((m) => m.name === name)) return `There is already a module called \`${name}\` here`;
  const alias = text.split(/\r?\n/).some((l) => new RegExp(`^alias\\s+${name}\\s*:=`).test(l));
  if (kind === "recipe" && alias) return `\`${name}\` is already an alias here`;
  return undefined;
}

/** An insertion: put `insert` at (line, col), 0-based. */
export interface Insertion {
  line: number;
  col: number;
  insert: string;
}

export interface NewRecipe {
  name: string;
  /** As typed after the name: `target="release" *flags`. */
  params?: string;
  doc?: string;
  group?: string;
}

function lineCount(text: string): string[] {
  return text.split(/\r?\n/);
}

function quote(s: string): string {
  return s.includes("'") ? `"${s.replace(/["\\]/g, "\\$&")}"` : `'${s}'`;
}

/**
 * A recipe appended to `text`, after a blank line. `bodyLine` is the line of
 * its body (where the cursor goes) once inserted.
 */
export function recipeInsertion(text: string, r: NewRecipe): Insertion & { bodyLine: number; headerLine: number } {
  const lines = lineCount(text);
  const lastLine = lines.length - 1;
  const lastCol = lines[lastLine].length;
  // Separate it from what is above by one blank line.
  const lead = text.trim() === "" ? "" : text.endsWith("\n\n") || text.endsWith("\r\n\r\n") ? "" : /\r?\n$/.test(text) ? "\n" : "\n\n";
  const above = [r.doc?.trim() ? `# ${r.doc.trim()}` : "", r.group?.trim() ? `[group(${quote(r.group.trim())})]` : ""].filter(Boolean);
  const header = `${r.name}${r.params?.trim() ? ` ${r.params.trim()}` : ""}:`;
  const body = `    @echo ${quote(`TODO: ${r.name}`)}`;
  const insert = `${lead}${[...above, header, body].join("\n")}\n`;
  // Lines before the recipe's first line, once inserted.
  const start = text.trim() === "" ? lastLine : lastLine + (lead.match(/\n/g)?.length ?? 0);
  const headerLine = start + above.length;
  return { line: lastLine, col: lastCol, insert, headerLine, bodyLine: headerLine + 1 };
}

/**
 * A `mod name` line: after the file's last `mod` or `import` line, or at the
 * top (after a `#!` line) when it has none. `modLine` is where it ends up.
 */
export function moduleInsertion(text: string, name: string, doc?: string): Insertion & { modLine: number } {
  const lines = lineCount(text);
  const s = parseStructure(text);
  const decl = [doc?.trim() ? `# ${doc.trim()}` : "", `mod ${name}`].filter(Boolean);
  const last = Math.max(-1, ...s.modules.map((m) => m.line), ...s.imports.map((i) => i.line));
  if (last >= 0) {
    // On the line after the last declaration.
    const insert = `${decl.join("\n")}\n`;
    if (last + 1 < lines.length) return { line: last + 1, col: 0, insert, modLine: last + 1 + decl.length - 1 };
    return { line: last, col: lines[last].length, insert: `\n${decl.join("\n")}`, modLine: last + decl.length };
  }
  // No declarations yet: at the top, after a `#!` line, with a blank line
  // before whatever follows.
  const top = lines[0]?.startsWith("#!") ? 1 : 0;
  if (top >= lines.length) {
    return { line: 0, col: lines[0].length, insert: `\n${decl.join("\n")}\n`, modLine: decl.length };
  }
  const gap = lines[top].trim() === "" ? "" : "\n";
  return { line: top, col: 0, insert: `${decl.join("\n")}\n${gap}`, modLine: top + decl.length - 1 };
}

/** What a new module file starts with. */
export function moduleStarter(name: string): string {
  return `# Recipes of the \`${name}\` module: run them with \`just ${name} <recipe>\`.\n\nhello:\n    @echo ${quote(`Hello from ${name}`)}\n`;
}

/** What a new imported file starts with. */
export function importStarter(): string {
  return "# Recipes and settings imported into the justfile.\n";
}

/** Where `mod name` can be written for a new module: just finds both. */
export function moduleFileChoices(name: string): { label: string; relative: string; detail: string }[] {
  return [
    { label: `${name}.just`, relative: `${name}.just`, detail: "One file next to this justfile" },
    { label: `${name}/mod.just`, relative: `${name}/mod.just`, detail: "A folder, for a module with its own files" },
  ];
}
