-- Server rail order and folders (routes/server_folders.py, static/rail-drag.mjs). Idempotent.
-- Existing rails keep the order they were shown in: by server id.

create table if not exists server_folder (
    id bigserial NOT NULL PRIMARY KEY,
    account integer NOT NULL,
    name varchar(44),
    color varchar(7),
    place float NOT NULL DEFAULT 0,
    open boolean NOT NULL DEFAULT false
);
create index if not exists idx_server_folder_account on server_folder(account);

ALTER TABLE accessServer ADD COLUMN IF NOT EXISTS place float;
ALTER TABLE accessServer ADD COLUMN IF NOT EXISTS folder bigint references server_folder(id) ON DELETE SET NULL;
create index if not exists idx_accessserver_folder on accessServer(folder);

UPDATE accessServer a SET place = n.place
FROM (SELECT id, row_number() OVER (PARTITION BY account ORDER BY server, id) AS place FROM accessServer) n
WHERE a.id = n.id AND a.place IS NULL;

CREATE OR REPLACE FUNCTION rail_place_on_join()
RETURNS TRIGGER AS $$
BEGIN
    IF NEW.place IS NULL THEN
        NEW.place := coalesce((SELECT min(p) FROM (
            SELECT place AS p FROM accessServer WHERE account = NEW.account AND folder IS NULL
            UNION ALL SELECT place FROM server_folder WHERE account = NEW.account) t), 1) - 1;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS rail_place_on_join_trigger ON accessServer;
CREATE TRIGGER rail_place_on_join_trigger
BEFORE INSERT ON accessServer
FOR EACH ROW
EXECUTE FUNCTION rail_place_on_join();

CREATE OR REPLACE FUNCTION rail_dissolve_small_folder()
RETURNS TRIGGER AS $$
DECLARE
    folder_place float;
BEGIN
    IF OLD.folder IS NULL OR (TG_OP = 'UPDATE' AND NEW.folder IS NOT DISTINCT FROM OLD.folder) THEN
        RETURN NULL;
    END IF;
    IF (SELECT count(*) FROM accessServer WHERE folder = OLD.folder) >= 2 THEN
        RETURN NULL;
    END IF;
    SELECT place INTO folder_place FROM server_folder WHERE id = OLD.folder;
    UPDATE accessServer SET folder = NULL, place = folder_place WHERE folder = OLD.folder;
    DELETE FROM server_folder WHERE id = OLD.folder;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS rail_dissolve_small_folder_trigger ON accessServer;
CREATE TRIGGER rail_dissolve_small_folder_trigger
AFTER DELETE OR UPDATE OF folder ON accessServer
FOR EACH ROW
EXECUTE FUNCTION rail_dissolve_small_folder();
