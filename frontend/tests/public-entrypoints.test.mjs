import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renderPublicEntrypoints } from '../scripts/render-public-entrypoints.mjs';

async function output(t) {
  const dir = await mkdtemp(join(tmpdir(), 'ziipa-static-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function page(path, headers = {}) {
  const content = path === '/' ? 'Ziipa <main' : 'Creator portal Opening Ziipa';
  return new Response('<html>' + content + '<script src="/_next/app.js"></script></html>',
    { headers: { 'content-type': 'text/html', ...headers } });
}

test('only the two anonymous entry pages render, without viewer data or bindings', async (t) => {
  const dir = await output(t);
  const routes = [];
  await renderPublicEntrypoints({ fetch(req, env) {
    assert.deepEqual(env, {});
    assert.equal(req.credentials, 'omit');
    assert.deepEqual([...req.headers], [['accept', 'text/html']]);
    routes.push(req.url);
    return page(new URL(req.url).pathname);
  } }, dir);
  assert.deepEqual(routes, ['https://ziipa.com/', 'https://ziipa.com/portal']);
  assert.deepEqual((await readdir(dir)).sort(), ['index.html', 'portal.html']);
  assert.match(await readFile(join(dir, 'portal.html'), 'utf8'), /Opening Ziipa/);
});

test('private, personalized and failed responses cannot become public HTML', async (t) => {
  const dir = await output(t);
  for (const bad of [page('/portal', { 'set-cookie': 'sid=example' }),
    page('/portal', { vary: 'Cookie' }), page('/portal', { 'cache-control': 'private' }),
    new Response('unavailable', { status: 503 }), page('/')]) {
    await assert.rejects(renderPublicEntrypoints({
      fetch: (req) => req.url.endsWith('/portal') ? bad : page('/'),
    }, dir));
    assert.deepEqual(await readdir(dir), []);
  }
});
