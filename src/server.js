import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { approvalMatches, createApproval, verifyApproval } from './approval.js';
import { verifySeal } from './canonical.js';
import { loadArtifact } from './compile.js';
import { compileDeployment } from './deployment.js';
import { DispatchError } from './errors.js';
import { Endpoint } from './endpoint.js';
import { Ledger } from './ledger.js';
import { PAGE } from './page.js';
import * as kernel from './portable/kernel.js';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const MAX_BODY = 1 << 20;

/**
 * The bench service.  It is deliberately small and local-only:
 *
 *   - serves one HTML page plus JSON
 *   - accepts artifacts only as JSON (never as file paths), verifies their seal,
 *     and refuses activation without a sealed approval naming that digest
 *   - records every mutation on a terminal's append-only ledger
 *
 * Terminals are logical (`cart`, `desk`, ...), each with its own capability
 * list and ledger, so a supervisor can submit the same pair to different
 * endpoints and compare the results.
 */
export async function createBench({ inputs, clock } = {}) {
  const baseDir = inputs ? resolve(inputs) : resolve(HERE, '..', 'inputs');
  const registryText = await readFile(join(baseDir, 'registry.dispatch'), 'utf8');
  const deployment = JSON.parse(await readFile(join(baseDir, 'deployment.json'), 'utf8'));
  const compiled = compileDeployment({ registryText, deployment, source: baseDir });

  const bench = {
    baseDir,
    deployment,
    compiled,
    clock: clock ?? (() => new Date().toISOString()),
    endpoints: new Map(),
    approvals: new Map(),
    history: []
  };
  for (const [name, capabilities] of Object.entries(deployment.hosts)) {
    bench.endpoints.set(name, new Endpoint({
      name,
      capabilities,
      ledger: new Ledger({ clock: bench.clock })
    }));
  }
  return bench;
}

function send(response, status, body) {
  const html = typeof body === 'string';
  response.writeHead(status, {
    'content-type': html ? 'text/html; charset=utf-8' : 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'",
    'referrer-policy': 'no-referrer'
  });
  response.end(html ? body : JSON.stringify(body, null, 2));
}

async function readBody(request) {
  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > MAX_BODY) throw new DispatchError('http.body-too-large', '请求体过大');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch (error) {
    throw new DispatchError('http.json', '请求体不是有效 JSON', { cause: error });
  }
}

function requireEndpoint(bench, name) {
  const endpoint = bench.endpoints.get(name);
  if (!endpoint) throw new DispatchError('bench.unknown-endpoint', `未知终端：${String(name)}`, { host: name });
  return endpoint;
}

function requireGeneration(bench, name) {
  const artifact = bench.compiled.generations[name];
  if (!artifact) {
    throw new DispatchError('bench.unknown-generation', `未知代次：${String(name)}`, {
      generation: name, available: Object.keys(bench.compiled.generations)
    });
  }
  return artifact;
}

function redact(entry) {
  const { resolution, ...rest } = entry;
  return {
    ...rest,
    resolution: resolution ? {
      resolution: resolution.resolution,
      execution: resolution.execution,
      selected: resolution.selected ?? null,
      blocking: resolution.blocking ?? null
    } : undefined
  };
}

/** Resolve an artifact from a request body or a generation name. */
function pickArtifact(bench, body) {
  if (body.artifact !== undefined) return body.artifact;
  if (typeof body.generation === 'string') return requireGeneration(bench, body.generation);
  throw new DispatchError('bench.load', '请求需要 artifact 或 generation');
}

/**
 * Approve one generation.  This is an explicit supervisor act recorded with the
 * approver's name and the exact artifact digest; nothing else can mint an
 * approval.  The approval is stored keyed by digest.
 */
export function approveGeneration(bench, body) {
  if (typeof body.by !== 'string' || !body.by.trim()) {
    throw new DispatchError('bench.approval', '审批需要审批人姓名', {});
  }
  const artifact = pickArtifact(bench, body);
  const seal = verifySeal(artifact, '工件');
  if (!seal.ok) throw new DispatchError('bench.approval', seal.reason);
  const approval = createApproval(artifact, {
    by: body.by,
    note: typeof body.note === 'string' ? body.note : '',
    clock: bench.clock
  });
  bench.approvals.set(seal.digest, approval);
  bench.history.push({ action: 'approve', digest: seal.digest, by: body.by, at: bench.clock() });
  return { approval, digest: seal.digest };
}

/**
 * Activate an approved artifact on one or more terminals.  Validation happens
 * for every target before any endpoint is mutated, so a rejected load can never
 * leave the bench half-updated.
 *
 * There is deliberately no way to skip approval over HTTP: the only way to mint
 * an approval is `POST /api/approve`, which records who approved what.  An
 * offline embedder can still call `Endpoint#load` directly.
 */
export function loadArtifactIntoBench(bench, body) {
  const artifact = pickArtifact(bench, body);
  const seal = verifySeal(artifact, '工件');
  if (!seal.ok) throw new DispatchError('bench.load', seal.reason);
  const approval = body.approval ?? bench.approvals.get(seal.digest);
  const approvalCheck = approval ? verifyApproval(approval) : { ok: false, reason: '未提供审批记录' };
  const match = approval ? approvalMatches(artifact, approval) : { ok: false, reason: '未提供审批记录' };
  if (!match.ok) {
    throw new DispatchError('bench.load', '工件未获审批：' + match.reason, { approvalCheck, match });
  }
  const targets = Array.isArray(body.hosts) && body.hosts.length ? body.hosts : [...bench.endpoints.keys()];
  for (const host of targets) requireEndpoint(bench, host);
  const loaded = loadArtifact(artifact); // single validation shared by all targets
  const portableChecks = targets.map(host => kernel.inspect(artifact, { host }));
  const failed = portableChecks.filter(check => !check.ok);
  if (failed.length) {
    throw new DispatchError('bench.load', '端点可移植内核拒绝了工件', { failed });
  }
  const at = bench.clock();
  for (const host of targets) {
    const endpoint = bench.endpoints.get(host);
    endpoint.load(artifact);
    endpoint.generation = loaded.metadata.generation ?? null;
  }
  bench.history.push({
    action: 'load',
    digest: seal.digest,
    generation: loaded.metadata.generation ?? null,
    hosts: targets,
    at,
    approvedBy: match.approvedBy
  });
  return {
    digest: seal.digest,
    generation: loaded.metadata.generation ?? null,
    retentionPolicy: loaded.metadata.retentionPolicy ?? null,
    hosts: targets.map(host => ({ host, capabilities: bench.endpoints.get(host).capabilities })),
    approval: { ok: true, approvedBy: match.approvedBy },
    endpointKernel: portableChecks
  };
}

function ensureLoaded(bench, host) {
  const endpoint = requireEndpoint(bench, host);
  if (!endpoint.artifact) throw new DispatchError('bench.not-loaded', `终端 ${host} 尚未装载工件`, { host });
  return endpoint;
}

function resolveRequest(body) {
  if (!body || typeof body !== 'object') throw new DispatchError('bench.request', '请求应为对象');
  if (!Array.isArray(body.pair) || body.pair.length !== 2) {
    throw new DispatchError('bench.request', 'pair 应为两个设备类型', { pair: body.pair });
  }
  return body;
}

export function dispatchOnBench(bench, body) {
  const request = resolveRequest(body);
  const endpoint = ensureLoaded(bench, request.host);
  return endpoint.resolve({ pair: request.pair, capabilities: request.capabilities });
}

export function startCheck(bench, body) {
  const request = resolveRequest(body);
  const endpoint = ensureLoaded(bench, request.host);
  if (typeof request.checkId !== 'string' || !request.checkId) {
    throw new DispatchError('bench.check-id', '检定需要 checkId');
  }
  if (typeof request.reading !== 'number' || !Number.isFinite(request.reading)) {
    throw new DispatchError('bench.reading', '检定需要数值初读数');
  }
  const entry = endpoint.start({
    checkId: request.checkId,
    pair: request.pair,
    reading: request.reading,
    capabilities: request.capabilities
  });
  return redact(entry);
}

export function finishCheck(bench, body) {
  if (!body || typeof body !== 'object') throw new DispatchError('bench.request', '请求应为对象');
  const endpoint = ensureLoaded(bench, body.host);
  if (typeof body.checkId !== 'string' || !body.checkId) {
    throw new DispatchError('bench.check-id', '检定需要 checkId');
  }
  if (typeof body.reading !== 'number' || !Number.isFinite(body.reading)) {
    throw new DispatchError('bench.reading', '检定需要数值终读数');
  }
  const entry = endpoint.finish({ checkId: body.checkId, reading: body.reading, capabilities: body.capabilities });
  return redact(entry);
}

export function carryOverCheck(bench, body) {
  if (!body || typeof body !== 'object') throw new DispatchError('bench.request', '请求应为对象');
  const endpoint = ensureLoaded(bench, body.host);
  const entry = endpoint.carryOver({
    checkId: body.checkId,
    reading: body.reading,
    previous: body.previous
  });
  return redact(entry);
}

export function benchState(bench) {
  return {
    format: 'sensor-dispatch-bench/1',
    generations: Object.fromEntries(Object.entries(bench.compiled.generations).map(([name, artifact]) => [name, {
      digest: kernel.artifactDigest(artifact),
      label: bench.compiled.loaded[name].metadata.generation,
      retentionPolicy: bench.compiled.loaded[name].metadata.retentionPolicy,
      traits: artifact.traits.map(trait => trait.name),
      approvedBy: bench.approvals.get(kernel.artifactDigest(artifact))?.approvedBy ?? null
    }])),
    hosts: Object.fromEntries([...bench.endpoints].map(([name, endpoint]) => [name, {
      capabilities: endpoint.capabilities,
      loadedDigest: endpoint.artifactDigest,
      generation: endpoint.generation ?? null,
      ledgerEntries: endpoint.ledger.entries.length
    }])),
    inFlight: bench.compiled.inFlight,
    transitions: Object.fromEntries(Object.entries(bench.compiled.transitions).map(([key, value]) => [key, {
      totals: value.totals,
      lost: value.lostGuarantees,
      smooth: value.smooth
    }])),
    queries: bench.compiled.queries,
    approvals: [...bench.approvals.values()].map(approval => ({
      digest: approval.artifactDigest, approvedBy: approval.approvedBy, approvedAt: approval.approvedAt
    })),
    history: bench.history
  };
}

/**
 * HTTP handler, exported separately from the server so it can be tested without
 * opening a socket.
 */
export function createHandler(bench) {
  return async function handle(request, response) {
    const url = new URL(request.url, 'http://localhost');
    try {
      if (request.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        return send(response, 200, PAGE);
      }
      if (request.method === 'GET' && url.pathname === '/api/state') {
        return send(response, 200, benchState(bench));
      }
      if (request.method === 'GET' && url.pathname === '/api/review') {
        return send(response, 200, bench.compiled.report);
      }
      if (request.method === 'GET' && url.pathname === '/api/artifact') {
        const artifact = requireGeneration(bench, url.searchParams.get('generation'));
        return send(response, 200, artifact);
      }
      if (request.method === 'GET' && url.pathname === '/api/ledger') {
        const host = url.searchParams.get('host');
        const endpoint = requireEndpoint(bench, host);
        return send(response, 200, { host, capabilities: endpoint.capabilities, entries: endpoint.ledger.toJSON() });
      }
      if (request.method === 'POST' && url.pathname === '/api/approve') {
        return send(response, 200, approveGeneration(bench, await readBody(request)));
      }
      if (request.method === 'POST' && url.pathname === '/api/load') {
        return send(response, 200, loadArtifactIntoBench(bench, await readBody(request)));
      }
      if (request.method === 'POST' && url.pathname === '/api/dispatch') {
        return send(response, 200, dispatchOnBench(bench, await readBody(request)));
      }
      if (request.method === 'POST' && url.pathname === '/api/check/start') {
        return send(response, 200, startCheck(bench, await readBody(request)));
      }
      if (request.method === 'POST' && url.pathname === '/api/check/finish') {
        return send(response, 200, finishCheck(bench, await readBody(request)));
      }
      if (request.method === 'POST' && url.pathname === '/api/check/carry-over') {
        return send(response, 200, carryOverCheck(bench, await readBody(request)));
      }
      return send(response, 404, { error: 'not-found', message: '未知路径' });
    } catch (error) {
      if (error instanceof DispatchError) {
        return send(response, 400, { error: error.code, message: error.message, details: error.details });
      }
      return send(response, 500, { error: 'internal', message: '内部错误' });
    }
  };
}

export async function serve({ inputs, port = 8787, host = '127.0.0.1', log = console.log } = {}) {
  const bench = await createBench({ inputs });
  const server = createServer(createHandler(bench));
  await new Promise((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolvePromise());
  });
  const address = server.address();
  log(`检定台已启动：http://${address.address}:${address.port}/`);
  log('仅绑定本机；工件需先审批才能装载。按 Ctrl+C 结束。');
  return { server, bench };
}
