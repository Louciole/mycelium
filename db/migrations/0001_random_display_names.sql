-- Accounts still named after an old shared default ("Mycelium User", and the older
-- "Disclone User") get a random "Adjective Mushroom" name.
-- The lists mirror default_profile.py (tests/backend/test_default_profile.py checks they match).
-- random() is volatile: drawn again for every row.
UPDATE mycelium_account
SET display = (ARRAY['Curious', 'Sleepy', 'Brave', 'Cheerful', 'Gentle', 'Mighty',
                     'Dreamy', 'Sneaky', 'Jolly', 'Cosmic', 'Fuzzy', 'Witty'])[1 + floor(random() * 12)::int]
              || ' ' ||
              (ARRAY['Morel', 'Chanterelle', 'Porcini', 'Shiitake', 'Truffle', 'Enoki',
                     'Puffball', 'Oyster', 'Maitake', 'Russula', 'Inkcap', 'Chaga'])[1 + floor(random() * 12)::int]
WHERE display IN ('Mycelium User', 'Disclone User');
