// A made-up Driggsby for sync's tests: tables of made-up rows that a test
// can change, answering a copy's request in the shape POST /cli/sync
// answers. Each table is split into pieces (a month, "other", or "all" for
// a table kept whole); an answer lists every piece's tag and sends pieces
// the copy lacks. An answer may carry only some of them (here, as many as
// fit in rowsPerAnswer, a knob for tests), the rest coming in later
// answers, and claims a table's check only when the copy, once the answer
// lands, holds every listed piece.
import { createHash } from "node:crypto";

import type { ColumnType, SyncTableName, SyncValue } from "../sync-client.ts";

export interface FakeTable {
  columns: [string, ColumnType][];
  pieceColumn: string | null;
  rows: SyncValue[][];
}

interface HeldTable {
  check?: string;
  pieces?: Record<string, string>;
}

const MONTH = /^[0-9]{4}-[0-9]{2}$/;

// Two months of card charges, one buy, no items, an account and two
// holdings.
export function madeUpTables(): Partial<Record<SyncTableName, FakeTable>> {
  return {
    cash_transactions: {
      columns: [["transaction_ref", "TEXT"], ["posted_month", "TEXT"], ["amount", "REAL"], ["counts_as_spend", "BOOLEAN"], ["tags", "JSON TEXT"]],
      pieceColumn: "posted_month",
      rows: [["txn_one", "2026-11", 4.5, 1, "[]"], ["txn_two", "2026-11", 61.2, 1, "[\"groceries\"]"], ["txn_three", "2026-10", 8.25, 1, "[]"]],
    },
    investment_activity: { columns: [["name", "TEXT"], ["trade_month", "TEXT"], ["quantity", "REAL"]], pieceColumn: "trade_month", rows: [["Buy FAKEA", "2026-11", 1]] },
    cash_transaction_items: { columns: [["item_name", "TEXT"], ["posted_month", "TEXT"]], pieceColumn: "posted_month", rows: [] },
    accounts: { columns: [["account_ref", "TEXT"], ["current_balance_amount", "REAL"], ["available_account_data", "JSON TEXT"]], pieceColumn: null, rows: [["acct_one", 1200.5, "[]"]] },
    holdings: { columns: [["ticker_symbol", "TEXT"], ["quantity", "REAL"], ["row_number", "INTEGER"]], pieceColumn: null, rows: [["FAKEA", 10.5, 1], ["FAKEB", 20, 2]] },
  };
}

export class FakeDriggsby {
  tables: Partial<Record<SyncTableName, FakeTable>>;
  dataAsOf = "2026-12-01T15:30:00Z";
  checkAgainAfter = 60;
  rowsPerAnswer = Number.POSITIVE_INFINITY;
  private version = 1;

  constructor(tables: Partial<Record<SyncTableName, FakeTable>> = madeUpTables()) {
    this.tables = tables;
  }

  // A write: every check moves, as a write on Driggsby would.
  change(write: (tables: Partial<Record<SyncTableName, FakeTable>>) => void, dataAsOf?: string): void {
    write(this.tables);
    this.version += 1;
    if (dataAsOf !== undefined) this.dataAsOf = dataAsOf;
  }

  // A table's check now, 32 hex characters as Driggsby's are.
  checkOf(name: SyncTableName): string {
    return createHash("sha256").update(`check ${name} ${String(this.version)}`).digest("hex").slice(0, 32);
  }

  answer(body: string): Record<string, unknown> {
    const request = JSON.parse(body) as { tables?: Record<string, HeldTable> };
    const held = request.tables ?? {};
    let sentRows = 0;
    let complete = true;
    const tables: Record<string, unknown> = {};
    for (const [name, table] of Object.entries(this.tables) as [SyncTableName, FakeTable][]) {
      const check = this.checkOf(name);
      const mine = held[name] ?? {};
      if (mine.check === check) {
        tables[name] = { check, unchanged: true };
        continue;
      }
      const listed = pieces(table);
      const tags = Object.fromEntries(Object.entries(listed).map(([key, rows]) => [key, tagOf(name, table, key, rows)]));
      const needed = Object.keys(tags).sort().reverse().filter((key) => mine.pieces?.[key] !== tags[key]);
      const sending: string[] = [];
      for (const key of needed) {
        const size = listed[key]?.length ?? 0;
        if (sentRows > 0 && sentRows + size > this.rowsPerAnswer) break;
        sending.push(key);
        sentRows += size;
      }
      if (needed.length > 0 && sending.length === 0) {
        complete = false;
        continue;
      }
      const finished = sending.length === needed.length;
      complete &&= finished;
      tables[name] = {
        check: finished ? check : null,
        columns: table.columns.map(([column, type]) => ({ name: column, type })),
        piece_column: table.pieceColumn,
        manifest: tags,
        pieces: Object.fromEntries(sending.map((key) => [key, listed[key] ?? []])),
      };
    }
    return { tables, data_as_of: this.dataAsOf, check_again_after: this.checkAgainAfter, complete };
  }
}

export function pieceKey(value: SyncValue): string {
  return typeof value === "string" && MONTH.test(value) ? value : "other";
}

function pieces(table: FakeTable): Record<string, SyncValue[][]> {
  if (table.pieceColumn === null) return { all: table.rows };
  const at = table.columns.findIndex(([name]) => name === table.pieceColumn);
  const grouped: Record<string, SyncValue[][]> = {};
  for (const row of table.rows) (grouped[pieceKey(row[at] ?? null)] ??= []).push(row);
  return grouped;
}

function tagOf(name: string, table: FakeTable, key: string, rows: SyncValue[][]): string {
  const text = JSON.stringify([name, table.columns, key, rows.map((row) => JSON.stringify(row)).sort()]);
  return createHash("sha256").update(text).digest("hex").slice(0, 32);
}
