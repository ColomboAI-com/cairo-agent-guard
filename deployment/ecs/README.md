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
| `subnets`, `securityGroups` | Reviewed private VPC subnet and security group IDs |

Omit `database` for a read-only page rehearsal. After approval of private synthetic intake, add a `database` object with `host` (the regional RDS endpoint), `name`, `user`, `passwordSecretArn`, and `caPemSecretArn`. The last two values reference separate whole-string Secrets Manager secrets in the same account and region. The CA secret contains the approved PEM bundle. The application requires an exact TLS hostname match and uses its existing insert-only writer. The container needs no AWS API permissions, so the plan omits the runtime task role. The execution role is for the ECS agent. [ECS secret injection](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/secrets-envvar-secrets-manager.html)

Before authorizing a staging run, verify the ECR-published digest and its security disposition, the live VPC routes and security group rules, the exact execution role and secret permissions, and the named network, database, recovery and intake owners. Keep the task without a public IP, restrict ingress to approved staging clients, and verify the permitted database route and TLS trust. The task health check exercises the local product route. Verify synthetic intake and rollback separately when enabled. [ECS task parameters](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/task_definition_parameters.html) · [ECS health checks](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/healthcheck.html)
