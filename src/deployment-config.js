import { parseRegistry } from './parse-registry.js';
import { compileRegistry } from './registry.js';
import { DispatchError } from './errors.js';

/**
 * Validate a deployment document.  Everything is checked up front so that a
 * malformed deployment fails before any artifact is built; a partially built
 * bench is worse than no bench.
 */
export function validateDeploymentConfig(config, source = 'deployment.json') {
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new DispatchError('deployment.shape', `${source} 应为对象`, { source });
  }
  const implementations = config.implementations;
  if (!implementations || typeof implementations !== 'object' || Array.isArray(implementations)) {
    throw new DispatchError('deployment.implementations', `${source} 缺少 implementations`, { source });
  }
  for (const [name, spec] of Object.entries(implementations)) {
    if (!spec || typeof spec !== 'object' || typeof spec.offset !== 'number' || !Number.isFinite(spec.offset)) {
      throw new DispatchError('deployment.offset', `${source}：实现 ${name} 的 offset 应为有限数值`, { source, implementation: name });
    }
  }
  const hosts = config.hosts;
  if (!hosts || typeof hosts !== 'object' || Array.isArray(hosts) || !Object.keys(hosts).length) {
    throw new DispatchError('deployment.hosts', `${source} 缺少 hosts`, { source });
  }
  for (const [host, capabilities] of Object.entries(hosts)) {
    if (!Array.isArray(capabilities) || capabilities.some(item => typeof item !== 'string')) {
      throw new DispatchError('deployment.host-capabilities', `${source}：主机 ${host} 的能力清单应为字符串数组`, { source, host });
    }
    if (new Set(capabilities).size !== capabilities.length) {
      throw new DispatchError('deployment.host-capabilities', `${source}：主机 ${host} 重复列出能力`, { source, host });
    }
  }
  const queries = config.queries ?? [];
  if (!Array.isArray(queries) || queries.some(pair => !Array.isArray(pair) || pair.length !== 2 ||
      pair.some(name => typeof name !== 'string'))) {
    throw new DispatchError('deployment.queries', `${source}：queries 应为两个设备类型组成的数组`, { source });
  }
  const queued = config.queued ?? [];
  if (!Array.isArray(queued)) {
    throw new DispatchError('deployment.queued', `${source}：queued 应为数组`, { source });
  }
  if (config.upgrade === undefined && config.replacement === undefined) {
    throw new DispatchError('deployment.empty', `${source}：资料既没有升级也没有替换，无法生成新代次`, { source });
  }
  const seen = new Set();
  for (const entry of queued) {
    if (!entry || typeof entry !== 'object' || typeof entry.id !== 'string' || !entry.id) {
      throw new DispatchError('deployment.queued', `${source}：在途作业缺少 id`, { source });
    }
    if (seen.has(entry.id)) {
      throw new DispatchError('deployment.queued', `${source}：在途作业 id 重复：${entry.id}`, { source, check: entry.id });
    }
    seen.add(entry.id);
    if (!Array.isArray(entry.pair) || entry.pair.length !== 2 ||
        entry.pair.some(name => typeof name !== 'string')) {
      throw new DispatchError('deployment.queued', `${source}：在途作业 ${entry.id} 的 pair 格式错误`, { source, check: entry.id });
    }
    if (typeof entry.implementation !== 'string') {
      throw new DispatchError('deployment.queued', `${source}：在途作业 ${entry.id} 缺少实现名`, { source, check: entry.id });
    }
    if (!Object.hasOwn(implementations, entry.implementation)) {
      throw new DispatchError('deployment.queued',
        `${source}：在途作业 ${entry.id} 引用了未定义实现 ${entry.implementation}`, { source, check: entry.id });
    }
    if (typeof entry.oldResult !== 'number' || !Number.isFinite(entry.oldResult)) {
      throw new DispatchError('deployment.queued', `${source}：在途作业 ${entry.id} 的 oldResult 应为有限数值`, { source, check: entry.id });
    }
    if (typeof entry.host !== 'string' || !Object.hasOwn(hosts, entry.host)) {
      throw new DispatchError('deployment.queued', `${source}：在途作业 ${entry.id} 的主机未知`, { source, check: entry.id });
    }
  }
  for (const key of ['upgrade', 'replacement']) {
    if (config[key] !== undefined) parseEditSpec(config[key], `${source}.${key}`);
  }
  const modes = config.replacementModes ?? ['retain-started'];
  if (!Array.isArray(modes) || modes.some(mode => !REPLACEMENT_MODES.has(mode))) {
    throw new DispatchError('deployment.replacement-modes',
      `${source}：replacementModes 只能包含 ${[...REPLACEMENT_MODES].join('、')}`, { source, modes });
  }
  const equivalences = config.equivalences ?? [];
  if (!Array.isArray(equivalences) || equivalences.some(group =>
    !Array.isArray(group) || group.length < 2 || group.some(name => typeof name !== 'string'))) {
    throw new DispatchError('deployment.equivalences',
      `${source}：equivalences 应为至少含两个实现名的数组的数组`, { source });
  }
  return config;
}

const REPLACEMENT_MODES = new Set(['retain-started', 'remove-before-final-reading']);

/**
 * Parse an edit spec.  `add` is DSL text and may contain both `trait` lines
 * (new inheritance declarations) and `method` lines (vendor extensions), which
 * is exactly what the supervisor loads for a new bench generation.
 */
export function parseEditSpec(spec, label = 'edit') {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    throw new DispatchError('edit.shape', `${label} 应为对象`, { edit: label });
  }
  const adds = normaliseList(spec.add, label, 'add');
  const removals = normaliseList(spec.remove, label, 'remove');
  const addTraits = [];
  const addMethods = [];
  for (const text of adds) {
    if (typeof text !== 'string') {
      throw new DispatchError('edit.add', `${label}.add 应为 DSL 文本`, { edit: label });
    }
    const parsed = parseRegistry(text, `${label}.add`);
    addTraits.push(...parsed.traits);
    addMethods.push(...parsed.methods);
  }
  for (const name of removals) {
    if (typeof name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      throw new DispatchError('edit.remove', `${label}.remove 应为实现名列表`, { edit: label, value: name });
    }
  }
  return {
    addTraits,
    addMethods,
    removeMethods: [...removals],
    removeTraits: [],
    replaceTraits: Boolean(spec.replaceTraits)
  };
}

function normaliseList(value, label, field) {
  if (value === undefined) return [];
  if (typeof value === 'string') return [value];
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) {
    throw new DispatchError('edit.list', `${label}.${field} 应为字符串或字符串数组`, { edit: label, field });
  }
  return value;
}

export function compileBaseRegistry(registryText, source = 'registry.dispatch') {
  return compileRegistry(registryText, source);
}
