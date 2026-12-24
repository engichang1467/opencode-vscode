import * as esbuild from "esbuild";

const watch = process.argv.includes("--watch");

const extension = {
  entryPoints: ["src/extension.ts"],
  outfile: "dist/extension.js",
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node20",
  external: ["vscode"],
  sourcemap: false,
  minify: false,
  logLevel: "info",
};

const webview = {
  entryPoints: ["src/webview/index.tsx"],
  outfile: "dist/webview.js",
  bundle: true,
  platform: "browser",
  format: "iife",
  target: "es2020",
  jsx: "automatic",
  jsxImportSource: "preact",
  sourcemap: false,
  minify: false,
  logLevel: "info",
};

if (watch) {
  await Promise.all([esbuild.context(extension).then((c) => c.watch()), esbuild.context(webview).then((c) => c.watch())]);
} else {
  await Promise.all([esbuild.build(extension), esbuild.build(webview)]);
}
