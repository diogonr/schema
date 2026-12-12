// goland: see ../jetbrains.cjs.
const path = require('node:path');
const jetbrains = require('../jetbrains.cjs');

const main = (version, out = path.join(__dirname, '../../jetbrains/goland')) => jetbrains.main('GO', version, out);
module.exports = { main };
if (require.main === module) main(process.argv[2]);
