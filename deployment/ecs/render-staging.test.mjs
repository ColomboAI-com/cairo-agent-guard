import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { renderStaging } from "./render-staging.mjs";
import { verifyRunningTask } from "./verify-running-task.mjs";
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

const runningTaskId = "0123456789abcdef".repeat(2);
const runningTaskArn = `arn:aws:ecs:${bindings.region}:${bindings.account}:task/cairo-staging-fixture/${runningTaskId}`;
const eniId = "eni-0123456789abcdef0";
const privateIp = "10.0.1.25";
const privateDns = "ip-10-0-1-25.ec2.internal";
const macAddress = "0a:1b:2c:3d:4e:5f";
const attachmentId = "a1b2c3d4-5678-90ab-cdef-111122223333";

function runningEvidence() {
  const task = {
    taskArn: runningTaskArn, clusterArn: bindings.clusterArn, taskDefinitionArn: taskArn, group: "family:cairo-agent-guard-staging",
    launchType: "FARGATE", platformVersion: "1.4.0", platformFamily: "Linux", cpu: "256", memory: "512",
    desiredStatus: "RUNNING", lastStatus: "RUNNING", connectivity: "CONNECTED", healthStatus: "HEALTHY",
    enableExecuteCommand: false, availabilityZone: "us-east-1a", version: 4,
    attachments: [{ id: attachmentId, type: "ElasticNetworkInterface", status: "ATTACHED", details: [
      { name: "subnetId", value: bindings.subnets[0] }, { name: "networkInterfaceId", value: eniId },
      { name: "macAddress", value: macAddress }, { name: "privateDnsName", value: privateDns },
      { name: "privateIPv4Address", value: privateIp },
    ] }],
    containers: [{
      containerArn: `arn:aws:ecs:us-east-1:111122223333:container/cairo-staging-fixture/${runningTaskId}/fixture`,
      taskArn: runningTaskArn, name: "cairo-agent-guard", image: bindings.image, imageDigest: receipt.platformManifestDigest,
      runtimeId: `${runningTaskId}-1234567890`, lastStatus: "RUNNING", healthStatus: "HEALTHY", networkBindings: [],
      networkInterfaces: [{ attachmentId, privateIpv4Address: privateIp }], cpu: "0",
    }],
    overrides: { containerOverrides: [{ name: "cairo-agent-guard" }], inferenceAcceleratorOverrides: [] },
  };
  const eni = {
    NetworkInterfaceId: eniId, InterfaceType: "interface", Status: "in-use", OwnerId: bindings.account,
    RequesterManaged: true, RequesterId: "fixture-requester", SubnetId: bindings.subnets[0], VpcId: "vpc-0123456789abcdef0",
    AvailabilityZone: "us-east-1a", Description: `arn:aws:ecs:us-east-1:111122223333:attachment/${attachmentId}`,
    Attachment: { AttachmentId: "eni-attach-0123456789abcdef0", DeviceIndex: 1, Status: "attached" },
    Groups: [{ GroupId: bindings.securityGroups[0], GroupName: "cairo-task-fixture" }],
    MacAddress: macAddress, PrivateDnsName: privateDns, PrivateIpAddress: privateIp,
    PrivateIpAddresses: [{ Primary: true, PrivateDnsName: privateDns, PrivateIpAddress: privateIp }],
    Ipv6Addresses: [], SourceDestCheck: true, TagSet: [],
  };
  return { tasks: { tasks: [task], failures: [] }, interfaces: { NetworkInterfaces: [eni] }, task, eni };
}

const verifyEvidence = (evidence, approvedTask = runningTaskArn) => verifyRunningTask(receipt, bindings, taskArn,
  registeredTask(bindings), approvedTask, evidence.tasks, evidence.interfaces);

test("verifies historical running task evidence and accepts provider no-op override shapes", () => {
  for (const overrides of [undefined, {}, { containerOverrides: [] }, { containerOverrides: [{ name: "cairo-agent-guard",
    command: [], environment: [], environmentFiles: [], resourceRequirements: [] }], inferenceAcceleratorOverrides: [] }]) {
    const evidence = runningEvidence();
    if (overrides === undefined) delete evidence.task.overrides;
    else evidence.task.overrides = overrides;
    const result = verifyEvidence(evidence);
    assert.equal(result.taskArn, runningTaskArn);
    assert.equal(result.taskDefinitionArn, taskArn);
    assert.equal(result.container.imageDigest, receipt.platformManifestDigest);
    assert.deepEqual(result.network.securityGroups, bindings.securityGroups);
    assert.equal(result.deploymentAuthorized, false);
    assert.equal(result.customerIntakeAuthorized, false);
    assert.doesNotMatch(JSON.stringify(result), new RegExp([eniId, privateIp, privateDns, macAddress, attachmentId].join("|")));
  }
});

test("refuses mismatched, overridden, exposed or misattached running task evidence", () => {
  const otherGroup = "sg-11111111111111111";
  for (const [edit, failure] of [
    [({ task }) => { task.containers[0].imageDigest = "sha256:" + "e".repeat(64); }, /sole declared running/],
    [({ task }) => { task.containers[0].image = bindings.image.replace(/@.*$/, ":latest"); }, /sole declared running/],
    [({ task }) => { task.containers.push({ ...task.containers[0], name: "fixture-sidecar" }); }, /sole declared running/],
    [({ task }) => { task.containers[0].healthStatus = "UNKNOWN"; }, /sole declared running/],
    [({ task }) => { task.overrides.cpu = "1024"; }, /runtime overrides/],
    [({ task }) => { task.overrides.taskRoleArn = bindings.executionRoleArn; }, /runtime overrides/],
    [({ task }) => { task.overrides.containerOverrides[0].command = ["/bin/sh"]; }, /runtime overrides/],
    [({ task }) => { task.overrides.containerOverrides[0].environment = [{ name: "X", value: "1" }]; }, /runtime overrides/],
    [({ task }) => { task.overrides.containerOverrides[0].name = "fixture-sidecar"; }, /runtime overrides/],
    [({ task }) => { task.overrides.containerOverrides.push({ name: "fixture-sidecar" }); }, /runtime overrides/],
    [({ task }) => { task.enableExecuteCommand = true; }, /exec disabled/],
    [({ task }) => { task.capacityProviderName = "FARGATE_SPOT"; }, /exec disabled/],
    [({ task }) => { delete task.enableExecuteCommand; }, /exec disabled/],
    [({ task }) => { task.healthStatus = "UNHEALTHY"; }, /exec disabled/],
    [({ task }) => { task.desiredStatus = "STOPPED"; }, /exec disabled/],
    [({ task }) => { task.platformVersion = "1.3.0"; }, /platform version/],
    [({ task }) => { task.platformVersion = "1.10.0"; }, /platform version/],
    [({ task }) => { task.platformVersion = "LATEST"; }, /platform version/],
    [({ task }) => { task.taskDefinitionArn = taskArn.replace(/:7$/, ":8"); }, /approved task, cluster and revision/],
    [({ task }) => { task.clusterArn = bindings.clusterArn + "-other"; }, /approved task, cluster and revision/],
    [({ tasks }) => { tasks.failures.push({ arn: runningTaskArn, reason: "MISSING" }); }, /exactly one task/],
    [({ tasks, task }) => { tasks.tasks.push(task); }, /exactly one task/],
    [({ task }) => { task.attachments[0].status = "DELETED"; }, /one attached task network interface/],
    [({ task }) => { task.attachments[0].details.push({ name: "subnetId", value: bindings.subnets[0] }); }, /attachment details/],
    [({ task }) => { task.attachments[0].details.push({ name: "ipv6Address", value: "2001:db8::1" }); }, /unattested IPv6/],
    [({ eni }) => { eni.NetworkInterfaceId = "eni-1111111111111111a"; }, /expected in-use task network interface/],
    [({ eni }) => { eni.OwnerId = "999900001111"; }, /expected in-use task network interface/],
    [({ eni }) => { eni.AvailabilityZone = "us-east-1b"; }, /expected in-use task network interface/],
    [({ task, eni }) => {
      task.attachments[0].details[0].value = eni.SubnetId = "subnet-1111111111111111a";
    }, /approved subnets/],
    [({ eni }) => { eni.SubnetId = "subnet-1111111111111111a"; }, /expected in-use task network interface/],
    [({ eni }) => { eni.Groups = [{ GroupId: otherGroup }]; }, /approved security groups/],
    [({ eni }) => { eni.Groups.push({ GroupId: otherGroup }); }, /approved security groups/],
    [({ eni }) => { eni.Association = { PublicIp: "203.0.113.10", IpOwnerId: "amazon" }; }, /public address association/],
    [({ eni }) => { eni.PrivateIpAddresses[0].Association = { PublicIp: "203.0.113.10" }; }, /public address association/],
    [({ eni }) => { eni.Ipv6Addresses = [{ Ipv6Address: "2001:db8::1" }]; }, /unattested IPv6/],
    [({ eni }) => { eni.PrivateIpAddress = "10.0.1.26"; }, /private IPv4 evidence/],
    [({ eni }) => { eni.Ipv4Prefixes = [{ Ipv4Prefix: "10.0.2.0/28" }]; }, /private IPv4 evidence/],
  ]) {
    const evidence = runningEvidence();
    edit(evidence);
    assert.throws(() => verifyEvidence(evidence), failure);
  }
  assert.throws(() => verifyEvidence(runningEvidence(), runningTaskArn.replace(runningTaskId, "f".repeat(32))),
    /approved task, cluster and revision/);
  assert.throws(() => verifyEvidence(runningEvidence(), runningTaskArn.replace(bindings.account, "999900001111")),
    /approved full ECS task ARN/);
  const mismatchedDefinition = registeredTask(bindings);
  mismatchedDefinition.taskDefinition.containerDefinitions[0].image = bindings.image.replace(/d{64}$/, "e".repeat(64));
  const evidence = runningEvidence();
  assert.throws(() => verifyRunningTask(receipt, bindings, taskArn, mismatchedDefinition, runningTaskArn,
    evidence.tasks, evidence.interfaces), /Registered container settings/);
});

test("running task CLI verifies five pinned files before parsing and refuses tampering", () => {
  const dir = mkdtempSync(join(tmpdir(), "cairo-running-task-"));
  const names = ["receipt.json", "bindings.json", "task-definition.json", "tasks.json", "interfaces.json"];
  const files = names.map(name => join(dir, name));
  const script = fileURLToPath(new URL("./verify-running-task.mjs", import.meta.url));
  const evidence = runningEvidence();
  const bodies = [receipt, bindings, registeredTask(bindings), evidence.tasks, evidence.interfaces].map(body => JSON.stringify(body));
  const pins = bodies.map(body => createHash("sha256").update(body).digest("hex"));
  const written = [];
  const run = (paths = files) => spawnSync(process.execPath, [script, paths[0], pins[0], paths[1], pins[1], taskArn,
    paths[2], pins[2], runningTaskArn, paths[3], pins[3], paths[4], pins[4]], { encoding: "utf8" });
  try {
    for (const [index, body] of bodies.entries()) {
      writeFileSync(files[index], body);
      written.push(files[index]);
    }
    const result = run();
    assert.equal(result.status, 0, result.stderr);
    const verified = JSON.parse(result.stdout);
    assert.deepEqual(Object.values(verified.inputSha256), pins);
    assert.equal(verified.deploymentAuthorized, false);
    assert.equal(verified.customerIntakeAuthorized, false);
    assert.doesNotMatch(result.stdout, new RegExp([eniId, privateIp, privateDns, macAddress].join("|")));
    for (const index of bodies.keys()) {
      writeFileSync(files[index], bodies[index] + "\n");
      const altered = run();
      assert.equal(altered.status, 1);
      assert.equal(altered.stdout, "");
      assert.match(altered.stderr, /digest differs from the independent/);
      writeFileSync(files[index], bodies[index]);
    }
    const directory = run([dir, ...files.slice(1)]);
    assert.equal(directory.status, 1);
    assert.equal(directory.stdout, "");
    assert.match(directory.stderr, /Expected a bounded regular local JSON file\./);
    assert.doesNotMatch(directory.stderr, /cairo-running-task-/);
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
