// Shared by the Recipes view and the structured justfile view: settings,
// running `just`, and running recipes as tasks.

import * as vscode from "vscode";
import { execFile } from "child_process";
import * as path from "path";
import { Answer, DumpParameter, Module, Recipe, isOption, parseDump, runArgs, splitWords } from "./model";

export function config() {
  const c = vscode.workspace.getConfiguration("justLint");
  return {
    justPath: c.get<string>("justPath", "just") || "just",
    showPrivate: c.get<boolean>("showPrivate", false),
    promptToInstallLinter: c.get<boolean>("promptToInstallLinter", true),
  };
}

export function run(cmd: string, args: string[], cwd?: string): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { cwd, maxBuffer: 64 * 1024 * 1024, timeout: 30_000 }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: stdout.toString(), stderr: stderr.toString() || (err ? err.message : "") });
    });
  });
}

export async function available(cmd: string): Promise<boolean> {
  return (await run(cmd, ["--version"])).ok;
}

export function firstErrorLine(stderr: string): string {
  return (stderr.split(/\r?\n/).find((l) => l.trim()) ?? "just failed").replace(/^error:\s*/, "");
}

/** `just --dump` of a justfile (as saved on disk). */
export async function dump(file: string, showPrivate: boolean): Promise<{ module?: Module; error?: string }> {
  const r = await run(config().justPath, ["--justfile", file, "--dump", "--dump-format", "json"], path.dirname(file));
  if (!r.ok) {
    return { error: firstErrorLine(r.stderr) };
  }
  try {
    return { module: parseDump(r.stdout, { showPrivate }) };
  } catch (e) {
    return { error: `could not read \`just --dump\` output: ${e}` };
  }
}

/** Whether `just RECIPE` alone would fail for want of an argument. */
export function needsArguments(r: Recipe): boolean {
  return r.parameters.some((p) => !isOption(p) && p.default === null && p.kind !== "star");
}

export interface JustTaskDefinition extends vscode.TaskDefinition {
  type: "just";
  recipe: string;
  justfile?: string;
  args?: string[];
}

export function makeTask(justfile: vscode.Uri, args: string[], label: string, scope?: vscode.WorkspaceFolder): vscode.Task {
  const definition: JustTaskDefinition = { type: "just", recipe: label, justfile: justfile.fsPath, args };
  const exec = new vscode.ShellExecution(config().justPath, ["--justfile", justfile.fsPath, ...args], {
    cwd: path.dirname(justfile.fsPath),
  });
  const task = new vscode.Task(definition, scope ?? vscode.TaskScope.Workspace, label, "just", exec);
  task.presentationOptions = { reveal: vscode.TaskRevealKind.Always, clear: true };
  return task;
}

async function askFor(p: DumpParameter, recipe: { path: string[] }): Promise<Answer | null> {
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

/**
 * Run a recipe of the justfile `justfile` as a task. Asks for the arguments it
 * cannot run without, or for every argument with `prompt`.
 */
export async function runRecipe(justfile: vscode.Uri, recipe: Recipe, prompt: boolean): Promise<void> {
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
  const folder = vscode.workspace.getWorkspaceFolder(justfile);
  await vscode.tasks.executeTask(makeTask(justfile, args, recipe.path.join("::"), folder));
}

/** Open a justfile as text (not in the structured view), optionally at a line. */
export async function showRaw(uri: vscode.Uri, line?: number): Promise<void> {
  const options: vscode.TextDocumentShowOptions =
    line === undefined ? {} : { selection: new vscode.Range(line, 0, line, 0) };
  await vscode.commands.executeCommand("vscode.openWith", uri, "default", options);
}
