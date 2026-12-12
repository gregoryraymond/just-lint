/// <reference lib="dom" />
// The structured view's script (media/dist/structured.js) in a browser,
// against a stand-in extension (test/support/webview-host.ts) that uses the
// real view model. Skipped when no Chromium is found (set CHROMIUM_PATH;
// JUST_LINT_REQUIRE_BROWSER=1 makes that an error, as in CI).

import { test } from "node:test";
import * as assert from "node:assert/strict";
import { browserPath, Host, HostOptions } from "./support/webview-host";
import { moduleStarter, recipeInsertion, moduleInsertion } from "../src/scaffold";

const skip = !browserPath();

const files = {
  justfile: [
    "mod tools", // 0
    "import 'common.just'", // 1
    "", // 2
    "# Build it", // 3
    'build target="release":', // 4
    '    @echo "build {{target}}"', // 5
    "", // 6
    "# Clean up", // 7
    "clean:", // 8
    "    rm -rf $TARGET_DIR/cache", // 9
    "", // 10
    "[group('ci')]", // 11
    "check:", // 12
    '    if [ "$CI" == "true" ]; then echo ci; fi', // 13
    "",
  ].join("\n"),
  "common.just": "# Format the code\nfmt:\n    @echo fmt\n",
  "tools.just": "lint:\n    @echo lint\n",
};

/** SC2086 on `$TARGET_DIR`, SC3014 on `==`, wherever they are now. */
const diagnose: HostOptions["diagnose"] = (_file, text) =>
  text.split("\n").flatMap((l, n) => {
    const out = [];
    const a = l.indexOf("$TARGET_DIR");
    if (a >= 0) out.push({ line: n, col: a, endLine: n, endCol: a + 11, severity: "info" as const, code: "SC2086", message: "Double quote to prevent globbing\nhelp: quote it" });
    const b = l.indexOf("==");
    if (b >= 0) out.push({ line: n, col: b, endLine: n, endCol: b + 2, severity: "warning" as const, code: "SC3014", message: "In POSIX sh, == is undefined" });
    return out;
  });

const actions: HostOptions["actions"] = (code) =>
  code === "SC2086"
    ? [
        { title: "Fix: quote it", preferred: true },
        { title: "Disable SC2086 for this line", preferred: false },
      ]
    : [{ title: `Disable ${code} for this line`, preferred: false }];

async function open(extra: Partial<HostOptions> = {}): Promise<Host> {
  return Host.open({ files, diagnose, actions, ...extra });
}

const panel = (h: Host, name: string) => h.page.locator(`.recipe[data-key$="#${name}"]`);
/** The text of the code lines in a container (not the problem blocks between them). */
const codeOf = (h: Host, selector: string) =>
  h.page.locator(selector).first().evaluate((e) => Array.from(e.querySelectorAll(".cm-line")).map((l) => l.textContent).join("\n"));
const editorText = (h: Host, name: string) => codeOf(h, `.recipe[data-key$="#${name}"] .cm-content`);

/** Open a recipe's panel and put the cursor at the end of the line containing `text`. */
async function cursorAt(h: Host, name: string, text: string): Promise<void> {
  if (!(await panel(h, name).evaluate((e) => e.classList.contains("open")))) {
    await panel(h, name).locator(".panel-head").click();
  }
  await panel(h, name).locator(".cm-line", { hasText: text }).click();
  await h.page.keyboard.press("End");
}

function check(name: string, fn: (h: Host) => Promise<void>, options: Partial<HostOptions> = {}) {
  test(name, { skip, timeout: 60_000 }, async () => {
    const h = await open(options);
    try {
      await fn(h);
      assert.deepEqual(h.errors, [], "no script errors");
    } finally {
      await h.close();
    }
  });
}

check("recipes start collapsed; imports and modules are sections; the toggle switches modes", async (h) => {
  assert.deepEqual(await h.page.locator(".recipe .panel-head > .name").allInnerTexts(), ["build", "clean", "check", "fmt", "lint"]);
  assert.equal(await h.page.locator(".recipe.open").count(), 0);
  assert.deepEqual(await h.page.locator(".section-head > .name").allInnerTexts(), ["import common.just", "tools"]);
  // Statuses come from the diagnostics.
  await panel(h, "check").locator(".panel-head .status-warning").waitFor();
  await panel(h, "build").locator(".panel-head .status-ok").waitFor();
  // Raw: the whole file, its problems inline, the toggle reported to the extension.
  await h.page.locator(".seg", { hasText: "Raw" }).click();
  assert.equal(await codeOf(h, ".code.raw .cm-content"), files.justfile);
  await h.page.locator(".code.raw .diag", { hasText: "SC3014" }).waitFor();
  await h.until("the mode report", () => h.mode, (m) => m === "raw");
  await h.page.locator(".seg", { hasText: "Structured" }).click();
  await h.until("the mode report", () => h.mode, (m) => m === "structured");
});

check("typing in a panel sends line/column edits that rebuild the file, and keeps the cursor", async (h) => {
  await cursorAt(h, "build", "@echo");
  await h.page.keyboard.type(" # one");
  await h.until("the edit", () => h.text(), (t) => t.includes('@echo "build {{target}}" # one'));
  // After the re-render, typing carries on where the cursor was.
  await h.page.waitForTimeout(150);
  await h.page.keyboard.type(" two");
  await h.until("the second edit", () => h.text(), (t) => t.includes("# one two\n"));
  // New lines too.
  await h.page.keyboard.press("Enter");
  await h.page.keyboard.type("echo three");
  await h.until("the new line", () => h.text(), (t) => t.includes("# one two\n    echo three\n"));
  assert.equal(await editorText(h, "build"), '# Build it\nbuild target="release":\n    @echo "build {{target}}" # one two\n    echo three');
});

check("fast typing while edits and renders cross loses nothing", async (h) => {
  await cursorAt(h, "clean", "rm -rf");
  const typed = " && echo the quick brown fox jumps over the lazy dog";
  await h.page.keyboard.type(typed, { delay: 0 });
  await h.until("every character", () => h.text(), (t) => t.includes(`rm -rf $TARGET_DIR/cache${typed}\n`));
  await h.page.waitForTimeout(200);
  assert.ok((await editorText(h, "clean")).includes(`cache${typed}`));
});

check("a render from before an applied edit does not undo it in the editor", async (h) => {
  const stale = h.renderMessage();
  await cursorAt(h, "build", "@echo");
  await h.page.keyboard.type(" # kept");
  await h.until("the edit", () => h.text(), (t) => t.includes("# kept"));
  await h.page.waitForTimeout(150);
  await h.send(stale);
  await h.page.waitForTimeout(150);
  assert.ok((await editorText(h, "build")).includes("# kept"), "the stale text was not shown");
});

check("a change from another editor shows in the open panel, and the cursor stays put", async (h) => {
  await cursorAt(h, "build", "@echo");
  // Another editor changes the line above the cursor.
  h.change("justfile", h.text().replace("# Build it", "# Build it, now documented"));
  await h.until("the change", () => editorText(h, "build"), (t) => t.includes("now documented"));
  await h.page.keyboard.type("!");
  await h.until("typing after it", () => h.text(), (t) => t.includes('@echo "build {{target}}"!'));
});

check("renaming a recipe from its header keeps its panel open and the cursor in it", async (h) => {
  await cursorAt(h, "build", 'build target="release":');
  await h.page.keyboard.press("Home");
  for (let i = 0; i < 5; i++) await h.page.keyboard.press("ArrowRight");
  for (const c of "-all") {
    await h.page.keyboard.type(c);
    await h.page.waitForTimeout(120);
  }
  await h.until("the rename", () => h.text(), (t) => t.includes('build-all target="release":'));
  await panel(h, "build-all").locator(".panel-head").waitFor();
  assert.equal(await panel(h, "build-all").evaluate((e) => e.classList.contains("open")), true);
  await h.page.keyboard.type("x");
  await h.until("typing after the rename", () => h.text(), (t) => t.includes('build-allx target="release":'));
});

check("problems are underlined and explained, and every button sends its message", async (h) => {
  await panel(h, "clean").locator(".panel-head").click();
  await panel(h, "clean").locator(".squiggle-info", { hasText: "$TARGET_DIR" }).waitFor();
  const diag = panel(h, "clean").locator(".diag", { hasText: "SC2086" });
  assert.match(await diag.innerText(), /Double quote to prevent globbing[\s\S]*help: quote it/);
  await diag.locator("button", { hasText: "Disable SC2086 for this line" }).click();
  assert.match(h.last("action").id, /#0\/1$/);
  await panel(h, "clean").locator(".panel-head button", { hasText: "Fix 1" }).click();
  assert.equal(h.last("fix").key, `${h.root}#clean`);
  await h.page.locator(".toolbar button", { hasText: "Fix all 1" }).click();
  assert.deepEqual(h.last("fix"), { type: "fix" });
  await panel(h, "build").locator('button[title="Run: just build"]').click();
  assert.deepEqual(h.last("run"), { type: "run", key: `${h.root}#build`, prompt: false });
  await panel(h, "build").locator('button[title="Run with arguments…"]').click();
  assert.equal(h.last("run").prompt, true);
  await h.page.locator('[data-section$=">mod:tools"] button', { hasText: "Open file" }).click();
  assert.deepEqual(h.last("goto"), { type: "goto", file: h.path("tools.just") });
  await h.page.locator('button[title="Open in the text editor"]').click();
  assert.equal(h.last("openText").type, "openText");
});

check("raw mode: a header's status opens its panel, and a panel's code button finds its line", async (h) => {
  await h.page.locator(".seg", { hasText: "Raw" }).click();
  await h.page.locator(".code.raw .cm-status-gutter .status-warning").click();
  await panel(h, "check").locator(".panel-body").waitFor();
  assert.equal(h.mode, "structured");
  await panel(h, "check").locator('button[title="Show the recipe in the raw view"]').click();
  await h.until("the raw view", () => h.mode, (m) => m === "raw");
  // The cursor is on the recipe's header line (line 13 of the file).
  await h.until("the cursor", () => h.page.locator(".code.raw .cm-lineNumbers .cm-activeLineGutter").innerText(), (t) => t.trim() === "13");
});

check("panels and the mode survive the view being reloaded", async (h) => {
  await panel(h, "clean").locator(".panel-head").click();
  await h.page.locator('[data-section$=">mod:tools"] .section-head').click();
  await h.load();
  await panel(h, "clean").locator(".panel-body").waitFor();
  assert.equal(await h.page.locator('[data-section$=">mod:tools"]').evaluate((e) => e.classList.contains("open")), false);
  await h.page.locator(".seg", { hasText: "Raw" }).click();
  await h.load();
  await h.page.locator(".code.raw").waitFor();
});

check("panel headers work from the keyboard", async (h) => {
  await panel(h, "fmt").locator(".panel-head").focus();
  await h.page.keyboard.press("Enter");
  await panel(h, "fmt").locator(".panel-body").waitFor();
  await h.page.keyboard.press(" ");
  await h.until("the panel to close", () => panel(h, "fmt").locator(".panel-body").count(), (n) => n === 0);
});

/** Answers New recipe and New module as src/structured.ts does, with fixed answers. */
function scaffolding(names: string[]): HostOptions["on"] {
  return async (h, m) => {
    if (m.type === "newRecipe") {
      const name = names.shift()!;
      const doc = h.docs.get(m.file)!;
      const ins = recipeInsertion(doc.text, { name, group: m.group });
      const lines = doc.text.split("\n");
      const at = lines.slice(0, ins.line).reduce((n, l) => n + l.length + 1, 0) + ins.col;
      h.change(m.file.slice(h.dir.length + 1), doc.text.slice(0, at) + ins.insert + doc.text.slice(at));
      await h.send({ type: "focusRecipe", key: `${m.file}#${name}`, file: m.file, line: ins.bodyLine });
      return true;
    }
    if (m.type === "newModule" || m.type === "createFile") {
      const name = m.type === "newModule" ? names.shift()! : m.title;
      const target = m.type === "newModule" ? h.path(`${name}.just`) : m.path;
      h.docs.set(target, { text: moduleStarter(name), version: 1 });
      if (m.type === "newModule") {
        const ins = moduleInsertion(h.text(), name);
        const lines = h.text().split("\n");
        const at = lines.slice(0, ins.line).reduce((n, l) => n + l.length + 1, 0) + ins.col;
        h.change("justfile", h.text().slice(0, at) + ins.insert + h.text().slice(at));
        await h.send({ type: "focusSection", key: `${m.file}>mod:${name}` });
      } else {
        h.scheduleRender();
      }
      return true;
    }
  };
}

check(
  "New recipe opens the new recipe with its placeholder body selected, wherever it was added",
  async (h) => {
    await h.page.locator('button[title="New recipe in this justfile"]').click();
    await panel(h, "deploy").locator(".panel-body").waitFor();
    await h.until("the selection", () => h.page.evaluate(() => getSelection()?.toString()), (s) => s === "@echo 'TODO: deploy'");
    await h.page.keyboard.type("echo deploying");
    await h.until("typing over it", () => h.text(), (t) => t.endsWith("deploy:\n    echo deploying\n"));
    // In a group, from its chip.
    await panel(h, "check").locator("button.chip", { hasText: "ci" }).click();
    await panel(h, "nightly").locator(".panel-body").waitFor();
    assert.ok(h.text().endsWith("[group('ci')]\nnightly:\n    @echo 'TODO: nightly'\n"));
    // In an imported file, from its section.
    await h.page.locator('button[title="New recipe in common.just"]').click();
    await h.page.locator(`.recipe[data-key="${h.path("common.just")}#fmt-all"] .panel-body`).waitFor();
    assert.ok(h.text("common.just").endsWith("fmt-all:\n    @echo 'TODO: fmt-all'\n"));
  },
  { on: scaffolding(["deploy", "nightly", "fmt-all"]) },
);

check(
  "New module shows its section; a module whose file is missing offers Create file",
  async (h) => {
    await h.page.locator('button[title="New module: a `mod` line and its file"]').click();
    const ops = h.page.locator('[data-section$=">mod:ops"]');
    await ops.locator(".recipe", { hasText: "hello" }).waitFor();
    assert.ok(h.text().startsWith("mod tools\nimport 'common.just'\nmod ops\n"));
    // A `mod` line typed for a file that does not exist yet.
    h.change("justfile", `mod gone\n${h.text()}`);
    const gone = h.page.locator('[data-section$=">mod:gone"]');
    await gone.locator(".chip.missing", { hasText: "not found" }).waitFor();
    await gone.locator("button", { hasText: "Create file" }).click();
    assert.equal(h.last("createFile").path, h.path("gone.just"));
    await gone.locator(".recipe", { hasText: "hello" }).waitFor();
  },
  { on: scaffolding(["ops"]) },
);

check(
  "a narrow window: the toolbar wraps and keeps the toggle in view, and long lines wrap",
  async (h) => {
    const toggle = await h.page.locator(".toggle").boundingBox();
    assert.ok(toggle && toggle.x >= 0 && toggle.x + toggle.width <= 420, `the toggle is in view: ${JSON.stringify(toggle)}`);
    h.change("justfile", h.text().replace("rm -rf $TARGET_DIR/cache", `rm -rf $TARGET_DIR/cache ${"/very/long/path".repeat(12)}`));
    await panel(h, "clean").locator(".panel-head").click();
    await panel(h, "clean").locator(".cm-content", { hasText: "very/long" }).waitFor();
    const overflow = await panel(h, "clean").locator(".cm-scroller").evaluate((e) => e.scrollWidth - e.clientWidth);
    assert.ok(overflow <= 1, `no sideways scrolling: ${overflow}px`);
    const page = await h.page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(page <= 1, `the page does not scroll sideways: ${page}px`);
  },
  { width: 420 },
);

for (const width of [320, 420, 600, 900]) {
  check(
    `heads at ${width}px: nothing overflows, names stay on one line, buttons keep their size`,
    async (h) => {
      // Open the sections so their heads and their recipes' heads are drawn.
      for (const head of await h.page.locator(".section-head[aria-expanded=false]").all()) await head.click();
      await h.page.locator(".section .panel").first().waitFor();
      const problems = await h.page.evaluate(() => {
        const found: string[] = [];
        for (const head of Array.from(document.querySelectorAll<HTMLElement>(".panel-head, .section-head"))) {
          const box = head.getBoundingClientRect();
          const name = head.querySelector<HTMLElement>(".name");
          const label = name?.textContent ?? "?";
          if (head.scrollWidth > head.clientWidth + 1) found.push(`${label}: head overflows by ${head.scrollWidth - head.clientWidth}px`);
          for (const child of Array.from(head.children) as HTMLElement[]) {
            const r = child.getBoundingClientRect();
            if (r.width && (r.left < box.left - 1 || r.right > box.right + 1)) found.push(`${label}: ${child.className} sticks out`);
          }
          if (name) {
            const line = parseFloat(getComputedStyle(name).lineHeight) || 20;
            if (name.getBoundingClientRect().height > line * 1.5) found.push(`${label}: name wraps`);
          }
          for (const btn of Array.from(head.querySelectorAll<HTMLElement>(".panel-actions .btn"))) {
            if (btn.scrollWidth > btn.clientWidth + 1 || btn.getBoundingClientRect().height > 40) found.push(`${label}: button "${btn.title}" is squashed`);
          }
        }
        const page = document.documentElement.scrollWidth - document.documentElement.clientWidth;
        if (page > 1) found.push(`page scrolls sideways by ${page}px`);
        const toolbar = document.querySelector(".toolbar")!.getBoundingClientRect();
        if (toolbar.right > document.documentElement.clientWidth + 1) found.push("toolbar sticks out");
        return found;
      });
      assert.deepEqual(problems, []);
    },
    { width },
  );
}

check(
  "a linter that is not set up: grey statuses and its install button",
  async (h) => {
    await panel(h, "build").locator(".panel-head .status-unknown").waitFor();
    assert.match(await panel(h, "build").locator(".panel-head .status").getAttribute("title") ?? "", /ShellCheck is not set up/);
    await h.page.locator(".plugin button", { hasText: "Install just-shellcheck" }).click();
    assert.deepEqual(h.last("install"), { type: "install", extension: "test.linter", id: "sc" });
  },
  { linter: { state: "missing", summary: "just-shellcheck is not installed", installLabel: "Install just-shellcheck" }, diagnose: () => [] },
);
