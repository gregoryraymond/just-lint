// The structured view of a justfile: a custom text editor whose webview shows
// recipes as collapsible panels, modules and imports as sections, and the
// diagnostics and quick fixes of the linter plugins inline.

import * as vscode from "vscode";
import * as os from "os";
import * as path from "path";
import { Module, Recipe, allRecipes } from "./model";
import { dump, runRecipe, showRaw } from "./common";
import { importStarter, moduleFileChoices, moduleInsertion, moduleStarter, nameProblem, recipeInsertion } from "./scaffold";
import { Plugins } from "./plugins";
import { ActionView, FileInfo, PlainDiag, RecipeView, SectionView, Severity, ViewModel, actionMatchesCode, buildView, filesNeeded } from "./view";

export const VIEW_TYPE = "justLint.structured";

/** Most diagnostics a view asks quick fixes for (each is a provider call). */
const MAX_ACTION_QUERIES = 400;

const SEVERITY: Record<vscode.DiagnosticSeverity, Severity> = {
  [vscode.DiagnosticSeverity.Error]: "error",
  [vscode.DiagnosticSeverity.Warning]: "warning",
  [vscode.DiagnosticSeverity.Information]: "info",
  [vscode.DiagnosticSeverity.Hint]: "hint",
};

function codeOf(d: vscode.Diagnostic): string {
  const c = d.code;
  if (c === undefined) return "";
  return typeof c === "object" ? String(c.value) : String(c);
}

function sameDiagnostic(a: vscode.Diagnostic, b: vscode.Diagnostic): boolean {
  return a.range.isEqual(b.range) && a.message === b.message && codeOf(a) === codeOf(b);
}

/**
 * Whether a quick fix found for `d`'s range is `d`'s. `vscode.executeCodeActionProvider`
 * does not return an action's diagnostics, so when they are missing, an action
 * that names a code (`Disable SC2086 ...`) belongs to the diagnostics with that
 * code, and one that names none to every diagnostic `near` the range.
 */
export function actionIsFor(action: vscode.CodeAction, d: vscode.Diagnostic, near: vscode.Diagnostic[]): boolean {
  if (action.diagnostics?.length) return action.diagnostics.some((x) => sameDiagnostic(x, d));
  return actionMatchesCode(action.title, codeOf(d), near.map(codeOf));
}

/** Messages from the webview. */
type Message =
  | { type: "ready" }
  | { type: "run"; key: string; prompt: boolean }
  | { type: "fix"; key?: string }
  | { type: "action"; id: string }
  | { type: "goto"; file: string; line?: number }
  | { type: "install"; extension: string; id: string }
  | { type: "mode"; mode: Mode }
  | { type: "openText"; line?: number }
  | { type: "edit"; id: number; file: string; changes: Change[] }
  | { type: "newRecipe"; file: string; group?: string }
  | { type: "newModule"; file: string }
  | { type: "createFile"; path: string; kind: "module" | "import"; title: string }
  | { type: "refresh" };

/** A change typed in the view: replace lines/columns (0-based, UTF-16) of a file. */
interface Change {
  fromLine: number;
  fromCol: number;
  toLine: number;
  toCol: number;
  insert: string;
}

/** The view's two modes: recipe panels, or the whole file with its problems inline. */
export type Mode = "structured" | "raw";

/** One open structured view. */
class View implements vscode.Disposable {
  private readonly disposables: vscode.Disposable[] = [];
  /** Documents of the files the view reads, by path (null: not there). */
  private readonly docs = new Map<string, vscode.TextDocument | null>();
  private dumped: { module?: Module; error?: string } = {};
  private diags = new Map<string, { uri: vscode.Uri; diagnostic: vscode.Diagnostic }>();
  private actions = new Map<string, vscode.CodeAction>();
  private actionsByDiag = new Map<string, ActionView[]>();
  private model?: ViewModel;
  private timer?: NodeJS.Timeout;
  private rendering = false;
  private again = false;
  private ready = false;
  /** Edits from the view, applied one at a time in the order typed. */
  private edits: Promise<void> = Promise.resolve();
  mode: Mode | undefined;

  constructor(
    readonly document: vscode.TextDocument,
    readonly panel: vscode.WebviewPanel,
    private readonly extensionUri: vscode.Uri,
    private readonly plugins: Plugins,
    private readonly startMode: Mode | undefined,
    private readonly onMode: (view: View) => void,
  ) {
    this.docs.set(document.uri.fsPath, document);
    panel.webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(extensionUri, "media")] };
    panel.webview.html = this.html();
    this.disposables.push(
      panel.webview.onDidReceiveMessage((m: Message) => void this.receive(m)),
      vscode.workspace.onDidChangeTextDocument((e) => this.docs.get(e.document.uri.fsPath) === e.document && this.schedule(250)),
      // Ctrl+S right after typing: save what was typed, not what was applied so far.
      vscode.workspace.onWillSaveTextDocument((e) => {
        if (this.docs.get(e.document.uri.fsPath) === e.document) e.waitUntil(this.edits);
      }),
      vscode.workspace.onDidSaveTextDocument((d) => {
        if (this.docs.get(d.uri.fsPath) !== d) return;
        // Imported and module files edited here have no tab of their own:
        // they are saved with the justfile.
        if (d === this.document) void this.saveOthers();
        void this.redump();
      }),
      vscode.languages.onDidChangeDiagnostics((e) => {
        if (e.uris.some((u) => this.docs.get(u.fsPath))) this.schedule(150);
      }),
      plugins.onDidChange(() => this.schedule(0)),
    );
    void this.redump();
    // Linter plugins lint documents as they open; ask in case this one was open before they started.
    void plugins.lint(document.uri);
  }

  refresh(): void {
    void this.redump();
  }

  private async redump(): Promise<void> {
    // The view lists private recipes too: they are in the file.
    this.dumped = await dump(this.document.uri.fsPath, true);
    this.forgetMissing();
    this.schedule(0);
  }

  private schedule(ms: number): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.render(), ms);
  }

  private async load(p: string): Promise<void> {
    if (this.docs.has(p)) return;
    this.docs.set(p, null);
    try {
      const stat = await vscode.workspace.fs.stat(vscode.Uri.file(p));
      if (stat.type & vscode.FileType.Directory) return;
      // Opening the document lets the linter plugins lint it.
      this.docs.set(p, await vscode.workspace.openTextDocument(vscode.Uri.file(p)));
    } catch {
      // Not there: a module candidate that does not exist.
    }
  }

  private fileInfo(p: string): FileInfo | undefined {
    const doc = this.docs.get(p);
    if (!doc) return undefined;
    const diagnostics: PlainDiag[] = vscode.languages.getDiagnostics(doc.uri).map((d, i) => {
      const id = `${p}#${i}`;
      this.diags.set(id, { uri: doc.uri, diagnostic: d });
      return {
        id,
        line: d.range.start.line,
        col: d.range.start.character,
        endLine: d.range.end.line,
        endCol: d.range.end.character,
        severity: SEVERITY[d.severity],
        code: codeOf(d),
        message: d.message,
        source: d.source,
      };
    });
    return { path: p, text: doc.getText(), diagnostics };
  }

  private async render(): Promise<void> {
    if (this.rendering) {
      this.again = true;
      return;
    }
    this.rendering = true;
    try {
      do {
        this.again = false;
        await this.renderOnce();
      } while (this.again);
    } finally {
      this.rendering = false;
    }
  }

  private async renderOnce(): Promise<void> {
    const home = os.homedir();
    // Load every file the view reads: imports and modules, then theirs.
    for (let round = 0; round < 8; round++) {
      const root = this.fileInfo(this.document.uri.fsPath)!;
      const needed = filesNeeded(root, this.dumped.module, (p) => this.fileInfo(p), home).filter((p) => !this.docs.has(p));
      if (!needed.length) break;
      await Promise.all(needed.map((p) => this.load(p)));
    }
    this.diags = new Map();
    const files = new Map<string, FileInfo>();
    for (const p of this.docs.keys()) {
      const f = this.fileInfo(p);
      if (f) files.set(p, f);
    }
    await this.loadActions();
    this.model = buildView({
      root: files.get(this.document.uri.fsPath)!,
      dump: this.dumped.module,
      error: this.dumped.error,
      dirty: this.document.isDirty,
      plugins: this.plugins.all,
      platform: process.platform,
      file: (p) => files.get(p),
      actions: (id) => this.actionsByDiag.get(id) ?? [],
      home,
    });
    this.post();
  }

  /** Ask the code action providers for the quick fixes of each diagnostic. */
  private async loadActions(): Promise<void> {
    this.actions = new Map();
    this.actionsByDiag = new Map();
    const queries = [...this.diags.entries()].slice(0, MAX_ACTION_QUERIES);
    // One query per range: diagnostics on the same range share it.
    const byRange = new Map<string, { uri: vscode.Uri; range: vscode.Range; ids: string[] }>();
    for (const [id, { uri, diagnostic }] of queries) {
      const k = `${uri.fsPath}:${diagnostic.range.start.line}:${diagnostic.range.start.character}:${diagnostic.range.end.line}:${diagnostic.range.end.character}`;
      const q = byRange.get(k) ?? { uri, range: diagnostic.range, ids: [] };
      q.ids.push(id);
      byRange.set(k, q);
    }
    let n = 0;
    await Promise.all(
      [...byRange.values()].map(async (q) => {
        let found: (vscode.CodeAction | vscode.Command)[] | undefined;
        try {
          found = await vscode.commands.executeCommand<(vscode.CodeAction | vscode.Command)[]>(
            "vscode.executeCodeActionProvider",
            q.uri,
            q.range,
            vscode.CodeActionKind.QuickFix.value,
          );
        } catch {
          return;
        }
        const ids = q.ids.map((id) => ({ id, diagnostic: this.diags.get(id)!.diagnostic }));
        // Every diagnostic the providers were told about: those touching the range.
        const near = vscode.languages.getDiagnostics(q.uri).filter((d) => d.range.intersection(q.range));
        for (const a of found ?? []) {
          // A bare Command (its `command` is a string) has no diagnostics.
          if (typeof (a as vscode.Command).command === "string") continue;
          const action = a as vscode.CodeAction;
          for (const { id } of ids.filter(({ diagnostic }) => actionIsFor(action, diagnostic, near))) {
            const list = this.actionsByDiag.get(id) ?? [];
            // The same action from two registrations of one provider.
            if (list.some((x) => x.title === action.title)) continue;
            const actionId = `a${n++}`;
            this.actions.set(actionId, action);
            list.push({ id: actionId, title: action.title, preferred: !!action.isPreferred && !!action.edit });
            this.actionsByDiag.set(id, list);
          }
        }
      }),
    );
  }

  /** Apply what was typed to the document, then tell the view its new version. */
  private async applyChanges(id: number, file: string, changes: Change[]): Promise<void> {
    const doc = this.docs.get(path.resolve(file));
    if (doc) {
      const edit = new vscode.WorkspaceEdit();
      for (const c of changes) {
        edit.replace(doc.uri, new vscode.Range(c.fromLine, c.fromCol, c.toLine, c.toCol), c.insert);
      }
      await vscode.workspace.applyEdit(edit);
    }
    void this.panel.webview.postMessage({ type: "applied", id, version: doc?.version ?? 0 });
  }

  /** Ask for a recipe's name, parameters and doc, and add it at the end of `file`. */
  private async newRecipe(file: string, group?: string): Promise<void> {
    const doc = this.docs.get(path.resolve(file));
    if (!doc) return;
    const where = path.basename(file);
    const name = await vscode.window.showInputBox({
      title: `New recipe in ${where}${group ? `, group ${group}` : ""} (1/3)`,
      prompt: "Its name, as you will run it: just <name>",
      placeHolder: "build",
      validateInput: (v) => nameProblem(v.trim(), doc.getText(), "recipe"),
    });
    if (name === undefined) return;
    const params = await vscode.window.showInputBox({
      title: `New recipe ${name.trim()} (2/3)`,
      prompt: "Parameters, if any (Enter for none)",
      placeHolder: `target="release" *flags`,
      validateInput: (v) => (v.includes(":") && !/['"]/.test(v) ? "Parameters cannot contain `:` outside quotes" : undefined),
    });
    if (params === undefined) return;
    const docComment = await vscode.window.showInputBox({
      title: `New recipe ${name.trim()} (3/3)`,
      prompt: "A doc comment, shown by `just --list` (Enter for none)",
      placeHolder: "Build the project",
    });
    if (docComment === undefined) return;
    const ins = recipeInsertion(doc.getText(), { name: name.trim(), params, doc: docComment, group });
    const edit = new vscode.WorkspaceEdit();
    edit.insert(doc.uri, new vscode.Position(ins.line, ins.col), ins.insert);
    await vscode.workspace.applyEdit(edit);
    void this.panel.webview.postMessage({ type: "focusRecipe", key: `${path.resolve(file)}#${name.trim()}`, file: path.resolve(file), line: ins.bodyLine });
  }

  /** Ask for a module's name and file, create the file, and add `mod name` to `file`. */
  private async newModule(file: string): Promise<void> {
    const doc = this.docs.get(path.resolve(file));
    if (!doc) return;
    const name = (
      await vscode.window.showInputBox({
        title: `New module in ${path.basename(file)} (1/3)`,
        prompt: "Its name: its recipes run as just <name> <recipe>",
        placeHolder: "tools",
        validateInput: (v) => nameProblem(v.trim(), doc.getText(), "module"),
      })
    )?.trim();
    if (!name) return;
    const dir = path.dirname(file);
    const choices = await Promise.all(
      moduleFileChoices(name).map(async (c) => ({
        ...c,
        description: (await this.exists(path.join(dir, c.relative))) ? "exists: used as it is" : undefined,
      })),
    );
    const where = await vscode.window.showQuickPick(choices, { title: `New module ${name} (2/3): where its recipes go` });
    if (!where) return;
    const docComment = await vscode.window.showInputBox({
      title: `New module ${name} (3/3)`,
      prompt: "A doc comment, shown by `just --list` (Enter for none)",
      placeHolder: "Development tools",
    });
    if (docComment === undefined) return;
    const target = vscode.Uri.file(path.join(dir, where.relative));
    const ins = moduleInsertion(doc.getText(), name, docComment);
    const edit = new vscode.WorkspaceEdit();
    // One edit: a single undo takes back the `mod` line and the new file.
    edit.createFile(target, { ignoreIfExists: true, contents: new TextEncoder().encode(moduleStarter(name)) });
    edit.insert(doc.uri, new vscode.Position(ins.line, ins.col), ins.insert);
    await vscode.workspace.applyEdit(edit);
    this.forgetMissing();
    this.schedule(0);
    void this.panel.webview.postMessage({ type: "focusSection", key: `${path.resolve(file)}>mod:${name}` });
  }

  /** Create a module or imported file that a `mod` or `import` line names but that does not exist. */
  private async createFile(p: string, contents: string): Promise<void> {
    const edit = new vscode.WorkspaceEdit();
    edit.createFile(vscode.Uri.file(p), { ignoreIfExists: true, contents: new TextEncoder().encode(contents) });
    await vscode.workspace.applyEdit(edit);
    this.forgetMissing();
    this.schedule(0);
  }

  private async exists(p: string): Promise<boolean> {
    try {
      await vscode.workspace.fs.stat(vscode.Uri.file(p));
      return true;
    } catch {
      return false;
    }
  }

  /** Look again for files that were not there (one may have just been created). */
  private forgetMissing(): void {
    for (const [p, d] of [...this.docs]) if (d === null) this.docs.delete(p);
  }

  /** Imported and module files with unsaved edits from this view. */
  private dirtyOthers(): vscode.TextDocument[] {
    return [...this.docs.values()].filter((d): d is vscode.TextDocument => !!d && d !== this.document && d.isDirty);
  }

  private async saveOthers(): Promise<void> {
    await Promise.all(this.dirtyOthers().map((d) => d.save()));
  }

  /** Switch between the recipe panels and the whole file. */
  setMode(mode: Mode): void {
    void this.panel.webview.postMessage({ type: "setMode", mode });
  }

  private post(): void {
    if (this.ready && this.model) {
      const versions: Record<string, number> = {};
      for (const [p, d] of this.docs) if (d) versions[p] = d.version;
      void this.panel.webview.postMessage({
        type: "render",
        view: this.model,
        versions,
        unsaved: this.dirtyOthers().map((d) => d.uri.fsPath),
      });
    }
  }

  private findRecipe(key: string): RecipeView | undefined {
    const search = (sc: { recipes: RecipeView[]; sections: SectionView[] }): RecipeView | undefined =>
      sc.recipes.find((r) => r.key === key) ?? sc.sections.map(search).find(Boolean);
    return this.model && search(this.model);
  }

  private everyRecipe(): RecipeView[] {
    const all = (sc: { recipes: RecipeView[]; sections: SectionView[] }): RecipeView[] => [...sc.recipes, ...sc.sections.flatMap(all)];
    return this.model ? all(this.model) : [];
  }

  /** The recipe as `just --dump` knows it, or a bare one from the source. */
  private dumpedRecipe(view: RecipeView): Recipe {
    const known = this.dumped.module && allRecipes(this.dumped.module).find((r) => r.path.join("::") === view.path.join("::"));
    return (
      known ?? {
        name: view.name,
        path: view.path,
        groups: [],
        private: view.private,
        parameters: [],
        dependencies: [],
        aliases: [],
        isDefault: false,
      }
    );
  }

  private async receive(m: Message): Promise<void> {
    switch (m.type) {
      case "ready":
        this.ready = true;
        if (this.startMode) this.setMode(this.startMode);
        this.post();
        return;
      case "mode":
        this.mode = m.mode;
        this.onMode(this);
        return;
      case "openText":
        await showRaw(this.document.uri, m.line);
        return;
      case "edit": {
        const { id, file, changes } = m;
        this.edits = this.edits.then(() => this.applyChanges(id, file, changes)).catch(() => undefined);
        return;
      }
      case "refresh":
        await Promise.all([this.plugins.refresh(), this.redump()]);
        return;
      case "run": {
        const r = this.findRecipe(m.key);
        if (!r) return;
        if (this.document.isDirty) await this.document.save();
        await this.saveOthers();
        await runRecipe(this.document.uri, this.dumpedRecipe(r), m.prompt);
        return;
      }
      case "fix":
        await this.fix(m.key);
        return;
      case "action": {
        const a = this.actions.get(m.id);
        if (!a) return;
        if (a.edit) await vscode.workspace.applyEdit(a.edit);
        if (a.command) await vscode.commands.executeCommand(a.command.command, ...(a.command.arguments ?? []));
        return;
      }
      case "goto":
        if (path.resolve(m.file) === this.document.uri.fsPath || m.line !== undefined) {
          await showRaw(vscode.Uri.file(m.file), m.line);
        } else {
          // Another justfile: open it in its own structured view.
          await vscode.commands.executeCommand("vscode.openWith", vscode.Uri.file(m.file), VIEW_TYPE);
        }
        return;
      case "newRecipe":
        await this.newRecipe(m.file, m.group);
        return;
      case "newModule":
        await this.newModule(m.file);
        return;
      case "createFile":
        await this.createFile(m.path, m.kind === "module" ? moduleStarter(m.title) : importStarter());
        return;
      case "install": {
        const s = this.plugins.find(m.extension, m.id);
        if (s) {
          await this.plugins.install(s);
          await this.plugins.lint(this.document.uri);
        }
        return;
      }
    }
  }

  /** Apply the safe fixes of one recipe, or of every recipe, skipping ones that overlap. */
  private async fix(key?: string): Promise<void> {
    const recipes = key ? [this.findRecipe(key)].filter((r): r is RecipeView => !!r) : this.everyRecipe();
    const topLevel = key ? [] : this.model?.topLevel ?? [];
    const diagIds = [...recipes.flatMap((r) => r.lines), ...topLevel].flatMap((l) => l.diags.map((d) => d.id));
    const edit = new vscode.WorkspaceEdit();
    const taken = new Map<string, vscode.Range[]>();
    let applied = 0;
    for (const id of diagIds) {
      const view = (this.actionsByDiag.get(id) ?? []).find((a) => a.preferred);
      const action = view && this.actions.get(view.id);
      if (!action?.edit) continue;
      const entries = action.edit.entries();
      const overlaps = entries.some(([uri, edits]) =>
        edits.some((e) => (taken.get(uri.toString()) ?? []).some((r) => clash(r, e.range))),
      );
      if (overlaps) continue;
      for (const [uri, edits] of entries) {
        const list = taken.get(uri.toString()) ?? [];
        for (const e of edits) {
          edit.replace(uri, e.range, e.newText);
          list.push(e.range);
        }
        taken.set(uri.toString(), list);
      }
      applied++;
    }
    if (!applied) {
      void vscode.window.showInformationMessage("No safe fixes to apply.");
      return;
    }
    await vscode.workspace.applyEdit(edit);
  }

  private html(): string {
    const webview = this.panel.webview;
    const media = (f: string) => webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, "media", f));
    const nonce = [...Array(32)].map(() => Math.floor(Math.random() * 36).toString(36)).join("");
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'nonce-${nonce}'; font-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link href="${media("codicons/codicon.css")}" rel="stylesheet">
<link href="${media("structured.css")}" rel="stylesheet">
<title>${path.basename(this.document.uri.fsPath)}</title>
</head>
<body>
<div id="app"><p class="loading">Reading ${escapeHtml(path.basename(this.document.uri.fsPath))}…</p></div>
<script nonce="${nonce}" src="${media("dist/structured.js")}"></script>
</body>
</html>`;
  }

  dispose(): void {
    clearTimeout(this.timer);
    // Edits to imported or module files that were not saved with the
    // justfile: show them, so they are not left unsaved out of sight.
    for (const d of this.dirtyOthers()) {
      void vscode.window.showTextDocument(d, { preview: false, preserveFocus: true });
    }
    this.disposables.forEach((d) => d.dispose());
  }
}

/** Whether two edits' ranges cannot both be applied: they overlap, or insert at one place. */
export function clash(a: vscode.Range, b: vscode.Range): boolean {
  if (a.isEmpty && b.isEmpty) return a.start.isEqual(b.start);
  return !(a.end.isBeforeOrEqual(b.start) || b.end.isBeforeOrEqual(a.start));
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

export class StructuredEditor implements vscode.CustomTextEditorProvider {
  private readonly views = new Set<View>();
  /** The mode the next view opens in (set by "Show Raw" from a text editor). */
  private nextMode: Mode | undefined;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly plugins: Plugins,
  ) {}

  resolveCustomTextEditor(document: vscode.TextDocument, panel: vscode.WebviewPanel): void {
    const view = new View(document, panel, this.context.extensionUri, this.plugins, this.nextMode, (v) => this.updateContext(v));
    this.nextMode = undefined;
    this.views.add(view);
    panel.onDidChangeViewState(() => this.updateContext(view));
    panel.onDidDispose(() => {
      view.dispose();
      this.views.delete(view);
    });
  }

  /** Keep the editor title's Raw | Structured buttons in step with the active view. */
  private updateContext(view: View): void {
    if (view.panel.active) {
      void vscode.commands.executeCommand("setContext", "justLint.viewMode", view.mode ?? "structured");
    }
  }

  /** Show `uri` in the given mode: switch the open view, or open one. */
  async show(uri: vscode.Uri, mode: Mode): Promise<void> {
    const open = [...this.views].find((v) => v.document.uri.toString() === uri.toString() && v.panel.active);
    if (open) {
      open.setMode(mode);
      return;
    }
    this.nextMode = mode;
    await vscode.commands.executeCommand("vscode.openWith", uri, VIEW_TYPE);
    // An already open (inactive) view was revealed instead of a new one.
    if (this.nextMode) {
      this.nextMode = undefined;
      [...this.views].find((v) => v.document.uri.toString() === uri.toString())?.setMode(mode);
    }
  }

  refreshAll(): void {
    this.views.forEach((v) => v.refresh());
  }
}
