"""What a new account starts with, instead of a shared default: a random display name
("Curious Morel") and a random default profile picture (a mycelio on a plain colour).

The display name is not an identifier (the username is), so collisions are fine.
Every name must fit mycelium_account.display, a varchar(24).
db/migrations/0001_random_display_names.sql repeats both word lists (a test keeps them equal).

Default pictures are app files, not uploads: their pfp is a /static/ path, which
attachmentUrl (static/attachment-url.mjs) and Mycelium.content_url pass through as is.
"""
import random

DISPLAY_MAX_LENGTH = 24

ADJECTIVES = (
    "Curious", "Sleepy", "Brave", "Cheerful", "Gentle", "Mighty",
    "Dreamy", "Sneaky", "Jolly", "Cosmic", "Fuzzy", "Witty",
)

MUSHROOMS = (
    "Morel", "Chanterelle", "Porcini", "Shiitake", "Truffle", "Enoki",
    "Puffball", "Oyster", "Maitake", "Russula", "Inkcap", "Chaga",
)

DEFAULT_PFP_DIR = "/static/images/default-pfp/"
DEFAULT_PFP_COUNT = 8  # 1.png … 8.png

_rng = random.SystemRandom()


def random_display_name():
    return f"{_rng.choice(ADJECTIVES)} {_rng.choice(MUSHROOMS)}"


def random_default_pfp():
    return f"{DEFAULT_PFP_DIR}{_rng.randint(1, DEFAULT_PFP_COUNT)}.png"
