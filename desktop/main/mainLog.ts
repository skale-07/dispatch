import fs from "node:fs";
import path from "node:path";

/**
 * The shell's own log: `<data root>/logs/main.log`, one line per event,
 * rotated once at 10 MB (main.log → main.1.log). A packaged app has no
 * terminal, so this file is what a tester sends back.
 *
 * Callers pass messages, never values of settings or tokens.
 */
const MAX_BYTES = 10 * 1024 * 1024;

export type MainLog = { file: string; write: (line: string) => void };

export function createMainLog(logsDir: string, now: () => Date = () => new Date()): MainLog {
  const file = path.join(logsDir, "main.log");
  const rotated = path.join(logsDir, "main.1.log");
  return {
    file,
    write: (line) => {
      try {
        fs.mkdirSync(logsDir, { recursive: true });
        if (fs.existsSync(file) && fs.statSync(file).size > MAX_BYTES) {
          fs.rmSync(rotated, { force: true });
          fs.renameSync(file, rotated);
        }
        fs.appendFileSync(file, `${now().toISOString()} ${line.replace(/[\r\n]+/g, " ")}\n`, "utf8");
      } catch {
        // A log that cannot be written must not stop the app.
      }
    },
  };
}
