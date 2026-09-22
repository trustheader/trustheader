#!/usr/bin/env node
import { readFile, writeFile } from "node:fs/promises";
import process from "node:process";

const args = process.argv.slice(2);
if (args.length !== 4 || args[0] !== "--input" || args[2] !== "--output") {
  throw new Error("usage: resolve-trigger-config.mjs --input <config> --output <config>");
}

const config = JSON.parse(await readFile(args[1], "utf8"));
for (const worker of Object.values(config.env ?? {})) {
  if (worker !== null && typeof worker === "object") worker.routes = [];
}
await writeFile(args[3], `${JSON.stringify(config)}\n`, "utf8");
