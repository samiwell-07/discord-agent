import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { changesIn, repositoryOf } from "./changes.ts";
import { UserError } from "./projects.ts";

let folder: string;
beforeEach(async () => void (folder = await mkdtemp(join(tmpdir(), "changes-"))));
afterEach(() => rm(folder, { recursive: true, force: true }));

const git = (...args: string[]) =>
  execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "core.autocrlf=false", ...args], { cwd: folder, stdio: "pipe" });
const write = (name: string, content: string) => writeFile(join(folder, name), content);

test("changed, new, deleted and staged files are listed, and ignored ones are not", async () => {
  git("init", "--quiet");
  await mkdir(join(folder, "src"));
  await write(".gitignore", ".env\n");
  await write("src/été.ts", "one\ntwo\n");
  await write("old.ts", "gone\n");
  git("add", "--all");
  const first = await changesIn(folder, "App");
  assert.match(first.text, /\*\*3 files changed\*\*/, "a project without a commit works too");
  git("commit", "--quiet", "--message", "First");
  assert.deepEqual(await changesIn(folder, "App"), { text: "Nothing changed in **App** since its last commit." });

  await write("src/été.ts", "one\nthree\nfour\n");
  git("add", "--all");
  await rm(join(folder, "old.ts"));
  await write("new `file`.ts", "secret plan\n");
  await write(".env", "TOKEN=secret\n");
  const { text, diff } = await changesIn(folder, "App");
  assert.match(text, /\*\*3 files changed\*\*/);
  for (const line of ["+2 −1 `src/été.ts`", "+0 −1 `old.ts`", "new `new 'file'.ts`"]) assert.ok(text.includes(line), `${line} in ${text}`);
  assert.match(diff!, /-two\n\+three\n\+four/);
  assert.doesNotMatch(text + diff, /\.env|TOKEN|secret plan/);
});

test("a long list is cut, a folder inside a project shows only its own files, and one without Git is explained", async () => {
  await assert.rejects(changesIn(folder, "App"), (error) => error instanceof UserError && /does not use Git/.test(error.message));

  git("init", "--quiet");
  await mkdir(join(folder, "part"));
  await write("outside.ts", "");
  await Promise.all(Array.from({ length: 200 }, (_, index) => write(`part/${"long".repeat(10)}${index}.ts`, "")));
  const { text, diff } = await changesIn(join(folder, "part"), "App");
  assert.match(text, /\*\*200 files changed\*\*[^]*and \d+ more/);
  assert.ok(text.length <= 2000, `${text.length} characters`);
  assert.doesNotMatch(text, /outside/);
  assert.equal(diff, undefined, "new files are only named");
});

test("a repository is known by its owner and name, and nothing else of its address is shown", async () => {
  assert.equal(await repositoryOf(folder), undefined);
  git("init", "--quiet");
  assert.equal(await repositoryOf(folder), undefined);
  git("remote", "add", "origin", "https://alex:ghp_secret@github.com/samiwell-07/discord-agent.git");
  assert.equal(await repositoryOf(folder), "samiwell-07/discord-agent");
  for (const address of ["git@github.com:samiwell-07/discord-agent.git", "https://ghp_secret@github.com/samiwell-07/discord-agent/"]) {
    git("remote", "set-url", "origin", address);
    assert.equal(await repositoryOf(folder), "samiwell-07/discord-agent", address);
  }
});
