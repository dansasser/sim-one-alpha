"""Structured sister database for doc-index.

``index.db`` is the source of truth.  This module maintains a rebuildable
``relations.db`` projection beside it using the metadata already extracted for
semantic chunks.  All tables use a ``rel_`` prefix so the standard projection
can coexist safely with older, application-specific relation tables.
"""

from __future__ import annotations

import datetime
import itertools
import json
import os
import re
import sqlite3


SCHEMA_VERSION = 1

SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS rel_schema_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS rel_documents (
    doc_id INTEGER PRIMARY KEY,
    filename TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    filepath TEXT NOT NULL,
    content_hash TEXT,
    total_chunks INTEGER NOT NULL DEFAULT 0,
    source_timestamp TEXT,
    projected_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS rel_chunks (
    chunk_id INTEGER PRIMARY KEY,
    doc_id INTEGER NOT NULL REFERENCES rel_documents(doc_id) ON DELETE CASCADE,
    chunk_index INTEGER NOT NULL,
    heading TEXT NOT NULL,
    content_type TEXT,
    audience TEXT,
    UNIQUE(doc_id, chunk_index)
);

CREATE TABLE IF NOT EXISTS rel_entities (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    canonical_name TEXT NOT NULL UNIQUE,
    entity_type TEXT NOT NULL DEFAULT 'unknown'
);

CREATE TABLE IF NOT EXISTS rel_chunk_entities (
    chunk_id INTEGER NOT NULL REFERENCES rel_chunks(chunk_id) ON DELETE CASCADE,
    entity_id INTEGER NOT NULL REFERENCES rel_entities(id) ON DELETE CASCADE,
    PRIMARY KEY (chunk_id, entity_id)
);

CREATE TABLE IF NOT EXISTS rel_entity_cooccurrence (
    entity1_id INTEGER NOT NULL REFERENCES rel_entities(id) ON DELETE CASCADE,
    entity2_id INTEGER NOT NULL REFERENCES rel_entities(id) ON DELETE CASCADE,
    chunk_id INTEGER NOT NULL REFERENCES rel_chunks(chunk_id) ON DELETE CASCADE,
    PRIMARY KEY (entity1_id, entity2_id, chunk_id),
    CHECK (entity1_id < entity2_id)
);

CREATE TABLE IF NOT EXISTS rel_topics (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS rel_chunk_topics (
    chunk_id INTEGER NOT NULL REFERENCES rel_chunks(chunk_id) ON DELETE CASCADE,
    topic_id INTEGER NOT NULL REFERENCES rel_topics(id) ON DELETE CASCADE,
    PRIMARY KEY (chunk_id, topic_id)
);

CREATE TABLE IF NOT EXISTS rel_price_references (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    value TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS rel_chunk_prices (
    chunk_id INTEGER NOT NULL REFERENCES rel_chunks(chunk_id) ON DELETE CASCADE,
    price_id INTEGER NOT NULL REFERENCES rel_price_references(id) ON DELETE CASCADE,
    PRIMARY KEY (chunk_id, price_id)
);

CREATE TABLE IF NOT EXISTS rel_action_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chunk_id INTEGER NOT NULL REFERENCES rel_chunks(chunk_id) ON DELETE CASCADE,
    text TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    due_date TEXT,
    priority TEXT,
    UNIQUE(chunk_id, text)
);

CREATE TABLE IF NOT EXISTS rel_projection_state (
    doc_id INTEGER PRIMARY KEY REFERENCES rel_documents(doc_id) ON DELETE CASCADE,
    filename TEXT NOT NULL UNIQUE,
    content_hash TEXT,
    schema_version INTEGER NOT NULL,
    projected_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_rel_chunks_doc ON rel_chunks(doc_id);
CREATE INDEX IF NOT EXISTS idx_rel_entities_canonical ON rel_entities(canonical_name);
CREATE INDEX IF NOT EXISTS idx_rel_chunk_entities_entity ON rel_chunk_entities(entity_id);
CREATE INDEX IF NOT EXISTS idx_rel_cooccurrence_entity1 ON rel_entity_cooccurrence(entity1_id);
CREATE INDEX IF NOT EXISTS idx_rel_cooccurrence_entity2 ON rel_entity_cooccurrence(entity2_id);
CREATE INDEX IF NOT EXISTS idx_rel_actions_status ON rel_action_items(status);
"""


def get_connection(db_path: str) -> sqlite3.Connection:
    """Open a relation database with consistent safety settings."""
    conn = sqlite3.connect(db_path, timeout=10)
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA foreign_keys=ON")
    conn.row_factory = sqlite3.Row
    return conn


def ensure_schema(db_path: str) -> str:
    """Create or migrate the standard relation schema and return ``db_path``."""
    parent = os.path.dirname(os.path.abspath(db_path))
    os.makedirs(parent, exist_ok=True)
    conn = get_connection(db_path)
    try:
        has_meta = conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='rel_schema_meta'"
        ).fetchone()
        if has_meta:
            existing = conn.execute(
                "SELECT value FROM rel_schema_meta WHERE key='schema_version'"
            ).fetchone()
            if existing and int(existing["value"]) > SCHEMA_VERSION:
                raise RuntimeError(
                    f"relations.db schema {existing['value']} is newer than supported "
                    f"version {SCHEMA_VERSION}"
                )
        conn.executescript(SCHEMA_SQL)
        row = conn.execute(
            "SELECT value FROM rel_schema_meta WHERE key='schema_version'"
        ).fetchone()
        if row and int(row["value"]) > SCHEMA_VERSION:
            raise RuntimeError(
                f"relations.db schema {row['value']} is newer than supported "
                f"version {SCHEMA_VERSION}"
            )
        conn.execute(
            "INSERT INTO rel_schema_meta (key, value) VALUES ('schema_version', ?) "
            "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            (str(SCHEMA_VERSION),),
        )
        conn.commit()
    finally:
        conn.close()
    return db_path


def is_standard_schema(db_path: str) -> bool:
    """Return whether a database contains a supported standard projection."""
    if not os.path.isfile(db_path):
        return False
    conn = None
    try:
        conn = sqlite3.connect(db_path)
        row = conn.execute(
            "SELECT value FROM rel_schema_meta WHERE key='schema_version'"
        ).fetchone()
        return bool(row and int(row[0]) <= SCHEMA_VERSION)
    except (sqlite3.Error, TypeError, ValueError):
        return False
    finally:
        if conn is not None:
            conn.close()


def _utc_now() -> str:
    return datetime.datetime.now(datetime.timezone.utc).isoformat()


def _json_array(raw) -> list:
    if raw is None or raw == "":
        return []
    if isinstance(raw, list):
        return raw
    try:
        value = json.loads(raw)
    except (TypeError, json.JSONDecodeError):
        return [raw] if isinstance(raw, str) else []
    return value if isinstance(value, list) else []


def _canonical(value: str) -> str:
    return re.sub(r"\s+", " ", value.strip().lower())


def _entity_value(value) -> tuple[str, str, str] | None:
    if isinstance(value, dict):
        name = str(value.get("name", "")).strip()
        entity_type = str(value.get("type", "unknown")).strip() or "unknown"
    else:
        name = str(value).strip()
        entity_type = "unknown"
    if not name:
        return None
    return name, _canonical(name), entity_type


def _action_value(value) -> tuple[str, str, str | None, str | None] | None:
    if isinstance(value, dict):
        text = str(value.get("text", "")).strip()
        status = str(value.get("status", "pending") or "pending")
        due_date = value.get("due_date")
        priority = value.get("priority")
    else:
        text = str(value).strip()
        status = "pending"
        due_date = None
        priority = None
    if not text:
        return None
    return text, status, due_date, priority


def _source_timestamp(filepath: str, db_dir: str, filename: str) -> str | None:
    """Read a common date/timestamp field from source YAML frontmatter."""
    candidates = [
        filepath,
        os.path.join(db_dir, "indexed", filename),
        os.path.join(db_dir, "drop", filename),
    ]
    for candidate in dict.fromkeys(candidates):
        if not candidate or not os.path.isfile(candidate):
            continue
        try:
            with open(candidate, "r", encoding="utf-8") as source:
                lines = [source.readline() for _ in range(80)]
        except (OSError, UnicodeError):
            continue
        if not lines or lines[0].strip() != "---":
            continue
        for line in lines[1:]:
            if line.strip() == "---":
                break
            match = re.match(
                r"^(?:timestamp|date|start_time)\s*:\s*(.+?)\s*$",
                line,
                re.IGNORECASE,
            )
            if match:
                return match.group(1).strip().strip("'\"")
    return None


def _upsert_entity(conn: sqlite3.Connection, value) -> int | None:
    entity = _entity_value(value)
    if not entity:
        return None
    name, canonical_name, entity_type = entity
    conn.execute(
        "INSERT INTO rel_entities (name, canonical_name, entity_type) VALUES (?, ?, ?) "
        "ON CONFLICT(canonical_name) DO UPDATE SET "
        "name=CASE WHEN excluded.entity_type != 'unknown' THEN excluded.name ELSE rel_entities.name END, "
        "entity_type=CASE WHEN excluded.entity_type != 'unknown' "
        "THEN excluded.entity_type ELSE rel_entities.entity_type END",
        (name, canonical_name, entity_type),
    )
    return conn.execute(
        "SELECT id FROM rel_entities WHERE canonical_name=?", (canonical_name,)
    ).fetchone()["id"]


def _upsert_named_dimension(
    conn: sqlite3.Connection, table: str, column: str, value: str
) -> int:
    conn.execute(
        f"INSERT INTO {table} ({column}) VALUES (?) ON CONFLICT({column}) DO NOTHING",
        (value,),
    )
    return conn.execute(
        f"SELECT id FROM {table} WHERE {column}=?", (value,)
    ).fetchone()["id"]


def _cleanup_orphans(conn: sqlite3.Connection) -> None:
    conn.execute(
        "DELETE FROM rel_entities WHERE id NOT IN "
        "(SELECT entity_id FROM rel_chunk_entities)"
    )
    conn.execute(
        "DELETE FROM rel_topics WHERE id NOT IN (SELECT topic_id FROM rel_chunk_topics)"
    )
    conn.execute(
        "DELETE FROM rel_price_references WHERE id NOT IN "
        "(SELECT price_id FROM rel_chunk_prices)"
    )


def project_document(index_db_path: str, relations_db_path: str, doc_id: int) -> dict:
    """Replace one document's relational projection from ``index.db``."""
    ensure_schema(relations_db_path)
    source = sqlite3.connect(index_db_path)
    source.row_factory = sqlite3.Row
    try:
        document = source.execute(
            "SELECT doc_id, filename, title, filepath, total_chunks, content_hash "
            "FROM documents WHERE doc_id=?",
            (doc_id,),
        ).fetchone()
        if not document:
            raise KeyError(f"Document {doc_id} not found in {index_db_path}")
        chunks = source.execute(
            "SELECT chunk_id, chunk_index, heading, content_type, audience, "
            "entities, topics, price_refs, action_items "
            "FROM chunks WHERE doc_id=? ORDER BY chunk_index",
            (doc_id,),
        ).fetchall()
    finally:
        source.close()

    db_dir = os.path.dirname(index_db_path)
    source_timestamp = _source_timestamp(
        document["filepath"], db_dir, document["filename"]
    )
    projected_at = _utc_now()
    conn = get_connection(relations_db_path)
    try:
        conn.execute("BEGIN")
        conn.execute(
            "DELETE FROM rel_documents WHERE doc_id=? OR filename=?",
            (document["doc_id"], document["filename"]),
        )
        conn.execute(
            "INSERT INTO rel_documents "
            "(doc_id, filename, title, filepath, content_hash, total_chunks, "
            "source_timestamp, projected_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (
                document["doc_id"],
                document["filename"],
                document["title"],
                document["filepath"],
                document["content_hash"],
                len(chunks),
                source_timestamp,
                projected_at,
            ),
        )

        for chunk in chunks:
            chunk_id = chunk["chunk_id"]
            conn.execute(
                "INSERT INTO rel_chunks "
                "(chunk_id, doc_id, chunk_index, heading, content_type, audience) "
                "VALUES (?, ?, ?, ?, ?, ?)",
                (
                    chunk_id,
                    document["doc_id"],
                    chunk["chunk_index"],
                    chunk["heading"],
                    chunk["content_type"],
                    chunk["audience"],
                ),
            )

            entity_ids = []
            for entity in _json_array(chunk["entities"]):
                entity_id = _upsert_entity(conn, entity)
                if entity_id is not None:
                    entity_ids.append(entity_id)
                    conn.execute(
                        "INSERT OR IGNORE INTO rel_chunk_entities (chunk_id, entity_id) "
                        "VALUES (?, ?)",
                        (chunk_id, entity_id),
                    )
            for entity1_id, entity2_id in itertools.combinations(
                sorted(set(entity_ids)), 2
            ):
                conn.execute(
                    "INSERT OR IGNORE INTO rel_entity_cooccurrence "
                    "(entity1_id, entity2_id, chunk_id) VALUES (?, ?, ?)",
                    (entity1_id, entity2_id, chunk_id),
                )

            for topic in _json_array(chunk["topics"]):
                name = _canonical(str(topic))
                if not name:
                    continue
                topic_id = _upsert_named_dimension(conn, "rel_topics", "name", name)
                conn.execute(
                    "INSERT OR IGNORE INTO rel_chunk_topics (chunk_id, topic_id) "
                    "VALUES (?, ?)",
                    (chunk_id, topic_id),
                )

            for price in _json_array(chunk["price_refs"]):
                value = str(price).strip()
                if not value:
                    continue
                price_id = _upsert_named_dimension(
                    conn, "rel_price_references", "value", value
                )
                conn.execute(
                    "INSERT OR IGNORE INTO rel_chunk_prices (chunk_id, price_id) "
                    "VALUES (?, ?)",
                    (chunk_id, price_id),
                )

            for raw_action in _json_array(chunk["action_items"]):
                action = _action_value(raw_action)
                if not action:
                    continue
                conn.execute(
                    "INSERT OR IGNORE INTO rel_action_items "
                    "(chunk_id, text, status, due_date, priority) VALUES (?, ?, ?, ?, ?)",
                    (chunk_id, *action),
                )

        conn.execute(
            "INSERT INTO rel_projection_state "
            "(doc_id, filename, content_hash, schema_version, projected_at) "
            "VALUES (?, ?, ?, ?, ?)",
            (
                document["doc_id"],
                document["filename"],
                document["content_hash"],
                SCHEMA_VERSION,
                projected_at,
            ),
        )
        _cleanup_orphans(conn)
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()

    return {
        "doc_id": document["doc_id"],
        "filename": document["filename"],
        "chunks": len(chunks),
        "content_hash": document["content_hash"],
    }


def remove_document(
    relations_db_path: str, *, doc_id: int | None = None, filename: str | None = None
) -> int:
    """Remove a relational projection and any now-unused dimensions."""
    if doc_id is None and not filename:
        return 0
    ensure_schema(relations_db_path)
    clauses = []
    params = []
    if doc_id is not None:
        clauses.append("doc_id=?")
        params.append(doc_id)
    if filename:
        clauses.append("filename=?")
        params.append(filename)
    conn = get_connection(relations_db_path)
    try:
        conn.execute("BEGIN")
        count = conn.execute(
            "SELECT COUNT(*) FROM rel_documents WHERE " + " OR ".join(clauses),
            params,
        ).fetchone()[0]
        conn.execute(
            "DELETE FROM rel_documents WHERE " + " OR ".join(clauses), params
        )
        _cleanup_orphans(conn)
        conn.commit()
        return count
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def reconcile_database(index_db_path: str, relations_db_path: str) -> dict:
    """Backfill missing/changed projections and remove stale ones."""
    ensure_schema(relations_db_path)
    source = sqlite3.connect(index_db_path)
    source.row_factory = sqlite3.Row
    try:
        source_docs = source.execute(
            "SELECT d.doc_id, d.filename, d.content_hash, "
            "COUNT(c.chunk_id) AS total_chunks FROM documents d "
            "LEFT JOIN chunks c ON c.doc_id=d.doc_id "
            "GROUP BY d.doc_id, d.filename, d.content_hash"
        ).fetchall()
    finally:
        source.close()

    conn = get_connection(relations_db_path)
    try:
        states = {
            row["filename"]: row
            for row in conn.execute(
                "SELECT s.doc_id, s.filename, s.content_hash, s.schema_version, "
                "COUNT(c.chunk_id) AS projected_chunks "
                "FROM rel_projection_state s "
                "LEFT JOIN rel_chunks c ON c.doc_id=s.doc_id "
                "GROUP BY s.doc_id, s.filename, s.content_hash, s.schema_version"
            ).fetchall()
        }
        relation_filenames = {
            row[0] for row in conn.execute("SELECT filename FROM rel_documents")
        }
    finally:
        conn.close()

    source_filenames = {row["filename"] for row in source_docs}
    removed = 0
    for filename in sorted(relation_filenames - source_filenames):
        removed += remove_document(relations_db_path, filename=filename)

    projected = 0
    unchanged = 0
    for document in source_docs:
        state = states.get(document["filename"])
        is_current = bool(
            state
            and state["doc_id"] == document["doc_id"]
            and state["content_hash"] == document["content_hash"]
            and state["schema_version"] == SCHEMA_VERSION
            and state["projected_chunks"] == document["total_chunks"]
        )
        if is_current:
            unchanged += 1
        else:
            project_document(index_db_path, relations_db_path, document["doc_id"])
            projected += 1

    return {"projected": projected, "removed": removed, "unchanged": unchanged}
