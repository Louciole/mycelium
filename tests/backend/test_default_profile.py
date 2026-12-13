"""Unit tests for default_profile.py. Pure Python, run directly:

    python tests/backend/test_default_profile.py
"""
import os
import re
import sys

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
sys.path.insert(0, ROOT)

import default_profile as dp


def test_every_combination_fits_the_column():
    for adjective in dp.ADJECTIVES:
        for mushroom in dp.MUSHROOMS:
            assert len(f"{adjective} {mushroom}") <= dp.DISPLAY_MAX_LENGTH, (adjective, mushroom)


def test_lists_have_no_duplicates():
    assert len(set(dp.ADJECTIVES)) == len(dp.ADJECTIVES) == 12
    assert len(set(dp.MUSHROOMS)) == len(dp.MUSHROOMS) == 12


def test_random_name_is_adjective_then_mushroom():
    seen = set()
    for _ in range(500):
        name = dp.random_display_name()
        adjective, mushroom = name.split(" ")
        assert adjective in dp.ADJECTIVES and mushroom in dp.MUSHROOMS
        seen.add(name)
    assert len(seen) > 50  # actually random, not a constant


def test_name_migration_uses_the_same_lists():
    with open(os.path.join(ROOT, "db", "migrations", "0001_random_display_names.sql"), encoding="utf-8") as f:
        sql = f.read()
    arrays = re.findall(r"ARRAY\[(.*?)\]", sql, re.S)
    words = [tuple(re.findall(r"'([^']*)'", a)) for a in arrays]
    assert words == [dp.ADJECTIVES, dp.MUSHROOMS], words


def test_random_pfp_is_one_of_the_shipped_files():
    seen = set()
    for _ in range(300):
        pfp = dp.random_default_pfp()
        assert pfp.startswith("/static/") and pfp.endswith(".png"), pfp
        assert os.path.isfile(os.path.join(ROOT, pfp.lstrip("/"))), pfp
        seen.add(pfp)
    assert len(seen) == dp.DEFAULT_PFP_COUNT


def test_pfp_migration_draws_from_the_same_files():
    with open(os.path.join(ROOT, "db", "migrations", "0002_default_pfp.sql"), encoding="utf-8") as f:
        sql = f.read()
    assert f"'{dp.DEFAULT_PFP_DIR}'" in sql
    assert f"random() * {dp.DEFAULT_PFP_COUNT}" in sql


if __name__ == "__main__":
    for name, fn in list(globals().items()):
        if name.startswith("test_"):
            fn()
            print("ok", name)
