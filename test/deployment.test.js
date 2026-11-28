import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

import { compileDeployment } from '../src/deployment.js';
import { Endpoint } from '../src/endpoint.js';

const registryText = await readFile(new URL('../inputs/registry.dispatch', import.meta.url), 'utf8');
const deployment = JSON.parse(await readFile(new URL('../inputs/deployment.json', import.meta.url), 'utf8'));

const compiled = compileDeployment({ registryText, deployment, source: 'inputs' });
const clock = () => '2026-11-28T00:00:00.000Z';

function endpoint(generation, host) {
  return new Endpoint({
    name: host,
    capabilities: deployment.hosts[host],
    artifact: compiled.generations[generation],
    clock
  });
}

test('基础代次精确复现输入资料中的四个查询', () => {
  const cart = endpoint('base', 'cart');
  const desk = endpoint('base', 'desk');
  const node = pair => pair.join('+');

  const expected = {
    'SmartTemp+LabRef': ['ambiguous', 'blocked'],
    'SmartTemp+Reference': ['unique', 'blocked'],
    'Digital+LabRef': ['unique', 'runnable'],
    'Digital+Reference': ['unique', 'runnable']
  };
  for (const uid of deployment.queries) {
    const key = node(uid);
    const onCart = cart.resolve({ pair: uid });
    const onDesk = desk.resolve({ pair: uid });
    assert.equal(onCart.resolution, expected[key][0], 'cart ' + key);
    assert.equal(onCart.execution, expected[key][1], 'cart ' + key);
    assert.equal(onDesk.resolution, expected[key][0], 'desk ' + key);
    if (key === 'SmartTemp+Reference') {
      // desk can decode signedTemp, cart cannot: same selection, different
      // execution.  The cart must never fall back to the generic `base`.
      assert.equal(onDesk.execution, 'runnable');
      assert.equal(onDesk.selected.implementation, 'thermo');
      assert.equal(onCart.selected.implementation, 'thermo');
      assert.equal(onCart.blocking.code, 'capability-missing');
      assert.deepEqual(onCart.blocking.fallbackForbidden.map(m => m.implementation), ['base']);
    }
    if (key === 'SmartTemp+LabRef') {
      assert.deepEqual(onDesk.maximal.map(m => m.implementation).sort(), ['lab', 'thermo']);
      const conflict = onDesk.blocking.conflicts[0];
      assert.deepEqual(
        conflict.parameters.map(parameter => [parameter.position, parameter.moreSpecific, parameter.winnerTrait]),
        [[0, 'thermo', 'Temp'], [1, 'lab', 'LabRef']]
      );
    }
  }
});

test('厂商扩展 joint 只修掉 SmartTemp+LabRef，不改变其他组合', () => {
  const base = compiled.transitions['base->upgrade'];
  const gainedPairs = new Set(base.smooth.map(row => row.host + '@' + row.pair.join('+')).sort());
  assert.deepEqual([...gainedPairs].sort(), [
    'desk@SmartTemp+LabRef',
    'desk@Temp+LabRef'
  ]);
  assert.equal(base.lostGuarantees.length, 0);
  const upgradeCart = endpoint('upgrade', 'cart');
  const upgradeDesk = endpoint('upgrade', 'desk');
  // joint needs both signedTemp and labFrame: only desk can run it.
  assert.equal(upgradeCart.resolve({ pair: ['SmartTemp', 'LabRef'] }).execution, 'blocked');
  assert.equal(upgradeCart.resolve({ pair: ['SmartTemp', 'LabRef'] }).blocking.code, 'capability-missing');
  assert.equal(upgradeDesk.resolve({ pair: ['SmartTemp', 'LabRef'] }).selected.implementation, 'joint');
  assert.equal(upgradeDesk.resolve({ pair: ['SmartTemp', 'Reference'] }).selected.implementation, 'thermo');
});

test('替换 thermo 为 thermo2 改变了两个组合的校正承诺', () => {
  const replacement = compiled.transitions['base->replacement'];
  const changed = replacement.lostGuarantees
    .map(row => row.host + '@' + row.pair.join('+') + ':' + row.before.implementation + '→' + row.after.implementation)
    .sort();
  assert.deepEqual(changed, [
    'desk@SmartTemp+Reference:thermo→thermo2',
    'desk@Temp+Reference:thermo→thermo2'
  ]);
  assert.equal(replacement.totals.lost, 0, '替换没有让任何组合从可执行变为阻断');
  const desk = endpoint('replacement', 'desk');
  assert.equal(desk.resolve({ pair: ['SmartTemp', 'Reference'] }).selected.offset, -1);
  const cart = endpoint('replacement', 'cart');
  assert.equal(cart.resolve({ pair: ['SmartTemp', 'Reference'] }).execution, 'blocked');
});

test('替换后 SmartTemp+LabRef 仍是歧义：厂商扩展没有修掉它', () => {
  const desk = endpoint('replacement', 'desk');
  const result = desk.resolve({ pair: ['SmartTemp', 'LabRef'] });
  assert.equal(result.resolution, 'ambiguous');
  assert.deepEqual(result.maximal.map(m => m.implementation).sort(), ['lab', 'thermo2']);
});

test('在途检定在保留模式下继续，在严格模式下重办', () => {
  const [entry] = deployment.queued;
  assert.equal(entry.id, 'run-t');
  const retained = compiled.inFlight['base->replacement'][0];
  assert.equal(retained.status, 'continue');
  assert.equal(retained.legacy, true);
  assert.equal(retained.offset, -2);
  assert.equal(retained.evidence.impliedInitialReading, 20.4);

  const strict = compiled.inFlight['base->replacementStrict'][0];
  assert.equal(strict.status, 'redo-required');
  assert.equal(strict.reason, 'implementation-removed');
  assert.equal(strict.evidence.impliedInitialReading, 20.4);
});

test('保留模式下，已开始的检定按原实现继续并给出同一承诺的结果', () => {
  const desk = endpoint('base', 'desk');
  const started = desk.start({ checkId: 'run-t', pair: entryPair(), reading: 20.4 });
  assert.equal(started.status, 'started');
  assert.equal(started.implementation, 'thermo');
  assert.equal(started.initialResult, 18.4);

  // Hot-swap to the replacement generation, approved or not is out of scope
  // here; the endpoint-level guarantee is what matters.
  desk.load(compiled.generations.replacement);
  const finished = desk.finish({ checkId: 'run-t', reading: 20.5 });
  assert.equal(finished.status, 'completed');
  assert.equal(finished.implementation, 'thermo');
  assert.equal(finished.result, 18.5);
  assert.equal(finished.offset, -2);
  // Evidence before and after the swap is preserved on one append-only ledger.
  assert.deepEqual(desk.ledger.forCheck('run-t').map(item => item.status), ['started', 'completed']);
  assert.notEqual(desk.ledger.forCheck('run-t')[0].artifactDigest, desk.ledger.forCheck('run-t')[1].artifactDigest);
});

test('严格模式下，已开始的检定被要求重办并保留证据', () => {
  const desk = endpoint('base', 'desk');
  desk.start({ checkId: 'run-t', pair: entryPair(), reading: 20.4 });
  desk.load(compiled.generations.replacementStrict);
  const finished = desk.finish({ checkId: 'run-t', reading: 20.5 });
  assert.equal(finished.status, 'redo-required');
  assert.equal(finished.reason, 'implementation-missing');
  assert.deepEqual(finished.evidence, [1]);
  assert.throws(() => desk.finish({ checkId: 'run-t', reading: 20.5 }), { code: 'ledger.mixed-results' });
});

test('已开始的检定不会被静默改派到 thermo2', () => {
  const desk = endpoint('base', 'desk');
  desk.start({ checkId: 'run-t', pair: entryPair(), reading: 20.4 });
  desk.load(compiled.generations.replacementStrict);
  const resolvedNow = desk.resolve({ pair: entryPair() });
  assert.equal(resolvedNow.selected.implementation, 'thermo2');
  const finished = desk.finish({ checkId: 'run-t', reading: 20.5 });
  assert.equal(finished.status, 'redo-required');
  assert.notEqual(finished.implementation, 'thermo2');
});

test('新工件未授权某个在途作业时不能借用旧实现补完', () => {
  const desk = endpoint('replacement', 'desk');
  const result = desk.carryOver({
    checkId: 'run-other',
    reading: 20.5,
    previous: { implementation: 'thermo', pair: entryPair(), initialReading: 20.4, initialResult: 18.4, evidence: [1] }
  });
  assert.equal(result.status, 'redo-required');
  assert.equal(result.reason, 'check-not-retained');

  const authorized = desk.carryOver({
    checkId: 'run-t',
    reading: 20.5,
    previous: { implementation: 'thermo', pair: entryPair(), initialReading: 20.4, initialResult: 18.4, evidence: [1] }
  });
  assert.equal(authorized.status, 'completed');
  assert.equal(authorized.result, 18.5);
  assert.deepEqual(authorized.carriedFrom.evidence, [1]);
});

function entryPair() {
  return deployment.queued[0].pair;
}
