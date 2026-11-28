import { DispatchError } from './errors.js';

const IDENTITY = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Transitive, multiple-inheritance trait graph.
 *
 * Trait names are identifiers.  Declaring `trait SmartTemp : Temp, Digital`
 * makes SmartTemp a strict subtype of both Temp and Digital, which in turn are
 * both subtypes of Meter.  The graph is validated on construction: duplicates,
 * unknown bases and inheritance cycles are registry-level errors, not dispatch
 * failures.
 */
export class TraitGraph {
  constructor() {
    this.directBases = new Map();
    this.declared = new Map();
  }

  declare(name, bases = [], declaration = name) {
    if (typeof name !== 'string' || !IDENTITY.test(name)) {
      throw new DispatchError('registry.trait-name', `非法的特征名：${String(name)}`, { trait: name });
    }
    if (this.directBases.has(name)) {
      throw new DispatchError('registry.duplicate-trait', `特征重复声明：${name}`, { trait: name });
    }
    if (!Array.isArray(bases)) {
      throw new DispatchError('registry.trait-bases', `特征 ${name} 的基类列表应为数组`, { trait: name });
    }
    for (const base of bases) {
      if (typeof base !== 'string' || !IDENTITY.test(base)) {
        throw new DispatchError('registry.trait-base', `特征 ${name} 含非法基类：${String(base)}`, { trait: name, base });
      }
    }
    if (new Set(bases).size !== bases.length) {
      throw new DispatchError('registry.duplicate-base', `特征 ${name} 重复列出基类`, { trait: name, bases });
    }
    this.directBases.set(name, [...bases]);
    this.declared.set(name, declaration);
  }

  /** Validate unknown bases and cycles; call once after all declarations. */
  finalize() {
    for (const [name, bases] of this.directBases) {
      for (const base of bases) {
        if (!this.directBases.has(base)) {
          throw new DispatchError('registry.unknown-base', `特征 ${name} 的基类 ${base} 未声明`, { trait: name, base });
        }
      }
    }
    // Depth-first cycle detection; iteration order only affects which cycle is
    // reported first, never whether one is reported.
    const WHITE = 0;
    const GRAY = 1;
    const BLACK = 2;
    const colour = new Map([...this.directBases.keys()].map(name => [name, WHITE]));
    const stack = [];
    const visit = name => {
      colour.set(name, GRAY);
      stack.push(name);
      for (const base of this.directBases.get(name)) {
        if (colour.get(base) === GRAY) {
          const start = stack.indexOf(base);
          throw new DispatchError('registry.trait-cycle', `特征继承存在环：${[...stack.slice(start), base].join(' → ')}`, {
            cycle: [...stack.slice(start), base]
          });
        }
        if (colour.get(base) === WHITE) visit(base);
      }
      stack.pop();
      colour.set(name, BLACK);
    };
    for (const name of this.directBases.keys()) {
      if (colour.get(name) === WHITE) visit(name);
    }
    this._closed = new Map();
    return this;
  }

  has(name) {
    return this.directBases.has(name);
  }

  /** All inherited traits, not including the trait itself. */
  ancestry(name) {
    if (!this.directBases.has(name)) {
      throw new DispatchError('registry.unknown-trait', `未知特征：${name}`, { trait: name });
    }
    let cached = this._closed.get(name);
    if (cached) return cached;
    const found = new Set();
    for (const base of this.directBases.get(name)) {
      found.add(base);
      for (const ancestor of this.ancestry(base)) found.add(ancestor);
    }
    cached = [...found];
    this._closed.set(name, cached);
    return cached;
  }

  /**
   * Strict subtype test.  Returns false for identical names; callers that need
   * reflexivity add that themselves.
   */
  strictlySubtype(a, b) {
    return a !== b && this.ancestry(a).includes(b);
  }

  subtypeOrEqual(a, b) {
    return a === b || this.strictlySubtype(a, b);
  }

  related(a, b) {
    return this.subtypeOrEqual(a, b) || this.subtypeOrEqual(b, a);
  }
}

export function buildTraitGraph(traits) {
  const graph = new TraitGraph();
  for (const trait of traits) graph.declare(trait.name, trait.bases, trait.declaration);
  return graph.finalize();
}

export function isIdentifier(value) {
  return typeof value === 'string' && IDENTITY.test(value);
}
