// The sync command's request: POST /cli/sync with the tags the local copy
// holds (each table's check, and a tag for each piece it holds: a month of
// rows, "other", or "all" for a table kept whole), answered with each
// table's pieces the copy lacks and, for tables with nothing new, that
// they're unchanged. The request carries the saved sign-in, which
// requireDeploySession has already pinned to Driggsby itself, and never
// follows a redirect. Everything in an answer is checked before the command
// writes any of it: only tables this CLI knows, plain column names, the
// column types the copy uses, rows of plain values the width of their
// columns, and every row in the piece its own month files it under, so a
// piece's replacement always removes exactly its rows.
import { CliError } from "../cli-error.ts";
import { type DeploySession, SIGN_IN_AGAIN_MESSAGE } from "../deploy/api-session.ts";
import { capForTerminal } from "../terminal-text.ts";

export const SYNC_TABLES = ["cash_transactions", "investment_activity", "cash_transaction_items", "accounts", "holdings"] as const;
export type SyncTableName = (typeof SYNC_TABLES)[number];
export const COLUMN_TYPES = ["TEXT", "REAL", "INTEGER", "BOOLEAN", "JSON TEXT"] as const;
export type ColumnType = (typeof COLUMN_TYPES)[number];
// What Driggsby takes back as a tag: 32 lowercase hex characters. An
// answer's tags are checked against it, and so are the tags the copy sends
// back.
export const TAG = /^[0-9a-f]{32}$/;
// A month piece: four ASCII digits, a dash, two ASCII digits, and nothing
// else. The copy's SQL uses the same rule (sync-copy.ts).
export const MONTH = /^[0-9]{4}-[0-9]{2}$/;
export const OTHER_PIECE = "other";
export const ALL_PIECE = "all";
// Far past a century of months.
export const MAX_PIECES = 2000;

export interface SyncColumn {
  name: string;
  type: ColumnType;
}
export type SyncValue = string | number | null;
export interface HeldTable {
  check: string | null;
  pieces: Record<string, string>;
}
export type HeldCopy = Partial<Record<SyncTableName, HeldTable>>;
// check: null until the copy, once this lands, holds every listed piece.
export interface ChangedTable {
  check: string | null;
  columns: SyncColumn[];
  pieceColumn: string | null;
  manifest: Record<string, string>;
  pieces: Record<string, SyncValue[][]>;
}
export type TableAnswer = { check: string; unchanged: true } | ChangedTable;
export type SyncAnswer =
  | { kind: "ok"; dataAsOf: string; checkAgainAfterMs: number; complete: boolean; tables: Partial<Record<SyncTableName, TableAnswer>> }
  | { kind: "needs-pro"; message: string }
  // A limit that lasts longer than a minute, in Driggsby's words.
  | { kind: "limited"; message: string }
  // retryAfterMs: how long Driggsby asked to wait, when it asked.
  | { kind: "busy"; retryAfterMs: number | null }
  | { kind: "offline" };

export const SYNC_NOT_AVAILABLE_MESSAGE = "This sign-in can't keep a local copy. Sign in again and approve the request:\n  npx driggsby@latest login";
// An answer this CLI can't read; the latest version is the fix.
export const TROUBLE =
  "Driggsby sent an answer this version of the CLI can't read, so nothing was written. Run the latest version:\n  npx driggsby@latest sync";

// Inside a coding agent's two-minute limit on one command, for the largest
// answer on a slow connection.
const TIMEOUT_MS = 110_000;
const MAX_SERVER_MESSAGE_CHARS = 1_000;
const MAX_CHECK_AGAIN_SECONDS = 86_400;
const COLUMN_NAME = /^[a-z_][a-z0-9_]{0,62}$/;
const UTC_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

export function pieceOf(value: SyncValue): string {
  return typeof value === "string" && MONTH.test(value) ? value : OTHER_PIECE;
}

export async function requestSync(session: DeploySession, held: HeldCopy, options: { timeoutMs?: number } = {}): Promise<SyncAnswer> {
  const tables = Object.fromEntries(
    Object.entries(held).map(([name, table]) => [name, table.check === null ? { pieces: table.pieces } : { check: table.check, pieces: table.pieces }]),
  );
  let response: Response;
  let text: string;
  try {
    // Bare headers on purpose, as for /mcp: Driggsby refuses anything that
    // looks like a browser call, and Node's fetch adds no Origin of its own.
    response = await fetch(new URL("/cli/sync", session.baseUrl), {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${session.token}` },
      body: JSON.stringify({ version: 2, tables }),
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
    return error instanceof Error && error.name === "TimeoutError" ? { kind: "busy", retryAfterMs: null } : { kind: "offline" };
  }
  const payload = parsed(text);
  const description = serverMessage(field(payload, "error_description"));
  const retryAfter = Number(response.headers.get("retry-after"));
  if (response.status === 402) {
    return { kind: "needs-pro", message: description };
  }
  if (response.status === 403 && field(payload, "error") === "cli_sign_in_required") {
    throw new CliError(SYNC_NOT_AVAILABLE_MESSAGE, 1);
  }
  if (response.status === 429 && retryAfter > 60 && description !== "") {
    return { kind: "limited", message: description };
  }
  if (response.status === 429 || response.status >= 500) {
    // A minute's limit asks for a minute at most; a busy Driggsby may ask
    // for up to an hour.
    const longest = response.status === 429 ? 60 : 3600;
    return { kind: "busy", retryAfterMs: Number.isInteger(retryAfter) && retryAfter >= 1 && retryAfter <= longest ? retryAfter * 1000 : null };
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

// An answer's body, checked whole; null for anything else. Exported for the
// copy's tests.
export function readAnswer(payload: unknown): SyncAnswer | null {
  const dataAsOf = field(payload, "data_as_of");
  const tables = field(payload, "tables");
  const complete = field(payload, "complete");
  const checkAgain = field(payload, "check_again_after");
  // Printed and stored as given, so only a plain UTC time passes.
  if (typeof dataAsOf !== "string" || !UTC_TIME.test(dataAsOf) || !isRecord(tables) || typeof complete !== "boolean") return null;
  if (typeof checkAgain !== "number" || !Number.isInteger(checkAgain) || checkAgain < 1 || checkAgain > MAX_CHECK_AGAIN_SECONDS) return null;
  const read: Partial<Record<SyncTableName, TableAnswer>> = {};
  for (const name of SYNC_TABLES) {
    if (!(name in tables)) continue;
    const table = readTable(tables[name]);
    if (table === null) return null;
    read[name] = table;
  }
  return { kind: "ok", dataAsOf, checkAgainAfterMs: checkAgain * 1000, complete, tables: read };
}

function readTable(value: unknown): TableAnswer | null {
  if (!isRecord(value)) return null;
  if (value.unchanged !== undefined) {
    return value.unchanged === true && typeof value.check === "string" && TAG.test(value.check) ? { check: value.check, unchanged: true } : null;
  }
  const check = value.check === null ? null : typeof value.check === "string" && TAG.test(value.check) ? value.check : undefined;
  const pieceColumn = value.piece_column === null ? null : typeof value.piece_column === "string" ? value.piece_column : undefined;
  const columns = readColumns(value.columns);
  if (check === undefined || pieceColumn === undefined || columns === null) return null;
  const at = columns.findIndex((column) => column.name === pieceColumn && column.type === "TEXT");
  if (pieceColumn !== null && at === -1) return null;
  const manifest = readManifest(value.manifest, pieceColumn !== null);
  if (manifest === null || !isRecord(value.pieces)) return null;
  // No inherited names: a piece called "constructor" is no listed piece.
  const pieces = Object.create(null) as Record<string, SyncValue[][]>;
  for (const [key, rows] of Object.entries(value.pieces)) {
    if (!Object.hasOwn(manifest, key)) return null;
    const read = readRows(rows, columns.length, (row) => at === -1 || pieceOf(row[at] ?? null) === key);
    if (read === null) return null;
    pieces[key] = read;
  }
  return { check, columns, pieceColumn, manifest, pieces };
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

// By month (and other) for a table split by month; "all" alone for a table
// kept whole.
function readManifest(value: unknown, byMonth: boolean): Record<string, string> | null {
  if (!isRecord(value)) return null;
  const entries = Object.entries(value);
  if (entries.length > MAX_PIECES) return null;
  const manifest = Object.create(null) as Record<string, string>;
  for (const [key, tag] of entries) {
    const known = byMonth ? MONTH.test(key) || key === OTHER_PIECE : key === ALL_PIECE;
    if (!known || typeof tag !== "string" || !TAG.test(tag)) return null;
    manifest[key] = tag;
  }
  return manifest;
}

function readRows(value: unknown, width: number, belongs: (row: SyncValue[]) => boolean): SyncValue[][] | null {
  if (!Array.isArray(value)) return null;
  const rows: SyncValue[][] = [];
  for (const row of value as unknown[]) {
    if (!Array.isArray(row) || row.length !== width) return null;
    const values: SyncValue[] = [];
    for (const cell of row as unknown[]) {
      if (cell !== null && typeof cell !== "string" && !(typeof cell === "number" && Number.isFinite(cell))) return null;
      values.push(cell);
    }
    if (!belongs(values)) return null;
    rows.push(values);
  }
  return rows;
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
