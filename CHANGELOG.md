# Changelog

## 0.1.0

- Recipes view: every justfile in the workspace, its modules, `[group]`s
  and recipes, with parameters, docs, aliases and the default recipe.
- Run a recipe from the view, the Run Task list or the command palette,
  with prompts for its arguments.
- Go to a recipe's definition, in the justfile or the file it imports.
- Install shell linting: `cargo install` just-shellcheck, which the
  just-shellcheck extension (a dependency) uses to lint recipes. Choose
  the standard install (uses the `shellcheck` program, offered through your
  package manager) or ShellCheck built in (needs GHC and cabal); the cost
  of each is shown before anything runs.
- Shell linting status from `just-shellcheck --print-backend`: the Recipes
  view says when ShellCheck is missing, and the open justfile is linted as
  soon as linting works.
