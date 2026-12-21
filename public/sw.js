const CACHE_NAME = 'bon-pos-shell-v3';
const SHELL_PATHS = ['/pos', '/admin'];

// Cache POS and Admin application shells and versioned static assets. Never cache
// API responses: orders, snapshots, and pending actions live in IndexedDB / server.
async function cacheShells() {
  const cache = await caches.open(CACHE_NAME);
  const assets = new Set();

  for (const shellPath of SHELL_PATHS) {
    try {
      const response = await fetch(shellPath, { cache: 'reload' });
      if (!response.ok) continue;
      const html = await response.clone().text();
      for (const match of html.matchAll(/(?:src|href)="(\/_next\/static\/[^"?#]+(?:\?[^"#]*)?)"/g)) {
        assets.add(match[1].replace(/&amp;/g, '&'));
      }
      await cache.put(shellPath, response);
    } catch {
      // Keep caching other shells even if one route fails during install.
    }
  }

  await Promise.all([...assets].map(async asset => {
    try {
      const result = await fetch(asset, { cache: 'reload' });
      if (result.ok) await cache.put(asset, result);
    } catch {
      // Ignore individual asset fetch failures during install.
    }
  }));

  await cache.addAll(['/bon-logo.jpg', '/brand-color.jpeg']).catch(() => undefined);
}

self.addEventListener('install', event => {
  event.waitUntil(cacheShells().then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(key => key.startsWith('bon-pos-shell-') && key !== CACHE_NAME).map(key => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', event => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return;
  if (request.mode === 'navigate' && url.pathname === '/') {
    event.respondWith(fetch(request).catch(() => Response.redirect(new URL('/pos', self.location.origin).href)));
    return;
  }
  const matchedShell = SHELL_PATHS.find(p => url.pathname === p || url.pathname === `${p}/`);
  if (request.mode === 'navigate' && matchedShell) {
    event.respondWith(fetch(request).then(async response => {
      if (response.ok) await (await caches.open(CACHE_NAME)).put(matchedShell, response.clone());
      return response;
    }).catch(async () => (await (await caches.open(CACHE_NAME)).match(matchedShell)) || Response.error()));
    return;
  }
  if (url.pathname.startsWith('/_next/static/') || url.pathname === '/bon-logo.jpg' || url.pathname === '/brand-color.jpeg') {
    event.respondWith(caches.open(CACHE_NAME).then(async cache => {
      const cached = await cache.match(request);
      if (cached) return cached;
      const response = await fetch(request);
      if (response.ok) await cache.put(request, response.clone());
      return response;
    }));
  }
});
