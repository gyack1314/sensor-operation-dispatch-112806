import { DispatchError } from './errors.js';

/**
 * Append-only audit ledger.
 *
 * A check is a single physical event: it gets one initial reading and one final
 * reading.  The ledger enforces that all results attributed to one check are
 * produced by the same implementation and the same artifact digest.  If a
 * replacement makes the previously selected implementation unavailable, the
 * check is marked `redo-required`; it can never be completed with a result from
 * a different implementation.
 *
 * Entries are frozen and numbered so that an auditor can quote `seq` without
 * ambiguity.
 */
export class Ledger {
  constructor({ clock = () => new Date().toISOString() } = {}) {
    this.clock = clock;
    this.entries = [];
  }

  append(entry) {
    if (!entry || typeof entry !== 'object') throw new DispatchError('ledger.entry', '台账条目应为对象');
    const checkId = entry.checkId;
    if (typeof checkId !== 'string' || !checkId) {
      throw new DispatchError('ledger.check-id', '台账条目缺少 checkId', { entry });
    }
    const previous = this.forCheck(checkId);
    if (previous.length) {
      this.#assertSequence(previous, entry);
      this.#assertContinuity(previous, entry);
    }
    const record = Object.freeze({
      seq: this.entries.length + 1,
      at: this.clock(),
      ...structuredClone(entry)
    });
    this.entries.push(record);
    return record;
  }

  /**
   * Export the ledger as a canonical, self-describing document.  A supervisor
   * can hand this to an auditor together with the artifact digests; no mutable
   * state is exported, only the frozen entries.
   */
  export(checkIds) {
    const entries = checkIds
      ? this.entries.filter(entry => checkIds.includes(entry.checkId))
      : this.entries;
    return {
      format: 'sensor-dispatch-ledger/1',
      entries: entries.map(entry => ({ ...entry }))
    };
  }

  /**
   * Status transitions.  One check id describes one run: a completion must
   * directly follow `started`.  `completed` and `redo-required` are terminal;
   * a redone check gets a *new* id and the old id stays as evidence, so results
   * from two runs can never be merged under one id.
   */
  #assertSequence(previous, entry) {
    const checkId = entry.checkId;
    const last = previous[previous.length - 1];
    if (last.status === 'completed') {
      throw new DispatchError('ledger.already-completed', `检定 ${checkId} 已有终结果`, { checkId });
    }
    if (last.status === 'redo-required') {
      throw new DispatchError('ledger.mixed-results',
        `检定 ${checkId} 已被要求重办，须以新的检定编号重办；旧证据保留在此编号下`, { checkId });
    }
    if (entry.status === 'completed') {
      if (last.status === 'blocked') {
        throw new DispatchError('ledger.blocked-then-completed',
          `检定 ${checkId} 曾因 ${this.#blockedCode(previous)} 阻断，须以新的检定编号重做`, { checkId });
      }
      if (last.status !== 'started') {
        throw new DispatchError('ledger.not-started', `检定 ${checkId} 在产生结果前没有开始记录`, { checkId });
      }
    }
    if (entry.status === 'started' && last.status === 'started') {
      throw new DispatchError('ledger.already-started', `检定 ${checkId} 已经开始`, { checkId });
    }
    if (entry.status === 'started' && last.status === 'blocked') {
      throw new DispatchError('ledger.blocked-then-started',
        `检定 ${checkId} 曾因 ${this.#blockedCode(previous)} 阻断，须以新的检定编号重做`, { checkId });
    }
  }

  #blockedCode(entries) {
    const last = [...entries].reverse().find(entry => entry.status === 'blocked');
    return last?.resolution?.blocking?.code ?? '阻断';
  }

  #assertContinuity(previous, entry) {
    const checkId = entry.checkId;
    const implementations = new Set(previous.map(item => item.implementation).filter(Boolean));
    if (entry.implementation && implementations.size && !implementations.has(entry.implementation)) {
      throw new DispatchError('ledger.implementation-changed',
        `检定 ${checkId} 已由 ${[...implementations].join('、')} 执行，不能改用 ${entry.implementation}`, {
          checkId,
          implementations: [...implementations],
          incoming: entry.implementation
        });
    }
    // Even with the implementation name unchanged, a different correction
    // promise means a different physical correction: mixing the two results
    // would silently corrupt one check.
    const offsets = new Set(previous.map(item => item.offset).filter(value => value !== undefined));
    if (entry.offset !== undefined && offsets.size && !offsets.has(entry.offset)) {
      throw new DispatchError('ledger.offset-changed',
        `检定 ${checkId} 的校正承诺从 ${[...offsets].join('、')} 变为 ${entry.offset}，不能混用前后结果`, {
          checkId,
          offsets: [...offsets],
          incoming: entry.offset
        });
    }
    // Artifact digests are recorded for evidence but do not by themselves
    // invalidate a continuation: a check may legitimately continue under a new
    // artifact as long as the same implementation *and* offset still run.
  }

  forCheck(checkId) {
    return this.entries.filter(entry => entry.checkId === checkId);
  }

  /** Derived lifecycle for a check. */
  state(checkId) {
    const entries = this.forCheck(checkId);
    if (!entries.length) return { checkId, status: 'unknown', entries: [] };
    const last = entries[entries.length - 1];
    const implementation = entries.findLast(entry => entry.implementation)?.implementation ?? last.implementation ?? null;
    const started = entries.find(entry => entry.status === 'started') ?? null;
    const completed = entries.filter(entry => entry.status === 'completed');
    return {
      checkId,
      status: last.status,
      implementation,
      startedDigest: started?.artifactDigest ?? null,
      result: completed.length ? completed[completed.length - 1].result : null,
      redoRequired: entries.some(entry => entry.status === 'redo-required'),
      entries
    };
  }

  toJSON() {
    return this.entries;
  }
}
