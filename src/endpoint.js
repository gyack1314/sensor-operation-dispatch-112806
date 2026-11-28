import { approvalMatches } from './approval.js';
import { verifySeal } from './canonical.js';
import { loadArtifact } from './compile.js';
import { DispatchError } from './errors.js';
import { Ledger } from './ledger.js';
import * as kernel from './portable/kernel.js';

/**
 * A terminal that can load a sealed artifact and run checks on it.
 *
 * `endpoint.resolve()` is a pure function of (artifact, pair, capabilities).  It
 * delegates to src/portable/kernel.js, the same code an embedded bench or a
 * browser can load, so an endpoint's verdict is reproducible off-line.
 *
 * The endpoint owns:
 *   - the capabilities it can actually decode (a pair may select an
 *     implementation this endpoint cannot run)
 *   - an append-only ledger of started/completed checks (evidence continuity)
 */
export class Endpoint {
  constructor({ name, capabilities = [], artifact, ledger = new Ledger(), clock } = {}) {
    if (typeof name !== 'string' || !name) throw new DispatchError('endpoint.name', '终端需要名称');
    if (!Array.isArray(capabilities) || capabilities.some(capability => typeof capability !== 'string')) {
      throw new DispatchError('endpoint.capabilities', `终端 ${name} 的能力清单应为字符串数组`, { host: name });
    }
    this.name = name;
    this.capabilities = [...new Set(capabilities)].sort();
    this.ledger = ledger;
    if (clock) this.ledger.clock = clock;
    this.artifact = null;
    this.loaded = null;
    this.artifactDigest = null;
    if (artifact !== undefined) this.load(artifact);
  }

  /**
   * Load (or hot-swap) an artifact.  Loading is all-or-nothing: a seal failure,
   * a mismatched approval, or a malformed table leaves the previous artifact in
   * place.
   */
  load(artifact, { approval } = {}) {
    const seal = verifySeal(artifact, '工件');
    if (!seal.ok) {
      throw new DispatchError('endpoint.artifact-rejected', seal.reason, { host: this.name });
    }
    if (approval !== undefined) {
      const match = approvalMatches(artifact, approval);
      if (!match.ok) {
        throw new DispatchError('endpoint.approval-rejected', match.reason, { host: this.name, ...match });
      }
    }
    const portable = kernel.verifyIntegrity(artifact);
    if (!portable.ok) {
      throw new DispatchError('endpoint.artifact-rejected',
        '可移植内核无法验证工件：' + portable.reason, { host: this.name });
    }
    const loaded = loadArtifact(artifact);
    this.artifact = artifact;
    this.artifactDigest = seal.digest;
    this.loaded = loaded;
    return { digest: seal.digest, methods: loaded.registry.methods.length };
  }

  /** Resolve a pair without running anything. */
  resolve(request) {
    this.#requireArtifact();
    if (!request || typeof request !== 'object' || Array.isArray(request)) {
      throw new DispatchError('endpoint.request', '分派请求应为对象');
    }
    try {
      return kernel.resolve(this.artifact, {
        pair: request.pair,
        host: this.name,
        capabilities: request.capabilities === undefined || request.capabilities === null
          ? this.capabilities
          : request.capabilities
      });
    } catch (error) {
      // The portable kernel raises plain Errors with stable codes so it can run
      // without this module; promote them into the tool's error type here.
      if (error instanceof DispatchError) throw error;
      throw new DispatchError(error.code ?? 'endpoint.resolve', error.message, { cause: error });
    }
  }

  /**
   * Start a check: resolve, apply the initial reading, and record the chosen
   * implementation.  A blocked resolution is recorded as evidence and returns
   * the blocking report instead of a result.
   */
  start({ checkId, pair, reading, capabilities }) {
    this.#requireArtifact();
    this.#requireCheckId(checkId);
    if (typeof reading !== 'number' || !Number.isFinite(reading)) {
      throw new DispatchError('endpoint.reading', '初读数应为有限数值', { checkId });
    }
    if (this.ledger.state(checkId).status === 'started') {
      throw new DispatchError('endpoint.already-started', `检定 ${checkId} 已经开始，应使用 finish 提交终读数`, { checkId });
    }
    const priorState = this.ledger.state(checkId).status;
    if (priorState === 'completed' || priorState === 'redo-required' || priorState === 'blocked') {
      throw new DispatchError('endpoint.terminal-check',
        `检定 ${checkId} 已处于 ${priorState}，重办须使用新的检定编号`, { checkId });
    }
    const resolution = this.resolve({ pair, capabilities });
    const base = { checkId, pair: resolution.pair, host: this.name, artifactDigest: this.artifactDigest, resolution };
    if (resolution.execution !== 'runnable') {
      return this.ledger.append({ ...base, status: 'blocked' });
    }
    const outcome = kernel.apply(this.artifact, resolution.selected.implementation, reading);
    return this.ledger.append({
      ...base,
      status: 'started',
      implementation: outcome.implementation,
      signature: resolution.selected.signature,
      offset: outcome.offset,
      initialReading: outcome.reading,
      initialResult: outcome.result
    });
  }

  /**
   * Finish a check.  The stored implementation is reused verbatim: the current
   * artifact is only consulted to prove that implementation (and its offset)
   * still exists.  If it no longer does, the check is marked redo-required
   * instead of being silently re-dispatched.
   */
  finish({ checkId, reading, capabilities }) {
    this.#requireArtifact();
    this.#requireCheckId(checkId);
    const state = this.ledger.state(checkId);
    if (!state.implementation || !state.entries.some(entry => entry.status === 'started')) {
      throw new DispatchError('endpoint.not-started', `检定 ${checkId} 尚未由本终端开始`, { checkId, host: this.name });
    }
    if (typeof reading !== 'number' || !Number.isFinite(reading)) {
      throw new DispatchError('endpoint.reading', '终读数应为有限数值', { checkId });
    }
    const available = capabilities ?? this.capabilities;
    const method = this.artifact.methods.find(item => item.implementation === state.implementation);
    const legacy = this.artifact.legacy?.[state.implementation];
    if (!method && !legacy) {
      return this.#redo(checkId, state, {
        reason: 'implementation-missing',
        detail: `替换后工件不再包含 ${state.implementation}，已开始的检定不能换用其他实现补完`
      });
    }
    if (!method && legacy && !legacy.allowedChecks.includes(checkId)) {
      return this.#redo(checkId, state, {
        reason: 'check-not-retained',
        detail: `新工件保留 ${state.implementation}，但未授权检定 ${checkId} 继续`
      });
    }
    const needs = method?.needs ?? legacy?.needs ?? [];
    const missing = needs.filter(capability => !available.includes(capability));
    if (missing.length) {
      return this.ledger.append({
        checkId,
        pair: state.entries[0]?.pair,
        host: this.name,
        status: 'blocked',
        artifactDigest: this.artifactDigest,
        implementation: state.implementation,
        evidence: this.ledger.forCheck(checkId).map(entry => entry.seq),
        resolution: {
          execution: 'blocked',
          blocking: {
            code: 'capability-missing',
            message: `${state.implementation} 需要终端解码 ${missing.join('、')}，但主机 ${this.name} 不具备该能力`,
            missing,
            required: [...needs],
            available: [...available]
          }
        }
      });
    }
    const offset = method?.offset ?? legacy?.offset;
    const previousOffsets = new Set(this.ledger.forCheck(checkId)
      .map(entry => entry.offset).filter(value => value !== undefined));
    if (previousOffsets.size && !previousOffsets.has(offset)) {
      return this.#redo(checkId, state, {
        reason: 'correction-promise-changed',
        detail: `${state.implementation} 的校正承诺从 ${[...previousOffsets].join('、')} 变为 ${offset}，不能混用同一次检定的前后结果`
      });
    }
    const outcome = kernel.apply(this.artifact, state.implementation, reading);
    return this.ledger.append({
      checkId,
      pair: state.entries[0]?.pair,
      host: this.name,
      status: 'completed',
      artifactDigest: this.artifactDigest,
      implementation: outcome.implementation,
      offset: outcome.offset,
      reading: outcome.reading,
      result: outcome.result
    });
  }

  #redo(checkId, state, { reason, detail }) {
    const evidence = this.ledger.forCheck(checkId);
    return this.ledger.append({
      checkId,
      pair: state.entries[0]?.pair,
      host: this.name,
      status: 'redo-required',
      artifactDigest: this.artifactDigest,
      reason,
      implementation: state.implementation,
      detail,
      evidence: evidence.map(entry => entry.seq)
    });
  }

  /**
   * Continue a check that was started under a different (old) artifact.  The
   * old implementation is only usable if the new artifact explicitly retains it
   * (legacy section) *and* names this check among its allowed in-flight checks.
   */
  carryOver({ checkId, reading, previous }) {
    this.#requireArtifact();
    this.#requireCheckId(checkId);
    if (!previous || typeof previous !== 'object') {
      throw new DispatchError('endpoint.carry-over', `检定 ${checkId} 缺少原记录`);
    }
    if (this.ledger.forCheck(checkId).length) {
      throw new DispatchError('endpoint.carry-over', `检定 ${checkId} 已在本终端有记录，不能重复引入`);
    }
    const name = previous.implementation;
    if (typeof name !== 'string' || !name) {
      throw new DispatchError('endpoint.carry-over', `检定 ${checkId} 的原记录没有实现名`);
    }
    const sealed = this.artifact.legacy?.[name];
    if (!sealed) {
      return this.ledger.append({
        checkId,
        pair: previous.pair,
        host: this.name,
        status: 'redo-required',
        artifactDigest: this.artifactDigest,
        reason: 'legacy-not-retained',
        implementation: name,
        detail: `新工件未保留 ${name}，检定 ${checkId} 必须重办`,
        evidence: previous.evidence ?? []
      });
    }
    if (!sealed.allowedChecks.includes(checkId)) {
      return this.ledger.append({
        checkId,
        pair: previous.pair,
        host: this.name,
        status: 'redo-required',
        artifactDigest: this.artifactDigest,
        reason: 'check-not-retained',
        implementation: name,
        detail: `新工件保留 ${name}，但未授权检定 ${checkId} 继续`,
        evidence: previous.evidence ?? []
      });
    }
    const missing = sealed.needs.filter(capability => !this.capabilities.includes(capability));
    if (missing.length) {
      return this.ledger.append({
        checkId,
        pair: previous.pair,
        host: this.name,
        status: 'blocked',
        artifactDigest: this.artifactDigest,
        implementation: name,
        resolution: {
          execution: 'blocked',
          blocking: {
            code: 'capability-missing',
            message: `在途实现 ${name} 需要 ${missing.join('、')}，但 ${this.name} 不具备`,
            missing,
            required: [...sealed.needs],
            available: [...this.capabilities]
          }
        }
      });
    }
    if (typeof reading !== 'number' || !Number.isFinite(reading)) {
      throw new DispatchError('endpoint.reading', '终读数应为有限数值', { checkId });
    }
    return this.ledger.append({
      checkId,
      pair: previous.pair,
      host: this.name,
      status: 'completed',
      artifactDigest: this.artifactDigest,
      carriedFrom: {
        implementation: name,
        artifactDigest: previous.artifactDigest ?? null,
        initialReading: previous.initialReading ?? null,
        initialResult: previous.initialResult ?? null,
        evidence: previous.evidence ?? []
      },
      implementation: name,
      offset: sealed.offset,
      reading,
      result: reading + sealed.offset
    });
  }

  #requireArtifact() {
    if (!this.artifact) throw new DispatchError('endpoint.no-artifact', `终端 ${this.name} 尚未装载工件`, { host: this.name });
  }

  #requireCheckId(checkId) {
    if (typeof checkId !== 'string' || !checkId) {
      throw new DispatchError('endpoint.check-id', '检定需要非空 checkId', { host: this.name });
    }
  }
}

export { Ledger };
