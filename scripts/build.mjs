// Builds the npm CLI bundle (dist/cli.js) and the static web page (site/).
import { build } from "esbuild";
import { chmodSync, copyFileSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

rmSync(join(root, "dist"), { recursive: true, force: true });
rmSync(join(root, "site"), { recursive: true, force: true });

await build({
  entryPoints: [join(root, "src/cli/main.ts")],
  outfile: join(root, "dist/cli.js"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node18",
  legalComments: "none",
});
chmodSync(join(root, "dist/cli.js"), 0o755);

mkdirSync(join(root, "site"), { recursive: true });
await build({
  entryPoints: [join(root, "web/app.ts")],
  outfile: join(root, "site/app.js"),
  bundle: true,
  platform: "browser",
  format: "iife",
  target: "es2020",
  minify: true,
  legalComments: "none",
});
for (const file of ["index.html", "style.css"]) copyFileSync(join(root, "web", file), join(root, "site", file));

console.log("built dist/cli.js and site/");
