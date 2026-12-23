/* AI Explorer 원격 — service worker: notifications only (no fetch caching). */

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  // Control open pages right away, so a notification click can steer them.
  event.waitUntil(self.clients.claim());
});

function readPayload(data) {
  if (!data) return {};
  try {
    const p = data.json();
    return p && typeof p === 'object' ? p : {};
  } catch {
    return { body: data.text() };
  }
}

function urlFor(tabId) {
  return typeof tabId === 'string' && tabId ? '/#/tab/' + encodeURIComponent(tabId) : '/#/';
}

self.addEventListener('push', (event) => {
  const p = readPayload(event.data);
  const title = typeof p.title === 'string' && p.title ? p.title : 'AI Explorer';
  const tag = typeof p.tag === 'string' && p.tag ? p.tag : undefined;
  const options = {
    body: typeof p.body === 'string' ? p.body : '',
    data: { url: urlFor(p.tabId) },
    icon: '/icon-192.png',
  };
  if (tag) {
    options.tag = tag;
    // Without a tag, renotify throws; with one, a replaced notification alerts again.
    options.renotify = true;
  }
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const path = (event.notification.data && event.notification.data.url) || '/#/';
  const url = new URL(path, self.location.origin).href;

  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const client = windows.find((c) => new URL(c.url).origin === self.location.origin);
    if (!client) {
      await self.clients.openWindow(url);
      return;
    }
    try {
      await client.focus();
    } catch {
      /* focus can be refused; still steer the page */
    }
    try {
      // Only works for pages this worker controls.
      await client.navigate(url);
    } catch {
      // The page listens for this and switches its hash route.
      client.postMessage({ t: 'open', url });
    }
  })());
});
