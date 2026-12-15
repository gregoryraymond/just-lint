/// <reference lib="dom" />
// The structured and raw views at many widths and font sizes, with awkward
// content (long names, signatures, docs and messages; many groups; a missing
// module; unsaved files), checking that nothing overflows, nothing that
// should stay on one line wraps, names are not cut to nothing, line numbers
// stay beside their lines, and the sticky toolbar never covers the content.
// An editor group can be any width, and VS Code's font size and zoom change
// how much fits. Skipped without Chromium, like test/webview.test.ts.

import { test } from "node:test";
import * as assert from "node:assert/strict";
import { browserPath, Host, HostOptions } from "./support/webview-host";

const skip = !browserPath();

const files = {
  justfile: [
    "# Every task for building, checking and releasing the project, from a developer's laptop to the production",
    "# environment, with notes on what each one needs: https://example.com/a/very/long/link/that/does/not/break/anywhere",
    "#",
    "# A second paragraph, which the heading cuts short.",
    "",
    "set shell := ['bash', '-uc']",
    "export TARGET_DIR := 'target/some/really/long/directory/name/that/goes/on/and/on'",
    "mod tools",
    "mod missing-module-with-a-long-name",
    "import 'common.just'",
    "",
    "alias b := build",
    "alias bld := build",
    "",
    "# Build the whole project for the given target and profile, with every feature switched on and extra verification steps",
    "[group('build')]",
    "[group('ci')]",
    "[group('release-engineering')]",
    'build target="x86_64-unknown-linux-gnu" profile="release" *features="full":',
    '    @echo "build {{target}} {{profile}} {{features}}"',
    "",
    "# Remove build output",
    "[private]",
    "deploy-production-environment-with-full-verification-and-rollback:",
    "    rm -rf $TARGET_DIR/cache $TARGET_DIR/another/very/long/path/that/will/definitely/need/to/wrap/somewhere/along/the/way",
    "",
    "check:",
    '    if [ "$CI" == "true" ]; then echo ci; fi',
    "",
  ].join("\n"),
  "common.just": "# Format the code with every formatter we know about, then check nothing changed\nfmt:\n    @echo fmt\n",
  "tools.just": "lint:\n    @echo lint\n",
};

const diagnose: HostOptions["diagnose"] = (_file, text) =>
  text.split("\n").flatMap((l, n) => {
    const out = [];
    const a = l.indexOf("$TARGET_DIR");
    if (a >= 0)
      out.push({
        line: n, col: a, endLine: n, endCol: a + 11, severity: "info" as const, code: "SC2086",
        message: "Double quote to prevent globbing and word splitting. A long message, to wrap over several lines in a narrow window.\nhelp: quote it: \"$TARGET_DIR\"/cache/averyveryveryverylongunbreakabletokenthatkeepsgoing_and_going_and_going",
      });
    const b = l.indexOf("==");
    if (b >= 0) out.push({ line: n, col: b, endLine: n, endCol: b + 2, severity: "warning" as const, code: "SC3014", message: "In POSIX sh, == in place of = is undefined." });
    if (l.startsWith('    @echo "build')) out.push({ line: n, col: 4, endLine: n, endCol: 9, severity: "error" as const, code: "SC1000", message: "An error, to show the error styling." });
    return out;
  });

const actions: HostOptions["actions"] = (code) =>
  code === "SC2086"
    ? [
        { title: "Fix: quote it to prevent globbing and word splitting", preferred: true },
        { title: "Disable SC2086 for this line", preferred: false },
        { title: "Disable SC2086 for the whole file", preferred: false },
      ]
    : [{ title: `Disable ${code} for this line`, preferred: false }];

/** Every layout problem on screen now, described. */
function problems(): string[] {
  const out: string[] = [];
  const vw = document.documentElement.clientWidth;
  const page = document.documentElement.scrollWidth - vw;
  if (page > 1) out.push(`the page scrolls sideways by ${page}px`);
  const describe = (e: Element) => {
    const owner = e.closest("[data-key]")?.getAttribute("data-key")?.split("#").pop() ?? e.closest("[data-section]")?.getAttribute("data-section")?.split("/").pop() ?? "";
    return `${owner ? owner.slice(0, 24) + ": " : ""}${e.tagName.toLowerCase()}.${String(e.className).split(" ").slice(0, 2).join(".")} "${(e.textContent ?? "").trim().slice(0, 20)}"`;
  };
  for (const e of Array.from(document.querySelectorAll<HTMLElement>("body *"))) {
    const cs = getComputedStyle(e);
    if (cs.display === "none" || cs.visibility === "hidden") continue;
    const r = e.getBoundingClientRect();
    if (!r.width && !r.height) continue;
    if (e.closest(".cm-gutters")) continue;
    if (r.right > vw + 1 && !e.closest(".cm-scroller")) out.push(`past the right edge by ${Math.round(r.right - vw)}px: ${describe(e)}`);
    if (r.left < -1) out.push(`past the left edge: ${describe(e)}`);
    if (e.clientWidth > 0 && e.scrollWidth > e.clientWidth + 1) {
      const clips = cs.overflowX === "hidden" || cs.overflowX === "clip";
      const scrolls = cs.overflowX === "auto" || cs.overflowX === "scroll";
      if (scrolls) out.push(`scrolls sideways by ${e.scrollWidth - e.clientWidth}px: ${describe(e)}`);
      else if (!clips) out.push(`overflows by ${e.scrollWidth - e.clientWidth}px: ${describe(e)}`);
      else if (cs.textOverflow !== "ellipsis" && !e.classList.contains("toggle")) out.push(`clipped by ${e.scrollWidth - e.clientWidth}px: ${describe(e)}`);
    }
    if (!e.closest(".diag-body") && e.matches(".btn, .chip, .seg, .name, .status, .counts, .flag") && r.height > (parseFloat(cs.lineHeight) || 20) * 1.6 + 8) out.push(`wraps: ${describe(e)}`);
    if (e.matches(".name") && e.scrollWidth > e.clientWidth + 1 && e.clientWidth < 70) out.push(`name cut to ${Math.round(e.clientWidth)}px: ${describe(e)}`);
    if (e.matches(".btn, .seg, .chip") && r.width < 14) out.push(`squashed to ${Math.round(r.width)}px: ${describe(e)}`);
  }
  // Line numbers beside their lines, in editors wholly on screen (CodeMirror
  // measures an editor once it is in view).
  for (const ed of Array.from(document.querySelectorAll(".cm-editor"))) {
    const box = ed.getBoundingClientRect();
    if (box.top < 0 || box.bottom > window.innerHeight) continue;
    const tops = new Set(Array.from(ed.querySelectorAll(".cm-content > .cm-line")).map((l) => Math.round(l.getBoundingClientRect().top)));
    const off = Array.from(ed.querySelectorAll<HTMLElement>(".cm-lineNumbers .cm-gutterElement"))
      .filter((g) => g.textContent && g.style.visibility !== "hidden" && g.getBoundingClientRect().height > 0)
      .filter((g) => ![-1, 0, 1].some((d) => tops.has(Math.round(g.getBoundingClientRect().top) + d)));
    if (off.length) out.push(`line numbers ${off.map((g) => g.textContent).join(",")} are not beside their lines: ${describe(ed)}`);
  }
  const toolbar = document.querySelector<HTMLElement>(".toolbar");
  if (toolbar && getComputedStyle(toolbar).position === "sticky" && toolbar.getBoundingClientRect().height > window.innerHeight * 0.4) {
    out.push(`the sticky toolbar takes ${Math.round((toolbar.getBoundingClientRect().height / window.innerHeight) * 100)}% of the height`);
  }
  return out;
}

const widths = [160, 200, 240, 280, 300, 320, 360, 380, 420, 480, 560, 640, 800, 1024, 1600, 2560];

for (const fontSize of [10, 13, 18, 24]) {
  test(`layout at a ${fontSize}px font, ${widths[0]}px to ${widths[widths.length - 1]}px wide, both views`, { skip, timeout: 300_000 }, async () => {
    const h = await Host.open({ files, diagnose, actions, fontSize, unsaved: true, width: 1000, height: 900 });
    try {
      // Every section and panel open.
      const closed = h.page.locator(".section-head[aria-expanded=false], .panel-head[aria-expanded=false]");
      while (await closed.count()) {
        await closed.first().click();
        await h.page.waitForTimeout(30);
      }
      const found = new Map<string, string[]>();
      for (const mode of ["structured", "raw"]) {
        if (mode === "raw") await h.page.locator(".seg[aria-label=Raw]").click();
        await h.page.locator(mode === "raw" ? ".code.raw" : ".section").first().waitFor();
        for (const [width, height] of [...widths.map((w) => [w, 900]), [320, 300], [800, 200], [200, 500]]) {
          await h.page.setViewportSize({ width, height });
          await h.page.waitForTimeout(50);
          // Down the whole page, a screen at a time.
          const total = await h.page.evaluate(() => document.documentElement.scrollHeight);
          for (let y = 0; y < total; y += Math.max(150, height - 100)) {
            await h.page.evaluate((y) => window.scrollTo(0, y), y);
            await h.page.waitForTimeout(40);
            for (const p of await h.page.evaluate(problems)) {
              const at = found.get(`${mode}: ${p}`) ?? [];
              if (!at.includes(`${width}x${height}`)) at.push(`${width}x${height}`);
              found.set(`${mode}: ${p}`, at);
            }
          }
          await h.page.evaluate(() => window.scrollTo(0, 0));
        }
      }
      assert.deepEqual([...found].map(([p, at]) => `${p} (at ${at.join(", ")})`), []);
      assert.deepEqual(h.errors, [], "no script errors");
    } finally {
      await h.close();
    }
  });
}
