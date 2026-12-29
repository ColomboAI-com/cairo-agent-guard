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

test("ingress qualification verifies the packaged styles and modules without following fallback routes", async () => {
  const css = "/AgentGuard/_next/static/css/launch.fixture.css";
  const js = "/AgentGuard/_next/static/chunks/launch-fixture.js";
  const assets = `<link rel="stylesheet" href="${css}"><script type="module" src="${js}"></script>
    <link rel="modulepreload" href="${js}"><script src="https://example.invalid/analytics.js"></script>`;
  let markup = launch + assets;
  let scriptStatus = 200;
  let scriptType = "text/javascript";
  let scriptBody = "export const launch = true;";
  let stylesheetType = "text/css";
  const seen = [];
  const server = createServer((request, response) => {
    seen.push(request.url);
    if (request.url === "/AgentGuard") {
      response.writeHead(200, { "Content-Type": "text/html" }).end(markup);
    } else if (request.url === css) {
      response.writeHead(200, { "Content-Type": stylesheetType }).end("h1 { color: black }");
    } else if (request.url === js) {
      response.writeHead(scriptStatus, { "Content-Type": scriptType, ...(scriptStatus === 302 ? { Location: "/AgentGuard" } : {}) }).end(scriptBody);
    } else {
      response.writeHead(404).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const target = `http://127.0.0.1:${server.address().port}/AgentGuard`;
  const check = () => execute(process.execPath, [probe, "--verify-assets", target], { timeout: 20_000 });
  try {
    assert.match((await check()).stdout, /Verified 2 same-origin Agent Guard assets/);
    assert.deepEqual([...seen].sort(), ["/AgentGuard", js, css].sort());
    scriptStatus = 302;
    const firstRequest = seen.length;
    await assert.rejects(check(), error => /asset must respond directly/.test(error.stderr));
    assert.equal(seen.slice(firstRequest).filter(path => path === "/AgentGuard").length, 1);
    scriptStatus = 200;
    scriptType = "text/html";
    scriptBody = "<title>Cairo</title>";
    await assert.rejects(check(), error => /Unexpected Agent Guard asset content type/.test(error.stderr));
    scriptType = "application/javascript";
    await assert.rejects(check(), error => /Expected packaged asset bytes/.test(error.stderr));
    scriptBody = "";
    await assert.rejects(check(), error => /Expected packaged asset bytes/.test(error.stderr));
    scriptBody = " <!-- fallback --> <title>Cairo</title>";
    await assert.rejects(check(), error => /Expected packaged asset bytes/.test(error.stderr));
    scriptBody = "export const launch = true;";
    stylesheetType = "text/html";
    await assert.rejects(check(), error => /Unexpected Agent Guard asset content type/.test(error.stderr) && error.stderr.includes(css));
    stylesheetType = "text/css";
    markup = launch + assets.replaceAll(js, "/assets/general-app.js");
    await assert.rejects(check(), error => /under the packaged static route/.test(error.stderr));
    markup = launch;
    await assert.rejects(check(), error => /styles and an executable script/.test(error.stderr));
    markup = launch + `<link rel="stylesheet" href="${css}"><link rel="modulepreload" href="${js}">`;
    await assert.rejects(check(), error => /styles and an executable script/.test(error.stderr));
    markup += `<script nomodule src="${js}"></script><!-- <script type="module" src="${js}"></script> -->`;
    await assert.rejects(check(), error => /styles and an executable script/.test(error.stderr));
    markup = launch + `<link rel="preload stylesheet" href="${css}"><script type="" src="${js}"></script>`;
    assert.match((await check()).stdout, /Verified 2 same-origin Agent Guard assets/);
  } finally {
    server.close();
    await once(server, "close");
  }
});
