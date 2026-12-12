import { test } from "node:test";
import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { blockAt, parseStructure } from "../src/structure";

const src = [
  "# Development tasks", // 0
  "", // 1
  "set shell := ['bash', '-c']", // 2
  "mod tools", // 3
  "mod? docs 'documentation/justfile'", // 4
  "import 'common.just'", // 5
  "import? \"local.just\"", // 6
  "version := `git describe`", // 7
  "x:='y'", // 8
  "", // 9
  "# Build it", // 10
  "[group('dev')]", // 11
  "build target=\"a:b\" \\", // 12
  "      *flags: (dep 'x:y')", // 13
  "    cargo build", // 14
  "", // 15
  "    # still the body", // 16
  "", // 17
  "@quiet:", // 18
  "", // 19
  "[private]", // 20
  "", // 21
  "detached:", // 22
  "  #!/usr/bin/env bash", // 23
  "  echo hi", // 24
  "alias b := build", // 25
  "export FOO := 'bar'", // 26
  "set-up:", // 27
  "    true", // 28
].join("\n");

test("finds recipe blocks with their comments and attributes", () => {
  const s = parseStructure(src);
  assert.deepEqual(
    s.recipes.map((r) => [r.name, r.start, r.header, r.headerEnd, r.end, r.quiet]),
    [
      ["build", 10, 12, 13, 16, false],
      ["quiet", 18, 18, 18, 18, true],
      // A blank line detaches `[private]`.
      ["detached", 22, 22, 22, 24, false],
      ["set-up", 27, 27, 27, 28, false],
    ],
  );
});

test("finds modules and imports", () => {
  const s = parseStructure(src);
  assert.deepEqual(s.modules, [
    { name: "tools", line: 3, optional: false, path: undefined },
    { name: "docs", line: 4, optional: true, path: "documentation/justfile" },
  ]);
  assert.deepEqual(s.imports, [
    { path: "common.just", line: 5, optional: false },
    { path: "local.just", line: 6, optional: true },
  ]);
});

test("blockAt maps a line to its recipe", () => {
  const blocks = parseStructure(src).recipes;
  assert.equal(blockAt(blocks, 11)?.name, "build");
  assert.equal(blockAt(blocks, 15)?.name, "build");
  assert.equal(blockAt(blocks, 2), undefined);
  assert.equal(blockAt(blocks, 24)?.name, "detached");
});

test("CRLF line endings", () => {
  assert.deepEqual(parseStructure("a:\r\n    x\r\nb:\r\n").recipes.map((r) => [r.name, r.end]), [["a", 1], ["b", 2]]);
});

// The recipe names it finds are the ones just finds.
function haveJust(): boolean {
  try {
    execFileSync("just", ["--version"]);
    return true;
  } catch {
    if (process.env.JUST_LINT_REQUIRE_JUST) throw new Error("just is not installed but JUST_LINT_REQUIRE_JUST is set");
    return false;
  }
}

test("agrees with just on recipe names", { skip: !haveJust() }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "just-lint-"));
  try {
    const text = src.replace("mod tools\n", "").replace("mod? docs 'documentation/justfile'\n", "")
      .replace("import 'common.just'\n", "").replace("import? \"local.just\"\n", "")
      .replace("version := `git describe`", "version := 'v1'")
      // just rejects an attribute followed by a blank line.
      .replace("[private]\n\n", "") + "\ndep x:\n    true\n";
    fs.writeFileSync(path.join(dir, "justfile"), text);
    const dump = JSON.parse(execFileSync("just", ["--justfile", path.join(dir, "justfile"), "--dump", "--dump-format", "json"]).toString());
    const ours = parseStructure(text).recipes.map((r) => r.name).sort();
    assert.deepEqual(ours, Object.keys(dump.recipes).sort());
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
