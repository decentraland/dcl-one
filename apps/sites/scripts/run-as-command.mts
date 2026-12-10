import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * Whether the command names this module's file (`node <file>`), for a script that a test also imports: the
 * script runs its work behind this, and an import runs nothing. Pass `import.meta.url`.
 *
 * The named path is compared with its symbolic links resolved, as Node resolves them for `import.meta.url`.
 * Compared as written, the two differ in a checkout reached through a link, and the script would do nothing and
 * exit 0. `import.meta.main` is not used: Node has it from 24.2 and the package allows Node 24.
 */
export function runAsCommand(moduleUrl: string): boolean {
  const named = process.argv[1];
  if (!named) return false;
  let file: string;
  try {
    file = realpathSync(named);
  } catch (error) {
    // An argument that names no file (`node -e <code> <argument>`) is not this module.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  return file === fileURLToPath(moduleUrl);
}
