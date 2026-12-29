# Cairo Agent Guard private ECS staging review

Use the independently verified [Node container qualification receipt](../../website/NODE-CONTAINER.md) and a reviewed set of AWS bindings. The renderer runs offline and writes review JSON. Its placement output omits the registered task revision, so it cannot be submitted as a launch request.

```powershell
node deployment/ecs/render-staging.mjs qualification-receipt.json staging-bindings.json > staging-review.json
```

Provide the following fields in the binding file:

| Field | Required value |
| --- | --- |
| `account`, `region` | Approved AWS account and region |
| `image` | Regional ECR URI pinned to the exact qualified platform manifest digest |
| `clusterArn` | Existing approved staging ECS cluster |
| `executionRoleArn` | Reviewed ECS agent role for the exact image pull, log stream and specified secrets |
| `logGroup` | Existing approved `/ecs/` CloudWatch log group |
| `subnets`, `securityGroups` | Reviewed private VPC subnet and task security group IDs |
| `ingressSourceSecurityGroups` | Optional approved source security group IDs in the same account and VPC. Omit this or use an empty array for a task with no inbound rules. Use IDs distinct from the task groups. |

Omit `database` for a read-only page rehearsal. After approval of private synthetic intake, add a `database` object with `host` (the regional RDS endpoint), `name`, `user`, `passwordSecretArn`, and `caPemSecretArn`. The last two values reference separate whole-string Secrets Manager secrets in the same account and region. The CA secret contains the approved PEM bundle. The application requires an exact TLS hostname match and uses its existing insert-only writer. The container needs no AWS API permissions, so the plan omits the runtime task role. The execution role is for the ECS agent. [ECS secret injection](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/secrets-envvar-secrets-manager.html)

Before authorizing a staging run, verify the ECR-published digest and its security disposition, the live VPC routes and security group rules, the exact execution role and secret permissions, and the named network, database, recovery and intake owners. Keep the task without a public IP, restrict ingress to approved staging clients, and verify the permitted database route and TLS trust. The task health check runs the packaged launch probe against the local product route and checks the response, the Agent Guard title and launch heading, and the production canonical link. Use an image qualification that includes the packaged probe and rerun it if the launch copy or canonical URL changes. Verify synthetic intake and rollback separately when enabled. [ECS task parameters](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/task_definition_parameters.html) · [ECS health checks](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/healthcheck.html)

## Read-only staging observation

After renewing the approved AWS CLI v2 observer profile, use the same approved binding file and independently checked image receipt to read back the resources:

```powershell
node deployment/ecs/observe-staging.mjs mc1-release-infra-observer qualification-receipt.json staging-bindings.json
```

For private intake, append the reviewed RDS PostgreSQL instance identifier and add the independently approved RDS security group IDs as `database.securityGroups` in the same binding file. The supplied host must be that instance's endpoint on port 5432. The observer checks an available, nonpublic PostgreSQL instance with exactly the approved active groups in the task VPC. The task and database groups must be distinct. At least one matched pair must explicitly allow task egress to the database group and database ingress from that task group on TCP 5432. Before any `DescribeSecret` call, the observer also checks every ingress rule on each attached database group. Each rule must be exact TCP 5432 with only security group references to the task groups or to reviewed maintenance groups in the same account and VPC. It rejects CIDR, IPv6, prefix-list, peering, all-protocol, additional-port, unknown-source and malformed rules. To allow a reviewed maintenance client, list its group IDs in the optional `database.maintenanceSourceSecurityGroups`. The observer resolves those IDs with the same `DescribeSecurityGroups` read and requires the same account and VPC. Maintenance groups must be distinct from each other and from the task, staging ingress and database groups. The observer uses only `DescribeSecret` for the two secret references. [RDS group membership](https://docs.aws.amazon.com/AmazonRDS/latest/APIReference/API_VpcSecurityGroupMembership.html)

The resulting timestamped receipt includes both input file hashes, the exact ECR platform manifest digest, the active cluster, the selected subnet route tables and the observed binding identifiers. It checks public IPv4 assignment and direct internet gateway routes for the selected subnets. The task groups must allow only exact TCP port 3000 access from the approved source groups. The observer rejects CIDR, prefix-list, unexpected peer and additional port rules and requires each reviewed source to be present across the task groups. For private intake the receipt includes the matched PostgreSQL group pairs and, separately, the source group IDs actually observed in database ingress, the reviewed maintenance groups and the ingress scope (`all-ingress-rules-on-attached-database-groups`). Review unrelated task egress, source-group membership, maintenance group egress, ACLs, endpoint connectivity, database and DNS paths, secret contents, role permissions, artifact approval and deployment authorization separately. [Security group rule semantics](https://docs.aws.amazon.com/vpc/latest/userguide/security-group-rules.html). Use the approved read-only role and repeat the observation before a staging run. The observer never requests a secret value or modifies a resource. [ECR manifest lookup](https://docs.aws.amazon.com/cli/latest/reference/ecr/batch-get-image.html) · [Secrets Manager metadata](https://docs.aws.amazon.com/cli/latest/reference/secretsmanager/describe-secret.html)

## Verify a registered ECS task revision

Before an authorized staging run, have the scoped observer capture the full `DescribeTaskDefinition` response for the approved staging ARN with its numeric revision. Retain the response, approved image receipt and staging bindings in the restricted evidence record. Obtain the SHA-256 of all three files from the reviewer and use the same inputs as the staging renderer. [ECS DescribeTaskDefinition](https://docs.aws.amazon.com/AmazonECS/latest/APIReference/API_DescribeTaskDefinition.html)

```powershell
node deployment/ecs/verify-task-definition.mjs qualification-receipt.json REVIEWED_RECEIPT_SHA256 staging-bindings.json REVIEWED_BINDINGS_SHA256 APPROVED_TASK_DEFINITION_ARN described-task-definition.json INDEPENDENT_RESPONSE_SHA256
```

The verifier checks the exact active revision, Fargate task settings, execution role, image digest, health command, and the sole hardened container. It includes the input digests in a receipt without printing environment values or secret references. Separately verify the capture came from the approved account and observer, then verify task placement, live connectivity, application behavior and rollback during the authorized staging run.
