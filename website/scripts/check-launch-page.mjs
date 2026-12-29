import assert from "node:assert/strict";

const canonical = "https://cairo.sh/AgentGuard";
const dev = "https://dev.cairo.sh/AgentGuard";
const args = process.argv.slice(2);
const verifyAssets = args[0] === "--verify-assets";
if (verifyAssets) args.shift();
assert.ok(args.length <= 1, "Expected an optional Agent Guard URL");
const url = new URL(args[0] ?? canonical);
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

if (verifyAssets) {
  const assets = new Map();
  let hasBootstrap = false;
  const document = html.replace(/<!--[\s\S]*?-->/g, "");
  for (const [, tag, attributes] of document.matchAll(/<(script|link)\b((?:[^'">]|"[^"]*"|'[^']*')*)>/gi)) {
    const values = new Map([...attributes.matchAll(/([a-z][\w-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/gi)]
      .map(([, key, quoted, singleQuoted, bare]) => [key.toLowerCase(), quoted ?? singleQuoted ?? bare ?? ""]));
    const rel = values.get("rel")?.toLowerCase().split(/\s+/) ?? [];
    const isScript = tag.toLowerCase() === "script";
    const type = rel.includes("stylesheet") ? "css" : "js";
    const ref = isScript ? values.get("src")
      : rel.includes("stylesheet") || rel.includes("modulepreload") ? values.get("href") : undefined;
    if (!ref) continue;
    const asset = new URL(ref, url);
    if (asset.origin !== url.origin) continue;
    assert.ok(!asset.username && !asset.password && !asset.search && !asset.hash
      && /^\/AgentGuard\/_next\/static\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_.-]+\.(?:css|js)$/.test(asset.pathname)
      && asset.pathname.endsWith(`.${type}`), "Expected Agent Guard assets under the packaged static route");
    const scriptType = (values.get("type") ?? "").trim().toLowerCase();
    if (isScript && !values.has("nomodule") && ["", "module", "text/javascript", "application/javascript"].includes(scriptType)) {
      hasBootstrap = true;
    }
    assets.set(asset.pathname, type);
  }
  assert.ok(hasBootstrap && [...assets.values()].includes("css") && assets.size <= 24, "Expected a bounded set of Agent Guard styles and an executable script");
  const signal = AbortSignal.timeout(8_000);
  await Promise.all([...assets].map(async ([path, type]) => {
    const asset = await fetch(new URL(path, url), { redirect: "manual", signal });
    try {
      assert.equal(asset.status, 200, `Agent Guard asset must respond directly: ${path}`);
      const mime = asset.headers.get("content-type") ?? "";
      const contentType = type === "css" ? /^text\/css(?:;|$)/i : /^(?:text|application)\/(?:java|ecma)script(?:;|$)/i;
      assert.match(mime, contentType, `Unexpected Agent Guard asset content type: ${path}`);
      assert.ok(asset.body, `Expected Agent Guard asset content: ${path}`);
      const reader = asset.body.getReader();
      try {
        const { value } = await reader.read();
        const prefix = value ? Buffer.from(value.subarray(0, 512)).toString("utf8").trimStart() : "";
        assert.ok(prefix && !prefix.startsWith("<"), `Expected packaged asset bytes: ${path}`);
      } finally {
        reader.releaseLock();
      }
    } finally {
      await asset.body?.cancel();
    }
  }));
  console.log(`Verified ${assets.size} same-origin Agent Guard assets`);
}

console.log(`Cairo Agent Guard page verified at ${url.href}`);
