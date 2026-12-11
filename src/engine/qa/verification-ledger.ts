/**
 * Verification ledger for the SIM-ONE Alpha QA verification gate.
 *
 * Ported from the shipped flue-qa-agent (decisions QA-2, QA-3, QA-5). The QA
 * gate is the orchestrator's evidence-gated verification step: it records what
 * it checked and what it concluded, and refuses an ungrounded verdict.
 *
 * The ledger holds:
 *   - checks: each verification run — a command check (exit code + output
 *     digest + bounded tail) or a source-verification record — with a boolean
 *     `passed` (did this check meet the goal's requirement for it).
 *   - verdict: pass / fail / inconclusive, with a rationale and the check ids
 *     that ground it. A verdict is only valid if it names real, resolved checks.
 *
 * A `fail` verdict is a complete, valid outcome: the gate's job is to determine
 * the verdict, not to make it pass. No raw output is stored — digests and
 * bounded tails only.
 */
import { createHash } from 'node:crypto';

/** The three verdict values (decision QA-3). */
export type Verdict = 'pass' | 'fail' | 'inconclusive';

/** How a check was performed. */
export type CheckMethod = 'command' | 'source';

export interface CheckRecord {
  id: string;
  /** Human label, e.g. "test suite" or "claim: v5 is the latest release". */
  name: string;
  method: CheckMethod;
  /** The command (method=command) or the url/claim it verifies (method=source). */
  command: string;
  /** Exit code for command checks; null for source records. */
  exitCode: number | null;
  /** Did this check meet the requirement? (A failing check is still recorded.) */
  passed: boolean;
  /** sha256 of the captured output / retrieved content. */
  outputDigest: string;
  /** Bounded tail of the output (or cited passage) — never the full output. */
  outputTail: string;
  ranAt: string;
}

export interface VerdictRecord {
  verdict: Verdict;
  /** Why this verdict, grounded in the recorded checks. */
  rationale: string;
  /** Check ids that support the verdict (must reference real, resolved checks). */
  groundingCheckIds: string[];
  recordedAt: string;
}

/** Serializable ledger document. */
export interface VerificationLedgerDoc {
  nextId: number;
  checks: CheckRecord[];
  verdict: VerdictRecord | null;
}

export const EMPTY_VERIFICATION_LEDGER: VerificationLedgerDoc = {
  nextId: 1,
  checks: [],
  verdict: null,
};

/** Output is digested over at most this many chars; the tail is bounded. */
const OUTPUT_CAP = 50_000;
const TAIL_CAP = 2_000;

export interface GateIssue {
  checkId: string;
  issue: string;
}

export type GateResult = {
  /** True when a verdict is recorded and its grounding is valid. */
  pass: boolean;
  issues: GateIssue[];
  /** Non-blocking inconsistencies surfaced for the operator (not refusals). */
  warnings: string[];
  checkCount: number;
  verdict: Verdict | null;
};

export class VerificationLedger {
  private checks: CheckRecord[] = [];
  private verdict: VerdictRecord | null = null;
  private nextId = 1;

  /** Rebuild from a persisted doc (state -> working ledger). */
  static fromDoc(doc: VerificationLedgerDoc): VerificationLedger {
    const ledger = new VerificationLedger();
    ledger.nextId = doc.nextId ?? 1;
    ledger.checks = (doc.checks ?? []).map((c) => ({ ...c }));
    ledger.verdict = doc.verdict
      ? { ...doc.verdict, groundingCheckIds: [...doc.verdict.groundingCheckIds] }
      : null;
    return ledger;
  }

  /** Working ledger -> persisted doc (state write-back). */
  toDoc(): VerificationLedgerDoc {
    return {
      nextId: this.nextId,
      checks: this.checks.map((c) => ({ ...c })),
      verdict: this.verdict
        ? { ...this.verdict, groundingCheckIds: [...this.verdict.groundingCheckIds] }
        : null,
    };
  }

  getCheck(id: string): CheckRecord | undefined {
    return this.checks.find((c) => c.id === id);
  }

  /** Number of checks recorded so far (budget + gate reads). */
  get checkCount(): number {
    return this.checks.length;
  }

  /** The currently recorded verdict, or null (report rendering). */
  get currentVerdict(): VerdictRecord | null {
    return this.verdict;
  }

  /** All recorded checks, as a read-only copy (report rendering). */
  get allChecks(): CheckRecord[] {
    return [...this.checks];
  }

  /**
   * Record a check. `output` is the full captured text (command stdout+stderr,
   * or retrieved content for a source record); it is digested and a bounded
   * tail is kept — the full output is never stored in the ledger.
   */
  recordCheck(
    input: {
      name: string;
      method: CheckMethod;
      command: string;
      exitCode: number | null;
      passed: boolean;
      output: string;
    },
    ranAt = new Date().toISOString(),
  ): CheckRecord {
    const name = input.name.trim();
    if (!name) throw new Error('recordCheck refused: empty check name');
    const capped =
      input.output.length > OUTPUT_CAP ? input.output.slice(0, OUTPUT_CAP) : input.output;
    const digest = createHash('sha256').update(capped).digest('hex');
    const tail = capped.length > TAIL_CAP ? capped.slice(-TAIL_CAP) : capped;
    const record: CheckRecord = {
      id: `ck${this.nextId++}`,
      name,
      method: input.method,
      command: input.command,
      exitCode: input.exitCode,
      passed: input.passed,
      outputDigest: digest,
      outputTail: tail,
      ranAt,
    };
    this.checks.push(record);
    return record;
  }

  /**
   * Record the verdict. Grounding is enforced: the verdict must name at least
   * one check, and every grounding id must reference a real, resolved check.
   * An ungrounded verdict is refused — the gate cannot talk its way past
   * missing evidence.
   */
  recordVerdict(input: {
    verdict: Verdict;
    rationale: string;
    groundingCheckIds: string[];
  }): VerdictRecord {
    if (!['pass', 'fail', 'inconclusive'].includes(input.verdict)) {
      throw new Error(
        `recordVerdict refused: unknown verdict '${String(input.verdict)}' (pass | fail | inconclusive)`,
      );
    }
    const rationale = input.rationale.trim();
    if (!rationale) throw new Error('recordVerdict refused: empty rationale');
    const grounding = input.groundingCheckIds ?? [];
    if (grounding.length === 0) {
      throw new Error(
        'recordVerdict refused: a verdict must be grounded in at least one check. ' +
          'Run the checks first — a verdict is never recorded on say-so.',
      );
    }
    for (const id of grounding) {
      if (!this.getCheck(id)) {
        throw new Error(
          `recordVerdict refused: grounding check id ${id} does not exist in the ledger.`,
        );
      }
    }
    const record: VerdictRecord = {
      verdict: input.verdict,
      rationale,
      groundingCheckIds: [...grounding],
      recordedAt: new Date().toISOString(),
    };
    this.verdict = record;
    return record;
  }

  /**
   * Verdict gate: a verdict is valid when recorded and grounded in real checks.
   * Also surfaces (as non-blocking warnings) any verdict that looks inconsistent
   * with its checks, so the operator sees it.
   */
  gate(): GateResult {
    const issues: GateIssue[] = [];
    const warnings: string[] = [];
    if (!this.verdict) {
      issues.push({ checkId: '', issue: 'no verdict recorded yet' });
      return { pass: false, issues, warnings, checkCount: this.checks.length, verdict: null };
    }
    for (const id of this.verdict.groundingCheckIds) {
      if (!this.getCheck(id)) {
        issues.push({ checkId: id, issue: 'grounding check missing from ledger' });
      }
    }
    // Non-blocking consistency signals.
    const failed = this.verdict.groundingCheckIds
      .map((id) => this.getCheck(id))
      .filter((c): c is CheckRecord => c !== undefined && !c.passed);
    if (this.verdict.verdict === 'pass' && failed.length > 0) {
      warnings.push(
        `a 'pass' verdict cites ${failed.length} failing check(s) (${failed.map((c) => c.id).join(', ')}) — review before trusting it`,
      );
    }
    if (this.verdict.verdict === 'fail' && failed.length === 0) {
      warnings.push("a 'fail' verdict cites no failing check — the rationale should name what failed");
    }
    return {
      pass: issues.length === 0,
      issues,
      warnings,
      checkCount: this.checks.length,
      verdict: this.verdict.verdict,
    };
  }

  /** JSON sidecar payload (decision QA-5): no raw output, digests + tails only. */
  serialize(): object {
    return {
      checks: this.checks.map(
        ({ id, name, method, command, exitCode, passed, outputDigest, outputTail, ranAt }) => ({
          id,
          name,
          method,
          command,
          exitCode,
          passed,
          outputDigest,
          outputTail,
          ranAt,
        }),
      ),
      verdict: this.verdict
        ? {
            verdict: this.verdict.verdict,
            rationale: this.verdict.rationale,
            groundingCheckIds: [...this.verdict.groundingCheckIds],
            recordedAt: this.verdict.recordedAt,
          }
        : null,
      counts: {
        checks: this.checks.length,
        commandChecks: this.checks.filter((c) => c.method === 'command').length,
        sourceChecks: this.checks.filter((c) => c.method === 'source').length,
        passed: this.checks.filter((c) => c.passed).length,
        failed: this.checks.filter((c) => !c.passed).length,
      },
    };
  }
}
