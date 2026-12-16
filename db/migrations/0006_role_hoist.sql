-- Roles shown separately in the member list (routes/roles.py, static/member-list.mjs). Idempotent.
ALTER TABLE role ADD COLUMN IF NOT EXISTS hoist boolean NOT NULL DEFAULT false;
