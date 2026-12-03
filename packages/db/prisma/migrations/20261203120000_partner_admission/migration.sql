CREATE TABLE partner_admission_settings (
  singleton_id integer PRIMARY KEY CHECK (singleton_id = 1),
  version integer NOT NULL CHECK (version > 0),
  mode text NOT NULL CHECK (mode IN ('OPEN', 'APPLICATION', 'INVITE')),
  seller_contact varchar(240) NOT NULL,
  notes varchar(4000) NOT NULL,
  updated_by uuid NOT NULL REFERENCES users(id),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE partner_applications (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id),
  message varchar(500) NOT NULL,
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'APPROVED', 'DECLINED')),
  submitted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  decided_by uuid REFERENCES users(id),
  decided_at timestamptz,
  CHECK ((status = 'PENDING' AND decided_at IS NULL AND decided_by IS NULL)
      OR (status <> 'PENDING' AND decided_at IS NOT NULL AND decided_by IS NOT NULL))
);

CREATE UNIQUE INDEX partner_applications_active_user ON partner_applications(user_id)
  WHERE status IN ('PENDING', 'APPROVED');
CREATE INDEX partner_applications_user_submitted_idx ON partner_applications(user_id, submitted_at DESC);

CREATE TABLE partner_invites (
  id uuid PRIMARY KEY,
  token_hash char(64) NOT NULL UNIQUE,
  telegram_user_id bigint NOT NULL CHECK (telegram_user_id > 0),
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  used_by uuid REFERENCES partners(id),
  used_at timestamptz,
  CHECK ((used_by IS NULL) = (used_at IS NULL)),
  CHECK (revoked_at IS NULL OR used_at IS NULL)
);

CREATE TABLE partner_guide_acceptances (
  partner_id uuid NOT NULL REFERENCES partners(id),
  guide_version char(64) NOT NULL,
  guide jsonb NOT NULL,
  accepted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (partner_id, guide_version)
);
