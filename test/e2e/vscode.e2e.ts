// End-to-end: VS Code with just-lint and the just-shellcheck extension (the
// shell linter plugin), driven by Playwright. It opens a justfile, waits for
// real just-shellcheck findings in the structured view, and uses the view as
// a person would: fix, undo, edit, save, raw mode, run, new recipe.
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

/** The structured view's frame (a webview's inner iframe). */
async function viewFrame(timeout = 60_000): Promise<Frame> {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    for (const f of page.frames()) {
      if (await f.locator(".toolbar").count().catch(() => 0)) return f;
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

const onDisk = () => fs.readFileSync(justfile, "utf8");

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
  fs.writeFileSync(
    path.join(user, "User", "settings.json"),
    JSON.stringify({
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
    }),
  );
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

  let view!: Frame;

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
        (n) => n.length >= 6,
      );
      assert.deepEqual(names, ["build", "files", "clean", "mark", "check", "lint"]);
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

  await t.test("Run runs the recipe", () =>
    step("run", async () => {
      await view.locator('.recipe[data-key$="#mark"] .panel-head button[title^="Run: just mark"]').click();
      await poll("the recipe's marker file", () => fs.existsSync(path.join(workspace, "ran-mark.txt")), Boolean, 60_000);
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
