import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { renderStaging } from "./render-staging.mjs";

function requireObserved(condition, message) {
  if (!condition) throw new Error(message);
}

function exactResources(resources, key, expected, label) {
  const observed = (resources ?? []).map(resource => resource[key]);
  requireObserved(observed.length === expected.length && new Set(observed).size === expected.length
    && expected.every(id => observed.includes(id)), `AWS returned unexpected ${label}.`);
}

function privateRouteTables(routeTables, subnets) {
  return subnets.map(subnet => {
    const attached = routeTables.filter(table => table.Associations?.some(link => link.SubnetId === subnet.SubnetId));
    const effective = attached.length ? attached : routeTables.filter(table => table.Associations?.some(link => link.Main));
    requireObserved(effective.length === 1, "Could not determine a unique effective route table.");
    const [table] = effective;
    const association = table.Associations.find(link => attached.length ? link.SubnetId === subnet.SubnetId : link.Main);
    requireObserved(/^rtb-[a-f0-9]+$/.test(table.RouteTableId ?? "")
      && association.AssociationState?.State === "associated" && Array.isArray(table.Routes),
      "The effective route table association could not be verified.");
    requireObserved(!table.Routes.some(route => route.GatewayId?.startsWith("igw-")),
      "The effective route table includes a direct internet gateway.");
    return { subnetId: subnet.SubnetId, routeTableId: table.RouteTableId };
  });
}

const noEntries = value => value === undefined || (Array.isArray(value) && value.length === 0);

function observeIngress(groups, taskGroupIds, approvedPeers, account, vpcId, port) {
  const seenPeers = new Set();
  for (const group of groups.filter(group => taskGroupIds.includes(group.GroupId))) {
    requireObserved(Array.isArray(group.IpPermissions), "AWS did not report task ingress rules.");
    for (const rule of group.IpPermissions) {
      requireObserved(["tcp", "6"].includes(rule?.IpProtocol) && rule.FromPort === port && rule.ToPort === port
        && noEntries(rule.IpRanges) && noEntries(rule.Ipv6Ranges) && noEntries(rule.PrefixListIds)
        && Array.isArray(rule.UserIdGroupPairs) && rule.UserIdGroupPairs.length > 0,
      "Task ingress may use only approved security groups on the exact staging TCP port.");
      for (const peer of rule.UserIdGroupPairs) {
        requireObserved(approvedPeers.includes(peer?.GroupId) && peer.UserId === account
          && (peer.VpcId === undefined || peer.VpcId === vpcId) && peer.VpcPeeringConnectionId === undefined && peer.PeeringStatus === undefined,
        "Task ingress includes a source outside the approved staging groups.");
        seenPeers.add(peer.GroupId);
      }
    }
  }
  requireObserved(approvedPeers.every(id => seenPeers.has(id)), "An approved staging ingress source is absent.");
  return { protocol: "tcp", port, sourceSecurityGroups: approvedPeers };
}

function hasDatabaseRule(rules, otherGroupId, account, vpcId) {
  return Array.isArray(rules) && rules.some(rule => ["tcp", "6"].includes(rule?.IpProtocol)
    && rule.FromPort === 5432 && rule.ToPort === 5432 && Array.isArray(rule.UserIdGroupPairs)
    && rule.UserIdGroupPairs.some(peer => peer?.GroupId === otherGroupId
      && (peer.UserId === undefined || peer.UserId === account)
      && (peer.VpcId === undefined || peer.VpcId === vpcId)
      && peer.VpcPeeringConnectionId === undefined && peer.PeeringStatus === undefined));
}

function observeDatabaseIngress(databaseGroups, approvedSources, account, vpcId) {
  const seenSources = new Set();
  for (const group of databaseGroups) {
    requireObserved(Array.isArray(group.IpPermissions), "AWS did not report database ingress rules.");
    for (const rule of group.IpPermissions) {
      requireObserved(["tcp", "6"].includes(rule?.IpProtocol) && rule.FromPort === 5432 && rule.ToPort === 5432
        && noEntries(rule.IpRanges) && noEntries(rule.Ipv6Ranges) && noEntries(rule.PrefixListIds)
        && Array.isArray(rule.UserIdGroupPairs) && rule.UserIdGroupPairs.length > 0,
      "Database ingress may use only approved security groups on TCP 5432.");
      for (const peer of rule.UserIdGroupPairs) {
        requireObserved(approvedSources.includes(peer?.GroupId)
          && (peer.UserId === undefined || peer.UserId === account)
          && (peer.VpcId === undefined || peer.VpcId === vpcId)
          && peer.VpcPeeringConnectionId === undefined && peer.PeeringStatus === undefined,
        "Database ingress includes a source outside the approved task and maintenance groups.");
        seenSources.add(peer.GroupId);
      }
    }
  }
  return [...seenSources];
}

function observeDatabase(aws, database, instanceId, vpcId, account, taskGroups, databaseGroups, maintenanceGroups) {
  const { DBInstances: instances } = aws("rds", "describe-db-instances", "--db-instance-identifier", instanceId);
  const instance = instances?.[0];
  requireObserved(instances?.length === 1 && instance.DBInstanceIdentifier === instanceId
    && instance.DBInstanceStatus === "available" && instance.PubliclyAccessible === false
    && instance.Engine === "postgres" && !instance.ReadReplicaSourceDBInstanceIdentifier
    && instance.Endpoint?.Port === 5432
    && instance.Endpoint.Address === database.host && instance.DBSubnetGroup?.VpcId === vpcId,
    "RDS did not report the approved private PostgreSQL instance and endpoint.");
  const attachedGroups = instance.VpcSecurityGroups;
  requireObserved(Array.isArray(attachedGroups) && attachedGroups.every(group => group?.Status === "active"),
    "RDS did not report active database security group attachments.");
  exactResources(attachedGroups, "VpcSecurityGroupId", database.securityGroups, "RDS security group attachments");
  const groupPaths = taskGroups.flatMap(task => databaseGroups
    .filter(target => hasDatabaseRule(task.IpPermissionsEgress, target.GroupId, account, vpcId)
      && hasDatabaseRule(target.IpPermissions, task.GroupId, account, vpcId))
    .map(target => ({ taskSecurityGroup: task.GroupId, databaseSecurityGroup: target.GroupId })));
  requireObserved(groupPaths.length > 0,
    "The approved groups do not show task egress and matching PostgreSQL ingress.");
  const ingressSourceSecurityGroups = observeDatabaseIngress(databaseGroups,
    [...taskGroups.map(group => group.GroupId), ...maintenanceGroups], account, vpcId);
  const secrets = [database.passwordSecretArn, database.caPemSecretArn].map(arn => {
    const secret = aws("secretsmanager", "describe-secret", "--secret-id", arn);
    const current = Object.values(secret.VersionIdsToStages ?? {}).filter(stages => stages.includes("AWSCURRENT"));
    requireObserved(secret.ARN === arn && !secret.DeletedDate && current.length === 1,
      "Secrets Manager did not report one current version for the approved reference.");
    return arn;
  });
  return { instanceId, endpoint: database.host, secrets,
    securityGroupEvidence: { protocol: "tcp", port: 5432, groupPaths,
      ingressScope: "all-ingress-rules-on-attached-database-groups", ingressSourceSecurityGroups,
      maintenanceSourceSecurityGroups: maintenanceGroups } };
}

export function observeStagingBindings(receipt, bindings, aws, instanceId) {
  const plan = renderStaging(receipt, bindings);
  const { account, region, image, clusterArn, executionRoleArn, logGroup, subnets, securityGroups, ingressSourceSecurityGroups = [], database } = bindings;
  requireObserved(database ? typeof instanceId === "string" && /^[a-z][a-z0-9-]{0,62}$/.test(instanceId)
    : instanceId === undefined, "Supply the reviewed RDS instance identifier only for private intake.");
  requireObserved(!database || database.securityGroups !== undefined,
    "Supply the approved RDS security groups for private intake observation.");
  const identity = aws("sts", "get-caller-identity");
  requireObserved(identity.Account === account && /^arn:aws:/.test(identity.Arn ?? ""),
    "AWS account or partition differs from the staging binding.");

  const repository = image.split("/").slice(1).join("/").split("@")[0];
  const digest = plan.qualification.platformManifestDigest;
  const { images, failures } = aws("ecr", "batch-get-image", "--registry-id", account,
    "--repository-name", repository, "--image-ids", `imageDigest=${digest}`);
  const ecrImage = images?.[0];
  requireObserved(images?.length === 1 && failures?.length === 0 && ecrImage.registryId === account
    && ecrImage.repositoryName === repository && ecrImage.imageId?.imageDigest === digest
    && ["application/vnd.oci.image.manifest.v1+json", "application/vnd.docker.distribution.manifest.v2+json"]
      .includes(ecrImage.imageManifestMediaType)
    && typeof ecrImage.imageManifest === "string"
    && "sha256:" + createHash("sha256").update(ecrImage.imageManifest).digest("hex") === digest,
    "ECR did not return the exact qualified platform manifest.");

  const cluster = aws("ecs", "describe-clusters", "--clusters", clusterArn);
  requireObserved(cluster.failures?.length === 0 && cluster.clusters?.length === 1
    && cluster.clusters[0].clusterArn === clusterArn && cluster.clusters[0].status === "ACTIVE",
    "ECS did not report the approved active cluster.");

  const { Subnets: actualSubnets } = aws("ec2", "describe-subnets", "--subnet-ids", ...subnets);
  exactResources(actualSubnets, "SubnetId", subnets, "subnets");
  const vpcId = actualSubnets[0].VpcId;
  requireObserved(/^vpc-[a-f0-9]+$/.test(vpcId ?? "") && actualSubnets.every(subnet =>
    subnet.OwnerId === account && subnet.State === "available" && subnet.VpcId === vpcId
    && subnet.MapPublicIpOnLaunch === false), "The ECS subnets must be available, private and in one approved account VPC.");
  const maintenanceGroups = database?.maintenanceSourceSecurityGroups ?? [];
  const approvedGroups = [...securityGroups, ...ingressSourceSecurityGroups, ...(database?.securityGroups ?? []),
    ...maintenanceGroups];
  const { SecurityGroups: groups } = aws("ec2", "describe-security-groups", "--group-ids", ...approvedGroups);
  exactResources(groups, "GroupId", approvedGroups, "security groups");
  requireObserved(groups.every(group => group.OwnerId === account && group.VpcId === vpcId),
    "The ECS security groups must be in the subnet VPC and approved account.");
  const [{ containerPort }] = plan.taskDefinition.containerDefinitions[0].portMappings;
  const ingress = observeIngress(groups, securityGroups, ingressSourceSecurityGroups, account, vpcId, containerPort);
  const { RouteTables: tables } = aws("ec2", "describe-route-tables", "--filters", `Name=vpc-id,Values=${vpcId}`);
  requireObserved(tables?.length && tables.every(table => table.VpcId === vpcId && table.OwnerId === account),
    "AWS did not return route tables for the staging VPC.");
  const effectiveRoutes = privateRouteTables(tables, actualSubnets);

  const iam = aws("iam", "get-role", "--role-name", executionRoleArn.split("/").at(-1));
  requireObserved(iam.Role?.Arn === executionRoleArn, "IAM did not return the exact execution role.");
  const logs = aws("logs", "describe-log-groups", "--log-group-name-prefix", logGroup);
  const logArn = `arn:aws:logs:${region}:${account}:log-group:${logGroup}`;
  requireObserved(logs.logGroups?.some(group => group.logGroupName === logGroup
    && (group.logGroupArn === logArn || group.arn === logArn + ":*")),
    "CloudWatch Logs did not return the exact log group.");

  return {
    purpose: "read-only-staging-binding-observation",
    observedAt: new Date().toISOString(), account, region, image, qualification: plan.qualification,
    clusterArn, vpcId, routes: effectiveRoutes, securityGroups, ingress, executionRoleArn, logGroup,
    database: database ? observeDatabase(aws, database, instanceId, vpcId, account,
      groups.filter(group => securityGroups.includes(group.GroupId)),
      groups.filter(group => database.securityGroups.includes(group.GroupId)), maintenanceGroups) : null,
    deploymentAuthorized: false,
  };
}

function awsReader(profile, region) {
  return (service, operation, ...args) => {
    try {
      return JSON.parse(execFileSync("aws", [service, operation, ...args, "--profile", profile, "--region", region,
        "--output", "json", "--no-cli-pager", "--no-cli-auto-prompt"], {
        env: { ...process.env, AWS_IGNORE_CONFIGURED_ENDPOINT_URLS: "true", AWS_PAGER: "" },
        encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60_000, maxBuffer: 8 * 1024 * 1024,
      }));
    } catch {
      throw new Error(`AWS ${service} ${operation} failed. Check the existing scoped profile and read permissions.`);
    }
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const [profile, receiptFile, bindingFile, instanceId] = process.argv.slice(2);
    requireObserved(/^[A-Za-z0-9_-]{1,128}$/.test(profile ?? "") && receiptFile && bindingFile && process.argv.length <= 6,
      "Pass the scoped AWS profile, qualification receipt, staging bindings, and optional RDS instance identifier.");
    const inputs = [receiptFile, bindingFile].map(file => readFileSync(file));
    const [receipt, bindings] = inputs.map(bytes => JSON.parse(bytes.toString("utf8")));
    const observation = observeStagingBindings(receipt, bindings, awsReader(profile, bindings.region), instanceId);
    const [receiptSha256, bindingsSha256] = inputs.map(bytes => createHash("sha256").update(bytes).digest("hex"));
    console.log(JSON.stringify({ ...observation, receiptSha256, bindingsSha256 }, null, 2));
  } catch (error) {
    console.error(error instanceof SyntaxError ? "Expected valid JSON review inputs." : error.message);
    process.exitCode = 1;
  }
}
