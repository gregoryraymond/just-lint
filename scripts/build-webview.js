// Bundle the structured view's script (with CodeMirror) for the webview.
const esbuild = require("esbuild");
const path = require("path");

const root = path.join(__dirname, "..");
esbuild.buildSync({
  entryPoints: [path.join(root, "webview", "structured.js")],
  outfile: path.join(root, "media", "dist", "structured.js"),
  bundle: true,
  format: "iife",
  target: "es2020",
  minify: !process.argv.includes("--dev"),
  sourcemap: process.argv.includes("--dev") ? "inline" : false,
  legalComments: "eof",
  logLevel: "warning",
});
