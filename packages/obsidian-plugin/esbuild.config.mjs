// Community installs fetch only main.js, manifest.json and styles.css.
// Bundle renderer glue, WASM, MathJax and font bytes; only host APIs and
// Node builtins may remain external. No runtime package installation.
import esbuild from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { brotliCompressSync, constants } from "node:zlib";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, "dist");
fs.mkdirSync(dist, { recursive: true });
// Remove obsolete sidecars so a stale build cannot conceal missing imports.
for (const name of ["node_modules", "fonts"]) {
  fs.rmSync(path.join(dist, name), { recursive: true, force: true });
}
for (const name of ["manifest.json", "versions.json", "styles.css"]) {
  fs.copyFileSync(path.join(here, name), path.join(dist, name));
}

const embeddedHarfBuzz = {
  name: "publy-embedded-harfbuzz",
  setup(build) {
    build.onResolve({ filter: /^harfbuzzjs$/ }, () => ({ path: "harfbuzz", namespace: "publy-embedded" }));
    build.onLoad({ filter: /^harfbuzz$/, namespace: "publy-embedded" }, () => {
      const hb = path.join(here, "node_modules", "harfbuzzjs");
      return {
        loader: "js",
        resolveDir: here,
        // Preserve the package's Promise export expected by Satori. Explicit
        // wasmBinary bypasses Emscripten's filesystem/fetch fallback in both
        // Node and Electron's renderer environment.
        contents: `
const createHarfBuzz = require(${JSON.stringify(path.join(hb, "hb.js"))});
const wrapHarfBuzz = require(${JSON.stringify(path.join(hb, "hbjs.js"))});
const binary = require(${JSON.stringify(path.join(hb, "hb.wasm"))});
module.exports = createHarfBuzz({ wasmBinary: binary.default ?? binary }).then(wrapHarfBuzz);
`,
      };
    });
  },
};

// Compress only renderer data. The executable JavaScript remains inspectable.
const embeddedRendererAssets = {
  name: "publy-embedded-renderer-assets",
  setup(build) {
    build.onLoad({ filter: /\.(otf|wasm)$/ }, ({ path: file }) => {
      const compressed = brotliCompressSync(fs.readFileSync(file), {
        params: { [constants.BROTLI_PARAM_QUALITY]: 9 },
      }).toString("base64");
      return {
        loader: "js",
        // Keep the ESM shape and the plain Uint8Array that esbuild's binary
        // loader produced. A CommonJS Buffer export makes the __toESM interop
        // copy every byte index as a named property of the import namespace.
        contents: `export default new Uint8Array(require("node:zlib").brotliDecompressSync(Buffer.from(${JSON.stringify(compressed)}, "base64")));`,
      };
    });
  },
};

// Satori also ships for browsers, where the Node resolver is unavailable.
// The desktop bundle can use a standard import without dynamic code execution.
const satoriNodeImport = {
  name: "publy-satori-node-import",
  setup(build) {
    build.onLoad({ filter: /[\\/]satori[\\/]dist[\\/]index\.js$/ }, ({ path: file }) => {
      const source = fs.readFileSync(file, "utf8");
      const dynamicImport = 'new Function("s","return import(s)")("node:dns/promises")';
      if (!source.includes(dynamicImport)) {
        throw new Error("Satori's DNS import changed; review the desktop bundle adapter.");
      }
      return {
        loader: "js",
        contents: source.replace(dynamicImport, 'import("node:dns/promises")'),
      };
    });
  },
};

await esbuild.build({
  entryPoints: [path.join(here, "src", "main.ts")],
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "es2022",
  outfile: path.join(dist, "main.js"),
  sourcemap: false,
  external: ["obsidian", "electron", "@resvg/resvg-js"],
  plugins: [embeddedHarfBuzz, embeddedRendererAssets, satoriNodeImport],
  loader: { ".css": "text" },
  // MathJax's package bundle also supports a browser-global installation.
  // Obsidian owns that global and may expose a different loader API. Keep
  // both free and global.MathJax references local to this CJS plugin scope.
  define: { MathJax: "__publyMathJax", "global.MathJax": "__publyMathJax" },
  legalComments: "inline",
  banner: { js: "var __publyMathJax;\n/*!\n" + fs.readFileSync(path.join(here, "third-party-notices.txt"), "utf8").replaceAll("*/", "* /") + "\n*/" },
  logLevel: "info",
});
