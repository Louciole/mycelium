-- GIF library (routes/gifs.py), for databases created before it. Idempotent.

-- GIF library (routes/gifs.py): public GIFs any member can send; the uploader's quota pays for each file.
create table if not exists gif (
    id bigserial NOT NULL PRIMARY KEY,
    owner integer NOT NULL references mycelium_account(id) ON DELETE CASCADE,
    file text NOT NULL UNIQUE,
    name varchar(80) NOT NULL,
    tags text[] NOT NULL DEFAULT '{}',
    size integer NOT NULL,
    width integer NOT NULL DEFAULT 0,
    height integer NOT NULL DEFAULT 0,
    removed boolean NOT NULL DEFAULT false,
    moderated boolean NOT NULL DEFAULT false,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
create index if not exists idx_gif_owner on gif(owner);
create index if not exists idx_gif_visible on gif(id) where not removed;
create table if not exists gif_report (
    gif bigint NOT NULL references gif(id) ON DELETE CASCADE,
    reporter integer NOT NULL references mycelium_account(id) ON DELETE CASCADE,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (gif, reporter)
);
