import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkServerIdentity } from "node:tls";
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";

const postgres = "postgres@sha256:ff87138949ad9a46f32ff23bd6852b52ce024a13dffe9b4087be98292cdd3b4f";
const args = process.argv.slice(2);
const digestPattern = /^sha256:[a-f0-9]{64}$/;
assert.ok(args.length === 0 ||
  ((args.length === 2 || args.length === 4) && args[0] === "--image" && digestPattern.test(args[1]) &&
    (args.length === 2 || (args[2] === "--rollback-image" && digestPattern.test(args[3])))),
  "Pass --image <exact digest> and optionally --rollback-image <exact digest>");
const image = args[1];
const rollbackImage = args[3] ?? image;
const suffix = randomBytes(6).toString("hex");
let name = "cairo-cert-pg-" + suffix;
const volume = "cairo-cert-tls-" + suffix;
const fixtures = `type=volume,source=${volume},target=/certs`;
const local = await mkdtemp(join(tmpdir(), "cairo-cert-pg-"));
const caFile = join(local, "ca.pem");
const otherCaFile = join(local, "other.pem");
const backupFile = join(local, "certification.dump");
const adminPassword = randomBytes(16).toString("hex");
const writerPassword = randomBytes(16).toString("hex");
const role = "cairo_certification_writer";
const table = "cairo_certification.certification_applications";
const sample = {
  organization: "Synthetic Cairo fixture", email: "pg-intake@example.invalid",
  target: "AI Agent", level: "AGP-L1",
  summary: "Synthetic architecture description for isolated PostgreSQL certification testing.",
};
const docker = (args, input) => execFileSync("docker", args, { input, encoding: "utf8", timeout: 100_000, windowsHide: true }).trim();
const psql = input => docker(["exec", "-i", "--env", "PGOPTIONS=-c timezone=UTC", name,
  "psql", "-X", "-v", "ON_ERROR_STOP=1", "-At", "-U", "postgres", "-d", "postgres"], input);
let volumeCreated = false;
let postgresStarted = false;

async function unusedHttpPort() {
  const server = createServer();
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function requestIntake(url, application) {
  let page;
  for (let attempt = 0; attempt < 30 && !page; attempt++) {
    page = await fetch(url, { signal: AbortSignal.timeout(1500) }).catch(() => undefined);
    if (!page) await new Promise(resolve => setTimeout(resolve, 200));
  }
  if (!page) throw new Error("Agent Guard did not become reachable");
  const html = await page.text();
  const asset = await fetch(url + "/agentguard-launch-og.png", {
    redirect: "error", signal: AbortSignal.timeout(5000),
  });
  const assetBytes = Buffer.from(await asset.arrayBuffer());
  if (asset.status !== 200 || assetBytes.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") {
    throw new Error("Expected the packaged Cairo share image");
  }
  const response = await fetch(url + "/api/certification/applications", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(application), redirect: "error", signal: AbortSignal.timeout(10_000),
  });
  return {
    pageStatus: page.status,
    formPresent: /<form\b[^>]*class="cert-form"/i.test(html),
    status: response.status,
    body: await response.json(),
  };
}

function verifyApplicationTls(result) {
  if (result.status !== 201) return;
  assert.match(psql(`SELECT DISTINCT s.version FROM pg_stat_ssl s
    JOIN pg_stat_activity a USING (pid)
    WHERE a.application_name='cairo-certification' AND a.usename='${role}' AND s.ssl;`), /^TLSv1\.[23]$/);
}

async function checkSite(settings, expectedStatus, formExpected, runtime = image) {
  let result;
  if (runtime) {
    const web = "cairo-cert-web-" + randomBytes(6).toString("hex");
    const env = {
      ...settings,
      CAIRO_CERTIFICATION_DB_PORT: "5432",
      CAIRO_CERTIFICATION_DB_CA_FILE: new Map([[caFile, "/certs/ca.pem"], [otherCaFile, "/certs/other.pem"]])
        .get(settings.CAIRO_CERTIFICATION_DB_CA_FILE) ?? "",
    };
    const envArgs = Object.entries(env).flatMap(([key, value]) => ["--env", `${key}=${value}`]);
    docker(["run", "--rm", "-d", "--name", web, "--network", "container:" + name,
      "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
      "--cpus", "0.25", "--memory", "512m",
      "--mount", fixtures + ",readonly", ...envArgs, runtime]);
    try {
      const probe = `
        import assert from "node:assert/strict";
        import { existsSync } from "node:fs";
        assert.equal(process.getuid(), 65532);
        for (const file of ["/bin/sh", "/nodejs/bin/npm", "/app/node_modules/eslint"]) {
          assert.equal(existsSync(file), false, "Build tool present: " + file);
        }
        const request = ${requestIntake.toString()};
        console.log(JSON.stringify(await request("http://127.0.0.1:3000/AgentGuard", ${JSON.stringify(sample)})));
      `;
      result = JSON.parse(docker(["exec", "-i", web, "/nodejs/bin/node", "--input-type=module"], probe));
      verifyApplicationTls(result);
    } finally {
      docker(["stop", "--time", "5", web]);
    }
  } else {
    const port = await unusedHttpPort();
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("CAIRO_CERTIFICATION_")));
    const app = spawn(process.execPath, ["node_modules/vinext/dist/cli.js", "start", "--hostname", "127.0.0.1", "--port", String(port)],
      { env: { ...env, ...settings }, stdio: "ignore", windowsHide: true });
    const closed = once(app, "close");
    try {
      result = await requestIntake(`http://127.0.0.1:${port}/AgentGuard`, sample);
      verifyApplicationTls(result);
    } finally {
      if (app.exitCode === null) app.kill();
      await closed;
    }
  }

  const { body } = result;
  assert.equal(result.pageStatus, 200);
  assert.equal(result.formPresent, formExpected);
  assert.equal(result.status, expectedStatus);
  if (expectedStatus === 201) {
    assert.equal(body.status, "received");
    assert.match(body.application_id, /^cert_[0-9a-f-]{36}$/i);
  } else {
    assert.equal(typeof body.error, "string");
    assert.equal(body.application_id, undefined);
  }
  return body.application_id;
}


async function startDatabase(password) {
  docker(["run", "-d", "--name", name, "--publish", "127.0.0.1::5432",
    "--tmpfs", "/var/lib/postgresql/data", "--mount", fixtures + ",readonly", "--env", `POSTGRES_PASSWORD=${adminPassword}`,
    "--env", "POSTGRES_INITDB_ARGS=--auth-host=scram-sha-256",
    postgres, "-c", "ssl=on", "-c", "ssl_cert_file=/certs/server.pem", "-c", "ssl_key_file=/certs/server.key"]);
  postgresStarted = true;
  const binding = docker(["port", name, "5432/tcp"]);
  assert.match(binding, /^127\.0\.0\.1:\d+$/);
  for (let i = 0; i < 30; i++) {
    try { docker(["exec", name, "pg_isready", "-h", "127.0.0.1", "-U", "postgres"]); break; }
    catch (error) { if (i === 29) throw error; await sleep(250); }
  }
  psql(await readFile(new URL("../postgres/0001_certification_applications.sql", import.meta.url), "utf8"));
  psql(`
CREATE ROLE ${role} LOGIN PASSWORD '${password}';
GRANT USAGE ON SCHEMA cairo_certification TO ${role};
GRANT INSERT (id, organization, email, target, requested_level, summary) ON ${table} TO ${role};
`);
  return binding;
}

function stopDatabase() {
  docker(["stop", "--time", "5", name]);
  docker(["rm", name]);
  postgresStarted = false;
}

async function verifyWriterDenied(settings) {
  const writer = new pg.Client({
    host: "127.0.0.1", port: Number(settings.CAIRO_CERTIFICATION_DB_PORT), database: "postgres", user: role,
    password: settings.CAIRO_CERTIFICATION_DB_PASSWORD, ssl: {
      ca: await readFile(caFile, "utf8"), rejectUnauthorized: true,
      checkServerIdentity: (_server, certificate) => checkServerIdentity("127.0.0.1", certificate),
    },
  });
  try {
    await writer.connect();
    for (const statement of [
      `SELECT * FROM ${table}`, `UPDATE ${table} SET summary='changed'`,
      `DELETE FROM ${table}`, `TRUNCATE ${table}`, `ALTER TABLE ${table} ADD COLUMN denied text`,
    ]) {
      await assert.rejects(writer.query(statement), { code: "42501" });
    }
  } finally {
    await writer.end();
  }
}

function completeRecords() {
  return psql("SELECT COALESCE(jsonb_agg(to_jsonb(w) ORDER BY id), '[]'::jsonb) FROM " + table + " w;");
}

async function verifyRecovery(settings) {
  assert.equal(psql("SELECT count(*) FROM pg_stat_activity WHERE usename = '" + role + "';"), "0",
    "The source fixture must have no active or idle writer sessions before the snapshot");
  const original = completeRecords();
  assert.equal(JSON.parse(original).length, 2);
  const sourceWalLsn = psql("SELECT pg_current_wal_lsn();");
  docker(["exec", name, "pg_dump", "-U", "postgres", "-d", "postgres", "--format=custom",
    "--data-only", "--table", table, "--file", "/tmp/certification.dump"]);
  docker(["cp", name + ":/tmp/certification.dump", backupFile]);
  const backupDigest = createHash("sha256").update(await readFile(backupFile)).digest("hex");
  stopDatabase();

  name += "-restore";
  const password = randomBytes(16).toString("hex");
  const binding = await startDatabase(password);
  assert.equal(completeRecords(), "[]");
  docker(["cp", backupFile, name + ":/tmp/certification.dump"]);
  docker(["exec", name, "pg_restore", "-U", "postgres", "-d", "postgres", "--single-transaction",
    "--exit-on-error", "--no-owner", "--no-privileges", "/tmp/certification.dump"]);
  assert.equal(completeRecords(), original);

  const restored = {
    ...settings,
    CAIRO_CERTIFICATION_DB_PORT: binding.split(":")[1],
    CAIRO_CERTIFICATION_DB_PASSWORD: password,
  };
  const disabled = { ...restored };
  delete disabled.CAIRO_CERTIFICATION_POSTGRES_ENABLED;
  await checkSite(disabled, 503, false, rollbackImage);
  assert.equal(completeRecords(), original);
  await checkSite({ ...restored, CAIRO_CERTIFICATION_DB_PASSWORD: settings.CAIRO_CERTIFICATION_DB_PASSWORD },
    500, true, rollbackImage);
  assert.equal(completeRecords(), original);
  const resumedId = await checkSite(restored, 201, true, rollbackImage);
  await verifyWriterDenied(restored);

  const recovered = JSON.parse(completeRecords());
  const expected = JSON.parse(original);
  assert.deepEqual(recovered.filter(record => record.id !== resumedId), expected);
  assert.equal(recovered.length, expected.length + 1);
  const resumed = recovered.find(record => record.id === resumedId);
  assert.deepEqual({
    id: resumed.id, organization: resumed.organization, email: resumed.email, target: resumed.target,
    level: resumed.requested_level, summary: resumed.summary, status: resumed.status,
  }, { id: resumedId, ...sample, status: "received" });
  console.log(JSON.stringify({
    candidateImage: image, rollbackImage, backupSha256: backupDigest, sourceWalLsn,
    recoveredRecords: expected.length, newRecords: recovered.length - expected.length,
    exactOriginalRecords: true, intakeDefaultOff: true, formerWriterPasswordDenied: true,
    insertOnlyAfterRestore: true, rollbackUsesVerifiedTls: true, scope: "isolated synthetic rehearsal",
  }));
}

try {
  if (image) {
    assert.equal(docker(["image", "inspect", image, "--format", "{{.Os}}/{{.Architecture}}"]), "linux/amd64");
    docker(["run", "--rm", "--network", "none", "--read-only", "--cap-drop", "ALL",
      "--security-opt", "no-new-privileges", "--entrypoint", "/nodejs/bin/node", image, "--input-type=module", "--eval", `
        import assert from "node:assert/strict";
        import { existsSync, readFileSync, readdirSync } from "node:fs";
        import { zstdDecompressSync } from "node:zlib";
        import { createElement } from "react";
        import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
        import satori from "satori";
        const chiselManifest = "/var/lib/chisel/manifest.wall";
        const debianStatus = "/var/lib/dpkg/status.d";
        assert.ok(existsSync(chiselManifest) || existsSync(debianStatus), "Runtime package inventory is missing");
        if (existsSync(chiselManifest)) {
          const records = zstdDecompressSync(readFileSync(chiselManifest)).toString("utf8").trim().split("\\n");
          const packages = records.map(record => JSON.parse(record)).filter(record => record.kind === "package");
          assert.ok(packages.some(record => record.name === "libstdc++6"), "C++ runtime package metadata is missing");
          assert.ok(packages.every(record => !record.name.startsWith("libgomp")), "Unexpected OpenMP runtime package");
        }
        for (const directory of ["/usr/lib/x86_64-linux-gnu", debianStatus, "/usr/share/doc"].filter(existsSync)) {
          assert.equal(readdirSync(directory).some(name => name.startsWith("libgomp")), false,
            "Unexpected OpenMP runtime or package metadata in " + directory);
        }
        const svg = await satori(
          createElement("div", { style: { display: "flex", background: "white", width: 80, height: 40 } }),
          { width: 80, height: 40, fonts: [] },
        );
        assert.match(svg, /^<svg /);
        const contents = unzipSync(zipSync({ "fixture.svg": strToU8(svg) }));
        assert.equal(strFromU8(contents["fixture.svg"]), svg);
      `]);
  }
  docker(["volume", "create", volume]);
  volumeCreated = true;
  docker(["run", "--rm", "-i", "--network", "none", "--mount", fixtures, "--entrypoint", "sh", postgres], `
set -eu
cd /certs
openssl req -quiet -x509 -newkey rsa:2048 -noenc -days 1 -subj /CN=Cairo-Fixture-CA -keyout ca.key -out ca.pem
openssl req -quiet -x509 -newkey rsa:2048 -noenc -days 1 -subj /CN=Cairo-Other-Fixture-CA -keyout other.key -out other.pem
openssl req -quiet -new -newkey rsa:2048 -noenc -subj /CN=Cairo-Fixture -keyout server.key -out server.csr
printf 'subjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth\n' > server.ext
openssl x509 -req -days 1 -in server.csr -CA ca.pem -CAkey ca.key -CAcreateserial -extfile server.ext -out server.pem
chown postgres:postgres server.key
chmod 0600 server.key ca.key other.key
`.replaceAll("\r", ""));
  for (const [path, pem] of [[caFile, "ca.pem"], [otherCaFile, "other.pem"]]) {
    await writeFile(path, docker(["run", "--rm", "--network", "none", "--mount", fixtures + ",readonly",
      "--entrypoint", "cat", postgres, "/certs/" + pem]) + "\n");
  }
  const binding = await startDatabase(writerPassword);
  const settings = {
    CAIRO_CERTIFICATION_POSTGRES_ENABLED: "true",
    CAIRO_CERTIFICATION_DB_HOST: "127.0.0.1", CAIRO_CERTIFICATION_DB_PORT: binding.split(":")[1],
    CAIRO_CERTIFICATION_DB_NAME: "postgres", CAIRO_CERTIFICATION_DB_USER: role,
    CAIRO_CERTIFICATION_DB_PASSWORD: writerPassword, CAIRO_CERTIFICATION_DB_CA_FILE: caFile,
  };
  await checkSite({ ...settings, CAIRO_CERTIFICATION_POSTGRES_ENABLED: "false" }, 503, false);
  await checkSite({ ...settings, CAIRO_CERTIFICATION_DB_CA_FILE: "" }, 503, false);
  const trustedPem = await readFile(caFile, "utf8");
  const untrustedPem = await readFile(otherCaFile, "utf8");
  await checkSite({ ...settings, CAIRO_CERTIFICATION_DB_CA_PEM: trustedPem }, 503, false);
  await checkSite({ ...settings, CAIRO_CERTIFICATION_DB_CA_FILE: otherCaFile }, 500, true);
  const ecs = { ...settings, CAIRO_CERTIFICATION_DB_CA_FILE: "", CAIRO_CERTIFICATION_DB_CA_PEM: trustedPem };
  await checkSite({ ...ecs, CAIRO_CERTIFICATION_DB_CA_PEM: untrustedPem }, 500, true);
  await checkSite({ ...ecs, CAIRO_CERTIFICATION_DB_HOST: "localhost" }, 500, true);
  const ids = [await checkSite(settings, 201, true), await checkSite(ecs, 201, true)].sort();
  const records = JSON.parse(psql(`SELECT json_agg(w ORDER BY w.id) FROM (
    SELECT id, organization, email, target, requested_level AS level, summary, status FROM ${table}
  ) w;`));
  assert.deepEqual(records, ids.map(id => ({ id, ...sample, status: "received" })));

  await verifyWriterDenied(settings);
  assert.equal(psql(`SELECT count(*) FROM ${table};`), "2");
  if (image) await verifyRecovery(settings);
  console.log(`Node PostgreSQL intake passed${image ? " in " + image : ""}: opt-in, file and injected PEM TLS, wrong CA and hostname denial, one durable row per CA mode, insert-only authority.`);
} finally {
  try {
    if (postgresStarted) stopDatabase();
  } finally {
    try {
      if (volumeCreated) docker(["volume", "rm", volume]);
    } finally {
      await rm(local, { recursive: true, force: true });
    }
  }
}
