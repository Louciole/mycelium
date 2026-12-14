-- Several server processes (Vesta 1.4): call state in the DB, the mail verification codes'
-- throttle in the DB, Vesta's jobs / bus / instances tables.

ALTER TABLE call_session ADD COLUMN IF NOT EXISTS clients jsonb NOT NULL DEFAULT '{}';
ALTER TABLE call_session ADD COLUMN IF NOT EXISTS voice_states jsonb NOT NULL DEFAULT '{}';
ALTER TABLE call_session ADD COLUMN IF NOT EXISTS missing_since jsonb NOT NULL DEFAULT '{}';
ALTER TABLE call_session ADD COLUMN IF NOT EXISTS stuck_reports jsonb NOT NULL DEFAULT '{}';
-- One active call per conversation (callManager.create_call: ON CONFLICT), as for vocal channels.
-- Duplicates a single process could leave: the newest one stays active.
UPDATE call_session SET active = false WHERE active AND conversation_id IS NOT NULL AND id NOT IN (
    SELECT max(id) FROM call_session WHERE active AND conversation_id IS NOT NULL GROUP BY conversation_id);
create unique index if not exists idx_call_session_active_conversation on call_session(conversation_id) where active and conversation_id is not null;

-- Verification codes sent to a sending address (routes/mail.py): a minute between two, a daily
-- cap. Keyed by server and address, not by mail_identity row: a delete then re-add is not a new
-- allowance. In the DB: every server process counts them.
create table if not exists mail_code_sent (
    server_id integer NOT NULL,
    address text NOT NULL,
    sent_at timestamptz NOT NULL DEFAULT now()
);
create index if not exists idx_mail_code_sent on mail_code_sent (server_id, address, sent_at);
-- Vesta: jobs for the worker process (vesta/jobs.py)
create table if not exists vesta_job (
    id bigserial NOT NULL PRIMARY KEY,
    kind text NOT NULL,
    payload jsonb,
    account integer,
    run_at timestamptz NOT NULL DEFAULT now(),
    status text NOT NULL DEFAULT 'queued',
    attempts integer NOT NULL DEFAULT 0,
    locked_by text,
    locked_at timestamptz,
    result jsonb,
    last_error text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
create index if not exists idx_vesta_job_queued on vesta_job (id) where status = 'queued';
-- per account order (vesta/jobs.py _claim) and unique enqueues
create index if not exists idx_vesta_job_pending on vesta_job (kind, account, id) where status in ('queued', 'running');
-- lookups by kind and status (routes/mail.py: a user's running checks)
create index if not exists idx_vesta_job_kind on vesta_job (kind, status);
-- driveManager._finalize_state: an upload's finalize job, by its token
create index if not exists idx_vesta_job_drive_token on vesta_job ((payload->>'token')) where kind = 'drive.finalize';

-- Vesta: bus messages too large for a NOTIFY payload (vesta/bus.py)
create unlogged table if not exists vesta_bus_spill (
    id bigserial NOT NULL PRIMARY KEY,
    payload text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);

-- Vesta: live processes (web instances by HTTP port, workers), for the cleanup of a dead one's clients
create unlogged table if not exists vesta_instance (
    id text NOT NULL PRIMARY KEY,
    role text NOT NULL,
    release text,
    pid integer,
    last_seen timestamptz NOT NULL DEFAULT now()
);

-- Vesta: deployment state (key 'release': the current release, set by vesta deploy)
create table if not exists vesta_meta (
    key text NOT NULL PRIMARY KEY,
    value text
);
