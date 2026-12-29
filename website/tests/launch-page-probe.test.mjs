import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execute = promisify(execFile);
const probe = fileURLToPath(new URL("../scripts/check-launch-page.mjs", import.meta.url));
const launch = `<!doctype html><title>Cairo Agent Guard - Launch</title>
<link rel="canonical" href="https://cairo.sh/AgentGuard">
<h1>Every AI Agent Needs an <em>Identity</em></h1>`;

test("the shipped launch probe refuses a generic HTTP 200, redirect, or oversized page", async () => {
  let body = launch;
  let status = 200;
  const server = createServer((request, response) => {
    assert.equal(request.url, "/AgentGuard");
    response.writeHead(status, { "Content-Type": "text/html", ...(status === 302 ? { Location: "/" } : {}) });
    response.end(body);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const target = `http://127.0.0.1:${server.address().port}/AgentGuard`;
  const check = () => execute(process.execPath, [probe, target], {timeout: 12_000});
  try {
    assert.match((await check()).stdout, /Agent Guard page verified/);
    body = "<title>Cairo</title><h1>Cairo</h1>";
    await assert.rejects(check(), error => /Expected the Cairo Agent Guard page title/.test(error.stderr));
    body = launch.replace("https://cairo.sh/AgentGuard", "https://cairo.sh/");
    await assert.rejects(check(), error => /Expected the production canonical URL/.test(error.stderr));
    body = launch + "x".repeat(1024 * 1024);
    await assert.rejects(check(), error => /exceeded the launch probe limit/.test(error.stderr));
    body = launch;
    status = 302;
    await assert.rejects(check(), error => /Agent Guard must respond directly/.test(error.stderr));
  } finally {
    server.close();
    await once(server, "close");
  }
});
