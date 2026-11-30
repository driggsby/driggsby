// The local copy driggsby sync keeps: ~/.driggsby/driggsby.db, one SQLite
// file written with Node's built-in node:sqlite (Node 22.13 or newer; the
// CLI has no SQLite of its own). Each answer lands in one transaction, so a
// reader sees the copy before it or after it, never part of it, and an
// interrupted sync leaves the copy as it was. The copy runs in WAL mode, so
// a reader mid-query never blocks a sync and is never blocked longer than a
// commit.
//
// ~/.driggsby already holds the saved sign-in, and the CLI never changes
// its permissions; on macOS and Linux sync only checks it is the account's
// own. Two tables in the file are sync's own: driggsby_sync (when the copy
// last checked, when its data last changed, and this file's format) and
// driggsby_sync_tags (each table's tag, sent back on the next sync). Sync
// never deletes, renames or replaces a file, and never changes one that
// isn't a Driggsby copy.
import { chmodSync, closeSync, lstatSync, mkdirSync, openSync, type Stats, statSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { CliError } from "../cli-error.ts";
import { DRIGGSBY_DIRECTORY_NAME } from "../owner-only-file.ts";
import { SYNC_TABLES, type SyncAnswer, type SyncTableName, TAG, type TableAnswer } from "./sync-client.ts";

// Bump when the CLI changes how it writes the file: an older copy is then
// rebuilt from a full answer.
export const FILE_FORMAT = 1;
export const COPY_NAME = "driggsby.db";
const DEFAULT_BUSY_TIMEOUT_MS = 5_000;
// SQLite's primary result codes; node:sqlite reports extended ones, whose
// low byte is the primary.
const SQLITE_BUSY = 5;
// What the read-only check gets from a file whose journal it may not roll
// back: never a copy, which runs in WAL mode.
const SQLITE_READONLY = 8;
const SQLITE_CORRUPT = 11;
const SQLITE_CANTOPEN = 14;
const SQLITE_NOTADB = 26;
// The tables sync writes. A rebuild drops these and nothing else, so a
// table someone added to the file stays.
const OWN_TABLES: readonly string[] = [...SYNC_TABLES, "driggsby_sync", "driggsby_sync_tags"];

export const FOLDER_NOT_PRIVATE_MESSAGE =
  "~/.driggsby, where sync keeps your copy, isn't private to your account: another account owns it or can write to it. " +
  "If it's yours, make it private, then run sync again:\n  chmod 700 ~/.driggsby";
export const NOT_YOURS_MESSAGE =
  "The copy in ~/.driggsby, or a file SQLite keeps beside it, isn't a plain file of your own, so sync won't use it. Move it away, then run sync again.";
export const NOT_A_COPY_MESSAGE =
  "The file at ~/.driggsby/driggsby.db isn't a Driggsby copy, so sync won't change it. Move it away, then run sync again.";
export const NEWER_MESSAGE = "This copy was written by a newer version of driggsby. Run the latest version:\n  npx driggsby@latest sync";
export const DAMAGED_MESSAGE =
  "The copy at ~/.driggsby/driggsby.db is damaged, so sync can't update it. Stop any running sync --watch, move the file away (or delete it), then run sync again for a fresh one:\n  npx driggsby@latest sync";
export const CANT_OPEN_MESSAGE =
  "sync can't open the copy in ~/.driggsby with this account's permissions. Check that the folder and the copy are yours, then run sync again.";

// Another sync (a watch, a second run) is writing the copy.
export class StoreBusy extends Error {}

type OkAnswer = Extract<SyncAnswer, { kind: "ok" }>;

export interface ApplyResult {
  changed: SyncTableName[];
  counts: Partial<Record<SyncTableName, number>>;
  // When the copy's data last changed, by Driggsby's clock.
  dataAsOf: string | null;
}

export interface SyncStore {
  readonly path: string;
  // The file holds a copy: it did when opened, or an answer has landed. A
  // file with no data yet stays when a sync stops (another sync may be
  // filling it); until then nothing calls it a copy.
  readonly hasCopy: boolean;
  heldTags: () => Partial<Record<SyncTableName, string>>;
  apply: (answer: OkAnswer, checkedAt: string, sent?: Partial<Record<SyncTableName, string>>) => ApplyResult;
  // The file this store opened is still the one at its path: false once it
  // was moved or deleted (a watch then stops rather than update a file no
  // one can find).
  stillAtPath: () => boolean;
  close: () => void;
}

// node:sqlite arrived unflagged in Node 22.13 and 23.4.
export function sqliteSupported(version: string = process.versions.node): boolean {
  const [major = 0, minor = 0] = version.split(".").map((part) => Number.parseInt(part, 10));
  if (major === 22) return minor >= 13;
  if (major === 23) return minor >= 4;
  return major >= 24;
}

export function copyPath(home: string): string {
  return join(home, DRIGGSBY_DIRECTORY_NAME, COPY_NAME);
}

export async function openStore(home: string, options: { busyTimeoutMs?: number } = {}): Promise<SyncStore> {
  const Database = await loadSqlite();
  const uid = process.platform === "win32" ? undefined : process.getuid?.();
  const folder = join(home, DRIGGSBY_DIRECTORY_NAME);
  const path = join(folder, COPY_NAME);
  try {
    // The mode applies only when this makes the folder.
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    if (uid !== undefined) checkFolder(folder, uid);
    checkFiles(path, uid);
    createIfMissing(path);
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError(CANT_OPEN_MESSAGE, 1);
  }
  const busyTimeout = `PRAGMA busy_timeout = ${String(Math.max(0, Math.trunc(options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS)))}`;
  let db: DatabaseSync | null = null;
  try {
    // Read-only first: opening another app's database read-write would fold
    // its log into it or roll back its journal, changing a file that isn't
    // a copy.
    const state = classify(Database, path, busyTimeout);
    if (state === "foreign") throw new CliError(NOT_A_COPY_MESSAGE, 1);
    if (state === "newer") throw new CliError(NEWER_MESSAGE, 1);
    // Only now that it's a copy (or an empty new file) is anything about it
    // changed.
    makePrivate(path, uid);
    db = new Database(path);
    db.exec(busyTimeout);
    db.exec("PRAGMA journal_mode = WAL");
    return new Store(db, path, state === "older", state !== "fresh");
  } catch (error) {
    db?.close();
    throw openFailure(error);
  }
}

function classify(Database: typeof DatabaseSync, path: string, busyTimeout: string): ReturnType<typeof copyState> {
  const probe = new Database(path, { readOnly: true });
  try {
    probe.exec(busyTimeout);
    return copyState(probe);
  } finally {
    probe.close();
  }
}

// ~/.driggsby, after any link the person made, is a folder this account
// owns that no other account can write to: one that could would plant a
// file SQLite keeps beside the copy, or swap it. Nothing here changes
// anything. Exported for its test.
export function checkFolder(folder: string, uid: number): void {
  const found = statSync(folder);
  if (!found.isDirectory()) throw new CliError(CANT_OPEN_MESSAGE, 1);
  if (found.uid !== uid || (found.mode & 0o022) !== 0) throw new CliError(FOLDER_NOT_PRIVATE_MESSAGE, 1);
}

// The copy and the files SQLite keeps beside it (its write-ahead log, its
// shared-memory index, a rollback journal), where present, are plain files
// of this account's own (on Windows, plain files). Nothing here changes
// anything. Exported for its test.
export function checkFiles(path: string, uid: number | undefined): void {
  for (const file of sideFiles(path)) {
    const found = statIfThere(file);
    if (found !== null && !ownPlainFile(found, uid)) throw new CliError(NOT_YOURS_MESSAGE, 1);
  }
}

// A copy's files become this account's alone once it's known to be a copy.
// Each is looked at again just before, so one that became a link since is
// refused, never followed. (By path, not through a file handle: closing a
// handle on a file SQLite has open would drop SQLite's own locks on it.)
// Exported for its test.
export function makePrivate(path: string, uid: number | undefined): void {
  if (uid === undefined) return;
  for (const file of sideFiles(path)) {
    const found = statIfThere(file);
    if (found === null) continue;
    if (!ownPlainFile(found, uid)) throw new CliError(NOT_YOURS_MESSAGE, 1);
    if ((found.mode & 0o077) !== 0) chmodSync(file, 0o600);
  }
}

// Two first syncs at once may both find the file missing; the second goes
// on with the file the first made.
function createIfMissing(path: string): void {
  try {
    closeSync(openSync(path, "wx", 0o600));
  } catch (error) {
    if (errorCode(error) !== "EEXIST") throw error;
  }
}

function sideFiles(path: string): string[] {
  return [path, `${path}-wal`, `${path}-shm`, `${path}-journal`];
}

// One name only: a second name could be a file the person keeps elsewhere,
// which SQLite would write over.
function ownPlainFile(found: Stats, uid: number | undefined): boolean {
  return found.isFile() && (uid === undefined || (found.uid === uid && found.nlink === 1));
}

// lstat: a link reads as a link, never as what it points to.
function statIfThere(file: string): Stats | null {
  try {
    return lstatSync(file);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  }
}

// What a failure to open reads as: not a copy only when SQLite says the
// file isn't a database; busy when another sync holds it.
function openFailure(error: unknown): Error {
  if (error instanceof CliError) return error;
  if (isBusy(error)) return new StoreBusy();
  if (errcode(error) === SQLITE_NOTADB || errcode(error) === SQLITE_READONLY) return new CliError(NOT_A_COPY_MESSAGE, 1);
  if (errcode(error) === SQLITE_CORRUPT) return new CliError(DAMAGED_MESSAGE, 1);
  if (errcode(error) === SQLITE_CANTOPEN || errorCode(error) === "EACCES" || errorCode(error) === "EPERM") return new CliError(CANT_OPEN_MESSAGE, 1);
  return error instanceof Error ? error : new Error("the copy couldn't be opened");
}

// "fresh": nothing at all in it, and no other app's mark; "current",
// "older" or "newer": a Driggsby copy, in this format, an earlier one, or a
// later CLI's; "foreign": anything else, a view or an index alone included.
// Reading a file that isn't SQLite throws SQLITE_NOTADB.
function copyState(db: DatabaseSync): "fresh" | "current" | "older" | "newer" | "foreign" {
  const entries = db.prepare("SELECT type, name FROM sqlite_master").all();
  if (entries.length === 0) return pragma(db, "user_version") === 0 && pragma(db, "application_id") === 0 ? "fresh" : "foreign";
  const tables = entries.filter((entry) => entry.type === "table").map((entry) => String(entry.name));
  if (!tables.includes("driggsby_sync")) return "foreign";
  const format = storedFormat(db);
  if (format === null) return "foreign";
  if (format > FILE_FORMAT) return "newer";
  return format === FILE_FORMAT && tables.includes("driggsby_sync_tags") ? "current" : "older";
}

// The copy's format, 0 when it has none yet, or null for a driggsby_sync
// table of another shape.
function storedFormat(db: DatabaseSync): number | null {
  try {
    const format = db.prepare("SELECT format FROM driggsby_sync LIMIT 1").get()?.format;
    if (format === undefined) return 0;
    return typeof format === "number" ? format : null;
  } catch {
    return null;
  }
}

function pragma(db: DatabaseSync, name: "user_version" | "application_id"): unknown {
  return db.prepare(`PRAGMA ${name}`).get()?.[name];
}

class Store implements SyncStore {
  private readonly db: DatabaseSync;
  private readonly opened: Stats;
  private rebuild: boolean;
  readonly path: string;
  hasCopy: boolean;

  constructor(db: DatabaseSync, path: string, rebuild: boolean, hasCopy: boolean) {
    this.db = db;
    this.path = path;
    this.opened = lstatSync(path);
    this.rebuild = rebuild;
    this.hasCopy = hasCopy;
  }

  stillAtPath(): boolean {
    const now = statIfThere(this.path);
    return now !== null && now.dev === this.opened.dev && now.ino === this.opened.ino;
  }

  // Only tags Driggsby would take back: a tag edited by hand would refuse
  // every sync, and without it its table comes whole.
  heldTags(): Partial<Record<SyncTableName, string>> {
    if (this.rebuild || !this.hasTable("driggsby_sync_tags")) return {};
    const held: Partial<Record<SyncTableName, string>> = {};
    for (const row of this.db.prepare("SELECT name, tag FROM driggsby_sync_tags").all()) {
      const name = SYNC_TABLES.find((known) => known === row.name);
      if (name !== undefined && typeof row.tag === "string" && TAG.test(row.tag) && this.hasTable(name)) {
        held[name] = row.tag;
      }
    }
    return held;
  }

  // sent: the tags the request carried. An unchanged table takes its new
  // tag only while the copy still holds the one sent, so an answer that
  // lands after another sync's newer one never marks older rows current.
  apply(answer: OkAnswer, checkedAt: string, sent: Partial<Record<SyncTableName, string>> = this.heldTags()): ApplyResult {
    this.begin();
    const changed: SyncTableName[] = [];
    try {
      // A newer CLI wrote the copy since this one opened it (an old watch
      // left running): never write over it, nor mark it as this format.
      if ((storedFormat(this.db) ?? 0) > FILE_FORMAT) throw new CliError(NEWER_MESSAGE, 1);
      if (this.rebuild) this.dropOwnTables();
      this.ensureOwnTables();
      for (const name of SYNC_TABLES) {
        const table = answer.tables[name];
        if (table === undefined) continue;
        if ("unchanged" in table) {
          const held = sent[name];
          if (held !== undefined) {
            this.db.prepare("UPDATE driggsby_sync_tags SET tag = ? WHERE name = ? AND tag = ?").run(table.tag, name, held);
          }
          continue;
        }
        this.replace(name, table);
        changed.push(name);
        this.db.prepare("INSERT INTO driggsby_sync_tags (name, tag) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET tag = excluded.tag").run(name, table.tag);
      }
      // The format is written only when sync's tables are made (a new copy,
      // a rebuild), never moved by an apply.
      this.db.prepare("UPDATE driggsby_sync SET checked_at = ?").run(checkedAt);
      if (changed.length > 0 || this.rebuild) {
        this.db.prepare("UPDATE driggsby_sync SET data_as_of = ?").run(answer.dataAsOf);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.rollback();
      if (errcode(error) === SQLITE_CORRUPT) throw new CliError(DAMAGED_MESSAGE, 1);
      throw isBusy(error) ? new StoreBusy() : error;
    }
    this.rebuild = false;
    this.hasCopy = true;
    const dataAsOf = this.db.prepare("SELECT data_as_of FROM driggsby_sync LIMIT 1").get()?.data_as_of;
    return { changed, counts: this.counts(), dataAsOf: typeof dataAsOf === "string" ? dataAsOf : null };
  }

  close(): void {
    this.db.close();
  }

  private begin(): void {
    try {
      this.db.exec("BEGIN IMMEDIATE");
    } catch (error) {
      throw isBusy(error) ? new StoreBusy() : error;
    }
  }

  private rollback(): void {
    try {
      this.db.exec("ROLLBACK");
    } catch {
      // Nothing was begun, or SQLite already rolled it back.
    }
  }

  // An older copy: the tables sync writes go, inside the same transaction
  // as the full answer that replaces them. Any other table stays.
  private dropOwnTables(): void {
    for (const name of OWN_TABLES) {
      this.db.exec(`DROP TABLE IF EXISTS ${quoted(name)}`);
    }
  }

  private ensureOwnTables(): void {
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS driggsby_sync (checked_at TEXT, data_as_of TEXT, format INTEGER NOT NULL);" +
        "CREATE TABLE IF NOT EXISTS driggsby_sync_tags (name TEXT PRIMARY KEY, tag TEXT NOT NULL)",
    );
    if (this.db.prepare("SELECT count(*) AS n FROM driggsby_sync").get()?.n === 0) {
      this.db.prepare("INSERT INTO driggsby_sync (checked_at, data_as_of, format) VALUES (NULL, NULL, ?)").run(FILE_FORMAT);
    }
  }

  // Table and column names were checked against fixed rules before this
  // (sync-client.ts); values are always bound, never written into SQL.
  private replace(name: SyncTableName, table: Extract<TableAnswer, { columns: unknown }>): void {
    this.db.exec(`DROP TABLE IF EXISTS ${quoted(name)}`);
    this.db.exec(`CREATE TABLE ${quoted(name)} (${table.columns.map((column) => `${quoted(column.name)} ${column.type}`).join(", ")})`);
    const insert = this.db.prepare(`INSERT INTO ${quoted(name)} VALUES (${table.columns.map(() => "?").join(", ")})`);
    for (const row of table.rows) {
      if (row.length !== table.columns.length) {
        throw new Error("a row doesn't match its table's columns");
      }
      insert.run(...row);
    }
  }

  private counts(): Partial<Record<SyncTableName, number>> {
    const counts: Partial<Record<SyncTableName, number>> = {};
    for (const name of SYNC_TABLES) {
      if (!this.hasTable(name)) continue;
      const row = this.db.prepare(`SELECT count(*) AS n FROM ${quoted(name)}`).get();
      counts[name] = typeof row?.n === "number" ? row.n : 0;
    }
    return counts;
  }

  private hasTable(name: string): boolean {
    return this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
  }
}

function quoted(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

function errcode(error: unknown): number | null {
  return error instanceof Error && "errcode" in error && typeof error.errcode === "number" ? error.errcode & 0xff : null;
}

function errorCode(error: unknown): unknown {
  return error instanceof Error && "code" in error ? error.code : undefined;
}

// SQLITE_BUSY and its extended codes (recovery, snapshot, timeout).
export function isBusy(error: unknown): boolean {
  return errcode(error) === SQLITE_BUSY;
}

// node:sqlite says it's experimental on Node 22 and 23; that line is for
// developers, not for someone syncing a copy, so it's kept out of the
// output. Every other warning still prints.
async function loadSqlite(): Promise<typeof DatabaseSync> {
  const emitWarning = process.emitWarning.bind(process);
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]): void => {
    const text = typeof warning === "string" ? warning : warning.message;
    if (text.startsWith("SQLite is an experimental feature")) return;
    Reflect.apply(emitWarning, process, [warning, ...rest]);
  }) as typeof process.emitWarning;
  try {
    const sqlite = await import("node:sqlite");
    return sqlite.DatabaseSync;
  } finally {
    process.emitWarning = emitWarning;
  }
}
