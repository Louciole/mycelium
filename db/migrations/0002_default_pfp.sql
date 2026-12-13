-- Accounts without a profile picture get one of the 8 default ones, at random
-- (static/images/default-pfp/1.png … 8.png, see default_profile.py).
-- random() is volatile: drawn again for every row.
UPDATE mycelium_account
SET pfp = '/static/images/default-pfp/' || (1 + floor(random() * 8))::int || '.png'
WHERE pfp IS NULL OR pfp IN ('', 'null', 'undefined');
