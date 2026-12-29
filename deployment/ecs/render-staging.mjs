import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const manifestPattern = /^sha256:[a-f0-9]{64}$/;
const regionPattern = /^[a-z]{2}-[a-z]+-[0-9]+$/;
const commitPattern = /^[a-f0-9]{40}$/;
const family = "cairo-agent-guard-staging";
const securityGroupPattern = /^sg-(?:[a-f0-9]{8}|[a-f0-9]{17})$/;

function requireMatch(value, pattern, label) {
  if (typeof value !== "string" || !pattern.test(value)) throw new Error(`Invalid ${label}.`);
  return value;
}

function object(value, allowed, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)
      || Object.keys(value).some(key => !allowed.includes(key))) throw new Error(`Invalid ${label} fields.`);
  return value;
}

function placement(values, pattern, maximum, label) {
  if (!Array.isArray(values) || values.length < 1 || values.length > maximum
      || new Set(values).size !== values.length) throw new Error(`Invalid ${label} list.`);
  return values.map(value => requireMatch(value, pattern, label));
}

export function renderStaging(receipt, bindings) {
  if (receipt?.platform !== "linux/amd64") throw new Error("Expected a Linux AMD64 qualification receipt.");
  const digest = requireMatch(receipt.platformManifestDigest, manifestPattern, "qualification manifest");
  const sourceCommit = requireMatch(receipt.sourceCommit, commitPattern, "qualification source commit");
  const websiteTree = requireMatch(receipt.websiteTree, commitPattern, "qualification website tree");
  const archiveSha256 = requireMatch(receipt.archiveSha256, /^[a-f0-9]{64}$/, "qualification archive checksum");

  const { account, region, clusterArn, executionRoleArn, logGroup, image, subnets, securityGroups, ingressSourceSecurityGroups = [], database } = object(
    bindings,
    ["account", "region", "clusterArn", "executionRoleArn", "logGroup", "image", "subnets", "securityGroups", "ingressSourceSecurityGroups", "database"],
    "staging binding",
  );
  requireMatch(account, /^\d{12}$/, "AWS account");
  requireMatch(region, regionPattern, "AWS region");
  requireMatch(clusterArn, new RegExp(`^arn:aws:ecs:${region}:${account}:cluster/[A-Za-z0-9_-]+$`), "ECS cluster ARN");
  requireMatch(executionRoleArn, new RegExp(`^arn:aws:iam::${account}:role/[A-Za-z0-9_+=,.@/-]+$`), "ECS execution role ARN");
  requireMatch(logGroup, /^\/ecs\/[A-Za-z0-9/_-]+$/, "existing CloudWatch log group");
  const registry = `${account}.dkr.ecr.${region}.amazonaws.com/`;
  if (typeof image !== "string" || !image.startsWith(registry) || !image.endsWith("@" + digest)) {
    throw new Error("Expected the exact qualified digest in the approved account and regional ECR registry.");
  }
  requireMatch(image.slice(registry.length, -(digest.length + 1)),
    /^[a-z0-9]+(?:[._/-][a-z0-9]+)*$/, "ECR repository");

  const privatePlacement = {
    subnets: placement(subnets, /^subnet-(?:[a-f0-9]{8}|[a-f0-9]{17})$/, 16, "subnet"),
    securityGroups: placement(securityGroups, securityGroupPattern, 5, "security group"),
    assignPublicIp: "DISABLED",
  };
  if (!Array.isArray(ingressSourceSecurityGroups)
    || new Set(ingressSourceSecurityGroups).size !== ingressSourceSecurityGroups.length) {
    throw new Error("Invalid staging ingress source security group list.");
  }
  for (const peer of ingressSourceSecurityGroups) {
    requireMatch(peer, securityGroupPattern, "staging ingress source security group");
    if (privatePlacement.securityGroups.includes(peer)) {
      throw new Error("Use dedicated source groups distinct from the task security groups.");
    }
  }
  const environment = [{ name: "CAIRO_CERTIFICATION_POSTGRES_ENABLED", value: database ? "true" : "false" }];
  const container = {
    name: "cairo-agent-guard",
    image,
    essential: true,
    user: "65532:65532",
    readonlyRootFilesystem: true,
    linuxParameters: { capabilities: { drop: ["ALL"] } },
    portMappings: [{ containerPort: 3000, protocol: "tcp" }],
    healthCheck: {
      command: [
        "CMD", "/nodejs/bin/node", "/app/scripts/check-launch-page.mjs", "http://127.0.0.1:3000/AgentGuard",
      ],
      interval: 30,
      timeout: 5,
      retries: 3,
      startPeriod: 20,
    },
    environment,
    logConfiguration: {
      logDriver: "awslogs",
      options: { "awslogs-group": logGroup, "awslogs-region": region, "awslogs-stream-prefix": "cairo-staging" },
    },
  };

  if (database !== undefined) {
    const { host, name, user, passwordSecretArn, caPemSecretArn, securityGroups: databaseGroups,
      maintenanceSourceSecurityGroups: maintenanceGroups } = object(database,
      ["host", "name", "user", "passwordSecretArn", "caPemSecretArn", "securityGroups", "maintenanceSourceSecurityGroups"],
      "staging database");
    if (databaseGroups !== undefined && placement(databaseGroups, securityGroupPattern, Infinity, "database security group")
      .some(group => privatePlacement.securityGroups.includes(group) || ingressSourceSecurityGroups.includes(group))) {
      throw new Error("Database security groups must be distinct from the task and staging ingress groups.");
    }
    if (maintenanceGroups !== undefined && placement(maintenanceGroups, securityGroupPattern, Infinity,
      "database maintenance source security group").some(group => privatePlacement.securityGroups.includes(group)
        || ingressSourceSecurityGroups.includes(group) || (databaseGroups ?? []).includes(group))) {
      throw new Error("Database maintenance source groups must be distinct from the task, staging ingress and database groups.");
    }
    if (typeof host !== "string" || !host.endsWith(`.${region}.rds.amazonaws.com`)
        || !/^[a-z0-9]+(?:[.-][a-z0-9]+)+$/.test(host)) throw new Error("Invalid regional RDS endpoint.");
    requireMatch(name, /^[A-Za-z_][A-Za-z0-9_]{0,62}$/, "database name");
    requireMatch(user, /^[A-Za-z_][A-Za-z0-9_]{0,62}$/, "database login");
    const secret = new RegExp(`^arn:aws:secretsmanager:${region}:${account}:secret:[A-Za-z0-9/_+=.@-]+-[A-Za-z0-9]{6}$`);
    requireMatch(passwordSecretArn, secret, "writer password secret ARN");
    requireMatch(caPemSecretArn, secret, "database CA bundle secret ARN");
    if (passwordSecretArn === caPemSecretArn) throw new Error("Expected separate CA bundle and password references.");
    environment.push(
      { name: "CAIRO_CERTIFICATION_DB_HOST", value: host },
      { name: "CAIRO_CERTIFICATION_DB_NAME", value: name },
      { name: "CAIRO_CERTIFICATION_DB_USER", value: user },
    );
    container.secrets = [
      { name: "CAIRO_CERTIFICATION_DB_PASSWORD", valueFrom: passwordSecretArn },
      { name: "CAIRO_CERTIFICATION_DB_CA_PEM", valueFrom: caPemSecretArn },
    ];
  }

  return {
    purpose: "review-only-staging",
    region,
    qualification: { sourceCommit, websiteTree, platformManifestDigest: digest, archiveSha256 },
    taskDefinition: {
      family,
      requiresCompatibilities: ["FARGATE"],
      networkMode: "awsvpc",
      runtimePlatform: { operatingSystemFamily: "LINUX", cpuArchitecture: "X86_64" },
      cpu: "256",
      memory: "512",
      executionRoleArn,
      containerDefinitions: [container],
    },
    placementReview: {
      cluster: clusterArn,
      launchType: "FARGATE",
      platformVersion: "1.4.0",
      count: 1,
      networkConfiguration: { awsvpcConfiguration: privatePlacement },
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    if (process.argv.length !== 4) throw new Error("Pass the reviewed qualification receipt and staging bindings.");
    const [receipt, bindings] = process.argv.slice(2).map(file => JSON.parse(readFileSync(file, "utf8")));
    console.log(JSON.stringify(renderStaging(receipt, bindings), null, 2));
  } catch (error) {
    const message = error instanceof SyntaxError ? "Expected valid JSON review inputs." : error.message;
    console.error(`Staging plan refused: ${message}`);
    process.exitCode = 1;
  }
}
