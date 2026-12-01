// Updating the local copy, once sync-store.ts has opened it. An update is
// one transaction (BEGIN IMMEDIATE): every answer of it lands there and
// only its commit shows, so a reader sees the copy before it or after it,
// never part of it, and an interrupted update leaves the copy as it was.
//
// Besides the five tables, three are sync's own: driggsby_sync (when the
// copy last checked, when its data last changed, and this file's format),
// driggsby_sync_tables (each table's check and the column its pieces split
// by) and driggsby_sync_pieces (each piece's tag). A piece is a month of
// rows (its piece column holds YYYY-MM), "other" (every row whose month is
// anything else), or "all" (a table kept whole). Replacing a piece deletes
// exactly its rows, by the same month rule the answer was checked against
// (sync-client.ts), then inserts the rows sent.
import { lstatSync, type Stats } from "node:fs";
import type { DatabaseSync } from "node:sqlite";

import { CliError } from "../cli-error.ts";
import { ALL_PIECE, type ChangedTable, type HeldCopy, type HeldTable, MONTH, OTHER_PIECE, SYNC_TABLES, type SyncAnswer, type SyncTableName, TAG } from "./sync-client.ts";
import { FILE_FORMAT, NEWER_MESSAGE, StoreBusy, isBusy, updateFailure } from "./sync-errors.ts";

type OkAnswer = Extract<SyncAnswer, { kind: "ok" }>;

export interface ApplyResult {
  changed: SyncTableName[];
  counts: Partial<Record<SyncTableName, number>>;
  // When the copy's data last changed, by Driggsby's clock.
  dataAsOf: string | null;
}

// One update in progress: held() sees its own writes; apply() returns the
// tables the answer changed that the copy, by its own rule, hasn't finished.
export interface CopyUpdate {
  held: () => HeldCopy;
  apply: (answer: OkAnswer) => SyncTableName[];
  commit: (checkedAt: string, dataAsOf: string) => ApplyResult;
  rollback: () => void;
}

export interface SyncStore {
  readonly path: string;
  // The file holds a copy: it did when opened, or an update has landed. A
  // file with no data yet stays when a sync stops (another sync may be
  // filling it); until then nothing calls it a copy.
  readonly hasCopy: boolean;
  held: () => HeldCopy;
  begin: () => CopyUpdate;
  // The file this store opened is still the one at its path: false once it
  // was moved or deleted (a watch then stops rather than update a file no
  // one can find).
  stillAtPath: () => boolean;
  close: () => void;
}

const OWN = ["driggsby_sync", "driggsby_sync_tables", "driggsby_sync_pieces"] as const;
// The tables a rebuild drops: sync's, and format 1's tags table. Any other
// table someone added to the file stays.
export const REBUILT_TABLES: readonly string[] = [...SYNC_TABLES, ...OWN, "driggsby_sync_tags"];
export const CURRENT_TABLES: readonly string[] = OWN;
// The month rule, in SQLite: GLOB compares by code point, so only ASCII
// digits match, as MONTH does.
const NOT_A_MONTH = (column: string): string => `(${column} IS NULL OR ${column} NOT GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]')`;

export class Copy implements SyncStore {
  readonly path: string;
  hasCopy: boolean;
  private readonly db: DatabaseSync;
  private readonly opened: Stats;
  private rebuild: boolean;

  constructor(db: DatabaseSync, path: string, rebuild: boolean, hasCopy: boolean) {
    this.db = db;
    this.path = path;
    this.opened = lstatSync(path);
    this.rebuild = rebuild;
    this.hasCopy = hasCopy;
  }

  stillAtPath(): boolean {
    try {
      const now = lstatSync(this.path);
      return now.dev === this.opened.dev && now.ino === this.opened.ino;
    } catch {
      return false;
    }
  }

  // A damaged file reads as damaged, and one another program holds as
  // busy, between checks as during an update.
  held(): HeldCopy {
    try {
      return this.rebuild ? {} : readHeld(this.db);
    } catch (error) {
      throw updateFailure(error);
    }
  }

  begin(): CopyUpdate {
    try {
      this.db.exec("BEGIN IMMEDIATE");
    } catch (error) {
      throw isBusy(error) ? new StoreBusy() : error;
    }
    try {
      // A newer CLI wrote the copy since this one opened it (an old watch
      // left running): never write over it, nor mark it as this format.
      if ((storedFormat(this.db) ?? 0) > FILE_FORMAT) throw new CliError(NEWER_MESSAGE, 1);
      if (this.rebuild) {
        for (const name of REBUILT_TABLES) this.db.exec(`DROP TABLE IF EXISTS ${quoted(name)}`);
      }
      ensureOwnTables(this.db);
    } catch (error) {
      this.rollback();
      throw updateFailure(error);
    }
    return new Update(this.db, () => { this.landed(); }, this.rebuild, () => { this.rollback(); });
  }

  close(): void {
    this.db.close();
  }

  private landed(): void {
    this.rebuild = false;
    this.hasCopy = true;
  }

  private rollback(): void {
    try {
      this.db.exec("ROLLBACK");
    } catch {
      // Nothing was begun, or SQLite already rolled it back.
    }
  }
}

class Update implements CopyUpdate {
  readonly rollback: () => void;
  private readonly db: DatabaseSync;
  private readonly landed: () => void;
  private readonly rebuilt: boolean;
  private readonly changed = new Set<SyncTableName>();

  constructor(db: DatabaseSync, landed: () => void, rebuilt: boolean, rollback: () => void) {
    this.db = db;
    this.landed = landed;
    this.rebuilt = rebuilt;
    this.rollback = rollback;
  }

  held(): HeldCopy {
    try {
      return readHeld(this.db);
    } catch (error) {
      throw updateFailure(error);
    }
  }

  apply(answer: OkAnswer): SyncTableName[] {
    try {
      return SYNC_TABLES.filter((name) => {
        const table = answer.tables[name];
        return table !== undefined && !("unchanged" in table) && !this.applyTable(name, table);
      });
    } catch (error) {
      throw updateFailure(error);
    }
  }

  commit(checkedAt: string, dataAsOf: string): ApplyResult {
    try {
      // The format is written only when sync's tables are made (a new copy,
      // a rebuild), never moved by an update.
      this.db.prepare("UPDATE driggsby_sync SET checked_at = ?").run(checkedAt);
      if (this.changed.size > 0 || this.rebuilt) this.db.prepare("UPDATE driggsby_sync SET data_as_of = ?").run(dataAsOf);
      this.db.exec("COMMIT");
    } catch (error) {
      this.rollback();
      throw updateFailure(error);
    }
    this.landed();
    const stored = this.db.prepare("SELECT data_as_of FROM driggsby_sync LIMIT 1").get()?.data_as_of;
    return { changed: SYNC_TABLES.filter((name) => this.changed.has(name)), counts: counts(this.db), dataAsOf: typeof stored === "string" ? stored : null };
  }

  // Table and column names were checked against fixed rules before this
  // (sync-client.ts); values are always bound, never written into SQL.
  // Returns whether the table finished: its check kept.
  private applyTable(name: SyncTableName, table: ChangedTable): boolean {
    if (!this.sameShape(name, table)) {
      this.db.exec(`DROP TABLE IF EXISTS ${quoted(name)}`);
      this.db.exec(`CREATE TABLE ${quoted(name)} (${table.columns.map((column) => `${quoted(column.name)} ${column.type}`).join(", ")})`);
      if (table.pieceColumn !== null) {
        this.db.exec(`CREATE INDEX ${quoted(`driggsby_sync_${name}_piece`)} ON ${quoted(name)} (${quoted(table.pieceColumn)})`);
      }
      this.db.prepare("DELETE FROM driggsby_sync_pieces WHERE name = ?").run(name);
      this.changed.add(name);
    }
    // How the table splits, first (readHeld reads its pieces by it), and no
    // check until the end says it finished.
    this.db.prepare("INSERT INTO driggsby_sync_tables (name, check_tag, piece_column) VALUES (?, NULL, ?) " +
      "ON CONFLICT (name) DO UPDATE SET check_tag = NULL, piece_column = excluded.piece_column").run(name, table.pieceColumn);
    const tags = this.db.prepare("INSERT INTO driggsby_sync_pieces (name, piece, tag) VALUES (?, ?, ?) ON CONFLICT (name, piece) DO UPDATE SET tag = excluded.tag");
    for (const key of Object.keys(readHeld(this.db)[name]?.pieces ?? {})) {
      if (Object.hasOwn(table.manifest, key)) continue;
      this.deletePiece(name, key, table.pieceColumn);
      this.db.prepare("DELETE FROM driggsby_sync_pieces WHERE name = ? AND piece = ?").run(name, key);
      this.changed.add(name);
    }
    const insert = this.db.prepare(`INSERT INTO ${quoted(name)} VALUES (${table.columns.map(() => "?").join(", ")})`);
    for (const [key, rows] of Object.entries(table.pieces)) {
      this.deletePiece(name, key, table.pieceColumn);
      for (const row of rows) insert.run(...row);
      tags.run(name, key, table.manifest[key] ?? null);
      this.changed.add(name);
    }
    // The check only once every listed piece is held with its tag, and no
    // other: the next check may then answer the table unchanged.
    const pieces = readHeld(this.db)[name]?.pieces ?? {};
    const listed = Object.entries(table.manifest);
    const complete = table.check !== null && listed.length === Object.keys(pieces).length && listed.every(([key, tag]) => pieces[key] === tag);
    if (complete) this.db.prepare("UPDATE driggsby_sync_tables SET check_tag = ? WHERE name = ?").run(table.check, name);
    return complete;
  }

  // The file's table has these columns, in order, and splits by the same
  // column; otherwise it is made again.
  private sameShape(name: SyncTableName, table: ChangedTable): boolean {
    const declared = this.db.prepare("SELECT name, type FROM pragma_table_info(?)").all(name).map((column) => [column.name, column.type]);
    const stored = this.db.prepare("SELECT piece_column FROM driggsby_sync_tables WHERE name = ?").get(name);
    return stored !== undefined && (stored.piece_column ?? null) === table.pieceColumn &&
      JSON.stringify(declared) === JSON.stringify(table.columns.map((column) => [column.name, column.type]));
  }

  // A table kept whole has one piece; a month table's pieces are months and
  // other (readHeld keeps only those).
  private deletePiece(name: SyncTableName, key: string, pieceColumn: string | null): void {
    if (pieceColumn === null) {
      this.db.exec(`DELETE FROM ${quoted(name)}`);
    } else if (key === OTHER_PIECE) {
      this.db.exec(`DELETE FROM ${quoted(name)} WHERE ${NOT_A_MONTH(quoted(pieceColumn))}`);
    } else {
      this.db.prepare(`DELETE FROM ${quoted(name)} WHERE ${quoted(pieceColumn)} = ?`).run(key);
    }
  }
}

// Only tags Driggsby would take back, for tables the file has, and only
// pieces of the table's own kind ("all" for a table kept whole; months and
// other for a month table): a tag edited by hand would refuse every sync,
// and without it its piece comes again.
function readHeld(db: DatabaseSync): HeldCopy {
  const held: HeldCopy = {};
  // A new file has none of sync's tables until its first update.
  if (db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('driggsby_sync_tables', 'driggsby_sync_pieces')").get()?.n !== 2) {
    return held;
  }
  const table = (name: SyncTableName): HeldTable => (held[name] ??= { check: null, pieces: Object.create(null) as Record<string, string> });
  const byMonth = new Map<SyncTableName, boolean>();
  for (const row of db.prepare("SELECT name, check_tag, piece_column FROM driggsby_sync_tables").all()) {
    const name = known(row.name, db);
    if (name === undefined) continue;
    byMonth.set(name, row.piece_column !== null);
    table(name).check = typeof row.check_tag === "string" && TAG.test(row.check_tag) ? row.check_tag : null;
  }
  for (const row of db.prepare("SELECT name, piece, tag FROM driggsby_sync_pieces").all()) {
    const name = known(row.name, db);
    const monthly = name === undefined ? undefined : byMonth.get(name);
    if (name === undefined || monthly === undefined || typeof row.piece !== "string" || typeof row.tag !== "string" || !TAG.test(row.tag)) continue;
    const ofItsKind = monthly ? MONTH.test(row.piece) || row.piece === OTHER_PIECE : row.piece === ALL_PIECE;
    if (ofItsKind) table(name).pieces[row.piece] = row.tag;
  }
  return held;
}

function known(value: unknown, db: DatabaseSync): SyncTableName | undefined {
  const name = SYNC_TABLES.find((table) => table === value);
  return name !== undefined && db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined ? name : undefined;
}

function ensureOwnTables(db: DatabaseSync): void {
  db.exec(
    "CREATE TABLE IF NOT EXISTS driggsby_sync (checked_at TEXT, data_as_of TEXT, format INTEGER NOT NULL);" +
      "CREATE TABLE IF NOT EXISTS driggsby_sync_tables (name TEXT PRIMARY KEY, check_tag TEXT, piece_column TEXT);" +
      "CREATE TABLE IF NOT EXISTS driggsby_sync_pieces (name TEXT NOT NULL, piece TEXT NOT NULL, tag TEXT NOT NULL, PRIMARY KEY (name, piece))",
  );
  if (db.prepare("SELECT count(*) AS n FROM driggsby_sync").get()?.n === 0) {
    db.prepare("INSERT INTO driggsby_sync (checked_at, data_as_of, format) VALUES (NULL, NULL, ?)").run(FILE_FORMAT);
  }
}

// The copy's format, 0 when it has none yet, or null for a driggsby_sync
// table of another shape.
export function storedFormat(db: DatabaseSync): number | null {
  try {
    const format = db.prepare("SELECT format FROM driggsby_sync LIMIT 1").get()?.format;
    if (format === undefined) return 0;
    return typeof format === "number" ? format : null;
  } catch {
    return null;
  }
}

function counts(db: DatabaseSync): Partial<Record<SyncTableName, number>> {
  const found: Partial<Record<SyncTableName, number>> = {};
  for (const name of SYNC_TABLES) {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) === undefined) continue;
    const row = db.prepare(`SELECT count(*) AS n FROM ${quoted(name)}`).get();
    found[name] = typeof row?.n === "number" ? row.n : 0;
  }
  return found;
}

export function quoted(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}
