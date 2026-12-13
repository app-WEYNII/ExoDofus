// Service worker :
//  - fichiers de l'app (same-origin) : réseau d'abord, le cache ne sert qu'hors ligne ;
//  - CDN versionnés (cdnjs, jsDelivr, unpkg, Google Fonts, SDK Firebase sur gstatic) : cache d'abord ;
//  - API Firebase, authentification Google et Supabase (synchro) : jamais interceptées.
// VERSION sert seulement à nettoyer les anciens caches : plus besoin de l'incrémenter pour qu'une mise à jour arrive.
const VERSION = 'v40';
const PREFIX = 'dofus-exos-';
const CACHE = PREFIX + VERSION;
const CDN_CACHE = PREFIX + 'cdn-' + VERSION;
const PRECACHE = [
  './', './index.html', './sync.js', './manifest.json', './favicon.ico',
  './icons/icon-192.png', './icons/icon-512.png', './icons/icon-192-maskable.png', './icons/icon-512-maskable.png',
  './icons/apple-touch-icon.png', './icons/favicon-32.png'
];

// Requêtes que le SW ne doit JAMAIS intercepter : base temps réel, authentification.
const BYPASS = [
  /firebasedatabase\.app/,
  /firebaseio\.com/,
  /identitytoolkit/,
  /securetoken/,
  /accounts\.google\.com/,
  /apis\.google\.com/,
  /firebaseapp\.com/,
  /googleapis\.com\/.*token/,
  /\.supabase\.co\// // synchro : API et authentification Supabase
];

// CDN dont les URL sont versionnées : le contenu d'une URL ne change pas, on peut servir le cache d'abord.
const CDN = /^https:\/\/(cdnjs\.cloudflare\.com|cdn\.jsdelivr\.net|unpkg\.com|fonts\.googleapis\.com|fonts\.gstatic\.com|www\.gstatic\.com\/firebasejs)\//;
const estCDN = url => CDN.test(url) && !BYPASS.some(rx => rx.test(url));

// Délai max par requête CDN pendant l'installation : un CDN qui ne répond pas ne bloque pas l'installation.
const DELAI_CDN = 8000;
const avecDelai = opts => (AbortSignal.timeout ? { ...opts, signal: AbortSignal.timeout(DELAI_CDN) } : opts);

// Met une ressource CDN en cache : CORS d'abord (utilisable par <script>, <link> et les polices),
// sinon réponse opaque. Pour une feuille Google Fonts, met aussi en cache les fichiers de police.
async function cacherCDN(c, url) {
  let r = await fetch(url, avecDelai({ mode: 'cors' })).catch(err => err);
  if (r instanceof Error) {
    if (r.name === 'TimeoutError' || r.name === 'AbortError') return; // CDN muet : inutile de réessayer
    r = null; // refus CORS : on retente en no-cors
  }
  if (!r || !r.ok) r = await fetch(url, avecDelai({ mode: 'no-cors' }));
  if (!r.ok && r.type !== 'opaque') return;
  if (r.ok && url.startsWith('https://fonts.googleapis.com/')) {
    const css = await r.clone().text();
    const polices = [...css.matchAll(/url\((https:\/\/fonts\.gstatic\.com\/[^)]+)\)/g)].map(m => m[1]);
    await Promise.allSettled(polices.map(p => cacherCDN(c, p)));
  }
  await c.put(url, r);
}

self.addEventListener('install', e => {
  e.waitUntil((async () => {
    const c = await caches.open(CACHE);
    await Promise.allSettled(PRECACHE.map(u => c.add(u)));
    // Les <script>/<link> CDN du premier chargement partent avant que le SW contrôle la page :
    // on les relève dans index.html pour que l'app marche hors ligne dès la première visite.
    try {
      const html = await (await fetch('./index.html', { cache: 'no-cache' })).text();
      const urls = [...new Set([...html.matchAll(/["'`](https:\/\/[^"'`\s]+)["'`]/g)]
        .map(m => m[1].replace(/&amp;/g, '&')).filter(estCDN))];
      const cdn = await caches.open(CDN_CACHE);
      await Promise.allSettled(urls.map(u => cdn.match(u, { ignoreVary: true }).then(hit => hit || cacherCDN(cdn, u))));
    } catch (err) { /* hors ligne à l'installation : les CDN seront mis en cache au fil de l'eau */ }
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    const keys = await caches.keys();
    // Toutes les PWA partagent l'origine app-weynii.github.io (donc le même Cache Storage) :
    // on ne purge que les anciens caches de CETTE app, jamais ceux des autres.
    await Promise.all(keys.filter(k => k.startsWith(PREFIX) && k !== CACHE && k !== CDN_CACHE).map(k => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  if (BYPASS.some(rx => rx.test(req.url))) return; // Firebase / Google Auth : jamais intercepté

  if (estCDN(req.url)) {
    // CDN versionné : cache d'abord, réseau sinon (et mise en cache au passage).
    e.respondWith((async () => {
      const cdn = await caches.open(CDN_CACHE);
      const hit = await cdn.match(req, { ignoreVary: true });
      if (hit) return hit;
      const r = await fetch(req);
      if (r.ok || r.type === 'opaque') cdn.put(req, r.clone());
      return r;
    })());
    return;
  }

  if (new URL(req.url).origin !== self.location.origin) return; // autres domaines (API…) : réseau direct
  const nav = req.mode === 'navigate';
  // cache: 'no-cache' revalide auprès du serveur (sinon GitHub Pages laisse le navigateur garder ~10 min).
  // Une requête navigate ne peut pas être recréée avec des options : on passe par son URL.
  const net = nav ? fetch(req.url, { cache: 'no-cache' }) : fetch(req, { cache: 'no-cache' });
  e.respondWith(net.then(r => {
    if (r.ok) { const copy = r.clone(); caches.open(CACHE).then(c => c.put(nav ? './index.html' : req, copy)); }
    return r;
  }).catch(() => caches.match(nav ? './index.html' : req)));
});
