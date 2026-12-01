// A loopback fake of POST /cli/sync for the sync command's tests. Tests
// script each answer and read back what the command sent.
import { createServer, type Server } from "node:http";

import { FakeDriggsby } from "./fake-driggsby.ts";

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
        const body = JSON.stringify(new FakeDriggsby().answer(JSON.stringify({ version: 2, tables: {} })));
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

// The made-up Driggsby's answer to what the copy sent.
export function answered(driggsby: FakeDriggsby): (seen: SyncSeen) => SyncReply {
  return (seen) => ({ status: 200, payload: driggsby.answer(seen.body) });
}

export const HOURLY_LIMIT_SENTENCE = "Your copy has had many updates from Driggsby in the last hour. It can update again within the hour.";

export function hourlyLimit(): SyncReply {
  return { status: 429, payload: { error: "rate_limited", error_description: HOURLY_LIMIT_SENTENCE }, headers: { "Retry-After": "3600" } };
}
