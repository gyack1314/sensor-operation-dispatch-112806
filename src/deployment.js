import { createApproval } from './approval.js';
import { buildArtifact, loadArtifact } from './compile.js';
import { DispatchError } from './errors.js';
import { parseEditSpec, validateDeploymentConfig } from './deployment-config.js';
import { compileRegistry } from './registry.js';
import * as kernel from './portable/kernel.js';

const RUNNABLE = 'runnable';

/** Build one generation of the bench from a base registry plus edits. */
export function buildGeneration({
  baseRegistry,
  edits = {},
  implementations,
  equivalences = [],
  inFlight = [],
  legacy = {},
  retentionPolicy = 'retain-started',
  label
}) {
  const artifact = buildArtifact({
    base: baseRegistry,
    edits,
    implementations,
    equivalences,
    inFlight,
    legacy,
    metadata: { generation: label, retentionPolicy }
  });
  return { artifact, loaded: loadArtifact(artifact), label, retentionPolicy };
}

/** Summary of the kernel's decision for one pair on one host. */
export function summarise(artifact, host, capabilities, pair) {
  const resolution = kernel.resolve(artifact, { pair, host, capabilities });
  const selected = resolution.selected ?? null;
  return {
    pair: [...pair],
    host,
    resolution: resolution.resolution,
    execution: resolution.execution,
    blockingCode: resolution.blocking?.code ?? null,
    implementation: selected?.implementation ?? null,
    offset: selected?.offset ?? null,
    signature: selected?.signature ?? null,
    needs: selected?.needs ?? [],
    maximal: resolution.maximal.map(method => method.implementation),
    applicable: resolution.applicable.map(method => method.implementation),
    blocking: resolution.blocking ?? null,
    capabilities: [...capabilities]
  };
}

/**
 * Two implementations are interchangeable for a pair only when an artifact
 * explicitly declares them equivalent *and* their correction promises match
 * (same offset).  Merely producing the same reading on one occasion is not
 * equivalence.
 */
export function makeEquivalenceCheck(...artifacts) {
  const tables = artifacts.map(artifact => {
    const byName = new Map(artifact.methods.map(method => [method.implementation, method]));
    const groups = (artifact.equivalences ?? []).map(group => new Set(group));
    return { byName, groups };
  });
  return (a, b) => {
    if (a === b) return true;
    return tables.some(({ byName, groups }) => {
      const left = byName.get(a);
      const right = byName.get(b);
      if (!left || !right || left.offset !== right.offset) return false;
      return groups.some(group => group.has(a) && group.has(b));
    });
  };
}

/**
 * Classify one pair across a base→next transition.
 *
 *   unchanged     same implementation, same correction promise
 *   equivalent    different implementation, explicitly declared equivalent
 *   gained        was blocked, now runnable
 *   lost          was runnable, now blocked
 *   changed       runnable before and after with a different promise; the old
 *                 guarantee no longer applies
 *   still-blocked / still-none  blocked before and after
 */
export function classifyTransition(before, after, equivalent) {
  if (before.execution === RUNNABLE && after.execution === RUNNABLE) {
    if (before.implementation === after.implementation && before.offset === after.offset) {
      return { status: 'unchanged', reason: `${before.implementation} 保持不变` };
    }
    if (equivalent(before.implementation, after.implementation)) {
      return {
        status: 'equivalent',
        reason: `${before.implementation} → ${after.implementation}，两者已声明等价（校正承诺相同）`
      };
    }
    return {
      status: 'changed',
      reason: `${before.implementation}（${before.offset}）→ ${after.implementation}（${after.offset}），校正承诺发生变化`
    };
  }
  if (before.execution === RUNNABLE) {
    return {
      status: 'lost',
      reason: `原来由 ${before.implementation} 执行，现在被阻断（${after.blockingCode ?? after.resolution}）`
    };
  }
  if (after.execution === RUNNABLE) {
    return { status: 'gained', reason: `原被阻断，现在由 ${after.implementation} 执行` };
  }
  if (before.resolution === 'none' && after.resolution === 'none') {
    return { status: 'still-none', reason: '前后都没有覆盖的实现' };
  }
  return {
    status: 'still-blocked',
    reason: `前后均被阻断（${before.blockingCode ?? before.resolution} → ${after.blockingCode ?? after.resolution}）`
  };
}

/** Trait names in declaration order. */
export function traitNames(artifact) {
  return artifact.traits.map(trait => trait.name);
}

/**
 * Compare two generations for every host and every ordered pair of declared
 * device traits.  The full matrix is intentional: "which pairs lost their
 * guarantee" must not depend on which pairs happened to be queried.
 */
export function transitionReport(beforeArtifact, afterArtifact, { hosts, pairs }) {
  const equivalent = makeEquivalenceCheck(beforeArtifact, afterArtifact);
  const byHost = {};
  const totals = { unchanged: 0, equivalent: 0, gained: 0, lost: 0, changed: 0, 'still-blocked': 0, 'still-none': 0 };
  const lostGuarantees = [];
  const smooth = [];
  for (const [host, capabilities] of Object.entries(hosts)) {
    const rows = [];
    for (const pair of pairs) {
      const before = summarise(beforeArtifact, host, capabilities, pair);
      const after = summarise(afterArtifact, host, capabilities, pair);
      const classification = classifyTransition(before, after, equivalent);
      const row = { pair: [...pair], ...classification, before, after };
      rows.push(row);
      totals[classification.status] += 1;
      if (classification.status === 'lost' || classification.status === 'changed') {
        lostGuarantees.push({ host, ...row });
      }
      if (classification.status === 'gained' || classification.status === 'equivalent') {
        smooth.push({ host, ...row });
      }
    }
    byHost[host] = rows;
  }
  return { byHost, totals, lostGuarantees, smooth };
}

/**
 * Plan what happens to checks already started under the base artifact.
 *
 *   continue       the selected implementation survives (in the table, or
 *                  explicitly retained for this check), with the same offset
 *   redo-required  it is gone, or its correction promise changed; evidence is
 *                  kept and the check must be redone from scratch
 *   blocked        it survives but this endpoint cannot decode a needed
 *                  capability
 *
 * A started check is never re-dispatched to a different implementation.
 */
export function planInFlight(baseArtifact, nextArtifact, queued, { hosts = {}, retentionPolicy = 'retain-started' } = {}) {
  const nextMethods = new Map(nextArtifact.methods.map(method => [method.implementation, method]));
  const baseMethods = new Map(baseArtifact.methods.map(method => [method.implementation, method]));
  const nextSeal = kernel.artifactDigest(nextArtifact);
  return queued.map(entry => {
    const original = baseMethods.get(entry.implementation);
    if (!original) {
      throw new DispatchError('deployment.queued',
        `在途作业 ${entry.id} 引用的实现 ${entry.implementation} 不在基础工件中`, { check: entry.id });
    }
    const evidence = {
      check: entry.id,
      pair: [...entry.pair],
      host: entry.host,
      implementation: entry.implementation,
      oldResult: entry.oldResult,
      offset: original.offset,
      impliedInitialReading: entry.oldResult - original.offset,
      sourceArtifactDigest: kernel.artifactDigest(baseArtifact),
      targetArtifactDigest: nextSeal,
      sourceDeclaration: original.declaration ?? null
    };
    const survived = nextMethods.get(entry.implementation);
    const legacyEntry = nextArtifact.legacy?.[entry.implementation] ?? null;
    const survivingOffset = survived?.offset ?? legacyEntry?.offset;
    const survivingNeeds = survived?.needs ?? legacyEntry?.needs ?? [];

    if (survivingOffset === undefined) {
      return {
        check: entry.id,
        status: 'redo-required',
        reason: 'implementation-removed',
        detail: retentionPolicy === 'remove-before-final-reading'
          ? `替换模式 ${retentionPolicy} 在终读数前移除 ${entry.implementation}，检定 ${entry.id} 必须重办`
          : `替换后 ${entry.implementation} 不可再用，检定 ${entry.id} 必须重办`,
        evidence,
        cannotSubstitute: [...nextMethods.keys()].filter(name => name !== entry.implementation)
      };
    }
    if (survivingOffset !== original.offset) {
      return {
        check: entry.id,
        status: 'redo-required',
        reason: 'correction-promise-changed',
        detail: `${entry.implementation} 的校正承诺由 ${original.offset} 变为 ${survivingOffset}，检定 ${entry.id} 不能混用前后结果`,
        evidence
      };
    }
    const capabilities = hosts[entry.host];
    if (Array.isArray(capabilities)) {
      const missing = survivingNeeds.filter(capability => !capabilities.includes(capability));
      if (missing.length) {
        return {
          check: entry.id,
          status: 'blocked',
          reason: 'capability-missing',
          detail: `${entry.implementation} 仍可用，但主机 ${entry.host} 缺少 ${missing.join('、')}`,
          evidence,
          missing
        };
      }
    }
    return {
      check: entry.id,
      status: 'continue',
      detail: survived
        ? `${entry.implementation} 仍在分派表中，按原实现继续（${survivingOffset}）`
        : `${entry.implementation} 已从分派表移除，但作为在途保留实现继续（${survivingOffset}）`,
      offset: survivingOffset,
      legacy: Boolean(legacyEntry),
      evidence
    };
  });
}

/**
 * Build legacy entries for a replacement artifact.  Only checks that were
 * actually in flight and used a removed implementation are authorised.  Other
 * checks can never re-activate the old implementation, so the old promise
 * cannot leak into new work.
 */
export function legacyFor(baseArtifact, removedImplementations, queued) {
  const legacy = {};
  for (const name of removedImplementations) {
    const method = baseArtifact.methods.find(item => item.implementation === name);
    if (!method) continue;
    const allowedChecks = queued
      .filter(entry => entry.implementation === name)
      .map(entry => entry.id)
      .sort();
    if (!allowedChecks.length) continue;
    legacy[name] = {
      parameters: [...method.parameters],
      needs: [...method.needs],
      offset: method.offset,
      allowedChecks
    };
  }
  return legacy;
}

/**
 * Compile a deployment input bundle into every generation, the transition
 * reviews, the in-flight plans and the query matrix.
 */
export function compileDeployment({ registryText, deployment, source = 'inputs' }) {
  validateDeploymentConfig(deployment, `${source}/deployment.json`);
  const baseRegistry = compileRegistry(registryText, `${source}/registry.dispatch`);
  const implementations = deployment.implementations;
  const hosts = deployment.hosts;
  const equivalences = deployment.equivalences ?? [];
  const queued = deployment.queued ?? [];
  const upgradeEdits = deployment.upgrade ? parseEditSpec(deployment.upgrade, `${source}/deployment.json.upgrade`) : null;
  const replacementEdits = deployment.replacement
    ? parseEditSpec(deployment.replacement, `${source}/deployment.json.replacement`)
    : null;
  const modes = deployment.replacementModes ?? ['retain-started'];

  const generations = {};
  const loaded = {};
  const base = buildGeneration({ baseRegistry, implementations, equivalences, label: 'base' });
  generations.base = base.artifact;
  loaded.base = base.loaded;

  if (upgradeEdits) {
    const upgrade = buildGeneration({ baseRegistry, edits: upgradeEdits, implementations, equivalences, label: 'upgrade' });
    generations.upgrade = upgrade.artifact;
    loaded.upgrade = upgrade.loaded;
  }

  const inFlightRecords = queued.map(entry => ({
    id: entry.id,
    pair: [...entry.pair],
    host: entry.host,
    implementation: entry.implementation,
    oldResult: entry.oldResult
  }));

  // `upgrade` must be applied together with the replacement when both are
  // present; otherwise a supervisor could load the replacement over a bench
  // still running the base generation's upgrade and silently drop the vendor
  // extension.  The combined generation is the only one carrying both.
  if (replacementEdits) {
    for (const mode of modes) {
      const legacy = mode === 'retain-started'
        ? legacyFor(base.artifact, replacementEdits.removeMethods, queued)
        : {};
      const key = mode === 'retain-started' ? 'replacement' : 'replacementStrict';
      const generation = buildGeneration({
        baseRegistry,
        edits: replacementEdits,
        implementations,
        equivalences,
        inFlight: inFlightRecords,
        legacy,
        retentionPolicy: mode,
        label: key
      });
      generations[key] = generation.artifact;
      loaded[key] = generation.loaded;
    }
  }

  if (upgradeEdits && replacementEdits && modes.includes('retain-started')) {
    const combinedEdits = {
      addTraits: [...upgradeEdits.addTraits, ...replacementEdits.addTraits],
      addMethods: [...upgradeEdits.addMethods, ...replacementEdits.addMethods],
      removeMethods: [...new Set([...upgradeEdits.removeMethods, ...replacementEdits.removeMethods])],
      removeTraits: [],
      replaceTraits: false
    };
    const legacy = legacyFor(base.artifact, combinedEdits.removeMethods, queued);
    const generation = buildGeneration({
      baseRegistry,
      edits: combinedEdits,
      implementations,
      equivalences,
      inFlight: inFlightRecords,
      legacy,
      retentionPolicy: 'retain-started',
      label: 'combined'
    });
    generations.combined = generation.artifact;
    loaded.combined = generation.loaded;
  }

  const pairs = cartesian(traitNames(base.artifact));
  const transitions = {};
  const inFlight = {};
  for (const [key, artifact] of Object.entries(generations)) {
    if (key === 'base') continue;
    transitions[`base->${key}`] = transitionReport(base.artifact, artifact, { hosts, pairs });
    const policy = loaded[key].metadata?.retentionPolicy ?? 'retain-started';
    inFlight[`base->${key}`] = planInFlight(base.artifact, artifact, queued, { hosts, retentionPolicy: policy });
  }

  const queries = {};
  for (const [host, capabilities] of Object.entries(hosts)) {
    queries[host] = {};
    for (const pair of deployment.queries ?? []) {
      const key = pair.join('+');
      queries[host][key] = {};
      for (const [generation, artifact] of Object.entries(generations)) {
        queries[host][key][generation] = summarise(artifact, host, capabilities, pair);
      }
    }
  }

  const digests = Object.fromEntries(Object.entries(generations).map(([key, artifact]) => [key, kernel.artifactDigest(artifact)]));
  const report = {
    format: 'sensor-dispatch-review/1',
    source,
    operation: base.artifact.operation,
    digests,
    traits: base.artifact.traits,
    hosts,
    queries,
    transitions,
    inFlight,
    queued,
    implementations,
    // Lead with the two questions a supervisor actually asks.  The full
    // matrices above remain available for audit.
    answers: {
      lostGuarantees: Object.fromEntries(Object.entries(transitions).map(([key, value]) => [
        key,
        value.lostGuarantees.map(row => ({
          host: row.host,
          pair: row.pair,
          status: row.status,
          reason: row.reason,
          before: `${row.before.implementation ?? row.before.resolution}（${row.before.offset ?? '-'}）`,
          after: `${row.after.implementation ?? row.after.resolution}（${row.after.offset ?? '-'}）`,
          beforeBlocking: row.before.blockingCode,
          afterBlocking: row.after.blockingCode
        }))
      ])),
      smooth: Object.fromEntries(Object.entries(transitions).map(([key, value]) => [
        key,
        value.smooth.map(row => ({
          host: row.host,
          pair: row.pair,
          status: row.status,
          reason: row.reason
        }))
      ])),
      inFlight: Object.fromEntries(Object.entries(inFlight).map(([key, value]) => [
        key,
        value.map(item => ({
          check: item.check,
          status: item.status,
          detail: item.detail,
          evidence: item.evidence
        }))
      ]))
    }
  };
  return { baseRegistry, base, generations, loaded, transitions, inFlight, queries, report, hosts, queued };
}

function cartesian(names) {
  const pairs = [];
  for (const first of names) {
    for (const second of names) pairs.push([first, second]);
  }
  return pairs;
}

/** Create a sealed approval for one generation (optionally with a review). */
export function approveGeneration(artifact, { by, note, clock, replacements } = {}) {
  return createApproval(artifact, { by, note, clock, replacements });
}

export { buildArtifact, loadArtifact, kernel };
