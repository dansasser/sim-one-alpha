/**
 * Evidence ledger for the researcher worker's evidence-gated execution core.
 *
 * Ported from the shipped flue-research-agent (decision R2 lineage) and adapted
 * to the SIM-ONE Alpha researcher worker: retrieval stays the existing
 * shared web and GitHub retrieval boundary, and this ledger is the
 * discipline that binds every material claim to content actually retrieved.
 *
 * Research evidence is fetch-verified, not snippet-shaped. This ledger holds:
 *   - fetches: url -> {retrievedAt, contentDigest, contentLength} (+ content
 *     in memory for passage verification)
 *   - citations: a claim tied to a url with a passage that MUST appear in the
 *     retrieved content (verified) — or the claim is explicitly flagged
 *     unsupported (honesty path; padding citations is a defect)
 *   - claims: the material claims the report makes, each satisfied by a
 *     verified citation or an explicit unsupported flag
 *
 * The completion gate (gate()) refuses settlement unless every material claim
 * is satisfied. The ledger serializes to the JSON sidecar that sits next to the
 * markdown report (decision R3) — the artifact the QA verification gate checks.
 */
import { createHash } from 'node:crypto';

export interface FetchRecord {
  url: string;
  retrievedAt: string;
  contentDigest: string;
  contentLength: number;
  pageDigest?: string;
  excerpted?: boolean;
  content: string;
}

export interface Citation {
  id: string;
  url: string;
  claim: string;
  passage: string;
  status: 'verified';
  digestAtCite: string;
}

export interface Claim {
  id: string;
  text: string;
  citationIds: string[];
  unsupported: boolean;
}

export type GateIssue = {
  claimId: string;
  issue: string;
};

export type GateResult = {
  pass: boolean;
  issues: GateIssue[];
  citationCount: number;
  claimCount: number;
  unsupportedCount: number;
};

function normalize(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

/**
 * Serializable ledger document — what the durable research run record holds.
 * Kept JSON-shaped (maps become arrays) so the run store can persist it.
 */
export interface LedgerDoc {
  nextId: number;
  fetches: FetchRecord[];
  citations: Citation[];
  claims: Claim[];
}

export const EMPTY_LEDGER: LedgerDoc = {
  nextId: 1,
  fetches: [],
  citations: [],
  claims: [],
};

export class EvidenceLedger {
  private fetches = new Map<string, FetchRecord>();
  private citations: Citation[] = [];
  private claims: Claim[] = [];
  private nextId = 1;

  /** Rebuild from a persisted doc (run store -> working ledger). */
  static fromDoc(doc: LedgerDoc): EvidenceLedger {
    const ledger = new EvidenceLedger();
    ledger.nextId = doc.nextId ?? 1;
    for (const fetch of doc.fetches ?? []) ledger.fetches.set(fetch.url, { ...fetch });
    ledger.citations = (doc.citations ?? []).map((c) => ({ ...c }));
    ledger.claims = (doc.claims ?? []).map((c) => ({ ...c }));
    return ledger;
  }

  /** Working ledger -> persisted doc (run store write-back). */
  toDoc(): LedgerDoc {
    return {
      nextId: this.nextId,
      fetches: [...this.fetches.values()].map((f) => ({ ...f })),
      citations: this.citations.map((c) => ({ ...c })),
      claims: this.claims.map((c) => ({ ...c })),
    };
  }

  /** Record a successful fetch; returns the digest. */
  recordFetch(url: string, content: string, retrievedAt = new Date().toISOString(),
    pageDigest?: string, excerpted?: boolean): string {
    const digest = createHash('sha256').update(content).digest('hex');
    this.fetches.set(url, {
      url,
      retrievedAt,
      contentDigest: digest,
      contentLength: content.length,
      ...(pageDigest ? { pageDigest, excerpted: Boolean(excerpted) } : {}),
      content,
    });
    return digest;
  }

  getFetch(url: string): FetchRecord | undefined {
    return this.fetches.get(url);
  }

  /**
   * Cite a claim to a url with a supporting passage. The passage must appear
   * in the retrieved content for that url (whitespace-normalized). No fetch
   * for the url, or passage not present: a loud error — the agent fixes the
   * passage or flags the claim unsupported; it never books an unverified
   * citation.
   */
  cite(url: string, claim: string, passage: string): Citation {
    const fetch = this.fetches.get(url);
    if (!fetch) {
      throw new Error(
        `cite refused: no successful fetch recorded for ${url}. ` +
          'Retrieve this URL with web_research or github_research first — ' +
          'citations require retrieved content.',
      );
    }
    const needle = normalize(passage);
    if (needle.length === 0) throw new Error('cite refused: empty passage');
    if (!normalize(fetch.content).includes(needle)) {
      throw new Error(
        `cite refused: passage not found in retrieved content for ${url}. ` +
          'Correct the passage to what the page actually says, ' +
          'or declare the claim unsupported explicitly. Padding citations is a defect.',
      );
    }
    const citation: Citation = {
      id: `c${this.nextId++}`,
      url,
      claim,
      passage,
      status: 'verified',
      digestAtCite: fetch.contentDigest,
    };
    this.citations.push(citation);
    return citation;
  }

  /**
   * Declare a material claim. Satisfied by citation ids (verified citations)
   * or by unsupported: true (explicit honesty flag — the report will say the
   * claim is unsupported).
   */
  declareClaim(
    text: string,
    options: { citationIds?: string[]; unsupported?: boolean } = {},
  ): Claim {
    const citationIds = options.citationIds ?? [];
    for (const id of citationIds) {
      const citation = this.citations.find((c) => c.id === id);
      if (!citation) {
        throw new Error(`declareClaim refused: unknown citation id ${id}`);
      }
      if (normalize(citation.claim) !== normalize(text)) {
        throw new Error('declareClaim refused: repeat the exact claim used in web_cite.');
      }
    }
    if (!options.unsupported && citationIds.length === 0) {
      throw new Error(
        'declareClaim refused: a material claim needs at least one verified ' +
          'citation or an explicit unsupported flag.',
      );
    }
    const claim: Claim = {
      id: `q${this.nextId++}`,
      text,
      citationIds,
      unsupported: Boolean(options.unsupported),
    };
    this.claims.push(claim);
    return claim;
  }

  /** Completion gate: every material claim satisfied; ledger internally consistent. */
  gate(): GateResult {
    const issues: GateIssue[] = [];
    for (const claim of this.claims) {
      if (claim.unsupported) continue;
      if (claim.citationIds.length === 0) {
        issues.push({
          claimId: claim.id,
          issue: 'material claim has no citations and is not flagged unsupported',
        });
        continue;
      }
      for (const id of claim.citationIds) {
        const citation = this.citations.find((c) => c.id === id);
        if (!citation) {
          issues.push({ claimId: claim.id, issue: `citation ${id} missing from ledger` });
          continue;
        }
        if (normalize(citation.claim) !== normalize(claim.text)) {
          issues.push({ claimId: claim.id, issue: 'citation belongs to a different claim' });
        }
        const fetch = this.fetches.get(citation.url);
        if (!fetch) {
          issues.push({
            claimId: claim.id,
            issue: `citation ${id} points at ${citation.url} with no recorded fetch`,
          });
          continue;
        }
        if (!normalize(citation.passage) || !normalize(fetch.content).includes(normalize(citation.passage))) {
          issues.push({ claimId: claim.id, issue: 'cited passage missing from retrieved content' });
        }
        if (createHash('sha256').update(fetch.content).digest('hex') !== fetch.contentDigest) {
          issues.push({ claimId: claim.id, issue: 'retrieved content digest mismatch' });
        }
        if (fetch.contentDigest !== citation.digestAtCite) {
          issues.push({
            claimId: claim.id,
            issue: `citation ${id} digest mismatch (content refetched after citing)`,
          });
        }
      }
    }
    return {
      pass: issues.length === 0 && this.claims.length > 0,
      issues,
      citationCount: this.citations.length,
      claimCount: this.claims.length,
      unsupportedCount: this.claims.filter((c) => c.unsupported).length,
    };
  }

  /** JSON sidecar payload (decision R3): no raw page content, digests + passages only. */
  serialize(): object {
    return {
      fetches: [...this.fetches.values()].map(({ url, retrievedAt, contentDigest, contentLength, pageDigest, excerpted }) => ({
        ...(pageDigest ? { pageDigest, excerpted } : {}),
        url,
        retrievedAt,
        contentDigest,
        contentLength,
      })),
      citations: this.citations.map(({ id, url, claim, passage, digestAtCite }) => ({
        id,
        url,
        claim,
        passage,
        status: 'verified',
        digestAtCite,
      })),
      claims: this.claims.map(({ id, text, citationIds, unsupported }) => ({
        id,
        text,
        citationIds,
        unsupported,
      })),
      counts: {
        citations: this.citations.length,
        claims: this.claims.length,
        unsupported: this.claims.filter((c) => c.unsupported).length,
      },
    };
  }
}
