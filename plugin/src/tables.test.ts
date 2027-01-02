import assert from "node:assert/strict";
import { test } from "node:test";
import { drawTables } from "./tables.ts";

const drawn = (...lines: string[]) => drawTables(lines.join("\n")).split("\n");

test("a table is drawn with long texts wrapped in their column, so that it fits on a phone", () => {
  const lines = drawn(
    ...["Before", "", "| You dig | What happens |", "|---|:---:|"],
    ...["| **In front of a tire** | The wall becomes a ramp, so it takes *less* pull |", "| `a \\| b` | One<br>[two](C:\\two.md) |", "", "After"],
  );
  assert.deepEqual(lines, [
    ...["Before", "", "```"],
    "You dig            │ What happens",
    "───────────────────┼──────────────────",
    "In front of a tire │ The wall becomes",
    "                   │ a ramp, so it",
    "                   │ takes less pull",
    "───────────────────┼──────────────────",
    "a | b              │ One",
    "                   │ two",
    ...["```", "", "After"],
  ]);
  assert.ok(lines.every(({ length }) => length <= 38));
});

test("short rows have no lines between them, and emoji count as two characters", () => {
  assert.deepEqual(drawn("| | A | B | C |", "| - | - | - | - |", "| Fast | ✅ | 10 | no |", "| Free | – | | yes |"), [
    "```",
    "     │ A  │ B  │ C",
    "─────┼────┼────┼────",
    "Fast │ ✅ │ 10 │ no",
    "Free │ –  │    │ yes",
    "```",
  ]);
});

test("a long word is only cut when its column cannot be wider", () => {
  const path = "plugin/src/chat-commands.ts";
  assert.ok(drawn("| File | Use |", "|---|---|", `| ${path} | Answers the commands |`).some((line) => line.startsWith(path)));
  const [, , , first, second] = drawn("| A | B |", "|---|---|", `| ${"x".repeat(60)} | ${"y".repeat(60)} |`);
  assert.equal(first, `${"x".repeat(18)} │ ${"y".repeat(17)}`);
  assert.equal(second, first);
});

test("web links stay below the table, and a table that cannot be drawn is a list", () => {
  assert.deepEqual(drawn("| Fix | State |", "|---|---|", "| [#1](https://example.com/1) | Open |").slice(-2), [
    "```",
    "-# [#1](https://example.com/1)",
  ]);
  assert.deepEqual(drawn("| Site | Address |", "|---|---|", "| Docs | https://example.com/docs |"), [
    "-# Site",
    "- **Docs**",
    "  - Address: https://example.com/docs",
  ]);
  const wide = ["| Laptop | Connection | Description | Responsible |", "|---|---|---|---|", "| One | Established | | Somebody |"];
  assert.deepEqual(drawn(...wide), ["-# Laptop", "- **One**", "  - Connection: Established", "  - Responsible: Somebody"]);
});

test("code, and a table that is still being written, stay as they are", () => {
  const same = ["```md", "| A | B |", "|---|---|", "| 1 | 2 |", "```", "Use a | b", "---", "| not a table |", "", "| A | B |", "|---|"];
  assert.deepEqual(drawn(...same), same);
});
