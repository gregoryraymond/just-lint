// Where things are in justfile source text: recipe blocks (with the comments
// and attributes above them), modules and imports. `just --dump` says what a
// justfile means but not where; this says where. No VS Code APIs here.

export interface Block {
  name: string;
  /** First line of the block: its doc comment or first attribute (0-based). */
  start: number;
  /** The header line (`name params: deps`). */
  header: number;
  /** Last line of the header (headers can continue with `\`). */
  headerEnd: number;
  /** Last non-blank line of the body (or `headerEnd` for an empty recipe). */
  end: number;
  /** `@name`: lines are not echoed. */
  quiet: boolean;
}

export interface ModuleDecl {
  name: string;
  line: number;
  optional: boolean;
  /** The path given after the name, if any. */
  path?: string;
}

export interface ImportDecl {
  path: string;
  line: number;
  optional: boolean;
}

export interface Structure {
  recipes: Block[];
  modules: ModuleDecl[];
  imports: ImportDecl[];
}

const KEYWORDS = new Set(["alias", "export", "import", "mod", "set", "unexport"]);

function quoted(s: string): string | undefined {
  const m = /^(?:'([^']*)'|"((?:[^"\\]|\\.)*)")/.exec(s);
  return m ? (m[1] ?? m[2].replace(/\\(.)/g, "$1")) : undefined;
}

export function parseStructure(text: string): Structure {
  const lines = text.split(/\r?\n/);
  const recipes: Block[] = [];
  const modules: ModuleDecl[] = [];
  const imports: ImportDecl[] = [];
  /** First line of the comments/attributes directly above the current line. */
  let attached: number | undefined;
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.trim() === "") {
      attached = undefined;
      i++;
      continue;
    }
    if (/^\s/.test(line)) {
      // Indented text outside a recipe (continuations of expressions).
      i++;
      continue;
    }
    if (line.startsWith("#") || line.startsWith("[")) {
      attached ??= i;
      i++;
      continue;
    }
    const word = /^@?([A-Za-z_][A-Za-z0-9_-]*)/.exec(line);
    const rest = word ? line.slice(word[0].length) : "";
    if (word && !line.startsWith("@") && KEYWORDS.has(word[1]) && /^[\s?]/.test(rest) && !/^\s*:(?!=)/.test(rest)) {
      const after = rest.replace(/^\??\s*/, "");
      if (word[1] === "mod") {
        const m = /^([A-Za-z_][A-Za-z0-9_-]*)\s*(.*)$/.exec(after);
        if (m) {
          modules.push({ name: m[1], line: i, optional: rest.startsWith("?"), path: quoted(m[2].trim()) });
        }
      } else if (word[1] === "import") {
        const p = quoted(after);
        if (p !== undefined) {
          imports.push({ path: p, line: i, optional: rest.startsWith("?") });
        }
      }
      attached = undefined;
      i++;
      continue;
    }
    // A recipe header: `name ...:` where the colon is not `:=`.
    let headerEnd = i;
    while (lines[headerEnd].endsWith("\\") && headerEnd + 1 < lines.length) {
      headerEnd++;
    }
    const header = lines.slice(i, headerEnd + 1).join(" ");
    if (!word || !isRecipeHeader(header.slice(word[0].length))) {
      attached = undefined;
      i = headerEnd + 1;
      continue;
    }
    let end = headerEnd;
    let j = headerEnd + 1;
    while (j < lines.length && (lines[j].trim() === "" || /^\s/.test(lines[j]))) {
      if (lines[j].trim() !== "") {
        end = j;
      }
      j++;
    }
    recipes.push({ name: word[1], start: attached ?? i, header: i, headerEnd, end, quiet: line.startsWith("@") });
    attached = undefined;
    i = end + 1;
  }
  return { recipes, modules, imports };
}

/** Whether the text after a name is a recipe's parameters and colon (not `:=`). */
function isRecipeHeader(after: string): boolean {
  let quote: string | undefined;
  for (let k = 0; k < after.length; k++) {
    const c = after[k];
    if (quote) {
      if (c === "\\" && quote === '"') {
        k++;
      } else if (c === quote) {
        quote = undefined;
      }
    } else if (c === "'" || c === '"' || c === "`") {
      quote = c;
    } else if (c === "#") {
      return false;
    } else if (c === ":") {
      return after[k + 1] !== "=";
    }
  }
  return false;
}

/** The block that contains `line`, if any. */
export function blockAt(blocks: Block[], line: number): Block | undefined {
  return blocks.find((b) => line >= b.start && line <= b.end);
}
