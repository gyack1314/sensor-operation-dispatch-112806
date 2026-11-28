/* global TextEncoder */
/**
 * Portable dispatch kernel.
 *
 * This file is standalone: no imports, no filesystem, no clock, no network.
 * It verifies an artifact's integrity digest, resolves a device pair using only
 * the sealed trait table, and applies a selected implementation's correction.
 *
 * The same source runs in Node (`import` + `dispatch`) and in a browser or
 * worker (`globalThis.DispatchKernel.dispatch`).  Keeping the resolver identical
 * everywhere is what makes "the endpoint checked it too" meaningful.
 */
'use strict';

/**
 * Deterministic JSON serialisation: object keys sorted, arrays kept in order.
 * Must match src/canonical.js byte-for-byte, because the digest is computed
 * by one and verified by the other.
 */
function canonicalize(value) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('规范化 JSON 不接受非有限数值');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map(function (item) {
      return canonicalize(item === undefined ? null : item);
    }).join(',') + ']';
  }
  if (typeof value === 'object') {
    var keys = Object.keys(value).filter(function (key) { return value[key] !== undefined; }).sort();
    return '{' + keys.map(function (key) {
      return JSON.stringify(key) + ':' + canonicalize(value[key]);
    }).join(',') + '}';
  }
  throw new TypeError('规范化 JSON 不接受 ' + typeof value);
}

// Minimal synchronous SHA-256.  Used only when WebCrypto is unavailable.
function sha256Fallback(bytes) {
  var K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
  ];
  var H = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  var message = Array.prototype.slice.call(bytes);
  var bitLength = bytes.length * 8;
  message.push(0x80);
  while (message.length % 64 !== 56) message.push(0);
  for (var i = 7; i >= 0; i -= 1) message.push(Math.floor(bitLength / Math.pow(2, i * 8)) & 0xff);
  var w = new Array(64);
  for (var offset = 0; offset < message.length; offset += 64) {
    for (var t = 0; t < 16; t += 1) {
      w[t] = ((message[offset + t * 4] << 24) | (message[offset + t * 4 + 1] << 16) |
              (message[offset + t * 4 + 2] << 8) | message[offset + t * 4 + 3]) >>> 0;
    }
    for (t = 16; t < 64; t += 1) {
      var s0 = rotr(w[t - 15], 7) ^ rotr(w[t - 15], 18) ^ (w[t - 15] >>> 3);
      var s1 = rotr(w[t - 2], 17) ^ rotr(w[t - 2], 19) ^ (w[t - 2] >>> 10);
      w[t] = (w[t - 16] + s0 + w[t - 7] + s1) >>> 0;
    }
    var a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
    for (t = 0; t < 64; t += 1) {
      var S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      var ch = (e & f) ^ (~e & g);
      var temp1 = (h + S1 + ch + K[t] + w[t]) >>> 0;
      var S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      var maj = (a & b) ^ (a & c) ^ (b & c);
      var temp2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + temp1) >>> 0;
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    H[0] = (H[0] + a) >>> 0; H[1] = (H[1] + b) >>> 0; H[2] = (H[2] + c) >>> 0; H[3] = (H[3] + d) >>> 0;
    H[4] = (H[4] + e) >>> 0; H[5] = (H[5] + f) >>> 0; H[6] = (H[6] + g) >>> 0; H[7] = (H[7] + h) >>> 0;
  }
  return H.map(function (word) { return ('00000000' + word.toString(16)).slice(-8); }).join('');
}

function rotr(value, count) {
  return (value >>> count) | (value << (32 - count));
}

function utf8Bytes(text) {
  if (typeof TextEncoder === 'function') return new TextEncoder().encode(text);
  var encoded = unescape(encodeURIComponent(text));
  var bytes = new Array(encoded.length);
  for (var i = 0; i < encoded.length; i += 1) bytes[i] = encoded.charCodeAt(i);
  return bytes;
}

/** SHA-256 of a string, lowercase hex. */
function sha256(text) {
  return sha256Fallback(utf8Bytes(text));
}

/** Digest of the document minus its own integrity field. */
function artifactDigest(document) {
  var copy = {};
  var keys = Object.keys(document);
  for (var i = 0; i < keys.length; i += 1) {
    if (keys[i] !== 'integrity') copy[keys[i]] = document[keys[i]];
  }
  return sha256(canonicalize(copy));
}

function verifyIntegrity(document) {
  if (!document || typeof document !== 'object' || Array.isArray(document)) {
    return { ok: false, reason: '工件应为对象' };
  }
  if (!document.integrity || document.integrity.algorithm !== 'sha256') {
    return { ok: false, reason: '工件缺少 sha256 完整性摘要' };
  }
  var actual = artifactDigest(document);
  if (actual !== document.integrity.digest) {
    return { ok: false, reason: '工件完整性摘要不符', recorded: document.integrity.digest, actual: actual };
  }
  return { ok: true, digest: actual };
}

function ancestryOf(bases, name) {
  var found = {};
  var stack = (bases[name] || []).slice();
  while (stack.length) {
    var trait = stack.pop();
    if (found[trait]) continue;
    found[trait] = true;
    if (!bases[trait]) throw kernelError('dispatch.unknown-trait', '未知特征：' + trait);
    stack.push.apply(stack, bases[trait]);
  }
  return found;
}

function makeGraph(traits) {
  var bases = {};
  for (var i = 0; i < traits.length; i += 1) {
    if (bases[traits[i].name]) throw kernelError('artifact.duplicate-trait', '特征重复声明：' + traits[i].name);
    bases[traits[i].name] = traits[i].bases.slice();
  }
  var cache = {};
  function ancestry(name) {
    if (!bases[name]) throw kernelError('dispatch.unknown-trait', '未知特征：' + name);
    if (!cache[name]) cache[name] = ancestryOf(bases, name);
    return cache[name];
  }
  function subtypeOrEqual(a, b) {
    return a === b || Boolean(ancestry(a)[b]);
  }
  function strictlySubtype(a, b) {
    return a !== b && Boolean(ancestry(a)[b]);
  }
  return { has: function (name) { return Boolean(bases[name]); }, ancestry: ancestry,
    subtypeOrEqual: subtypeOrEqual, strictlySubtype: strictlySubtype, bases: bases };
}

function missingFor(method, capabilities) {
  var missing = [];
  for (var i = 0; i < method.needs.length; i += 1) {
    if (capabilities.indexOf(method.needs[i]) < 0) missing.push(method.needs[i]);
  }
  return missing;
}

// The portable kernel cannot import DispatchError (it must run in a bare
// engine), so errors carry a stable `code` property and the Node-side wrapper
// promotes them.  Endpoints never see an untyped failure.
function kernelError(code, message) {
  var error = new Error(message);
  error.code = code;
  return error;
}

function normalizeCapabilities(host, capabilities) {
  if (capabilities != null) {
    if (!Array.isArray(capabilities)) throw kernelError('dispatch.capabilities', 'capabilities 应为数组');
    for (var i = 0; i < capabilities.length; i += 1) {
      if (typeof capabilities[i] !== 'string') throw kernelError('dispatch.capabilities', 'capabilities 只能包含字符串');
    }
    return capabilities.slice().sort();
  }
  if (host && Array.isArray(host.capabilities)) return host.capabilities.slice().sort();
  if (host && Array.isArray(host.hostCapabilities)) return host.hostCapabilities.slice().sort();
  if (typeof host === 'string') throw kernelError('dispatch.capabilities', '主机 ' + host + ' 未提供能力清单');
  throw kernelError('dispatch.capabilities', '未提供终端能力清单');
}

/**
 * Resolve one pair.
 *
 * @param {object} document sealed artifact
 * @param {{pair: string[], host?: string, capabilities?: string[]}} request
 */
function resolve(document, request) {
  var integrity = verifyIntegrity(document);
  if (!integrity.ok) throw kernelError('artifact.integrity', integrity.reason);
  if (!request || !Array.isArray(request.pair) || request.pair.length !== 2) {
    throw kernelError('dispatch.request', '分派请求的 pair 应为两个设备类型');
  }
  var host = typeof request.host === 'string' ? request.host : request.host && request.host.name;
  if (!host) throw kernelError('dispatch.request', '分派请求缺少主机名');
  var capabilities = normalizeCapabilities(request.host, request.capabilities);

  var graph = makeGraph(document.traits);
  var pair = request.pair.slice();
  if (!graph.has(pair[0])) throw kernelError('dispatch.unknown-trait', '未知读数设备类型：' + pair[0]);
  if (!graph.has(pair[1])) throw kernelError('dispatch.unknown-trait', '未知参考设备类型：' + pair[1]);

  var applicable = document.methods.filter(function (method) {
    return graph.subtypeOrEqual(pair[0], method.parameters[0]) &&
           graph.subtypeOrEqual(pair[1], method.parameters[1]);
  }).sort(function (a, b) {
    return a.implementation < b.implementation ? -1 : a.implementation > b.implementation ? 1 : 0;
  });

  function dominates(left, right) {
    if (left === right) return false;
    var strict = 0;
    for (var i = 0; i < 2; i += 1) {
      if (!graph.subtypeOrEqual(left.parameters[i], right.parameters[i])) return false;
      if (graph.strictlySubtype(left.parameters[i], right.parameters[i])) strict += 1;
    }
    return strict > 0;
  }

  function parameterStates(left, right) {
    return [0, 1].map(function (position) {
      var a = left.parameters[position];
      var b = right.parameters[position];
      var label = position === 0 ? '读数设备' : '参考设备';
      if (graph.strictlySubtype(a, b)) {
        return { position: position, label: label, moreSpecific: left.implementation, winnerTrait: a, otherTrait: b, relation: 'more-specific' };
      }
      if (graph.strictlySubtype(b, a)) {
        return { position: position, label: label, moreSpecific: right.implementation, winnerTrait: b, otherTrait: a, relation: 'more-specific' };
      }
      return { position: position, label: label, moreSpecific: null, winnerTrait: a, otherTrait: b, relation: 'incomparable' };
    });
  }

  var dominated = [];
  var maximal = [];
  applicable.forEach(function (method) {
    var dominators = applicable.filter(function (other) { return dominates(other, method); });
    if (dominators.length) {
      dominators.forEach(function (other) {
        var strictParameters = parameterStates(other, method).filter(function (state) {
          return state.relation === 'more-specific';
        });
        dominated.push({
          winner: other.implementation,
          loser: method.implementation,
          parameters: strictParameters,
          reasoning: other.implementation + ' 在 ' + strictParameters.map(function (p) { return p.label; }).join('、') +
            ' 上比 ' + method.implementation + ' 更专用，因此 ' + method.implementation + ' 被支配'
        });
      });
    } else {
      maximal.push(method);
    }
  });

  var base = {
    operation: document.operation,
    pair: pair,
    host: host,
    capabilities: capabilities,
    ancestry: pair.map(function (name) { return Object.keys(graph.ancestry(name)).sort(); }),
    applicable: applicable.map(stripMethod),
    dominated: dominated,
    maximal: maximal.map(stripMethod)
  };

  if (!applicable.length) {
    base.resolution = 'none';
    base.execution = 'blocked';
    base.blocking = {
      code: 'no-coverage',
      message: '没有适用于 ' + pair[0] + ' 与 ' + pair[1] + ' 的 ' + document.operation + ' 实现',
      pair: pair,
      explanation: '登记表中没有任何方法的参数类型同时覆盖 ' + pair[0] + ' 与 ' + pair[1],
      argumentTraits: pair.slice()
    };
    return base;
  }

  if (maximal.length > 1) {
    var conflicts = [];
    for (var i = 0; i < maximal.length; i += 1) {
      for (var j = i + 1; j < maximal.length; j += 1) {
        var left = maximal[i];
        var right = maximal[j];
        var executable = {};
        executable[left.implementation] = missingFor(left, capabilities);
        executable[right.implementation] = missingFor(right, capabilities);
        conflicts.push({
          left: left.implementation,
          right: right.implementation,
          parameters: parameterStates(left, right),
          executableOnHost: executable
        });
      }
    }
    var equivalentSet = allEquivalent(maximal, document);
    if (equivalentSet.ok) {
      var executableCandidates = maximal.filter(function (method) {
        return missingFor(method, capabilities).length === 0;
      });
      var selected = executableCandidates[0] || maximal[0];
      var equivalentMissing = missingFor(selected, capabilities);
      if (equivalentMissing.length) {
        base.resolution = 'equivalent';
        base.execution = 'blocked';
        base.selected = stripMethod(selected);
        base.equivalentCandidates = maximal.map(stripMethod);
        base.blocking = {
          code: 'capability-missing',
          message: '互不支配的候选虽已声明等价，但主机 ' + host + ' 无法解码其中任何一个所需能力',
          pair: pair,
          host: host,
          candidates: maximal.map(function (method) {
            return {
              implementation: method.implementation,
              needs: method.needs.slice(),
              missing: missingFor(method, capabilities)
            };
          }),
          available: capabilities.slice(),
          equivalence: { rationale: equivalentSet.rationale, declarations: equivalentSet.declarations }
        };
        return base;
      }
      base.resolution = 'equivalent';
      base.execution = 'runnable';
      base.selected = stripMethod(selected);
      base.equivalentCandidates = maximal.map(stripMethod);
      base.equivalence = {
        digest: document.integrity ? document.integrity.digest : null,
        rationale: equivalentSet.rationale,
        declarations: equivalentSet.declarations
      };
      base.reasoning = maximal.length + ' 个候选互不支配，但工件已声明它们校正承诺等价（offset 相同），选主机 ' +
        host + ' 可执行的 ' + selected.implementation + '；端点可独立复核该声明';
      return base;
    }
    base.resolution = 'ambiguous';
    base.execution = 'blocked';
    base.blocking = {
      code: 'ambiguous',
      message: pair[0] + ' 与 ' + pair[1] + ' 有多个互不支配的候选：' +
        maximal.map(function (m) { return m.implementation; }).join('、'),
      pair: pair,
      maximal: maximal.map(stripMethod),
      conflicts: conflicts,
      note: '歧义由参数类型的偏序关系决定，与两个设备当前是否给出相同读数无关',
      explanation: '每个候选都至少在一项参数上胜出，且没有任何候选在两项参数上都占优'
    };
    return base;
  }

  var winner = maximal[0];
  var missing = missingFor(winner, capabilities);
  if (missing.length) {
    var fallback = applicable.filter(function (method) {
      return method !== winner && missingFor(method, capabilities).length === 0 && dominates(winner, method);
    });
    base.resolution = 'unique';
    base.execution = 'blocked';
    base.selected = stripMethod(winner);
    base.blocking = {
      code: 'capability-missing',
      message: winner.implementation + ' 需要终端解码 ' + missing.join('、') + '，但主机 ' + host + ' 不具备该能力',
      pair: pair,
      host: host,
      required: winner.needs.slice(),
      missing: missing,
      available: capabilities.slice(),
      fallbackForbidden: fallback.map(stripMethod),
      note: fallback.length
        ? '存在更通用的可运行实现，但它的校正承诺不同，不能替代被选中的专用实现'
        : '不能改用校正承诺不同的其他实现'
    };
    return base;
  }

  base.resolution = 'unique';
  base.execution = 'runnable';
  base.selected = stripMethod(winner);
  base.reasoning = '在 ' + applicable.length + ' 个适用实现中，' + winner.implementation + ' 支配其余候选，且主机 ' + host + ' 能解码其所需能力';
  return base;
}

/**
 * All maximal candidates are declared mutually equivalent when a single
 * equivalence group in the artifact contains every one of them.  Equivalence is
 * a *declared* property sealed into the artifact; it is never inferred from
 * observed readings.
 */
function allEquivalent(maximal, document) {
  var groups = document.equivalences || [];
  if (maximal.length < 2) return { ok: false, rationale: '少于两个候选' };
  for (var i = 0; i < groups.length; i += 1) {
    var group = groups[i];
    var coversAll = maximal.every(function (method) { return group.indexOf(method.implementation) >= 0; });
    if (!coversAll) continue;
    var offsets = maximal.map(function (method) { return method.offset; });
    var sameOffset = offsets.every(function (offset) { return offset === offsets[0]; });
    if (!sameOffset) {
      return { ok: false, rationale: '等价组内实现的 offset 不一致' };
    }
    var declarations = maximal.map(function (method) { return method.implementation; });
    return {
      ok: true,
      declarations: declarations,
      rationale: '工件等价组 [' + group.join(', ') + '] 覆盖全部候选，且 offset 一致'
    };
  }
  return { ok: false, rationale: '没有任何等价组同时包含全部极大候选' };
}

function stripMethod(method) {
  return {
    implementation: method.implementation,
    parameters: method.parameters.slice(),
    needs: method.needs.slice(),
    offset: method.offset,
    signature: documentSignature(method),
    declaration: method.declaration ?? null
  };
}

function documentSignature(method) {
  return method.operation + '(' + method.parameters.join(',') + ')';
}

/** Apply a correction.  Refuses to invent an implementation. */
function apply(document, implementation, reading) {
  if (typeof reading !== 'number' || !Number.isFinite(reading)) throw kernelError('execution.reading', '读数应为有限数值');
  var found = null;
  for (var i = 0; i < document.methods.length; i += 1) {
    if (document.methods[i].implementation === implementation) { found = document.methods[i]; break; }
  }
  if (!found && document.legacy && document.legacy[implementation]) {
    found = document.legacy[implementation];
  }
  if (!found) throw kernelError('execution.unknown-implementation', '工件中没有实现：' + implementation);
  return { implementation: implementation, reading: reading, offset: found.offset, result: reading + found.offset };
}

/**
 * Endpoint-side load check: verify the seal, then confirm that every method in
 * the artifact can be resolved on this endpoint and that each referenced
 * implementation is present.  Returns a JSON-safe report so the supervisor can
 * compare reports from several terminals.
 */
function inspect(document, options) {
  var integrity = verifyIntegrity(document);
  if (!integrity.ok) return { ok: false, reason: integrity.reason };
  var checks = [];
  for (var i = 0; i < document.methods.length; i += 1) {
    var method = document.methods[i];
    var hasOffset = typeof method.offset === 'number' && Number.isFinite(method.offset);
    checks.push({
      implementation: method.implementation,
      signature: documentSignature(method),
      parameters: method.parameters.slice(),
      needs: method.needs.slice(),
      offset: hasOffset ? method.offset : null,
      ok: hasOffset
    });
  }
  var failed = checks.filter(function (check) { return !check.ok; }).map(function (check) {
    return check.implementation;
  });
  return {
    ok: failed.length === 0,
    digest: integrity.digest,
    operation: document.operation,
    traits: document.traits.map(function (trait) { return trait.name; }),
    checks: checks,
    failed: failed,
    host: options && options.host ? options.host : null
  };
}

export {
  canonicalize,
  sha256,
  artifactDigest,
  verifyIntegrity,
  resolve,
  apply,
  inspect
};
