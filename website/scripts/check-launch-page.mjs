import assert from "node:assert/strict";

const canonical = "https://cairo.sh/AgentGuard";
const dev = "https://dev.cairo.sh/AgentGuard";
const url = new URL(process.argv[2] ?? canonical);
const isLoopback = url.protocol === "http:" && url.hostname === "127.0.0.1"
  && url.pathname === "/AgentGuard" && !url.username && !url.password
  && !url.search && !url.hash;
assert.ok(url.href === canonical || url.href === dev || isLoopback, "Expected an Agent Guard launch URL");

const response = await fetch(url, {
  headers: { accept: "text/html" },
  redirect: "manual",
  signal: AbortSignal.timeout(10_000),
});
assert.equal(response.status, 200, "Agent Guard must respond directly");
assert.match(response.headers.get("content-type") ?? "", /^text\/html(?:;|$)/i);

assert.ok(response.body, "Expected an Agent Guard HTML body");
const chunks = [];
let bytes = 0;
for await (const chunk of response.body) {
  bytes += chunk.byteLength;
  assert.ok(bytes <= 1024 * 1024, "Agent Guard HTML exceeded the launch probe limit");
  chunks.push(chunk);
}
const html = Buffer.concat(chunks).toString("utf8");
const title = html.match(/<title>([^<]*)<\/title>/i)?.[1];
assert.match(title ?? "", /^Cairo Agent Guard\b/, "Expected the Cairo Agent Guard page title");
const canonicalTag = html.match(/<link\s+[^>]*\brel="canonical"[^>]*>/i)?.[0];
assert.equal(canonicalTag?.match(/\bhref="([^"]+)"/i)?.[1], canonical, "Expected the production canonical URL");
const heading = html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i)?.[1];
assert.match(heading?.replace(/<[^>]*>/g, "") ?? "", /Every AI Agent Needs an Identity/i,
  "Expected the Agent Guard launch heading");

console.log(`Cairo Agent Guard page verified at ${url.href}`);
