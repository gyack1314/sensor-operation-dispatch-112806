/**
 * Pure deterministic rendering of a method table under a set of edits.
 *
 * Edits are applied in a fixed order so that removing A and adding B can never
 * depend on hash-map iteration order:
 *
 *   1. remove implementations listed in `remove`
 *   2. replace declarations that redeclare the same parameter signature
 *   3. insert new declarations
 *
 * A "replacement" is remove + add of the same signature, so the declaration is
 * swapped in place and keeps its original position in the table.  This matters:
 * the table order is part of the artifact bytes, and stable bytes are what let
 * an endpoint prove it loaded exactly the build the supervisor approved.
 */
import { DispatchError } from './errors.js';
import { formatMethod, formatTrait } from './parse-registry.js';
import { signatureOf } from './signature.js';

function methodKey(method) {
  return signatureOf(method);
}

/**
 * @param {object} base  compiled Registry (unchanged)
 * @param {object} edits
 * @param {object[]} [edits.addTraits]      trait declarations to add/override
 * @param {string[]} [edits.removeTraits]   trait names to remove
 * @param {object[]} [edits.addMethods]     method declarations to add/replace
 * @param {string[]} [edits.removeMethods]  implementation names to remove
 */
export function applyEdits(base, edits = {}) {
  const removeMethods = new Set(edits.removeMethods ?? []);
  const removeTraits = new Set(edits.removeTraits ?? []);
  const addTraits = edits.addTraits ?? [];
  const addMethods = edits.addMethods ?? [];

  for (const implementation of removeMethods) {
    if (!base.hasImplementation(implementation)) {
      throw new DispatchError('edit.unknown-removal', `要移除的实现不存在：${implementation}`, { implementation });
    }
  }
  for (const trait of removeTraits) {
    if (!base.graph.has(trait)) {
      throw new DispatchError('edit.unknown-trait-removal', `要移除的特征不存在：${trait}`, { trait });
    }
  }

  const traits = new Map(base.traits.map(trait => [trait.name, cloneTrait(trait)]));
  for (const trait of removeTraits) {
    traits.delete(trait);
  }
  for (const trait of addTraits) {
    if (!trait || typeof trait !== 'object' || typeof trait.name !== 'string') {
      throw new DispatchError('edit.trait-shape', '新增特征声明应为对象');
    }
    const bases = trait.bases ?? [];
    if (!Array.isArray(bases) || bases.some(base => typeof base !== 'string')) {
      throw new DispatchError('edit.trait-bases', `特征 ${trait.name} 的基类列表应为字符串数组`, { trait: trait.name });
    }
    if (traits.has(trait.name) && !edits.replaceTraits) {
      throw new DispatchError('edit.duplicate-trait', `特征 ${trait.name} 已存在；如要改基类需设置 replaceTraits`, {
        trait: trait.name
      });
    }
    traits.set(trait.name, { name: trait.name, bases: [...bases], declaration: trait.declaration ?? 'edit' });
  }

  // Methods are kept as an ordered slot list.  Signatures occupied by a removed
  // implementation become free slots; a replacement fills its own slot.
  const slots = base.methods.map(method => {
    if (removeMethods.has(method.implementation)) return { signature: methodKey(method), method: null };
    return { signature: methodKey(method), method: cloneMethod(method) };
  });

  const added = [];
  for (const method of addMethods) {
    if (!method || typeof method !== 'object' || typeof method.operation !== 'string') {
      throw new DispatchError('edit.method-shape', '新增方法声明应为对象');
    }
    if (!Array.isArray(method.parameters) || method.parameters.length !== 2) {
      throw new DispatchError('edit.method-arity', `方法 ${method.implementation} 必须有两个参数`, {
        implementation: method.implementation
      });
    }
    const needs = method.needs ?? [];
    if (!Array.isArray(needs) || needs.some(capability => typeof capability !== 'string')) {
      throw new DispatchError('edit.method-needs', `实现 ${method.implementation} 的能力列表应为字符串数组`, {
        implementation: method.implementation
      });
    }
    const declaration = {
      operation: method.operation,
      parameters: [...method.parameters],
      implementation: method.implementation,
      needs: [...needs],
      declaration: method.declaration ?? 'edit'
    };
    const signature = methodKey(declaration);

    // A removed-but-not-replaced implementation frees its slot only for an
    // exact signature match; adding an unrelated signature always appends.
    const freeIndex = slots.findIndex(slot => slot.method === null && slot.signature === signature && !slot.filled);
    if (freeIndex >= 0) {
      slots[freeIndex] = { signature, method: declaration, filled: true };
      added.push(declaration.implementation);
      continue;
    }
    const existingIndex = slots.findIndex(slot => slot.method && slot.signature === signature);
    if (existingIndex >= 0) {
      const previous = slots[existingIndex].method;
      if (removeMethods.has(previous.implementation) || edits.allowRedeclare) {
        slots[existingIndex] = { signature, method: declaration, filled: true };
        added.push(declaration.implementation);
        continue;
      }
      throw new DispatchError('edit.duplicate-signature',
        `${signature} 已有实现 ${previous.implementation}；要替换需先在 remove 中列出`, {
          signature, existing: previous.implementation, incoming: declaration.implementation
        });
    }
    slots.push({ signature, method: declaration });
    added.push(declaration.implementation);
  }

  const methods = slots.filter(slot => slot.method).map(slot => slot.method);
  const duplicateImplementations = methods.map(method => method.implementation)
    .filter((name, index, all) => all.indexOf(name) !== index);
  if (duplicateImplementations.length) {
    throw new DispatchError('edit.duplicate-implementation',
      `修改后实现名重复：${[...new Set(duplicateImplementations)].join('、')}`, {
        implementations: [...new Set(duplicateImplementations)]
      });
  }

  const traitList = [...traits.values()].map(cloneTrait);
  return {
    traits: traitList,
    methods,
    addedImplementations: added,
    removedImplementations: [...removeMethods].sort(),
    removedTraits: [...removeTraits].sort()
  };
}

/**
 * Rebuild the DSL text for a method table.  Traits first, then a blank line,
 * then methods in table order.  No trailing spaces, always a final newline.
 */
export function renderRegistryText({ traits, methods }) {
  const lines = traits.map(trait => formatTrait(trait));
  if (methods.length) {
    lines.push('');
    for (const method of methods) lines.push(formatMethod(method));
  }
  return lines.join('\n') + '\n';
}

function cloneTrait(trait) {
  return { name: trait.name, bases: [...trait.bases], declaration: trait.declaration };
}

function cloneMethod(method) {
  return {
    operation: method.operation,
    parameters: [...method.parameters],
    implementation: method.implementation,
    needs: [...method.needs],
    declaration: method.declaration
  };
}
