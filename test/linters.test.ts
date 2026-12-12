import { test } from "node:test";
import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  interpreterSettings,
  languageOf,
  linterPlugins,
  normalizeInterpreter,
  pluginFor,
  settingSections,
  shebangProgram,
} from "../src/linters";
import { parseStructure } from "../src/structure";

const shellcheckManifest = {
  contributes: {
    justLinters: [
      {
        id: "shellcheck",
        name: "ShellCheck",
        languages: ["sh", "bash", "dash", "ksh", "busybox"],
        diagnosticSources: ["shellcheck", "just-shellcheck"],
        commands: { status: "justShellcheck.status", install: "justShellcheck.install", lint: "justShellcheck.lint" },
      },
      { id: "broken" },
      { id: "x", name: "X", languages: "python" },
    ],
  },
};

test("reads justLinters entries and skips malformed ones", () => {
  const plugins = linterPlugins("gregoryraymond.just-shellcheck", shellcheckManifest);
  assert.equal(plugins.length, 1);
  assert.deepEqual(plugins[0].commands, {
    status: "justShellcheck.status",
    install: "justShellcheck.install",
    lint: "justShellcheck.lint",
  });
  assert.deepEqual(linterPlugins("x", {}), []);
  assert.deepEqual(linterPlugins("x", undefined), []);
});

test("the just-shellcheck extension's manifest is a valid plugin entry", () => {
  const manifest = path.resolve(__dirname, "../../../just-shellcheck/editors/vscode/package.json");
  if (!fs.existsSync(manifest)) return; // the other repository is not next to this one
  const plugins = linterPlugins("gregoryraymond.just-shellcheck", JSON.parse(fs.readFileSync(manifest, "utf8")));
  assert.equal(plugins.length, 1);
  assert.ok(plugins[0].languages.includes("bash"));
  assert.ok(plugins[0].commands.install && plugins[0].commands.status && plugins[0].commands.lint);
});

test("normalizeInterpreter", () => {
  for (const [p, l] of [
    ["sh", "sh"],
    ["/bin/bash", "bash"],
    ["/usr/bin/python3.12", "python"],
    ["python3", "python"],
    ["C:\\Program Files\\PowerShell\\7\\pwsh.exe", "powershell"],
    ["nodejs", "node"],
    ["nu", "nushell"],
    ["Rscript", "r"],
    ["ruby", "ruby"],
  ]) {
    assert.equal(normalizeInterpreter(p), l, p);
  }
});

test("shebangProgram follows env", () => {
  assert.equal(shebangProgram("#!/usr/bin/env bash"), "bash");
  assert.equal(shebangProgram("#!/usr/bin/env -S python3 -u"), "python3");
  assert.equal(shebangProgram("#! /bin/sh -e"), "/bin/sh");
  assert.equal(shebangProgram("#!/usr/bin/env FOO=1 node"), "node");
});

test("interpreterSettings reads set lines", () => {
  assert.deepEqual(
    interpreterSettings(`set shell := ["bash", "-euo", "pipefail", "-c"]\nset windows-shell := ['pwsh.exe', '-c']\nset script-interpreter := ['python3']\n`),
    { shell: ["bash", "-euo", "pipefail", "-c"], windowsShell: ["pwsh.exe", "-c"], scriptInterpreter: ["python3"] },
  );
});

function lang(src: string, name: string, platform = "linux"): string {
  const lines = src.split("\n");
  const b = parseStructure(src).recipes.find((r) => r.name === name)!;
  return languageOf(lines.slice(b.start, b.end + 1), b.header - b.start, interpreterSettings(src), platform);
}

const src = [
  "set shell := ['bash', '-c']",
  "set windows-shell := ['pwsh.exe', '-c']",
  "set script-interpreter := ['ruby']",
  "",
  "linewise:",
  "    echo hi",
  "",
  "py:",
  "    #!/usr/bin/env python3",
  "    print(1)",
  "",
  "[script('node')]",
  "js:",
  "    console.log(1)",
  "",
  "[script]",
  "rb:",
  "    puts 1",
  "",
  "[private, script('zsh')]",
  "z:",
  "    echo",
].join("\n");

test("languageOf: what just runs each recipe with", () => {
  assert.equal(lang(src, "linewise"), "bash");
  assert.equal(lang(src, "linewise", "win32"), "powershell");
  assert.equal(lang(src, "py"), "python");
  assert.equal(lang(src, "js"), "node");
  assert.equal(lang(src, "rb"), "ruby");
  assert.equal(lang(src, "z"), "zsh");
  assert.equal(lang("r:\n    echo\n", "r"), "sh");
  assert.equal(lang("[script]\nr:\n    echo\n", "r"), "sh");
});

test("pluginFor prefers a working plugin", () => {
  const [sc] = linterPlugins("a", shellcheckManifest);
  const other = { ...sc, id: "other", extension: "b" };
  const pick = pluginFor("bash", [
    { plugin: other, status: { state: "missing", summary: "" } },
    { plugin: sc, status: { state: "ready", summary: "" } },
  ]);
  assert.equal(pick?.plugin.id, "shellcheck");
  assert.equal(pluginFor("zsh", [{ plugin: sc }]), undefined);
});

// Check the languages against what just really runs.
function haveJust(): boolean {
  try {
    execFileSync("just", ["--version"]);
    return true;
  } catch {
    if (process.env.JUST_LINT_REQUIRE_JUST) throw new Error("just is not installed but JUST_LINT_REQUIRE_JUST is set");
    return false;
  }
}

test("agrees with the interpreter just runs", { skip: !haveJust() }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "just-lint-"));
  try {
    // Each recipe prints the program running it.
    const text = [
      "set shell := ['bash', '-c']",
      "set script-interpreter := ['sh', '-eu']",
      "",
      "linewise:",
      "    @echo \"${BASH_VERSION:+bash}\"",
      "",
      "[script]",
      "default-script:",
      "    ps -o comm= -p $$",
      "",
      "[script('bash')]",
      "bash-script:",
      "    echo \"${BASH_VERSION:+bash}\"",
      "",
      "shebang:",
      "    #!/usr/bin/env sh",
      "    ps -o comm= -p $$",
    ].join("\n");
    const jf = path.join(dir, "justfile");
    fs.writeFileSync(jf, text);
    const out = (r: string) => execFileSync("just", ["--justfile", jf, r]).toString().trim();
    assert.equal(lang(text, "linewise"), "bash");
    assert.equal(out("linewise"), "bash");
    assert.equal(lang(text, "bash-script"), "bash");
    assert.equal(out("bash-script"), "bash");
    let ps = true;
    try {
      execFileSync("ps", ["-o", "comm=", "-p", String(process.pid)]);
    } catch {
      ps = false;
    }
    if (ps) {
      assert.equal(lang(text, "default-script"), "sh");
      assert.match(out("default-script"), /^(sh|dash)$/);
      assert.equal(lang(text, "shebang"), "sh");
      assert.match(out("shebang"), /^(sh|dash)$/);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("setting sections of a plugin extension", () => {
  assert.deepEqual(settingSections({ contributes: { configuration: { properties: { "justShellcheck.executablePath": {}, "justShellcheck.shellcheckPath": {} } } } }), ["justShellcheck"]);
  assert.deepEqual(settingSections({ contributes: { configuration: [{ properties: { "a.x": {} } }, { properties: { "b.y": {} } }] } }), ["a", "b"]);
  assert.deepEqual(settingSections({}), []);
});
