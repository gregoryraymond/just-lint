import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { moduleInsertion, moduleStarter, nameProblem, recipeInsertion } from "../src/scaffold";
import { parseStructure } from "../src/structure";

function apply(text: string, ins: { line: number; col: number; insert: string }): string {
  const lines = text.split("\n");
  const offset = lines.slice(0, ins.line).reduce((n, l) => n + l.length + 1, 0) + ins.col;
  return text.slice(0, offset) + ins.insert + text.slice(offset);
}

const haveJust = (() => {
  try {
    execFileSync("just", ["--version"]);
    return true;
  } catch {
    if (process.env.JUST_LINT_REQUIRE_JUST) throw new Error("just is required");
    return false;
  }
})();

/** Recipe names just sees in `files` (written to a temporary folder). */
function justRecipes(files: Record<string, string>): string[] {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "just-lint-"));
  for (const [f, t] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), t);
  }
  const out = execFileSync("just", ["--justfile", path.join(dir, "justfile"), "--summary"], { cwd: dir }).toString();
  return out.trim().split(/\s+/).filter(Boolean).sort();
}

test("names: valid, not keywords, not taken", () => {
  const text = "build:\n    true\n\nalias b := build\nmod tools\n";
  assert.equal(nameProblem("test", text, "recipe"), undefined);
  assert.equal(nameProblem("_private-1", text, "recipe"), undefined);
  assert.match(nameProblem("", text, "recipe")!, /name/);
  assert.match(nameProblem("1x", text, "recipe")!, /letters/);
  assert.match(nameProblem("has space", text, "recipe")!, /letters/);
  assert.match(nameProblem("set", text, "recipe")!, /keyword/);
  assert.match(nameProblem("build", text, "recipe")!, /already a recipe/);
  assert.match(nameProblem("b", text, "recipe")!, /alias/);
  assert.match(nameProblem("tools", text, "module")!, /already a module/);
  assert.equal(nameProblem("build", text, "module"), undefined);
});

test("a new recipe goes at the end, after one blank line, with the cursor in its body", () => {
  for (const text of ["build:\n    true\n", "build:\n    true", "build:\n    true\n\n", ""]) {
    const ins = recipeInsertion(text, { name: "deploy", params: "env='dev'", doc: "Ship it", group: "ops" });
    const out = apply(text, ins);
    const lines = out.split("\n");
    assert.equal(lines[ins.headerLine], "deploy env='dev':", JSON.stringify(text));
    assert.equal(lines[ins.bodyLine], "    @echo 'TODO: deploy'");
    assert.deepEqual(lines.slice(ins.headerLine - 2, ins.headerLine), ["# Ship it", "[group('ops')]"]);
    assert.ok(!/\n\n\n/.test(out), "never two blank lines");
    const block = parseStructure(out).recipes.find((r) => r.name === "deploy")!;
    assert.equal(block.header, ins.headerLine);
    assert.equal(block.start, ins.headerLine - 2, "doc and group belong to it");
  }
  const plain = recipeInsertion("a:\n    true\n", { name: "b" });
  assert.equal(apply("a:\n    true\n", plain), "a:\n    true\n\nb:\n    @echo 'TODO: b'\n");
});

test("just reads the new recipe", { skip: !haveJust }, () => {
  const text = "# Build\nbuild:\n    true\n";
  const out = apply(text, recipeInsertion(text, { name: "deploy", params: "env='dev' *hosts", doc: "Ship", group: "it's" }));
  assert.deepEqual(justRecipes({ justfile: out }), ["build", "deploy"]);
});

test("a mod line goes after the other declarations, or at the top", () => {
  const cases: [string, string][] = [
    ["mod a\nimport 'x.just'\n\nbuild:\n    true\n", "mod a\nimport 'x.just'\nmod tools\n\nbuild:\n    true\n"],
    ["build:\n    true\n", "mod tools\n\nbuild:\n    true\n"],
    ["#!/usr/bin/env just\nbuild:\n    true\n", "#!/usr/bin/env just\nmod tools\n\nbuild:\n    true\n"],
    ["\nbuild:\n    true\n", "mod tools\n\nbuild:\n    true\n"],
    ["mod a", "mod a\nmod tools"],
    ["", "mod tools\n"],
  ];
  for (const [text, want] of cases) {
    const ins = moduleInsertion(text, "tools");
    const out = apply(text, ins);
    assert.equal(out, want, JSON.stringify(text));
    assert.equal(out.split("\n")[ins.modLine], "mod tools");
  }
  const doc = moduleInsertion("build:\n    true\n", "tools", "Dev tools");
  assert.equal(apply("build:\n    true\n", doc), "# Dev tools\nmod tools\n\nbuild:\n    true\n");
  assert.equal(doc.modLine, 1);
});

test("just reads the new module, as name.just or name/mod.just", { skip: !haveJust }, () => {
  const text = "build:\n    true\n";
  const out = apply(text, moduleInsertion(text, "tools", "Dev tools"));
  for (const f of ["tools.just", "tools/mod.just"]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "just-lint-"));
    fs.writeFileSync(path.join(dir, "justfile"), out);
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), moduleStarter("tools"));
    const listed = execFileSync("just", ["--justfile", path.join(dir, "justfile"), "--summary"], { cwd: dir }).toString();
    assert.deepEqual(listed.trim().split(/\s+/).sort(), ["build", "tools::hello"], f);
    const ran = execFileSync("just", ["--justfile", path.join(dir, "justfile"), "tools", "hello"], { cwd: dir }).toString();
    assert.equal(ran, "Hello from tools\n");
  }
});
