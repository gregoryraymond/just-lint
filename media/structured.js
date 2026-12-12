// The structured justfile view. The extension posts a view model
// (see src/view.ts); this draws it and sends back what the user clicks.
// @ts-check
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

  // ---- code lines with diagnostics ---------------------------------------------------

  const RANK = { error: 3, warning: 2, info: 1, hint: 0 };

  /** A line of code, with its diagnostics' columns underlined. */
  function codeText(line) {
    const text = line.text;
    /** Severity of the strongest diagnostic over each column. */
    const marks = new Array(text.length).fill(null);
    for (const d of line.diags) {
      if (d.startCol === undefined) continue;
      let from = Math.min(d.startCol, Math.max(text.length - 1, 0));
      let to = Math.max(d.endCol, from + 1);
      for (let i = from; i < Math.min(to, text.length); i++) {
        if (!marks[i] || RANK[d.severity] > RANK[marks[i]]) marks[i] = d.severity;
      }
    }
    const code = h("code", { class: "text" });
    let i = 0;
    while (i < text.length) {
      let j = i;
      while (j < text.length && marks[j] === marks[i]) j++;
      const part = text.slice(i, j);
      code.append(marks[i] ? h("span", { class: `squiggle squiggle-${marks[i]}` }, part) : document.createTextNode(part));
      i = j;
    }
    if (!text.length) code.append(document.createTextNode(" "));
    return code;
  }

  const SEVERITY_ICON = { error: "error", warning: "warning", info: "info", hint: "lightbulb" };

  function diagRow(d) {
    const actions = [...d.actions].sort((a, b) => Number(b.preferred) - Number(a.preferred));
    return h(
      "div",
      { class: `diag diag-${d.severity}` },
      h("span", { class: "gutter" }),
      h(
        "div",
        { class: "diag-body" },
        h(
          "div",
          { class: "diag-message" },
          icon(SEVERITY_ICON[d.severity], `sev-${d.severity}`),
          h("span", {}, d.message),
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

  /**
   * Lines of code with their diagnostics under them. `headers` (raw mode) puts
   * each recipe's status beside its header line.
   */
  function codeBlock(lines, file, headers) {
    const block = h("div", { class: `code${headers ? " raw" : ""}` });
    const byLine = new Map((headers || []).map((x) => [x.line, x]));
    const own = view && file === view.file;
    for (const line of lines) {
      const header = byLine.get(line.n);
      block.append(
        h(
          "div",
          { class: `line${header ? " header" : ""}`, "data-line": String(line.n) },
          headers
            ? h(
                "span",
                { class: "mark" },
                header
                  ? h(
                      "a",
                      {
                        href: "#",
                        class: `status status-${header.status}`,
                        title: `${header.name}: ${statusTitle(header.status, header.counts, "not linted")}. Show its panel`,
                        onclick: (e) => {
                          e.preventDefault();
                          openRecipes.add(header.key);
                          setMode("structured");
                          const el = app.querySelector(`[data-key="${CSS.escape(header.key)}"]`);
                          if (el) el.scrollIntoView({ block: "start" });
                        },
                      },
                      icon(STATUS_ICON[header.status]),
                    )
                  : null,
              )
            : null,
          h(
            "a",
            {
              class: "gutter",
              title: "Edit at this line",
              href: "#",
              onclick: (e) => (e.preventDefault(), post(own ? { type: "edit", line: line.n } : { type: "goto", file, line: line.n })),
            },
            String(line.n + 1),
          ),
          codeText(line),
        ),
      );
      for (const d of line.diags) block.append(diagRow(d));
    }
    return block;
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
      r.groups.map((g) => h("span", { class: "chip group", title: "Group" }, g)),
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
      panel.append(h("div", { class: "panel-body" }, notes, codeBlock(r.lines, r.file)));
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
      s.kind === "module" ? h("span", { class: "muted" }, `just ${s.path.join(" ")} …`) : null,
      h("span", { class: "muted subtitle" }, s.subtitle),
      s.doc ? h("span", { class: "doc" }, s.doc) : h("span", { class: "doc" }),
      h(
        "span",
        { class: "panel-actions" },
        s.counts.errors + s.counts.warnings ? h("span", { class: "muted counts" }, countsText(s.counts)) : null,
        h("span", { class: "chip" }, plural(countRecipes(s), "recipe")),
        s.file
          ? button("Open file", "go-to-file", `Open ${s.subtitle}`, () => post({ type: "goto", file: s.file }))
          : h("span", { class: "chip missing" }, "not found"),
      ),
    );
    const section = h("div", { class: `section ${s.kind}${isOpen ? " open" : ""}` }, head);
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
        h("span", { class: "name" }, v.title),
        v.counts.errors + v.counts.warnings + v.counts.infos ? h("span", { class: "muted" }, countsText(v.counts)) : null,
        v.dirty ? h("span", { class: "chip dirty", title: "Recipe names, docs and parameters update when you save" }, "unsaved") : null,
      ),
      h(
        "div",
        { class: "tools" },
        v.fixable ? button(`Fix all ${v.fixable}`, "wrench", `Apply ${plural(v.fixable, "safe fix")} in this view`, () => post({ type: "fix" }), "primary") : null,
        mode === "structured" ? button("", "expand-all", "Expand all recipes", expandAll) : null,
        mode === "structured" ? button("", "collapse-all", "Collapse all recipes", collapseAll) : null,
        button("", "refresh", "Reload", () => post({ type: "refresh" })),
        button("", "edit", "Edit as text", () => post({ type: "edit" })),
        h(
          "div",
          { class: "toggle", role: "group", "aria-label": "View" },
          segment("raw", "code", "Raw", "The whole file, with problems inline"),
          segment("structured", "list-tree", "Structured", "Recipes, modules and imports as panels"),
        ),
      ),
    );
  }

  function segment(m, iconName, label, title) {
    const active = mode === m;
    return h(
      "button",
      { class: `seg${active ? " active" : ""}`, title, "aria-pressed": String(active), disabled: active, onclick: () => setMode(m) },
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
    const body = h("main", {});
    if (v.error) {
      body.append(h("div", { class: "banner error" }, icon("error"), h("span", {}, `just could not read this justfile: ${v.error}`)));
    }
    if (mode === "raw") {
      body.append(h("div", { class: "panel whole" }, codeBlock(v.raw, v.file, v.headers)));
      finish(v, body);
      return;
    }
    if (v.topLevel.length) {
      body.append(h("div", { class: "panel top-level open" }, h("div", { class: "panel-head static" }, icon("symbol-variable"), h("span", { class: "name" }, "Outside recipes")), h("div", { class: "panel-body" }, codeBlock(v.topLevel, v.file))));
    }
    if (!v.recipes.length && !v.sections.length) {
      body.append(h("div", { class: "muted empty" }, "No recipes in this justfile."));
    }
    body.append(...v.recipes.map(recipePanel), ...v.sections.map(sectionPanel));
    finish(v, body);
    if (focusKey) {
      const el = app.querySelector(`[data-key="${CSS.escape(focusKey)}"] .panel-head`);
      if (el instanceof HTMLElement) el.focus();
    }
  }

  function finish(v, body) {
    app.replaceChildren(toolbar(v), pluginBar(v) || "", body);
    if (mode === "raw" && reveal !== null) {
      const el = app.querySelector(`.code.raw [data-line="${reveal}"]`);
      reveal = null;
      if (el) {
        el.scrollIntoView({ block: "center" });
        el.classList.add("flash");
      }
    }
  }

  let first = true;
  window.addEventListener("message", (e) => {
    const m = e.data;
    if (m && m.type === "render") {
      view = m.view;
      draw();
      if (first) {
        first = false;
        window.scrollTo(0, scroll[mode]);
      }
    } else if (m && m.type === "setMode") {
      setMode(m.mode === "raw" ? "raw" : "structured");
    }
  });
  post({ type: "ready" });
  post({ type: "mode", mode });
})();
