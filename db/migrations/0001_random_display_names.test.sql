-- before
INSERT INTO mycelium_account (id, username) VALUES (-900001, '#-900001'), (-900002, '#-900002');
INSERT INTO mycelium_account (id, username, display) VALUES (-900003, '#-900003', 'Lou'),
                                                            (-900004, '#-900004', 'Disclone User');
-- after
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM mycelium_account WHERE id IN (-900001, -900002, -900004)
               AND (display IN ('Mycelium User', 'Disclone User') OR display !~ '^[A-Z][a-z]+ [A-Z][a-z]+$')) THEN
        RAISE EXCEPTION 'default display names were not replaced';
    END IF;
    IF (SELECT display FROM mycelium_account WHERE id = -900003) <> 'Lou' THEN
        RAISE EXCEPTION 'a chosen display name was overwritten';
    END IF;
END $$;
