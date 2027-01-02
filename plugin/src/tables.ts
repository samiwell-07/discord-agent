/** The characters that fit next to each other in a code block on a phone. A longer line would wrap and break the table. */
const MAX_WIDTH = 38;
/** More columns than this get too narrow to read, unless their words are short. */
const MAX_COLUMNS = 3;
const GAP = " │ ";
/** Emoji and Asian characters take the place of two others. */
const WIDE = /\p{Emoji_Presentation}|\ufe0f|[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\uff00-\uff60]/u;
const LINK = /!?\[([^\]\n]*)\]\((?:<[^>\n]*>|[^)\n]*)\)/g;
const WEB_LINK = /(?<!!)\[[^\]\n]+\]\(https?:[^)\s]+\)/g;
const CHARACTERS = new Intl.Segmenter();

/** Discord cannot show Markdown tables, so they are drawn in a code block, where all characters have the same width. */
export function drawTables(text: string): string {
  const lines = text.split("\n");
  const result: string[] = [];
  let fence = "";
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    const [, marker = "", after = ""] = /^\s*(`{3,}|~{3,})(.*)$/.exec(line) ?? [];
    if (!fence) fence = marker;
    else if (marker.startsWith(fence) && !after.trim()) fence = "";

    const headers = cellsOf(line);
    const dashes = cellsOf(lines[index + 1] ?? "");
    const isTable = headers.length > 0 && headers.length === dashes.length && dashes.every((cell) => /^:?-+:?$/.test(cell));
    if (fence || !isTable) {
      result.push(line);
      continue;
    }
    const rows: string[][] = [];
    for (index += 2; cellsOf(lines[index] ?? "").length > 0; index++) {
      const cells = cellsOf(lines[index]!);
      rows.push(headers.map((_, column) => cells[column] ?? ""));
    }
    index--;
    result.push(...(draw(headers, rows) ?? listOf(headers, rows)));
  }
  return result.join("\n");
}

/** The cells of a table row, or nothing when the line cannot be one. */
function cellsOf(line: string): string[] {
  if (!line.includes("|")) return [];
  const row = line.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "");
  return row.split(/(?<!\\)\|/).map((cell) => cell.replaceAll("\\|", "|").trim());
}

/** Returns null when the table is too wide for a phone, or has an address that could not be opened from a code block. */
function draw(headers: readonly string[], rows: readonly string[][]): string[] | null {
  const table = [headers, ...rows].map((row) => row.map(plain));
  if (table.flat().some((cell) => /https?:\/\//.test(cell))) return null;
  const columns = headers.map((_, column) => table.map((row) => row[column]!));
  const longest = (column: readonly string[], separator: RegExp) =>
    Math.max(...column.flatMap((cell) => cell.split(separator)).map(widthOf));
  const wanted = columns.map((column) => longest(column, /\n/));
  const words = columns.map((column) => longest(column, /\s+/));
  const room = MAX_WIDTH - GAP.length * (columns.length - 1);
  if (columns.length > MAX_COLUMNS && sum(words) > room) return null;
  const limits = [...wanted];
  while (sum(limits) > room) {
    // Words are only cut when there is no other way. The first column has the names of the rows, so it shrinks last.
    const roomy = limits.map((width, column) => (width > words[column]! ? width : 0));
    const from = sum(roomy) > 0 ? roomy : limits;
    limits[from.lastIndexOf(Math.max(...from))]!--;
  }
  // A wrapped column can need less than its limit. The column that misses the most gets what is left.
  const widths = columns.map((column, index) => Math.max(...column.flatMap((cell) => wrap(cell, limits[index]!)).map(widthOf)));
  const missing = widths.map((width, column) => wanted[column]! - width);
  const neediest = missing.indexOf(Math.max(...missing));
  widths[neediest] = Math.min(wanted[neediest]!, widths[neediest]! + room - sum(widths));

  const drawn = table.map((row) => {
    const cells = row.map((cell, column) => wrap(cell, widths[column]!));
    const height = Math.max(...cells.map(({ length }) => length));
    return Array.from({ length: height }, (_, line) =>
      cells.map((cell, column) => pad(cell[line] ?? "", widths[column]!)).join(GAP).trimEnd(),
    );
  });
  const divider = widths.map((width) => "─".repeat(width)).join("─┼─");
  const isTall = drawn.slice(1).some(({ length }) => length > 1);
  const body = drawn.flatMap((lines, index) => (index === 1 || (index > 1 && isTall) ? [divider, ...lines] : lines));
  const links = new Set([headers, ...rows].flat().flatMap((cell) => cell.match(WEB_LINK) ?? []));
  return ["```", ...body, "```", ...(links.size > 0 ? [`-# ${[...links].join(" · ")}`] : [])];
}

/** A code block shows Markdown as it is typed, so a cell keeps only its text. */
function plain(cell: string): string {
  return cell
    .split(/(`[^`]*`)/)
    .map((part, index) =>
      index % 2
        ? part.slice(1, -1)
        : part
            .replace(/<br\s*\/?>/gi, "\n")
            .replace(LINK, "$1")
            .replace(/\*\*|~~/g, "")
            .replace(/(?<![\w*])\*([^*\n]+)\*(?![\w*])/g, "$1")
            .replace(/(?<!\w)_([^_\n]+)_(?!\w)/g, "$1")
            .replace(/\\([*_~[\]])/g, "$1"),
    )
    .join("")
    .replaceAll("`", "'");
}

function wrap(text: string, width: number): string[] {
  const lines: string[] = [];
  for (const part of text.split("\n")) {
    let line = "";
    for (let word of part.trim().split(/\s+/)) {
      if (line && widthOf(`${line} ${word}`) <= width) {
        line += ` ${word}`;
        continue;
      }
      if (line) lines.push(line);
      while (widthOf(word) > width) {
        let start = "";
        for (const { segment } of CHARACTERS.segment(word)) {
          if (widthOf(start + segment) > width) break;
          start += segment;
        }
        lines.push(start);
        word = word.slice(start.length);
      }
      line = word;
    }
    lines.push(line);
  }
  return lines;
}

function pad(text: string, width: number): string {
  return text + " ".repeat(Math.max(0, width - widthOf(text)));
}

function widthOf(text: string): number {
  return sum([...CHARACTERS.segment(text)].map(({ segment }) => (WIDE.test(segment) ? 2 : 1)));
}

function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

function listOf(headers: readonly string[], rows: readonly string[][]): string[] {
  const text = (cell: string) => cell.replace(/<br\s*\/?>/gi, " · ");
  const title = headers[0] ? [`-# ${text(headers[0])}`] : [];
  const items = rows.flatMap(([first = "", ...values]) => [
    `- ${first ? `**${text(first).replaceAll("**", "")}**` : "…"}`,
    ...values.flatMap((value, index) => (value ? [`  - ${[headers[index + 1], text(value)].filter(Boolean).join(": ")}`] : [])),
  ]);
  return [...title, ...items];
}
