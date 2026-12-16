// Validates the Official MCP Registry manifest (`server.json`) fail-closed and
// enforces version parity with `packages/driggsby/package.json` (and an
// optional release-tag version passed on the command line).
//
// Usage: node scripts/release/check-server-json.ts [expected-version]
import { readFileSync } from "node:fs";
import process from "node:process";

const EXPECTED_SCHEMA =
  "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json";
const EXPECTED_NAME = "io.github.driggsby/driggsby";
const EXPECTED_REMOTE_URL = "https://app.driggsby.com/mcp";
const EXPECTED_REPO_URL = "https://github.com/driggsby/driggsby";
const EXPECTED_REPO_ID = "1207393125";
const EXPECTED_WEBSITE_URL = "https://driggsby.com/docs/mcp";
const EXPECTED_ICON_ORIGIN = "https://driggsby.com";
const SEMVER_PATTERN = /^[0-9]+\.[0-9]+\.[0-9]+$/;
const PNG_SIZE_PATTERN = /^[1-9][0-9]*x[1-9][0-9]*$/;
const CONTROL_CHAR_PATTERN = /[\p{Cc}\p{Cf}\p{Cs}]/u;

const ALLOWED_ROOT_KEYS = new Set([
  "$schema",
  "name",
  "title",
  "description",
  "version",
  "websiteUrl",
  "icons",
  "repository",
  "remotes",
]);
const ALLOWED_REPO_KEYS = new Set(["url", "source", "id"]);
const ALLOWED_ICON_KEYS = new Set(["src", "mimeType", "sizes"]);
const ALLOWED_REMOTE_KEYS = new Set(["type", "url"]);

function fail(message: string): never {
  console.error(`error: ${message}`);
  process.exit(1);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertAllowedKeys(
  record: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  label: string,
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      fail(`${label} contains unexpected key ${JSON.stringify(key)}`);
    }
  }
}

function assertCleanText(value: unknown, maxLength: number, label: string): string {
  if (typeof value !== "string") {
    fail(`${label} must be a string`);
  }
  if (
    value.length < 1 ||
    value.length > maxLength ||
    value !== value.trim() ||
    CONTROL_CHAR_PATTERN.test(value)
  ) {
    fail(`${label} must be trimmed plain text (1..${String(maxLength)} chars, no control chars)`);
  }
  return value;
}

if (process.argv.length > 3) {
  fail(`expected at most one version argument, got ${String(process.argv.length - 2)}`);
}

const expectedArg = process.argv[2];
if (expectedArg !== undefined && !SEMVER_PATTERN.test(expectedArg)) {
  fail(`expected version argument must be plain X.Y.Z, got ${JSON.stringify(expectedArg)}`);
}

const rawCliPkg: unknown = JSON.parse(readFileSync("packages/driggsby/package.json", "utf8"));
if (!isRecord(rawCliPkg)) {
  fail("packages/driggsby/package.json must be a JSON object");
}
const cliVersion = rawCliPkg.version;
if (typeof cliVersion !== "string" || !SEMVER_PATTERN.test(cliVersion)) {
  fail(`packages/driggsby/package.json has invalid version: ${JSON.stringify(cliVersion)}`);
}

const rawServer: unknown = JSON.parse(readFileSync("server.json", "utf8"));
if (!isRecord(rawServer)) {
  fail("server.json must be a JSON object");
}
assertAllowedKeys(rawServer, ALLOWED_ROOT_KEYS, "server.json");

if (rawServer.$schema !== EXPECTED_SCHEMA) {
  fail(`server.json $schema must be ${EXPECTED_SCHEMA}`);
}
if (rawServer.name !== EXPECTED_NAME) {
  fail(`server.json name must be ${EXPECTED_NAME}, got ${JSON.stringify(rawServer.name)}`);
}
assertCleanText(rawServer.title, 100, "server.json title");
assertCleanText(rawServer.description, 100, "server.json description");

if (rawServer.version !== cliVersion) {
  fail(
    `server.json version (${String(rawServer.version)}) must match packages/driggsby/package.json (${cliVersion})`,
  );
}
if (expectedArg !== undefined && rawServer.version !== expectedArg) {
  fail(`server.json version (${rawServer.version}) must match tag version (${expectedArg})`);
}
if (rawServer.websiteUrl !== EXPECTED_WEBSITE_URL) {
  fail(`server.json websiteUrl must be ${EXPECTED_WEBSITE_URL}`);
}

const rawRepo = rawServer.repository;
if (!isRecord(rawRepo)) {
  fail("server.json repository must be an object");
}
assertAllowedKeys(rawRepo, ALLOWED_REPO_KEYS, "server.json repository");
if (
  rawRepo.url !== EXPECTED_REPO_URL ||
  rawRepo.source !== "github" ||
  rawRepo.id !== EXPECTED_REPO_ID
) {
  fail("server.json repository must match driggsby/driggsby on GitHub with id 1207393125");
}

const rawIcons = rawServer.icons;
if (!Array.isArray(rawIcons) || rawIcons.length === 0) {
  fail("server.json icons must contain at least one PNG icon");
}
for (const entry of rawIcons) {
  if (!isRecord(entry)) {
    fail("server.json icons entries must be objects");
  }
  assertAllowedKeys(entry, ALLOWED_ICON_KEYS, "server.json icon");
  const src = entry.src;
  if (typeof src !== "string" || src.length === 0 || src.length > 255) {
    fail(`server.json icon src must be a string up to 255 chars, got ${JSON.stringify(src)}`);
  }
  let parsed: URL;
  try {
    parsed = new URL(src);
  } catch {
    fail(`server.json icon src is not a valid URL: ${JSON.stringify(src)}`);
  }
  if (
    parsed.origin !== EXPECTED_ICON_ORIGIN ||
    parsed.href !== src ||
    /[?#]/.test(src) ||
    parsed.pathname.includes("//") ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    !parsed.pathname.endsWith(".png")
  ) {
    fail(`server.json icon src must be a clean https://driggsby.com/*.png URL, got ${JSON.stringify(src)}`);
  }
  if (entry.mimeType !== "image/png") {
    fail(`server.json icon mimeType must be image/png, got ${JSON.stringify(entry.mimeType)}`);
  }
  if (
    !Array.isArray(entry.sizes) ||
    entry.sizes.length === 0 ||
    !entry.sizes.every((size) => typeof size === "string" && PNG_SIZE_PATTERN.test(size))
  ) {
    fail("server.json icon sizes must be a non-empty array of WxH dimensions");
  }
}

const rawRemotes = rawServer.remotes;
if (!Array.isArray(rawRemotes) || rawRemotes.length !== 1) {
  fail("server.json remotes must contain exactly one Streamable HTTP remote entry");
}
const rawRemote: unknown = rawRemotes[0];
if (!isRecord(rawRemote)) {
  fail("server.json remotes[0] must be an object");
}
assertAllowedKeys(rawRemote, ALLOWED_REMOTE_KEYS, "server.json remotes[0]");
if (rawRemote.type !== "streamable-http" || rawRemote.url !== EXPECTED_REMOTE_URL) {
  fail(`server.json remote must be streamable-http at ${EXPECTED_REMOTE_URL}`);
}

console.error(`server.json OK: ${EXPECTED_NAME}@${cliVersion} -> ${EXPECTED_REMOTE_URL}`);
