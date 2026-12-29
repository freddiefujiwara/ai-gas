const fs = require("fs");
const path = require("path");

// Code.js imports this dependency in Node. Apps Script instead loads
// one classic script, so inline the module before the entry file.
const INLINED_IMPORT = /^import[ \t]+\{[^}]*\}[ \t]+from[ \t]+'\.\/(conversationReadModel|groupChat|zeGroup)\.js';[ \t]*$/gm;

// Apps Script's V8 runtime rejects logical assignment (||=, &&=, ??=)
// even though Node accepts it, so the generated Code.gs must not contain
// it. Failing the build here keeps CI (npm test / deploy build) from
// shipping code that Apps Script refuses at deploy time.
const UNSUPPORTED_SYNTAX = /\|\|=|&&=|\?\?=/;

const assertAppsScriptSyntax = (compiled) => {
  const match = compiled.match(UNSUPPORTED_SYNTAX);
  if (match) {
    throw new Error(
      `Generated Code.gs contains "${match[0]}", which Apps Script does not support. ` +
      'Rewrite it with a plain assignment and a condition.'
    );
  }
};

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
  const withoutImports = source.replace(INLINED_IMPORT, (_, name) => {
    modules.push(fsModule.readFileSync(pathModule.join(srcDir, name + ".js"), "utf8"));
    return "";
  });
  modules.push(withoutImports);
  const compiled = modules.map(stripExports).join("\n");
  assertAppsScriptSyntax(compiled);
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

module.exports = { build, runIfMain, assertAppsScriptSyntax };
