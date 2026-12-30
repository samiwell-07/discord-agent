import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ProjectStore, saveFolder } from "./projects.ts";

try {
  const [input] = process.argv.slice(2);
  if (!input) throw new Error("Drag a folder onto add-folder.cmd, or run: .\\add-folder.cmd C:\\dev\\my-app");
  // Windows leaves a quote behind after a path that ends with a backslash.
  const folder = resolve(input.replace(/"$/, ""));
  const store = await ProjectStore.open(fileURLToPath(new URL("../../data/projects.json", import.meta.url)));
  const isNew = await saveFolder(store, folder);
  console.log(isNew ? `Added ${folder}. It appears in Discord in a few seconds, or when the bot starts.` : `${folder} is already linked.`);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
