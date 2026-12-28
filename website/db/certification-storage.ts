export type CertificationApplication = {
  id: string;
  organization: string;
  email: string;
  target: string;
  requestedLevel: string;
  summary: string;
};

export type CertificationStorage = {
  save(application: CertificationApplication): Promise<void>;
};
