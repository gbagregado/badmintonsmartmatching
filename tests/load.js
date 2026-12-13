/**
 * Loads the browser scripts (plain globals, no modules) into a Node vm
 * context with a fake localStorage, so the pure logic can be unit-tested.
 */
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');

function load(files, { now } = {}) {
  const store = new Map();
  const context = vm.createContext({
    console: { log() {}, warn() {}, error() {} },
    crypto: globalThis.crypto,
    structuredClone,
    setTimeout, clearTimeout,
    localStorage: {
      getItem: k => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: k => store.delete(k),
    },
    Date: now ? fakeDate(now) : Date,
  });
  for (const f of files) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, f), 'utf8'), context, { filename: f });
  }
  // Top-level `const X = ...` lives in the context's global lexical scope.
  return name => vm.runInContext(name, context);
}

function fakeDate(nowRef) {
  return class extends Date {
    constructor(...args) { super(...(args.length ? args : [nowRef.value])); }
    static now() { return nowRef.value; }
  };
}

module.exports = { load };
