import { digestOf, seal } from './canonical.js';
import { applyEdits, renderRegistryText } from './edits.js';
import { DispatchError } from './errors.js';
import { compileRegistry } from './registry.js';

function requireOffset(implementations, implementation) {
  const spec = implementations?.[implementation];
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    throw new DispatchError('artifact.implementation', `实现 ${implementation} 缺少运行参数`, { implementation });
  }
  if (typeof spec.offset !== 'number' || !Number.isFinite(spec.offset)) {
    throw new DispatchError('artifact.offset', `实现 ${implementation} 的 offset 应为有限数值`, { implementation });
  }
  return { offset: spec.offset };
}

function normaliseEquivalences(groups, methods) {
  if (groups === undefined) return [];
  if (!Array.isArray(groups)) {
    throw new DispatchError('artifact.equivalences', '等价实现声明应为数组');
  }
  const names = new Set(methods.map(method => method.implementation));
  return groups.map(group => {
    if (!Array.isArray(group) || group.length < 2) {
      throw new DispatchError('artifact.equivalences', '每个等价组至少包含两个实现名');
    }
    const seen = new Set();
    for (const name of group) {
      if (typeof name !== 'string' || !names.has(name)) {
        throw new DispatchError('artifact.equivalences', `等价组引用了不存在的实现：${String(name)}`, { implementation: name });
      }
      if (seen.has(name)) {
        throw new DispatchError('artifact.equivalences', `等价组重复列出实现：${name}`, { implementation: name });
      }
      seen.add(name);
    }
    return [...group];
  });
}

function assertEquivalencesAreTrulyEquivalent(document, registry) {
  const byName = new Map(document.methods.map(method => [method.implementation, method]));
  for (const group of document.equivalences) {
    const first = byName.get(group[0]);
    for (const name of group.slice(1)) {
      const other = byName.get(name);
      // Equivalence is a claim about the *correction promise*: same offset.
      // Decoding needs may legitimately differ between endpoints, in which case
      // each endpoint picks whichever equivalent implementation it can decode.
      if (other.offset !== first.offset) {
        throw new DispatchError('artifact.equivalence-mismatch',
          `等价组中的 ${name} 与 ${first.implementation} 校正承诺不同，不能声明为等价`, {
            group,
            left: { implementation: first.implementation, offset: first.offset },
            right: { implementation: name, offset: other.offset }
          });
      }
      if (other.operation !== first.operation) {
        throw new DispatchError('artifact.equivalence-signature',
          `等价组中的 ${name} 与 ${first.implementation} 操作不同`, { group });
      }
    }
  }
  for (const name of registry.byImplementation.keys()) {
    if (!byName.has(name)) {
      throw new DispatchError('artifact.method-mismatch', `工件实现 ${name} 未与登记表对齐`, { implementation: name });
    }
  }
}

function validateLegacy(legacy, methods, inFlight) {
  const result = {};
  const inFlightIds = new Set(inFlight.map(entry => entry.id));
  for (const [name, spec] of Object.entries(legacy ?? {})) {
    if (methods.some(method => method.implementation === name)) {
      throw new DispatchError('artifact.legacy-conflict',
        `实现 ${name} 既在分派表中又被保留为在途实现，会破坏“只按已选实现继续”`, { implementation: name });
    }
    if (!spec || !Array.isArray(spec.parameters) || spec.parameters.length !== 2) {
      throw new DispatchError('artifact.legacy-shape', `在途保留实现 ${name} 的参数签名不完整`, { implementation: name });
    }
    if (typeof spec.offset !== 'number' || !Number.isFinite(spec.offset)) {
      throw new DispatchError('artifact.legacy-offset', `在途保留实现 ${name} 的 offset 应为有限数值`, { implementation: name });
    }
    if (!Array.isArray(spec.allowedChecks)) {
      throw new DispatchError('artifact.legacy-checks', `在途保留实现 ${name} 缺少允许的作业清单`, { implementation: name });
    }
    for (const id of spec.allowedChecks) {
      if (!inFlightIds.has(id)) {
        throw new DispatchError('artifact.legacy-unknown-check',
          `在途保留实现 ${name} 允许的作业 ${id} 不在在途清单中`, { implementation: name, check: id });
      }
    }
    result[name] = {
      parameters: [...spec.parameters],
      needs: [...(spec.needs ?? [])],
      offset: spec.offset,
      allowedChecks: [...spec.allowedChecks].sort()
    };
  }
  return result;
}

/**
 * Compile a validated edit plan into a sealed artifact document.
 *
 * `inFlight` and `legacy` are supplied by the deployment compiler (they are a
 * property of the deployment, not of the registry table), and are sealed into
 * the artifact so the endpoint that reviews a replacement can see exactly which
 * started checks may continue and which must be redone.
 */
export function buildArtifact({
  base,
  edits = {},
  implementations,
  equivalences = [],
  inFlight = [],
  legacy = {},
  metadata = {}
}) {
  const plan = applyEdits(base, edits);
  const text = renderRegistryText(plan);
  const registry = compileRegistry(text, 'artifact.dispatch');

  const planDeclarations = new Map(plan.methods.map(method => [
    `${method.operation}(${method.parameters.join(',')})`, method.declaration
  ]));
  const methods = registry.methods.map(method => {
    const { offset } = requireOffset(implementations, method.implementation);
    const signature = `${method.operation}(${method.parameters.join(',')})`;
    return {
      operation: method.operation,
      parameters: [...method.parameters],
      implementation: method.implementation,
      needs: [...method.needs],
      offset,
      // Provenance is carried from the edit plan, not from the synthesized
      // registry text: a supervisor tracing a blocked decision needs to know
      // whether the winning clause came from the base registry or a vendor
      // extension.
      declaration: planDeclarations.get(signature) ?? method.declaration
    };
  });

  const equivalenceGroups = normaliseEquivalences(equivalences, methods);

  const document = {
    format: 'sensor-dispatch/1',
    operation: registry.operation,
    traits: plan.traits.map(trait => ({ name: trait.name, bases: [...trait.bases], declaration: trait.declaration })),
    methods,
    equivalences: equivalenceGroups,
    legacy: {},
    inFlight: inFlight.map(entry => structuredClone(entry)),
    metadata: {
      ...metadata,
      baseSource: base.source,
      addedImplementations: [...plan.addedImplementations].sort(),
      removedImplementations: [...plan.removedImplementations].sort(),
      removedTraits: [...plan.removedTraits].sort(),
      retentionPolicy: metadata.retentionPolicy ?? 'retain-started'
    }
  };
  document.legacy = validateLegacy(legacy, methods, document.inFlight);
  assertEquivalencesAreTrulyEquivalent(document, registry);

  // Self-check: the sealed document must load and re-verify before we hand it
  // to an approval step.  A build that does not round-trip is a bug, not data.
  const sealed = seal(document);
  const loaded = loadArtifact(sealed);
  if (loaded.registry.methods.length !== methods.length) {
    throw new DispatchError('artifact.round-trip', '工件编译后方法数量不一致');
  }
  return sealed;
}

/**
 * Validate and rehydrate an artifact.  This is safe on any endpoint: it does
 * not consult local capabilities or the live registry, so all endpoints agree
 * on whether an artifact is loadable and what it contains.
 */
export function loadArtifact(document) {
  if (!document || typeof document !== 'object' || Array.isArray(document)) {
    throw new DispatchError('artifact.shape', '工件应为对象');
  }
  if (document.format !== 'sensor-dispatch/1') {
    throw new DispatchError('artifact.format', `不支持的工件格式：${String(document.format)}`, { format: document.format });
  }
  if (!Array.isArray(document.traits) || !Array.isArray(document.methods) ||
      !Array.isArray(document.equivalences) || !Array.isArray(document.inFlight)) {
    throw new DispatchError('artifact.layout', '工件缺少 traits、methods、equivalences 或 inFlight');
  }
  const traitLines = document.traits.map(trait => {
    if (!trait || typeof trait.name !== 'string' || !Array.isArray(trait.bases)) {
      throw new DispatchError('artifact.trait', '工件中的特征声明格式错误');
    }
    return trait.bases.length ? `trait ${trait.name} : ${trait.bases.join(', ')}` : `trait ${trait.name}`;
  });
  const methodLines = document.methods.map(method => {
    if (!method || typeof method.operation !== 'string' || !Array.isArray(method.parameters) ||
        method.parameters.length !== 2 || !Array.isArray(method.needs)) {
      throw new DispatchError('artifact.method', '工件中的方法声明格式错误');
    }
    const needs = method.needs.length ? ` needs ${method.needs.join(',')}` : '';
    return `method ${method.operation}(${method.parameters.join(', ')}) => ${method.implementation}${needs}`;
  });
  const text = [...traitLines, '', ...methodLines].join('\n') + '\n';
  const registry = compileRegistry(text, 'artifact.dispatch');

  const offsets = new Map();
  for (const method of document.methods) {
    if (typeof method.offset !== 'number' || !Number.isFinite(method.offset)) {
      throw new DispatchError('artifact.offset', `实现 ${method.implementation} 的 offset 应为有限数值`, {
        implementation: method.implementation
      });
    }
    if (offsets.has(method.implementation)) {
      throw new DispatchError('artifact.duplicate-implementation', `工件重复实现：${method.implementation}`, {
        implementation: method.implementation
      });
    }
    offsets.set(method.implementation, method.offset);
  }

  const documentMethods = new Map(document.methods.map(method => [method.implementation, method]));
  for (const method of registry.methods) {
    if (!documentMethods.has(method.implementation)) {
      throw new DispatchError('artifact.method-mismatch', `工件实现 ${method.implementation} 未与登记表对齐`);
    }
  }

  const groups = normaliseEquivalences(document.equivalences, document.methods);
  assertEquivalencesAreTrulyEquivalent({ methods: document.methods, equivalences: groups }, registry);

  const inFlight = document.inFlight.map(entry => {
    if (!entry || typeof entry.id !== 'string' || !Array.isArray(entry.pair) || entry.pair.length !== 2) {
      throw new DispatchError('artifact.in-flight', '工件中的在途作业记录格式错误');
    }
    return structuredClone(entry);
  });
  const legacy = validateLegacy(document.legacy ?? {}, document.methods, inFlight);
  const equivalencesByName = new Map();
  for (const group of groups) {
    for (const name of group) {
      if (!equivalencesByName.has(name)) equivalencesByName.set(name, []);
      equivalencesByName.get(name).push([...group]);
    }
  }

  return {
    registry,
    // Same digest the approval and endpoint use: over the document minus its
    // integrity field, so an auditor never sees two "digests" for one artifact.
    digest: digestOf(Object.fromEntries(Object.entries(document).filter(([key]) => key !== 'integrity'))),
    offsets,
    legacy,
    inFlight,
    equivalences: groups,
    equivalencesByName,
    metadata: document.metadata ?? {},
    document
  };
}

/** Group implementation names that are explicitly declared equivalent. */
export function equivalentGroup(loaded, a, b) {
  const groups = loaded.equivalencesByName.get(a) ?? [];
  return groups.some(group => group.includes(b));
}
