// A loopback fake of POST /cli/sync for the sync command's tests. Tests
// script each answer and read back what the command sent.
import { createServer, type Server } from "node:http";

export interface SyncSeen {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

// drop: the connection closes with no answer, as a network failure would;
// hang: no answer at all; raw: a body sent as given; partway: a 200's
// headers and the start of its body, then the connection drops or the rest
// never comes.
export type SyncReply =
  | { status: number; payload: unknown; headers?: Record<string, string> }
  | { status: number; raw: string; headers?: Record<string, string> }
  | { drop: true }
  | { hang: true }
  | { partway: "drop" | "stall" };

export interface FakeSyncService {
  baseUrl: string;
  seen: SyncSeen[];
  close: () => Promise<void>;
}

export async function startFakeSyncService(reply: (seen: SyncSeen, index: number) => SyncReply): Promise<FakeSyncService> {
  const seen: SyncSeen[] = [];
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const entry = { method: request.method ?? "", url: request.url ?? "", headers: { ...request.headers }, body: Buffer.concat(chunks).toString("utf8") };
      seen.push(entry);
      const answer = reply(entry, seen.length - 1);
      if ("drop" in answer) {
        request.socket.destroy();
        return;
      }
      if ("hang" in answer) {
        return;
      }
      if ("partway" in answer) {
        const body = JSON.stringify(firstAnswer());
        response.writeHead(200, { "Content-Type": "application/json", "Content-Length": String(body.length) });
        response.write(body.slice(0, 40));
        if (answer.partway === "drop") {
          setTimeout(() => request.socket.destroy(), 20);
        }
        return;
      }
      response.writeHead(answer.status, { "Content-Type": "application/json", ...answer.headers });
      response.end("raw" in answer ? answer.raw : JSON.stringify(answer.payload));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${String(port)}`,
    seen,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    },
  };
}

// An answer that sends every table, with made-up rows.
export function firstAnswer(dataAsOf = "2026-12-01T15:30:00Z"): Record<string, unknown> {
  return {
    data_as_of: dataAsOf,
    tables: {
      cash_transactions: sentTable("t1.c1", [["transaction_ref", "TEXT"], ["amount", "REAL"], ["counts_as_spend", "BOOLEAN"], ["tags", "JSON TEXT"]], [
        ["txn_one", 4.5, 1, "[]"],
        ["txn_two", 61.2, 1, "[\"groceries\"]"],
      ]),
      investment_activity: sentTable("t2.c2", [["name", "TEXT"], ["quantity", "REAL"]], [["Buy FAKEA", 1]]),
      cash_transaction_items: sentTable("t3.c3", [["item_name", "TEXT"]], []),
      accounts: sentTable("t4.c4", [["account_ref", "TEXT"], ["current_balance_amount", "REAL"], ["available_account_data", "JSON TEXT"]], [
        ["acct_one", 1200.5, "[]"],
      ]),
      holdings: sentTable("t5.c5", [["ticker_symbol", "TEXT"], ["quantity", "REAL"]], [["FAKEA", 10.5], ["FAKEB", 20]]),
    },
  };
}

export const FIRST_TAGS = { cash_transactions: "t1.c1", investment_activity: "t2.c2", cash_transaction_items: "t3.c3", accounts: "t4.c4", holdings: "t5.c5" };

export function sentTable(tag: string, columns: [string, string][], rows: unknown[][]): Record<string, unknown> {
  return { tag, columns: columns.map(([name, type]) => ({ name, type })), rows, row_count: rows.length };
}

export function unchangedAnswer(tags: Record<string, string>, dataAsOf = "2026-12-01T15:31:00Z"): Record<string, unknown> {
  return { data_as_of: dataAsOf, tables: Object.fromEntries(Object.entries(tags).map(([name, tag]) => [name, { tag, unchanged: true }])) };
}

export const HOURLY_LIMIT_SENTENCE = "This copy has read from Driggsby many times in the last hour. It will update again within the hour.";

export function hourlyLimit(): SyncReply {
  return { status: 429, payload: { error: "rate_limited", error_description: HOURLY_LIMIT_SENTENCE }, headers: { "Retry-After": "3600" } };
}
