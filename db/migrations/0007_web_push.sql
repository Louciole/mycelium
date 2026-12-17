-- Web Push subscriptions of browsers (webpush.py, static/webpush.mjs). Idempotent.
create table if not exists web_push_subscription (
    id bigserial NOT NULL PRIMARY KEY,
    account integer NOT NULL references mycelium_account(id) ON DELETE CASCADE,
    endpoint text NOT NULL UNIQUE,
    p256dh text NOT NULL,
    auth text NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

create index if not exists idx_web_push_subscription_account on web_push_subscription(account);
