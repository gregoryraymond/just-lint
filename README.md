# just-lint

A VS Code extension for [just](https://github.com/casey/just). It opens
justfiles in a structured view: recipes, modules and imports as panels you
can expand, each with a tick, warning or error from its linter. It also lists
every recipe in the workspace and runs recipes with their arguments. Linting
comes from **linter plugins**, one VS Code extension per language;
[just-shellcheck](https://github.com/gregoryraymond/just-shellcheck) is the
plugin for shell recipes.

## Features

**Structured view.** A justfile opens in the structured view:

- each recipe is a panel, collapsed at first, showing its name, parameters,
  doc comment, groups, aliases, language and a status icon:
  - tick: linted, no problems;
  - warning or error: problems found;
  - grey circle: not linted (no plugin for its language, or the plugin is not
    set up);
- the panel buttons run the recipe (▶), run it with arguments, apply its
  safe fixes (**Fix**), and go to it in the text;
- an expanded panel is an editor for the recipe's code, with line numbers and
  shell highlighting. Each problem is underlined and explained under its
  line, with its quick fixes ("Fix: ...", "Disable ... for this line") as
  buttons;
- `mod` modules are sections listing all the recipes they give
  (`just tools ...`), collapsible, with an **Open file** button that opens the
  module's file in its own structured view. `import`ed files are sections
  too, and modules can nest;
- problems outside any recipe (settings, assignments) are listed under
  *Outside recipes*;
- **+ Recipe** in the header adds a recipe to the justfile. It asks for a
  name (checked: valid, not a keyword, not already a recipe or alias),
  parameters and a doc comment. Then it opens the new panel with the
  placeholder body selected, ready to type over. A section's `$(add)` button
  adds one to that imported or module file. Clicking a group chip adds one in
  that `[group]`;
- **+ Module** adds a `mod` line (after the other `mod` and `import` lines)
  and creates the module's file, as `name.just` or `name/mod.just`, with a
  starter recipe. One undo takes back both. A module or import whose file
  does not exist shows **Create file**;
- the header shows the overall status, a ▶ button that runs the default
  recipe (what `just` with no arguments runs), **Fix all**, Expand/Collapse
  all, and the linter plugins this justfile uses, with an install button for
  any that is not set up. Under it is the justfile's description: the comment
  at the top of the file, when a blank line separates it from what follows
  (otherwise it is that recipe's or module's doc);
- the **Raw | Structured** toggle at the top right (also the `$(code)` /
  `$(list-tree)` buttons in the editor title) switches to the **raw view**.
  It shows the whole file with line numbers. Problems are underlined, and
  each message and its quick fixes sit under its line. Each recipe's status
  is beside its header; click it to go back to that recipe's panel. A recipe
  panel's `$(code)` button shows that recipe in the raw view.

Both views are editable. The raw view edits the whole file, and an open
recipe panel edits that recipe's lines. What you type goes straight into
VS Code's document, so undo, redo, save and the unsaved marker work as in the
text editor, and problems update as you type. Edits to an imported or module
file inside the view are saved when you save the justfile. Recipe names,
docs and parameters in the panel headers update when you save, because they
come from `just --dump`. The `$(go-to-file)` button opens the file in VS Code's
text editor.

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

**Linting.** See [Linter plugins](#linter-plugins).

## Linter plugins

just runs recipes in many languages: `sh` by default, whatever
`set shell` names, the program in a `#!` line, or `[script('python3')]`.
just-lint works out each recipe's language the way just does, and gives the
recipe to the linter plugin for that language. Recipes in a language no
plugin covers show a grey circle, and the header lists those languages.

A linter plugin is any VS Code extension that declares
`contributes.justLinters` in its `package.json`. just-lint finds plugins as
extensions are installed and removed.

### ShellCheck (the just-shellcheck extension)

just-lint depends on the
[just-shellcheck extension](https://github.com/gregoryraymond/just-shellcheck/tree/main/editors/vscode),
so VS Code installs it too. It lints `sh`, `bash`, `dash`, `ksh` and
`busybox` recipes: ShellCheck's findings plus just-specific lints, with
quick fixes. It needs the `just-shellcheck` program. When the program is
missing, just-lint shows an **Install just-shellcheck** button (Recipes view,
structured view header, or *just-lint: Set Up a Linter Plugin*). The plugin
then explains the choice:

| | Standard (recommended) | ShellCheck built in |
|---|---|---|
| What runs | the `shellcheck` program | ShellCheck linked into just-shellcheck (`--features embedded`) |
| Install time | a few minutes | 10-30 minutes the first time |
| Also needs | `shellcheck`, which it offers to install with your package manager | GHC and cabal at build time (about 2-3 GB, from ghcup) |
| Afterwards | keep `shellcheck` installed | nothing else |

Both choices install with `cargo install`, in a terminal you can watch. No
binaries ship with either extension. Planned: prebuilt releases with
ShellCheck built in, installed with cargo-binstall.

### Writing a linter plugin

Add this to your extension's `package.json`:

```json
"contributes": {
  "justLinters": [
    {
      "id": "ruff",
      "name": "Ruff",
      "description": "Lints Python recipes",
      "languages": ["python"],
      "diagnosticSources": ["ruff"],
      "commands": {
        "status": "myExt.justStatus",
        "install": "myExt.justInstall",
        "lint": "myExt.justLint"
      }
    }
  ]
}
```

- `languages`: the languages whose recipes you lint. The names are the
  interpreter, normalised: `sh`, `bash`, `zsh`, `fish`, `python` (for
  `python3`, `python3.12`), `node` (for `nodejs`), `powershell` (for `pwsh`),
  `nushell`, `ruby`, `perl`, `r` and so on.
- `commands.status` returns
  `{ state: "ready" | "partial" | "missing", summary, version?, installLabel? }`:
  - `ready`: linting works;
  - `partial`: some checks run (for example, a tool is missing);
  - `missing`: nothing runs. `installLabel` is the install button's text.
- `commands.install` sets up what is missing. Explain the choice and its
  cost, ask before running anything, then return the new status.
- `commands.lint` takes a document URI and lints it now.
- Publish diagnostics on justfiles (and `.just` files) as usual, with
  `vscode.languages.createDiagnosticCollection`. Lint documents as they
  open (`onDidOpenTextDocument`), because the structured view opens
  imported and module files without showing them. Offer fixes as quick
  fixes on those diagnostics. Mark safe fixes `isPreferred`: they are what
  **Fix** and **Fix all** apply.

## Requirements

- [just](https://just.systems/man/en/packages.html) on `PATH` (or set
  `justLint.justPath`).
- For shell linting: Rust's `cargo`, to install just-shellcheck once, and
  either the `shellcheck` program or GHC and cabal (see
  [ShellCheck](#shellcheck-the-just-shellcheck-extension)).

## Settings

| Setting | Default | |
|---|---|---|
| `justLint.justPath` | `just` | The `just` executable. |
| `justLint.showPrivate` | `false` | Show private recipes. |
| `justLint.promptToInstallLinter` | `true` | Offer, once per plugin, to set up a linter plugin that is not ready. |

Each linter plugin has its own settings (`justShellcheck.*` for ShellCheck).
To open justfiles as text by default, use *Reopen Editor With... → Configure
default editor* or `workbench.editorAssociations`.

## Development

```sh
npm ci
npm test          # compiles, then runs the tests (some run real `just`)
npx vsce package  # builds just-lint-<version>.vsix
```

`npm test` includes browser tests for the structured view
(`test/webview.test.ts`). They load the real webview in headless Chromium
with a stand-in for the extension, then type, click, re-render and resize it:
edits and cursors surviving crossed renders, every button's message, the
keyboard and reloads. `test/layout.test.ts` sweeps both views from 160px to
2560px wide, in short windows, and at 10px to 24px fonts, and fails on
anything that overflows, wraps where it should not, or cuts a name short. Chromium comes from
Playwright's cache or a system Chrome; point `CHROMIUM_PATH` at another one.
Without a browser they are skipped, unless `JUST_LINT_REQUIRE_BROWSER=1`.

`npm run test:e2e` runs the end-to-end test. It downloads VS Code, loads
just-lint and the just-shellcheck extension, and drives them with
Playwright: it opens a justfile, waits for real just-shellcheck findings,
then applies a fix and undoes it, edits and saves, uses the raw view and
the title-bar toggle, runs recipes (with arguments too), types in a text
editor beside the view, edits an imported file, adds a recipe and a module,
creates a missing module's file, applies Fix all, and checks the install
button when just-shellcheck is missing. It needs `just`, `shellcheck`, a display (`xvfb-run -a`
on Linux), and a just-shellcheck checkout next to this one (or in
`JUST_SHELLCHECK_REPO`) that is built (`cargo build`) with its extension
compiled (`npm ci && npm run compile` in `editors/vscode`).
`VSCODE_EXECUTABLE` uses a VS Code you already have. `E2E_ARTIFACTS` is a
folder for screenshots. CI runs it on every push.

These files use no VS Code APIs and are tested, some against real `just`
output (set `JUST_LINT_REQUIRE_JUST=1` to fail rather than skip when `just`
is missing, as CI does):

- `src/model.ts`: the recipe tree and arguments;
- `src/structure.ts`: recipe blocks, `mod` and `import` lines in the source;
- `src/linters.ts`: the plugin contract and recipe languages;
- `src/view.ts`: the structured view's model.

These use VS Code:

- `src/plugins.ts`: the plugin host;
- `src/structured.ts`: the structured editor;
- `src/extension.ts`: the Recipes view, tasks and commands.

`webview/structured.js` draws the structured view and `webview/editor.js` is
its editor. Both are bundled with CodeMirror into `media/dist/` at compile.

### Releasing

1. Publish the just-shellcheck extension first: just-lint depends on it, and
   a marketplace refuses an extension whose dependency it does not have.
2. Bump `version` in `package.json` and add a `CHANGELOG.md` entry.
3. Push a `v<version>` tag. The Publish workflow tests it, makes a GitHub
   release with the `.vsix`, and publishes to the Visual Studio Marketplace
   (with a `VSCE_PAT` repository secret) and Open VSX (with `OVSX_PAT`). A
   marketplace whose secret is missing is skipped with a warning.

## License

MIT OR Apache-2.0

The structured view uses [CodeMirror](https://codemirror.net) (MIT) and [Codicons](https://github.com/microsoft/vscode-codicons)
(© Microsoft, font licensed under
[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)).
