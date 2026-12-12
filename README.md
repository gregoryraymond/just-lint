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

**Shell linting.** See [below](#shell-linting): one click installs
just-shellcheck, and you choose how it gets ShellCheck.

## Shell linting

just-lint depends on the
[just-shellcheck extension](https://github.com/gregoryraymond/just-shellcheck/tree/main/editors/vscode),
which VS Code installs with it. That extension does the linting: ShellCheck's
findings and just-specific lints on your recipes, with quick fixes. It runs
the `just-shellcheck` program, and just-lint gets that program working:

- **Install shell linting** at the top of the Recipes view (or the title bar
  button, or the command *just-lint: Install Shell Linting*) installs
  `just-shellcheck` with Rust's `cargo`, in a terminal you can watch. Without
  `cargo` you are pointed to [rustup.rs](https://rustup.rs).
- You choose how just-shellcheck gets **ShellCheck**, which does the shell
  checks:

  | | Standard (recommended) | ShellCheck built in |
  |---|---|---|
  | What runs | the `shellcheck` program | ShellCheck linked into just-shellcheck (`--features embedded`) |
  | Install time | a few minutes | 10-30 minutes the first time |
  | Also needs | `shellcheck`, which just-lint offers to install with your package manager (`brew`, `winget`, `scoop`, `choco`, `apt-get`, `dnf`, `pacman`, `zypper`, `apk`) | GHC and cabal at build time (about 2-3 GB, from [ghcup](https://www.haskell.org/ghcup/)); ShellCheck and about 40 Haskell packages are compiled |
  | Afterwards | keep `shellcheck` installed and up to date | nothing else to install |
  | Platforms | everywhere ShellCheck runs | tested on Linux |

  Either way every command is shown before it runs, and nothing is
  downloaded except by cargo and your package manager: no binaries ship with
  the extension.
- Once it works, just-lint says so (`Shell linting is on: ShellCheck 0.10.0
  (built in)`) and lints the open justfile straight away. If
  just-shellcheck is installed but cannot find ShellCheck, only its own just
  lints run; the Recipes view says so and offers to install ShellCheck.

just-lint checks this with `just-shellcheck --print-backend`, using the
just-shellcheck extension's `justShellcheck.executablePath` and
`justShellcheck.shellcheckPath` settings.

Planned: prebuilt just-shellcheck releases with ShellCheck built in,
installed with [cargo-binstall](https://github.com/cargo-bins/cargo-binstall),
so the built-in option no longer needs the Haskell toolchain.

## Requirements

- [just](https://just.systems/man/en/packages.html) on `PATH` (or set
  `justLint.justPath`).
- For shell linting: Rust's `cargo`, to install just-shellcheck once, and
  either the `shellcheck` program or GHC and cabal (see
  [Shell linting](#shell-linting)).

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
