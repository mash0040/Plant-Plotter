const { cpSync } = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');

const { values } = parseArgs({
  options: {
    port: { type: 'string', short: 'p' },
    hostname: { type: 'string', short: 'H' },
    keepAliveTimeout: { type: 'string' }
  }
});

if (values.port) process.env.PORT = values.port;
if (values.hostname) process.env.HOSTNAME = values.hostname;
if (values.keepAliveTimeout) process.env.KEEP_ALIVE_TIMEOUT = values.keepAliveTimeout;

// Next traces server dependencies from the workspace root but leaves assets to the CDN.
const app = path.resolve(__dirname, '..');
const { relativeAppDir } = require('../.next/required-server-files.json');
const server = path.join(app, '.next', 'standalone', relativeAppDir);
for (const assets of ['public', '.next/static']) {
  cpSync(path.join(app, assets), path.join(server, assets), { recursive: true });
}

require(path.join(server, 'server.js'));
