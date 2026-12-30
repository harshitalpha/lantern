'use strict';
const path = require('node:path');
module.exports = { VERSION: require(path.join(__dirname, '..', 'package.json')).version };
