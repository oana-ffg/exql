import type { Cell, Column } from "./types";
const numeric = new Set([
  "bigint",
  "int",
  "smallint",
  "tinyint",
  "decimal",
  "numeric",
  "money",
  "smallmoney",
  "float",
  "real",
]);
const binary = new Set(["binary", "varbinary", "timestamp", "rowversion"]);
// Staged edits are not validated until saved, so only plain literals are emitted unquoted;
// anything else, such as 1+2 or +1, is quoted as text rather than becoming an expression.
const numberLiteral = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/;
const binaryLiteral = /^0x[0-9a-f]*$/i;
export function formatClock(milliseconds: number) {
  const total = Math.max(0, Math.floor(milliseconds / 1000));
  const seconds = String(total % 60).padStart(2, "0");
  const minutes = Math.floor(total / 60) % 60;
  const hours = Math.floor(total / 3600);
  return hours
    ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}`
    : `${minutes}:${seconds}`;
}
// Below this, two decimals would round up to "60.00s".
const secondsDisplayLimit = 59_995;
export const formatElapsed = (milliseconds: number) =>
  milliseconds < secondsDisplayLimit
    ? `${(milliseconds / 1000).toFixed(2)}s`
    : formatClock(milliseconds);
export function formatRowCountSummary(
  loaded: number,
  total: number | null,
  tableTotal: number | null | undefined,
  filtered: boolean,
  countTimedOut = false,
) {
  const summary = `${loaded.toLocaleString()} ${loaded === 1 ? "row" : "rows"} loaded`;
  if (filtered) {
    if (total !== null && tableTotal != null)
      return `${summary} · ${total.toLocaleString()} matching of ${tableTotal.toLocaleString()} total`;
    // Never label a matching count as the total when the table's own count is unavailable.
    if (total !== null)
      return `${summary} · ${total.toLocaleString()} matching${countTimedOut ? " · table count timed out" : ""}`;
    return `${summary}${countTimedOut ? " · count timed out" : ""}`;
  }
  if (total !== null) return `${summary} · ${total.toLocaleString()} total`;
  return `${summary}${countTimedOut ? " · count timed out" : ""}`;
}
export const formatPageRange = (
  loaded: number,
  offset: number,
  total: number | null,
) => {
  const start = loaded ? offset + 1 : 0;
  const end = loaded ? offset + loaded : 0;
  return `${start.toLocaleString()}–${end.toLocaleString()}${
    total !== null ? ` of ${total.toLocaleString()}` : ""
  }`;
};
export const quoteIdentifier = (name: string) =>
  `[${name.replaceAll("]", "]]")}]`;
const csvCell = (value: Cell) =>
  value === null ? "" : `"${value.replaceAll('"', '""')}"`;
function parseBit(value: string): boolean {
  if (value === "true" || value === "1") return true;
  if (value === "false" || value === "0") return false;
  throw new Error("Bit values must be true, false, 1, or 0.");
}
export function jsonRows(columns: Column[], rows: Cell[][]): string {
  return (
    "[\n" +
    rows
      .map(
        (row) =>
          "  {" +
          columns
            .map((column, i) => {
              const value = row[i];
              const encoded =
                value === null
                  ? "null"
                  : column.type === "bit"
                    ? String(parseBit(value))
                    : numeric.has(column.type) && numberLiteral.test(value)
                      ? value
                      : JSON.stringify(value);
              return `${JSON.stringify(column.name)}: ${encoded}`;
            })
            .join(", ") +
          "}",
      )
      .join(",\n") +
    "\n]"
  );
}
export function csvRows(columns: Column[], rows: Cell[][]): string {
  return [
    columns.map((c) => csvCell(c.name)).join(","),
    ...rows.map((row) => row.map(csvCell).join(",")),
  ].join("\r\n");
}
function sqlValue(column: Column, value: Cell): string {
  if (value === null) return "NULL";
  if (column.type === "bit") return parseBit(value) ? "1" : "0";
  if (
    (numeric.has(column.type) && numberLiteral.test(value)) ||
    (binary.has(column.type) && binaryLiteral.test(value))
  )
    return value;
  return `N'${value.replaceAll("'", "''")}'`;
}
export function sqlRows(
  columns: Column[],
  rows: Cell[][],
  schema: string,
  table: string,
): string {
  // Let SQL Server generate identity, computed, and rowversion values in the destination.
  const selected = columns
    .map((column, index) => ({ column, index }))
    .filter(({ column }) => !column.generated);
  const target = `${quoteIdentifier(schema)}.${quoteIdentifier(table)}`;
  return rows
    .map((row) =>
      selected.length
        ? `INSERT INTO ${target} (${selected.map(({ column }) => quoteIdentifier(column.name)).join(", ")}) VALUES (${selected.map(({ column, index }) => sqlValue(column, row[index])).join(", ")});`
        : `INSERT INTO ${target} DEFAULT VALUES;`,
    )
    .join("\n");
}
export function querySqlRows(columns: Column[], rows: Cell[][]): string {
  return (
    rows
      .map(
        (row) =>
          "SELECT " +
          columns
            .map((column, i) => {
              const value = sqlValue(column, row[i]);
              const expression =
                column.type === "bit" ? `CAST(${value} AS bit)` : value;
              return `${expression} AS ${quoteIdentifier(column.name)}`;
            })
            .join(", "),
      )
      .join("\nUNION ALL\n") + ";"
  );
}
// Fences one backtick longer than any run in the content keep embedded backticks literal.
function fenced(content: string, language: string) {
  let longest = 0;
  for (const [run] of content.matchAll(/`+/g))
    longest = Math.max(longest, run.length);
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}${language}\n${content}\n${fence}`;
}
export function resultsText(
  results: { rowCount: number; csv: string }[],
  recordsAffected: number,
  messages: string[],
  error: string | null = null,
): string {
  return [
    ...results.map(
      ({ rowCount, csv }, index) =>
        `Result ${index + 1} of ${results.length} · ${rowCount.toLocaleString("en-US")} ${rowCount === 1 ? "row" : "rows"}\n` +
        fenced(csv.replace(/\r?\n$/, ""), "csv"),
    ),
    ...(messages.length
      ? [`Messages\n${fenced(messages.join("\n"), "text")}`]
      : []),
    ...(recordsAffected >= 0 ? [`${recordsAffected} rows affected`] : []),
    ...(error ? [`Error\n${fenced(error, "text")}`] : []),
  ].join("\n\n");
}
