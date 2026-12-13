// Render only anonymous entry pages and public policies as Workers Static Assets. Rendering
// the entire React tree on every visit can exhaust the free Worker CPU budget.
// The portal reads the session and URL in a client effect after hydration.
import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const documents = [
  ['/', 'index.html', 'Ziipa', '<main'],
  ['/portal', 'portal.html', 'Creator portal', 'Opening Ziipa'],
  ['/terms', 'terms.html', 'Ziipa Terms of Use', 'Your account'],
  ['/privacy', 'privacy.html', 'Ziipa Privacy Policy', 'Information Ziipa uses'],
  ['/community', 'community.html', 'Ziipa Community Rules', 'Live broadcasts'],
  ['/network-imports', 'network-imports.html', 'How public imports use data', 'Storage and retention'],
  // Only the initial empty form is static. Authenticated operations stay on the API.
  ['/account-deletion', 'account-deletion.html', 'Delete your Ziipa account', 'Type DELETE to confirm'],
];

export async function renderPublicEntrypoints(worker, output) {
  const pending = [];
  const context = {
    passThroughOnException() {},
    waitUntil(promise) { pending.push(Promise.resolve(promise)); },
  };
  const rendered = [];
  for (const [path, file, title, marker] of documents) {
    const request = new Request('https://ziipa.com' + path, {
      headers: { accept: 'text/html' }, credentials: 'omit',
    });
    const response = await worker.fetch(request, {}, context);
    if (response.status !== 200 || !response.headers.get('content-type')?.startsWith('text/html')
        || response.headers.has('set-cookie') || /private|no-store/i.test(response.headers.get('cache-control') ?? '')
        || /cookie|authorization|\*/i.test(response.headers.get('vary') ?? '')) {
      throw new Error('Unsafe or unsuccessful anonymous render for ' + path);
    }
    const html = await response.text();
    if (!html.includes(title) || !html.includes(marker) || !html.includes('/_next/')
        || !/<\/html>\s*$/i.test(html) || /(?:localhost|127\.0\.0\.1):\d+|data-dgst=|__next_error__/i.test(html)) {
      throw new Error('Incomplete anonymous document for ' + path);
    }
    if (path !== '/' && path !== '/portal' && !html.includes('mailto:ziipaziipa@gmail.com')) {
      throw new Error('Missing public support link for ' + path);
    }
    if (path === '/account-deletion' && !/<form\b[^>]*method="post"/i.test(html)) {
      throw new Error('The deletion form must not put credentials into the URL.');
    }
    rendered.push([file, html]);
  }
  await Promise.all(pending);
  for (const [file, html] of rendered) {
    await writeFile(resolve(output, file), html, 'utf8');
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.env.NODE_ENV = 'production';
  const { default: worker } = await import('../dist/server/index.js');
  await renderPublicEntrypoints(worker, fileURLToPath(new URL('../dist/client/', import.meta.url)));
}
