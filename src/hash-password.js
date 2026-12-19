import { readFileSync } from "node:fs";
import { hashPassword } from "./password.js";

const password = process.argv[2] ?? (process.stdin.isTTY ? "" : readFileSync(0, "utf8").replace(/\r?\n$/, ""));
if (!password) {
  console.error("Supply a password on standard input.");
  process.exit(1);
}
console.log(hashPassword(password));
