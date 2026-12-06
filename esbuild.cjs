const esbuild = require("esbuild");

// In development the extension host loads src/extension.ts directly (Node's
// native type stripping, package.json "type": "module"). This bundles it and
// the detached agent host for the vsix (see `make prod`), so it ships no
// node_modules.

function buildOptions(entryPoint, outfile) {
  return {
    entryPoints: [entryPoint],
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node22",
    minify: true,
    // Kept out of the vsix by `make prod`; there to decode stack traces.
    sourcemap: true,
    sourcesContent: false,
    outfile,
    external: ["vscode"],
    // CommonJS dependencies (ws) call require(), which an ESM bundle lacks.
    banner: {
      js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
    },
  };
}

Promise.all([
  esbuild.build(buildOptions("src/extension.ts", "dist/extension.js")),
  esbuild.build(buildOptions("src/ahp/hostMain.ts", "dist/ahp/hostMain.js")),
]).catch(() => process.exit(1));
