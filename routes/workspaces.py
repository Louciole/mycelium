"""Notes blocks and databases (spreadsheets: routes/spreadsheets.py, images: routes/note_images.py).

Endpoints take the live Mycelium instance as ``self``; shared helpers remain on
the class (see server.py).
"""
import json
import re

from vesta import Server, HTTPError

import metrics
from params import json_param, is_int, is_number


# Blocks with server-side tables of their own, made by ensure_block_resources
RESOURCE_BLOCKS = ("database", "spreadsheet", "mail")


def ensure_block_resources(self, channel, uuid, block_type):
    """The tables a database, spreadsheet or mail block reads (its note_block row must
    exist). Created once; called when a block becomes one (routes/notes_sync.py)."""
    if block_type == "database" and not self.db.getSomething("note_database", uuid, "block_uuid"):
        db_id = self.db.insertDict("note_database", {
            "block_uuid": uuid,
            "channel": int(channel),
            "name": "Untitled Database",
            "view_type": "table"
        }, getId=True)
        self.db.insertDict("note_database_column", {
            "database_id": db_id,
            "name": "Name",
            "type": "text",
            "position": 0.1
        })
        self.db.insertDict("note_database_row", {
            "database_id": db_id,
            "position": 0.1
        })
    elif block_type == "spreadsheet" and not self.db.getSomething("note_spreadsheet", uuid, "block_uuid"):
        self.db.insertDict("note_spreadsheet", {
            "block_uuid": uuid,
            "channel": int(channel),
            "rows": 3,
            "cols": 2
        })
    elif block_type == "mail":
        with self.db.pool.connection() as conn:
            conn.execute("INSERT INTO note_mail (block_uuid, channel) VALUES (%s, %s) ON CONFLICT (block_uuid) DO NOTHING",
                         (uuid, int(channel)))


@Server.expose
def get_database_content(self, channel, block_uuid):
    uid = self.getUser()
    self.require_channel_access(uid, channel, "note", "view")

    db_info = self.db.getSomething("note_database", block_uuid, "block_uuid")
    if not db_info or int(db_info["channel"]) != int(channel):
        raise HTTPError(self.response, 404)

    db_id = db_info["id"]

    # Computed databases expose platform-wide aggregate metrics — strictly
    # admin-only, regardless of who can view the notes channel.
    if db_info.get("source") == "computed":
        if not self.isAdmin(uid):
            raise HTTPError(self.response, 403)
        spec = metrics.resolve_spec(db_info)
        # Return metadata only — the frontend fetches data asynchronously via
        # run_metric_spec so the note paints immediately.
        result = {
            "id": db_id,
            "block_uuid": db_info["block_uuid"],
            "name": db_info["name"],
            "view_type": db_info.get("view_type", "table"),
            "gallery_cover_column": db_info.get("gallery_cover_column"),
            "source": "computed",
            "metric_key": db_info.get("metric_key"),
            "metric_spec": spec,
            "read_only": True,
            "columns": [], "rows": [], "cells": {},
        }
        return json.dumps(result, default=str)

    columns = self.db.getFilters("note_database_column", ["database_id", "=", db_id, "order by position"]) or []
    rows = self.db.getFilters("note_database_row", ["database_id", "=", db_id, "order by position"]) or []

    cells = {}
    for row in rows:
        row_cells = self.db.getFilters("note_database_cell", ["row_id", "=", row["id"]]) or []
        cells[str(row["id"])] = {str(c["column_id"]): c["value"] for c in row_cells}

    result = {
        "id": db_id,
        "block_uuid": db_info["block_uuid"],
        "name": db_info["name"],
        "view_type": db_info.get("view_type", "table"),
        "gallery_cover_column": db_info.get("gallery_cover_column"),
        "source": db_info.get("source", "manual"),
        "metric_key": db_info.get("metric_key"),
        "metric_spec": db_info.get("metric_spec"),
        "read_only": False,
        "columns": columns,
        "rows": rows,
        "cells": cells
    }
    return json.dumps(result, default=str)


@Server.expose
def describe_datasets(self):
    """Catalog + presets for the live-metric builder. Admin-only."""
    uid = self.getUser()
    if not self.isAdmin(uid):
        raise HTTPError(self.response, 403)
    return json.dumps({
        "datasets": metrics.describe_datasets(),
        "presets": metrics.list_presets(),
    }, default=str)


@Server.expose
def run_metric_spec(self, spec):
    """Compile + run a MetricSpec without saving it (builder preview). Admin-only."""
    uid = self.getUser()
    if not self.isAdmin(uid):
        raise HTTPError(self.response, 403)
    try:
        spec = json.loads(spec)
        return json.dumps(metrics.run_spec(self, spec), default=str)
    except metrics.SpecError as e:
        raise HTTPError(self.response, 400, str(e))
    except (ValueError, TypeError):
        raise HTTPError(self.response, 400)


@Server.expose
def save_database(self, channel, database, op="create"):
    uid = self.getUser()
    _checkDatabaseAccess(self, uid, channel)
    database = json_param(self, database)

    if op == "create":
        block_uuid = database.get("block_uuid")
        if not isinstance(block_uuid, str) or not block_uuid:
            raise HTTPError(self.response, 400)
        # The database belongs to a block of this very channel
        block_info = self.db.getSomething("note_block", block_uuid, "uuid")
        if not block_info or int(block_info["channel"]) != int(channel):
            raise HTTPError(self.response, 404)
        # Idempotent: if database already exists for this block, return existing
        existing = self.db.getSomething("note_database", block_uuid, "block_uuid")
        if existing:
            return str(existing["id"])
        fields = _clean_database_fields(self, database, None)
        db_id = self.db.insertDict("note_database", {
            "block_uuid": block_uuid,
            "channel": channel,
            "name": fields.get("name", "Untitled Database"),
            "view_type": fields.get("view_type", "table")
        }, getId=True)
        # Create a default first column
        self.db.insertDict("note_database_column", {
            "database_id": db_id,
            "name": "Name",
            "type": "text",
            "position": 0.1
        })
        # Create a default first row
        self.db.insertDict("note_database_row", {
            "database_id": db_id,
            "position": 0.1
        })
        return str(db_id)
    elif op == "edit":
        db_info = self.db.getSomething("note_database", database["id"])
        if not db_info or int(db_info["channel"]) != int(channel):
            raise HTTPError(self.response, 404)
        # A computed database must reference a valid, compilable metric.
        if "source" in database and database["source"] not in ("manual", "computed"):
            raise HTTPError(self.response, 400)
        new_source = database.get("source", db_info.get("source", "manual"))
        # Configuring a live metric, or editing one that is already computed,
        # is admin-only — these expose platform-wide aggregate data.
        if new_source == "computed" or db_info.get("source") == "computed":
            if not self.isAdmin(uid):
                raise HTTPError(self.response, 403)
        if new_source == "computed":
            spec = database.get("metric_spec", db_info.get("metric_spec"))
            if not spec:
                preset = metrics.METRIC_PRESETS.get(
                    database.get("metric_key", db_info.get("metric_key")))
                spec = preset["spec"] if preset else None
            try:
                metrics.validate_spec(spec)
            except metrics.SpecError:
                raise HTTPError(self.response, 400)
        _clean_database_fields(self, database, db_info["id"])   # 400 on an invalid value
        allowed = ["name", "view_type", "gallery_cover_column", "source", "metric_key", "metric_spec"]
        for key in allowed:
            if key in database and database[key] != db_info.get(key):
                value = database[key]
                if key == "metric_spec" and value is not None:
                    value = json.dumps(value)   # store as jsonb text
                self.db.edit("note_database", database["id"], key, value)
    elif op == "delete":
        db_info = self.db.getSomething("note_database", database["id"])
        if not db_info or int(db_info["channel"]) != int(channel):
            raise HTTPError(self.response, 404)
        self.db.deleteSomething("note_database", database["id"])


@Server.expose
def save_database_column(self, channel, database_id, column, op="create"):
    uid = self.getUser()
    _checkDatabaseAccess(self, uid, channel)
    column = json_param(self, column)
    if (("name" in column and not _is_short_str(column["name"], 255))
            or ("position" in column and not is_number(column["position"]))
            or ("options" in column and not isinstance(column["options"], dict))):
        raise HTTPError(self.response, 400)

    db_info = self.db.getSomething("note_database", database_id)
    if not db_info or int(db_info["channel"]) != int(channel):
        raise HTTPError(self.response, 404)
    if db_info.get("source") == "computed":
        raise HTTPError(self.response, 403)

    valid_types = ["text", "number", "checkbox", "date", "select", "relation", "formula"]

    if op == "create":
        col_type = column.get("type", "text")
        if col_type not in valid_types:
            raise HTTPError(self.response, 400)
        col_id = self.db.insertDict("note_database_column", {
            "database_id": database_id,
            "name": column.get("name", "Column"),
            "type": col_type,
            "position": column.get("position", 0.1),
            "options": json.dumps(column.get("options", {}))
        }, getId=True)
        return str(col_id)
    elif op == "edit":
        col_info = self.db.getSomething("note_database_column", column["id"])
        if not col_info or int(col_info["database_id"]) != int(database_id):
            raise HTTPError(self.response, 404)
        allowed = ["name", "type", "position", "options"]
        for key in allowed:
            if key in column:
                val = column[key]
                if key == "type" and val not in valid_types:
                    raise HTTPError(self.response, 400)
                if key == "options":
                    val = json.dumps(val)
                if str(val) != str(col_info.get(key)):
                    self.db.edit("note_database_column", column["id"], key, val)
    elif op == "delete":
        col_info = self.db.getSomething("note_database_column", column["id"])
        if not col_info or int(col_info["database_id"]) != int(database_id):
            raise HTTPError(self.response, 404)
        self.db.deleteSomething("note_database_column", column["id"])


@Server.expose
def save_database_row(self, channel, database_id, row, op="create"):
    uid = self.getUser()
    _checkDatabaseAccess(self, uid, channel)
    row = json_param(self, row)
    if "position" in row and not is_number(row["position"]):
        raise HTTPError(self.response, 400)

    db_info = self.db.getSomething("note_database", database_id)
    if not db_info or int(db_info["channel"]) != int(channel):
        raise HTTPError(self.response, 404)
    if db_info.get("source") == "computed":
        raise HTTPError(self.response, 403)

    if op == "create":
        row_id = self.db.insertDict("note_database_row", {
            "database_id": database_id,
            "position": row.get("position", 0.1)
        }, getId=True)
        return str(row_id)
    elif op == "edit":
        row_info = self.db.getSomething("note_database_row", row["id"])
        if not row_info or int(row_info["database_id"]) != int(database_id):
            raise HTTPError(self.response, 404)
        if "position" in row:
            self.db.edit("note_database_row", row["id"], "position", row["position"])
    elif op == "delete":
        row_info = self.db.getSomething("note_database_row", row["id"])
        if not row_info or int(row_info["database_id"]) != int(database_id):
            raise HTTPError(self.response, 404)
        self.db.deleteSomething("note_database_row", row["id"])


@Server.expose
def save_database_cell(self, channel, database_id, cell):
    uid = self.getUser()
    _checkDatabaseAccess(self, uid, channel)
    cell = json_param(self, cell)

    db_info = self.db.getSomething("note_database", database_id)
    if not db_info or int(db_info["channel"]) != int(channel):
        raise HTTPError(self.response, 404)
    if db_info.get("source") == "computed":
        raise HTTPError(self.response, 403)

    row_id = cell["row_id"]
    column_id = cell["column_id"]
    value = cell.get("value", "")

    # Validate row belongs to this database
    row_info = self.db.getSomething("note_database_row", row_id)
    if not row_info or int(row_info["database_id"]) != int(database_id):
        raise HTTPError(self.response, 404)

    # Validate column belongs to this database
    col_info = self.db.getSomething("note_database_column", column_id)
    if not col_info or int(col_info["database_id"]) != int(database_id):
        raise HTTPError(self.response, 404)

    # For relation columns, validate target row exists
    if col_info["type"] == "relation":
        options = col_info.get("options", {})
        if isinstance(options, str):
            options = json.loads(options)
        target_db_id = options.get("database_id")
        if target_db_id and value:
            target_row = self.db.getSomething("note_database_row", value)
            if not target_row or int(target_row["database_id"]) != int(target_db_id):
                raise HTTPError(self.response, 400)

    # Upsert: try update, then insert
    existing = self.db.getFilters("note_database_cell", ["row_id", "=", row_id, "and", "column_id", "=", column_id])
    if existing:
        self.db.edit("note_database_cell", existing[0]["id"], "value", value)
    else:
        self.db.insertDict("note_database_cell", {
            "row_id": row_id,
            "column_id": column_id,
            "value": value
        })
    return json.dumps({"status": "ok"})


@Server.expose
def get_relation_display(self, database_id, row_id):
    """Get the display name (first text column value) for a row in a database."""
    uid = self.getUser()
    db_info = self.db.getSomething("note_database", database_id)
    if not db_info:
        raise HTTPError(self.response, 404)

    self.require_channel_access(uid, db_info["channel"], "note", "view")

    # Find first text column
    columns = self.db.getFilters("note_database_column", ["database_id", "=", database_id, "order by position"]) or []
    text_col = None
    for col in columns:
        if col["type"] == "text":
            text_col = col
            break

    if not text_col:
        return json.dumps({"display": "Row " + str(row_id)})

    cell = self.db.getFilters("note_database_cell", ["row_id", "=", row_id, "and", "column_id", "=", text_col["id"]]) or []
    display = cell[0]["value"] if cell else ""
    return json.dumps({"display": display or "Untitled"}, default=str)


_UUID_RE = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")
# type, uuid and row_group end up unescaped in the note-block / note-row templates
# (class and on* attributes): keep them to plain identifiers.
_BLOCK_TYPE_RE = re.compile(r"^[a-z][a-z0-9_-]{0,49}$")
_DATABASE_VIEWS = ("table", "gallery")


def _is_short_str(value, max_len):
    return isinstance(value, str) and len(value) <= max_len


# List items (static/workspaces/notes.mjs LIST_KINDS): only they have a level, 0 … MAX_INDENT
LIST_TYPES = ("bullet", "numbered")
MAX_INDENT = 5             # static/crdt/doc.mjs MAX_INDENT

# note_block columns a client may set, with their validators. id and channel are
# server-owned; uuid is only taken on create (it is the block's key afterwards).
_BLOCK_FIELDS = {
    "type": lambda v: isinstance(v, str) and bool(_BLOCK_TYPE_RE.match(v)),
    "position": is_number,
    "content": lambda v: v is None or isinstance(v, str),
    "row_group": lambda v: v is None or (isinstance(v, str) and bool(_UUID_RE.match(v))),
    "column_index": lambda v: v is None or is_int(v, 0, 1000),
    "sub_position": lambda v: v is None or is_number(v),
    "parent_block": lambda v: v is None or is_int(v, 1, 2**63 - 1),
    "indent": lambda v: is_int(v, 0, MAX_INDENT),
}


def _clean_block_fields(self, block):
    """Return the editable note_block fields of a client block. Other keys are dropped,
    an invalid value is a 400."""
    fields = {}
    for key, valid in _BLOCK_FIELDS.items():
        if key in block:
            if not valid(block[key]):
                raise HTTPError(self.response, 400)
            fields[key] = block[key]
    return fields


def _check_parent_block(self, parent_id, channel):
    """A parent block must live in the same notes channel."""
    if parent_id is None:
        return
    parent = self.db.getSomething("note_block", parent_id)
    if not parent or int(parent["channel"]) != int(channel):
        raise HTTPError(self.response, 400)


def _clean_database_fields(self, database, db_id):
    """Validate the plain note_database fields a client may set (name, view_type,
    gallery_cover_column). The metric fields are validated by save_database."""
    fields = {}
    if "name" in database:
        if not _is_short_str(database["name"], 255):
            raise HTTPError(self.response, 400)
        fields["name"] = database["name"]
    if "view_type" in database:
        if database["view_type"] not in _DATABASE_VIEWS:
            raise HTTPError(self.response, 400)
        fields["view_type"] = database["view_type"]
    if "gallery_cover_column" in database:
        col = database["gallery_cover_column"]
        if col is not None:
            col_info = self.db.getSomething("note_database_column", col) if is_int(col, 1, 2**63 - 1) else None
            if not col_info or db_id is None or int(col_info["database_id"]) != int(db_id):
                raise HTTPError(self.response, 400)
        fields["gallery_cover_column"] = col
    return fields


def require_note_edit(self, uid, channel):
    """The notes channel `uid` may change (its text, sheets, databases): "edit-notes" in it
    (implies view-channels), and not timed out on its server (a timed-out member still reads
    it). Returns the channel row; raises 404, or 403 (the timeout's body: timed_out)."""
    chan = self.require_channel_access(uid, channel, "note", "edit-notes")
    self.enforceNotTimedOut(uid, chan["server"])
    return chan


def _checkDatabaseAccess(self, uid, channel):
    """Check that user may edit a notes channel's content. Returns server_id or raises."""
    return require_note_edit(self, uid, channel)["server"]


