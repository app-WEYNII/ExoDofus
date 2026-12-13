/* sync.js — synchro entre appareils des PWA de Luc, avec Supabase. Version 1.
 *
 * Copie identique dans chaque repo : la copie de référence est celle de MonPadel (padel/sync.js).
 * Le localStorage de l'app reste la source principale : sans compte, ce module ne fait rien
 * et le SDK Supabase n'est même pas chargé.
 *
 * Une fois connecté :
 * - signaler() (appelé après chaque sauvegarde de l'app) compare chaque élément à son empreinte
 *   enregistrée : un élément nouveau ou modifié part avec l'heure de la modif, un élément disparu
 *   part avec un marqueur de suppression. Les envois sont regroupés.
 * - le serveur (fonction sync_push) ne garde une modif que si elle est plus récente que la sienne,
 *   et renvoie les éléments refusés parce que l'horloge de l'appareil est en avance : ils restent en file.
 * - la récupération lit les lignes arrivées sur le serveur depuis le dernier passage (colonne server_at,
 *   fixée par le serveur) : au lancement, au retour dans l'app et au retour du réseau.
 *
 * L'app déclare ses collections : pour chacune, lire() renvoie { id: élément } et appliquer(id, élément | null)
 * écrit un élément reçu (null = supprimé). Les aides liste / dico / uniques couvrent les cas courants.
 */
(function (racine) {
  'use strict';

  const DELAI_ENVOI = 1500;      // regroupe les modifs rapprochées en un seul envoi
  const MARGE_CURSEUR = 2000;    // relit 2 s en arrière : relire une ligne déjà vue est sans effet
  const PAGE = 1000;             // lignes par page à la récupération (limite par défaut de l'API)
  const LOT = 500;               // lignes par envoi
  const REESSAI = 30000;         // nouvel essai après une erreur, s'il reste des modifs en attente

  // ───────── Outils purs ─────────
  // JSON à clés triées : deux objets égaux ont la même empreinte, quel que soit l'ordre des clés
  // (le jsonb de Postgres réordonne les clés).
  function stable(v) {
    if (v === null || v === undefined || typeof v !== 'object') return JSON.stringify(v === undefined ? null : v);
    if (Array.isArray(v)) return '[' + v.map(x => (x === undefined ? 'null' : stable(x))).join(',') + ']';
    return '{' + Object.keys(v).filter(k => v[k] !== undefined && typeof v[k] !== 'function').sort()
      .map(k => JSON.stringify(k) + ':' + stable(v[k])).join(',') + '}';
  }
  // Empreinte courte (cyrb53) : suffit à repérer qu'un élément a changé.
  function empreinte(v) {
    const s = stable(v);
    let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 2654435761); h2 = Math.imul(h2 ^ c, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
  }
  const copie = v => (v === undefined ? null : JSON.parse(JSON.stringify(v)));
  const ms = iso => (iso ? Date.parse(iso) : 0);

  // ───────── Aides pour déclarer les collections ─────────
  const aides = {
    // Tableau d'objets identifiés. get() doit relire le tableau courant (l'app peut le réaffecter).
    liste(get, idDe) {
      idDe = idDe || (x => x.id);
      const cle = x => { const id = x && idDe(x); return id === undefined || id === null || id === '' ? null : String(id); };
      return {
        lire() { const o = {}; (get() || []).forEach(x => { const id = cle(x); if (id !== null) o[id] = x; }); return o; },
        appliquer(id, el) {
          const a = get(), i = a.findIndex(x => cle(x) === id);
          if (el === null) { if (i >= 0) a.splice(i, 1); } else if (i >= 0) a[i] = el; else a.push(el);
        }
      };
    },
    // Objet clé → valeur (une ligne par clé).
    dico(get) {
      return {
        lire() { return Object.assign({}, get() || {}); },
        appliquer(id, v) { const o = get(); if (v === null) delete o[id]; else o[id] = v; }
      };
    },
    // Valeurs isolées : { nom: [lire, écrire] }. Une valeur null ou absente compte comme supprimée.
    uniques(def) {
      return {
        lire() { const o = {}; Object.keys(def).forEach(k => { const v = def[k][0](); if (v !== null && v !== undefined) o[k] = v; }); return o; },
        appliquer(id, v) { if (def[id]) def[id][1](v); }
      };
    }
  };

  // ───────── Moteur (sans navigateur ni réseau : testable sous Node) ─────────
  // o : { app, prefixe, collections, stockage, api: { pousser(lignes), tirer(app, depuis, offset, n) },
  //       maintenant(), copieDeSecours() }
  function creerMoteur(o) {
    const K = { meta: o.prefixe + 'meta', file: o.prefixe + 'file', curseur: o.prefixe + 'curseur' };
    const lireJ = (k, d) => { try { const r = o.stockage.getItem(k); return r ? JSON.parse(r) : d; } catch (e) { return d; } };
    const ecrireJ = (k, v) => { try { o.stockage.setItem(k, JSON.stringify(v)); return true; } catch (e) { return false; } };
    // meta.items[col][id] = { h: empreinte, t: heure de la version connue (ms), d: supprimé }
    let meta = lireJ(K.meta, null);
    // file[col][id] = { data, t, deleted } : modifs locales pas encore acceptées par le serveur
    let file = lireJ(K.file, {});
    let curseur = lireJ(K.curseur, null);
    let dernierT = 0;
    const horodater = () => { const t = Math.max(o.maintenant(), dernierT + 1); dernierT = t; return t; };
    function persister() { ecrireJ(K.meta, meta); ecrireJ(K.file, file); ecrireJ(K.curseur, curseur); }
    const enFile = (col, id) => (file[col] && file[col][id]) || null;

    // Compare l'état de l'app aux empreintes connues et met les différences en file.
    function detecter() {
      if (!meta) return 0;
      let n = 0;
      Object.keys(o.collections).forEach(col => {
        const cur = o.collections[col].lire();
        const mc = meta.items[col] || (meta.items[col] = {});
        const fc = file[col] || (file[col] = {});
        Object.keys(cur).forEach(id => {
          const h = empreinte(cur[id]), m = mc[id];
          if (!m || m.d || m.h !== h) {
            const t = horodater();
            mc[id] = { h, t };
            fc[id] = { data: copie(cur[id]), t, deleted: false };
            n++;
          }
        });
        Object.keys(mc).forEach(id => {
          if (!(id in cur) && !mc[id].d) {
            const t = horodater();
            mc[id] = { h: null, t, d: true };
            fc[id] = { data: null, t, deleted: true };
            n++;
          }
        });
      });
      if (n) persister();
      return n;
    }

    // Envoie la file. Une erreur réseau ou serveur remonte : la file reste intacte.
    async function envoyer() {
      const lignes = [];
      Object.keys(file).forEach(col => Object.keys(file[col]).forEach(id => {
        const f = file[col][id];
        lignes.push({ app: o.app, collection: col, id, data: f.data, updated_at: new Date(f.t).toISOString(), deleted: f.deleted });
      }));
      let refuses = [];
      for (let i = 0; i < lignes.length; i += LOT) {
        const lot = lignes.slice(i, i + LOT);
        const r = (await o.api.pousser(lot)) || [];
        refuses = refuses.concat(r);
        const ref = new Set(r.map(x => x.collection + '\u0001' + x.id));
        lot.forEach(x => {
          const f = enFile(x.collection, x.id);
          // Retirée de la file seulement si elle n'a pas changé pendant l'envoi et n'a pas été refusée.
          if (f && f.t === ms(x.updated_at) && !ref.has(x.collection + '\u0001' + x.id)) delete file[x.collection][x.id];
        });
        persister();
      }
      return { envoyes: lignes.length - refuses.length, refuses };
    }

    async function toutTirer(depuis) {
      let lignes = [], offset = 0;
      for (;;) {
        const p = (await o.api.tirer(o.app, depuis, offset, PAGE)) || [];
        lignes = lignes.concat(p);
        if (p.length < PAGE) return lignes;
        offset += PAGE;
      }
    }

    // Après application, l'empreinte est recalculée sur l'élément tel que l'app le relit.
    // Un élément que l'app n'a pas gardé (collection ou clé inconnue de cette version) est noté
    // comme absent, pour ne jamais renvoyer une suppression qu'on n'a pas faite.
    function reEmpreinter(touches) {
      Object.keys(touches).forEach(col => {
        const cur = o.collections[col].lire();
        touches[col].forEach(id => {
          const m = meta.items[col][id];
          if (m.d) return;
          if (id in cur) m.h = empreinte(cur[id]); else { m.h = null; m.d = true; }
        });
      });
    }
    const avancer = r => { if (!curseur || ms(r.server_at) > ms(curseur)) curseur = r.server_at; };

    async function recuperer() {
      if (!meta) return 0;
      const depuis = curseur ? new Date(ms(curseur) - MARGE_CURSEUR).toISOString() : null;
      const lignes = await toutTirer(depuis);
      const touches = {};
      let n = 0;
      lignes.forEach(r => {
        avancer(r);
        const c = o.collections[r.collection];
        if (!c) return;
        const t = ms(r.updated_at);
        const mc = meta.items[r.collection] || (meta.items[r.collection] = {});
        const m = mc[r.id], f = enFile(r.collection, r.id);
        if (f && f.t >= t) return;   // notre version est plus récente : elle partira au prochain envoi
        if (m && m.t >= t) return;   // déjà connue (ou plus récente)
        if (f) delete file[r.collection][r.id]; // notre modif en attente est plus ancienne : elle perd
        c.appliquer(r.id, r.deleted ? null : r.data);
        mc[r.id] = r.deleted ? { h: null, t, d: true } : { h: null, t };
        (touches[r.collection] = touches[r.collection] || []).push(r.id);
        n++;
      });
      reEmpreinter(touches);
      persister();
      return n;
    }

    // Première synchro de ce compte sur cet appareil : fusion élément par élément.
    // - seulement dans le cloud : ajouté ici ;
    // - seulement ici : envoyé ;
    // - des deux côtés, identique : rien à faire ;
    // - des deux côtés, différent : la version du cloud gagne (la version locale reste dans la copie de secours) ;
    // - supprimé dans le cloud mais présent ici : gardé et renvoyé (rien n'est perdu).
    async function premiereConnexion(uid) {
      if (o.copieDeSecours && o.copieDeSecours() === false) throw new Error('copie-de-secours');
      const lignes = await toutTirer(null);
      meta = { uid, items: {} }; file = {}; curseur = null;
      const locaux = {};
      Object.keys(o.collections).forEach(col => { locaux[col] = o.collections[col].lire(); meta.items[col] = {}; });
      const touches = {};
      let recus = 0;
      lignes.forEach(r => {
        avancer(r);
        const c = o.collections[r.collection];
        if (!c) return;
        const t = ms(r.updated_at), local = locaux[r.collection][r.id], mc = meta.items[r.collection];
        if (r.deleted) { if (local === undefined) mc[r.id] = { h: null, t, d: true }; return; }
        if (local !== undefined && empreinte(local) === empreinte(r.data)) { mc[r.id] = { h: empreinte(local), t }; return; }
        c.appliquer(r.id, r.data);
        mc[r.id] = { h: null, t };
        (touches[r.collection] = touches[r.collection] || []).push(r.id);
        recus++;
      });
      reEmpreinter(touches);
      persister();
      const aEnvoyer = detecter(); // ce qui n'existe qu'ici part avec l'heure actuelle
      return { recus, aEnvoyer };
    }

    return {
      detecter, envoyer, recuperer, premiereConnexion,
      connecte: uid => !!meta && meta.uid === uid,
      enAttente() { let n = 0; Object.keys(file).forEach(c => { n += Object.keys(file[c]).length; }); return n; },
      oublier() {
        meta = null; file = {}; curseur = null;
        Object.keys(K).forEach(k => { try { o.stockage.removeItem(K[k]); } catch (e) { /* rien */ } });
      }
    };
  }

  // ───────── Messages d'erreur en français ─────────
  function messageErreur(e) {
    const code = (e && (e.code || e.error_code)) || '', txt = String((e && (e.message || e)) || '');
    if (code === 'otp_disabled' || /signups not allowed/i.test(txt)) return 'Cette adresse n\'a pas de compte.';
    if (code === 'otp_expired' || /expired|invalid/i.test(txt)) return 'Code incorrect ou expiré.';
    if (code === 'over_email_send_rate_limit' || (e && e.status === 429) || /rate limit/i.test(txt)) return 'Trop de codes demandés : réessaie dans un moment.';
    if (code === 'email_address_not_authorized') return 'Cette adresse ne peut pas recevoir de code.';
    if (/fetch|network|load failed/i.test(txt)) return 'Serveur injoignable (hors ligne, ou projet en pause).';
    if (txt === 'copie-de-secours') return 'Mémoire pleine : copie de secours impossible, synchro annulée.';
    if (txt === 'sdk') return 'Module de synchro indisponible (hors ligne ?).';
    return txt || 'Erreur inconnue.';
  }

  // ───────── Branchement navigateur ─────────
  function creerSync() {
    let cfg = null, moteur = null, client = null, promesseSdk = null;
    let uid = null, email = null, minuterie = null, enCours = null, relancer = false;
    const etat = { connecte: false, email: null, statut: 'hors-compte', derniere: null, attente: 0, horloge: 0, message: '' };

    function publier() {
      etat.attente = moteur ? moteur.enAttente() : 0;
      etat.connecte = !!uid; etat.email = email;
      if (cfg && cfg.surEtat) { try { cfg.surEtat(Object.assign({}, etat)); } catch (e) { /* l'affichage ne doit pas casser la synchro */ } }
    }
    function sessionStockee() { try { return !!localStorage.getItem(cfg.cleSession); } catch (e) { return false; } }
    function chargerSdk() {
      if (racine.supabase && racine.supabase.createClient) return Promise.resolve();
      if (!promesseSdk) {
        promesseSdk = new Promise((ok, ko) => {
          const s = document.createElement('script');
          s.src = cfg.sdk.url; s.integrity = cfg.sdk.integrity; s.crossOrigin = 'anonymous';
          s.onload = ok; s.onerror = () => { promesseSdk = null; s.remove(); ko(new Error('sdk')); };
          document.head.appendChild(s);
        });
      }
      return promesseSdk;
    }
    async function lireClient() {
      await chargerSdk();
      if (!client) {
        client = racine.supabase.createClient(cfg.url, cfg.cle, {
          auth: { storageKey: cfg.cleSession, persistSession: true, autoRefreshToken: true, detectSessionInUrl: false }
        });
        // Pas d'appel Supabase directement dans ce rappel (risque de blocage) : on repasse par la boucle.
        client.auth.onAuthStateChange((ev, session) => setTimeout(() => surAuth(ev, session), 0));
      }
      return client;
    }
    function surAuth(ev, session) {
      const u = session && session.user;
      if (u) {
        const change = uid !== u.id;
        uid = u.id; email = u.email || null;
        if (etat.statut === 'hors-compte') etat.statut = 'ok';
        publier();
        if (change || ev === 'SIGNED_IN') planifier(0);
      } else if (uid || ev === 'SIGNED_OUT' || ev === 'INITIAL_SESSION') {
        uid = null; email = null; etat.statut = 'hors-compte'; publier();
      }
    }
    const api = {
      async pousser(lignes) {
        const { data, error } = await client.rpc('sync_push', { rows: lignes });
        if (error) throw error;
        return data || [];
      },
      async tirer(app, depuis, offset, n) {
        let q = client.from('app_records').select('collection,id,data,updated_at,deleted,server_at').eq('app', app).eq('user_id', uid);
        if (depuis) q = q.gt('server_at', depuis);
        const { data, error } = await q.order('server_at', { ascending: true }).order('collection', { ascending: true }).order('id', { ascending: true }).range(offset, offset + n - 1);
        if (error) throw error;
        return data || [];
      }
    };
    function planifier(delai) {
      clearTimeout(minuterie);
      minuterie = setTimeout(() => { synchroniser(); }, delai);
    }
    async function synchroniser() {
      if (!uid || !moteur) return;
      if (enCours) { relancer = true; return enCours; }
      enCours = (async () => {
        // Indispensable : sans un premier await, un passage hors ligne termine la fonction (finally compris)
        // avant que enCours soit affecté, et enCours resterait alors bloqué sur une promesse déjà résolue.
        await null;
        try {
          if (typeof navigator !== 'undefined' && navigator.onLine === false) { etat.statut = 'hors-ligne'; return; }
          etat.statut = 'synchro'; publier();
          if (!moteur.connecte(uid)) {
            const r = await moteur.premiereConnexion(uid);
            cfg.surReception(r.recus, true);
          }
          moteur.detecter();
          const env = await moteur.envoyer();
          etat.horloge = env.refuses.length;
          const n = await moteur.recuperer();
          if (n) cfg.surReception(n, false);
          etat.statut = 'ok'; etat.message = ''; etat.derniere = Date.now();
          try { localStorage.setItem(cfg.prefixe + 'derniere', String(etat.derniere)); } catch (e) { /* rien */ }
        } catch (e) {
          etat.statut = typeof navigator !== 'undefined' && navigator.onLine === false ? 'hors-ligne' : 'erreur';
          etat.message = messageErreur(e);
        } finally {
          enCours = null; publier();
          if (relancer) { relancer = false; planifier(0); }
          // Erreur alors que l'appareil se croit en ligne (projet en pause, réseau instable) : nouvel essai plus tard.
          else if (etat.statut === 'erreur' && moteur.enAttente()) planifier(REESSAI);
        }
      })();
      return enCours;
    }

    return {
      aides, empreinte, stable, creerMoteur, messageErreur,
      init(c) {
        cfg = c;
        moteur = creerMoteur({
          app: c.app, prefixe: c.prefixe, collections: c.collections, stockage: localStorage,
          api, maintenant: () => Date.now(), copieDeSecours: c.copieDeSecours
        });
        try { etat.derniere = Number(localStorage.getItem(c.prefixe + 'derniere')) || null; } catch (e) { /* rien */ }
        document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && uid) planifier(0); });
        window.addEventListener('online', () => { if (uid) planifier(0); });
        window.addEventListener('offline', () => { if (uid) { etat.statut = 'hors-ligne'; publier(); } });
        // Sans session enregistrée, on ne charge rien : l'app reste exactement comme sans synchro.
        if (sessionStockee()) {
          etat.statut = 'synchro';
          lireClient().then(cl => cl.auth.getSession()).catch(e => { etat.statut = 'erreur'; etat.message = messageErreur(e); publier(); });
        }
      },
      // À appeler après chaque sauvegarde de l'app.
      signaler() {
        if (!uid || !moteur || !moteur.connecte(uid)) return;
        moteur.detecter(); publier(); planifier(DELAI_ENVOI);
      },
      synchroniser,
      etat: () => Object.assign({}, etat, { attente: moteur ? moteur.enAttente() : 0 }),
      client: lireClient,
      async demanderCode(adresse) {
        const cl = await lireClient();
        const { error } = await cl.auth.signInWithOtp({ email: adresse, options: { shouldCreateUser: false } });
        if (error) throw new Error(messageErreur(error));
      },
      async validerCode(adresse, code) {
        const cl = await lireClient();
        const { error } = await cl.auth.verifyOtp({ email: adresse, token: code, type: 'email' });
        if (error) throw new Error(messageErreur(error));
      },
      // Déconnexion de cet appareil seulement (les autres appareils restent connectés).
      // Les données locales restent ; renvoie le nombre de modifs qui n'ont pas pu partir.
      async deconnecter() {
        if (uid) { try { await synchroniser(); } catch (e) { /* on se déconnecte quand même */ } }
        const reste = moteur ? moteur.enAttente() : 0;
        try { if (client) await client.auth.signOut({ scope: 'local' }); } catch (e) { /* session locale effacée quand même */ }
        try { localStorage.removeItem(cfg.cleSession); localStorage.removeItem(cfg.prefixe + 'derniere'); } catch (e) { /* rien */ }
        if (moteur) moteur.oublier();
        uid = null; email = null; etat.statut = 'hors-compte'; etat.derniere = null; etat.horloge = 0; etat.message = '';
        publier();
        return reste;
      }
    };
  }

  if (typeof module !== 'undefined' && module.exports) module.exports = { aides, empreinte, stable, creerMoteur, messageErreur };
  else racine.Sync = creerSync();
})(this);
