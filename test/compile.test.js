import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { buildArtifact } from '../src/compile.js';
import { compileDeployment } from '../src/deployment.js';
import { applyEdits, renderRegistryText } from '../src/edits.js';
import { compileRegistry } from '../src/registry.js';
import { Endpoint } from '../src/endpoint.js';

const BASE_TEXT = `
trait Meter
trait Temp : Meter
trait Reference
trait LabRef : Reference
method check(Meter, Reference) => base
method check(Temp, Reference) => thermo needs signedTemp
method check(Meter, LabRef) => lab needs labFrame
`;

test('新增特征继承声明与厂商扩展方法按固定顺序合并', () => {
  const base = compileRegistry(BASE_TEXT);
  const plan = applyEdits(base, {
    addTraits: [{ name: 'CalRef', bases: ['Reference'] }],
    addMethods: [
      { operation: 'check', parameters: ['Temp', 'CalRef'], implementation: 'cal', needs: ['signedTemp'] },
      { operation: 'check', parameters: ['Meter', 'CalRef'], implementation: 'calGeneric', needs: [] }
    ]
  });
  assert.deepEqual(plan.traits.map(trait => trait.name), ['Meter', 'Temp', 'Reference', 'LabRef', 'CalRef']);
  assert.deepEqual(plan.methods.map(method => method.implementation), ['base', 'thermo', 'lab', 'cal', 'calGeneric']);
  const text = renderRegistryText(plan);
  assert.equal(text, [
    'trait Meter',
    'trait Temp : Meter',
    'trait Reference',
    'trait LabRef : Reference',
    'trait CalRef : Reference',
    '',
    'method check(Meter, Reference) => base',
    'method check(Temp, Reference) => thermo needs signedTemp',
    'method check(Meter, LabRef) => lab needs labFrame',
    'method check(Temp, CalRef) => cal needs signedTemp',
    'method check(Meter, CalRef) => calGeneric',
    ''
  ].join('\n'));
});

test('替换在声明位置换实现，位置与字节稳定', () => {
  const base = compileRegistry(BASE_TEXT);
  const plan = applyEdits(base, {
    removeMethods: ['thermo'],
    addMethods: [{ operation: 'check', parameters: ['Temp', 'Reference'], implementation: 'thermo2', needs: ['signedTemp'] }]
  });
  assert.deepEqual(plan.methods.map(method => method.implementation), ['base', 'thermo2', 'lab']);
});

test('未移除就占用同一签名会被拒绝', () => {
  const base = compileRegistry(BASE_TEXT);
  assert.throws(() => applyEdits(base, {
    addMethods: [{ operation: 'check', parameters: ['Temp', 'Reference'], implementation: 'other', needs: [] }]
  }), { code: 'edit.duplicate-signature' });
});

test('移除不存在的实现会被拒绝，而不是静默忽略', () => {
  const base = compileRegistry(BASE_TEXT);
  assert.throws(() => applyEdits(base, { removeMethods: ['ghost'] }), { code: 'edit.unknown-removal' });
});

test('产物字节稳定：同输入两次编译摘要一致', async () => {
  const registryText = await readFile(new URL('../inputs/registry.dispatch', import.meta.url), 'utf8');
  const deployment = JSON.parse(await readFile(new URL('../inputs/deployment.json', import.meta.url), 'utf8'));
  const first = compileDeployment({ registryText, deployment, source: 'inputs' });
  const second = compileDeployment({ registryText, deployment, source: 'inputs' });
  for (const [key, artifact] of Object.entries(first.generations)) {
    assert.deepEqual(artifact, second.generations[key]);
    assert.equal(artifact.integrity.digest, second.generations[key].integrity.digest);
  }
});

test('工件可由独立内核在不带 Node 模块的情况下装载并解析', async () => {
  const base = compileRegistry(BASE_TEXT);
  const artifact = buildArtifact({
    base,
    implementations: { base: { offset: 0 }, thermo: { offset: -2 }, lab: { offset: 1 } }
  });
  // Dynamic import of the kernel by itself; no endpoint, no ledger, no fs.
  const kernel = await import('../src/portable/kernel.js');
  const resolved = kernel.resolve(artifact, {
    pair: ['Temp', 'Reference'], host: 'bare', capabilities: ['signedTemp']
  });
  assert.equal(resolved.selected.implementation, 'thermo');
  assert.deepEqual(kernel.apply(artifact, 'thermo', 20), {
    implementation: 'thermo', reading: 20, offset: -2, result: 18
  });
  // The kernel hashes the same bytes the compiler sealed.
  assert.equal(kernel.artifactDigest(artifact), artifact.integrity.digest);
});

test('可移植内核拒绝被改动的工件', async () => {
  const base = compileRegistry(BASE_TEXT);
  const artifact = buildArtifact({
    base,
    implementations: { base: { offset: 0 }, thermo: { offset: -2 }, lab: { offset: 1 } }
  });
  const kernel = await import('../src/portable/kernel.js');
  const tampered = structuredClone(artifact);
  tampered.methods[0].offset = 42;
  assert.equal(kernel.verifyIntegrity(tampered).ok, false);
  assert.throws(() => kernel.resolve(tampered, { pair: ['Temp', 'Reference'], capabilities: [] }), {
    code: 'artifact.integrity'
  });
});

test('CLI 的 build/approve/inspect 形成可装载闭环', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'bench-artifacts-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const { main } = await import('../src/cli.js');
  const lines = [];
  const io = { log: line => lines.push(line), error: line => lines.push(line) };
  assert.equal(await main(['build', '--out', folder], io), 0);
  const artifactPath = join(folder, 'base.artifact.json');
  assert.ok((await readFile(artifactPath, 'utf8')).includes('sensor-dispatch/1'));

  lines.length = 0;
  assert.equal(await main(['approve', '--artifact', artifactPath, '--by', '主管', '--out', join(folder, 'base.approval.json')], io), 0);
  const approval = JSON.parse(await readFile(join(folder, 'base.approval.json'), 'utf8'));
  assert.equal(approval.approvedBy, '主管');

  lines.length = 0;
  assert.equal(await main([
    'inspect', '--artifact', artifactPath, '--approval', join(folder, 'base.approval.json')
  ], io), 0);
  const inspected = JSON.parse(lines.join('\n'));
  assert.equal(inspected.seal.ok, true);
  assert.equal(inspected.approvalMatch.ok, true);

  // An approval for one generation must not unlock another.
  lines.length = 0;
  const other = join(folder, 'upgrade.artifact.json');
  await main(['approve', '--artifact', other, '--by', '主管', '--out', join(folder, 'upgrade.approval.json')], io);
  lines.length = 0;
  await main(['inspect', '--artifact', other, '--approval', join(folder, 'base.approval.json')], io);
  const mismatch = JSON.parse(lines.join('\n'));
  assert.equal(mismatch.approvalMatch.ok, false);
  assert.match(mismatch.approvalMatch.reason, /审批针对工件/);
});

test('CLI 的 dispatch 命令区分三种判定并给出依据', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'bench-dispatch-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const { main } = await import('../src/cli.js');
  const io = { log: line => lines.push(line), error: line => lines.push(line) };
  let lines = [];
  await main(['build', '--out', folder], io);
  const artifact = join(folder, 'base.artifact.json');

  lines = [];
  await main(['dispatch', '--artifact', artifact, '--pair', 'SmartTemp,LabRef', '--host', 'desk'], io);
  const ambiguous = JSON.parse(lines.join('\n'));
  assert.equal(ambiguous.resolution, 'ambiguous');
  assert.equal(ambiguous.blocking.code, 'ambiguous');

  lines = [];
  await main(['dispatch', '--artifact', artifact, '--pair', 'SmartTemp,Reference', '--host', 'cart', '--caps', 'labFrame'], io);
  const blocked = JSON.parse(lines.join('\n'));
  assert.equal(blocked.execution, 'blocked');
  assert.equal(blocked.blocking.code, 'capability-missing');

  lines = [];
  await main(['dispatch', '--artifact', artifact, '--pair', 'SmartTemp,Reference', '--host', 'desk', '--caps', 'signedTemp'], io);
  const runnable = JSON.parse(lines.join('\n'));
  assert.equal(runnable.execution, 'runnable');
  assert.equal(runnable.selected.implementation, 'thermo');
});

test('错误路径以非零码退出并指出具体资料', async () => {
  const { main } = await import('../src/cli.js');
  const errors = [];
  const code = await main(['dispatch', '--artifact', '/nonexistent.json'], { log: () => {}, error: line => errors.push(line) });
  assert.equal(code, 1);
  assert.ok(errors.length > 0);
});

test('端点解析错误统一为 DispatchError', () => {
  const base = compileRegistry(BASE_TEXT);
  const artifact = buildArtifact({
    base, implementations: { base: { offset: 0 }, thermo: { offset: -2 }, lab: { offset: 1 } }
  });
  const endpoint = new Endpoint({ name: 'bench', capabilities: [], artifact });
  assert.throws(() => endpoint.resolve({ pair: ['Ghost', 'Reference'] }), error => {
    assert.equal(error.name, 'DispatchError');
    assert.equal(error.code, 'dispatch.unknown-trait');
    return true;
  });
  assert.throws(() => endpoint.resolve({ pair: 'nope' }), { code: 'dispatch.request' });
});
