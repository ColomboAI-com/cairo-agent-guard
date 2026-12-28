import assert from "node:assert/strict";

const url = new URL(process.argv[2]);
const mode = process.argv[3];
assert.ok(url.protocol === "http:" && url.hostname === "127.0.0.1" && url.port
  && url.pathname === "/AgentGuard" && !url.username && !url.password && !url.search && !url.hash,
  "Expected the local Agent Guard launch page");
assert.ok(["disabled", "unmigrated", "enabled"].includes(mode), "Expected a fixture mode");

const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(10_000) });
assert.equal(response.status, 200);
const html = await response.text();
const certificationForm = /<form\b[^>]*class="cert-form"/i;
const unavailable = "Certification applications are unavailable on this site.";
if (mode === "disabled") {
  assert.ok(html.includes(unavailable), "Expected the unavailable notice in server-rendered HTML");
  assert.doesNotMatch(html, certificationForm);
} else {
  assert.match(html, certificationForm);
}

const endpoint = new URL("/AgentGuard/api/certification/applications", url);
const result = await fetch(endpoint, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    organization: "Synthetic certification fixture",
    email: "fixture@example.invalid",
    target: "AI Agent",
    level: "AGP-L1",
    summary: "This synthetic architecture description stays in a disposable test database.",
  }),
  redirect: "error",
  signal: AbortSignal.timeout(10_000),
});
const payload = await result.json();
if (mode === "enabled") {
  assert.equal(result.status, 201);
  assert.equal(payload.status, "received");
  assert.match(payload.application_id, /^cert_[0-9a-f-]{36}$/i);
} else {
  assert.equal(result.status, mode === "disabled" ? 503 : 500);
  assert.equal(typeof payload.error, "string");
  assert.equal(payload.application_id, undefined);
}
console.log(`Local certification intake verified in ${mode} mode (HTTP ${result.status})`);
