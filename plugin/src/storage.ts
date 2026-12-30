import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { SetupError } from "./config.ts";

/** Reads the list stored under `key`, or an empty list if the file does not exist yet. */
export async function readList<T>(file: string, key: string): Promise<T[]> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  try {
    const list = (JSON.parse(text) as Record<string, unknown>)[key];
    if (Array.isArray(list)) return list as T[];
  } catch {
    // Reported below, so that a damaged file is never replaced by an empty one.
  }
  throw new SetupError(`A saved list is damaged. Fix or remove this file:\n  ${file}`);
}

export async function writeList(file: string, key: string, list: readonly unknown[]): Promise<void> {
  const temporary = `${file}.tmp`;
  await mkdir(dirname(file), { recursive: true });
  await writeFile(temporary, `${JSON.stringify({ [key]: list }, null, 2)}\n`);
  await rename(temporary, file);
}
