import * as vscode from "vscode";
import { execFile } from "child_process";
import * as path from "path";
import {
  Answer,
  DumpParameter,
  Group,
  INSTALL_ARGS,
  Module,
  Recipe,
  allRecipes,
  imports,
  isOption,
  locate,
  parseDump,
  runArgs,
  signature,
  splitWords,
} from "./model";

const JUSTFILE_GLOB = "**/{justfile,Justfile,JUSTFILE,.justfile}";
const WATCH_GLOB = "**/{justfile,Justfile,JUSTFILE,.justfile,*.just}";
const DEPENDENCY = "gregoryraymond.just-shellcheck";

function config() {
  const c = vscode.workspace.getConfiguration("justLint");
  return {
    justPath: c.get<string>("justPath", "just") || "just",
    showPrivate: c.get<boolean>("showPrivate", false),
    promptToInstallLinter: c.get<boolean>("promptToInstallLinter", true),
  };
}

/** The linter executable, as the just-shellcheck extension is configured to find it. */
function linterPath(): string {
  return vscode.workspace.getConfiguration("justShellcheck").get<string>("executablePath", "just-shellcheck") || "just-shellcheck";
}

function run(cmd: string, args: string[], cwd?: string): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { cwd, maxBuffer: 64 * 1024 * 1024, timeout: 30_000 }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: stdout.toString(), stderr: stderr.toString() || (err ? err.message : "") });
    });
  });
}

async function available(cmd: string): Promise<boolean> {
  return (await run(cmd, ["--version"])).ok;
}

// ---- the tree ----------------------------------------------------------------

/** One root justfile and what `just --dump` said about it. */
interface Justfile {
  uri: vscode.Uri;
  module?: Module;
  error?: string;
}

type Node =
  | { kind: "linter" }
  | { kind: "file"; file: Justfile }
  | { kind: "error"; file: Justfile }
  | { kind: "module"; file: Justfile; module: Module }
  | { kind: "group"; file: Justfile; group: Group; module: Module }
  | { kind: "recipe"; file: Justfile; recipe: Recipe };

class RecipeTree implements vscode.TreeDataProvider<Node> {
  private readonly changed = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.changed.event;
  files: Justfile[] = [];
  linterMissing = false;

  async refresh(): Promise<void> {
    const cfg = config();
    if (!(await available(cfg.justPath))) {
      this.files = [];
      await vscode.commands.executeCommand("setContext", "justLint.state", "noJust");
      this.changed.fire(undefined);
      return;
    }
    const uris = (await vscode.workspace.findFiles(JUSTFILE_GLOB, "**/node_modules/**")).sort((a, b) =>
      a.fsPath.localeCompare(b.fsPath),
    );
    const files: Justfile[] = await Promise.all(
      uris.map(async (uri) => {
        const r = await run(cfg.justPath, ["--justfile", uri.fsPath, "--dump", "--dump-format", "json"], path.dirname(uri.fsPath));
        if (!r.ok) {
          return { uri, error: firstErrorLine(r.stderr) };
        }
        try {
          return { uri, module: parseDump(r.stdout, { showPrivate: cfg.showPrivate }) };
        } catch (e) {
          return { uri, error: `could not read \`just --dump\` output: ${e}` };
        }
      }),
    );
    // A justfile that is a module of another one is shown inside it.
    const moduleSources = new Set<string>();
    const collect = (m: Module) => m.modules.forEach((s) => (s.source && moduleSources.add(path.resolve(s.source)), collect(s)));
    files.forEach((f) => f.module && collect(f.module));
    this.files = files.filter((f) => !moduleSources.has(path.resolve(f.uri.fsPath)));
    await vscode.commands.executeCommand("setContext", "justLint.state", this.files.length ? "ready" : "noJustfile");
    this.changed.fire(undefined);
  }

  setLinterMissing(missing: boolean): void {
    this.linterMissing = missing;
    void vscode.commands.executeCommand("setContext", "justLint.linterMissing", missing);
    this.changed.fire(undefined);
  }

  getChildren(node?: Node): Node[] {
    if (!node) {
      const top: Node[] = this.linterMissing && this.files.length ? [{ kind: "linter" }] : [];
      if (this.files.length === 1) {
        return [...top, ...this.fileChildren(this.files[0])];
      }
      return [...top, ...this.files.map((file): Node => ({ kind: "file", file }))];
    }
    switch (node.kind) {
      case "file":
        return this.fileChildren(node.file);
      case "module":
        return moduleChildren(node.file, node.module);
      case "group":
        return node.group.recipes.map((recipe): Node => ({ kind: "recipe", file: node.file, recipe }));
      default:
        return [];
    }
  }

  private fileChildren(file: Justfile): Node[] {
    if (file.error !== undefined || !file.module) {
      return [{ kind: "error", file }];
    }
    return moduleChildren(file, file.module);
  }

  getTreeItem(node: Node): vscode.TreeItem {
    switch (node.kind) {
      case "linter": {
        const item = new vscode.TreeItem("Install shell linting (just-shellcheck)");
        item.iconPath = new vscode.ThemeIcon("cloud-download");
        item.tooltip = "just-shellcheck checks the shell code in your recipes. Installs it with `cargo install`.";
        item.command = { command: "justLint.installLinter", title: "Install" };
        return item;
      }
      case "file": {
        const rel = vscode.workspace.asRelativePath(node.file.uri);
        const item = new vscode.TreeItem(rel, vscode.TreeItemCollapsibleState.Expanded);
        item.iconPath = new vscode.ThemeIcon(node.file.error ? "warning" : "file");
        item.resourceUri = node.file.uri;
        item.contextValue = "justfile";
        item.command = { command: "vscode.open", title: "Open", arguments: [node.file.uri] };
        return item;
      }
      case "error": {
        const item = new vscode.TreeItem(node.file.error ?? "no recipes");
        item.iconPath = new vscode.ThemeIcon("error", new vscode.ThemeColor("errorForeground"));
        item.tooltip = node.file.error;
        item.command = { command: "vscode.open", title: "Open", arguments: [node.file.uri] };
        return item;
      }
      case "module": {
        const item = new vscode.TreeItem(node.module.name, vscode.TreeItemCollapsibleState.Collapsed);
        item.iconPath = new vscode.ThemeIcon("package");
        item.description = node.module.doc;
        item.contextValue = "module";
        return item;
      }
      case "group": {
        const item = new vscode.TreeItem(node.group.name ?? "Recipes", vscode.TreeItemCollapsibleState.Expanded);
        item.iconPath = new vscode.ThemeIcon(node.group.name ? "folder" : "list-unordered");
        item.description = `${node.group.recipes.length}`;
        return item;
      }
      case "recipe": {
        const r = node.recipe;
        const item = new vscode.TreeItem(r.name);
        const sig = signature(r.parameters);
        item.description = [sig, r.doc ? `# ${r.doc}` : ""].filter(Boolean).join("  ");
        item.iconPath = new vscode.ThemeIcon(r.isDefault ? "star-full" : r.private ? "lock" : "symbol-method");
        item.tooltip = recipeTooltip(r);
        item.contextValue = needsArguments(r) ? "recipe.args" : r.parameters.length ? "recipe.optionalArgs" : "recipe";
        item.command = { command: "justLint.open", title: "Go to Recipe", arguments: [node] };
        return item;
      }
    }
  }
}

function moduleChildren(file: Justfile, module: Module): Node[] {
  const groups = module.groups;
  const nodes: Node[] = [];
  // Without named groups there is no need for a "Recipes" level.
  if (groups.length === 1 && groups[0].name === undefined) {
    nodes.push(...groups[0].recipes.map((recipe): Node => ({ kind: "recipe", file, recipe })));
  } else {
    nodes.push(...groups.map((group): Node => ({ kind: "group", file, group, module })));
  }
  nodes.push(...module.modules.map((m): Node => ({ kind: "module", file, module: m })));
  return nodes;
}

function firstErrorLine(stderr: string): string {
  return (stderr.split(/\r?\n/).find((l) => l.trim()) ?? "just failed").replace(/^error:\s*/, "");
}

function recipeTooltip(r: Recipe): vscode.MarkdownString {
  const md = new vscode.MarkdownString();
  md.appendCodeblock(`${r.path.join(" ")} ${signature(r.parameters)}`.trim(), "just");
  if (r.doc) {
    md.appendMarkdown(`\n${r.doc}\n`);
  }
  const facts: string[] = [];
  if (r.isDefault) facts.push("default recipe");
  if (r.groups.length) facts.push(`groups: ${r.groups.join(", ")}`);
  if (r.aliases.length) facts.push(`aliases: ${r.aliases.join(", ")}`);
  if (r.dependencies.length) facts.push(`runs first: ${r.dependencies.join(", ")}`);
  if (r.private) facts.push("private");
  if (facts.length) {
    md.appendMarkdown(`\n${facts.join(" · ")}`);
  }
  return md;
}

/** Whether `just RECIPE` alone would fail for want of an argument. */
function needsArguments(r: Recipe): boolean {
  return r.parameters.some((p) => !isOption(p) && p.default === null && p.kind !== "star");
}

// ---- running recipes -----------------------------------------------------------

interface JustTaskDefinition extends vscode.TaskDefinition {
  type: "just";
  recipe: string;
  justfile?: string;
  args?: string[];
}

function makeTask(justfile: vscode.Uri, args: string[], label: string, scope?: vscode.WorkspaceFolder): vscode.Task {
  const definition: JustTaskDefinition = { type: "just", recipe: label, justfile: justfile.fsPath, args };
  const exec = new vscode.ShellExecution(config().justPath, ["--justfile", justfile.fsPath, ...args], {
    cwd: path.dirname(justfile.fsPath),
  });
  const task = new vscode.Task(definition, scope ?? vscode.TaskScope.Workspace, label, "just", exec);
  task.presentationOptions = { reveal: vscode.TaskRevealKind.Always, clear: true };
  return task;
}

async function askFor(p: DumpParameter, recipe: Recipe): Promise<Answer | null> {
  const title = `just ${recipe.path.join(" ")}: ${p.name}`;
  if (isOption(p) && p.value !== null && p.value !== undefined) {
    const flag = p.long ? `--${p.long}` : `-${p.short}`;
    const pick = await vscode.window.showQuickPick([`without ${flag}`, `with ${flag}`], { title, placeHolder: p.help ?? undefined });
    return pick === undefined ? null : pick.startsWith("with ");
  }
  const variadic = p.kind === "plus" || p.kind === "star";
  const prompt = [
    p.help ?? "",
    variadic ? "Several values, separated by spaces (quote values with spaces)." : "",
    p.default !== null ? `Leave empty for the default (${JSON.stringify(p.default)}).` : "",
    p.pattern ? `Must match: ${p.pattern}` : "",
  ]
    .filter(Boolean)
    .join(" ");
  const value = await vscode.window.showInputBox({
    title,
    prompt: prompt || undefined,
    placeHolder: p.default ?? (variadic ? "value ..." : p.name),
    validateInput: (v) => {
      if (v === "" && p.default === null && p.kind !== "star" && !isOption(p)) {
        return `\`${p.name}\` has no default`;
      }
      if (v !== "" && p.pattern && !variadic) {
        try {
          if (!new RegExp(`^(?:${p.pattern})$`).test(v)) {
            return `must match ${p.pattern}`;
          }
        } catch {
          // A pattern JavaScript cannot read: let just check it.
        }
      }
      return undefined;
    },
  });
  if (value === undefined) {
    return null;
  }
  if (value === "") {
    return isOption(p) ? "" : p.kind === "star" ? [] : undefined;
  }
  return variadic ? splitWords(value) : value;
}

async function runRecipe(file: Justfile, recipe: Recipe, prompt: boolean): Promise<void> {
  const answers: Answer[] = [];
  for (const p of recipe.parameters) {
    const required = !isOption(p) && p.default === null && p.kind !== "star";
    if (!prompt && !required) {
      answers.push(undefined);
      continue;
    }
    const a = await askFor(p, recipe);
    if (a === null) {
      return; // cancelled
    }
    answers.push(a);
  }
  const args = runArgs(recipe, answers);
  const folder = vscode.workspace.getWorkspaceFolder(file.uri);
  await vscode.tasks.executeTask(makeTask(file.uri, args, recipe.path.join("::"), folder));
}

class JustTasks implements vscode.TaskProvider {
  constructor(private readonly tree: RecipeTree) {}

  provideTasks(): vscode.Task[] {
    const out: vscode.Task[] = [];
    for (const f of this.tree.files) {
      if (!f.module) continue;
      const folder = vscode.workspace.getWorkspaceFolder(f.uri);
      for (const r of allRecipes(f.module)) {
        // Only recipes that run without arguments.
        if (!needsArguments(r)) {
          const label = this.tree.files.length > 1 ? `${vscode.workspace.asRelativePath(f.uri)}: ${r.path.join("::")}` : r.path.join("::");
          const task = makeTask(f.uri, r.path, label, folder);
          task.detail = r.doc;
          out.push(task);
        }
      }
    }
    return out;
  }

  resolveTask(task: vscode.Task): vscode.Task | undefined {
    const d = task.definition as JustTaskDefinition;
    if (!d.recipe) {
      return undefined;
    }
    const folder = typeof task.scope === "object" ? task.scope : vscode.workspace.workspaceFolders?.[0];
    const justfile = d.justfile
      ? vscode.Uri.file(path.isAbsolute(d.justfile) ? d.justfile : path.join(folder?.uri.fsPath ?? "", d.justfile))
      : vscode.Uri.file(path.join(folder?.uri.fsPath ?? "", "justfile"));
    const resolved = makeTask(justfile, d.args ?? d.recipe.split("::"), task.name, folder);
    resolved.definition = d;
    return resolved;
  }
}

// ---- going to a recipe -----------------------------------------------------------

async function openRecipe(file: Justfile, recipe: Recipe): Promise<void> {
  // The recipe is in its module's file or one of the files it imports.
  const start = recipe.source ? vscode.Uri.file(recipe.source) : file.uri;
  const seen = new Set<string>();
  const queue = [start];
  while (queue.length) {
    const uri = queue.shift()!;
    if (seen.has(uri.fsPath)) continue;
    seen.add(uri.fsPath);
    let text: string;
    try {
      text = new TextDecoder().decode(await vscode.workspace.fs.readFile(uri));
    } catch {
      continue;
    }
    const line = locate(text, recipe.name);
    if (line !== undefined) {
      const doc = await vscode.workspace.openTextDocument(uri);
      const pos = new vscode.Position(line, recipe.name.length + (doc.lineAt(line).text.startsWith("@") ? 1 : 0));
      await vscode.window.showTextDocument(doc, { selection: new vscode.Range(line, 0, line, pos.character) });
      return;
    }
    for (const i of imports(text)) {
      queue.push(vscode.Uri.file(path.resolve(path.dirname(uri.fsPath), i.replace(/^~(?=\/)/, process.env.HOME ?? "~"))));
    }
  }
  await vscode.window.showTextDocument(start);
}

// ---- installing the linter ----------------------------------------------------------

async function installLinter(tree: RecipeTree): Promise<void> {
  if (await available(linterPath())) {
    tree.setLinterMissing(false);
    void vscode.window.showInformationMessage("just-shellcheck is already installed.");
    return;
  }
  if (!(await available("cargo"))) {
    const open = "Open rustup.rs";
    const pick = await vscode.window.showErrorMessage(
      "Installing just-shellcheck needs Rust's `cargo`. Install Rust with rustup, then try again.",
      open,
    );
    if (pick === open) {
      void vscode.env.openExternal(vscode.Uri.parse("https://rustup.rs"));
    }
    return;
  }
  const task = new vscode.Task(
    { type: "just-lint-install" },
    vscode.TaskScope.Global,
    "Install just-shellcheck",
    "just-lint",
    new vscode.ProcessExecution("cargo", INSTALL_ARGS),
  );
  task.presentationOptions = { reveal: vscode.TaskRevealKind.Always };
  const execution = await vscode.tasks.executeTask(task);
  const done = vscode.tasks.onDidEndTaskProcess(async (e) => {
    if (e.execution !== execution) return;
    done.dispose();
    if (e.exitCode === 0 && (await available(linterPath()))) {
      tree.setLinterMissing(false);
      void vscode.window.showInformationMessage("just-shellcheck is installed: justfiles are linted when you open or edit them.");
    } else if (e.exitCode === 0) {
      void vscode.window.showWarningMessage(
        "just-shellcheck was installed, but VS Code cannot find it. Make sure cargo's bin directory (~/.cargo/bin) is on PATH, or set `justShellcheck.executablePath`, then restart VS Code.",
      );
    } else {
      void vscode.window.showErrorMessage("Installing just-shellcheck failed; the terminal shows why.");
    }
  });
}

async function checkLinter(context: vscode.ExtensionContext, tree: RecipeTree): Promise<void> {
  const missing = !(await available(linterPath()));
  tree.setLinterMissing(missing);
  const dismissed = "justLint.linterPromptDismissed";
  if (!missing || !tree.files.length || !config().promptToInstallLinter || context.globalState.get(dismissed)) {
    return;
  }
  const install = "Install";
  const never = "Don't Ask Again";
  const pick = await vscode.window.showInformationMessage(
    "Lint the shell code in your justfiles? just-shellcheck is not installed.",
    install,
    "Not Now",
    never,
  );
  if (pick === install) {
    await installLinter(tree);
  } else if (pick === never) {
    await context.globalState.update(dismissed, true);
  }
}

// ---- activation ---------------------------------------------------------------------

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const tree = new RecipeTree();
  const view = vscode.window.createTreeView("justLint.recipes", { treeDataProvider: tree, showCollapseAll: true });
  let timer: NodeJS.Timeout | undefined;
  const refreshSoon = () => {
    clearTimeout(timer);
    timer = setTimeout(() => void tree.refresh(), 300);
  };
  const watcher = vscode.workspace.createFileSystemWatcher(WATCH_GLOB);
  const asRecipe = (node: Node | undefined) => (node?.kind === "recipe" ? node : undefined);

  context.subscriptions.push(
    view,
    watcher,
    watcher.onDidChange(refreshSoon),
    watcher.onDidCreate(refreshSoon),
    watcher.onDidDelete(refreshSoon),
    vscode.workspace.onDidChangeWorkspaceFolders(refreshSoon),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("justLint")) refreshSoon();
      if (e.affectsConfiguration("justShellcheck.executablePath")) void checkLinter(context, tree);
    }),
    vscode.tasks.registerTaskProvider("just", new JustTasks(tree)),
    vscode.commands.registerCommand("justLint.refresh", () => tree.refresh()),
    vscode.commands.registerCommand("justLint.run", (node?: Node) => {
      const n = asRecipe(node);
      return n ? runRecipe(n.file, n.recipe, false) : pickAndRun(tree, false);
    }),
    vscode.commands.registerCommand("justLint.runWithArgs", (node?: Node) => {
      const n = asRecipe(node);
      return n ? runRecipe(n.file, n.recipe, true) : pickAndRun(tree, true);
    }),
    vscode.commands.registerCommand("justLint.open", (node?: Node) => {
      const n = asRecipe(node);
      return n && openRecipe(n.file, n.recipe);
    }),
    vscode.commands.registerCommand("justLint.installLinter", () => installLinter(tree)),
    vscode.commands.registerCommand("justLint.lintJustfile", async (node?: Node) => {
      if (node?.kind === "file") {
        await vscode.window.showTextDocument(node.file.uri);
      }
      if (vscode.extensions.getExtension(DEPENDENCY)) {
        await vscode.commands.executeCommand("justShellcheck.lint");
      }
    }),
  );
  await tree.refresh();
  void checkLinter(context, tree);
}

async function pickAndRun(tree: RecipeTree, prompt: boolean): Promise<void> {
  const items = tree.files.flatMap((file) =>
    file.module
      ? allRecipes(file.module).map((recipe) => ({
          label: recipe.path.join("::"),
          description: [signature(recipe.parameters), tree.files.length > 1 ? vscode.workspace.asRelativePath(file.uri) : ""]
            .filter(Boolean)
            .join("  "),
          detail: recipe.doc,
          file,
          recipe,
        }))
      : [],
  );
  if (!items.length) {
    void vscode.window.showInformationMessage("No justfile recipes found in this workspace.");
    return;
  }
  const pick = await vscode.window.showQuickPick(items, { title: "Run a just recipe", matchOnDescription: true, matchOnDetail: true });
  if (pick) {
    await runRecipe(pick.file, pick.recipe, prompt);
  }
}

export function deactivate(): void {}
