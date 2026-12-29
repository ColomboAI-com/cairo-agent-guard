# Cairo Agent Guard Node container

The container listens on port 3000 and serves the product at `/AgentGuard`. It runs as UID and GID 65532 with a read-only root in the qualification fixture. The runtime starts through Vinext's Node server.

The runtime uses a pinned Node binary and Ubuntu 22.04 package slices. The build
checks the security fix floors for glibc, libgcc and libstdc++. The image retains
the Chisel package inventory at `/var/lib/chisel/manifest.wall`. Include that
inventory when assessing operating-system vulnerabilities, since a scanner that
only looks for a dpkg database can miss the sliced packages.

Build from this directory with `docker build --platform linux/amd64 -t cairo-agent-guard:qualification .`. To browse the fixture, run `docker run --rm --read-only --cap-drop ALL --security-opt no-new-privileges --tmpfs /tmp -p 127.0.0.1:3000:3000 cairo-agent-guard:qualification` and open `http://127.0.0.1:3000/AgentGuard`.

The qualification workflow runs the packaged application against disposable PostgreSQL. Its retained archive and receipt identify the exact OCI manifest and repository tree tested.

For the production ingress check, run `node scripts/check-launch-page.mjs --verify-assets https://cairo.sh/AgentGuard` from `website`. For the dev route, use `https://dev.cairo.sh/AgentGuard`. The check verifies the launch page and its same-origin packaged styles and scripts, including direct responses and their content types. Run it after the ingress owner publishes the approved revision and before any customer intake verification.

The PostgreSQL qualification also rehearses logical recovery. It stops the source application, exports only the synthetic certification rows, initializes the reviewed schema in a separate PostgreSQL instance, and restores the data in one transaction. It compares every original column, verifies intake stays off when the flag is absent, rejects the previous writer password, and exercises the new insert-only writer over verified TLS.

To check compatibility with a previous retained runtime, load both verified Linux AMD64 images and run from this directory:

```powershell
node scripts/check-certification-postgres.mjs --image <candidate-digest> --rollback-image <previous-digest>
```

The local test uses the same schema for both runtimes. Check schema compatibility against the previous revision before selecting a rollback image. For the AWS staging exercise, the operator still needs to verify the retained ECS task revision with its Secrets Manager bindings and CA, the RDS recovery point on a separate instance, and the writer drain and reconciliation procedure before reopening intake.

Before an AWS deployment, obtain the approved hostname and ingress binding, private database, and accountable deployment and retention operators. Configure [PostgreSQL certification intake](postgres/README.md) with the authorized writer credential and CA file. Use `/AgentGuard` for the page health check. Verify an approved synthetic submission, database evidence and rollback in staging before enabling public intake.
