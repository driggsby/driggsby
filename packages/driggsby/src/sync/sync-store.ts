// The local copy driggsby sync keeps: ~/.driggsby/driggsby.db, one SQLite
// file written with Node's built-in node:sqlite (Node 22.13 or newer; the
// CLI has no SQLite of its own). This file opens it; sync-copy.ts updates
// it, each update in one transaction. The copy runs in WAL mode, so a
// reader mid-query never blocks a sync and is never blocked longer than a
// commit.
//
// ~/.driggsby already holds the saved sign-in, and the CLI never changes
// its permissions; on macOS and Linux sync only checks it is the account's
// own. Sync never deletes, renames or replaces a file, and never changes
// one that isn't a Driggsby copy.
import { chmodSync, closeSync, lstatSync, mkdirSync, openSync, type Stats, statSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { CliError } from "../cli-error.ts";
import { DRIGGSBY_DIRECTORY_NAME } from "../owner-only-file.ts";
import { Copy, CURRENT_TABLES, storedFormat, type SyncStore } from "./sync-copy.ts";
import { DAMAGED_MESSAGE, errcode, FILE_FORMAT, isBusy, NEWER_MESSAGE, SQLITE_CORRUPT, StoreBusy } from "./sync-errors.ts";

export const COPY_NAME = "driggsby.db";
const DEFAULT_BUSY_TIMEOUT_MS = 5_000;
// What the read-only check gets from a file whose journal it may not roll
// back: never a copy, which runs in WAL mode.
const SQLITE_READONLY = 8;
const SQLITE_CANTOPEN = 14;
const SQLITE_NOTADB = 26;

export const FOLDER_NOT_PRIVATE_MESSAGE =
  "~/.driggsby, where sync keeps your copy, isn't private to your account: another account owns it or can write to it. " +
  "If it's yours, make it private, then run sync again:\n  chmod 700 ~/.driggsby";
export const NOT_YOURS_MESSAGE =
  "The copy in ~/.driggsby, or a file SQLite keeps beside it, isn't a plain file of your own, so sync won't use it. Move it away, then run sync again.";
export const NOT_A_COPY_MESSAGE =
  "The file at ~/.driggsby/driggsby.db isn't a Driggsby copy, so sync won't change it. Move it away, then run sync again.";
export const CANT_OPEN_MESSAGE =
  "sync can't open the copy in ~/.driggsby with this account's permissions. Check that the folder and the copy are yours, then run sync again.";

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
    return new Copy(db, path, state === "older", state !== "fresh");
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
  return format === FILE_FORMAT && CURRENT_TABLES.every((name) => tables.includes(name)) ? "current" : "older";
}

function pragma(db: DatabaseSync, name: "user_version" | "application_id"): unknown {
  return db.prepare(`PRAGMA ${name}`).get()?.[name];
}

function errorCode(error: unknown): unknown {
  return error instanceof Error && "code" in error ? error.code : undefined;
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
