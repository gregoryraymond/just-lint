/// <reference lib="dom" />
// A stand-in for the extension, for testing the structured view's script in
// a browser: it keeps the files in memory, builds the view model with the
// real `buildView`, applies the view's edits the way src/structured.ts does
// (in order, acknowledged with the document version) and re-renders.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { Browser, chromium, Page } from "playwright-core";
import { Module, parseDump } from "../../src/model";
import { linterPlugins, LinterStatus } from "../../src/linters";
import { ActionView, buildView, PlainDiag } from "../../src/view";

const repo = path.resolve(__dirname, "../../..");
const media = path.join(repo, "media");

/** A Chromium to run, or undefined (the browser tests are then skipped). */
export function browserPath(): string | undefined {
  const candidates = [process.env.CHROMIUM_PATH];
  try {
    candidates.push(chromium.executablePath());
  } catch {
    // No browser downloaded for this playwright-core.
  }
  const pw = "/opt/pw-browsers";
  if (fs.existsSync(pw)) {
    for (const d of fs.readdirSync(pw).filter((d) => d.startsWith("chromium-")).sort().reverse()) {
      candidates.push(path.join(pw, d, "chrome-linux64", "chrome"), path.join(pw, d, "chrome-linux", "chrome"));
    }
  }
  candidates.push("/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser");
  const found = candidates.find((c) => c && fs.existsSync(c));
  if (!found && process.env.JUST_LINT_REQUIRE_BROWSER) throw new Error("no Chromium found: set CHROMIUM_PATH");
  return found;
}

export interface HostOptions {
  /** Files relative to the justfile's folder; `justfile` is the one shown. */
  files: Record<string, string>;
  /** Diagnostics of a file, from its current text. */
  diagnose?: (file: string, text: string) => Omit<PlainDiag, "id">[];
  /** Quick fixes of a diagnostic (by its code). */
  actions?: (code: string) => Omit<ActionView, "id">[];
  /** The linter plugin's state (default ready). */
  linter?: LinterStatus;
  width?: number;
  height?: number;
  /** VS Code's UI and editor font size, in px (default 13). */
  fontSize?: number;
  /** Report every file as unsaved. */
  unsaved?: boolean;
  /** Answer the view's messages before the host does (return true to stop there). */
  on?: (host: Host, m: any) => Promise<boolean | void> | boolean | void;
}

export class Host {
  readonly dir: string;
  readonly root: string;
  readonly docs = new Map<string, { text: string; version: number }>();
  /** Every message the view sent (without "mode" reports). */
  readonly sent: any[] = [];
  /** The last mode the view reported. */
  mode = "structured";
  page!: Page;
  private browser!: Browser;
  private dumped?: Module;
  private state: unknown;
  private timer?: NodeJS.Timeout;
  /** Hold renders back (to send them by hand). */
  autoRender = true;
  private diagIds = new Map<string, string>();

  private constructor(private readonly options: HostOptions) {
    this.dir = fs.mkdtempSync(path.join(os.tmpdir(), "just-lint-view-"));
    this.root = path.join(this.dir, "justfile");
    for (const [rel, text] of Object.entries(options.files)) {
      this.docs.set(path.join(this.dir, rel), { text, version: 1 });
    }
  }

  static async open(options: HostOptions): Promise<Host> {
    const host = new Host(options);
    host.redump();
    host.browser = await chromium.launch({ executablePath: browserPath() });
    await host.load();
    return host;
  }

  /** Load (or reload) the view, keeping its saved state as a webview does. */
  async load(): Promise<void> {
    if (this.page) await this.page.close();
    this.page = await this.browser.newPage({ viewport: { width: this.options.width ?? 1000, height: this.options.height ?? 900 } });
    const errors: string[] = [];
    this.page.on("pageerror", (e) => errors.push(e.message));
    (this.page as any).__errors = errors;
    await this.page.exposeFunction("__post", (m: any) => void this.receive(m));
    await this.page.exposeFunction("__setState", (s: unknown) => (this.state = s));
    await this.page.addInitScript((state) => {
      (window as any).acquireVsCodeApi = () => ({
        postMessage: (m: unknown) => (window as any).__post(m),
        getState: () => state,
        setState: (s: unknown) => (window as any).__setState(s),
      });
    }, this.state);
    const html = path.join(this.dir, "view.html");
    fs.writeFileSync(
      html,
      `<!DOCTYPE html><html><head><meta charset="utf-8">
<link rel="stylesheet" href="file://${media}/codicons/codicon.css">
<link rel="stylesheet" href="file://${media}/structured.css">
<style>:root{--vscode-font-family:sans-serif;--vscode-font-size:${this.options.fontSize ?? 13}px;--vscode-editor-font-family:monospace;--vscode-editor-font-size:${this.options.fontSize ?? 13}px;--vscode-editor-background:#1e1e1e;--vscode-foreground:#ccc;--vscode-editor-foreground:#ccc;--vscode-button-background:#0e639c;--vscode-button-foreground:#fff}</style>
</head><body class="vscode-dark"><div id="app"></div><script src="file://${media}/dist/structured.js"></script></body></html>`,
    );
    await this.page.goto(`file://${html}`);
    await this.page.waitForSelector(".toolbar");
  }

  /** Page errors so far. */
  get errors(): string[] {
    return (this.page as any).__errors;
  }

  /** `just --dump` of the files as they are now (like saving them). */
  redump(): void {
    for (const [p, d] of this.docs) {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, d.text);
    }
    try {
      const json = execFileSync("just", ["--justfile", this.root, "--dump", "--dump-format", "json"], { cwd: this.dir, stdio: ["ignore", "pipe", "ignore"] });
      this.dumped = parseDump(json.toString(), { showPrivate: true });
    } catch {
      this.dumped = undefined;
    }
  }

  path(rel: string): string {
    return path.join(this.dir, rel);
  }

  text(rel = "justfile"): string {
    return this.docs.get(this.path(rel))!.text;
  }

  /** Change a file from outside the view (another editor), and re-render. */
  change(rel: string, text: string): void {
    const d = this.docs.get(this.path(rel))!;
    d.text = text;
    d.version++;
    this.scheduleRender();
  }

  renderMessage(): any {
    const plugin = linterPlugins("test.linter", {
      contributes: { justLinters: [{ id: "sc", name: "ShellCheck", languages: ["sh", "bash"], diagnosticSources: ["sc"] }] },
    })[0];
    this.diagIds.clear();
    const file = (p: string) => {
      const d = this.docs.get(p);
      if (!d) return undefined;
      const diagnostics = (this.options.diagnose?.(p, d.text) ?? []).map((x, i) => {
        const id = `${p}#${i}`;
        this.diagIds.set(id, x.code);
        return { ...x, id };
      });
      return { path: p, text: d.text, diagnostics };
    };
    let n = 0;
    const view = buildView({
      root: file(this.root)!,
      dump: this.dumped,
      dirty: false,
      plugins: [{ plugin, status: this.options.linter ?? { state: "ready", summary: "ShellCheck 0.10.0" } }],
      platform: "linux",
      file,
      actions: (id) => (this.options.actions?.(this.diagIds.get(id) ?? "") ?? []).map((a) => ({ ...a, id: `${id}/${n++}` })),
    });
    const versions = Object.fromEntries([...this.docs].map(([p, d]) => [p, d.version]));
    return { type: "render", view, versions, unsaved: this.options.unsaved ? Object.keys(versions) : [] };
  }

  async render(): Promise<void> {
    await this.send(this.renderMessage());
  }

  scheduleRender(ms = 40): void {
    if (!this.autoRender) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.render().catch(() => undefined), ms);
  }

  private closed = false;

  async send(m: unknown): Promise<void> {
    if (this.closed) return;
    await this.page.evaluate((m) => window.postMessage(m, "*"), m).catch((e) => {
      if (!this.closed) throw e;
    });
  }

  private async receive(m: any): Promise<void> {
    if (this.closed) return;
    if (m.type === "mode") {
      this.mode = m.mode;
      return;
    }
    this.sent.push(m);
    if (await this.options.on?.(this, m)) return;
    if (m.type === "ready") await this.render();
    if (m.type === "edit") {
      const d = this.docs.get(m.file)!;
      const lines = d.text.split("\n");
      const offset = (l: number, c: number) => lines.slice(0, l).reduce((n, x) => n + x.length + 1, 0) + c;
      const ranges = m.changes
        .map((c: any) => [offset(c.fromLine, c.fromCol), offset(c.toLine, c.toCol), c.insert] as const)
        .sort((a: any, b: any) => b[0] - a[0]);
      for (const [a, b, insert] of ranges) d.text = d.text.slice(0, a) + insert + d.text.slice(b);
      d.version++;
      await this.send({ type: "applied", id: m.id, version: d.version });
      this.scheduleRender();
    }
  }

  /** The last message of a type the view sent. */
  last(type: string): any {
    return [...this.sent].reverse().find((m) => m.type === type);
  }

  async until<T>(what: string, get: () => T | Promise<T>, ok: (v: T) => boolean = Boolean, timeout = 5000): Promise<T> {
    const end = Date.now() + timeout;
    let v = await get();
    while (!ok(v)) {
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(v)}`);
      await new Promise((r) => setTimeout(r, 25));
      v = await get();
    }
    return v;
  }

  async close(): Promise<void> {
    this.closed = true;
    clearTimeout(this.timer);
    await this.browser?.close();
    fs.rmSync(this.dir, { recursive: true, force: true });
  }
}
