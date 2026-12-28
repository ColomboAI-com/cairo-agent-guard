BEGIN;

CREATE SCHEMA cairo_certification;

CREATE TABLE cairo_certification.certification_applications (
  id text PRIMARY KEY,
  organization text NOT NULL,
  email text NOT NULL,
  target text NOT NULL,
  requested_level text NOT NULL,
  summary text NOT NULL,
  status text NOT NULL DEFAULT 'received',
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
);

COMMIT;
