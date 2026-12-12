import { test } from "node:test";
import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as path from "node:path";
import * as fs from "node:fs";
import {
  DumpModule,
  DumpParameter,
  Recipe,
  allRecipes,
  buildModule,
  groupsOf,
  imports,
  installArgs,
  installChoices,
  locate,
  parseBackend,
  shellcheckCommands,
  parseDump,
  runArgs,
  signature,
  splitWords,
} from "../src/model";

const param = (name: string, extra: Partial<DumpParameter> = {}): DumpParameter => ({
  name,
  kind: "singular",
  default: null,
  ...extra,
});

function recipe(name: string, extra: Partial<Recipe> = {}): Recipe {
  return { name, path: [name], groups: [], private: false, parameters: [], dependencies: [], aliases: [], isDefault: false, ...extra };
}

const dump: DumpModule = {
  first: "build",
  source: "/p/justfile",
  recipes: {
    build: { name: "build", doc: "Build it", private: false, attributes: [{ group: "dev" }], parameters: [], dependencies: [] },
    test: {
      name: "test",
      doc: null,
      private: false,
      attributes: [{ group: "dev" }, { group: "ci" }, { doc: "x" }],
      parameters: [],
      dependencies: [{ recipe: "build" }],
    },
    deploy: { name: "deploy", doc: null, private: false, attributes: [], parameters: [param("env")], dependencies: [] },
    helper: { name: "helper", doc: null, private: true, attributes: ["private"], parameters: [], dependencies: [] },
    _hidden: { name: "_hidden", doc: null, private: true, attributes: [], parameters: [], dependencies: [] },
  },
  aliases: { b: { name: "b", target: "build" }, bb: { name: "bb", target: "build" } },
  modules: {
    tools: { source: "/p/tools/justfile", recipes: { lint: { name: "lint", doc: null, private: false, attributes: [], parameters: [], dependencies: [] } } },
  },
};

test("groups recipes like just --list: ungrouped first, then groups by name", () => {
  const m = buildModule(dump, "", [], { showPrivate: false });
  assert.deepEqual(
    m.groups.map((g) => [g.name, g.recipes.map((r) => r.name)]),
    [
      [undefined, ["deploy"]],
      ["ci", ["test"]],
      ["dev", ["build", "test"]],
    ],
  );
  const build = m.groups[2].recipes[0];
  assert.equal(build.isDefault, true);
  assert.deepEqual(build.aliases, ["b", "bb"]);
  assert.equal(build.doc, "Build it");
  assert.deepEqual(m.groups[1].recipes[0].dependencies, ["build"]);
});

test("modules nest, with their recipe paths", () => {
  const m = buildModule(dump, "", [], { showPrivate: false });
  assert.equal(m.modules.length, 1);
  assert.equal(m.modules[0].name, "tools");
  assert.deepEqual(m.modules[0].groups[0].recipes[0].path, ["tools", "lint"]);
  assert.equal(m.modules[0].source, "/p/tools/justfile");
});

test("private recipes are hidden unless asked for", () => {
  const names = (showPrivate: boolean) => allRecipes(buildModule(dump, "", [], { showPrivate })).map((r) => r.name).sort();
  assert.deepEqual(names(false), ["build", "deploy", "lint", "test"]);
  assert.deepEqual(names(true), ["_hidden", "build", "deploy", "helper", "lint", "test"]);
});

test("allRecipes lists a recipe in several groups once", () => {
  const all = allRecipes(buildModule(dump, "", [], { showPrivate: false }));
  assert.equal(all.filter((r) => r.name === "test").length, 1);
});

test("groupsOf reads group attributes only", () => {
  assert.deepEqual(groupsOf(["private", { group: "b" }, { doc: "x" }, { group: "a" }]), ["a", "b"]);
});

test("signature looks like just --list", () => {
  assert.equal(
    signature([
      param("target", { default: "release" }),
      param("filter", { default: "", export: true }),
      param("hosts", { kind: "plus" }),
      param("flags", { kind: "star" }),
    ]),
    'target="release" $filter="" +hosts *flags',
  );
  assert.equal(signature([param("force", { long: "force", value: "--force", default: "" })]), '--force force=""');
});

test("runArgs passes positionals in order and stops at the first default", () => {
  const r = recipe("deploy", {
    path: ["tools", "deploy"],
    parameters: [param("env"), param("region", { default: "eu" }), param("hosts", { kind: "star" })],
  });
  assert.deepEqual(runArgs(r, ["prod", "us", ["a", "b c"]]), ["tools", "deploy", "prod", "us", "a", "b c"]);
  // Leaving `region` to its default means the variadic cannot be given either.
  assert.deepEqual(runArgs(r, ["prod", undefined, ["a"]]), ["tools", "deploy", "prod"]);
});

test("runArgs puts options and flags first", () => {
  const r = recipe("clean", {
    parameters: [param("force", { long: "force", value: "--force", default: "" }), param("level", { short: "l", default: "1" }), param("dir")],
  });
  assert.deepEqual(runArgs(r, [true, "3", "out"]), ["clean", "--force", "-l", "3", "out"]);
  assert.deepEqual(runArgs(r, [false, "", "out"]), ["clean", "out"]);
});

test("splitWords honours quotes and backslashes", () => {
  assert.deepEqual(splitWords(`a "b c" 'd e' f\\ g ""`), ["a", "b c", "d e", "f g", ""]);
  assert.deepEqual(splitWords("   "), []);
});

test("imports finds import lines", () => {
  assert.deepEqual(imports("import 'a.just'\nimport? \"b/c.just\"\n  import 'not-top'\nx := 'import'\n"), ["a.just", "b/c.just"]);
});

test("locate finds recipe headers, not assignments or bodies", () => {
  const src = 'build := "x"\n\n# Build\n[group("dev")]\n@build target="r":\n    build again\n\nbuild-all:\n    true\ntest: build\n    true\n';
  assert.equal(locate(src, "build"), 4);
  assert.equal(locate(src, "build-all"), 7);
  assert.equal(locate(src, "test"), 9);
  assert.equal(locate(src, "missing"), undefined);
});

test("installArgs adds the embedded feature only when asked", () => {
  assert.deepEqual(installArgs(false), [
    "install",
    "--locked",
    "--git",
    "https://github.com/gregoryraymond/just-shellcheck",
    "just-shellcheck",
  ]);
  assert.deepEqual(installArgs(true).slice(-2), ["--features", "embedded"]);
});

test("parseBackend reads just-shellcheck --print-backend", () => {
  // Real output of the standard and embedded builds.
  assert.deepEqual(parseBackend(true, "process (shellcheck)\nShellCheck 0.9.0\n"), {
    ok: true,
    kind: "process",
    version: "ShellCheck 0.9.0",
  });
  assert.deepEqual(parseBackend(true, "embedded (linked ShellCheck library)\nShellCheck 0.10.0\n"), {
    ok: true,
    kind: "embedded",
    version: "ShellCheck 0.10.0",
  });
  // Standard build without shellcheck: exit 2, and only the first line.
  assert.equal(parseBackend(false, "process (shellcheck)\n").ok, false);
  // An older just-shellcheck without the flag.
  assert.equal(parseBackend(false, "").ok, false);
});

test("shellcheckCommands knows each platform's package managers", () => {
  assert.equal(shellcheckCommands("darwin")[0].command, "brew install shellcheck");
  assert.equal(shellcheckCommands("win32")[0].command, "winget install --id koalaman.shellcheck --exact");
  assert.deepEqual(
    shellcheckCommands("linux").map((c) => c.tool),
    ["apt-get", "dnf", "pacman", "zypper", "apk", "brew"],
  );
  for (const p of ["darwin", "win32", "linux"]) {
    for (const c of shellcheckCommands(p)) {
      assert.ok(c.command.startsWith(c.tool) || c.command.startsWith(`sudo ${c.tool}`), c.command);
    }
  }
});

test("installChoices spell out the cost of each way", () => {
  const [standard, embedded] = installChoices({ shellcheck: false, ghc: true, cabal: false });
  assert.equal(standard.embedded, false);
  assert.match(standard.detail, /not installed yet/);
  assert.equal(embedded.embedded, true);
  assert.match(embedded.detail, /2-3 GB/);
  assert.match(embedded.detail, /10-30 minutes/);
  assert.match(embedded.detail, /Not found: cabal\./);
  assert.match(installChoices({ shellcheck: true, ghc: true, cabal: true })[0].detail, /already installed/);
  assert.match(installChoices({ shellcheck: true, ghc: true, cabal: true })[1].detail, /GHC and cabal: found\./);
});

// ---- against real just ----------------------------------------------------------

function haveJust(): boolean {
  try {
    execFileSync("just", ["--version"]);
    return true;
  } catch {
    if (process.env.JUST_LINT_REQUIRE_JUST) {
      throw new Error("just is not installed but JUST_LINT_REQUIRE_JUST is set");
    }
    return false;
  }
}

const fixture = path.resolve(__dirname, "../../test/fixtures/basic/justfile");
const dumped = () => execFileSync("just", ["--justfile", fixture, "--dump", "--dump-format", "json"]).toString();
const runJust = (args: string[]) =>
  execFileSync("just", ["--justfile", fixture, ...args], { cwd: path.dirname(fixture) }).toString();

test("reads a real just --dump", { skip: !haveJust() }, () => {
  const m = parseDump(dumped(), { showPrivate: false });
  assert.deepEqual(
    m.groups.map((g) => [g.name, g.recipes.map((r) => r.name)]),
    [
      [undefined, ["clean", "deploy", "fmt"]],
      ["ci", ["test"]],
      ["dev", ["build", "test"]],
    ],
  );
  const build = allRecipes(m).find((r) => r.name === "build")!;
  assert.equal(build.isDefault, true);
  assert.deepEqual(build.aliases, ["b"]);
  assert.equal(build.doc, "Build the project");
  assert.equal(signature(build.parameters), 'target="release" *flags');
  assert.equal(allRecipes(m).find((r) => r.name === "test")!.doc, "Run the tests");
  assert.deepEqual(m.modules.map((x) => [x.name, x.groups[0].recipes.map((r) => r.path.join("::"))]), [["tools", ["tools::lint"]]]);
  assert.equal(signature(allRecipes(m).find((r) => r.name === "clean")!.parameters), '--force force=""');
});

test("the arguments runArgs builds work with just", { skip: !haveJust() }, () => {
  const all = allRecipes(parseDump(dumped(), { showPrivate: false }));
  const get = (n: string) => all.find((r) => r.path.join("::") === n)!;
  assert.equal(runJust(runArgs(get("build"), ["debug", ["--a", "b c"]])), "build debug --a b c\n");
  assert.equal(runJust(runArgs(get("build"), [undefined, ["ignored"]])), "build release \n");
  assert.equal(runJust(runArgs(get("deploy"), ["prod", ["h1", "h2"]])), "deploy prod to h1 h2\n");
  assert.equal(runJust(runArgs(get("clean"), [true])), "clean [--force]\n");
  assert.equal(runJust(runArgs(get("clean"), [false])), "clean []\n");
  assert.equal(runJust(runArgs(get("tools::lint"), [])), "lint\n");
  assert.equal(runJust(runArgs(get("fmt"), [])), "fmt\n");
});

test("every recipe in the dump can be found in the sources", { skip: !haveJust() }, () => {
  const m = parseDump(dumped(), { showPrivate: true });
  for (const r of allRecipes(m)) {
    // Same search as the extension: the module's file, then its imports.
    const queue = [r.source!];
    let found = false;
    while (queue.length && !found) {
      const f = queue.shift()!;
      const text = fs.readFileSync(f, "utf8");
      found = locate(text, r.name) !== undefined;
      queue.push(...imports(text).map((i) => path.resolve(path.dirname(f), i)));
    }
    assert.ok(found, `${r.path.join("::")} not found`);
  }
});
