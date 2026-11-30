// bun crates/jfp/scripts/generate-catalog.ts [--check]
import { readFileSync, writeFileSync } from "node:fs";
import { prompts } from "../../../packages/core/src/prompts/registry";
import { bundles } from "../../../packages/core/src/prompts/bundles";

const path = new URL("../src/registry/catalog.json", import.meta.url);
// Keep the snapshot deterministic and Cargo builds independent of Bun.
const catalog = JSON.stringify({ prompts, bundles }, null, 2) + "\n";
if (process.argv.includes("--check")) {
  if (readFileSync(path, "utf8") !== catalog) {
    throw new Error("Refresh the Rust catalog with bun crates/jfp/scripts/generate-catalog.ts");
  }
} else {
  writeFileSync(path, catalog);
}
