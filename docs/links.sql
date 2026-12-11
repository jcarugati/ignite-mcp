-- Run once in a dedicated Neon database on the primary branch.
CREATE TABLE ignite_forms (
  digest text PRIMARY KEY,
  request jsonb NOT NULL,
  expires_at timestamptz NOT NULL DEFAULT now() + interval '5 minutes'
);
CREATE INDEX ON ignite_forms (expires_at);

CREATE TABLE ignite_attempts (
  digest text PRIMARY KEY,
  attempts integer NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE INDEX ON ignite_attempts (expires_at);

CREATE TABLE ignite_links (
  account text NOT NULL,
  client_id text NOT NULL,
  redirect_uri text NOT NULL,
  digest text UNIQUE NOT NULL,
  session_box text NOT NULL,
  active boolean NOT NULL DEFAULT false,
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (account, client_id)
);
CREATE INDEX ON ignite_links (expires_at);
