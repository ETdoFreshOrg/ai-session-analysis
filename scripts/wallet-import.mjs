// Run the same parser as the dashboard, without starting Vite or scanning sessions.
import fs from "node:fs";
import { build } from "esbuild";
const file = process.argv[2];
const directory = process.env.AI_WALLET_DIR;
if (!directory || !file) throw Error("Set AI_WALLET_DIR and pass a Monarch CSV path.");
const bundle = await build({
  stdin: { contents: 'export { parseMonarch } from "./src/wallet"; export { writeWallet } from "./server/wallet";', resolveDir: process.cwd() },
  bundle: true, platform: "node", format: "esm", write: false,
});
const { parseMonarch, writeWallet } = await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"));
try {
  const ledger = parseMonarch(fs.readFileSync(file, "utf8"));
  if (!writeWallet(directory, "empty", ledger)) throw Error("Ledger already exists. Use the site to review changes.");
  console.log("Initialized private ledger with", ledger.charges.length, "candidates.");
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
