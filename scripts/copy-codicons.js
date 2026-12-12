// Copy the codicon font into media/, where the structured view's webview can load it.
const fs = require("fs");
const path = require("path");

const from = path.join(__dirname, "..", "node_modules", "@vscode", "codicons", "dist");
const to = path.join(__dirname, "..", "media", "codicons");
fs.mkdirSync(to, { recursive: true });
for (const f of ["codicon.css", "codicon.ttf"]) {
  fs.copyFileSync(path.join(from, f), path.join(to, f));
}
