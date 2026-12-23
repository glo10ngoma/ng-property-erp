BEGIN;

-- Tables déjà présentes en production (créées hors dépôt) : IF NOT EXISTS pour les environnements neufs.
CREATE TABLE IF NOT EXISTS btp_dqe_lines (
  id BIGSERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  project_id BIGINT NOT NULL REFERENCES btp_projects(id),
  phase_id BIGINT REFERENCES btp_phases(id),
  item_code VARCHAR(60) NOT NULL,
  designation TEXT NOT NULL,
  unit VARCHAR(30) NOT NULL,
  quantity NUMERIC NOT NULL CHECK (quantity > 0),
  unit_price NUMERIC NOT NULL CHECK (unit_price >= 0),
  currency VARCHAR(3) NOT NULL CHECK (currency IN ('USD','CDF')),
  created_by INTEGER REFERENCES app_users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ,
  UNIQUE (organization_id, project_id, item_code)
);
CREATE TABLE IF NOT EXISTS btp_schedule_tasks (
  id BIGSERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  project_id BIGINT NOT NULL REFERENCES btp_projects(id),
  phase_id BIGINT REFERENCES btp_phases(id),
  task_code VARCHAR(60) NOT NULL,
  title VARCHAR(220) NOT NULL,
  assignee VARCHAR(180),
  start_date DATE NOT NULL,
  end_date DATE NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'NOT_STARTED' CHECK (status IN ('NOT_STARTED','IN_PROGRESS','BLOCKED','COMPLETED')),
  progress_percent NUMERIC NOT NULL DEFAULT 0 CHECK (progress_percent BETWEEN 0 AND 100),
  predecessor_id BIGINT REFERENCES btp_schedule_tasks(id),
  created_by INTEGER REFERENCES app_users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ,
  CHECK (end_date >= start_date),
  UNIQUE (organization_id, project_id, task_code)
);

CREATE TABLE IF NOT EXISTS btp_suppliers (
  id BIGSERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  name VARCHAR(180) NOT NULL,
  contact_name VARCHAR(180),
  phone VARCHAR(60),
  email VARCHAR(180),
  address TEXT,
  notes TEXT,
  status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','INACTIVE')),
  created_by INTEGER REFERENCES app_users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS btp_suppliers_org_name_uidx
  ON btp_suppliers (organization_id, LOWER(TRIM(name))) WHERE deleted_at IS NULL;

ALTER TABLE btp_purchases ADD COLUMN IF NOT EXISTS supplier_id BIGINT REFERENCES btp_suppliers(id);
ALTER TABLE btp_purchases ADD COLUMN IF NOT EXISTS approved_by INTEGER REFERENCES app_users(id);
ALTER TABLE btp_purchases ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ;
ALTER TABLE btp_purchases ADD COLUMN IF NOT EXISTS received_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS btp_purchase_items (
  id BIGSERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  purchase_id BIGINT NOT NULL REFERENCES btp_purchases(id),
  material_name VARCHAR(180) NOT NULL,
  unit VARCHAR(30) NOT NULL,
  quantity NUMERIC(18,3) NOT NULL CHECK (quantity > 0),
  unit_price NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (unit_price >= 0),
  received_quantity NUMERIC(18,3) NOT NULL DEFAULT 0 CHECK (received_quantity >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ,
  CHECK (received_quantity <= quantity)
);
CREATE INDEX IF NOT EXISTS btp_purchase_items_purchase_idx ON btp_purchase_items (organization_id, purchase_id) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS btp_schedule_tasks_project_idx ON btp_schedule_tasks (organization_id, project_id) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS btp_dqe_lines_project_idx ON btp_dqe_lines (organization_id, project_id) WHERE deleted_at IS NULL;

COMMIT;
