import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildArtifact } from '../src/compile.js';
import { Endpoint } from '../src/endpoint.js';
import * as registry from '../src/registry.js';

const BASE = `
trait Meter
trait Digital : Meter
trait Temp : Meter
trait SmartTemp : Temp, Digital
trait Reference
trait LabRef : Reference
method check(Meter, Reference) => base
method check(Temp, Reference) => thermo needs signedTemp
method check(Meter, LabRef) => lab needs labFrame
`;

const IMPLEMENTATIONS = {
  base: { offset: 0 },
  thermo: { offset: -2 },
  lab: { offset: 1 },
  joint: { offset: -3 },
  thermo2: { offset: -1 }
};

const EQUIVALENT = `
trait Meter
trait Temp : Meter
trait SmartTemp : Temp
trait Reference
trait LabRef : Reference
method check(Meter, Reference) => base
method check(Temp, Reference) => thermo needs signedTemp
method check(Meter, LabRef) => lab needs labFrame
`;

const EQUIVALENT_IMPLEMENTATIONS = {
  base: { offset: 0 },
  thermo: { offset: -2 },
  lab: { offset: -2 }
};

function compile(text) {
  return registry.compileRegistry(text, 'test.dispatch');
}

function artifactFor(text = BASE, options = {}) {
  return buildArtifact({ base: compile(text), implementations: IMPLEMENTATIONS, ...options });
}

function endpointFor(text, capabilities, options = {}) {
  return new Endpoint({ name: 'bench', capabilities, artifact: artifactFor(text, options) });
}

test('唯一适用的实现在两个终端上都可执行', () => {
  const desk = endpointFor(BASE, ['signedTemp', 'labFrame']);
  const result = desk.resolve({ pair: ['SmartTemp', 'Reference'] });
  assert.equal(result.resolution, 'unique');
  assert.equal(result.execution, 'runnable');
  assert.equal(result.selected.implementation, 'thermo');
  assert.deepEqual(result.applicable.map(method => method.implementation), ['base', 'thermo']);
  assert.deepEqual(result.dominated.map(entry => [entry.winner, entry.loser]), [['thermo', 'base']]);
});

test('没有覆盖时报告 none，而不是回退到任意实现', () => {
  const desk = endpointFor(BASE, ['signedTemp']);
  const result = desk.resolve({ pair: ['SmartTemp', 'Meter'] });
  assert.equal(result.resolution, 'none');
  assert.equal(result.execution, 'blocked');
  assert.equal(result.blocking.code, 'no-coverage');
  assert.equal(result.selected, undefined);
});

test('两个候选各在一项参数上更专用：歧义且逐参数给出胜者', () => {
  const desk = endpointFor(BASE, ['signedTemp']);
  const result = desk.resolve({ pair: ['SmartTemp', 'LabRef'] });
  assert.equal(result.resolution, 'ambiguous');
  assert.equal(result.execution, 'blocked');
  assert.equal(result.blocking.code, 'ambiguous');
  assert.deepEqual(result.maximal.map(method => method.implementation).sort(), ['lab', 'thermo']);
  const [conflict] = result.blocking.conflicts;
  const reader = conflict.parameters.find(parameter => parameter.position === 0);
  const reference = conflict.parameters.find(parameter => parameter.position === 1);
  assert.equal(reader.moreSpecific, 'thermo');
  assert.equal(reader.winnerTrait, 'Temp');
  assert.equal(reference.moreSpecific, 'lab');
  assert.equal(reference.winnerTrait, 'LabRef');
  assert.equal(reader.label, '读数设备');
  assert.equal(reference.label, '参考设备');
});

test('歧义与读数是否相同无关：解析不接受读数参数', () => {
  const desk = endpointFor(BASE, ['signedTemp', 'labFrame']);
  const result = desk.resolve({ pair: ['SmartTemp', 'LabRef'] });
  assert.equal(result.resolution, 'ambiguous');
  assert.match(result.blocking.note, /与两个设备当前是否给出相同读数无关/);
});

test('候选互不支配时，不因某终端能跑其中之一而擅自消解歧义', () => {
  const cart = endpointFor(BASE, ['labFrame']);
  const desk = endpointFor(BASE, ['signedTemp', 'labFrame']);
  const onCart = cart.resolve({ pair: ['SmartTemp', 'LabRef'] });
  const onDesk = desk.resolve({ pair: ['SmartTemp', 'LabRef'] });
  assert.equal(onCart.resolution, 'ambiguous');
  assert.equal(onDesk.resolution, 'ambiguous');
  assert.deepEqual(
    onCart.maximal.map(method => method.implementation).sort(),
    onDesk.maximal.map(method => method.implementation).sort()
  );
});

test('端点缺少解码能力时阻断，并明确列出不可替换的通用实现', () => {
  const cart = endpointFor(BASE, ['labFrame']);
  const result = cart.resolve({ pair: ['SmartTemp', 'Reference'] });
  assert.equal(result.resolution, 'unique');
  assert.equal(result.execution, 'blocked');
  assert.equal(result.selected.implementation, 'thermo');
  assert.equal(result.blocking.code, 'capability-missing');
  assert.deepEqual(result.blocking.required, ['signedTemp']);
  assert.deepEqual(result.blocking.missing, ['signedTemp']);
  assert.deepEqual(result.blocking.fallbackForbidden.map(method => method.implementation), ['base']);
  assert.match(result.blocking.note, /校正承诺不同/);
});

test('同一组合在另一具备能力的终端上可执行，且校正值一致', () => {
  const desk = endpointFor(BASE, ['signedTemp']);
  const cart = endpointFor(BASE, ['labFrame']);
  const onDesk = desk.resolve({ pair: ['SmartTemp', 'Reference'] });
  const onCart = cart.resolve({ pair: ['SmartTemp', 'Reference'] });
  assert.equal(onDesk.execution, 'runnable');
  assert.equal(onCart.execution, 'blocked');
  // The blocked terminal still names the same selected implementation, so an
  // auditor sees which promise was refused rather than a silent substitute.
  assert.equal(onDesk.selected.implementation, onCart.selected.implementation);
  assert.equal(onDesk.selected.offset, onCart.selected.offset);
});

test('等价的重复实现可生成所有端点都能检查的工件', () => {
  const art = buildArtifact({
    base: compile(EQUIVALENT),
    implementations: EQUIVALENT_IMPLEMENTATIONS,
    equivalences: [['thermo', 'lab']]
  });
  const desk = new Endpoint({ name: 'desk', capabilities: ['signedTemp', 'labFrame'], artifact: art });
  const result = desk.resolve({ pair: ['SmartTemp', 'LabRef'] });
  assert.equal(result.resolution, 'equivalent');
  assert.equal(result.execution, 'runnable');
  assert.equal(result.equivalentCandidates.length, 2);
  assert.match(result.equivalence.rationale, /等价组/);

  // A terminal that can decode only one of the two still reaches the same
  // correction, because the artifact proves the promise is identical.
  const cart = new Endpoint({ name: 'cart', capabilities: ['labFrame'], artifact: art });
  const onCart = cart.resolve({ pair: ['SmartTemp', 'LabRef'] });
  assert.equal(onCart.resolution, 'equivalent');
  assert.equal(onCart.execution, 'runnable');
  assert.equal(onCart.selected.implementation, 'lab');
  assert.equal(onCart.selected.offset, result.selected.offset);

  // A terminal that can decode neither is blocked rather than guessing.
  const bare = new Endpoint({ name: 'bare', capabilities: [], artifact: art });
  const onBare = bare.resolve({ pair: ['SmartTemp', 'LabRef'] });
  assert.equal(onBare.resolution, 'equivalent');
  assert.equal(onBare.execution, 'blocked');
  assert.equal(onBare.blocking.code, 'capability-missing');
});

test('未声明的"读数相同"不构成等价，不能据此执行', () => {
  const art = buildArtifact({
    base: compile(EQUIVALENT),
    implementations: EQUIVALENT_IMPLEMENTATIONS
  });
  const desk = new Endpoint({ name: 'desk', capabilities: ['signedTemp', 'labFrame'], artifact: art });
  const result = desk.resolve({ pair: ['SmartTemp', 'LabRef'] });
  assert.equal(result.resolution, 'ambiguous');
  assert.equal(result.execution, 'blocked');
  assert.equal(result.equivalentCandidates, undefined);
});

test('等价声明要求 offset 一致，否则编译期拒绝', () => {
  assert.throws(() => buildArtifact({
    base: compile(EQUIVALENT),
    implementations: { ...EQUIVALENT_IMPLEMENTATIONS, lab: { offset: -1 } },
    equivalences: [['thermo', 'lab']]
  }), { code: 'artifact.equivalence-mismatch' });
});

test('端点装载被篡改的工件会被拒绝，并保留原工件', () => {
  const art = artifactFor();
  const desk = new Endpoint({ name: 'bench', capabilities: ['signedTemp'], artifact: art });
  const tampered = structuredClone(art);
  tampered.methods[1].offset = 99;
  assert.throws(() => desk.load(tampered), { code: 'endpoint.artifact-rejected' });
  assert.equal(desk.artifactDigest, art.integrity.digest);
  assert.equal(desk.resolve({ pair: ['SmartTemp', 'Reference'] }).selected.implementation, 'thermo');
});

test('未知设备类型是请求错误而不是"无覆盖"', () => {
  const desk = endpointFor(BASE, []);
  assert.throws(() => desk.resolve({ pair: ['Ghost', 'Reference'] }), { code: 'dispatch.unknown-trait' });
});
