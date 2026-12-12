# Changelog

## 0.1.0

- Recipes view: every justfile in the workspace, its modules, `[group]`s
  and recipes, with parameters, docs, aliases and the default recipe.
- Run a recipe from the view, the Run Task list or the command palette,
  with prompts for its arguments.
- Go to a recipe's definition, in the justfile or the file it imports.
- Install shell linting: `cargo install` just-shellcheck, which the
  just-shellcheck extension (a dependency) uses to lint recipes.
