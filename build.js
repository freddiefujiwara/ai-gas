const fs = require("fs");
const path = require("path");

// Code.js imports this dependency in Node. Apps Script instead loads
// one classic script, so inline the module before the entry file.
const READ_MODEL_IMPORT = /^import[ \t]+\{[^}]*\}[ \t]+from[ \t]+'\.\/conversationReadModel\.js';[ \t]*$/m;

const stripExports = (source) => source
  .replace(/^export[ \t]*\{[^}]*\};?[ \t]*$/gm, "")
  .replace(/^export[ \t]+/gm, "");

const build = ({
  rootDir = process.cwd(),
  fsModule = fs,
  pathModule = path,
} = {}) => {
  const srcDir = pathModule.join(rootDir, "src");
  const srcPath = pathModule.join(srcDir, "Code.js");
  const appsscriptPath = pathModule.join(rootDir, "appsscript.json");
  const distDir = pathModule.join(rootDir, "dist");
  const distPath = pathModule.join(distDir, "Code.gs");
  const distManifestPath = pathModule.join(distDir, "appsscript.json");

  fsModule.mkdirSync(distDir, { recursive: true });
  const source = fsModule.readFileSync(srcPath, "utf8");
  const modules = [];
  if (READ_MODEL_IMPORT.test(source)) {
    modules.push(fsModule.readFileSync(pathModule.join(srcDir, "conversationReadModel.js"), "utf8"));
  }
  modules.push(source.replace(READ_MODEL_IMPORT, ""));
  const compiled = modules.map(stripExports).join("\n");
  fsModule.writeFileSync(distPath, compiled);
  fsModule.copyFileSync(appsscriptPath, distManifestPath);
};

const runIfMain = ({ main = require.main, current = module, buildFn = build } = {}) => {
  if (main === current) {
    buildFn();
    return true;
  }
  return false;
};

runIfMain();

module.exports = { build, runIfMain };
