// Lets TrickLine install as an app. It never serves stale pages: everything comes from the network,
// with a simple offline message when there's no connection.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (e) => {
  if (e.request.mode !== 'navigate') return;
  e.respondWith(fetch(e.request).catch(() => new Response(
    '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><body style="background:#0b0d12;color:#eef1f7;font:16px system-ui;display:grid;place-items:center;height:100vh;margin:0;text-align:center"><div><h2>You\'re offline</h2><p style="color:#8b93a7">TrickLine needs an internet connection. It will work again when you\'re back online.</p></div>',
    { headers: { 'Content-Type': 'text/html' } })));
});
