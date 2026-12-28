import { AgentGuardSite } from "./site-client";
import { hasCertificationStorage } from "../db";

export default function Home() {
  return <AgentGuardSite certificationIntakeAvailable={hasCertificationStorage()} />;
}
