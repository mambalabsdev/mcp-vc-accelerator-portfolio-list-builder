import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync, mkdtempSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..");

const TOOL_NAME = "build_portfolio_list";
const ACTOR_ID = "chH8hrfuoqqolW06m";
// The live actor types these as text and parses them itself (build 0.1.6 and
// later refuse a value that does not parse with one free row). A number or a
// boolean here is rejected by the platform with HTTP 400 before the run starts.
const TEXT_FIELDS = ['max_companies_per_source', 'open_company_pages', 'max_detail_pages', 'yc_company_pages', 'only_new', 'max_charge_usd'];
const NUMBER_FIELDS = ['max_companies_per_source', 'max_detail_pages', 'max_charge_usd'];
const YES_NO_FIELDS = ['open_company_pages', 'yc_company_pages', 'only_new'];
const ARGS = {"investors": ["Y Combinator"], "max_companies_per_source": "25", "open_company_pages": "true", "max_detail_pages": "10", "yc_company_pages": "false", "only_new": "true", "max_charge_usd": "2.5"};
// The same options the way an agent tends to send them: plain numbers and booleans.
const TYPED_ARGS = {"investors": ["Y Combinator"], "max_companies_per_source": 25, "open_company_pages": true, "max_detail_pages": 10, "yc_company_pages": false, "only_new": true, "max_charge_usd": 2.5};

// Speak MCP over stdio: tools/list when args is null, else tools/call. The
// fetch mock writes the run start body to MOCK_BODY.
function rpc(args) {
  const dir = mkdtempSync(join(tmpdir(), "mcp-text-"));
  const body = join(dir, "body.json");
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ["--import", pathToFileURL(join(here, "mock-fetch.mjs")).href, join(repo, "build", "index.js")],
      { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, APIFY_TOKEN: "test-token", MOCK_LOG: join(dir, "requests.log"), MOCK_BODY: body, MOCK_MODE: "ok" } },
    );
    let out = "";
    let err = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`timed out. stderr: ${err}`));
    }, 30000);
    child.stdout.on("data", (chunk) => {
      out += chunk.toString();
      for (const line of out.split("\n")) {
        if (!line.trim()) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id === 2) {
          clearTimeout(timer);
          child.kill();
          resolve({ msg, body: existsSync(body) ? JSON.parse(readFileSync(body, "utf8")) : null });
        }
      }
    });
    child.stderr.on("data", (chunk) => {
      err += chunk.toString();
    });
    child.on("error", reject);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "wrapper-test", version: "0.0.0" } } }) + "\n");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    const req = args
      ? { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: TOOL_NAME, arguments: args } }
      : { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} };
    child.stdin.write(JSON.stringify(req) + "\n");
  });
}

// The JSON Schema types a property accepts, from either a type list or anyOf.
function acceptedTypes(p) {
  if (Array.isArray(p.type)) return p.type;
  if (p.type) return [p.type];
  return (p.anyOf ?? []).flatMap((s) => (Array.isArray(s.type) ? s.type : [s.type]));
}

test("every number option accepts a number or text in the tool schema", async () => {
  const { msg } = await rpc(null);
  const props = msg.result.tools[0].inputSchema.properties;
  for (const f of NUMBER_FIELDS) {
    const types = acceptedTypes(props[f] ?? {});
    assert.ok(types.includes("string"), `${f} does not accept text`);
    assert.ok(types.includes("number") || types.includes("integer"), `${f} does not accept a number`);
  }
  for (const f of YES_NO_FIELDS) {
    const types = acceptedTypes(props[f] ?? {});
    assert.ok(types.includes("string"), `${f} does not accept text`);
    assert.ok(types.includes("boolean"), `${f} does not accept true or false`);
  }
});

test("numbers and booleans are sent to the actor as text", async () => {
  const { msg, body } = await rpc(TYPED_ARGS);
  assert.ok(!msg.result.isError, msg.result.content?.[0]?.text);
  for (const f of TEXT_FIELDS) {
    assert.equal(typeof body[f], "string", `${f} was not sent as text`);
    assert.equal(body[f], String(TYPED_ARGS[f]));
  }
  assert.deepEqual(body.investors, ["Y Combinator"]);
});

test("an omitted text option is not sent to the actor", async () => {
  const { msg, body } = await rpc({ investors: ["Y Combinator"] });
  assert.ok(!msg.result.isError, msg.result.content?.[0]?.text);
  for (const f of TEXT_FIELDS) assert.ok(!(f in body), `${f} was sent although omitted`);
});

test("text values reach the actor run unchanged", async () => {
  const { msg, body } = await rpc(ARGS);
  assert.ok(!msg.result.isError, msg.result.content?.[0]?.text);
  for (const f of TEXT_FIELDS) {
    assert.equal(typeof body[f], "string", `${f} was not sent as text`);
    assert.equal(body[f], ARGS[f]);
  }
});

test("a yes or no option outside true and false is refused before any run", async () => {
  const yesNo = TEXT_FIELDS.find((f) => ["only_new", "open_company_pages"].includes(f));
  const { msg, body } = await rpc({ [yesNo]: "maybe" });
  assert.ok(msg, "no answer");
  const failed = msg.error || msg.result?.isError;
  assert.ok(failed, "a value other than true or false was accepted");
  assert.equal(body, null, "a run was started for an invalid value");
});

test("source pins the immutable actor id", () => {
  assert.ok(readFileSync(join(repo, "src", "index.ts"), "utf8").includes(`"${ACTOR_ID}"`));
});
