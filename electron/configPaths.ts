// Shared location + permissions helpers for config files.
// Config lives in ~/.config/glowingcat/<name> (dir 0700, files 0600). Legacy
// files at ~/.<name> are migrated lazily the first time a path is requested.

import { chmodSync, copyFileSync, existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

function chmodBestEffort(path: string, mode: number): void {
  if (process.platform === "win32") return;
  try {
    chmodSync(path, mode);
  } catch {
    // Best effort only.
  }
}

/** ~/.config/glowingcat, created owner-only if missing. */
export function configDir(): string {
  const dir = join(homedir(), ".config", "glowingcat");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodBestEffort(dir, 0o700);
  return dir;
}

/**
 * Path of a config file (name has no leading dot, e.g. "foo-settings.json").
 * Creates the config dir and moves a legacy ~/.<name> file there if the new
 * file doesn't exist yet.
 */
export function configPath(name: string): string {
  const file = join(configDir(), name);
  const legacy = join(homedir(), `.${name}`);
  if (!existsSync(file) && existsSync(legacy)) {
    try {
      renameSync(legacy, file);
    } catch {
      try {
        copyFileSync(legacy, file);
        unlinkSync(legacy);
      } catch {
        // Leave the legacy file in place if it can't be moved.
      }
    }
    if (existsSync(file)) chmodBestEffort(file, 0o600);
  }
  return file;
}

/** Write a config file owner-only (0600). */
export function writeConfigFile(file: string, data: string): void {
  writeFileSync(file, data, { encoding: "utf8", mode: 0o600 });
  chmodBestEffort(file, 0o600);
}

/** Make sure a file exists with 0600 perms (for files written by other tools, e.g. ssh). */
export function ensureConfigFile(file: string): void {
  if (!existsSync(file)) writeFileSync(file, "", { mode: 0o600 });
  chmodBestEffort(file, 0o600);
}
