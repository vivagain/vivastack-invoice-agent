'use strict';

// Test helper for drive-share-check.test.js. Runs `grant` against an in-memory Drive in a real
// process so the test can send it a real SIGINT. It never touches the network.
// The test sends the signal when it sees READY; the fake create request then waits for the signal.

const { main } = require('./drive-share-check');
const { runCli } = require('./common');

const FOLDER = 'folder';
const FILE = 'file';
const ENV = { GCP_PROJECT_ID: 'p', VERIFY_SA_EMAIL: 'sa@example.test', DRIVE_TEST_FOLDER_ID: FOLDER, DRIVE_TEST_FILE_ID: FILE };
const permissions = [];

const reply = (status, value) => new Response(value === undefined ? null : JSON.stringify(value), { status });

async function fetchImpl(url, init) {
  const u = new URL(url);
  const m = u.pathname.match(/^\/drive\/v3\/files\/([^/]+)(?:\/permissions(?:\/([^/]+))?)?$/);
  if (!m) throw new Error('unexpected request');
  const isPermissions = u.pathname.includes('/permissions');
  if (!isPermissions) return reply(200, { name: 'phase1-test.pdf', mimeType: 'application/pdf', parents: [FOLDER] });
  if (init.method === 'POST') {
    process.stdout.write('READY\n');
    // A signal listener does not keep the process alive, so hold it open (the timer is only a safety net).
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 10_000);
      process.once('SIGINT', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    permissions.push({ id: 'anyoneWithLink', type: 'anyone', role: 'reader', allowFileDiscovery: false });
    return reply(200, { id: 'anyoneWithLink' });
  }
  if (init.method === 'DELETE') {
    permissions.length = 0;
    process.stdout.write('DELETED\n');
    return reply(204);
  }
  return reply(200, { permissions });
}

runCli('drive-share-check', (argv) => main(argv, { env: ENV, getToken: async () => 'token', fetchImpl }), { argv: ['grant'] });
