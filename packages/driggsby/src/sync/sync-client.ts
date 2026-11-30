// The sync command's one request: POST /cli/sync with the tags the local
// copy holds, answered with each table whose rows changed (its columns and
// rows) and, for the rest, that they're unchanged. The request carries the
// saved sign-in, which requireDeploySession has already pinned to Driggsby
// itself, and never follows a redirect. Everything in an answer is checked
// before the command writes any of it: only tables this CLI knows, plain
// column names, the column types the copy uses, and rows of plain values
// the width of their columns.
import { CliError } from "../cli-error.ts";
import { type DeploySession, SIGN_IN_AGAIN_MESSAGE } from "../deploy/api-session.ts";
import { capForTerminal } from "../terminal-text.ts";

export const SYNC_TABLES = ["cash_transactions", "investment_activity", "cash_transaction_items", "accounts", "holdings"] as const;
export type SyncTableName = (typeof SYNC_TABLES)[number];
export const COLUMN_TYPES = ["TEXT", "REAL", "INTEGER", "BOOLEAN", "JSON TEXT"] as const;
export type ColumnType = (typeof COLUMN_TYPES)[number];
// What Driggsby takes back as a tag: printable ASCII, at most 200
// characters. An answer's tags are checked against it, and so are the tags
// the copy sends back.
export const TAG = /^[\x21-\x7e]{1,200}$/;

export interface SyncColumn {
  name: string;
  type: ColumnType;
}
export type SyncValue = string | number | null;
export type TableAnswer = { tag: string; unchanged: true } | { tag: string; columns: SyncColumn[]; rows: SyncValue[][]; rowCount: number };
export type SyncAnswer =
  | { kind: "ok"; dataAsOf: string; tables: Partial<Record<SyncTableName, TableAnswer>> }
  | { kind: "needs-pro"; message: string }
  // A limit that lasts longer than a minute, in Driggsby's words.
  | { kind: "limited"; message: string }
  | { kind: "busy" }
  | { kind: "offline" };

export const SYNC_NOT_AVAILABLE_MESSAGE = "This sign-in can't keep a local copy. Sign in again and approve the request:\n  npx driggsby@latest login";
// An answer this CLI can't read; the latest version is the fix.
export const TROUBLE =
  "Driggsby sent an answer this version of the CLI can't read, so nothing was written. Run the latest version:\n  npx driggsby@latest sync";

// Inside a coding agent's two-minute limit on one command, for the largest
// first copy on a slow connection.
const TIMEOUT_MS = 110_000;
const MAX_SERVER_MESSAGE_CHARS = 1_000;
const COLUMN_NAME = /^[a-z_][a-z0-9_]{0,62}$/;
const UTC_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

export async function requestSync(
  session: DeploySession,
  held: Partial<Record<SyncTableName, string>>,
  options: { timeoutMs?: number } = {},
): Promise<SyncAnswer> {
  let response: Response;
  let text: string;
  try {
    // Bare headers on purpose, as for /mcp: Driggsby refuses anything that
    // looks like a browser call, and Node's fetch adds no Origin of its own.
    response = await fetch(new URL("/cli/sync", session.baseUrl), {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${session.token}` },
      body: JSON.stringify({ tables: held }),
      redirect: "error",
      signal: AbortSignal.timeout(options.timeoutMs ?? TIMEOUT_MS),
    });
    if (response.status === 401) {
      throw new CliError(SIGN_IN_AGAIN_MESSAGE, 1);
    }
    // The body can drop or stall partway as well as the headers can: that
    // is the connection, never an answer this CLI can't read.
    text = await response.text();
  } catch (error) {
    if (error instanceof CliError) throw error;
    return error instanceof Error && error.name === "TimeoutError" ? { kind: "busy" } : { kind: "offline" };
  }
  const payload = parsed(text);
  const description = serverMessage(field(payload, "error_description"));
  if (response.status === 402) {
    return { kind: "needs-pro", message: description };
  }
  if (response.status === 403 && field(payload, "error") === "cli_sign_in_required") {
    throw new CliError(SYNC_NOT_AVAILABLE_MESSAGE, 1);
  }
  if (response.status === 429 && Number(response.headers.get("retry-after")) > 60 && description !== "") {
    return { kind: "limited", message: description };
  }
  if (response.status === 429 || response.status >= 500) {
    return { kind: "busy" };
  }
  if (response.status !== 200) {
    // Any other refusal says what to do in Driggsby's own words.
    throw new CliError(description === "" ? TROUBLE : description, 1);
  }
  const answer = readAnswer(payload);
  if (answer === null) {
    throw new CliError(TROUBLE, 1);
  }
  return answer;
}

function readAnswer(payload: unknown): SyncAnswer | null {
  const dataAsOf = field(payload, "data_as_of");
  const tables = field(payload, "tables");
  // Printed and stored as given, so only a plain UTC time passes.
  if (typeof dataAsOf !== "string" || !UTC_TIME.test(dataAsOf) || !isRecord(tables)) return null;
  const read: Partial<Record<SyncTableName, TableAnswer>> = {};
  for (const name of SYNC_TABLES) {
    if (!(name in tables)) continue;
    const table = readTable(tables[name]);
    if (table === null) return null;
    read[name] = table;
  }
  return { kind: "ok", dataAsOf, tables: read };
}

function readTable(value: unknown): TableAnswer | null {
  if (!isRecord(value) || typeof value.tag !== "string" || !TAG.test(value.tag)) return null;
  if (value.unchanged === true) return { tag: value.tag, unchanged: true };
  const columns = readColumns(value.columns);
  if (columns === null || !Array.isArray(value.rows)) return null;
  const rows: SyncValue[][] = [];
  for (const row of value.rows as unknown[]) {
    if (!Array.isArray(row) || row.length !== columns.length) return null;
    const values: SyncValue[] = [];
    for (const cell of row as unknown[]) {
      if (cell !== null && typeof cell !== "string" && !(typeof cell === "number" && Number.isFinite(cell))) return null;
      values.push(cell);
    }
    rows.push(values);
  }
  return { tag: value.tag, columns, rows, rowCount: rows.length };
}

function readColumns(value: unknown): SyncColumn[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const columns: SyncColumn[] = [];
  const names = new Set<string>();
  for (const column of value as unknown[]) {
    if (!isRecord(column) || typeof column.name !== "string" || !COLUMN_NAME.test(column.name) || names.has(column.name)) return null;
    const type = COLUMN_TYPES.find((known) => known === column.type);
    if (type === undefined) return null;
    names.add(column.name);
    columns.push({ name: column.name, type });
  }
  return columns;
}

function parsed(text: string): unknown {
  try {
    const value: unknown = JSON.parse(text);
    return value;
  } catch {
    return null;
  }
}

function serverMessage(value: unknown): string {
  return typeof value === "string" ? capForTerminal(value, MAX_SERVER_MESSAGE_CHARS).trim() : "";
}

function field(value: unknown, key: string): unknown {
  return isRecord(value) ? value[key] : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
