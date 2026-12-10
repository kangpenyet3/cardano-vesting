import path from "node:path";
import { fileURLToPath } from "node:url";

import { defineConfig, type Plugin } from "vite";
import { nodePolyfills } from "vite-plugin-node-polyfills";

const rootDir = fileURLToPath(new URL(".", import.meta.url));
// Absolute path to one of the plugin's shim modules, e.g. "buffer".
const shim = (name: string): string =>
  path.resolve(rootDir, "node_modules/vite-plugin-node-polyfills/shims", name, "dist/index.js");

const SHIMS: Record<string, string> = {
  "vite-plugin-node-polyfills/shims/buffer": shim("buffer"),
  "vite-plugin-node-polyfills/shims/global": shim("global"),
  "vite-plugin-node-polyfills/shims/process": shim("process"),
};

// The polyfill plugin injects `vite-plugin-node-polyfills/shims/*` imports
// into every file that uses a Node global — including @meshsdk/core and its
// dependencies, which live in ../off-chain/node_modules, outside this
// package. Node resolution from there never reaches this package's
// node_modules, so Rollup fails to resolve the shims (and the commonjs
// plugin resolves them before Vite's alias plugin gets a chance). This
// `pre` plugin resolves the shim specifiers to absolute paths first,
// regardless of which file imports them.
const shimResolver: Plugin = {
  name: "cardano-vesting-shim-resolver",
  enforce: "pre",
  resolveId(source) {
    return SHIMS[source] ?? null;
  },
};

export default defineConfig({
  // @meshsdk/core imports Node built-ins (crypto, buffer, events, stream)
  // in a few code paths; the polyfill plugin provides browser versions.
  // Some MeshJS dependencies also reference the Node `global` object.
  plugins: [shimResolver, nodePolyfills()],
  define: { global: "globalThis" },
  server: { port: 5173 },
});
