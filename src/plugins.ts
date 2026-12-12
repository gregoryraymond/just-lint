// The linter plugins installed in VS Code: found from each extension's
// `contributes.justLinters`, asked for their status, installed and run
// through the commands they declare. See `linters.ts` for the contract.

import * as vscode from "vscode";
import { LinterPlugin, LinterStatus, linterPlugins, settingSections } from "./linters";

export interface PluginState {
  plugin: LinterPlugin;
  status?: LinterStatus;
}

function isStatus(v: unknown): v is LinterStatus {
  const s = v as LinterStatus;
  return !!s && (s.state === "ready" || s.state === "partial" || s.state === "missing") && typeof s.summary === "string";
}

export class Plugins implements vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changed.event;
  private states: PluginState[] = [];
  private readonly subscription: vscode.Disposable;

  constructor(private readonly log: vscode.LogOutputChannel) {
    this.subscription = vscode.extensions.onDidChange(() => this.refreshSoon());
  }

  get all(): PluginState[] {
    return this.states;
  }

  private timer?: NodeJS.Timeout;

  /** Refresh once a burst of changes (extensions starting, settings) is over. */
  refreshSoon(): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.refresh(), 500);
  }

  /** Whether a settings change touches a plugin extension's own settings. */
  affects(e: vscode.ConfigurationChangeEvent): boolean {
    return this.states.some((s) => settingSections(vscode.extensions.getExtension(s.plugin.extension)?.packageJSON).some((k) => e.affectsConfiguration(k)));
  }

  /** Find the plugins, then ask each one for its status. */
  async refresh(): Promise<void> {
    const found = vscode.extensions.all.flatMap((e) => linterPlugins(e.id, e.packageJSON));
    this.log.info(
      `Linter plugins: ${found.map((p) => `${p.name} (${p.extension}: ${p.languages.join(", ")})`).join("; ") || "none"}` +
        ` among ${vscode.extensions.all.length} extensions` +
        (found.length
          ? ""
          : ` (just-related: ${
              vscode.extensions.all
                .filter((e) => /just/i.test(e.id))
                .map((e) => `${e.id}@${e.packageJSON?.version} in ${e.extensionPath}`)
                .join("; ") || "none"
            })`),
    );
    const previous = new Map(this.states.map((s) => [`${s.plugin.extension}/${s.plugin.id}`, s.status]));
    this.states = found.map((plugin) => ({ plugin, status: previous.get(`${plugin.extension}/${plugin.id}`) }));
    this.changed.fire();
    await Promise.all(this.states.map((s) => this.updateStatus(s)));
    this.changed.fire();
  }

  private async updateStatus(s: PluginState): Promise<void> {
    if (!s.plugin.commands.status) {
      s.status = { state: "ready", summary: "installed" };
      return;
    }
    // Start the plugin's extension first: until it has, its commands do not exist.
    await Promise.resolve(vscode.extensions.getExtension(s.plugin.extension)?.activate()).catch(() => undefined);
    for (let attempt = 0; ; attempt++) {
      try {
        const result = await vscode.commands.executeCommand<unknown>(s.plugin.commands.status);
        s.status = isStatus(result) ? result : { state: "missing", summary: "did not report its status" };
        this.log.info(`${s.plugin.name}: ${s.status.state}, ${s.status.summary}`);
        return;
      } catch (e) {
        // Once more after a moment: an extension can still be starting.
        this.log.warn(`${s.plugin.name}: asking for its status failed: ${e}`);
        if (attempt === 0) {
          await new Promise((r) => setTimeout(r, 1500));
          continue;
        }
        s.status = { state: "missing", summary: `could not ask for its status: ${e}` };
        return;
      }
    }
  }

  find(extension: string, id: string): PluginState | undefined {
    return this.states.find((s) => s.plugin.extension === extension && s.plugin.id === id);
  }

  /** Run the plugin's install command (it asks the user and explains), then update its status. */
  async install(s: PluginState): Promise<void> {
    if (!s.plugin.commands.install) {
      void vscode.window.showInformationMessage(`${s.plugin.name} has nothing to install.`);
      return;
    }
    const result = await vscode.commands.executeCommand<unknown>(s.plugin.commands.install);
    if (isStatus(result)) {
      s.status = result;
    } else {
      await this.updateStatus(s);
    }
    this.changed.fire();
  }

  /** Ask every plugin that lints documents to lint `uri`. */
  async lint(uri: vscode.Uri): Promise<void> {
    await Promise.all(
      this.states
        .filter((s) => s.plugin.commands.lint)
        .map((s) => Promise.resolve(vscode.commands.executeCommand(s.plugin.commands.lint!, uri)).catch(() => undefined)),
    );
  }

  dispose(): void {
    clearTimeout(this.timer);
    this.subscription.dispose();
    this.changed.dispose();
  }
}

