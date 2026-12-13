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
  const content = {
    '/': 'Ziipa <main',
    '/portal': 'Creator portal Opening Ziipa',
    '/terms': 'Ziipa Terms of Use Your account',
    '/privacy': 'Ziipa Privacy Policy Information Ziipa uses',
    '/community': 'Ziipa Community Rules Live broadcasts',
    '/network-imports': 'How public imports use data Storage and retention',
    '/account-deletion': '<form method="post">Delete your Ziipa account Type DELETE to confirm</form>',
  }[path] + '<a href="mailto:ziipaziipa@gmail.com">Support</a>';
  return new Response('<html>' + content + '<script src="/_next/app.js"></script></html>',
    { headers: { 'content-type': 'text/html', ...headers } });
}

test('only the anonymous entry pages and public policies render, without viewer data or bindings', async (t) => {
  const dir = await output(t);
  const routes = [];
  await renderPublicEntrypoints({ fetch(req, env) {
    assert.deepEqual(env, {});
    assert.equal(req.credentials, 'omit');
    assert.deepEqual([...req.headers], [['accept', 'text/html']]);
    routes.push(req.url);
    return page(new URL(req.url).pathname);
  } }, dir);
  const paths = ['/', '/portal', '/terms', '/privacy', '/community', '/network-imports', '/account-deletion'];
  assert.deepEqual(routes, paths.map((path) => 'https://ziipa.com' + path));
  assert.deepEqual((await readdir(dir)).sort(), paths.map((path) => (path.slice(1) || 'index') + '.html').sort());
  assert.match(await readFile(join(dir, 'account-deletion.html'), 'utf8'), /method="post"/);
  assert.match(await readFile(join(dir, 'community.html'), 'utf8'), /Live broadcasts/);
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

test('a failed policy render never writes a partial set of public assets', async (t) => {
  const dir = await output(t);
  for (const route of ['/privacy', '/terms', '/community', '/account-deletion']) {
    await assert.rejects(renderPublicEntrypoints({ fetch(req) {
      const path = new URL(req.url).pathname;
      return path === route ? page('/portal') : page(path);
    } }, dir));
    assert.deepEqual(await readdir(dir), []);
  }
});
