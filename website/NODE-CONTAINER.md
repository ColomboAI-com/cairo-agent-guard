# Cairo Agent Guard Node container

The container listens on port 3000 and serves the product at `/AgentGuard`. It runs as UID and GID 65532 with a read-only root in the qualification fixture. The runtime starts through Vinext's Node server.

Build from this directory with `docker build --platform linux/amd64 -t cairo-agent-guard:qualification .`. To browse the fixture, run `docker run --rm --read-only --cap-drop ALL --security-opt no-new-privileges --tmpfs /tmp -p 127.0.0.1:3000:3000 cairo-agent-guard:qualification` and open `http://127.0.0.1:3000/AgentGuard`.

The qualification workflow runs the packaged application against disposable PostgreSQL. Its retained archive and receipt identify the exact OCI manifest and repository tree tested.

Before an AWS deployment, obtain the approved hostname and ingress binding, private database, and accountable deployment and retention operators. Configure [PostgreSQL certification intake](postgres/README.md) with the authorized writer credential and CA file. Use `/AgentGuard` for the page health check. Verify an approved synthetic submission, database evidence and rollback in staging before enabling public intake.
