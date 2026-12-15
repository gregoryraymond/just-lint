// The structured justfile view. The extension posts a view model
// (see src/view.ts); this draws it, and sends back what the user clicks and
// types. Bundled with CodeMirror into media/dist/structured.js.
// @ts-check
import { createEditor } from "./editor.js";

// The nonce of this script, for the editor's styles (the page's CSP).
const nonce = document.currentScript ? /** @type {HTMLScriptElement} */ (document.currentScript).nonce : undefined;

(function () {
  // @ts-ignore: provided by VS Code in webviews.
  const vscode = acquireVsCodeApi();
  const app = /** @type {HTMLElement} */ (document.getElementById("app"));

  /** Panels the user opened (recipes) or closed (sections), kept across reloads. */
  const saved = vscode.getState() || {};
  const openRecipes = new Set(saved.openRecipes || []);
  const closedSections = new Set(saved.closedSections || []);
  /** "structured": recipe panels; "raw": the whole file with its problems inline. */
  let mode = saved.mode === "raw" ? "raw" : "structured";
  /** Scroll positions of each mode. */
  const scroll = { structured: 0, raw: 0, ...(saved.scroll || {}) };
  /** A line to scroll to and flash after the next draw (raw mode). */
  let reveal = null;
  let revealSelects = false;
  /** A new recipe to open, with the cursor in its body, once a render has it. */
  let pendingRecipe = null;
  /** A new module's section to show once a render has it. */
  let pendingSection = null;
  let view = null;

  function persist() {
    vscode.setState({ openRecipes: [...openRecipes], closedSections: [...closedSections], mode, scroll });
  }

  function save() {
    scroll[mode] = window.scrollY;
    persist();
  }

  function setMode(next, line) {
    if (next !== mode) {
      save();
      mode = next;
      post({ type: "mode", mode });
    }
    reveal = line === undefined ? null : line;
    persist();
    draw();
    if (reveal === null) window.scrollTo(0, scroll[mode]);
  }
  window.addEventListener("scroll", () => save(), { passive: true });

  function post(message) {
    vscode.postMessage(message);
  }

  /**
   * Make an element. `attrs` may hold `class`, `title`, `onclick`, ...; children
   * are nodes or strings (added as text, never as HTML).
   */
  function h(tag, attrs, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === undefined || v === null || v === false) continue;
      if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
      else if (k === "class") el.className = v;
      else el.setAttribute(k, v === true ? "" : String(v));
    }
    for (const c of children.flat()) {
      if (c === undefined || c === null || c === false) continue;
      el.append(typeof c === "string" ? document.createTextNode(c) : c);
    }
    return el;
  }

  function icon(name, cls) {
    return h("span", { class: `codicon codicon-${name}${cls ? " " + cls : ""}`, "aria-hidden": "true" });
  }

  /** A button that does not toggle the panel it sits in. */
  function button(label, iconName, title, onclick, cls) {
    return h(
      "button",
      {
        class: `btn${cls ? " " + cls : ""}${label ? "" : " icon-only"}`,
        title,
        "aria-label": title,
        onclick: (e) => {
          e.stopPropagation();
          onclick();
        },
        onkeydown: (e) => e.stopPropagation(),
      },
      iconName ? icon(iconName) : null,
      label ? h("span", {}, label) : null,
    );
  }

  const STATUS_ICON = { ok: "pass-filled", warning: "warning", error: "error", unknown: "circle-large-outline" };

  function plural(n, word) {
    return `${n} ${word}${n === 1 ? "" : "s"}`;
  }

  function countsText(c) {
    const parts = [];
    if (c.errors) parts.push(plural(c.errors, "error"));
    if (c.warnings) parts.push(plural(c.warnings, "warning"));
    if (c.infos) parts.push(plural(c.infos, "suggestion"));
    return parts.join(", ");
  }

  function statusTitle(status, counts, notLinted) {
    if (status === "unknown") return notLinted;
    if (status === "ok") return counts.infos ? `No problems (${plural(counts.infos, "suggestion")})` : "No problems";
    return countsText(counts);
  }

  function statusIcon(status, title) {
    return h("span", { class: `status status-${status}`, title, role: "img", "aria-label": title }, icon(STATUS_ICON[status]));
  }

  function recipeNotLinted(r) {
    if (!r.linter) return `Not linted: no linter plugin for ${r.language} is installed`;
    return `Not linted: ${r.linter} is not set up`;
  }

  // ---- editable code with diagnostics ---------------------------------------------

  const SEVERITY_ICON = { error: "error", warning: "warning", info: "info", hint: "lightbulb" };

  function diagRow(d) {
    const actions = [...d.actions].sort((a, b) => Number(b.preferred) - Number(a.preferred));
    return h(
      "div",
      { class: `diag diag-${d.severity}` },
      h(
        "div",
        { class: "diag-body" },
        h(
          "div",
          { class: "diag-message" },
          icon(SEVERITY_ICON[d.severity], `sev-${d.severity}`),
          h("span", { class: "diag-text" }, d.message),
          d.code ? h("span", { class: "chip code" }, d.code) : null,
        ),
        d.help ? h("div", { class: "diag-help" }, `help: ${d.help}`) : null,
        actions.length
          ? h(
              "div",
              { class: "diag-actions" },
              actions.map((a) =>
                button(a.title, a.preferred ? "wrench" : "lightbulb", a.title, () => post({ type: "action", id: a.id }), a.preferred ? "primary" : "secondary"),
              ),
            )
          : null,
      ),
    );
  }

  /** The diagnostics under one line, shown as a block in the editor. */
  function diagBlock(diags) {
    return h("div", { class: "diags" }, diags.map(diagRow));
  }

  /** A recipe's status beside its header line (raw mode): click for its panel. */
  function headerIcon(header) {
    return h(
      "a",
      {
        href: "#",
        class: `status status-${header.status}`,
        title: `${header.name}: ${statusTitle(header.status, header.counts, "not linted")}. Show its panel`,
        onmousedown: (e) => e.preventDefault(),
        onclick: (e) => {
          e.preventDefault();
          openRecipes.add(header.key);
          setMode("structured");
          const el = app.querySelector(`[data-key="${CSS.escape(header.key)}"]`);
          if (el) el.scrollIntoView({ block: "start" });
        },
      },
      icon(STATUS_ICON[header.status]),
    );
  }

  /**
   * Live editors by key ("raw", a recipe's key, or "top:file:line"), kept
   * across draws so typing is not interrupted. `pending` counts edits sent but
   * not yet applied; until they are, and until the document reaches
   * `minVersion`, the editor keeps its own text.
   */
  const editors = new Map();
  let nextId = 1;
  /** Document versions of the view's files, from the last render. */
  let versions = {};
  /** Imported and module files with unsaved edits (saved with the justfile). */
  let unsaved = [];
  /** Editors the current draw uses (the rest are destroyed). */
  let used = new Set();

  /** An editor for `lines` (LineViews) of `file`; `headers` makes it the raw one. */
  function editorFor(key, file, lines, headers) {
    const text = lines.map((l) => l.text).join("\n");
    const info = { first: lines.length ? lines[0].n : 0, lines, headers: headers || [] };
    used.add(key);
    let e = editors.get(key);
    if (e && e.file !== file) {
      e.ed.destroy();
      e = undefined;
    }
    if (!e) {
      const rec = { id: nextId++, file, first: info.first, pending: 0, minVersion: 0, ed: null };
      rec.ed = createEditor({
        text,
        info,
        raw: !!headers,
        nonce,
        renderDiags: diagBlock,
        statusIcon: headerIcon,
        onEdit: (changes) => {
          rec.pending++;
          post({ type: "edit", id: rec.id, file, changes });
        },
      });
      editors.set(key, rec);
      e = rec;
    } else if (!e.pending && (versions[file] ?? 0) >= e.minVersion) {
      e.first = info.first;
      e.ed.update(text, info);
    }
    return h("div", { class: `code${headers ? " raw" : ""}` }, e.ed.view.dom);
  }

  /** Every recipe in the view. */
  function allRecipes(sc) {
    return [...sc.recipes, ...sc.sections.flatMap(allRecipes)];
  }

  /**
   * A recipe's key is its file and name: when an edit renames it, move its
   * editor (and open panel) to the recipe that now starts on the same line.
   */
  function rekey(v) {
    const recipes = allRecipes(v);
    const keys = new Set(recipes.map((r) => r.key));
    for (const [k, e] of [...editors]) {
      if (k === "raw" || k.startsWith("top:") || keys.has(k)) continue;
      const moved = recipes.find((r) => r.file === e.file && r.lines.length && r.lines[0].n === e.first && !editors.has(r.key));
      if (!moved) continue;
      editors.delete(k);
      editors.set(moved.key, e);
      if (openRecipes.delete(k)) openRecipes.add(moved.key);
    }
  }

  // ---- recipes ------------------------------------------------------------------------

  function recipePanel(r) {
    const isOpen = openRecipes.has(r.key);
    const notLinted = recipeNotLinted(r);
    const head = h(
      "div",
      {
        class: "panel-head",
        role: "button",
        tabindex: "0",
        "aria-expanded": String(isOpen),
        onclick: () => toggleRecipe(r.key),
        onkeydown: (e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            toggleRecipe(r.key);
          }
        },
      },
      icon(isOpen ? "chevron-down" : "chevron-right", "chevron"),
      statusIcon(r.status, statusTitle(r.status, r.counts, notLinted)),
      h("span", { class: "name" }, r.name),
      r.isDefault ? h("span", { class: "flag", title: "Default recipe: `just` with no arguments runs it" }, icon("star-full")) : null,
      r.private ? h("span", { class: "flag", title: "Private: not listed by `just --list`" }, icon("lock")) : null,
      r.signature ? h("code", { class: "signature" }, r.signature) : null,
      h("span", { class: "chip lang", title: r.linter ? `Linted by ${r.linter}` : "No linter plugin for this language" }, r.language),
      r.groups.map((g) =>
        h(
          "button",
          {
            class: "chip group",
            title: `Group ${g}: click to add a new recipe to it`,
            onclick: (e) => {
              e.stopPropagation();
              post({ type: "newRecipe", file: r.file, group: g });
            },
            onkeydown: (e) => e.stopPropagation(),
          },
          g,
        ),
      ),
      r.aliases.length ? h("span", { class: "muted aliases", title: "Aliases" }, `alias ${r.aliases.join(", ")}`) : null,
      r.doc ? h("span", { class: "doc" }, r.doc) : h("span", { class: "doc" }),
      h(
        "span",
        { class: "panel-actions" },
        r.counts.errors + r.counts.warnings ? h("span", { class: "muted counts" }, countsText(r.counts)) : null,
        r.fixable ? button(`Fix ${r.fixable}`, "wrench", `Apply ${plural(r.fixable, "safe fix")} in ${r.name}`, () => post({ type: "fix", key: r.key }), "primary") : null,
        button("", "play", `Run: just ${r.path.join(" ")}`, () => post({ type: "run", key: r.key, prompt: false })),
        r.signature ? button("", "debug-alt", "Run with arguments…", () => post({ type: "run", key: r.key, prompt: true })) : null,
        r.file === view.file
          ? button("", "code", "Show the recipe in the raw view", () => setMode("raw", r.line))
          : button("", "go-to-file", "Open the recipe in its file", () => post({ type: "goto", file: r.file, line: r.line })),
      ),
    );
    const panel = h("div", { class: `panel recipe${isOpen ? " open" : ""}`, "data-key": r.key }, head);
    if (isOpen) {
      const notes = [];
      if (!r.known) notes.push(h("div", { class: "note" }, icon("info"), " Not in `just --dump` yet: save the file to update its details."));
      if (r.dependencies.length) notes.push(h("div", { class: "muted deps" }, icon("arrow-right"), ` Runs first: ${r.dependencies.join(", ")}`));
      if (r.status === "unknown") notes.push(h("div", { class: "muted" }, icon("circle-large-outline"), ` ${notLinted}.`));
      panel.append(h("div", { class: "panel-body" }, notes, editorFor(r.key, r.file, r.lines)));
    }
    return panel;
  }

  function toggleRecipe(key) {
    if (openRecipes.has(key)) openRecipes.delete(key);
    else openRecipes.add(key);
    save();
    draw();
  }

  // ---- modules and imports ---------------------------------------------------------

  function sectionPanel(s) {
    const isOpen = !closedSections.has(s.key);
    const toggle = () => {
      if (isOpen) closedSections.add(s.key);
      else closedSections.delete(s.key);
      save();
      draw();
    };
    const empty = !s.recipes.length && !s.sections.length;
    const head = h(
      "div",
      {
        class: "section-head",
        role: "button",
        tabindex: "0",
        "aria-expanded": String(isOpen),
        onclick: toggle,
        onkeydown: (e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            toggle();
          }
        },
      },
      icon(isOpen ? "chevron-down" : "chevron-right", "chevron"),
      statusIcon(s.status, s.file ? statusTitle(s.status, s.counts, "Not every recipe here is linted") : "File not found"),
      icon(s.kind === "module" ? "package" : "file-symlink-file", "kind"),
      h("span", { class: "name" }, s.kind === "module" ? s.title : `import ${s.title}`),
      s.kind === "module" ? h("span", { class: "muted hint" }, `just ${s.path.join(" ")} …`) : null,
      h("span", { class: "muted subtitle" }, s.subtitle),
      s.file && unsaved.includes(s.file) ? h("span", { class: "chip dirty", title: "Saved when you save the justfile" }, "unsaved") : null,
      s.doc ? h("span", { class: "doc" }, s.doc) : h("span", { class: "doc" }),
      h(
        "span",
        { class: "panel-actions" },
        s.counts.errors + s.counts.warnings ? h("span", { class: "muted counts" }, countsText(s.counts)) : null,
        h("span", { class: "chip recipes" }, plural(countRecipes(s), "recipe")),
        s.file ? button("", "add", `New recipe in ${s.subtitle}`, () => post({ type: "newRecipe", file: s.file })) : null,
        s.file
          ? button("Open file", "go-to-file", `Open ${s.subtitle}`, () => post({ type: "goto", file: s.file }))
          : h("span", { class: "chip missing" }, "not found"),
        !s.file && s.missing
          ? button("Create file", "new-file", `Create ${s.subtitle}`, () => post({ type: "createFile", path: s.missing, kind: s.kind, title: s.title }), "primary")
          : null,
      ),
    );
    const section = h("div", { class: `section ${s.kind}${isOpen ? " open" : ""}`, "data-section": s.key }, head);
    if (isOpen) {
      section.append(
        h(
          "div",
          { class: "section-body" },
          empty ? h("div", { class: "muted empty" }, s.file ? "No recipes." : "This file was not found.") : null,
          s.recipes.map(recipePanel),
          s.sections.map(sectionPanel),
        ),
      );
    }
    return section;
  }

  function countRecipes(s) {
    return s.recipes.length + s.sections.reduce((n, x) => n + countRecipes(x), 0);
  }

  function everyKey(sc, out) {
    for (const r of sc.recipes) out.recipes.push(r.key);
    for (const s of sc.sections) {
      out.sections.push(s.key);
      everyKey(s, out);
    }
    return out;
  }

  // ---- the header -------------------------------------------------------------------

  function toolbar(v) {
    const notLinted = v.uncovered.length
      ? `Not linted: no linter plugin for ${v.uncovered.join(", ")}`
      : "Not linted: a linter plugin is not set up";
    const expandAll = () => {
      const keys = everyKey(v, { recipes: [], sections: [] });
      keys.recipes.forEach((k) => openRecipes.add(k));
      closedSections.clear();
      save();
      draw();
    };
    const collapseAll = () => {
      openRecipes.clear();
      save();
      draw();
    };
    return h(
      "header",
      { class: "toolbar" },
      h(
        "div",
        { class: "title" },
        statusIcon(v.status, statusTitle(v.status, v.counts, notLinted)),
        h("span", { class: "name", title: v.doc ? `${v.title}\n${v.doc}` : v.title }, v.title),
        v.defaultRecipe
          ? button("", "play", `Run: just (the default recipe, ${v.defaultRecipe.name})`, () =>
              post({ type: "run", key: v.defaultRecipe.key, prompt: false }),
            )
          : null,
        v.counts.errors + v.counts.warnings + v.counts.infos ? h("span", { class: "muted counts", title: countsText(v.counts) }, countsText(v.counts)) : null,
        v.dirty || unsaved.length
          ? h(
              "span",
              { class: "chip dirty", title: "Save to update recipe names, docs and parameters; edited imported and module files are saved with the justfile" },
              "unsaved",
            )
          : null,
      ),
      h(
        "div",
        { class: "tools" },
        button("Recipe", "add", "New recipe in this justfile", () => post({ type: "newRecipe", file: v.file })),
        button("Module", "package", "New module: a `mod` line and its file", () => post({ type: "newModule", file: v.file })),
        v.fixable ? button(`Fix all ${v.fixable}`, "wrench", `Apply ${plural(v.fixable, "safe fix")} in this view`, () => post({ type: "fix" }), "primary") : null,
        mode === "structured" ? button("", "expand-all", "Expand all recipes", expandAll) : null,
        mode === "structured" ? button("", "collapse-all", "Collapse all recipes", collapseAll) : null,
        button("", "refresh", "Reload", () => post({ type: "refresh" })),
        button("", "go-to-file", "Open in the text editor", () => post({ type: "openText" })),
        h(
          "div",
          { class: "toggle", role: "group", "aria-label": "View" },
          segment("raw", "code", "Raw", "The whole file, with problems inline"),
          segment("structured", "list-tree", "Structured", "Recipes, modules and imports as panels"),
        ),
      ),
      v.doc ? h("p", { class: "description muted", title: v.doc }, v.doc) : null,
    );
  }

  function segment(m, iconName, label, title) {
    const active = mode === m;
    return h(
      "button",
      { class: `seg${active ? " active" : ""}`, title, "aria-label": label, "aria-pressed": String(active), disabled: active, onclick: () => setMode(m) },
      icon(iconName),
      h("span", {}, label),
    );
  }

  const PLUGIN_ICON = { ready: "pass-filled", partial: "warning", missing: "circle-slash", unknown: "loading codicon-modifier-spin" };

  function pluginBar(v) {
    const shown = v.plugins.filter((p) => p.used || p.state !== "ready");
    if (!shown.length && !v.uncovered.length) return null;
    return h(
      "div",
      { class: "plugins" },
      shown.map((p) =>
        h(
          "div",
          { class: `plugin plugin-${p.state}`, title: `${p.name} lints ${p.languages.join(", ")}` },
          icon(PLUGIN_ICON[p.state] || "circle-large-outline"),
          h("span", { class: "name" }, p.name),
          h("span", { class: "muted" }, p.summary),
          p.state === "missing" || p.state === "partial"
            ? button(p.installLabel || `Set up ${p.name}`, "cloud-download", p.installLabel || `Set up ${p.name}`, () => post({ type: "install", extension: p.extension, id: p.id }), "primary")
            : null,
        ),
      ),
      v.uncovered.length
        ? h("div", { class: "plugin uncovered", title: "Each language is linted by its own plugin extension" }, icon("info"), h("span", { class: "muted" }, `No linter plugin installed for ${v.uncovered.join(", ")} recipes`))
        : null,
    );
  }

  // ---- drawing ------------------------------------------------------------------------

  function draw() {
    if (!view) return;
    const v = view;
    const focused = document.activeElement && document.activeElement.closest("[data-key]");
    const focusKey = focused && focused.getAttribute("data-key");
    const focusEditor = [...editors].find(([, e]) => e.ed.view.hasFocus);
    used = new Set();
    if (pendingRecipe && mode === "structured") {
      const path = sectionsTo(v, (sc) => sc.recipes.some((r) => r.key === pendingRecipe.key));
      if (path) {
        path.forEach((k) => closedSections.delete(k));
        openRecipes.add(pendingRecipe.key);
      }
    }
    if (pendingSection) {
      const path = sectionsTo(v, (sc) => sc.sections.some((x) => x.key === pendingSection));
      if (path) path.forEach((k) => closedSections.delete(k));
      closedSections.delete(pendingSection);
    }
    const body = h("main", {});
    if (v.error) {
      body.append(h("div", { class: "banner error" }, icon("error"), h("span", {}, `just could not read this justfile: ${v.error}`)));
    }
    if (mode === "raw") {
      body.append(h("div", { class: "panel whole" }, editorFor("raw", v.file, v.raw, v.headers)));
    } else {
      if (v.topLevel.length) {
        body.append(
          h(
            "div",
            { class: "panel top-level open" },
            h("div", { class: "panel-head static" }, icon("symbol-variable"), h("span", { class: "name" }, "Outside recipes")),
            h("div", { class: "panel-body" }, v.topLevel.map((l) => editorFor(`top:${v.file}:${l.n}`, v.file, [l]))),
          ),
        );
      }
      if (!v.recipes.length && !v.sections.length) {
        body.append(h("div", { class: "muted empty" }, "No recipes in this justfile."));
      }
      body.append(...v.recipes.map(recipePanel), ...v.sections.map(sectionPanel));
    }
    app.replaceChildren(toolbar(v), pluginBar(v) || "", body);
    for (const [k, e] of [...editors]) {
      if (!used.has(k)) {
        e.ed.destroy();
        editors.delete(k);
      }
    }
    if (focusEditor && editors.get(focusEditor[0]) === focusEditor[1]) {
      focusEditor[1].ed.view.focus();
    } else if (focusKey) {
      const el = app.querySelector(`[data-key="${CSS.escape(focusKey)}"] .panel-head`);
      if (el instanceof HTMLElement) el.focus();
    }
    if (mode === "raw" && reveal !== null) {
      const line = reveal;
      const select = revealSelects;
      reveal = null;
      revealSelects = false;
      const raw = editors.get("raw");
      if (raw) requestAnimationFrame(() => raw.ed.reveal(line, select));
    }
    if (pendingRecipe && editors.has(pendingRecipe.key)) {
      const { key, line } = pendingRecipe;
      pendingRecipe = null;
      save();
      const e = editors.get(key);
      requestAnimationFrame(() => {
        const panel = app.querySelector(`[data-key="${CSS.escape(key)}"]`);
        if (panel) panel.scrollIntoView({ block: "nearest" });
        e.ed.reveal(line, true);
      });
    } else if (pendingRecipe && Date.now() > pendingRecipe.until) {
      pendingRecipe = null;
    }
    if (pendingSection) {
      const el = app.querySelector(`[data-section="${CSS.escape(pendingSection)}"]`);
      if (el) {
        pendingSection = null;
        save();
        el.scrollIntoView({ block: "start" });
        el.classList.add("flash");
      }
    }
  }

  /** The keys of the sections down to the one where `has` is true, or null. */
  function sectionsTo(sc, has, path = []) {
    if (has(sc)) return path;
    for (const s of sc.sections) {
      const found = sectionsTo(s, has, [...path, s.key]);
      if (found) return found;
    }
    return null;
  }

  let first = true;
  window.addEventListener("message", (e) => {
    const m = e.data;
    if (m && m.type === "render") {
      view = m.view;
      versions = m.versions || {};
      unsaved = m.unsaved || [];
      rekey(view);
      draw();
      if (first) {
        first = false;
        window.scrollTo(0, scroll[mode]);
      }
    } else if (m && m.type === "applied") {
      for (const e of editors.values()) {
        if (e.id === m.id) {
          e.pending = Math.max(0, e.pending - 1);
          e.minVersion = Math.max(e.minVersion, m.version);
        }
      }
    } else if (m && m.type === "focusRecipe") {
      if (mode === "raw" && view && m.file === view.file) {
        reveal = m.line;
        revealSelects = true;
      } else {
        if (mode === "raw") setMode("structured");
        pendingRecipe = { key: m.key, line: m.line, until: Date.now() + 5000 };
      }
    } else if (m && m.type === "focusSection") {
      if (mode === "raw") setMode("structured");
      pendingSection = m.key;
    } else if (m && m.type === "setMode") {
      setMode(m.mode === "raw" ? "raw" : "structured");
    }
  });
  post({ type: "ready" });
  post({ type: "mode", mode });
})();
