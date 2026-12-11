#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const here = dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(
  readFileSync(join(here, "..", "package.json"), "utf8"),
) as { version: string; name: string };

// Distinctive UA so Apify run meta.userAgent marks MCP-originated runs.
const USER_AGENT = `mambalabs-mcp ${pkg.name}@${pkg.version}`;

type ToolResult = {
  isError?: boolean;
  content: Array<{ type: "text"; text: string }>;
};

// Drop undefined values so optional inputs are not sent to the actor.
function compact(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

// How long the actor run itself is allowed to take, in seconds. Fleet standard
// (standing build rule 5, 2026-10-05). A source read through 200 company pages
// takes about two minutes.
const ACTOR_RUN_TIMEOUT_SECS = 1800;

// How long this wrapper waits for that run, in milliseconds. The actor's own
// timeout plus two minutes, so the run's own TIMED-OUT status is what the
// caller sees rather than the wrapper giving up first and reporting nothing.
const WRAPPER_WAIT_MS = (ACTOR_RUN_TIMEOUT_SECS + 120) * 1000;
const POLL_INTERVAL_MS = 3000;

const TERMINAL = new Set(["SUCCEEDED", "FAILED", "TIMED-OUT", "ABORTED", "ABORTING"]);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Shared caller. actorPath is the actor's immutable Apify actor ID (a stable key
// that survives Store renames). The /v2/acts/{id} endpoint accepts it directly,
// so a Store rename never breaks these calls.
//
// START AND POLL, NOT RUN-SYNC. Apify's synchronous endpoints carry a platform
// ceiling of 300 seconds on the HTTP wait itself and answer 408 past it whatever
// the timeout parameter says, so a long run reads as a timeout even though the
// actor goes on to finish. Starting the run, polling it to a terminal status and
// then reading the dataset is the only way to wait as long as the actor needs.
//
// The token is read here rather than at module load, so the tool registers
// unconditionally and a server started without APIFY_TOKEN still advertises its
// capabilities instead of reporting none.
async function runActor(
  actorPath: string,
  actorLabel: string,
  input: Record<string, unknown>,
): Promise<ToolResult> {
  const APIFY_TOKEN = process.env.APIFY_TOKEN;
  if (!APIFY_TOKEN) {
    return { isError: true, content: [{ type: "text", text: "APIFY_TOKEN is not set. Create a token at https://console.apify.com/account/integrations and set it as the APIFY_TOKEN environment variable." }] };
  }

  const headers = {
    Authorization: `Bearer ${APIFY_TOKEN}`,
    "Content-Type": "application/json",
    "User-Agent": USER_AGENT,
  };

  const httpError = async (response: Response): Promise<string> => {
    let detail = "";
    try {
      const body = (await response.json()) as { error?: { message?: string } };
      if (body?.error?.message) detail = ` ${body.error.message}`;
    } catch {
      detail = "";
    }
    switch (response.status) {
      case 400:
        return `The ${actorLabel} run was rejected as invalid input.${detail}`;
      case 401:
        return "Invalid Apify token. Check your APIFY_TOKEN environment variable.";
      case 402:
        return "Insufficient Apify credits. Check your account balance at https://console.apify.com/billing";
      default:
        return `Apify request to ${actorLabel} failed with status ${response.status}.${detail}`;
    }
  };

  // 1. Start the run.
  let started: Response;
  try {
    started = await fetch(
      `https://api.apify.com/v2/acts/${actorPath}/runs?timeout=${ACTOR_RUN_TIMEOUT_SECS}`,
      { method: "POST", headers, body: JSON.stringify(input) },
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { isError: true, content: [{ type: "text", text: `Could not reach the Apify API: ${message}` }] };
  }
  if (!started.ok) {
    return { isError: true, content: [{ type: "text", text: await httpError(started) }] };
  }

  let run: { id?: string; status?: string; defaultDatasetId?: string };
  try {
    run = ((await started.json()) as { data?: typeof run }).data ?? {};
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { isError: true, content: [{ type: "text", text: `The ${actorLabel} run start returned a response that could not be parsed: ${message}` }] };
  }
  const runId = run.id;
  if (!runId) {
    return { isError: true, content: [{ type: "text", text: `The ${actorLabel} run start returned no run id, so there is nothing to wait for.` }] };
  }

  // 2. Poll to a terminal status.
  const deadline = Date.now() + WRAPPER_WAIT_MS;
  let status = run.status ?? "READY";
  let datasetId = run.defaultDatasetId;
  while (!TERMINAL.has(status)) {
    if (Date.now() >= deadline) {
      return {
        isError: true,
        content: [{ type: "text", text: `The ${actorLabel} run ${runId} was still ${status} after ${Math.round(WRAPPER_WAIT_MS / 1000)} seconds and this call stopped waiting. The run itself is still on Apify: read it at https://console.apify.com/actors/runs/${runId}` }],
      };
    }
    await sleep(POLL_INTERVAL_MS);
    let poll: Response;
    try {
      poll = await fetch(`https://api.apify.com/v2/actor-runs/${runId}`, { headers });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { isError: true, content: [{ type: "text", text: `Lost contact with the Apify API while waiting for ${actorLabel} run ${runId}: ${message}` }] };
    }
    if (!poll.ok) {
      return { isError: true, content: [{ type: "text", text: await httpError(poll) }] };
    }
    const body = (await poll.json()) as { data?: { status?: string; defaultDatasetId?: string } };
    status = body.data?.status ?? status;
    datasetId = body.data?.defaultDatasetId ?? datasetId;
  }

  // 3. A run that did not succeed is a failure the caller must see, never an
  // empty success. Surfacing it here is what keeps a crashed run from reading
  // as "no results found".
  if (status !== "SUCCEEDED") {
    return {
      isError: true,
      content: [{ type: "text", text: `The ${actorLabel} run did not succeed (run ID: ${runId}, status: ${status}).` }],
    };
  }
  if (!datasetId) {
    return { isError: true, content: [{ type: "text", text: `The ${actorLabel} run ${runId} succeeded but reported no dataset, so there is nothing to return.` }] };
  }

  // 4. Read the dataset.
  let ds: Response;
  try {
    ds = await fetch(`https://api.apify.com/v2/datasets/${datasetId}/items?format=json`, { headers });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { isError: true, content: [{ type: "text", text: `Could not read the ${actorLabel} dataset: ${message}` }] };
  }
  if (!ds.ok) {
    return { isError: true, content: [{ type: "text", text: await httpError(ds) }] };
  }

  let items: unknown;
  try {
    items = await ds.json();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { isError: true, content: [{ type: "text", text: `The ${actorLabel} run returned a response that could not be parsed: ${message}` }] };
  }

  if (!Array.isArray(items)) {
    const asObj = items as { error?: { type?: string; message?: string } };
    const detail = asObj?.error?.message
      ? `${asObj.error.message}`
      : JSON.stringify(items);
    return { isError: true, content: [{ type: "text", text: `The ${actorLabel} run did not return a dataset. ${detail}` }] };
  }

  return { content: [{ type: "text", text: JSON.stringify(items, null, 2) }] };
}

const server = new McpServer({
  name: "mamba-vc-accelerator-portfolio-list-builder",
  version: pkg.version,
});

// VC and Accelerator Portfolio List Builder (immutable actor ID chH8hrfuoqqolW06m). Every buyer facing input of the actor is exposed.
//
// The actor types its number and yes or no inputs as text and parses them
// itself; the platform refuses a plain number or boolean for a text field with
// HTTP 400 before the run starts. An agent naturally sends 25 or true, so these
// options accept either form here and asText() turns the value into the string
// the actor expects before the run is started.
const num = () => z.union([z.number(), z.string()]).optional();
const bool = () => z.union([z.boolean(), z.enum(["true", "false"])]).optional();
const TEXT_INPUTS = [
  "max_companies_per_source",
  "open_company_pages",
  "max_detail_pages",
  "yc_company_pages",
  "only_new",
  "check_careers_pages",
  "max_charge_usd",
] as const;

function asText(input: Record<string, unknown>): Record<string, unknown> {
  const out = { ...input };
  for (const key of TEXT_INPUTS) {
    if (out[key] !== undefined) out[key] = String(out[key]);
  }
  return out;
}
server.registerTool(
  "build_portfolio_list",
  {
    title: "Build a portfolio company list",
    description:
      "Build a list of the companies a venture capital firm or accelerator backs. Give investor or accelerator names (Y Combinator, a16z, Sequoia, Accel, Index Ventures, Founders Fund, Greylock, Lightspeed, Khosla, First Round, Techstars, Antler) or any portfolio page URL. Returns one flat row per portfolio company (name, domain, website, description, and stage, batch, or status where the source gives it) plus one free summary row per source saying how it was read or why it returned nothing. Y Combinator is filterable by batch, industry, region, status, and search words. Pages are read from the investor's own site and robots.txt is obeyed. A run that does not succeed is returned as an error with its run ID. Read-only; requires an APIFY_TOKEN and is billed per company row with a domain.",
    annotations: {
      title: "Build a portfolio company list",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      investors: z.array(z.string())
        .optional()
        .describe("Investors or accelerators by name (Y Combinator, a16z, Sequoia, Accel, Index Ventures, Founders Fund, Greylock, Lightspeed, Khosla, First Round, Techstars, Antler) or portfolio page URLs. Up to 25. Default Y Combinator."),
      yc_batches: z.array(z.string())
        .optional()
        .describe("Y Combinator only. Batches as S24, W25, or Summer 2024. Empty: every batch."),
      yc_industries: z.array(z.string())
        .optional()
        .describe("Y Combinator only. Industries as the directory writes them, for example B2B, Fintech."),
      yc_regions: z.array(z.string())
        .optional()
        .describe("Y Combinator only. Regions as the directory writes them, for example Europe."),
      yc_status: z.array(z.string())
        .optional()
        .describe("Y Combinator only. Any of active, acquired, public, inactive."),
      yc_query: z.string()
        .optional()
        .describe("Y Combinator only. Words to search the directory for."),
      max_companies_per_source: num().describe("Number or text. Company rows per source, up to 10000. Each company row with a domain is billed. Default 500."),
      open_company_pages: bool().describe("Open per company pages when a portfolio page links only to them. Default true."),
      max_detail_pages: num().describe("Number or text. Company pages opened per source, up to 1000. Default 200."),
      yc_company_pages: bool().describe("Y Combinator only. true opens each company's YC page (one page per company, up to max_detail_pages) to read founder names, founder LinkedIn links, and the open role count. Needs open_company_pages true. Default false."),
      check_careers_pages: bool().describe("Read each returned company's home page once for a careers or job board link, filling careers_url and careers_page_found. Up to max_detail_pages per run, free. Default false."),
      only_new: bool().describe("Skip companies an earlier run returned for the same source (free). Default false."),
      state_key: z.string()
        .optional()
        .describe("Optional name for the only new companies memory."),
      max_charge_usd: num()
        .describe("Optional. Number or text, in USD. The run stops before a charge that would pass this amount."),
      proxy_mode: z.enum(["auto", "direct"])
        .optional()
        .describe("auto reads a site that refuses a direct request through the Apify proxy; direct never uses a proxy. A reliability setting; it does not change the price. Default auto."),
    },
  },
  async (args) => runActor("chH8hrfuoqqolW06m", "VC and Accelerator Portfolio List Builder", asText(compact(args as Record<string, unknown>))),
);

const transport = new StdioServerTransport();
await server.connect(transport);
