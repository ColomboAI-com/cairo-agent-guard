import assert from "node:assert/strict";
import test from "node:test";
import { renderStaging } from "./render-staging.mjs";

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
