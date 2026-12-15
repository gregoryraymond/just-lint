import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as path from "node:path";
import { linterPlugins, LinterStatus } from "../src/linters";
import { buildModule, DumpModule } from "../src/model";
import { ActionView, actionMatchesCode, buildView, fileDoc, FileInfo, filesNeeded, moduleCandidates, PlainDiag } from "../src/view";

const root = "/p/justfile";
const files: Record<string, string> = {
  [root]: [
    "set shell := ['bash', '-c']", // 0
    "mod tools", // 1
    "import 'common.just'", // 2
    "", // 3
    "# Build it", // 4
    "build:", // 5
    "    cargo build", // 6
    "", // 7
    "py:", // 8
    "    #!/usr/bin/env python3", // 9
    "    print(1)", // 10
  ].join("\n"),
  "/p/common.just": "fmt:\n    cargo fmt\n",
  "/p/tools.just": "lint:\n    echo $1\n",
};

const diag = (id: string, line: number, severity: PlainDiag["severity"], extra: Partial<PlainDiag> = {}): PlainDiag => ({
  id,
  line,
  col: 4,
  endLine: line,
  endCol: 9,
  severity,
  code: "SC2086",
  message: "Double quote to prevent globbing\nhelp: quote it",
  ...extra,
});

const diags: Record<string, PlainDiag[]> = {
  [root]: [diag("a", 6, "warning"), diag("top", 0, "info", { code: "JS024" })],
  "/p/tools.just": [diag("b", 1, "error")],
};

const file = (p: string): FileInfo | undefined =>
  files[p] === undefined ? undefined : { path: p, text: files[p], diagnostics: diags[p] ?? [] };

const actions = (id: string): ActionView[] => (id === "a" ? [{ id: "fix-a", title: "Fix: quote it", preferred: true }] : []);

const plugin = linterPlugins("gregoryraymond.just-shellcheck", {
  contributes: { justLinters: [{ id: "shellcheck", name: "ShellCheck", languages: ["sh", "bash"], diagnosticSources: ["shellcheck"] }] },
})[0];

const dump: DumpModule = {
  first: "build",
  source: root,
  recipes: {
    build: { name: "build", doc: "Build it", private: false, attributes: [{ group: "dev" }], parameters: [], dependencies: [] },
    py: { name: "py", doc: null, private: false, attributes: [], parameters: [], dependencies: [] },
    fmt: { name: "fmt", doc: null, private: false, attributes: [], parameters: [], dependencies: [] },
  },
  modules: {
    tools: {
      source: "/p/tools.just",
      recipes: {
        lint: { name: "lint", doc: null, private: false, attributes: [], parameters: [{ name: "x", kind: "singular", default: null }], dependencies: [] },
      },
    },
  },
};

function view(status: LinterStatus | undefined, withDump = true) {
  return buildView({
    root: file(root)!,
    dump: withDump ? buildModule(dump, "", [], { showPrivate: true }) : undefined,
    dirty: false,
    plugins: [{ plugin, status }],
    file,
    actions,
  });
}

const ready: LinterStatus = { state: "ready", summary: "ShellCheck 0.10.0" };

test("recipes of the file, in source order, with what just says about them", () => {
  const v = view(ready);
  assert.deepEqual(v.recipes.map((r) => r.name), ["build", "py"]);
  const build = v.recipes[0];
  assert.equal(build.doc, "Build it");
  assert.deepEqual(build.groups, ["dev"]);
  assert.equal(build.isDefault, true);
  assert.equal(build.line, 5);
  assert.deepEqual(build.lines.map((l) => l.n), [4, 5, 6]);
});

test("status per recipe comes from its language's linter", () => {
  const v = view(ready);
  const [build, py] = v.recipes;
  assert.equal(build.language, "bash");
  assert.equal(build.linter, "ShellCheck");
  assert.equal(build.status, "warning");
  assert.equal(build.fixable, 1);
  // No plugin lints python: not a tick.
  assert.equal(py.language, "python");
  assert.equal(py.linted, false);
  assert.equal(py.status, "unknown");
  assert.deepEqual(v.uncovered, ["python"]);
  // Nothing linted until the linter works.
  assert.equal(view({ state: "missing", summary: "" }).recipes[0].linted, false);
});

test("diagnostics show under their line, with help and fixes", () => {
  const line = view(ready).recipes[0].lines.find((l) => l.n === 6)!;
  assert.deepEqual(line.diags, [
    {
      id: "a",
      severity: "warning",
      code: "SC2086",
      message: "Double quote to prevent globbing",
      help: "quote it",
      startCol: 4,
      endCol: 9,
      actions: [{ id: "fix-a", title: "Fix: quote it", preferred: true }],
    },
  ]);
  assert.deepEqual(view(ready).topLevel.map((l) => [l.n, l.diags[0].code]), [[0, "JS024"]]);
});

test("imports and modules are sections with their own recipes", () => {
  const v = view(ready);
  assert.deepEqual(
    v.sections.map((s) => [s.kind, s.title, s.subtitle, s.file, s.recipes.map((r) => r.path.join(" "))]),
    [
      ["import", "common.just", "common.just", "/p/common.just", ["fmt"]],
      ["module", "tools", "tools.just", "/p/tools.just", ["tools lint"]],
    ],
  );
  const tools = v.sections[1];
  assert.equal(tools.status, "error");
  assert.equal(tools.recipes[0].signature, "x");
  // Modules have their own settings: tools.just has no `set shell`, so sh.
  assert.equal(tools.recipes[0].language, "sh");
  // Imports share the justfile's.
  assert.equal(v.sections[0].recipes[0].language, "bash");
  assert.deepEqual(v.counts, { errors: 1, warnings: 1, infos: 1 });
  assert.equal(v.status, "error");
});

test("works from the source alone when just --dump fails", () => {
  const v = view(ready, false);
  assert.deepEqual(v.recipes.map((r) => [r.name, r.known]), [["build", false], ["py", false]]);
  assert.equal(v.sections[1].file, "/p/tools.just");
  assert.deepEqual(v.sections[1].recipes[0].path, ["tools", "lint"]);
});

test("plugins say whether this file needs them", () => {
  const v = view(ready);
  assert.deepEqual(v.plugins.map((p) => [p.name, p.state, p.used]), [["ShellCheck", "ready", true]]);
});

test("filesNeeded and module candidates", () => {
  assert.deepEqual(moduleCandidates("/p", "tools"), ["/p/tools.just", "/p/tools/mod.just", "/p/tools/justfile", "/p/tools/.justfile"]);
  assert.equal(moduleCandidates("/p", "d", "docs/x.just")[0], path.resolve("/p/docs/x.just"));
  assert.deepEqual(filesNeeded(file(root)!, undefined, file).sort(), [
    "/p/common.just",
    "/p/tools.just",
    "/p/tools/.justfile",
    "/p/tools/justfile",
    "/p/tools/mod.just",
  ]);
});

test("the raw mode has every line of the file, its problems, and each recipe's status", () => {
  const v = view(ready);
  assert.equal(v.raw.length, files[root].split("\n").length);
  assert.deepEqual(
    v.raw.filter((l) => l.diags.length).map((l) => [l.n, l.diags.map((d) => d.id)]),
    [
      [0, ["top"]],
      [6, ["a"]],
    ],
  );
  assert.deepEqual(v.raw[6].diags[0].actions, [{ id: "fix-a", title: "Fix: quote it", preferred: true }]);
  assert.deepEqual(
    v.headers.map((x) => [x.line, x.name, x.status]),
    [
      [5, "build", "warning"],
      [8, "py", "unknown"],
    ],
  );
});

test("quick fixes without their diagnostics go to the diagnostic their title names", () => {
  const near = ["SC2086", "JS003 undefined-variable"];
  assert.equal(actionMatchesCode("Fix: apply the fix for SC2086", "SC2086", near), true);
  assert.equal(actionMatchesCode("Disable SC2086 for this line", "JS003 undefined-variable", near), false);
  assert.equal(actionMatchesCode("Disable JS003 for recipe `x`", "JS003 undefined-variable", near), true);
  // No code named: every diagnostic there.
  assert.equal(actionMatchesCode("Quote it", "SC2086", near), true);
  // A longer code is not a match for a shorter one.
  assert.equal(actionMatchesCode("Disable SC20860 for this line", "SC2086", ["SC2086"]), true);
  assert.equal(actionMatchesCode("Disable SC20860 for this line", "SC2086", ["SC2086", "SC20860"]), false);
});

test("the heading runs the default recipe; a module's default does not count", () => {
  const v = view(ready);
  assert.deepEqual(v.defaultRecipe, { key: v.recipes[0].key, name: "build" });
  assert.equal(view(ready, false).defaultRecipe, undefined);
});

test("the file's description is the comment at its top, unless it documents the line under it", () => {
  const doc = (text: string) => fileDoc(text.split("\n"));
  assert.equal(doc("# Tasks for the\n# demo project\n\nbuild:\n    true"), "Tasks for the demo project");
  assert.equal(doc("#!/usr/bin/env just --justfile\n\n# Tasks\n"), "Tasks");
  assert.equal(doc("# One\n#\n# Two\n\nbuild:"), "One\nTwo");
  // Directives are not part of it.
  assert.equal(doc("# just-shellcheck: allow(noisy-echo)\n# Tasks\n# vim: set ft=just:\n\nx:"), "Tasks");
  // A recipe's or a module's doc, and no comment at all.
  assert.equal(doc("# Build it\nbuild:\n    true"), undefined);
  assert.equal(doc("# The tools\nmod tools"), undefined);
  assert.equal(doc("set shell := ['bash', '-c']\n# Later\n\nx:"), undefined);
  assert.equal(doc("# just-shellcheck: allow(all)\n\nx:"), undefined);
  assert.equal(doc(files[root]), undefined);
});
