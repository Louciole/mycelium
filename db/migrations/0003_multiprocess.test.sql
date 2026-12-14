-- before
INSERT INTO call_session (id, conversation_id, participants, active) VALUES (-900301, NULL, '[1, 2]', true);
INSERT INTO call_session (id, conversation_id, participants, active) VALUES (-900302, -900301, '[1]', true),
                                                                          (-900303, -900301, '[2]', true);
-- after
DO $$
BEGIN
    IF (SELECT clients::text || voice_states::text || missing_since::text || stuck_reports::text
        FROM call_session WHERE id = -900301) <> '{}{}{}{}' THEN
        RAISE EXCEPTION 'an existing call did not get empty states';
    END IF;
    IF (SELECT array_agg(id ORDER BY id) FROM call_session WHERE conversation_id = -900301 AND active) <> ARRAY[-900302::bigint] THEN
        RAISE EXCEPTION 'two active calls of one conversation: the newest should stay active (largest id)';
    END IF;
    INSERT INTO vesta_job (kind, payload) VALUES ('test', '{}');
    IF NOT EXISTS (SELECT 1 FROM vesta_job WHERE kind = 'test' AND status = 'queued' AND attempts = 0) THEN
        RAISE EXCEPTION 'vesta_job defaults are wrong';
    END IF;
    INSERT INTO mail_code_sent (server_id, address) VALUES (-900301, 'a@b.c');
    IF NOT EXISTS (SELECT 1 FROM mail_code_sent WHERE server_id = -900301 AND sent_at > now() - interval '1 minute') THEN
        RAISE EXCEPTION 'mail_code_sent defaults are wrong';
    END IF;
END $$;
