# Research evidence and shared knowledge

## What runs today

The Flue orchestrator loads applicable SQLite protocols when an event starts.
It can retrieve scoped memory, use its knowledge tools, delegate a research
task and ask QA to verify the result. A worker gets only the tools and context
assigned to its role. The researcher does public web research. The coding
worker retains its own workspace permissions. Neither receives authority to
change protocols through a search result.

The researcher calls `web_research`. DuckDuckGo and OpenAI supply leads.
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
The ledger records the document digest separately from the evidence excerpt
digest. A citation must occur in the supplied evidence. QA checks the record
and claim coverage. Source accuracy still calls for judgment. Login-only
content, challenge pages, script rendering, PDF and OCR need other readers.

The SQLite research cache can reuse searches and pages within their TTL.
Fresh requests bypass cache reads. Session indexing already provides
project and packaged document retrieval through LanceDB and local ONNX
with keyword fallback. These facilities have distinct scopes and lifetimes.
A research report does not automatically become permanent shared knowledge.

## Planned Doc Index integration

Track this under `implement-document-index`, `implement-memory-retrieval`
and `implement-research-agent-integration`. The portable index is pending.
Keep the existing hierarchy and avoid introducing another agent.

1. The orchestrator searches applicable shared knowledge before delegating
   when freshness and protocol rules permit reuse. Keep protocols, personal
   memory and curated documents separate. Apply project, actor and source
   scope before ranking or returning results. Pass selected evidence to a
   worker or grant scoped read access explicitly. Default to no direct access.
2. The researcher may propose a reusable item with the URL or local path,
   retrieval date, source version or digest, exact evidence, scope and score
   rationale. Public pages, authorized GitHub material and authorized local
   documents should use the same evidence contract. Score relevance, authority,
   freshness, independent support and novelty. Reject duplicates, stale items
   and low-value material. A search ranking alone cannot authorize retention.
3. Apply a configurable quality threshold to proposals. The orchestrator
   decides whether to retain, replace, reject or remove each item. Preserve
   provenance and review dates, supersede old copies and propagate removals
   to chunks, relationships and retrieval results.
4. Reuse the portable Doc Index drop-folder workflow. Approved documents
   go through `drop`, chunking, `index.db` and `indexed`. Keep
   `relations.db` rebuildable. Connect the bundled ONNX engine by default
   and allow a configured embedder. Use the same embedding model and
   dimensions for queries and documents. Reindex when they change. Keep
   language-model tagging separate from embedding and provider selection.

Acceptance requires a new session to answer from an approved source offline,
with provenance, and a worker outside the allowed scope to see nothing.
A duplicate should leave the item count unchanged. A removed or superseded
passage must stop appearing. Test these before enabling automatic proposals.
