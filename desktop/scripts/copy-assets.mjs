// Post-tsc step of `npm run desktop:build`. tsc emits only .ts sources; the
// shell also needs the preload script (CommonJS, not compiled) and the
// engine's migrations, which the migration runner reads from a path
// relative to its own compiled module. Plain Node on purpose.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const out = path.join(root, "desktop", "dist");

const copies = [
  [path.join(root, "desktop", "main", "preload.cjs"), path.join(out, "desktop", "main", "preload.cjs")],
  [path.join(root, "src", "storage", "db", "migrations"), path.join(out, "src", "storage", "db", "migrations")],
];

for (const [from, to] of copies) {
  if (!fs.existsSync(from)) {
    console.error(`missing: ${path.relative(root, from)}`);
    process.exit(1);
  }
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.cpSync(from, to, { recursive: true });
  console.log(`copied ${path.relative(root, from)} -> ${path.relative(root, to)}`);
}

// The compiled tree is ES modules; say so where Node looks for it.
fs.writeFileSync(path.join(out, "package.json"), `${JSON.stringify({ type: "module" }, null, 2)}\n`);
