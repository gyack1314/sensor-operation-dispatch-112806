import { DispatchError } from './errors.js';
import { isIdentifier } from './traits.js';

const KEYWORDS = new Set(['trait', 'method', 'needs']);

/**
 * Parser for the registry DSL.
 *
 *   trait Name
 *   trait Name : Base, OtherBase
 *   method name(Trait, Trait) => implementation [needs capability,capability]
 *
 * Blank lines and `#` comments are ignored.  A line may not span lines; this is
 * deliberate so diagnostics can always point at one source line.
 */
export function parseRegistry(text, sourceName = 'registry.dispatch') {
  if (typeof text !== 'string') {
    throw new DispatchError('parse.registry', '登记表必须是文本', { source: sourceName });
  }
  const traits = [];
  const methods = [];
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const lineNumber = index + 1;
    const raw = lines[index];
    const stripped = raw.replace(/#.*$/, '').trim();
    if (!stripped) continue;
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(raw)) {
      throw new DispatchError('parse.control-character', `${sourceName}:${lineNumber} 含控制字符`, {
        source: sourceName, line: lineNumber
      });
    }
    const directive = stripped.split(/\s+/, 1)[0];
    if (directive === 'trait') {
      traits.push(parseTrait(stripped, sourceName, lineNumber, raw));
    } else if (directive === 'method') {
      methods.push(parseMethod(stripped, sourceName, lineNumber, raw));
    } else {
      throw new DispatchError('parse.unknown-directive', `${sourceName}:${lineNumber} 无法识别的指令：${stripped}`, {
        source: sourceName, line: lineNumber, text: stripped
      });
    }
  }
  return { traits, methods };
}

function fail(sourceName, lineNumber, code, message, extra = {}) {
  throw new DispatchError(code, `${sourceName}:${lineNumber} ${message}`, { source: sourceName, line: lineNumber, ...extra });
}

function parseTrait(line, sourceName, lineNumber, raw) {
  const match = /^trait\s+([^\s:]+)\s*(?::\s*(.*))?$/.exec(line);
  if (!match) fail(sourceName, lineNumber, 'parse.trait', '特征声明语法错误', { text: raw });
  const [, name, baseText] = match;
  if (!isIdentifier(name)) fail(sourceName, lineNumber, 'parse.trait-name', `非法特征名：${name}`, { trait: name });
  const bases = baseText === undefined || baseText.trim() === ''
    ? []
    : baseText.split(',').map(part => part.trim());
  for (const base of bases) {
    if (!isIdentifier(base)) fail(sourceName, lineNumber, 'parse.trait-base', `非法基类名：${base}`, { trait: name, base });
  }
  return { kind: 'trait', name, bases, declaration: `${sourceName}:${lineNumber}` };
}

function parseMethod(line, sourceName, lineNumber, raw) {
  const match = /^method\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(([^)]*)\)\s*=>\s*([^\s]+)\s*(?:needs\s+(.*))?$/.exec(line);
  if (!match) fail(sourceName, lineNumber, 'parse.method', '方法声明语法错误', { text: raw });
  const [, operation, paramsText, implementation, needsText] = match;
  const params = paramsText.split(',').map(part => part.trim());
  if (params.length !== 2) {
    fail(sourceName, lineNumber, 'parse.arity', `方法 ${operation} 必须有两个参数，实际 ${params.length} 个`, { operation });
  }
  for (const param of params) {
    if (!isIdentifier(param)) fail(sourceName, lineNumber, 'parse.parameter', `非法参数类型：${param}`, { operation, parameter: param });
  }
  if (!isIdentifier(implementation)) {
    fail(sourceName, lineNumber, 'parse.implementation', `非法实现名：${implementation}`, { operation, implementation });
  }
  const needs = needsText === undefined || needsText.trim() === ''
    ? []
    : needsText.split(',').map(part => part.trim());
  if (new Set(needs).size !== needs.length) {
    fail(sourceName, lineNumber, 'parse.needs-duplicate', `实现 ${implementation} 重复声明能力`, { implementation, needs });
  }
  for (const capability of needs) {
    if (!isIdentifier(capability)) {
      fail(sourceName, lineNumber, 'parse.capability', `非法能力名：${capability}`, { implementation, capability });
    }
    if (KEYWORDS.has(capability)) {
      fail(sourceName, lineNumber, 'parse.capability', `能力名不能使用关键字：${capability}`, { implementation, capability });
    }
  }
  return {
    kind: 'method',
    operation,
    parameters: params,
    implementation,
    needs,
    declaration: `${sourceName}:${lineNumber}`
  };
}

/** Render a method back to DSL form; used for artifacts and diagnostics. */
export function formatMethod(method) {
  const needs = method.needs.length ? ` needs ${method.needs.join(',')}` : '';
  return `method ${method.operation}(${method.parameters.join(', ')}) => ${method.implementation}${needs}`;
}

export function formatTrait(trait) {
  return trait.bases.length ? `trait ${trait.name} : ${trait.bases.join(', ')}` : `trait ${trait.name}`;
}
