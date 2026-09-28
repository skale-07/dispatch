import fs from "node:fs";
import path from "node:path";

/**
 * The user's settings file: `<data root>/settings.json`. Plain JSON, no
 * secrets (capability switches, ports, the browser choice). What the file
 * may contain is decided by the engine's own parser, passed in — this
 * module only reads and writes.
 *
 * A missing or unreadable file is the defaults: everything off.
 */

export type Parsed<S> = { settings: S; problems: string[] };

export type SettingsStore<S> = {
  file: string;
  read: () => Parsed<S>;
  write: (next: S) => void;
};

export function createSettingsStore<S>(options: {
  file: string;
  parse: (raw: unknown) => Parsed<S>;
  /** Called after every successful write, with what was written. */
  onChange?: (settings: S) => void;
}): SettingsStore<S> {
  let cached: Parsed<S> | null = null;

  const load = (): Parsed<S> => {
    let raw: unknown = {};
    const problems: string[] = [];
    try {
      if (fs.existsSync(options.file)) raw = JSON.parse(fs.readFileSync(options.file, "utf8").replace(/^﻿/, ""));
    } catch {
      problems.push("settings.json could not be read — using the defaults (everything off)");
      raw = {};
    }
    const parsed = options.parse(raw);
    return { settings: parsed.settings, problems: [...problems, ...parsed.problems] };
  };

  return {
    file: options.file,
    read: () => {
      cached ??= load();
      return cached;
    },
    write: (next) => {
      // Through the parser again: what reaches the disk is what a read would accept.
      const checked = options.parse(next);
      fs.mkdirSync(path.dirname(options.file), { recursive: true });
      const tmp = `${options.file}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify(checked.settings, null, 2)}\n`, "utf8");
      fs.renameSync(tmp, options.file);
      cached = checked;
      options.onChange?.(checked.settings);
    },
  };
}
