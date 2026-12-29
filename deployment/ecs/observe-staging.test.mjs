import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { observeStagingBindings } from "./observe-staging.mjs";

const account = "111122223333";
const region = "us-east-1";
const vpcId = "vpc-0123456789abcdef0";
const subnetId = "subnet-0123456789abcdef0";
const groupId = "sg-0123456789abcdef0";
const dbGroupId = "sg-22222222222222222";
const repository = "cairo/agent-guard";
const manifestMediaType = "application/vnd.oci.image.manifest.v1+json";
const imageManifest = JSON.stringify({ mediaType: manifestMediaType, schemaVersion: 2, layers: [] });
const digest = "sha256:" + createHash("sha256").update(imageManifest).digest("hex");
const receipt = { platform: "linux/amd64", sourceCommit: "a".repeat(40), websiteTree: "b".repeat(40),
  archiveSha256: "c".repeat(64), platformManifestDigest: digest };
const bindings = { account, region, subnets: [subnetId], securityGroups: [groupId],
  image: `${account}.dkr.ecr.${region}.amazonaws.com/${repository}@${digest}`,
  clusterArn: `arn:aws:ecs:${region}:${account}:cluster/cairo-fixture`,
  executionRoleArn: `arn:aws:iam::${account}:role/staging/CairoExecutionFixture`,
  logGroup: "/ecs/cairo-staging-fixture",
};
const database = { host: "cairo-fixture.example.us-east-1.rds.amazonaws.com", name: "cairo_staging",
  user: "cairo_writer",
  passwordSecretArn: `arn:aws:secretsmanager:${region}:${account}:secret:fixture-writer-1a2b3c`,
  caPemSecretArn: `arn:aws:secretsmanager:${region}:${account}:secret:fixture-ca-4d5e6f`,
};
const id = "cairo-fixture";

function databaseFixture() {
  const readback = fixture();
  const dbBindings = { ...bindings, database: { ...database, securityGroups: [dbGroupId] } };
  const groups = readback.replies["ec2 describe-security-groups"].SecurityGroups;
  const [task] = groups;
  const rule = group => ({ IpProtocol: "tcp", FromPort: 5432, ToPort: 5432,
    UserIdGroupPairs: [{ GroupId: group }] });
  task.IpPermissionsEgress = [rule(dbGroupId)];
  const target = { GroupId: dbGroupId, VpcId: vpcId, OwnerId: account, IpPermissions: [rule(groupId)] };
  groups.push(target);
  const [instance] = readback.replies["rds describe-db-instances"].DBInstances;
  instance.VpcSecurityGroups = [{ VpcSecurityGroupId: dbGroupId, Status: "active" }];
  return { ...readback, dbBindings, task, target, instance };
}

function fixture() {
  const calls = [];
  const replies = {
    "sts get-caller-identity": { Account: account, Arn: `arn:aws:sts::${account}:assumed-role/Observer/fixture` },
    "ecr batch-get-image": { failures: [], images: [{ registryId: account, repositoryName: repository,
      imageId: { imageDigest: digest }, imageManifest, imageManifestMediaType: manifestMediaType }] },
    "ecs describe-clusters": { failures: [], clusters: [{ clusterArn: bindings.clusterArn, status: "ACTIVE" }] },
    "ec2 describe-subnets": { Subnets: [{ SubnetId: subnetId, VpcId: vpcId, OwnerId: account,
      State: "available", MapPublicIpOnLaunch: false }] },
    "ec2 describe-security-groups": { SecurityGroups: [{ GroupId: groupId, VpcId: vpcId, OwnerId: account, IpPermissions: [] }] },
    "ec2 describe-route-tables": { RouteTables: [{ RouteTableId: "rtb-0123456789abcdef0", VpcId: vpcId, OwnerId: account,
      Associations: [{ Main: true, AssociationState: { State: "associated" } }],
      Routes: [{ GatewayId: "local" }, { NatGatewayId: "nat-0123456789abcdef0" }] }] },
    "iam get-role": { Role: { Arn: bindings.executionRoleArn } },
    "logs describe-log-groups": { logGroups: [{ logGroupName: bindings.logGroup,
      arn: `arn:aws:logs:${region}:${account}:log-group:${bindings.logGroup}:*` }] },
    "rds describe-db-instances": { DBInstances: [{ DBInstanceIdentifier: id, DBInstanceStatus: "available",
      PubliclyAccessible: false, Engine: "postgres", Endpoint: { Port: 5432, Address: database.host },
      DBSubnetGroup: { VpcId: vpcId } }] },
  };
  const secret = { VersionIdsToStages: { fixture: ["AWSCURRENT"] }, Description: "Never include ancillary metadata" };
  function aws(service, operation, ...args) {
    calls.push([service, operation, ...args]);
    if (service === "secretsmanager" && operation === "describe-secret") {
      assert.deepEqual(args.slice(0, 1), ["--secret-id"]);
      assert.ok([database.passwordSecretArn, database.caPemSecretArn].includes(args[1]));
      return { ...secret, ARN: args[1] };
    }
    const reply = replies[`${service} ${operation}`];
    assert.ok(reply, "Operation was not in the read-only test contract");
    return reply;
  }
  return { aws, calls, replies, secret };
}

test("reconciles exact page-only bindings and uses the private main route fallback", () => {
  const { aws, calls } = fixture();
  const result = observeStagingBindings(receipt, bindings, aws);
  assert.equal(result.database, null);
  assert.deepEqual(result.ingress, { protocol: "tcp", port: 3000, sourceSecurityGroups: [] });
  assert.equal(result.deploymentAuthorized, false);
  assert.deepEqual(result.routes, [{ subnetId, routeTableId: "rtb-0123456789abcdef0" }]);
  assert.deepEqual(calls.find(call => call[0] === "ecr"), ["ecr", "batch-get-image", "--registry-id", account,
    "--repository-name", repository, "--image-ids", `imageDigest=${digest}`]);
  assert.deepEqual(calls.find(call => call[0] === "iam"), ["iam", "get-role", "--role-name", "CairoExecutionFixture"]);
  assert.equal(calls.length, 8);
});

test("stops before resource reads when the caller account differs or bindings are malformed", () => {
  const { aws, calls, replies } = fixture();
  assert.throws(() => observeStagingBindings(receipt, { ...bindings, subnets: [subnetId, subnetId] }, aws), /subnet list/);
  assert.equal(calls.length, 0);
  replies["sts get-caller-identity"].Account = "912345678901";
  assert.throws(() => observeStagingBindings(receipt, bindings, aws), /account or partition/);
  assert.deepEqual(calls, [["sts", "get-caller-identity"]]);
});

test("rejects registry bytes or media type that do not identify the qualified platform image", () => {
  const first = fixture();
  first.replies["ecr batch-get-image"].images[0].imageManifest += " ";
  assert.throws(() => observeStagingBindings(receipt, bindings, first.aws), /exact qualified platform manifest/);
  const second = fixture();
  second.replies["ecr batch-get-image"].images[0].imageManifestMediaType = "application/vnd.oci.image.index.v1+json";
  assert.throws(() => observeStagingBindings(receipt, bindings, second.aws), /exact qualified platform manifest/);
});

test("honors explicit subnet routing and rejects a direct internet gateway, ambiguity, or cross-VPC groups", () => {
  const { aws, replies } = fixture();
  const tables = replies["ec2 describe-route-tables"].RouteTables;
  const attached = structuredClone(tables[0]);
  attached.RouteTableId = "rtb-1234567890abcdef0";
  attached.Associations = [{ SubnetId: subnetId, AssociationState: { State: "associated" } }];
  tables.push(attached);
  tables[0].Routes.push({ GatewayId: "igw-1234567890abcdef0" });
  assert.equal(observeStagingBindings(receipt, bindings, aws).routes[0].routeTableId, attached.RouteTableId);
  attached.Routes.push({ GatewayId: "igw-1234567890abcdef0" });
  assert.throws(() => observeStagingBindings(receipt, bindings, aws), /direct internet gateway/);
  tables.push(structuredClone(attached));
  assert.throws(() => observeStagingBindings(receipt, bindings, aws), /unique effective route table/);
  replies["ec2 describe-security-groups"].SecurityGroups[0].VpcId = "vpc-1234567890abcdef0";
  assert.throws(() => observeStagingBindings(receipt, bindings, aws), /security groups must be in the subnet VPC/);
});

test("refuses an inbound CIDR even in a subnet with a private route table", () => {
  const { aws, replies } = fixture();
  replies["ec2 describe-security-groups"].SecurityGroups[0].IpPermissions = [{
    IpProtocol: "tcp", FromPort: 3000, ToPort: 3000, IpRanges: [{ CidrIp: "0.0.0.0/0" }],
  }];
  assert.throws(() => observeStagingBindings(receipt, bindings, aws), /exact staging TCP port/);
});

test("matches only the reviewed task ingress sources on the staging application port", () => {
  const peerId = "sg-11111111111111111";
  const withPeer = { ...bindings, ingressSourceSecurityGroups: [peerId] };
  const { aws, calls, replies } = fixture();
  const groups = replies["ec2 describe-security-groups"].SecurityGroups;
  const [taskGroup] = groups;
  const peerGroup = { GroupId: peerId, VpcId: vpcId, OwnerId: account };
  const allowed = { IpProtocol: "tcp", FromPort: 3000, ToPort: 3000,
    UserIdGroupPairs: [{ GroupId: peerId, UserId: account }] };
  groups.push(peerGroup);
  taskGroup.IpPermissions = [allowed];
  assert.deepEqual(observeStagingBindings(receipt, withPeer, aws).ingress,
    { protocol: "tcp", port: 3000, sourceSecurityGroups: [peerId] });
  assert.deepEqual(calls.find(call => call[1] === "describe-security-groups"),
    ["ec2", "describe-security-groups", "--group-ids", groupId, peerId]);

  for (const extra of [
    { ToPort: 3001 }, { IpProtocol: "-1" }, { IpRanges: [{ CidrIp: "10.1.0.0/24" }] },
    { Ipv6Ranges: [{ CidrIpv6: "::/0" }] }, { PrefixListIds: [{ PrefixListId: "pl-fixture" }] },
  ]) {
    taskGroup.IpPermissions = [{ ...allowed, ...extra }];
    assert.throws(() => observeStagingBindings(receipt, withPeer, aws), /exact staging TCP port/);
  }
  taskGroup.IpPermissions = [{ ...allowed, UserIdGroupPairs: [{ GroupId: peerId, UserId: "000011112222" }] }];
  assert.throws(() => observeStagingBindings(receipt, withPeer, aws), /outside the approved staging groups/);
  taskGroup.IpPermissions = [{ ...allowed, UserIdGroupPairs: [{ GroupId: peerId, UserId: account, PeeringStatus: "active" }] }];
  assert.throws(() => observeStagingBindings(receipt, withPeer, aws), /outside the approved staging groups/);
  taskGroup.IpPermissions = [{ ...allowed, UserIdGroupPairs: [{ GroupId: "sg-22222222222222222", UserId: account }] }];
  assert.throws(() => observeStagingBindings(receipt, withPeer, aws), /outside the approved staging groups/);
  delete taskGroup.IpPermissions;
  assert.throws(() => observeStagingBindings(receipt, withPeer, aws), /did not report task ingress rules/);
  taskGroup.IpPermissions = [];
  assert.throws(() => observeStagingBindings(receipt, withPeer, aws), /approved staging ingress source is absent/);
  peerGroup.VpcId = "vpc-1234567890abcdef0";
  assert.throws(() => observeStagingBindings(receipt, withPeer, aws), /groups must be in the subnet VPC/);

  const noPeer = fixture();
  noPeer.replies["ec2 describe-security-groups"].SecurityGroups[0].IpPermissions = [allowed];
  assert.throws(() => observeStagingBindings(receipt, bindings, noPeer.aws), /outside the approved staging groups/);
  assert.throws(() => observeStagingBindings(receipt, { ...bindings, ingressSourceSecurityGroups: [groupId] }, noPeer.aws),
    /distinct from the task security groups/);
});

test("observes exact private database groups and only reads approved secret metadata", () => {
  const { dbBindings: privateBindings, aws, calls, replies, secret } = databaseFixture();
  assert.throws(() => observeStagingBindings(receipt, privateBindings, aws), /RDS instance identifier/);
  assert.equal(calls.length, 0);
  const result = observeStagingBindings(receipt, privateBindings, aws, id);
  assert.deepEqual(result.database, { instanceId: id, endpoint: database.host,
    secrets: [database.passwordSecretArn, database.caPemSecretArn],
    securityGroupEvidence: { protocol: "tcp", port: 5432,
      groupPaths: [{ taskSecurityGroup: groupId, databaseSecurityGroup: dbGroupId }],
      ingressScope: "all-ingress-rules-on-attached-database-groups",
      ingressSourceSecurityGroups: [groupId], maintenanceSourceSecurityGroups: [] } });
  assert.deepEqual(calls.find(call => call[1] === "describe-security-groups"),
    ["ec2", "describe-security-groups", "--group-ids", groupId, dbGroupId]);
  assert.equal(result.deploymentAuthorized, false);
  assert.deepEqual(calls.slice(-3), [
    ["rds", "describe-db-instances", "--db-instance-identifier", id],
    ["secretsmanager", "describe-secret", "--secret-id", database.passwordSecretArn],
    ["secretsmanager", "describe-secret", "--secret-id", database.caPemSecretArn],
  ]);
  secret.VersionIdsToStages.fixture = ["AWSPREVIOUS"];
  assert.throws(() => observeStagingBindings(receipt, privateBindings, aws, id), /one current version/);
  replies["rds describe-db-instances"].DBInstances[0].PubliclyAccessible = true;
  assert.throws(() => observeStagingBindings(receipt, privateBindings, aws, id), /private PostgreSQL instance/);
});

test("refuses intake observation without approved attachments and a matching group pair", () => {
  const unreviewed = fixture();
  assert.throws(() => observeStagingBindings(receipt, { ...bindings, database }, unreviewed.aws, id), /approved RDS security groups/);
  assert.throws(() => observeStagingBindings(receipt, { ...bindings, database: { ...database, securityGroups: [groupId] } },
    unreviewed.aws, id), /must be distinct/);
  assert.equal(unreviewed.calls.length, 0);

  for (const [mutate, expected] of [
    [f => { f.instance.VpcSecurityGroups[0].VpcSecurityGroupId = "sg-33333333333333333"; }, /unexpected RDS security group attachments/],
    [f => { f.instance.VpcSecurityGroups[0].Status = "inactive"; }, /active database security group attachments/],
    [f => { f.target.OwnerId = "000000000000"; }, /groups must be in the subnet VPC/],
    [f => { f.task.IpPermissionsEgress = [{ IpProtocol: "-1", IpRanges: [{ CidrIp: "0.0.0.0/0" }] }]; }, /task egress and matching/],
    [f => { f.target.IpPermissions[0].ToPort = 5433; }, /task egress and matching/],
    [f => { f.target.IpPermissions[0].UserIdGroupPairs[0].GroupId = "sg-33333333333333333"; }, /task egress and matching/],
    [f => { f.task.IpPermissionsEgress[0].UserIdGroupPairs[0].UserId = "000000000000"; }, /task egress and matching/],
    [f => {
      const differentDbGroup = "sg-33333333333333333";
      f.dbBindings.database.securityGroups.push(differentDbGroup);
      f.instance.VpcSecurityGroups.push({ VpcSecurityGroupId: differentDbGroup, Status: "active" });
      f.replies["ec2 describe-security-groups"].SecurityGroups.push({ ...f.target, GroupId: differentDbGroup });
      f.target.IpPermissions = [];
    }, /task egress and matching/],
  ]) {
    const fixture = databaseFixture();
    mutate(fixture);
    assert.throws(() => observeStagingBindings(receipt, fixture.dbBindings, fixture.aws, id), expected);
    assert.equal(fixture.calls.some(call => call[0] === "secretsmanager"), false);
  }
});

const otherDbGroupId = "sg-" + "3".repeat(17);
const maintenanceGroupId = "sg-" + "4".repeat(17);

function secondDatabaseGroup(f, IpPermissions) {
  f.dbBindings.database.securityGroups.push(otherDbGroupId);
  f.instance.VpcSecurityGroups.push({ VpcSecurityGroupId: otherDbGroupId, Status: "active" });
  const group = { GroupId: otherDbGroupId, VpcId: vpcId, OwnerId: account, IpPermissions };
  f.replies["ec2 describe-security-groups"].SecurityGroups.push(group);
  return group;
}

test("rejects any unexpected ingress on another attached database group before secret metadata", () => {
  const pg = { IpProtocol: "tcp", FromPort: 5432, ToPort: 5432 };
  const fromTask = { ...pg, UserIdGroupPairs: [{ GroupId: groupId, UserId: account }] };
  const valid = databaseFixture();
  secondDatabaseGroup(valid, [fromTask]);
  assert.deepEqual(observeStagingBindings(receipt, valid.dbBindings, valid.aws, id).database.securityGroupEvidence
    .ingressSourceSecurityGroups, [groupId]);

  for (const [rules, expected] of [
    [[fromTask, { ...pg, IpRanges: [{ CidrIp: "0.0.0.0/0" }] }], /only approved security groups on TCP 5432/],
    [[{ ...fromTask, IpRanges: [{ CidrIp: "10.0.0.0/8" }] }], /only approved security groups on TCP 5432/],
    [[{ ...pg, Ipv6Ranges: [{ CidrIpv6: "::/0" }] }], /only approved security groups on TCP 5432/],
    [[{ ...pg, PrefixListIds: [{ PrefixListId: "pl-fixture" }] }], /only approved security groups on TCP 5432/],
    [[{ ...fromTask, IpProtocol: "-1", FromPort: undefined, ToPort: undefined }], /only approved security groups on TCP 5432/],
    [[{ ...fromTask, FromPort: 22, ToPort: 22 }], /only approved security groups on TCP 5432/],
    [[{ ...fromTask, ToPort: 5433 }], /only approved security groups on TCP 5432/],
    [[{ ...pg, UserIdGroupPairs: [] }], /only approved security groups on TCP 5432/],
    [[null], /only approved security groups on TCP 5432/],
    [[{ ...pg, UserIdGroupPairs: [{ GroupId: groupId, UserId: "000011112222" }] }], /outside the approved task and maintenance/],
    [[{ ...pg, UserIdGroupPairs: [{ GroupId: maintenanceGroupId, UserId: account }] }], /outside the approved task and maintenance/],
    [[{ ...pg, UserIdGroupPairs: [{ GroupId: groupId, UserId: account, VpcPeeringConnectionId: "pcx-fixture" }] }],
      /outside the approved task and maintenance/],
    [[{ ...pg, UserIdGroupPairs: [{ GroupId: groupId, UserId: account, VpcId: "vpc-1234567890abcdef0" }] }],
      /outside the approved task and maintenance/],
    [[{ ...pg, UserIdGroupPairs: [null] }], /outside the approved task and maintenance/],
    [undefined, /did not report database ingress rules/],
  ]) {
    const f = databaseFixture();
    secondDatabaseGroup(f, rules);
    assert.throws(() => observeStagingBindings(receipt, f.dbBindings, f.aws, id), expected);
    assert.equal(f.calls.some(call => call[0] === "secretsmanager"), false);
  }
  const sameGroup = databaseFixture();
  sameGroup.target.IpPermissions.push({ ...pg, IpRanges: [{ CidrIp: "0.0.0.0/0" }] });
  assert.throws(() => observeStagingBindings(receipt, sameGroup.dbBindings, sameGroup.aws, id), /on TCP 5432/);
  assert.equal(sameGroup.calls.some(call => call[0] === "secretsmanager"), false);
});

test("accepts only independently resolved, distinct maintenance sources for database ingress", () => {
  const withMaintenance = () => {
    const f = databaseFixture();
    f.dbBindings.database.maintenanceSourceSecurityGroups = [maintenanceGroupId];
    f.replies["ec2 describe-security-groups"].SecurityGroups.push(
      { GroupId: maintenanceGroupId, VpcId: vpcId, OwnerId: account });
    secondDatabaseGroup(f, [{ IpProtocol: "tcp", FromPort: 5432, ToPort: 5432,
      UserIdGroupPairs: [{ GroupId: maintenanceGroupId, UserId: account }] }]);
    return f;
  };
  const ok = withMaintenance();
  const evidence = observeStagingBindings(receipt, ok.dbBindings, ok.aws, id).database.securityGroupEvidence;
  assert.deepEqual(evidence.groupPaths, [{ taskSecurityGroup: groupId, databaseSecurityGroup: dbGroupId }]);
  assert.deepEqual(evidence.ingressSourceSecurityGroups, [groupId, maintenanceGroupId]);
  assert.deepEqual(evidence.maintenanceSourceSecurityGroups, [maintenanceGroupId]);
  assert.deepEqual(ok.calls.find(call => call[1] === "describe-security-groups"),
    ["ec2", "describe-security-groups", "--group-ids", groupId, dbGroupId, otherDbGroupId, maintenanceGroupId]);

  const unresolved = withMaintenance();
  unresolved.replies["ec2 describe-security-groups"].SecurityGroups.splice(2, 1);
  assert.throws(() => observeStagingBindings(receipt, unresolved.dbBindings, unresolved.aws, id), /unexpected security groups/);
  const foreign = withMaintenance();
  foreign.replies["ec2 describe-security-groups"].SecurityGroups[2].OwnerId = "000011112222";
  assert.throws(() => observeStagingBindings(receipt, foreign.dbBindings, foreign.aws, id), /groups must be in the subnet VPC/);
  for (const f of [unresolved, foreign]) assert.equal(f.calls.some(call => call[0] === "secretsmanager"), false);

  for (const [maintenance, expected] of [
    [[maintenanceGroupId, maintenanceGroupId], /Invalid database maintenance source security group list/],
    [[], /Invalid database maintenance source security group list/],
    [["sg-bad"], /Invalid database maintenance source security group/],
    [[groupId], /must be distinct/], [[dbGroupId], /must be distinct/],
  ]) {
    const f = databaseFixture();
    f.dbBindings.database.maintenanceSourceSecurityGroups = maintenance;
    assert.throws(() => observeStagingBindings(receipt, f.dbBindings, f.aws, id), expected);
    assert.equal(f.calls.length, 0);
  }
  const peer = databaseFixture();
  const peerBindings = { ...peer.dbBindings, ingressSourceSecurityGroups: [maintenanceGroupId],
    database: { ...peer.dbBindings.database, maintenanceSourceSecurityGroups: [maintenanceGroupId] } };
  assert.throws(() => observeStagingBindings(receipt, peerBindings, peer.aws, id), /must be distinct/);
  assert.equal(peer.calls.length, 0);
});
