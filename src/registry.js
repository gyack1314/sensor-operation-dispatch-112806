import { DispatchError } from './errors.js';
import { formatMethod, parseRegistry } from './parse-registry.js';
import { signatureOf } from './signature.js';
import { buildTraitGraph } from './traits.js';

/**
 * An immutable registry: trait graph plus the two-argument method table for one
 * operation.  Methods are keyed by the *exact* pair of declared parameter
 * traits.  More-specific applicability is computed at dispatch time through the
 * trait graph, never through string manipulation.
 */
export class Registry {
  constructor({ operation, traits, methods, source = 'registry.dispatch' }) {
    this.operation = operation;
    this.source = source;
    this.traits = traits;
    this.graph = buildTraitGraph(traits);
    this.methods = methods;
    this.byImplementation = new Map(methods.map(method => [method.implementation, method]));
    this.bySignature = new Map(methods.map(method => [signatureOf(method), method]));
  }

  hasImplementation(name) {
    return this.byImplementation.has(name);
  }

  requireImplementation(name) {
    const method = this.byImplementation.get(name);
    if (!method) {
      throw new DispatchError('registry.unknown-implementation', `登记表没有实现：${name}`, { implementation: name });
    }
    return method;
  }

  /**
   * All methods whose declared parameter traits are supertypes (or equal) of
   * the supplied argument traits.  The order is deterministic: the caller sorts
   * the result through the dominance relation.
   */
  applicable(argumentTraits) {
    const [first, second] = argumentTraits;
    if (!this.graph.has(first)) {
      throw new DispatchError('dispatch.unknown-trait', `未知读数设备类型：${first}`, { trait: first, position: 0 });
    }
    if (!this.graph.has(second)) {
      throw new DispatchError('dispatch.unknown-trait', `未知参考设备类型：${second}`, { trait: second, position: 1 });
    }
    return this.methods.filter(method =>
      this.graph.subtypeOrEqual(first, method.parameters[0]) &&
      this.graph.subtypeOrEqual(second, method.parameters[1]));
  }

  /** Explain the pairwise relationship of two methods over a concrete pair. */
  compareMethods(left, right, argumentTraits) {
    const results = [];
    for (let position = 0; position < 2; position += 1) {
      const a = left.parameters[position];
      const b = right.parameters[position];
      if (!this.graph.subtypeOrEqual(a, b)) return null; // left does not cover every argument right covers
      if (this.graph.strictlySubtype(a, b)) {
        results.push({
          position,
          label: position === 0 ? '读数设备' : '参考设备',
          winner: a,
          loser: b
        });
      }
    }
    return results;
  }

  /**
   * true when `left` is applicable wherever `right` is and is strictly more
   * specific in at least one parameter.  That is the only relation that can
   * prune a candidate without changing semantics.
   */
  dominates(left, right) {
    if (left === right) return false;
    const strict = this.compareMethods(left, right);
    return Boolean(strict && strict.length);
  }
}

export { signatureOf } from './signature.js';

/** Parse and validate a full registry document. */
export function compileRegistry(text, source = 'registry.dispatch') {
  const { traits, methods } = parseRegistry(text, source);
  if (!methods.length) {
    throw new DispatchError('registry.empty-methods', `${source} 未声明任何方法`, { source });
  }
  const operations = new Set(methods.map(method => method.operation));
  if (operations.size !== 1) {
    throw new DispatchError('registry.operations', `${source} 的方法分属多个操作：${[...operations].join(', ')}`, {
      source, operations: [...operations]
    });
  }
  const operation = [...operations][0];
  const seenImplementation = new Map();
  for (const method of methods) {
    const existing = seenImplementation.get(method.implementation);
    if (existing) {
      throw new DispatchError('registry.duplicate-implementation', `实现名重复：${method.implementation}`, {
        source, implementation: method.implementation, first: existing.declaration, second: method.declaration
      });
    }
    seenImplementation.set(method.implementation, method);
  }
  const seenSignature = new Map();
  for (const method of methods) {
    const signature = signatureOf(method);
    if (seenSignature.has(signature)) {
      throw new DispatchError('registry.duplicate-signature', `同一参数组合有多个实现：${signature}`, {
        source, signature, implementations: [seenSignature.get(signature).implementation, method.implementation]
      });
    }
    seenSignature.set(signature, method);
  }
  const graph = buildTraitGraph(traits);
  for (const method of methods) {
    for (const parameter of method.parameters) {
      if (!graph.has(parameter)) {
        throw new DispatchError('registry.unknown-parameter-trait', `方法 ${signatureOf(method)} 使用未声明特征 ${parameter}`, {
          source, method: method.implementation, trait: parameter
        });
      }
    }
  }
  return new Registry({ operation, traits, methods, source });
}

/** Load a registry from a parsed JSON inputs bundle. */
export function compileRegistryDocument(document, source) {
  if (!document || typeof document !== 'object' || Array.isArray(document)) {
    throw new DispatchError('registry.document', '登记表资料应为对象', { source });
  }
  if (typeof document.text !== 'string') {
    throw new DispatchError('registry.document', '登记表资料缺少 text 字段', { source });
  }
  return compileRegistry(document.text, source);
}

export { formatMethod };
