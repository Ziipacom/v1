import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const script = fileURLToPath(new URL('../scripts/deploy-testnet.mjs', import.meta.url));

test('Base Sepolia deployment refuses a mismatched RPC before wallet or transaction calls', async () => {
  for (const reportedChain of ['0x1', '0x7a69']) {
    const requests = [];
    const server = createServer(async (request, response) => {
      const parts = [];
      for await (const part of request) parts.push(part);
      const payload = JSON.parse(Buffer.concat(parts).toString());
      const batch = Array.isArray(payload) ? payload : [payload];
      const replies = batch.map(({ id, method }) => {
        requests.push(method);
        const data = method === 'eth_chainId'
          ? { result: reportedChain }
          : { error: { code: -32601, message: 'Unexpected method in chain check test' } };
        return { jsonrpc: '2.0', id, ...data };
      });
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify(Array.isArray(payload) ? replies : replies[0]));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const { port } = server.address();
      await assert.rejects(
        run(process.execPath, [script], {
          env: {
            SystemRoot: process.env.SystemRoot,
            CHAIN_ID: '84532',
            BASE_SEPOLIA_RPC: `http://127.0.0.1:${port}`,
            DEPLOYER_PRIVATE_KEY: '0x' + randomBytes(32).toString('hex'),
          },
          timeout: 10000,
        }),
        error => {
          assert.match(error.stderr, /RPC chain mismatch/);
          return true;
        },
      );
      assert.deepEqual([...new Set(requests)], ['eth_chainId']);
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  }
});
