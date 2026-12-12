// goland: see jetbrains/generate.cjs.
const path = require('node:path');
const jetbrains = require('../jetbrains/generate.cjs');

const main = (version, out = path.join(__dirname, 'schemas')) => jetbrains.main('GO', version, out);
module.exports = { main };
if (require.main === module) main(process.argv[2]);
