// Service worker réseau d'abord : toutes les requêtes same-origin passent par le réseau,
// le cache ne sert qu'hors ligne. Une mise à jour poussée sur GitHub arrive à la prochaine ouverture.
// VERSION sert seulement à nettoyer les anciens caches : plus besoin de l'incrémenter pour qu'une mise à jour arrive.
const VERSION = 'v40';
const PREFIX = 'dofus-exos-';
const CACHE = PREFIX + VERSION;
const PRECACHE = [
  './', './index.html', './manifest.json', './favicon.ico',
  './icons/icon-192.png', './icons/icon-512.png', './icons/icon-192-maskable.png', './icons/icon-512-maskable.png',
  './icons/apple-touch-icon.png', './icons/favicon-32.png'
];

self.addEventListener('install', e => {
  e.waitUntil((async () => {
    const c = await caches.open(CACHE);
    await Promise.allSettled(PRECACHE.map(u => c.add(u)));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    const keys = await caches.keys();
    // Toutes les PWA partagent l'origine app-weynii.github.io (donc le même Cache Storage) :
    // on ne purge que les caches de CETTE app, jamais ceux des autres.
    await Promise.all(keys.filter(k => k.startsWith(PREFIX) && k !== CACHE).map(k => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  if (new URL(req.url).origin !== self.location.origin) return; // CDN, polices, API : réseau direct
  const nav = req.mode === 'navigate';
  // cache: 'no-cache' revalide auprès du serveur (sinon GitHub Pages laisse le navigateur garder ~10 min).
  // Une requête navigate ne peut pas être recréée avec des options : on passe par son URL.
  const net = nav ? fetch(req.url, { cache: 'no-cache' }) : fetch(req, { cache: 'no-cache' });
  e.respondWith(net.then(r => {
    if (r.ok) { const copy = r.clone(); caches.open(CACHE).then(c => c.put(nav ? './index.html' : req, copy)); }
    return r;
  }).catch(() => caches.match(nav ? './index.html' : req)));
});
