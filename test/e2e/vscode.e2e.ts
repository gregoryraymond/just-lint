// End-to-end: VS Code with just-lint and the just-shellcheck extension (the
// shell linter plugin), driven by Playwright. It opens a justfile, waits for
// real just-shellcheck findings in the structured view, and uses the view as
// a person would: fix, undo, edit, save, raw mode and the title-bar toggle,
// run (with arguments too), live sync with a text editor, editing an
// imported file, new recipe, new module, creating a missing module's file,
// fix all, and the install button when the linter is not installed.
//
// Needs `just`, `shellcheck`, a built just-shellcheck checkout (with its VS
// Code extension compiled), and a display (`xvfb-run` on Linux).
//
//   JUST_SHELLCHECK_REPO  the just-shellcheck checkout (default: ../just-shellcheck)
//   VSCODE_EXECUTABLE     a VS Code to use instead of downloading one
//   VSCODE_VERSION        the VS Code to download (default: stable)
//   E2E_ARTIFACTS         where to put a screenshot when a step fails

import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { _electron, ElectronApplication, Frame, Page } from "playwright-core";
import { downloadAndUnzipVSCode } from "@vscode/test-electron";

const here = path.resolve(__dirname, "../../../test/e2e");
const justLint = path.resolve(here, "../..");
const shellcheckRepo = path.resolve(process.env.JUST_SHELLCHECK_REPO ?? path.join(justLint, "../just-shellcheck"));
const exe = process.platform === "win32" ? "just-shellcheck.exe" : "just-shellcheck";
const linter = path.join(shellcheckRepo, "target", "debug", exe);
const plugin = path.join(shellcheckRepo, "editors", "vscode");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "just-lint-e2e-"));
const workspace = path.join(tmp, "workspace");
const justfile = path.join(workspace, "justfile");

let app: ElectronApplication;
let page: Page;
/** The structured view (a new frame whenever the view is reopened). */
let view: Frame;

/** The visible structured view's frame (a webview's inner iframe; hidden views keep theirs). */
async function viewFrame(timeout = 60_000): Promise<Frame> {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    for (const f of page.frames()) {
      if (await f.locator(".toolbar").isVisible().catch(() => false)) return f;
    }
    await page.waitForTimeout(250);
  }
  throw new Error("the structured view did not appear");
}

async function poll<T>(what: string, get: () => Promise<T> | T, ok: (v: T) => boolean, timeout = 30_000): Promise<T> {
  const until = Date.now() + timeout;
  let v = await get();
  while (!ok(v)) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}; last value: ${JSON.stringify(v)}`);
    await page.waitForTimeout(250);
    v = await get();
  }
  return v;
}

const onDisk = (file = justfile) => fs.readFileSync(file, "utf8");

/** Answer a quick input: wait for the one titled `title`, then fill it (or just press Enter). */
async function answer(title: string | RegExp, value?: string): Promise<void> {
  const widget = page.locator(".quick-input-widget", { has: page.locator(".quick-input-title", { hasText: title }) });
  await widget.waitFor({ timeout: 30_000 });
  if (value !== undefined) await widget.locator("input").fill(value);
  await page.keyboard.press("Enter");
  await widget.waitFor({ state: "hidden" }).catch(() => undefined);
}

/** Run a command from the command palette by its title. */
async function command(title: string): Promise<void> {
  await page.keyboard.press("Control+Shift+P");
  const input = page.locator(".quick-input-widget input");
  await input.waitFor();
  await input.fill(`>${title}`);
  await page.locator(".quick-input-list .monaco-list-row", { hasText: title }).first().waitFor();
  await page.keyboard.press("Enter");
}

/** Open a recipe's panel in the view, if it is not open already. */
async function openPanel(name: string): Promise<void> {
  const panel = view.locator(`.recipe[data-key$="#${name}"]`);
  if (!(await panel.evaluate((e) => e.classList.contains("open")))) await panel.locator(".panel-head").click();
  await view.locator(`.recipe.open[data-key$="#${name}"] .cm-content`).waitFor();
}

const settingsFile = () => path.join(tmp, "user", "User", "settings.json");

/** just-lint's log (its Output channel), which VS Code writes under the user data folder. */
function logs(): string {
  const found: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (/just-lint/i.test(e.name) && e.name.endsWith(".log")) found.push(`--- ${p}\n${fs.readFileSync(p, "utf8")}`);
    }
  };
  try {
    walk(path.join(tmp, "user", "logs"));
  } catch {
    // No logs yet.
  }
  return found.join("\n") || "(no just-lint log found)";
}

/** Run a step; on failure keep a screenshot. */
async function step(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (e) {
    const dir = process.env.E2E_ARTIFACTS;
    if (dir && page) {
      fs.mkdirSync(dir, { recursive: true });
      await page.screenshot({ path: path.join(dir, `${name.replace(/\W+/g, "-")}.png`) }).catch(() => undefined);
    }
    throw e;
  }
}

test("just-lint in VS Code", { timeout: 600_000 }, async (t) => {
  assert.ok(fs.existsSync(linter), `build just-shellcheck first: ${linter}`);
  assert.ok(fs.existsSync(path.join(plugin, "out", "src", "extension.js")), `compile the just-shellcheck extension first: ${plugin}`);
  fs.cpSync(path.join(here, "workspace"), workspace, { recursive: true });
  const user = path.join(tmp, "user");
  fs.mkdirSync(path.join(user, "User"), { recursive: true });
  const settings = {
    "justShellcheck.executablePath": linter,
    "justLint.promptToInstallLinter": false,
    "workbench.startupEditor": "none",
    "workbench.secondarySideBar.defaultVisibility": "hidden",
    "workbench.tips.enabled": false,
    "security.workspace.trust.enabled": false,
    "extensions.autoUpdate": false,
    "extensions.autoCheckUpdates": false,
    "update.mode": "none",
    "telemetry.telemetryLevel": "off",
    "chat.disableAIFeatures": true,
    "git.enabled": false,
  };
  fs.writeFileSync(path.join(user, "User", "settings.json"), JSON.stringify(settings));
  const executablePath = process.env.VSCODE_EXECUTABLE ?? (await downloadAndUnzipVSCode(process.env.VSCODE_VERSION ?? "stable"));
  app = await _electron.launch({
    executablePath,
    args: [
      workspace,
      `--extensionDevelopmentPath=${justLint}`,
      `--extensionDevelopmentPath=${plugin}`,
      `--user-data-dir=${user}`,
      `--extensions-dir=${path.join(tmp, "extensions")}`,
      // Only the extensions under test: none installed from the Marketplace
      // (such as a published just-shellcheck taking the place of the checkout).
      "--disable-extensions",
      "--disable-workspace-trust",
      "--skip-welcome",
      "--skip-release-notes",
      "--disable-gpu",
      "--no-sandbox",
    ],
  });
  page = await app.firstWindow();
  t.after(async () => {
    await app?.close().catch(() => undefined);
  });
  await page.waitForSelector(".monaco-workbench", { timeout: 60_000 });

  await t.test("a justfile opens in the structured view, with every recipe and module", () =>
    step("open", async () => {
      await page.keyboard.press("Control+P");
      await page.keyboard.type("justfile");
      await page.waitForSelector(".quick-input-list .monaco-list-row", { timeout: 30_000 });
      await page.keyboard.press("Enter");
      view = await viewFrame();
      const names = await poll(
        "the recipes",
        () => view.locator(".recipe .panel-head > .name").allInnerTexts(),
        (n) => n.length >= 8,
      );
      assert.deepEqual(names, ["build", "files", "clean", "mark", "write", "check", "fmt", "lint"]);
      assert.equal(await view.locator('[data-section$=">mod:tools"]').count(), 1);
      // Recipes start collapsed.
      assert.equal(await view.locator(".recipe.open").count(), 0);
      // Only one editor claims justfiles (VS Code warns when several do).
      await page.waitForTimeout(1000);
      const notices = await page.locator(".notifications-toasts .notification-list-item-message").allInnerTexts();
      assert.ok(!notices.some((n) => /multiple default editors/i.test(n)), notices.join("\n"));
    }));

  await t.test("just-shellcheck's findings show on their recipes", () =>
    step("lint", async () => {
      await view.locator('.recipe[data-key$="#check"] .panel-head .status-warning').waitFor({ timeout: 60_000 });
      await view
        .locator('.recipe[data-key$="#build"] .panel-head .status-ok')
        .waitFor()
        .catch(async (e) => {
          const plugins = await view.locator(".plugins").innerText().catch(() => "");
          const status = await view.locator('.recipe[data-key$="#build"] .panel-head .status').getAttribute("title").catch(() => "");
          throw new Error(`${e}\nplugins: ${plugins}\nbuild: ${status}\n${logs()}`);
        });
      await view.locator(".plugin-ready").filter({ hasText: "ShellCheck" }).waitFor();
      await view.locator('.recipe[data-key$="#check"] .panel-head').click();
      await view.locator('.recipe[data-key$="#check"] .diag').filter({ hasText: "SC3014" }).waitFor();
    }));

  const cleanText = () => view.locator('.recipe[data-key$="#clean"] .cm-content').innerText();

  await t.test("Fix applies the safe fix, and undo takes it back", () =>
    step("fix", async () => {
      await view.locator('.recipe[data-key$="#clean"] .panel-head').click();
      await view.locator('.recipe[data-key$="#clean"] .diag').filter({ hasText: "SC2086" }).waitFor();
      await view.locator('.recipe[data-key$="#clean"] .panel-head button', { hasText: "Fix" }).click();
      await poll("the fix", cleanText, (s) => s.includes('"$TARGET_DIR"'));
      await page.keyboard.press("Control+Z");
      await poll("the undo", cleanText, (s) => s.includes("rm -rf $TARGET_DIR/cache"));
    }));

  await t.test("typing in a recipe panel edits the file, and Ctrl+S saves it", () =>
    step("edit", async () => {
      await view.locator('.recipe[data-key$="#build"] .panel-head').click();
      await view.locator('.recipe[data-key$="#build"] .cm-line', { hasText: "@echo" }).click();
      await page.keyboard.press("End");
      await page.keyboard.type(" # edited in the view");
      await page.keyboard.press("Control+S");
      await poll("the save", onDisk, (s) => s.includes('@echo "built" # edited in the view'));
      // The undone fix stays undone.
      assert.ok(onDisk().includes("rm -rf $TARGET_DIR/cache"));
    }));

  await t.test("the raw view is the whole file, and editable", () =>
    step("raw", async () => {
      await view.locator(".seg", { hasText: "Raw" }).click();
      const raw = view.locator(".code.raw .cm-content");
      await poll("the raw view", () => raw.innerText(), (s) => s.startsWith("mod tools") && s.includes("# edited in the view"));
      await view.locator(".code.raw .cm-line", { hasText: "# Clean up" }).click();
      await page.keyboard.press("End");
      await page.keyboard.type(" (raw)");
      await page.keyboard.press("Control+S");
      await poll("the save", onDisk, (s) => s.includes("# Clean up (raw)"));
      await view.locator(".seg", { hasText: "Structured" }).click();
      await view.locator(".recipe").first().waitFor();
    }));

  await t.test("the editor title bar switches between the raw and structured views", () =>
    step("title-bar", async () => {
      const titleButton = (label: string) => page.locator(`.editor-actions .action-label[aria-label^="${label}"]`).first();
      await titleButton("Raw View").click();
      await view.locator(".code.raw .cm-content").waitFor();
      assert.equal(await view.locator(".seg.active").innerText(), "Raw");
      await titleButton("Structured View").click();
      await view.locator(".recipe").first().waitFor();
      assert.equal(await view.locator(".seg.active").innerText(), "Structured");
    }));

  await t.test("Run runs the recipe", () =>
    step("run", async () => {
      await view.locator('.recipe[data-key$="#mark"] .panel-head button[title^="Run: just mark"]').click();
      await poll("the recipe's marker file", () => fs.existsSync(path.join(workspace, "ran-mark.txt")), Boolean, 60_000);
    }));

  await t.test("Run with arguments asks for each parameter and passes it", () =>
    step("run-args", async () => {
      await view.locator('.recipe[data-key$="#write"] .panel-head button[title="Run with arguments…"]').click();
      await answer("just write: word", "hello-e2e");
      const written = path.join(workspace, "written.txt");
      await poll("the recipe's output file", () => (fs.existsSync(written) ? onDisk(written).trim() : ""), (s) => s === "hello-e2e", 60_000);
    }));

  await t.test("typing in a text editor beside the view shows in the view at once", () =>
    step("live-sync", async () => {
      // The justfile as text (in the view's place), split to the right, and
      // the right-hand copy switched to the structured view: text on the
      // left, the view on the right.
      await view.locator('.toolbar button[title="Open in the text editor"]').click();
      const text = page.locator(".monaco-editor .view-line", { hasText: '@echo "built"' }).first();
      await text.waitFor({ timeout: 30_000 });
      await command("View: Split Editor Right");
      await page.waitForTimeout(500);
      await page.locator('.editor-actions .action-label[aria-label^="Structured View"]').last().click();
      view = await viewFrame();
      await openPanel("build");
      await text.click();
      await page.keyboard.press("End");
      await page.keyboard.type(" # typed beside");
      // Not saved yet: the view shows the unsaved text.
      await poll(
        "the view to follow the text editor",
        () => view.locator('.recipe[data-key$="#build"] .cm-content').innerText(),
        (s) => s.includes("# typed beside"),
      );
      assert.ok(!onDisk().includes("# typed beside"));
      await page.keyboard.press("Control+S");
      await poll("the save", onDisk, (s) => s.includes("# typed beside"));
      // Close the left group (the text editor, and the view hidden behind it):
      // the view on the right alone again.
      await text.click();
      await command("View: Close All Editors in Group");
      await page.waitForTimeout(500);
      assert.equal(await page.locator(".monaco-editor .view-line", { hasText: "# typed beside" }).count(), 0);
      view = await viewFrame();
    }));

  await t.test("an edit to an imported file's recipe is saved with the justfile", () =>
    step("import", async () => {
      const common = path.join(workspace, "common.just");
      await openPanel("fmt");
      await view.locator('.recipe[data-key$="#fmt"] .cm-line', { hasText: "@echo fmt" }).click();
      await page.keyboard.press("End");
      await page.keyboard.type(" # from the view");
      // The imported file's section says it is unsaved until the justfile is saved.
      await view.locator('[data-section$=">import:common.just"] .chip.dirty').waitFor();
      assert.ok(!onDisk(common).includes("# from the view"));
      await page.keyboard.press("Control+S");
      await poll("the imported file saved", () => onDisk(common), (s) => s.includes("@echo fmt # from the view"));
    }));

  await t.test("New recipe asks for a name, adds the recipe, and opens it to type", () =>
    step("new-recipe", async () => {
      await view.locator('button[title="New recipe in this justfile"]').click();
      const input = page.locator(".quick-input-widget input");
      await input.waitFor();
      await input.fill("e2e-new");
      await page.keyboard.press("Enter"); // name
      await page.waitForTimeout(300);
      await page.keyboard.press("Enter"); // no parameters
      await page.waitForTimeout(300);
      await page.keyboard.press("Enter"); // no doc comment
      await view.locator('.recipe.open[data-key$="#e2e-new"]').waitFor();
      // Its placeholder body is selected: typing replaces it.
      await page.waitForTimeout(300);
      await page.keyboard.type("echo new");
      await page.keyboard.press("Control+S");
      await poll("the new recipe on disk", onDisk, (s) => s.includes("e2e-new:\n    echo new\n"));
    }));

  await t.test("New module asks for a name and a place, adds the mod line and creates its file", () =>
    step("new-module", async () => {
      await view.locator('button[title^="New module"]').click();
      await answer(/New module in justfile/, "e2e-mod");
      await answer(/New module e2e-mod \(2\/3\)/); // the first place: e2e-mod.just
      await answer(/New module e2e-mod \(3\/3\)/, "Made by the test");
      await view.locator('[data-section$=">mod:e2e-mod"]').waitFor();
      const file = path.join(workspace, "e2e-mod.just");
      await poll("the module's file", () => fs.existsSync(file), Boolean);
      await page.keyboard.press("Control+S");
      await poll("the mod line on disk", onDisk, (s) => s.includes("# Made by the test\nmod e2e-mod"));
    }));

  await t.test("a module whose file is missing offers Create file, which creates it", () =>
    step("create-file", async () => {
      // Add a `mod` line for a file that is not there, in the raw view.
      await view.locator(".seg", { hasText: "Raw" }).click();
      await view.locator(".code.raw .cm-line", { hasText: "mod tools" }).click();
      await page.keyboard.press("Home");
      await page.keyboard.type("mod e2e-missing\n");
      await view.locator(".seg", { hasText: "Structured" }).click();
      const section = view.locator('[data-section$=">mod:e2e-missing"]');
      await section.locator("button", { hasText: "Create file" }).click();
      await poll("the created file", () => fs.existsSync(path.join(workspace, "e2e-missing.just")), Boolean);
      await section.locator(".section-head button", { hasText: "Open file" }).waitFor();
      await page.keyboard.press("Control+S");
      await poll("the mod line on disk", onDisk, (s) => s.startsWith("mod e2e-missing\nmod tools"));
    }));

  await t.test("Fix all applies every safe fix in the view", () =>
    step("fix-all", async () => {
      // The fix undone earlier is back to fix.
      await openPanel("clean");
      await poll("the SC2086 finding", cleanText, (s) => s.includes("rm -rf $TARGET_DIR/cache"));
      await view.locator(".toolbar button", { hasText: "Fix all" }).click();
      await poll("the fix", cleanText, (s) => s.includes('"$TARGET_DIR"'));
      await page.keyboard.press("Control+S");
      await poll("the fix on disk", onDisk, (s) => s.includes('"$TARGET_DIR"'));
    }));

  await t.test("with just-shellcheck missing, the view offers to install it", () =>
    step("install", async () => {
      fs.writeFileSync(settingsFile(), JSON.stringify({ ...settings, "justShellcheck.executablePath": path.join(tmp, "not-installed") }));
      const install = view.locator(".plugin button", { hasText: "Install just-shellcheck" });
      await install.waitFor({ timeout: 60_000 });
      await install.click();
      // just-shellcheck's installer asks how to get ShellCheck (cargo is there in CI).
      const pick = page.locator(".quick-input-widget", { has: page.locator(".quick-input-title", { hasText: "Install just-shellcheck" }) });
      await pick.waitFor({ timeout: 30_000 });
      assert.ok(await pick.locator(".monaco-list-row", { hasText: "Standard" }).count());
      await page.keyboard.press("Escape");
      // Back to the real one.
      fs.writeFileSync(settingsFile(), JSON.stringify(settings));
      await view.locator(".plugin-ready").filter({ hasText: "ShellCheck" }).waitFor({ timeout: 60_000 });
    }));

  await t.test("the Recipes view lists the recipes", () =>
    step("tree", async () => {
      await page.locator('.activitybar [aria-label^="Just"]').first().click();
      await page.locator('.pane-body [role="treeitem"]', { hasText: "e2e-new" }).waitFor({ timeout: 30_000 });
    }));

  // What it looked like at the end, kept with the run's artifacts.
  if (process.env.E2E_ARTIFACTS) {
    // Best effort: the view may redraw while it scrolls.
    await view.locator('.recipe[data-key$="#clean"]').scrollIntoViewIfNeeded({ timeout: 5_000 }).catch(() => undefined);
    await page.screenshot({ path: path.join(process.env.E2E_ARTIFACTS, "final.png") }).catch(() => undefined);
  }
});
