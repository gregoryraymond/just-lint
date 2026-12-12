# just-lint

A VS Code extension for [just](https://github.com/casey/just): see every
recipe in your justfiles, grouped the way `just --list` groups them, run them
with their arguments, and lint their shell code with
[just-shellcheck](https://github.com/gregoryraymond/just-shellcheck).

## Features

**Recipes view.** The *Just* icon in the activity bar shows every justfile
in the workspace:

- recipes without a group first, then each `[group('name')]` (a recipe in
  several groups is listed in each), then `mod` modules with their own
  recipes;
- each recipe's parameters (`target="release" *flags`) and its doc comment,
  and in the tooltip its aliases, dependencies and groups;
- a star on the default recipe (the one `just` runs with no arguments);
- private recipes (`[private]`, `_name`) hidden unless
  `justLint.showPrivate` is on.

The view refreshes when a justfile (or an imported `.just` file) changes. It
reads recipes with `just --dump --dump-format json`, so it sees exactly what
just sees, imports and modules included; a justfile just cannot parse shows
just's error instead.

**Run recipes.** Click a recipe to go to its definition. The ▶ button runs it,
asking only for arguments without defaults; the second button asks for every
argument (pre-filled with defaults, checking `[arg(pattern=...)]` as you
type, and offering `[arg(long=..., value=...)]` flags as on/off). Recipes run
as VS Code tasks in the terminal, from the justfile's directory. They also
appear under **Terminal → Run Task → just**, and you can define them in
`tasks.json`:

```json
{
  "type": "just",
  "recipe": "test",
  "args": ["test", "--some-arg"]
}
```

**Shell linting.** just-lint depends on the
[just-shellcheck extension](https://github.com/gregoryraymond/just-shellcheck/tree/main/editors/vscode),
installed with it, which shows ShellCheck findings and just-specific lints
on your recipes, with quick fixes. That extension runs the `just-shellcheck`
program; if it is not installed, just-lint offers to install it:

- the **Install Shell Linting** item at the top of the Recipes view, the
  button in its title bar, or the command *just-lint: Install Shell Linting*;
- this runs, in a terminal you can watch,
  `cargo install --locked --git https://github.com/gregoryraymond/just-shellcheck just-shellcheck`.
  It needs Rust's `cargo`; without it you are pointed to
  [rustup.rs](https://rustup.rs). Nothing is downloaded except by cargo,
  and no binaries ship with the extension.

## Requirements

- [just](https://just.systems/man/en/packages.html) on `PATH` (or set
  `justLint.justPath`).
- For shell linting: Rust's `cargo`, to install just-shellcheck once.

## Settings

| Setting | Default | |
|---|---|---|
| `justLint.justPath` | `just` | The `just` executable. |
| `justLint.showPrivate` | `false` | Show private recipes. |
| `justLint.promptToInstallLinter` | `true` | Offer to install just-shellcheck when it is missing. |

Linting itself is configured by the just-shellcheck extension's
`justShellcheck.*` settings; just-lint uses `justShellcheck.executablePath` to
check whether just-shellcheck is installed.

## Development

```sh
npm ci
npm test          # compiles, then runs the tests (some run real `just`)
npx vsce package  # builds just-lint-<version>.vsix
```

The recipe tree, argument handling and source lookup are in `src/model.ts`,
with no VS Code APIs, and are tested against real `just` output in
`test/model.test.ts` (set `JUST_LINT_REQUIRE_JUST=1` to fail rather than skip
when `just` is missing, as CI does). `src/extension.ts` is the VS Code side.

Releases: bump `version` in `package.json`, add a `CHANGELOG.md` entry, and
push a `v<version>` tag; the Publish workflow tests and publishes it (it needs
a `VSCE_PAT` repository secret).

## License

MIT OR Apache-2.0
