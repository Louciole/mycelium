"""Periodic housekeeping, run by the worker process (`python server.py --worker`, vesta's @every):"""
from datetime import datetime

from vesta import every


@every(15 * 60) #15 minutes
def clean_status(server):
    """Custom statuses past their expiration go back to empty."""
    expired = server.db.getFilters("status", ["expiration", "<", datetime.now(), "AND", "expiration", "IS NOT", None])
    for record in expired or []:
        server.db.edit("status", record["id"], "expiration", None)
        server.db.edit("status", record["id"], "text", "")
        server.db.edit("status", record["id"], "emoji", "")


@every(24 * 3600) #24 hours
def purge_sessions(server):
    """Expired / revoked auth sessions (uniauth housekeeping)."""
    server.purgeExpiredSessions()
