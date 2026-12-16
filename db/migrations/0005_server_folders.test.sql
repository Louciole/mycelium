-- before
INSERT INTO server (id, name, owner) VALUES (-900501, 'a', -900501), (-900502, 'b', -900501),
                                            (-900503, 'c', -900501), (-900504, 'd', -900501);
INSERT INTO accessServer (account, server) VALUES (-900501, -900503), (-900501, -900501), (-900501, -900502);
-- after
DO $$
DECLARE
    fid bigint;
BEGIN
    IF (SELECT array_agg(server ORDER BY place) FROM accessServer WHERE account = -900501)
        <> ARRAY[-900503, -900502, -900501] THEN
        RAISE EXCEPTION 'the rail order is not the order shown before (server id)';
    END IF;
    INSERT INTO accessServer (account, server) VALUES (-900501, -900504);
    IF (SELECT server FROM accessServer WHERE account = -900501 ORDER BY place LIMIT 1) <> -900504 THEN
        RAISE EXCEPTION 'a joined server does not go first';
    END IF;
    INSERT INTO server_folder (account, place) VALUES (-900501, 10) RETURNING id INTO fid;
    UPDATE accessServer SET folder = fid WHERE account = -900501 AND server IN (-900501, -900502);
    DELETE FROM accessServer WHERE account = -900501 AND server = -900501;
    IF EXISTS (SELECT 1 FROM server_folder WHERE id = fid)
       OR (SELECT place FROM accessServer WHERE account = -900501 AND server = -900502) <> 10
       OR (SELECT folder FROM accessServer WHERE account = -900501 AND server = -900502) IS NOT NULL THEN
        RAISE EXCEPTION 'a folder left with one server is not dissolved into its place';
    END IF;
END $$;
