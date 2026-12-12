import * as vscode from "vscode";
import * as path from "path";
import { Group, Module, Recipe, allRecipes, imports, locate, signature } from "./model";
import { available, config, dump, makeTask, needsArguments, runRecipe, showRaw, JustTaskDefinition } from "./common";
import { PluginState, Plugins } from "./plugins";
import { StructuredEditor, VIEW_TYPE } from "./structured";

const JUSTFILE_GLOB = "**/{justfile,Justfile,JUSTFILE,.justfile}";
const WATCH_GLOB = "**/{justfile,Justfile,JUSTFILE,.justfile,*.just}";

// ---- the Recipes view ------------------------------------------------------------

/** One root justfile and what `just --dump` said about it. */
interface Justfile {
  uri: vscode.Uri;
  module?: Module;
  error?: string;
}

type Node =
  | { kind: "plugin"; state: PluginState }
  | { kind: "file"; file: Justfile }
  | { kind: "error"; file: Justfile }
  | { kind: "module"; file: Justfile; module: Module }
  | { kind: "group"; file: Justfile; group: Group; module: Module }
  | { kind: "recipe"; file: Justfile; recipe: Recipe };

class RecipeTree implements vscode.TreeDataProvider<Node> {
  private readonly changed = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.changed.event;
  files: Justfile[] = [];

  constructor(private readonly plugins: Plugins) {
    plugins.onDidChange(() => this.changed.fire(undefined));
  }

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
    const files: Justfile[] = await Promise.all(uris.map(async (uri) => ({ uri, ...(await dump(uri.fsPath, cfg.showPrivate)) })));
    // A justfile that is a module of another one is shown inside it.
    const moduleSources = new Set<string>();
    const collect = (m: Module) => m.modules.forEach((s) => (s.source && moduleSources.add(path.resolve(s.source)), collect(s)));
    files.forEach((f) => f.module && collect(f.module));
    this.files = files.filter((f) => !moduleSources.has(path.resolve(f.uri.fsPath)));
    await vscode.commands.executeCommand("setContext", "justLint.state", this.files.length ? "ready" : "noJustfile");
    this.changed.fire(undefined);
  }

  getChildren(node?: Node): Node[] {
    if (!node) {
      // Linter plugins that need something installed come first.
      const top: Node[] = this.files.length
        ? this.plugins.all.filter((s) => s.status && s.status.state !== "ready").map((state): Node => ({ kind: "plugin", state }))
        : [];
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
      case "plugin": {
        const { plugin, status } = node.state;
        const item = new vscode.TreeItem(status?.installLabel ?? `Set up ${plugin.name}`);
        item.description = status?.summary;
        item.iconPath = new vscode.ThemeIcon(status?.state === "partial" ? "warning" : "cloud-download");
        item.tooltip = `${plugin.name} lints ${plugin.languages.join(", ")} recipes. ${status?.summary ?? ""}`;
        item.command = { command: "justLint.installLinter", title: "Install", arguments: [plugin.extension, plugin.id] };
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

// ---- tasks ------------------------------------------------------------------------------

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

// ---- going to a recipe ---------------------------------------------------------------

/** Open the raw text of the file a recipe is in, at its header. */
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
      await showRaw(uri, line);
      return;
    }
    for (const i of imports(text)) {
      queue.push(vscode.Uri.file(path.resolve(path.dirname(uri.fsPath), i.replace(/^~(?=\/)/, process.env.HOME ?? "~"))));
    }
  }
  await showRaw(start);
}

// ---- linter plugins -------------------------------------------------------------------

async function installPlugin(plugins: Plugins, extension?: string, id?: string): Promise<void> {
  let target = extension && id ? plugins.find(extension, id) : undefined;
  if (!target) {
    const needing = plugins.all.filter((s) => s.status?.state !== "ready");
    if (!plugins.all.length) {
      void vscode.window.showInformationMessage("No just linter plugins are installed.");
      return;
    }
    if (!needing.length) {
      void vscode.window.showInformationMessage("Every just linter plugin is set up.");
      return;
    }
    target =
      needing.length === 1
        ? needing[0]
        : (
            await vscode.window.showQuickPick(
              needing.map((s) => ({ label: s.status?.installLabel ?? s.plugin.name, description: s.plugin.name, detail: s.status?.summary, s })),
              { title: "Set up a just linter" },
            )
          )?.s;
  }
  if (target) {
    await plugins.install(target);
  }
}

/** Once per plugin: offer to set up a linter that is not ready, when the workspace has justfiles. */
async function offerSetup(context: vscode.ExtensionContext, plugins: Plugins, tree: RecipeTree): Promise<void> {
  if (!tree.files.length || !config().promptToInstallLinter) {
    return;
  }
  for (const s of plugins.all) {
    const key = `justLint.setupDismissed.${s.plugin.extension}.${s.plugin.id}`;
    if (!s.status || s.status.state === "ready" || context.globalState.get(key)) {
      continue;
    }
    const install = s.status.installLabel ?? "Set Up";
    const never = "Don't Ask Again";
    const pick = await vscode.window.showInformationMessage(
      `${s.plugin.name} lints the ${s.plugin.languages.slice(0, 3).join("/")} recipes in your justfiles: ${s.status.summary}.`,
      install,
      "Not Now",
      never,
    );
    if (pick === install) {
      await plugins.install(s);
    } else if (pick === never) {
      await context.globalState.update(key, true);
    }
  }
}

// ---- activation -------------------------------------------------------------------------

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const log = vscode.window.createOutputChannel("just-lint", { log: true });
  const plugins = new Plugins(log);
  const tree = new RecipeTree(plugins);
  const editor = new StructuredEditor(context, plugins);
  const view = vscode.window.createTreeView("justLint.recipes", { treeDataProvider: tree, showCollapseAll: true });
  let timer: NodeJS.Timeout | undefined;
  const refreshSoon = () => {
    clearTimeout(timer);
    timer = setTimeout(() => void tree.refresh(), 300);
  };
  const watcher = vscode.workspace.createFileSystemWatcher(WATCH_GLOB);
  const asRecipe = (node: Node | undefined) => (node?.kind === "recipe" ? node : undefined);
  const updateContext = () =>
    void vscode.commands.executeCommand("setContext", "justLint.linterMissing", plugins.all.some((s) => s.status && s.status.state !== "ready"));

  context.subscriptions.push(
    log,
    plugins,
    view,
    watcher,
    plugins.onDidChange(updateContext),
    watcher.onDidChange(refreshSoon),
    watcher.onDidCreate(refreshSoon),
    watcher.onDidDelete(refreshSoon),
    vscode.workspace.onDidChangeWorkspaceFolders(refreshSoon),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("justLint")) refreshSoon();
      // A plugin's own settings (such as its executable's path) can change whether it works.
      if (plugins.affects(e)) plugins.refreshSoon();
    }),
    vscode.window.registerCustomEditorProvider(VIEW_TYPE, editor, {
      webviewOptions: { retainContextWhenHidden: true },
      supportsMultipleEditorsPerDocument: false,
    }),
    vscode.tasks.registerTaskProvider("just", new JustTasks(tree)),
    vscode.commands.registerCommand("justLint.refresh", async () => {
      await Promise.all([tree.refresh(), plugins.refresh()]);
      editor.refreshAll();
    }),
    vscode.commands.registerCommand("justLint.run", (node?: Node) => {
      const n = asRecipe(node);
      return n ? runRecipe(n.file.uri, n.recipe, false) : pickAndRun(tree, false);
    }),
    vscode.commands.registerCommand("justLint.runWithArgs", (node?: Node) => {
      const n = asRecipe(node);
      return n ? runRecipe(n.file.uri, n.recipe, true) : pickAndRun(tree, true);
    }),
    vscode.commands.registerCommand("justLint.open", (node?: Node) => {
      const n = asRecipe(node);
      return n && openRecipe(n.file, n.recipe);
    }),
    vscode.commands.registerCommand("justLint.installLinter", (extension?: string, id?: string) =>
      installPlugin(plugins, typeof extension === "string" ? extension : undefined, id),
    ),
    vscode.commands.registerCommand("justLint.lintJustfile", async (node?: Node) => {
      const uri = node?.kind === "file" ? node.file.uri : activeJustfile();
      if (uri) await plugins.lint(uri);
    }),
    // The Raw | Structured toggle in the editor title.
    vscode.commands.registerCommand("justLint.showRaw", async (uri?: vscode.Uri) => {
      const target = uri instanceof vscode.Uri ? uri : activeJustfile();
      if (target) await editor.show(target, "raw");
    }),
    vscode.commands.registerCommand("justLint.showStructured", async (uri?: vscode.Uri) => {
      const target = uri instanceof vscode.Uri ? uri : activeJustfile();
      if (target) await editor.show(target, "structured");
    }),
    vscode.commands.registerCommand("justLint.editText", async (uri?: vscode.Uri) => {
      const target = uri instanceof vscode.Uri ? uri : activeJustfile();
      if (target) await showRaw(target);
    }),
  );
  updateContext();
  await Promise.all([tree.refresh(), plugins.refresh()]);
  void offerSetup(context, plugins, tree);
}

/** The justfile in the active editor, text or structured. */
function activeJustfile(): vscode.Uri | undefined {
  const tab = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
  if (tab instanceof vscode.TabInputCustom || tab instanceof vscode.TabInputText) {
    return tab.uri;
  }
  return vscode.window.activeTextEditor?.document.uri;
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
    await runRecipe(pick.file.uri, pick.recipe, prompt);
  }
}

export function deactivate(): void {}
