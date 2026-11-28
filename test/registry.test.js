import assert from 'node:assert/strict';
import { test } from 'node:test';

import { compileRegistry } from '../src/registry.js';
import { buildTraitGraph } from '../src/traits.js';

test('多继承是传递关系，菱形继承只出现一次', () => {
  const graph = buildTraitGraph([
    { name: 'Meter', bases: [] },
    { name: 'Digital', bases: ['Meter'] },
    { name: 'Temp', bases: ['Meter'] },
    { name: 'SmartTemp', bases: ['Temp', 'Digital'] }
  ]);
  assert.deepEqual(graph.ancestry('SmartTemp').sort(), ['Digital', 'Meter', 'Temp']);
  assert.equal(graph.strictlySubtype('SmartTemp', 'Meter'), true);
  assert.equal(graph.strictlySubtype('Meter', 'SmartTemp'), false);
  assert.equal(graph.subtypeOrEqual('Meter', 'Meter'), true);
  assert.equal(graph.related('Digital', 'Temp'), false);
});

test('继承环与未知基类在编译期被拒绝', () => {
  assert.throws(() => compileRegistry('trait A : B\ntrait B : A\nmethod check(A, B) => x'), {
    code: 'registry.trait-cycle'
  });
  assert.throws(() => compileRegistry('trait A : Nope\nmethod check(A, A) => x'), {
    code: 'registry.unknown-base'
  });
});

test('重复实现名、重复签名、未知参数类型都被拒绝', () => {
  assert.throws(() => compileRegistry(
    'trait A\ntrait B\nmethod check(A, B) => x\nmethod check(B, A) => x'),
  { code: 'registry.duplicate-implementation' });
  assert.throws(() => compileRegistry(
    'trait A\ntrait B\nmethod check(A, B) => x\nmethod check(A, B) => y'),
  { code: 'registry.duplicate-signature' });
  assert.throws(() => compileRegistry('trait A\nmethod check(A, Missing) => x'), {
    code: 'registry.unknown-parameter-trait'
  });
});

test('登记表语法错误带行号与文件名', () => {
  assert.throws(() => compileRegistry('trait A\nmethod nope', 'site.dispatch'), error => {
    assert.equal(error.code, 'parse.method');
    assert.match(error.message, /site\.dispatch:2/);
    return true;
  });
  assert.throws(() => compileRegistry('trait A\nmethod check(A) => x', 'site.dispatch'), {
    code: 'parse.arity'
  });
  assert.throws(() => compileRegistry('traits A', 'site.dispatch'), {
    code: 'parse.unknown-directive'
  });
});

test('注释与空行不影响编译', () => {
  const registry = compileRegistry(
    '# bench generation 3\n\ntrait A\n\nmethod check(A, A) => only # applies\n');
  assert.equal(registry.methods.length, 1);
  assert.equal(registry.methods[0].implementation, 'only');
});
