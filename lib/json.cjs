const fs = require('node:fs');

const load = file => JSON.parse(fs.readFileSync(file, 'utf8'));
module.exports = { load };
