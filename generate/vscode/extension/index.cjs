// The extension host loads this file with `require`, and hands the `vscode` module to CommonJS only: an ES module
// cannot import it. So the entry stays CommonJS, and the work is in ../registry.ts, which the host loads the way it
// loads any `.ts` file this repository requires.
const registry = require('../registry.ts');

module.exports = { ...registry, activate() {}, run: () => registry.run(require('vscode')) };
