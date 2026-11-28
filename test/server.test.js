import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';

import { createBench, createHandler } from '../src/server.js';

const clock = () => '2026-11-28T00:00:00.000Z';

async function withBench(run) {
  const bench = await createBench({ clock });
  const server = createServer(createHandler(bench));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const post = async (path, body) => {
    const response = await fetch(base + path, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
    });
    return { status: response.status, body: await response.json() };
  };
  try {
    await run({ bench, post, base });
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

test('未经审批的工件不能被装载', async () => withBench(async ({ post }) => {
  const result = await post('/api/load', { generation: 'base' });
  assert.equal(result.status, 400);
  assert.match(result.body.message, /未获审批/);
}));

test('审批绑定摘要：转发别的代次的审批会被拒绝', async () => withBench(async ({ post }) => {
  const base = await post('/api/approve', { generation: 'base', by: '主管' });
  assert.equal(base.status, 200);
  const upgrade = await post('/api/approve', { generation: 'upgrade', by: '主管' });
  const wrong = await post('/api/load', {
    generation: 'upgrade', approval: base.body.approval, hosts: ['desk']
  });
  assert.equal(wrong.status, 400);
  assert.match(wrong.body.message, /未获审批/);
  const right = await post('/api/load', {
    generation: 'upgrade', approval: upgrade.body.approval, hosts: ['desk']
  });
  assert.equal(right.status, 200);
}));

test('同一设备组合在不同终端得到不同执行结果，但同一选择', async () => withBench(async ({ post }) => {
  await post('/api/approve', { generation: 'base', by: '主管' });
  await post('/api/load', { generation: 'base' });
  const cart = await post('/api/dispatch', { host: 'cart', pair: ['SmartTemp', 'Reference'] });
  const desk = await post('/api/dispatch', { host: 'desk', pair: ['SmartTemp', 'Reference'] });
  assert.equal(cart.status, 200);
  assert.equal(cart.body.resolution, 'unique');
  assert.equal(cart.body.execution, 'blocked');
  assert.equal(cart.body.blocking.code, 'capability-missing');
  assert.deepEqual(cart.body.blocking.missing, ['signedTemp']);
  assert.equal(desk.body.execution, 'runnable');
  assert.equal(cart.body.selected.implementation, desk.body.selected.implementation);
}));

test('歧义返回两个候选与逐参数胜出项', async () => withBench(async ({ post }) => {
  await post('/api/approve', { generation: 'base', by: '主管' });
  await post('/api/load', { generation: 'base' });
  const result = await post('/api/dispatch', { host: 'desk', pair: ['SmartTemp', 'LabRef'] });
  assert.equal(result.body.resolution, 'ambiguous');
  assert.equal(result.body.execution, 'blocked');
  const conflict = result.body.blocking.conflicts[0];
  assert.deepEqual(conflict.parameters.map(p => [p.label, p.moreSpecific, p.winnerTrait]), [
    ['读数设备', 'thermo', 'Temp'],
    ['参考设备', 'lab', 'LabRef']
  ]);
}));

test('完整的装卸载流程：开始检定、换工件、终读数、台账', async () => withBench(async ({ post, base }) => {
  await post('/api/approve', { generation: 'base', by: '主管' });
  await post('/api/approve', { generation: 'replacement', by: '主管' });
  await post('/api/load', { generation: 'base' });

  const started = await post('/api/check/start', {
    host: 'desk', pair: ['SmartTemp', 'Reference'], checkId: 'run-t', reading: 20.4
  });
  assert.equal(started.body.status, 'started');
  assert.equal(started.body.implementation, 'thermo');
  assert.equal(started.body.initialResult, 18.4);

  const loaded = await post('/api/load', { generation: 'replacement' });
  assert.equal(loaded.body.approval.ok, true);

  const finished = await post('/api/check/finish', { host: 'desk', checkId: 'run-t', reading: 20.5 });
  assert.equal(finished.body.status, 'completed');
  assert.equal(finished.body.result, 18.5);
  assert.equal(finished.body.implementation, 'thermo');

  const ledger = await (await fetch(base + '/api/ledger?host=desk')).json();
  assert.deepEqual(ledger.entries.map(entry => [entry.seq, entry.status]), [[1, 'started'], [2, 'completed']]);
  assert.equal(ledger.entries[0].artifactDigest.startsWith(loaded.body.digest.slice(0, 4)), false);
}));

test('严格替换下终端拒绝混用前后结果', async () => withBench(async ({ post }) => {
  await post('/api/approve', { generation: 'base', by: '主管' });
  await post('/api/approve', { generation: 'replacementStrict', by: '主管' });
  await post('/api/load', { generation: 'base', hosts: ['desk'] });
  await post('/api/check/start', { host: 'desk', pair: ['SmartTemp', 'Reference'], checkId: 'run-t', reading: 20.4 });
  await post('/api/load', { generation: 'replacementStrict', hosts: ['desk'] });
  const finished = await post('/api/check/finish', { host: 'desk', checkId: 'run-t', reading: 20.5 });
  assert.equal(finished.body.status, 'redo-required');
  assert.match(finished.body.detail, /不能换用其他实现补完/);
  const again = await post('/api/check/finish', { host: 'desk', checkId: 'run-t', reading: 20.5 });
  assert.equal(again.status, 400);
  assert.match(again.body.message, /新的检定编号/);
}));

test('页面与复核报告可离线获取', async () => withBench(async ({ base }) => {
  const page = await fetch(base + '/');
  assert.equal(page.status, 200);
  assert.match(await page.text(), /传感器检定台/);
  const review = await (await fetch(base + '/api/review')).json();
  assert.equal(review.format, 'sensor-dispatch-review/1');
  assert.ok(review.answers.lostGuarantees);
  const state = await (await fetch(base + '/api/state')).json();
  assert.deepEqual(Object.keys(state.hosts).sort(), ['cart', 'desk']);
}));

test('未知代次与未知终端被拒绝', async () => withBench(async ({ post, base }) => {
  const missing = await fetch(base + '/api/artifact?generation=nope');
  assert.equal(missing.status, 400);
  const unknownHost = await post('/api/dispatch', { host: 'ghost', pair: ['SmartTemp', 'Reference'] });
  assert.equal(unknownHost.status, 400);
}));
