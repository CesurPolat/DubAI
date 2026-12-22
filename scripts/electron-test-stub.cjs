const { registerHooks } = require('node:module');
const { pathToFileURL } = require('node:url');

// Loading the Electron package in Node can trigger a GUI binary download.
const stub = { url: pathToFileURL(__filename).href, format: 'commonjs', shortCircuit: true };
registerHooks({
  resolve(specifier, context, nextResolve) {
    return specifier === 'electron' ? stub : nextResolve(specifier, context);
  }
});
