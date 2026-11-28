/** Canonical signature of a two-argument method, e.g. `check(Temp,Reference)`. */
export function signatureOf(method) {
  return `${method.operation}(${method.parameters.join(',')})`;
}
