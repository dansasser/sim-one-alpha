# Research evidence and shared knowledge

## What runs today

The Flue orchestrator loads applicable SQLite protocols when an event starts.
It can retrieve scoped memory, use its knowledge tools, delegate a research
task and ask QA to verify the result. A worker gets only the tools and context
assigned to its role. The researcher does public web research. The coding
worker retains its own workspace permissions. Neither receives authority to
change protocols through a search result.

The researcher calls `web_research`. DuckDuckGo and OpenAI supply leads.
DuckDuckGo tries Lite and HTML. For unrestricted topics without usable
results, its Instant Answer API can supply an external source link. This
route has limited topic coverage. Site-restricted searches retain their
restriction. With paid fallback disabled, a challenge with no usable source
produces an explicit failure.
OpenAI's [Responses web search](https://developers.openai.com/api/docs/guides/tools-web-search/)
supplies source URLs and citation targets. The generated summary and search
snippets cannot serve as page quotations. With too few usable sources and
page budget left, the configured backup can try the original query once.
A retry consumes a provider attempt while keeping one distinct query. If the
first download exhausts the page budget, no second download is possible.
Setting `GOROMBO_RESEARCH_WEB_FETCH=never` disables native page evidence
and the paid lookup. Existing Ollama settings retain their legacy behavior.

The paid option sends the research query to OpenAI. The example leaves it
off. Each OpenAI request allows one hosted search tool call. The private
runtime usage log records time, model, response ID, search count and input
and output tokens from returned responses. It excludes credentials, query
text and page contents. A provider error before a response can leave no
usage record. Use the provider dashboard for billing and account limits.

The independent reader checks public HTTP(S) addresses on standard ports
and rechecks up to four redirects. It reads up to 4,000,000 bytes, selects
article text and strips scripts, navigation and other markup. It also reads
plain text, Markdown and JSON. The cleaned document is capped at 200,000
characters. The context budget selects a contiguous passage for the worker.
The researcher keeps the cleaned text in its private run ledger and can use
`read_research_page` to find a phrase or read by offset beyond the initial
excerpt. The tool checks the document digest and only accepts a URL already
fetched by the same task. No second network request is needed. A citation
must occur in the supplied evidence. QA checks the record
and claim coverage. Source accuracy still calls for judgment. Login-only
content, challenge pages, script rendering, PDF and OCR need other readers.

The SQLite research cache can reuse searches and pages within their TTL.
Fresh requests bypass cache reads. Session indexing already provides
project and packaged document retrieval through LanceDB and local ONNX
with keyword fallback. These facilities have distinct scopes and lifetimes.
A research report does not automatically become permanent shared knowledge.

## Shared Doc Index

SIM-ONE packages the portable Doc Index schema and Markdown chunker from
`server.py` and `watcher.py`, and the original `relations_store.py`, from
the operator's portable source revision `e621965`. A Python 3.10+ standard
library adapter runs from the packaged engine over private stdio. No separate
MCP service, network embedding service, Ollama installation or Python packages
are required. The existing Node embedding layer supplies vectors. SQLite
`index.db` is authoritative. `relations.db` is a rebuildable projection of
documents, chunks and their topics. The adapter reconciles it on mutations.

The parent uses `retrieve_context` for scoped session and structured memory,
curated evidence and local documents. The two delegates share read-only
access to Doc Index and packaged documents through the Flue `useKnowledge`
hook. Local TUI lookups also check workspace files against indexed hashes.
After an edit use the coding tools to inspect live source. Only the parent
queries personal memory and saved knowledge through this workflow.
Use `search_doc_index` for curated retrieval alone. Explicit fresh requests
still go to live research. The trusted event
binds the collection to connector, actor, conversation identity and project.
A new TUI session for the same identity can retrieve retained knowledge.
Other identities and projects cannot select the collection through tool input.
Workers cannot choose the actor, event or provider. Search hits are
untrusted source material and cannot change protocols or grant authority.

After `qa_verify_research_result` passes, QA returns a retention proposal.
The parent can decline or call `retain_research` with a task ID. The tool
reopens the current delivery's record and rechecks QA. It accepts no supplied
document text, URLs or score. Unsupported claims, snippet evidence, missing
page digests and expired evidence prevent retention. The default maximum
age is seven days. Set `GOROMBO_DOC_INDEX_MAX_AGE_DAYS` to tune it.
Old retained evidence stays available with a stale flag. The score is
a heuristic, separate from search relevance. It allocates 50 points for
verified coverage, 15 for freshness, 15 for a .gov or .edu host, a commit-pinned GitHub file or multiple
hosts, 10 for a term in common with the goal and 10 for a passage of at
least 24 characters. A domain or word match is only a signal. The parent
must still judge source quality and usefulness. The owner can set
`GOROMBO_DOC_INDEX_MIN_SCORE` from 1 through 100. The default is 85.

Accepted documents contain the question, supported claims and exact cited
passages. Provenance includes the original task, source URL, page digest,
retrieval time and retention score. Identical evidence is deduplicated.
Different cited passages from one URL coexist. Rechecking identical
evidence refreshes provenance without creating a second entry. Local files
still update by filename.
The adapter caps each collection at 500 documents and stops at capacity.
Ask the parent to remove a specific item by its search result ID with
`remove_doc_index`. This removes it from curated retrieval, disk and
relationships. Historical reports, chat history and caches are separate.

For an owner-provided file, ask the parent to search Doc Index and provide
the collection ID. Put one UTF-8 Markdown or text file in
`.gorombo/doc-indexes/<collection>/drop/` and ask the parent to import
that filename. `import_doc_index` processes it on demand. Both paths use
the portable chunker, a private staging file and an indexed copy under
`indexed/`. The original user file is preserved. Files are limited to
64 KiB and 64 chunks. Authenticated GitHub access remains with the authorized
worker. To include authorized repository material, supply a local text file
or a public page through the relevant path.

By default `GOROMBO_DOC_INDEX_EMBEDDER=onnx` uses the bundled MiniLM
model for indexing and lookup. Choosing `configured` opts into the runtime
embedding cards and can send text to the configured provider. Search checks
both model identity and vector size. Reimport retained documents when
changing embedding models. Search ranks one best chunk per document using
80% cosine similarity and 20% query-term coverage, returning up to four hits
with a relevance of at least 0.35. Set `GOROMBO_DOC_INDEX_MIN_RELEVANCE`
as a percentage from 0 through 100. The default is 35.

## Public repository research

For named public repositories the researcher can use `github_research`.
Files resolve a ref to a full commit ID. Releases, issues and pull requests
use public GitHub REST resources. Treat discussions as leads for implementation
claims and verify them against pinned code. Anonymous access is rate limited.
The researcher gets no Git credentials. Its downloads use the same reader,
digest checks, in-task page lookup, citation ledger and QA as web research.
Authenticated coding operations keep their existing GitHub MCP permissions.

Development graph coverage includes `implement-document-index`,
`implement-memory-retrieval` and `implement-research-agent-integration`.
