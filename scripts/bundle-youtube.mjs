import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const output = process.argv[2];
if (!output) throw new Error("必须指定 YouTube 浏览器模块输出路径");
await build({
  entryPoints: [fileURLToPath(new URL("./youtube-session.js", import.meta.url))],
  outfile: output,
  bundle: true,
  platform: "browser",
  format: "iife",
  target: "safari15",
  minify: true,
  keepNames: true,
  define: { global: "globalThis" },
  logLevel: "warning",
});
