-- before
INSERT INTO mycelium_account (id, username) VALUES (-900101, '#-900101');
INSERT INTO mycelium_account (id, username, pfp) VALUES (-900102, '#-900102', ''),
                                                        (-900103, '#-900103', 'null'),
                                                        (-900104, '#-900104', 'my-upload.png');
-- after
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM mycelium_account WHERE id IN (-900101, -900102, -900103)
               AND (pfp IS NULL OR pfp !~ '^/static/images/default-pfp/[1-8]\.png$')) THEN
        RAISE EXCEPTION 'accounts without a picture did not get a default one';
    END IF;
    IF (SELECT pfp FROM mycelium_account WHERE id = -900104) <> 'my-upload.png' THEN
        RAISE EXCEPTION 'an uploaded picture was overwritten';
    END IF;
END $$;
