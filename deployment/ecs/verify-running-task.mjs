import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { renderStaging } from "./render-staging.mjs";
import { verifyTaskDefinition } from "./verify-task-definition.mjs";

const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const maxBytes = 1_048_576;
const containerName = "cairo-agent-guard";
const ipv4Pattern = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
const eniPattern = /^eni-(?:[a-f0-9]{8}|[a-f0-9]{17})$/;
const neutralContainerLists = ["command", "environment", "environmentFiles", "resourceRequirements"];
const attachmentDetailNames = ["networkInterfaceId", "subnetId", "privateIPv4Address", "macAddress", "privateDnsName"];
const stoppedFields = ["stopCode", "stoppedReason", "stoppingAt", "stoppedAt", "executionStoppedAt"];

const refusal = {
  taskArn: "Pass the approved full ECS task ARN in the staging cluster.",
  tasks: "ECS did not report exactly one task without failures.",
  identity: "ECS task does not match the approved task, cluster and revision.",
  state: "ECS did not report a running, connected and healthy Fargate Linux task with exec disabled.",
  platform: "ECS task platform version differs from the reviewed Fargate platform version.",
  overrides: "ECS task reports non-neutral runtime overrides.",
  container: "ECS did not report the sole declared running, healthy container with the qualified image.",
  attachment: "ECS did not report one attached task network interface.",
  details: "ECS task network attachment details are incomplete or ambiguous.",
  ipv6: "Task network evidence includes unattested IPv6 addresses.",
  subnet: "Task network interface is outside the approved subnets.",
  eni: "EC2 did not report the expected in-use task network interface.",
  groups: "Task network interface does not have exactly the approved security groups.",
  publicAddress: "Task network interface reports a public address association.",
  ipv4: "Task network interface private IPv4 evidence does not match.",
};

function requireMatch(condition, message) {
  if (!condition) throw new Error(message);
}

const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const emptyOrAbsent = value => value === undefined || (Array.isArray(value) && value.length === 0);
const has = (value, key) => Object.prototype.hasOwnProperty.call(value, key);

// ECS reports provider no-op overrides as an absent or empty object, an empty containerOverrides list,
// or one entry naming the declared container with empty optional lists.
function neutralOverrides(overrides) {
  if (overrides === undefined) return true;
  if (!isObject(overrides)) return false;
  const { containerOverrides, inferenceAcceleratorOverrides, ...other } = overrides;
  if (Object.keys(other).length > 0 || !emptyOrAbsent(inferenceAcceleratorOverrides)) return false;
  if (containerOverrides === undefined) return true;
  if (!Array.isArray(containerOverrides) || containerOverrides.length > 1) return false;
  return containerOverrides.every(entry => {
    if (!isObject(entry) || entry.name !== containerName) return false;
    const { name, ...optional } = entry;
    return Object.entries(optional).every(([key, value]) => neutralContainerLists.includes(key)
      && Array.isArray(value) && value.length === 0);
  });
}

function attachmentDetails(details) {
  requireMatch(Array.isArray(details) && details.length <= attachmentDetailNames.length + 1, refusal.details);
  const values = new Map();
  for (const detail of details) {
    requireMatch(isObject(detail) && Object.keys(detail).every(key => key === "name" || key === "value")
      && typeof detail.name === "string" && typeof detail.value === "string", refusal.details);
    requireMatch(!/ipv6/i.test(detail.name), refusal.ipv6);
    requireMatch(attachmentDetailNames.includes(detail.name) && !values.has(detail.name), refusal.details);
    values.set(detail.name, detail.value);
  }
  requireMatch(["networkInterfaceId", "subnetId", "privateIPv4Address"].every(name => values.has(name))
    && eniPattern.test(values.get("networkInterfaceId")) && ipv4Pattern.test(values.get("privateIPv4Address")),
  refusal.details);
  return Object.fromEntries(values);
}

export function verifyRunningTask(receipt, bindings, approvedTaskDefinitionArn, describedTaskDefinition,
  approvedTaskArn, describedTasks, describedInterfaces) {
  const definition = verifyTaskDefinition(receipt, bindings, approvedTaskDefinitionArn, describedTaskDefinition);
  const plan = renderStaging(receipt, bindings);
  const [expectedContainer] = plan.taskDefinition.containerDefinitions;
  const { cluster, launchType, platformVersion: renderedPlatform, networkConfiguration } = plan.placementReview;
  const { subnets, securityGroups } = networkConfiguration.awsvpcConfiguration;

  const clusterName = cluster.slice(cluster.indexOf("/") + 1);
  const taskPrefix = `arn:aws:ecs:${bindings.region}:${bindings.account}:task/${clusterName}/`;
  requireMatch(typeof approvedTaskArn === "string" && approvedTaskArn.startsWith(taskPrefix)
    && /^[a-f0-9]{32}$/.test(approvedTaskArn.slice(taskPrefix.length)), refusal.taskArn);

  requireMatch(isObject(describedTasks) && Array.isArray(describedTasks.tasks) && describedTasks.tasks.length === 1
    && Array.isArray(describedTasks.failures) && describedTasks.failures.length === 0, refusal.tasks);
  const [task] = describedTasks.tasks;
  requireMatch(isObject(task) && task.taskArn === approvedTaskArn && task.clusterArn === cluster
    && task.taskDefinitionArn === definition.taskDefinitionArn
    && task.taskDefinitionArn === approvedTaskDefinitionArn, refusal.identity);
  requireMatch(task.launchType === launchType && task.platformFamily === "Linux"
    && (task.capacityProviderName === undefined || task.capacityProviderName === launchType)
    && task.desiredStatus === "RUNNING" && task.lastStatus === "RUNNING" && task.connectivity === "CONNECTED"
    && task.healthStatus === "HEALTHY" && task.enableExecuteCommand === false
    && task.cpu === plan.taskDefinition.cpu && task.memory === plan.taskDefinition.memory
    && stoppedFields.every(field => !has(task, field)), refusal.state);
  requireMatch(task.platformVersion === renderedPlatform, refusal.platform);
  requireMatch(neutralOverrides(task.overrides), refusal.overrides);

  requireMatch(Array.isArray(task.containers) && task.containers.length === 1, refusal.container);
  const [container] = task.containers;
  requireMatch(isObject(container) && container.name === expectedContainer.name
    && container.image === expectedContainer.image
    && container.imageDigest === plan.qualification.platformManifestDigest
    && (container.taskArn === undefined || container.taskArn === approvedTaskArn)
    && container.lastStatus === "RUNNING" && container.healthStatus === "HEALTHY"
    && emptyOrAbsent(container.managedAgents), refusal.container);

  requireMatch(Array.isArray(task.attachments) && task.attachments.length === 1, refusal.attachment);
  const [attachment] = task.attachments;
  requireMatch(isObject(attachment) && Object.keys(attachment).every(key => ["id", "type", "status", "details"].includes(key))
    && typeof attachment.id === "string" && attachment.id.length > 0
    && attachment.type === "ElasticNetworkInterface" && attachment.status === "ATTACHED", refusal.attachment);
  const details = attachmentDetails(attachment.details);
  requireMatch(subnets.includes(details.subnetId), refusal.subnet);

  const containerInterfaces = container.networkInterfaces ?? [];
  requireMatch(Array.isArray(containerInterfaces) && containerInterfaces.length <= 1, refusal.container);
  for (const entry of containerInterfaces) {
    requireMatch(isObject(entry) && !has(entry, "ipv6Address"), refusal.ipv6);
    requireMatch(entry.attachmentId === attachment.id && entry.privateIpv4Address === details.privateIPv4Address,
      refusal.ipv4);
  }

  requireMatch(isObject(describedInterfaces) && Array.isArray(describedInterfaces.NetworkInterfaces)
    && describedInterfaces.NetworkInterfaces.length === 1 && describedInterfaces.NextToken === undefined, refusal.eni);
  const [eni] = describedInterfaces.NetworkInterfaces;
  requireMatch(isObject(eni) && eni.NetworkInterfaceId === details.networkInterfaceId && eni.Status === "in-use"
    && eni.OwnerId === bindings.account && eni.SubnetId === details.subnetId
    && typeof task.availabilityZone === "string" && /^[a-z0-9-]{1,64}$/.test(task.availabilityZone)
    && eni.AvailabilityZone === task.availabilityZone
    && (eni.InterfaceType === undefined || eni.InterfaceType === "interface")
    && isObject(eni.Attachment) && eni.Attachment.Status === "attached", refusal.eni);
  const groups = eni.Groups;
  requireMatch(Array.isArray(groups) && groups.length === securityGroups.length
    && groups.every(group => isObject(group) && securityGroups.includes(group.GroupId))
    && new Set(groups.map(group => group.GroupId)).size === groups.length, refusal.groups);
  requireMatch(!has(eni, "Association"), refusal.publicAddress);
  requireMatch(Array.isArray(eni.PrivateIpAddresses)
    && eni.PrivateIpAddresses.every(address => isObject(address) && !has(address, "Association")), refusal.publicAddress);
  requireMatch(emptyOrAbsent(eni.Ipv6Addresses) && emptyOrAbsent(eni.Ipv6Prefixes)
    && !has(eni, "Ipv6Address") && eni.Ipv6Native !== true, refusal.ipv6);
  const [primary] = eni.PrivateIpAddresses;
  requireMatch(emptyOrAbsent(eni.Ipv4Prefixes) && eni.PrivateIpAddresses.length === 1 && primary.Primary === true
    && primary.PrivateIpAddress === details.privateIPv4Address
    && eni.PrivateIpAddress === details.privateIPv4Address, refusal.ipv4);

  return {
    purpose: "offline-historical-running-task-evidence-verification",
    scope: "Historical match for the approved revision, task and private interface in the supplied captures.",
    taskDefinitionArn: definition.taskDefinitionArn,
    taskArn: approvedTaskArn,
    clusterArn: cluster,
    launchType,
    platformVersion: task.platformVersion,
    availabilityZone: task.availabilityZone,
    container: { name: container.name, imageDigest: container.imageDigest },
    network: {
      attachmentType: "ElasticNetworkInterface",
      subnetId: details.subnetId,
      securityGroups: [...securityGroups],
      publicAddressAssociation: false,
      ipv6Addresses: false,
    },
    qualification: plan.qualification,
    deploymentAuthorized: false,
    customerIntakeAuthorized: false,
  };
}

const unreadable = "Expected a bounded regular local JSON file.";

function readInput(path) {
  let fd;
  try {
    requireMatch(typeof path === "string" && path.length > 0, unreadable);
    const before = lstatSync(path, { bigint: true });
    requireMatch(before.isFile() && before.size <= BigInt(maxBytes), unreadable);
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const info = fstatSync(fd, { bigint: true });
    requireMatch(info.isFile() && info.size <= BigInt(maxBytes)
      && info.dev === before.dev && info.ino === before.ino, unreadable);
    const buffer = Buffer.alloc(maxBytes + 1);
    let length = 0;
    for (let read; length < buffer.length && (read = readSync(fd, buffer, length, buffer.length - length, null)) > 0;) {
      length += read;
    }
    requireMatch(length <= maxBytes, unreadable);
    return buffer.subarray(0, length);
  } catch {
    throw new Error(unreadable);
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* the read result is already decided */ }
    }
  }
}

const pinned = [
  ["receipt", "Qualification receipt digest differs from the independent review."],
  ["bindings", "Staging binding digest differs from the independent review."],
  ["taskDefinition", "ECS task-definition response digest differs from the independent capture record."],
  ["tasks", "ECS task response digest differs from the independent capture record."],
  ["interfaces", "EC2 network interface response digest differs from the independent capture record."],
];

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const args = process.argv.slice(2);
    const [receiptPath, receiptPin, bindingsPath, bindingsPin, approvedTaskDefinitionArn, taskDefinitionPath,
      taskDefinitionPin, approvedTaskArn, tasksPath, tasksPin, interfacesPath, interfacesPin] = args;
    const paths = [receiptPath, bindingsPath, taskDefinitionPath, tasksPath, interfacesPath];
    const pins = [receiptPin, bindingsPin, taskDefinitionPin, tasksPin, interfacesPin];
    requireMatch(args.length === 12 && pins.every(pin => /^[a-f0-9]{64}(?![\s\S])/.test(pin)),
      "Pass the five pinned review inputs and the two approved ARNs in the documented order.");
    const inputs = paths.map(readInput);
    const digests = inputs.map(sha256);
    for (const [index, [, message]] of pinned.entries()) requireMatch(pins[index] === digests[index], message);
    const [receipt, bindings, taskDefinition, tasks, interfaces] = inputs.map(bytes => JSON.parse(bytes.toString("utf8")));
    const result = verifyRunningTask(receipt, bindings, approvedTaskDefinitionArn, taskDefinition,
      approvedTaskArn, tasks, interfaces);
    const inputSha256 = Object.fromEntries(pinned.map(([name], index) => [name, digests[index]]));
    console.log(JSON.stringify({ ...result, inputSha256 }, null, 2));
  } catch (error) {
    const known = error?.constructor === Error && error.code === undefined;
    const message = error instanceof SyntaxError ? "Expected valid JSON review inputs."
      : known ? error.message : "Running task evidence could not be verified.";
    console.error(`Running task evidence refused: ${message}`);
    process.exitCode = 1;
  }
}
