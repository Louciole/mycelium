#!/usr/bin/env python3
"""Fills a FRESH Mycelium instance with demo data, through its public API.

    python scripts/seed_demo.py http://localhost:9876

Needs the app running in DEBUG mode on an EMPTY database (sign-up uses
/get_debug_otp, which only exists in DEBUG). Never point it at a real instance:
it creates accounts and servers. The result is then exported to
db/demo_data.sql / db/demo_uniauth.sql (see scripts/export_demo.sh), which the
staging deploy loads: staging itself runs with DEBUG off.

Everything goes through the endpoints, so the data follows the schema and the
app's rules (permissions, notifications, counters) instead of hand-written SQL.
"""
import json
import sys

import requests

BASE = (sys.argv[1] if len(sys.argv) > 1 else "http://localhost:9876").rstrip("/")
PASSWORD = "Demo123!"   # the fictional members (nobody logs in as them)
TEST_EMAIL, TEST_USERNAME, TEST_PASSWORD = "test@test.com", "test", "azertyiop"   # quick-login account (staging only!)


class Client:
    """One logged-in account."""

    def __init__(self, email, password=None):
        self.email = email
        self.password = password or PASSWORD
        self.s = requests.Session()
        self.id = None

    def _desecure(self):
        # Vesta sets the Secure flag on the JWT cookies; requests drops them over http
        for cookie in self.s.cookies:
            cookie.secure = False

    def call(self, endpoint, **params):
        r = self.s.post(f"{BASE}/{endpoint}", params={k: v for k, v in params.items() if v is not None})
        self._desecure()
        if r.status_code >= 400:
            raise RuntimeError(f"{endpoint} {params} -> {r.status_code} {r.text[:200]}")
        return r

    def signup(self):
        r = self.call("login", email=self.email, password=self.password)
        if r.text.strip() == "verif":
            code = self.call("get_debug_otp", email=self.email).json()["code"]
            r = self.call("signup", code=code)
        if r.text.strip() != "ok":
            raise RuntimeError(f"signup {self.email}: {r.text[:200]}")
        self.id = self.call("get_user_info").json()["id"]

    def profile(self, username, display, description=None):
        self.call("change_username", value=username)
        for field, value in (("display", display), ("description", description)):
            if value:
                self.call("change_profile", element=field, value=value)

    def say(self, channel, text, reply=None):
        r = self.call("send_message", conv=json.dumps({"id": channel}), content=text,
                      reply=reply if reply else None)
        return r.json()["message"]["id"]

    def react(self, message, emoji):
        self.call("toggle_reaction", message_id=message, emoji=emoji)


def new_channel(owner, server, name, kind="textual"):
    created = owner.call("edit_server_channel", server_id=server, action="create", channel_type=kind).json()
    channel = created["channel"]["id"]
    owner.call("edit_server_channel", server_id=server, action="edit", field="name", value=name,
               targetId=channel, channel_type=kind)
    return channel


def new_server(owner, name, description=None, community=False, tags=None, languages=None):
    server = owner.call("create_server", name=name).json()["id"]
    if description:
        owner.call("edit_server_property", server_id=server, property="description", value=description)
    if tags:
        owner.call("edit_server_property", server_id=server, property="tags", value=json.dumps(tags))
    if languages:
        owner.call("edit_server_property", server_id=server, property="languages", value=json.dumps(languages))
    if community:
        owner.call("edit_server_property", server_id=server, property="is_community", value="true")
    return server


def invite(owner, server, *guests):
    link = owner.call("create_invitation", server_id=server).text.strip().strip('"')
    for guest in guests:
        guest.call("join_server", invite_code=link)


def general_channel(owner, server):
    """The 'général' channel create_server makes."""
    content = owner.call("get_serv_content", server_id=server).json()
    return content["channels"][0]["id"]


def main():
    # ---- accounts: the `test` account (the one to log in with) + a few fictional members so threads look alive
    demo = Client(TEST_EMAIL, TEST_PASSWORD)
    members = {
        "camille": Client("camille@mycelium.test"),
        "noe": Client("noe@mycelium.test"),
        "ines": Client("ines@mycelium.test"),
    }
    for client in (demo, *members.values()):
        client.signup()
    demo.profile(TEST_USERNAME, "Test", "Compte de démonstration")
    members["camille"].profile("camille", "Camille", "Design & vélo")
    members["noe"].profile("noe", "Noé", "Dev backend, café noir")
    members["ines"].profile("ines", "Inès", "Photo, randos")
    camille, noe, ines = members["camille"], members["noe"], members["ines"]

    # ---- 1. a public community server, run by demo
    commu = new_server(demo, "Mycelium Lounge", "Le salon officiel de démo : questions, idées, bonne humeur.",
                       community=True, tags=["communauté", "démo", "entraide"], languages=["fr", "en"])
    invite(demo, commu, camille, noe, ines)
    general = general_channel(demo, commu)
    annonces = new_channel(demo, commu, "annonces")
    idees = new_channel(demo, commu, "idées")
    new_channel(demo, commu, "Salon vocal", "vocal")

    demo.say(annonces, "Bienvenue sur le Lounge ! Ici on teste Mycelium en vrai. Lisez les règles : soyez sympas.")
    m = demo.say(general, "Salut tout le monde, installez-vous ! 👋")
    camille.react(m, "👋")
    noe.react(m, "👋")
    camille.say(general, "Salut ! Je viens de découvrir les pages de notes, c'est super pratique.", reply=m)
    noe.say(general, "Pareil. Le fait d'avoir le chat et les notes au même endroit change tout.")
    q = ines.say(general, "Question bête : on peut partager un fichier du drive directement dans un salon ?")
    a = demo.say(general, "Oui, glisse-le dans le message ou ajoute-le depuis le drive du serveur.", reply=q)
    ines.react(a, "🙏")
    camille.say(idees, "Idée : des modèles de pages de notes (compte rendu, to-do, journal).")
    i2 = noe.say(idees, "+1, et pouvoir les dupliquer d'un serveur à l'autre.")
    demo.react(i2, "💡")
    demo.say(idees, "Noté, merci à vous deux !")

    # ---- 2. a private server of friends
    amis = new_server(demo, "Les copains")
    invite(demo, amis, camille, noe)
    amis_general = general_channel(demo, amis)
    sorties = new_channel(demo, amis, "sorties")
    demo.say(amis_general, "Qui est chaud pour un resto samedi soir ?")
    camille.say(amis_general, "Moi ! Plutôt italien si possible 🍝")
    r = noe.say(amis_general, "Ok pour moi, je peux réserver pour 4.")
    demo.react(r, "👍")
    camille.react(r, "👍")
    demo.say(sorties, "Idée week-end d'après : rando dans les Ardennes ?")
    ines_ok = camille.say(sorties, "Carrément, je ramène les cartes.")
    demo.react(ines_ok, "🥾")

    # ---- 3. a work-ish server, demo alone with one teammate: shows the productivity side
    projet = new_server(demo, "Projet Atelier", "Espace de travail : notes, drive et suivi.")
    invite(demo, projet, noe)
    projet_general = general_channel(demo, projet)
    new_channel(demo, projet, "notes", "note")
    new_channel(demo, projet, "documents", "drive")
    demo.say(projet_general, "Kick-off lundi 10h. L'ordre du jour est dans la page de notes.")
    noe.say(projet_general, "Parfait, j'ajoute la partie technique avant.")

    print(f"seeded: {demo.email} / {TEST_PASSWORD}; servers: {commu} (public), {amis}, {projet}")


if __name__ == "__main__":
    main()
