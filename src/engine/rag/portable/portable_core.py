"""Portable Doc Index e621965, schema from server.py and chunking from watcher.py."""
import os
import re

MAX_CHUNK_CHARS = 2000
NUMBERED_HEADING = re.compile(r"^(\d+)\.\s+(.+)")
MARKDOWN_HEADING = re.compile(r"^#{1,2}\s+(.+)")
NON_NUMBERED_HEADINGS = [
    "Executive Summary", "Introduction", "Overview", "Background",
    "Next Steps", "Next Step", "Conclusion", "Appendix",
    "Technical Appendix", "References", "Summary",
]

SCHEMA_SQL = """
CREATE TABLE documents (
    doc_id INTEGER PRIMARY KEY AUTOINCREMENT,
    filename TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    filepath TEXT NOT NULL,
    total_chunks INTEGER DEFAULT 0,
    content_hash TEXT
);

CREATE TABLE chunks (
    chunk_id INTEGER PRIMARY KEY AUTOINCREMENT,
    doc_id INTEGER NOT NULL REFERENCES documents(doc_id),
    chunk_index INTEGER NOT NULL,
    heading TEXT NOT NULL,
    content TEXT NOT NULL,
    line_start INTEGER,
    line_end INTEGER,
    content_type TEXT,
    entities TEXT,
    price_refs TEXT,
    audience TEXT,
    topics TEXT,
    action_items TEXT,
    embedding BLOB,
    UNIQUE(doc_id, chunk_index)
);

CREATE TABLE cross_references (
    source_chunk_id INTEGER NOT NULL REFERENCES chunks(chunk_id),
    target_chunk_id INTEGER NOT NULL REFERENCES chunks(chunk_id),
    relation_type TEXT NOT NULL,
    similarity_score REAL,
    evidence TEXT,
    PRIMARY KEY (source_chunk_id, target_chunk_id, relation_type)
);

CREATE VIEW v_chunks_full AS
SELECT c.chunk_id, d.filename, d.title, c.chunk_index, c.heading,
       c.content, c.content_type, c.entities, c.price_refs,
       c.audience, c.topics, c.action_items
FROM chunks c JOIN documents d ON c.doc_id = d.doc_id;

CREATE VIEW v_by_content_type AS
SELECT content_type, COUNT(*) as chunk_count
FROM chunks WHERE content_type IS NOT NULL
GROUP BY content_type ORDER BY chunk_count DESC;

CREATE VIEW v_entity_index AS
SELECT j.value AS entity, c.chunk_id, d.filename, c.heading
FROM chunks c
JOIN documents d ON c.doc_id = d.doc_id,
json_each(c.entities) j
WHERE c.entities IS NOT NULL AND c.entities != '[]'
ORDER BY j.value;

CREATE VIEW v_price_index AS
SELECT j.value AS price_ref, c.chunk_id, d.filename, c.heading
FROM chunks c
JOIN documents d ON c.doc_id = d.doc_id,
json_each(c.price_refs) j
WHERE c.price_refs IS NOT NULL AND c.price_refs != '[]'
ORDER BY j.value;

CREATE VIEW v_topic_index AS
SELECT j.value AS topic, COUNT(*) as chunk_count,
       GROUP_CONCAT(c.chunk_id) as chunk_ids
FROM chunks c, json_each(c.topics) j
WHERE c.topics IS NOT NULL AND c.topics != '[]'
GROUP BY j.value ORDER BY chunk_count DESC;

CREATE VIEW v_action_items AS
SELECT j.value AS action_item, c.chunk_id, d.filename, c.heading
FROM chunks c
JOIN documents d ON c.doc_id = d.doc_id,
json_each(c.action_items) j
WHERE c.action_items IS NOT NULL AND c.action_items != '[]';

CREATE VIEW v_xref_network AS
SELECT xr.relation_type, xr.similarity_score, xr.evidence,
       sc.chunk_id as src_id, sd.filename as src_file, sc.heading as src_heading,
       tc.chunk_id as tgt_id, td.filename as tgt_file, tc.heading as tgt_heading
FROM cross_references xr
JOIN chunks sc ON xr.source_chunk_id = sc.chunk_id
JOIN documents sd ON sc.doc_id = sd.doc_id
JOIN chunks tc ON xr.target_chunk_id = tc.chunk_id
JOIN documents td ON tc.doc_id = td.doc_id
ORDER BY xr.similarity_score DESC;
"""


def _split_oversized_chunks(chunks):
    """Split chunks that exceed MAX_CHUNK_CHARS into smaller pieces.

    Splits on paragraph boundaries (blank lines) first, then on single
    newlines, then hard-splits as a last resort.
    """
    result = []
    for chunk in chunks:
        if len(chunk["content"]) <= MAX_CHUNK_CHARS:
            result.append(chunk)
            continue

        # Try splitting on paragraph boundaries (double newline)
        paragraphs = re.split(r"\n\s*\n", chunk["content"])
        sub_chunks = []
        current = ""
        for para in paragraphs:
            if current and len(current) + len(para) + 2 > MAX_CHUNK_CHARS:
                sub_chunks.append(current.strip())
                current = para
            else:
                current = current + "\n\n" + para if current else para
        if current.strip():
            sub_chunks.append(current.strip())

        # If any sub-chunk is still too large, split on single newlines
        final_subs = []
        for sc in sub_chunks:
            if len(sc) <= MAX_CHUNK_CHARS:
                final_subs.append(sc)
                continue
            lines = sc.split("\n")
            current = ""
            for line in lines:
                if current and len(current) + len(line) + 1 > MAX_CHUNK_CHARS:
                    final_subs.append(current.strip())
                    current = line
                else:
                    current = current + "\n" + line if current else line
            if current.strip():
                final_subs.append(current.strip())

        # Last resort: hard-split any remaining oversized pieces
        truly_final = []
        for sc in final_subs:
            while len(sc) > MAX_CHUNK_CHARS:
                truly_final.append(sc[:MAX_CHUNK_CHARS])
                sc = sc[MAX_CHUNK_CHARS:]
            if sc.strip():
                truly_final.append(sc.strip())

        # Build chunk dicts — first piece keeps original heading, rest get " (cont.)"
        for i, content in enumerate(truly_final):
            heading = chunk["heading"] if i == 0 else f"{chunk['heading']} (cont.)"
            result.append({
                "heading": heading,
                "content": content,
                "line_start": chunk["line_start"],
                "line_end": chunk["line_end"],
            })

    return result


def chunk_document(filepath):
    with open(filepath, "r") as f:
        lines = [l.rstrip("\n") for l in f.readlines()]
    if not lines:
        return []

    # Skip YAML frontmatter (--- ... ---)
    content_start = 0
    if lines[0].strip() == "---":
        for i in range(1, len(lines)):
            if lines[i].strip() == "---":
                content_start = i + 1
                break

    heading_positions = []
    for i, line in enumerate(lines):
        if i < content_start:
            continue
        stripped = line.strip()
        if not stripped:
            continue
        m = NUMBERED_HEADING.match(stripped)
        if m:
            heading_positions.append((i, stripped))
            continue
        if MARKDOWN_HEADING.match(stripped):
            heading_positions.append((i, stripped.lstrip("#").strip()))
            continue
        for h in NON_NUMBERED_HEADINGS:
            if stripped.startswith(h):
                heading_positions.append((i, stripped))
                break

    if not heading_positions:
        title = lines[0].strip() if lines else os.path.basename(filepath)
        return _split_oversized_chunks([{"heading": title, "content": "\n".join(lines).strip(),
                 "line_start": 1, "line_end": len(lines)}])

    chunks = []
    first_heading_line = heading_positions[0][0]
    if first_heading_line > content_start:
        pre_content = "\n".join(lines[content_start:first_heading_line]).strip()
        if pre_content:
            first_line = next((l.strip() for l in lines[content_start:first_heading_line] if l.strip()), "Introduction")
            chunks.append({"heading": first_line, "content": pre_content,
                           "line_start": content_start + 1, "line_end": first_heading_line})

    for idx, (line_idx, heading) in enumerate(heading_positions):
        end_idx = heading_positions[idx + 1][0] if idx + 1 < len(heading_positions) else len(lines)
        content = "\n".join(lines[line_idx:end_idx]).strip()
        if content:
            chunks.append({"heading": heading, "content": content,
                           "line_start": line_idx + 1, "line_end": end_idx})
    return _split_oversized_chunks(chunks)
