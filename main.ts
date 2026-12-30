// Bold Odds Harvester sandbox entrypoint.
// The live bot runs outside the sandbox (node/bot.mjs); this program only
// copies the signed bind receipt PREDICTED.json into the output directory,
// exactly as the race harness expects.
import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const candidates = [join(here, "PREDICTED.json"), "/bot/PREDICTED.json"];
const source = candidates.find((p) => existsSync(p));
if (!source) {
  console.error("PREDICTED.json not found next to main.ts or at /bot");
  process.exit(1);
}
const parsed = JSON.parse(readFileSync(source, "utf8"));
if (!parsed.handle || !parsed.order || !parsed.receipt?.signature) {
  console.error("PREDICTED.json is missing handle, order, or signed receipt");
  process.exit(1);
}
const outDir = process.env.MAKEFUN_OUTPUT_DIR || "/output";
mkdirSync(outDir, { recursive: true });
copyFileSync(source, join(outDir, "PREDICTED.json"));
console.log(`copied ${source} -> ${join(outDir, "PREDICTED.json")}`);
