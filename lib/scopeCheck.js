// Static checks on a proposed pricing.js before it is ever executed. The sandbox is the second
// layer; this one rejects whole classes of escape attempts (modules, globals, network, timers)
// up front, including the one the sandbox does not block: the network.
//
// The patch format itself enforces "one file only": the model returns the content of pricing.js
// and nothing else, so it has no way to name another path.

const MAX_BYTES = 20_000;

const FORBIDDEN = [
  [/\bimport\b/, 'imports are not allowed'],
  [/\brequire\s*\(/, 'require() is not allowed'],
  [/\bprocess\b/, 'process is not allowed'],
  [/\bglobalThis\b|\bglobal\b|\bwindow\b|\bself\b/, 'global objects are not allowed'],
  [/\bfetch\b|\bXMLHttpRequest\b|\bWebSocket\b/, 'network APIs are not allowed'],
  [/\beval\b/, 'eval is not allowed'],
  [/\bFunction\b/, 'the Function constructor is not allowed'],
  [/\bconstructor\b/, 'constructor access is not allowed'],
  [/\b(setTimeout|setInterval|setImmediate|queueMicrotask)\b/, 'timers are not allowed'],
  [/\b(Worker|SharedArrayBuffer|Atomics|WebAssembly)\b/, 'threads and WebAssembly are not allowed'],
  [/__proto__|\bprototype\b/, 'prototype access is not allowed'],
];

export function scopeCheck(fileContent) {
  if (typeof fileContent !== 'string') {
    return { ok: false, violations: ['the patch must be the text of pricing.js'] };
  }
  const violations = [];
  if (Buffer.byteLength(fileContent) > MAX_BYTES) {
    violations.push(`the file is larger than ${MAX_BYTES} bytes`);
  }
  if (!/\bexport\s+(async\s+)?function\s+quote\s*\(/.test(fileContent)) {
    violations.push('the file must export a function named quote');
  }
  for (const [pattern, message] of FORBIDDEN) {
    if (pattern.test(fileContent)) violations.push(message);
  }
  return { ok: violations.length === 0, violations };
}
