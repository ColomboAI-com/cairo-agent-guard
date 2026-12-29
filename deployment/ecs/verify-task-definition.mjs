import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { renderStaging } from "./render-staging.mjs";

const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const maxBytes = 1_048_576;

function requireMatch(condition, message) {
  if (!condition) throw new Error(message);
}

function stripEmptyLists(value, fields) {
  for (const field of fields) {
    if (Array.isArray(value[field]) && value[field].length === 0) delete value[field];
  }
}

function normalizeContainer(container) {
  const result = { ...container };
  for (const field of ["environment", "secrets"]) {
    if (Array.isArray(result[field]) && result[field].every(entry => typeof entry?.name === "string")) {
      result[field] = [...result[field]].sort((a, b) => a.name.localeCompare(b.name));
    }
  }
  stripEmptyLists(result, ["mountPoints", "volumesFrom", "systemControls", "environmentFiles",
    "links", "dependsOn", "resourceRequirements", "secrets", "ulimits"]);
  if (result.cpu === 0) delete result.cpu;
  if (result.privileged === false) delete result.privileged;
  if (result.versionConsistency === "enabled") delete result.versionConsistency;
  if (Array.isArray(result.portMappings)) {
    result.portMappings = result.portMappings.map(port => {
      const { hostPort, ...mapping } = port;
      return hostPort === mapping.containerPort ? mapping : port;
    });
  }
  return result;
}

export function verifyTaskDefinition(receipt, bindings, approvedArn, response) {
  const plan = renderStaging(receipt, bindings);
  const expected = plan.taskDefinition;
  const prefix = `arn:aws:ecs:${bindings.region}:${bindings.account}:task-definition/${expected.family}:`;
  requireMatch(typeof approvedArn === "string" && approvedArn.startsWith(prefix)
    && /^[1-9][0-9]*$/.test(approvedArn.slice(prefix.length)),
  "Pass the approved full task-definition ARN with a numeric revision.");
  const { taskDefinitionArn, status, revision, registeredAt, registeredBy, requiresAttributes, compatibilities, ...actual }
    = response?.taskDefinition ?? {};
  requireMatch(status === "ACTIVE" && taskDefinitionArn === approvedArn && Number.isSafeInteger(revision)
    && String(revision) === approvedArn.slice(prefix.length),
  "ECS did not report the approved active task revision.");
  stripEmptyLists(actual, ["volumes", "placementConstraints", "inferenceAccelerators"]);
  if (actual.enableFaultInjection === false) delete actual.enableFaultInjection;
  const { containerDefinitions, ...task } = actual;
  const { containerDefinitions: expectedContainers, ...expectedTask } = expected;
  requireMatch(isDeepStrictEqual(task, expectedTask), "Registered task settings differ from the reviewed plan.");
  requireMatch(Array.isArray(containerDefinitions) && containerDefinitions.length === 1
    && isDeepStrictEqual(normalizeContainer(containerDefinitions[0]), normalizeContainer(expectedContainers[0])),
  "Registered container settings differ from the reviewed plan.");
  return {
    purpose: "read-only-staging-task-definition-verification",
    taskDefinitionArn,
    qualification: plan.qualification,
    deploymentAuthorized: false,
  };
}

function readInput(path) {
  const info = statSync(path);
  requireMatch(info.isFile() && info.size <= maxBytes, "Expected a bounded local JSON file.");
  const bytes = readFileSync(path);
  requireMatch(bytes.length <= maxBytes, "Review input is too large.");
  return bytes;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const [receiptPath, receiptPin, bindingsPath, bindingsPin, approvedArn, responsePath, responsePin] = process.argv.slice(2);
    requireMatch(process.argv.length === 9 && [receiptPin, bindingsPin, responsePin].every(pin => /^[a-f0-9]{64}(?![\s\S])/.test(pin)),
      "Pass the qualification receipt, staging bindings, approved ARN and ECS response with independent file digests.");
    const inputs = [receiptPath, bindingsPath, responsePath].map(readInput);
    const [receiptSha256, bindingsSha256, observedSha256] = inputs.map(sha256);
    requireMatch(receiptPin === receiptSha256, "Qualification receipt digest differs from the independent review.");
    requireMatch(bindingsPin === bindingsSha256, "Staging binding digest differs from the independent review.");
    requireMatch(responsePin === observedSha256, "ECS response digest differs from the independent capture record.");
    const [receipt, bindings, response] = inputs.map(bytes => JSON.parse(bytes.toString("utf8")));
    const result = verifyTaskDefinition(receipt, bindings, approvedArn, response);
    console.log(JSON.stringify({ ...result, receiptSha256, bindingsSha256, responseSha256: observedSha256 }, null, 2));
  } catch (error) {
    console.error(error instanceof SyntaxError ? "Expected valid JSON review inputs." : error.message);
    process.exitCode = 1;
  }
}
