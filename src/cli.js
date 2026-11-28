import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createApproval, verifyApproval, approvalMatches } from './approval.js';
import { canonicalize, verifySeal } from './canonical.js';
import { buildArtifact, loadArtifact } from './compile.js';
import { compileDeployment } from './deployment.js';
import { parseEditSpec } from './deployment-config.js';
import { DispatchError } from './errors.js';
import { Endpoint } from './endpoint.js';
import { compileRegistry } from './registry.js';
import * as kernel from './portable/kernel.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');

export const USAGE = `用法：node src/cli.js <命令> [选项]

命令：
  review   [--inputs 目录] [--out 文件]
      编译基础登记表与各代加载方案，输出复核报告：哪些设备组合失去保证、
      哪些仍可平滑引入、在途检定如何处置。默认读取 inputs/。

  build    [--inputs 目录] [--out 目录]
      生成可装载工件（每代一个 JSON 文件）及摘要清单，供审批。

  approve  --artifact 文件 --by 姓名 [--out 文件] [--note 说明]
      为指定工件签发密封审批记录。审批绑定工件的 SHA-256 摘要。

  inspect  --artifact 文件 [--approval 文件]
      校验工件完整性（及审批匹配），列出自检结果。

  dispatch --artifact 文件 --pair 读数设备,参考设备 --host 终端 [--caps a,b]
      解析一个设备组合，输出唯一适用/无覆盖/歧义判定及逐参数比较依据。

  check    --artifact 文件 --pair 读数,参考 --host 终端 --reading 数值
            [--caps a,b] [--check-id 编号]
      执行一次检定校正（不落盘，供脚本快速验证）。

  serve    [--inputs 目录] [--port 8787]
      启动本地检定台：装载/审批工件、向多个终端提交设备组合、查看校正结果。
`;

function parseArgs(argv) {
  const options = {};
  const positional = [];
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[index + 1];
      if (next === undefined || next.startsWith('--')) {
        options[key] = true;
      } else {
        options[key] = next;
        index += 1;
      }
    } else {
      positional.push(token);
    }
  }
  return { options, positional };
}

function splitPair(value) {
  if (typeof value !== 'string' || !value.includes(',')) {
    throw new DispatchError('cli.pair', '--pair 应为「读数设备,参考设备」');
  }
  const pair = value.split(',').map(part => part.trim());
  if (pair.length !== 2 || pair.some(part => !part)) {
    throw new DispatchError('cli.pair', '--pair 应为两个非空的设备类型');
  }
  return pair;
}

function splitList(value) {
  if (value === undefined) return [];
  if (value === true) return [];
  return value.split(',').map(part => part.trim()).filter(Boolean);
}

async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}

async function loadInputs(directory) {
  const base = directory ? resolve(directory) : join(ROOT, 'inputs');
  const registryText = await readFile(join(base, 'registry.dispatch'), 'utf8');
  const deployment = await readJson(join(base, 'deployment.json'));
  return { base, registryText, deployment };
}

export async function reviewCommand(options) {
  const { base, registryText, deployment } = await loadInputs(options.inputs);
  const compiled = compileDeployment({ registryText, deployment, source: base });
  const report = compiled.report;
  report.approvalRequests = Object.entries(report.digests).map(([generation, digest]) => ({
    generation,
    digest,
    loadable: Boolean(compiled.loaded[generation]),
    summary: summarizeGeneration(compiled.loaded[generation])
  }));
  if (options.out) {
    await writeFile(resolve(options.out), JSON.stringify(report, null, 2) + '\n');
  }
  return report;
}

function summarizeGeneration(loaded) {
  if (!loaded) return null;
  return {
    operation: loaded.registry.operation,
    methodCount: loaded.document.methods.length,
    methods: loaded.document.methods.map(method => ({
      implementation: method.implementation,
      signature: `${method.operation}(${method.parameters.join(',')})`,
      needs: [...method.needs],
      offset: method.offset
    })),
    legacy: Object.keys(loaded.legacy),
    inFlight: loaded.inFlight.map(entry => entry.id),
    equivalences: loaded.equivalences
  };
}

export async function buildCommand(options) {
  const { base, registryText, deployment } = await loadInputs(options.inputs);
  const compiled = compileDeployment({ registryText, deployment, source: base });
  const outDir = resolve(options.out ?? join(ROOT, 'dist'));
  await mkdir(outDir, { recursive: true });
  const manifest = { format: 'sensor-dispatch-manifest/1', source: base, artifacts: [] };
  for (const [generation, artifact] of Object.entries(compiled.generations)) {
    const name = `${generation}.artifact.json`;
    await writeFile(join(outDir, name), JSON.stringify(artifact, null, 2) + '\n');
    const loaded = compiled.loaded[generation];
    manifest.artifacts.push({
      generation,
      file: name,
      digest: kernel.artifactDigest(artifact),
      retentionPolicy: loaded.metadata.retentionPolicy,
      methods: loaded.document.methods.length,
      legacy: Object.keys(loaded.legacy),
      inFlight: loaded.inFlight.map(entry => entry.id)
    });
    if (compiled.transitions[`base->${generation}`]) {
      const transition = compiled.transitions[`base->${generation}`];
      manifest.artifacts.at(-1).transition = {
        totals: transition.totals,
        lost: transition.lostGuarantees.map(row => ({
          host: row.host, pair: row.pair, status: row.status, reason: row.reason
        })),
        smooth: transition.smooth.map(row => ({
          host: row.host, pair: row.pair, status: row.status, reason: row.reason
        }))
      };
      manifest.artifacts.at(-1).inFlight = compiled.inFlight[`base->${generation}`].map(item => ({
        check: item.check, status: item.status, detail: item.detail
      }));
    }
  }
  await writeFile(join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  await writeFile(join(outDir, 'review.json'), JSON.stringify(compiled.report, null, 2) + '\n');
  return { outDir, manifest };
}

export async function approveCommand(options) {
  if (!options.artifact) throw new DispatchError('cli.usage', '缺少 --artifact');
  if (!options.by || options.by === true) throw new DispatchError('cli.usage', '缺少 --by 审批人');
  const artifact = await readJson(options.artifact);
  const seal = verifySeal(artifact, '工件');
  if (!seal.ok) throw new DispatchError('cli.approval', seal.reason);
  const approval = createApproval(artifact, { by: options.by, note: options.note && options.note !== true ? options.note : '' });
  if (options.out) {
    await writeFile(resolve(options.out), JSON.stringify(approval, null, 2) + '\n');
  }
  return approval;
}

export async function inspectCommand(options) {
  if (!options.artifact) throw new DispatchError('cli.usage', '缺少 --artifact');
  const artifact = await readJson(options.artifact);
  const seal = verifySeal(artifact, '工件');
  const portable = kernel.inspect(artifact);
  const result = { artifact: options.artifact, seal, portable };
  if (options.approval) {
    const approval = await readJson(options.approval);
    result.approval = verifyApproval(approval);
    result.approvalMatch = approvalMatches(artifact, approval);
  }
  return result;
}

export async function dispatchCommand(options) {
  if (!options.artifact) throw new DispatchError('cli.usage', '缺少 --artifact');
  if (!options.pair || options.pair === true) throw new DispatchError('cli.usage', '缺少 --pair');
  if (!options.host || options.host === true) throw new DispatchError('cli.usage', '缺少 --host');
  const artifact = await readJson(options.artifact);
  const pair = splitPair(options.pair);
  const capabilities = options.caps === undefined ? [] : splitList(options.caps);
  try {
    return kernel.resolve(artifact, { pair, host: options.host, capabilities });
  } catch (error) {
    if (error instanceof Error && !(error instanceof DispatchError)) {
      throw new DispatchError('cli.dispatch', error.message, { cause: error });
    }
    throw error;
  }
}

export async function checkCommand(options) {
  if (!options.artifact) throw new DispatchError('cli.usage', '缺少 --artifact');
  const artifact = await readJson(options.artifact);
  const pair = splitPair(options.pair);
  const capabilities = options.caps === undefined ? [] : splitList(options.caps);
  const endpoint = new Endpoint({
    name: options.host && options.host !== true ? options.host : 'cli',
    capabilities,
    artifact,
    clock: () => '2026-11-28T00:00:00.000Z'
  });
  const checkId = options['check-id'] && options['check-id'] !== true
    ? options['check-id']
    : 'check-1';
  const reading = Number(options.reading);
  if (!Number.isFinite(reading)) throw new DispatchError('cli.usage', '--reading 应为数值');
  const started = endpoint.start({ checkId, pair, reading });
  if (started.status === 'blocked') return { checkId, status: 'blocked', resolution: started.resolution };
  return {
    checkId,
    status: 'started',
    implementation: started.implementation,
    offset: started.offset,
    initialResult: started.initialResult,
    resolution: {
      resolution: started.resolution.resolution,
      execution: started.resolution.execution,
      selected: started.resolution.selected,
      reasoning: started.resolution.reasoning
    }
  };
}

/** JSON-safe stringify that sorts keys, so CLI output diffs cleanly. */
export function stableJson(value) {
  return JSON.stringify(JSON.parse(canonicalize(value)), null, 2);
}

export async function main(argv, io = { log: console.log, error: console.error }) {
  const { options, positional } = parseArgs(argv);
  const command = positional[0];
  if (!command || command === 'help' || options.help) {
    io.log(USAGE);
    return 0;
  }
  try {
    switch (command) {
      case 'review': {
        const report = await reviewCommand(options);
        io.log(JSON.stringify(report, null, 2));
        return 0;
      }
      case 'build': {
        const { outDir, manifest } = await buildCommand(options);
        io.log(JSON.stringify({ outDir, artifacts: manifest.artifacts.map(item => ({ generation: item.generation, file: item.file, digest: item.digest })) }, null, 2));
        return 0;
      }
      case 'approve': {
        const approval = await approveCommand(options);
        if (!options.out) io.log(JSON.stringify(approval, null, 2));
        return 0;
      }
      case 'inspect': {
        io.log(JSON.stringify(await inspectCommand(options), null, 2));
        return 0;
      }
      case 'dispatch': {
        io.log(JSON.stringify(await dispatchCommand(options), null, 2));
        return 0;
      }
      case 'check': {
        io.log(JSON.stringify(await checkCommand(options), null, 2));
        return 0;
      }
      case 'serve': {
        const { serve } = await import('./server.js');
        await serve({ inputs: options.inputs, port: Number(options.port ?? 8787), host: options.hostname, log: io.log });
        return 0;
      }
      default:
        io.error(`未知命令：${command}\n\n${USAGE}`);
        return 2;
    }
  } catch (error) {
    if (error instanceof DispatchError) {
      io.error(`${error.code}: ${error.message}`);
      if (Object.keys(error.details).length) io.error(JSON.stringify(error.details, null, 2));
      return 1;
    }
    io.error(error.stack ?? String(error));
    return 1;
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const code = await main(process.argv.slice(2));
  process.exitCode = code;
}

export { parseArgs, splitPair, splitList, parseEditSpec, compileRegistry, buildArtifact, loadArtifact, kernel, Endpoint };
