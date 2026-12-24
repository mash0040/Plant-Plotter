require('dotenv').config();
const { createDatabasePool } = require('./databasePool');
const { buildDatabasePoolConfig } = require('./databasePoolConfig');

module.exports = createDatabasePool(buildDatabasePoolConfig());
