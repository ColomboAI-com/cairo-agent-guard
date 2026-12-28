import { readFileSync } from "node:fs";
import { checkServerIdentity } from "node:tls";
import { Pool } from "pg";
import type { CertificationStorage } from "./certification-storage";

function configuration() {
  const { env } = process;
  if (env.CAIRO_CERTIFICATION_POSTGRES_ENABLED !== "true") return null;
  const host = env.CAIRO_CERTIFICATION_DB_HOST?.trim();
  const database = env.CAIRO_CERTIFICATION_DB_NAME?.trim();
  const user = env.CAIRO_CERTIFICATION_DB_USER?.trim();
  const password = env.CAIRO_CERTIFICATION_DB_PASSWORD;
  const caFile = env.CAIRO_CERTIFICATION_DB_CA_FILE?.trim();
  const caPem = env.CAIRO_CERTIFICATION_DB_CA_PEM?.trim();
  const port = Number(env.CAIRO_CERTIFICATION_DB_PORT ?? "5432");
  if (!host || !/^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(host) || !database || !user || !password
      || Boolean(caFile) === Boolean(caPem)
      || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host, port, database, user, password, caFile, caPem };
}

let pool: Pool | undefined;

export function getNodeCertificationStorage(): CertificationStorage | null {
  const config = configuration();
  if (!config) return null;
  return {
    async save(application) {
      if (!pool) {
        const { caFile, caPem, ...connection } = config;
        pool = new Pool({
          ...connection,
          ssl: {
            ca: caFile ? readFileSync(caFile, "utf8") : caPem,
            rejectUnauthorized: true,
            minVersion: "TLSv1.2",
            checkServerIdentity: (_server, certificate) => checkServerIdentity(connection.host, certificate),
          },
          max: 4,
          application_name: "cairo-certification",
          connectionTimeoutMillis: 5000,
          statement_timeout: 5000,
        });
        pool.on("error", () => console.error("An idle certification database connection failed."));
      }
      const { id, organization, email, target, requestedLevel, summary } = application;
      const result = await pool.query(
        `INSERT INTO cairo_certification.certification_applications
         (id, organization, email, target, requested_level, summary)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [id, organization, email, target, requestedLevel, summary],
      );
      if (result.rowCount !== 1) throw new Error("Certification application was not inserted.");
    },
  };
}
