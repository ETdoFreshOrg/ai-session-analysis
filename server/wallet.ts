import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { validateLedger, type Ledger } from "../src/wallet";

export function ledgerPath(directory: string) {
  const relative = path.relative(process.cwd(), directory);
  if (!path.isAbsolute(directory) || !(relative === ".." || relative.startsWith(".." + path.sep)))
    throw Error("Choose an absolute wallet directory outside the project.");
  return path.join(directory, "wallet.json");
}

export function readWallet(directory: string) {
  const file = ledgerPath(directory);
  if (!fs.existsSync(file)) return { version: "empty", data: null };
  const { version, data } = JSON.parse(fs.readFileSync(file, "utf8"));
  if (typeof version !== "string" || !version) throw Error("Invalid version");
  return { version, data: data === null ? null : validateLedger(data) };
}

// Synchronous compare and replace within the single dashboard process.
export function writeWallet(directory: string, version: string, value: Ledger | null) {
  if (readWallet(directory).version !== version) return null;
  const next = { version: randomUUID(), data: value === null ? null : validateLedger(value) };
  const file = ledgerPath(directory);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temp = file + "." + next.version;
  fs.writeFileSync(temp, JSON.stringify(next), { flag: "wx", mode: 0o600 });
  try { fs.renameSync(temp, file); }
  finally { fs.rmSync(temp, { force: true }); }
  return next;
}
