# Changelog

## 0.1.0

- Recipes view: every justfile in the workspace, its modules, `[group]`s
  and recipes, with parameters, docs, aliases and the default recipe.
- Run a recipe from the view, the Run Task list or the command palette,
  with prompts for its arguments.
- Go to a recipe's definition, in the justfile or the file it imports.
- Structured view: justfiles open as collapsible recipe panels with a
  tick/warning/error status, inline diagnostics and quick fixes, a Fix
  button per recipe and Fix all, modules and imports as sections with
  Open file, and a Raw | Structured toggle. The raw view shows the whole
  file with problems underlined and explained inline, and each recipe's
  status beside its header. Both views are editable, with VS Code's own undo, save and dirty state.
- New recipe (in the justfile, an imported or module file, or a group) and
  New module (the `mod` line and its file) from the structured view; Create
  file for a module or import whose file is missing.
- Linter plugins: any extension can lint recipes in its languages by
  declaring `contributes.justLinters`. Each recipe's language is worked out
  as just does (`set shell`, shebangs, `[script]`).
- The just-shellcheck extension (a dependency) is the shell plugin. Its
  Install button explains the standard and built-in ShellCheck installs
  and their costs before anything runs.
- The structured view fits any editor size: panels, toolbars and problems
  wrap or shorten to fit narrow, short or zoomed views, following VS Code's
  font size.
- The structured view's header runs the default recipe (▶) and shows the
  justfile's description, from the comment at the top of the file.
