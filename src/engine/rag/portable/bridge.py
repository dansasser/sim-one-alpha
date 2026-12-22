"""SIM-ONE adapter for portable Doc Index. One request over private stdio."""
import hashlib
import json
import math
import os
from pathlib import Path
import re
import sqlite3
import struct
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
from portable_core import chunk_document, SCHEMA_SQL
from relations_store import reconcile_database


def digest(data):
    return hashlib.sha256(data).hexdigest()


def prepare(data, folder):
    if len(data) > 65536:
        raise ValueError("Document exceeds 64 KiB")
    # Use a private drop file, never a caller-supplied filesystem path.
    with tempfile.NamedTemporaryFile(dir=folder, suffix=".md") as f:
        f.write(data)
        f.flush()
        chunks = chunk_document(f.name)
    if not 1 <= len(chunks) <= 64:
        raise ValueError("Need 1 to 64 nonempty chunks")
    return chunks


def connect(path):
    db = sqlite3.connect(path, timeout=10, isolation_level=None)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA foreign_keys=ON")
    db.execute("BEGIN IMMEDIATE")
    if not db.execute("SELECT 1 FROM sqlite_master WHERE name='documents'").fetchone():
        for sql in SCHEMA_SQL.split(";"):
            if sql.strip():
                db.execute(sql)
    db.execute("""CREATE TABLE IF NOT EXISTS retained (
        doc_id INTEGER PRIMARY KEY REFERENCES documents(doc_id),
        fingerprint TEXT UNIQUE NOT NULL, metadata TEXT NOT NULL, model TEXT NOT NULL)""")
    db.commit()
    return db


def search(db, request):
    vector = request["vector"]
    magnitude = math.hypot(*vector)
    terms = set(re.findall(r"\w{3,}", request["query"].casefold()))
    best = {}
    for row in db.execute("""
        SELECT d.filename, d.title, c.heading, c.content, c.embedding, c.chunk_index, r.metadata
        FROM retained r JOIN documents d USING(doc_id) JOIN chunks c USING(doc_id)
        WHERE r.model=?""", (request["model"],)):
        if len(row["embedding"]) != 4 * len(vector):
            continue
        stored = struct.unpack("<%df" % len(vector), row["embedding"])
        cosine = sum(x*y for x, y in zip(stored, vector)) / (magnitude * math.hypot(*stored) or 1)
        words = set(re.findall(r"\w{3,}", (row["title"] + " " + row["content"]).casefold()))
        overlap = len(terms & words) / max(1, len(terms))
        score = round(.8 * cosine + .2 * overlap, 4)
        if score < request.get("minRelevance", 0.35):
            continue
        key = row["filename"][:-3]
        if key not in best or score > best[key]["relevance"]:
            best[key] = dict(id=key, relevance=score, title=row["title"], passage=row["content"],
                             chunk=row["chunk_index"], provenance=json.loads(row["metadata"]))
    return {"hits": sorted(best.values(), key=lambda item: -item["relevance"])[:4]}


def mutate(db, root, request):
    key = request["id"]
    if not re.fullmatch("[a-f0-9]{24}", key):
        raise ValueError("Invalid document ID")
    filename = key + ".md"
    target = root / "indexed" / filename
    old = db.execute("SELECT doc_id FROM documents JOIN retained USING(doc_id) WHERE filename=?",
                     (filename,)).fetchone()
    remove = request["op"] == "remove"
    if remove and not old:
        return {"status": "absent", "id": key}
    if not remove:
        same = db.execute("SELECT filename,model FROM documents JOIN retained USING(doc_id) WHERE fingerprint=?",
                          (request["fingerprint"],)).fetchone()
        if same and (same["model"] == request["model"] or same["filename"] != filename):
            # A new QA-verified read of identical evidence refreshes provenance
            # in place, including records indexed before evidence-based IDs.
            if request["metadata"]["kind"] == "research":
                db.execute("UPDATE retained SET metadata=? WHERE fingerprint=?",
                           (json.dumps(request["metadata"]), request["fingerprint"]))
            return {"status": "duplicate", "id": same[0][:-3]}
        if not old and db.execute("SELECT COUNT(*) FROM retained").fetchone()[0] >= 500:
            raise ValueError("Collection full. Review retained documents before adding more.")
        data = request["text"].encode()
        chunks = prepare(data, root / "drop")
        if len(chunks) != len(request["vectors"]):
            raise ValueError("Embedding count mismatch")
    if old:
        for table in ("retained", "chunks", "documents"):
            db.execute("DELETE FROM " + table + " WHERE doc_id=?", (old[0],))
    if remove:
        db.commit()
        target.unlink(missing_ok=True)
        return {"status": "removed", "id": key}

    doc_id = db.execute("""INSERT INTO documents
        (filename,title,filepath,total_chunks,content_hash) VALUES(?,?,?,?,?)""",
        (filename, request["title"], str(target), len(chunks), digest(data))).lastrowid
    db.execute("INSERT INTO retained VALUES(?,?,?,?)",
               (doc_id, request["fingerprint"], json.dumps(request["metadata"]), request["model"]))
    for i, (chunk, values) in enumerate(zip(chunks, request["vectors"])):
        if not values or not all(math.isfinite(x) for x in values) or not math.hypot(*values):
            raise ValueError("Invalid embedding")
        db.execute("""INSERT INTO chunks
            (doc_id,chunk_index,heading,content,line_start,line_end,content_type,topics,embedding)
            VALUES(?,?,?,?,?,?,?,?,?)""", (doc_id, i, chunk["heading"], chunk["content"],
            chunk["line_start"], chunk["line_end"], request["metadata"]["kind"],
            json.dumps([request["title"]]), struct.pack("<%df" % len(values), *values)))
    with tempfile.NamedTemporaryFile(dir=root / "drop", suffix=".md", delete=False) as f:
        f.write(data)
    try:
        os.replace(f.name, target)
        db.commit()
    finally:
        Path(f.name).unlink(missing_ok=True)
    return {"status": "updated" if old else "retained", "id": key, "chunks": len(chunks),
            "dimensions": len(request["vectors"][0]), "model": request["model"]}


def main(req):
    root = Path.cwd()
    if req["op"] == "prepare":
        return {"chunks": [c["content"] for c in prepare(req["text"].encode(), root / "drop")]}
    index, relations = str(root / "index.db"), str(root / "relations.db")
    db = connect(index)
    try:
        if req["op"] == "search":
            return search(db, req)
        if req["op"] not in ("retain", "remove"):
            raise ValueError("Unknown operation")
        db.execute("BEGIN IMMEDIATE")
        result = mutate(db, root, req)
        db.commit()
        reconcile_database(index, relations)
        return result
    finally:
        db.close()


if __name__ == "__main__":
    os.umask(0o077)
    try:
        print(json.dumps(main(json.load(sys.stdin)), allow_nan=False))
    except ValueError as error:
        print(json.dumps({"error": str(error)}))
