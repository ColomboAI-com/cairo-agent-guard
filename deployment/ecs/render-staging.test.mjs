import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { renderStaging } from "./render-staging.mjs";
import { verifyTaskDefinition } from "./verify-task-definition.mjs";

const receipt = {
  platform: "linux/amd64",
  sourceCommit: "a".repeat(40),
  websiteTree: "b".repeat(40),
  archiveSha256: "c".repeat(64),
  platformManifestDigest: "sha256:" + "d".repeat(64),
};
const bindings = {
  account: "111122223333",
  region: "us-east-1",
  image: "111122223333.dkr.ecr.us-east-1.amazonaws.com/cairo/agent-guard@" + receipt.platformManifestDigest,
  clusterArn: "arn:aws:ecs:us-east-1:111122223333:cluster/cairo-staging-fixture",
  executionRoleArn: "arn:aws:iam::111122223333:role/CairoStageExecutionFixture",
  logGroup: "/ecs/cairo-staging-fixture",
  subnets: ["subnet-0123456789abcdef0"],
  securityGroups: ["sg-0123456789abcdef0"],
};
const database = {
  host: "cairo-fixture.example.us-east-1.rds.amazonaws.com",
  name: "cairo_staging",
  user: "cairo_certification_writer",
  passwordSecretArn: "arn:aws:secretsmanager:us-east-1:111122223333:secret:fixture-writer-1a2b3c",
  caPemSecretArn: "arn:aws:secretsmanager:us-east-1:111122223333:secret:fixture-ca-4d5e6f",
};

const taskArn = `arn:aws:ecs:${bindings.region}:${bindings.account}:task-definition/cairo-agent-guard-staging:7`;

function registeredTask(input) {
  const { taskDefinition } = renderStaging(receipt, input);
  const [container] = taskDefinition.containerDefinitions;
  container.portMappings[0].hostPort = 3000;
  container.cpu = 0;
  container.mountPoints = [];
  container.volumesFrom = [];
  container.systemControls = [];
  container.versionConsistency = "enabled";
  return {
    taskDefinition: {
      ...taskDefinition, taskDefinitionArn: taskArn, status: "ACTIVE", revision: 7,
      compatibilities: ["EC2", "FARGATE"], requiresAttributes: [{ name: "ecs.capability.execution-role-awslogs" }],
      volumes: [], placementConstraints: [], enableFaultInjection: false,
    },
  };
}

test("verifies the exact registered task after normalizing harmless AWS defaults", () => {
  for (const input of [bindings, { ...bindings, database }]) {
    const response = registeredTask(input);
    response.taskDefinition.containerDefinitions[0].environment.reverse();
    const result = verifyTaskDefinition(receipt, input, taskArn, response);
    assert.equal(result.taskDefinitionArn, taskArn);
    assert.equal(result.qualification.platformManifestDigest, receipt.platformManifestDigest);
    assert.equal(result.deploymentAuthorized, false);
    assert.doesNotMatch(JSON.stringify(result), /fixture-writer|fixture-ca|CAIRO_CERTIFICATION_DB/);
  }
});

test("refuses the latest family alias and revisions outside the approved region and account", () => {
  for (const invalid of [taskArn.split(":").slice(0, -1).join(":"), taskArn.replace(bindings.account, "999900001111"),
    taskArn.replace(bindings.region, "us-west-2")]) {
    assert.throws(() => verifyTaskDefinition(receipt, bindings, invalid, registeredTask(bindings)), /approved full task-definition ARN/);
  }
});

test("refuses task and container changes that would invalidate the reviewed configuration", () => {
  const input = { ...bindings, database };
  for (const [edit, failure] of [
    [task => { task.status = "INACTIVE"; }, /approved active task revision/],
    [task => { task.revision = 8; }, /approved active task revision/],
    [task => { task.taskRoleArn = task.executionRoleArn; }, /Registered task settings/],
    [task => { task.volumes = [{ name: "fixture-volume" }]; }, /Registered task settings/],
    [task => { task.runtimePlatform.cpuArchitecture = "ARM64"; }, /Registered task settings/],
    [task => { task.containerDefinitions.push({ name: "fixture-sidecar" }); }, /Registered container settings/],
    [task => { task.containerDefinitions[0].entryPoint = ["/fixture-entrypoint"]; }, /Registered container settings/],
    [task => { task.containerDefinitions[0].image = task.containerDefinitions[0].image.replace(/d{64}$/, "e".repeat(64)); }, /Registered container settings/],
    [task => { task.containerDefinitions[0].readonlyRootFilesystem = false; }, /Registered container settings/],
    [task => { task.containerDefinitions[0].linuxParameters.capabilities.add = ["NET_ADMIN"]; }, /Registered container settings/],
    [task => { task.containerDefinitions[0].portMappings[0].hostPort = 3001; }, /Registered container settings/],
    [task => { task.containerDefinitions[0].healthCheck.command.pop(); }, /Registered container settings/],
    [task => { task.containerDefinitions[0].secrets[0].valueFrom = database.caPemSecretArn; }, /Registered container settings/],
  ]) {
    const response = registeredTask(input);
    edit(response.taskDefinition);
    assert.throws(() => verifyTaskDefinition(receipt, input, taskArn, response), failure);
  }
});

test("CLI verifies independently pinned qualification, binding and ECS response bytes", () => {
  const dir = mkdtempSync(join(tmpdir(), "cairo-task-readback-"));
  const files = ["receipt.json", "bindings.json", "response.json"].map(name => join(dir, name));
  const script = fileURLToPath(new URL("./verify-task-definition.mjs", import.meta.url));
  const bodies = [JSON.stringify(receipt), JSON.stringify(bindings), JSON.stringify(registeredTask(bindings))];
  const pins = bodies.map(body => createHash("sha256").update(body).digest("hex"));
  const written = [];
  try {
    for (const [index, body] of bodies.entries()) {
      writeFileSync(files[index], body);
      written.push(files[index]);
    }
    const run = () => spawnSync(process.execPath, [script, files[0], pins[0], files[1], pins[1], taskArn, files[2], pins[2]],
      { encoding: "utf8" });
    const result = run();
    assert.equal(result.status, 0, result.stderr);
    const verified = JSON.parse(result.stdout);
    assert.deepEqual([verified.receiptSha256, verified.bindingsSha256, verified.responseSha256], pins);
    for (const [index, error] of [/Qualification receipt digest differs/, /Staging binding digest differs/, /ECS response digest differs/].entries()) {
      writeFileSync(files[index], bodies[index] + "\n");
      const altered = run();
      assert.equal(altered.status, 1);
      assert.equal(altered.stdout, "");
      assert.match(altered.stderr, error);
      writeFileSync(files[index], bodies[index]);
    }
  } finally {
    for (const file of written) unlinkSync(file);
    rmdirSync(dir);
  }
});

test("renders a nonroot, read-only Fargate task and a separate private placement", () => {
  const plan = renderStaging(receipt, bindings);
  const { taskDefinition, placementReview } = plan;
  const [container] = taskDefinition.containerDefinitions;
  assert.equal(plan.purpose, "review-only-staging");
  assert.equal(container.image, bindings.image);
  assert.equal(container.user, "65532:65532");
  assert.equal(container.readonlyRootFilesystem, true);
  assert.deepEqual(container.linuxParameters.capabilities.drop, ["ALL"]);
  assert.deepEqual(container.healthCheck.command, [
    "CMD", "/nodejs/bin/node", "/app/scripts/check-launch-page.mjs", "http://127.0.0.1:3000/AgentGuard",
  ]);
  assert.equal(taskDefinition.taskRoleArn, undefined);
  assert.equal(taskDefinition.executionRoleArn, bindings.executionRoleArn);
  assert.equal(taskDefinition.networkMode, "awsvpc");
  assert.deepEqual(taskDefinition.requiresCompatibilities, ["FARGATE"]);
  assert.deepEqual(taskDefinition.runtimePlatform, { operatingSystemFamily: "LINUX", cpuArchitecture: "X86_64" });
  assert.deepEqual(placementReview.networkConfiguration.awsvpcConfiguration, {
    subnets: bindings.subnets, securityGroups: bindings.securityGroups, assignPublicIp: "DISABLED",
  });
  assert.equal(placementReview.count, 1);
  assert.equal(placementReview.taskDefinition, undefined);
  assert.equal(plan.qualification.platformManifestDigest, receipt.platformManifestDigest);
  assert.deepEqual(container.environment, [{ name: "CAIRO_CERTIFICATION_POSTGRES_ENABLED", value: "false" }]);
  assert.equal(container.secrets, undefined);
});

test("enables a synthetic private intake test through two separate secret references", () => {
  const { taskDefinition } = renderStaging(receipt, { ...bindings, database });
  const [container] = taskDefinition.containerDefinitions;
  assert.deepEqual(container.environment, [
    { name: "CAIRO_CERTIFICATION_POSTGRES_ENABLED", value: "true" },
    { name: "CAIRO_CERTIFICATION_DB_HOST", value: database.host },
    { name: "CAIRO_CERTIFICATION_DB_NAME", value: database.name },
    { name: "CAIRO_CERTIFICATION_DB_USER", value: database.user },
  ]);
  assert.deepEqual(container.secrets, [
    { name: "CAIRO_CERTIFICATION_DB_PASSWORD", valueFrom: database.passwordSecretArn },
    { name: "CAIRO_CERTIFICATION_DB_CA_PEM", valueFrom: database.caPemSecretArn },
  ]);
});

test("rejects mutable and mismatched images, review provenance, and unbound placement", () => {
  assert.throws(() => renderStaging({ ...receipt, platform: "linux/arm64" }, bindings), /Linux AMD64/);
  assert.throws(() => renderStaging({ ...receipt, archiveSha256: "unknown" }, bindings), /archive checksum/);
  for (const image of [
    "111122223333.dkr.ecr.us-east-1.amazonaws.com/cairo/agent-guard:latest",
    bindings.image.replace(receipt.platformManifestDigest, "sha256:" + "e".repeat(64)),
    bindings.image.replace("us-east-1", "us-west-2"),
    bindings.image.replace("111122223333", "999900001111"),
  ]) assert.throws(() => renderStaging(receipt, { ...bindings, image }), /exact qualified digest/);
  assert.throws(() => renderStaging(receipt, { ...bindings, subnets: [] }), /subnet/);
  assert.throws(() => renderStaging(receipt, { ...bindings, assignPublicIp: "ENABLED" }), /staging binding fields/);
  assert.throws(() => renderStaging(receipt, { ...bindings, executionRoleArn: bindings.executionRoleArn.replace(bindings.account, "999900001111") }), /execution role ARN/);
});

test("rejects password values, shared references, and cross-account or cross-region database wiring", () => {
  for (const [change, reason] of [
    [{ password: "unexpected" }, /staging database fields/],
    [{ passwordSecretArn: "literal-value" }, /password secret ARN/],
    [{ caPemSecretArn: database.passwordSecretArn }, /separate CA bundle/],
    [{ caPemSecretArn: database.caPemSecretArn.replace(bindings.account, "999900001111") }, /CA bundle secret ARN/],
    [{ host: database.host.replace("us-east-1", "us-west-2") }, /regional RDS endpoint/],
  ]) assert.throws(() => renderStaging(receipt, { ...bindings, database: { ...database, ...change } }), reason);
});
