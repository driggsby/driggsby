// Made-up answers and made-up home folders for the copy store's tests.
// Every home a test makes is removed by the test that made it (inHome).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { SyncAnswer, TableAnswer } from "../sync-client.ts";

export type OkAnswer = Extract<SyncAnswer, { kind: "ok" }>;

export function sent(tag: string, columns: [string, "TEXT" | "REAL" | "INTEGER" | "BOOLEAN" | "JSON TEXT"][], rows: (string | number | null)[][]): TableAnswer {
  return { tag, columns: columns.map(([name, type]) => ({ name, type })), rows, rowCount: rows.length };
}

export function answer(tables: OkAnswer["tables"], dataAsOf = "2026-12-01T15:30:00Z"): OkAnswer {
  return { kind: "ok", dataAsOf, tables };
}

export const FIRST = answer({
  cash_transactions: sent("a.1", [["transaction_ref", "TEXT"], ["amount", "REAL"], ["counts_as_spend", "BOOLEAN"], ["tags", "JSON TEXT"]], [
    ["txn_one", 4.5, 1, "[]"],
    ["txn_two", 61, 1, "[\"groceries\"]"],
  ]),
  holdings: sent("h.1", [["ticker_symbol", "TEXT"], ["quantity", "REAL"], ["row_number", "INTEGER"]], [["FAKEA", 10.5, 1], ["FAKEB", 20, 2]]),
});

export interface Home {
  home: string;
  folder: string;
  copy: string;
}

// A made-up home folder for one test, removed when the test's work ends.
export async function inHome(work: (home: Home) => Promise<void> | void): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), "driggsby-sync-home-"));
  try {
    await work({ home, folder: join(home, ".driggsby"), copy: join(home, ".driggsby", "driggsby.db") });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

export function read(path: string, sql: string): Record<string, unknown>[] {
  const db = new DatabaseSync(path);
  try {
    return db.prepare(sql).all().map((row) => ({ ...row }));
  } finally {
    db.close();
  }
}
