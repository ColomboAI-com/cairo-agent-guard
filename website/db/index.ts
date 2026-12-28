import { env } from "cloudflare:workers";
import { drizzle } from "drizzle-orm/d1";
import type { CertificationStorage } from "./certification-storage";
import { getNodeCertificationStorage } from "./node-certification-disabled";
import { certificationApplications } from "./schema";

export function hasCertificationStorage() {
  return Boolean(env.DB || getNodeCertificationStorage());
}

export function getCertificationStorage(): CertificationStorage | null {
  if (!env.DB) return getNodeCertificationStorage();
  const db = drizzle(env.DB);
  return {
    async save(application) {
      await db.insert(certificationApplications).values(application);
    },
  };
}
