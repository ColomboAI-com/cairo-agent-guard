# Cairo Agent Guard PostgreSQL certification intake

The Node build can use an approved private PostgreSQL instance, including Amazon RDS. Use the approved database endpoint and CA bundle. Apply [the schema migration](0001_certification_applications.sql) once with the migration owner before enabling intake.

The runtime writer needs schema usage and column-level insert access. Provision the login through the approved identity and secret process, then grant:

```sql
GRANT USAGE ON SCHEMA cairo_certification TO cairo_certification_writer;
GRANT INSERT (id, organization, email, target, requested_level, summary)
  ON cairo_certification.certification_applications TO cairo_certification_writer;
```

Keep review and retention under a separately authorized role. Store the writer credential in the approved secret store. Supply these settings only to the Node runtime:

| Variable | Value |
| --- | --- |
| `CAIRO_CERTIFICATION_POSTGRES_ENABLED` | `true` after staging qualification |
| `CAIRO_CERTIFICATION_DB_HOST` | Database endpoint matching its TLS certificate |
| `CAIRO_CERTIFICATION_DB_PORT` | TCP port, default `5432` |
| `CAIRO_CERTIFICATION_DB_NAME` | Approved database name |
| `CAIRO_CERTIFICATION_DB_USER` | Dedicated writer login |
| `CAIRO_CERTIFICATION_DB_PASSWORD` | Injected writer password |
| `CAIRO_CERTIFICATION_DB_CA_FILE` | Path to the mounted database CA bundle |
| `CAIRO_CERTIFICATION_DB_CA_PEM` | Alternative to the file. Inject the approved CA bundle as PEM |

Supply exactly one CA source. Restart the service when rotating its credential or CA bundle. Node verifies the certificate chain and endpoint name. The Worker build uses its existing D1 binding. Deploy the website only after confirming private networking, database TLS enforcement, tested recovery, a named intake and retention operator, and an approved production hostname.
