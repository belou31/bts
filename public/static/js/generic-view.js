// static/js/generic-view.js

/* ========= Util DOM ========= */
const $  = (sel, root=document) => root.querySelector(sel);
const $$ = (sel, root=document) => Array.from(root.querySelectorAll(sel));
// Named "translate", not "t" — this file already uses `t` extensively as a
// local variable for tariff objects/codes; reusing it here would shadow
// silently inside those functions instead of erroring.
const translate = window.t || ((key) => key);

/* ========= Contexte / Config ========= */
// Le repli ne pointe plus vers une API.
//
// Il visait `s/renew` en RELATIF : une page qui aurait oublié de définir
// window.BTS_VIEW_CONFIG appelait donc l'API de renouvellement, résolue contre
// l'URL courante — soit un 404 muet dès que la page n'était pas à la racine,
// soit, pire, la mauvaise API. Toutes les vues définissent ce config ; si l'une
// l'oublie, mieux vaut le dire que deviner une URL.
const CONFIG = (window.BTS_VIEW_CONFIG || {
  title: 'Billetterie',
  api: { status: '', checkout: '' },
  selection: { type: 'seats' } // seats | zones
});
if (!window.BTS_VIEW_CONFIG) {
  console.error('[BTS] window.BTS_VIEW_CONFIG absent : la vue ne sait pas quelle API interroger.');
}

// Jeton d'onglet, comme dans event.js. Il sert au gel du paiement : tant
// qu'un paiement est en vol pour cet onglet, revenir en arrière et relancer
// ne crée pas une seconde commande payable (voir services/checkout-freeze.js).
// sessionStorage : conservé au rechargement, distinct d'un autre onglet.
function getOrCreateSessionToken() {
  const key = 'bts_session_token';
  try {
    let token = sessionStorage.getItem(key);
    if (!token) {
      token = (typeof crypto !== 'undefined' && crypto.randomUUID)
        ? crypto.randomUUID()
        : Math.random().toString(36).slice(2) + Date.now().toString(36);
      sessionStorage.setItem(key, token);
    }
    return token;
  } catch {
    // Navigation privée stricte : sans jeton, on retombe sur l'ancien
    // comportement plutôt que d'empêcher l'achat.
    return '';
  }
}
const SESSION_TOKEN = getOrCreateSessionToken();
// Plafond d'attente pour la création du paiement. Confortablement au-dessus
// du temps normal (une à deux secondes) et bien en dessous du verrou des
// places, pour que l'acheteur reprenne la main avant d'avoir à tout refaire.
const CHECKOUT_TIMEOUT_MS = Number(CONFIG.checkoutTimeoutMs) || 20000;
const PAGE_TITLE = CONFIG.pageTitle || CONFIG.title || 'Billetterie';
document.title = PAGE_TITLE + ' — BTS';

/* ========= Hooks & API ========= */
const HOOKS = { afterData: [], planReady: [], cartChanged: [] };
function onHook(name, fn) { (HOOKS[name] || (HOOKS[name] = [])).push(fn); }
async function emitHook(name, payload) {
  for (const fn of (HOOKS[name] || [])) { try { await fn(payload); } catch(e){ console.warn('[BTS hook]', name, e); } }
}

/* API exposée aux vues spécifiques (TBH7, public, renew…) */
window.BTS_VIEW = {
  on: onHook,
  api: {
    addRowForSeat(seatLike) {
      const $rows = document.querySelector('#cartRows');
      // Plafond côté client : le serveur refuse de toute façon, mais le dire
      // au clic évite de saisir vingt porteurs pour se faire renvoyer au
      // paiement. Rend null plutôt que de lever : les appelants enchaînent sur
      // le retour, et une exception laisserait le siège surligné comme choisi.
      if (orderMaxItemsReached()) {
        capFeedback();
        return null;
      }
      const row = makeRowForSeat(seatLike);
      $rows.appendChild(row);
      updateTotals(); updateInstallmentsPreview(); syncSelectedHighlights();
      emitHook('cartChanged', { ctx: CTX });
      return row;
    },
    // Permet à une vue de vérifier AVANT d'engager quoi que ce soit (poser un
    // hold, décrémenter un quota d'affichage) : addRowForSeat refuse déjà, mais
    // refuser après avoir réservé le siège le laisserait verrouillé pour rien.
    canAddRow: () => !orderMaxItemsReached(),
    maxItems: () => orderMaxItems(),
    capFeedback: () => capFeedback(),
    getCTX: () => CTX,
    getData: () => CTX.raw || null,
    findSeatElement,
    // Montre une zone sur le plan (zoom ; sur téléphone, plan plein écran).
    focusZone: (zoneKey, opts) => focusPlanZone(zoneKey, opts),
    setSeatState,
    addSeatClass,
    removeSeatClass,
    recomputeTotals() {
      updateTotals(); updateInstallmentsPreview(); syncSelectedHighlights();
      emitHook('cartChanged', { ctx: CTX });
    }
  },
  setFeedback: null,
  collectCheckoutPayload: null,
  submitPayment: null
};


// Classes SVG utilisées (tu peux les surcharger via window.BTS_VIEW_CONFIG.svgSeatClasses)
const ASSET_BASE = (() => {
  const raw = CONFIG.assetsBase || CONFIG.assetBase || CONFIG.assetPrefix || 'dynamic/';
  if (!raw) return 'dynamic/';
  return raw.endsWith('/') ? raw : `${raw}/`;
})();

const CLASSES = Object.assign({
  allowed:   'seat-allowed',    // sièges "autorisés" par le token (highlight doux)
  selected:  'seat-selected',   // sièges présents dans le panier
  booked:    'seat-booked',     // déjà vendus
  busy:      'seat-busy',       // provisionnés / bloqués
  available: 'seat-available'   // disponible par défaut
}, (CONFIG.svgSeatClasses || {}));

// Debug flag: ?debug=1 ou BTS_VIEW_CONFIG.debug = true
const DEBUG = (CONFIG.debug === true) || (new URLSearchParams(location.search).get('debug') === '1');
const dlog = (...args) => { if (DEBUG) console.debug('[BTS]', ...args); };

// Expose pour inspection console
window.BTS_DEBUG = {
  get CTX(){ return CTX; },
  get CONFIG(){ return CONFIG; },
};


/* ========= Etat ========= */
const CTX = {
  seasonCode:null, venueSlug:null,
  tariffs:[], prices:[], seats:[], tokenSeats:[],
  seatSubscribers:{}, payer:{ firstName:'', lastName:'', email:'' },
  pricesIdx:null, tariffMap:new Map(),
  currentTotal:0,
  svgDoc:null,            // élément <svg> racine du plan (inséré dans la page)
  planPath:null,          // adresse du plan chargé (rechargé seulement si elle change)
  seatSubById:new Map()   // <- NEW: index normalisé seatId -> {firstName,lastName,email}  
};

// Index rapide: seatId -> status
let SEAT_STATUS = new Map();

// Normalisation des états venant de l’API
function mapSeatState(st) {
  const v = String(st || '').trim().toLowerCase();
  if (!v) return 'available';                 // ⬅️ défaut à "available"
  if (v === 'free' || v === 'open') return 'available';
  if (v === 'sold') return 'booked';
  if (v === 'blocked' || v === 'provisioned' || v === 'hold' || v === 'held') return 'busy';
  return v; // 'available' | 'booked' | 'busy' | autres valeurs déjà normalisées
}

/* ========= Helpers prix/sièges ========= */
const fmtEuro = cents => (window.formatCurrency || (c => `${(Number(c||0)/100).toFixed(2)} €`))(cents);
const normSeatId = s => String(s||'').trim();
const zoneKeyFromSeatId = seatId => String(seatId||'').split('-')[0] || '';

// --- Helpers siège (parsing voisinage) ---
function parseSeatId(sid){
  const m = String(sid||'').match(/^([^-\s]+)-([A-Za-z]+)-(\d{1,3})$/);
  if (!m) return null;
  return { zone:m[1], row:m[2], num: Number(m[3]), width: m[3].length };
}
function makeSeatId(zone,row,num,width){
  return `${zone}-${row}-${String(num).padStart(width||3,'0')}`;
}

function buildPricesIndex(list) {
  // Map zoneKey -> Map tariffCode -> priceCents
  const idx = new Map();
  for (const p of list || []) {
    const z = p.zoneKey || '*';
    const t = String(p.tariffCode||'').toUpperCase();
    if (!idx.has(z)) idx.set(z, new Map());
    idx.get(z).set(t, Number(p.priceCents)||0);
  }
  return idx;
}
function tariffsForZone(tariffs, pricesIdx, zoneKey) {
  const zMap = pricesIdx.get(zoneKey) || new Map();
  const star = pricesIdx.get('*') || new Map();
  const codes = new Set([...zMap.keys(), ...star.keys()]);
  const list = tariffs.filter(t => codes.has(String(t.code||'').toUpperCase()));
  list.sort((a, b) => {
    // Tarifs propres au partenaire en tête (flux partenaire, cf. `partner`).
    if (!!a?.partner !== !!b?.partner) return a?.partner ? -1 : 1;
    const aOrder = Number.isFinite(Number(a?.sortOrder)) ? Number(a.sortOrder) : Number.MAX_SAFE_INTEGER;
    const bOrder = Number.isFinite(Number(b?.sortOrder)) ? Number(b.sortOrder) : Number.MAX_SAFE_INTEGER;
    if (aOrder !== bOrder) return aOrder - bOrder;

    const aCode = String(a?.code || '').toUpperCase();
    const bCode = String(b?.code || '').toUpperCase();
    if (aCode === 'NORMAL' && bCode !== 'NORMAL') return -1;
    if (bCode === 'NORMAL' && aCode !== 'NORMAL') return 1;
    return aCode.localeCompare(bCode, 'fr', { sensitivity: 'base' });
  });
  return list;
}
function computeLineAmount(pricesIdx, zoneKey, tariffCode) {
  const t = String(tariffCode||'').toUpperCase();
  const zMap = pricesIdx.get(zoneKey);
  if (zMap && zMap.has(t)) return zMap.get(t);
  const star = pricesIdx.get('*');
  if (star && star.has(t)) return star.get(t);
  return 0;
}

// ---- NO SINGLE GAP (local, fenêtre ±2, bords tolérés) ----
const isVirtualZoneSeatId = sid => /^.+-Z\d{3,}$/i.test(String(sid||''));

function seatDisplayLabel(seatLike, seatId, zoneKey) {
  // 1) si le front a fourni label (ex: "Debout"), on prend ça
  if (seatLike?.label) return String(seatLike.label);
  // 2) si c’est un ID virtuel “zone”, on affiche la zone (ex: "DEBOUT")
  if (isVirtualZoneSeatId(seatId)) return String(zoneKey||'') || seatId;
  // 3) sinon, on garde l’ID siège
  return seatId;
}


function buildSelectedSet(items){
  const set = new Set();
  for (const it of (items||[])) {
    const sid = String(it?.seatId||'').trim();
    if (!sid || isVirtualZoneSeatId(sid)) continue;
    if (!parseSeatId(sid)) continue; // ignore formats non standards
    set.add(sid);
  }
  return set;
}
function statusOf(sid){
  return (SEAT_STATUS.get(sid) || '').toLowerCase();
}
function isOccupied(sid, selectedSet){
  if (!sid) return false;
  if (selectedSet?.has(sid)) return true;                  // la sélection actuelle “occupe”
  const st = statusOf(sid);
  return st==='booked' || st==='sold' || st==='busy' || st==='blocked' || st==='provisioned';
}
function isAvailableSeat(sid, selectedSet){
  if (!sid) return false;
  if (selectedSet?.has(sid)) return false;                 // déjà pris par la sélection
  const st = statusOf(sid);
  return st === 'available' || st === '';                  // tolère l'ancien cas vide (ceinture+bretelles)
}

// Compte le nb de places "libres" contiguës jusqu'à 2 de part et d'autre,
// en considérant le BORD de tribune comme ">=2 libres" pour ne JAMAIS bloquer.
function countAvailSide(zone,row,startNum,width,dir,sel){
  // dir = -1 (gauche) → on part de startNum-1 ; dir = +1 (droite) → startNum+1
  let count = 0;
  for (let step = 1; step <= 2; step++) {
    const n = startNum + dir*step;
    const sid = makeSeatId(zone,row,n,width);
    if (!SEAT_STATUS.has(sid)) {
      // au bord de la tribune : on considère comme ">= 2" pour éviter tout blocage
      return 2;
    }
    if (isAvailableSeat(sid, sel)) {
      count++;
    } else {
      break;
    }
  }
  return count; // 0, 1 ou 2 (2 = "au moins 2")
}


function checkLocalNoSingleGap(items){
  const sel = buildSelectedSet(items);
  if (!sel.size) return null;

  for (const sid of sel) {
    const p = parseSeatId(sid); if (!p) continue;

    // On ne traite que le siège "bord gauche" d'un bloc sélectionné pour éviter les doublons
    const L1 = makeSeatId(p.zone,p.row,p.num-1,p.width);
    if (sel.has(L1)) continue; // pas le bord gauche du bloc → on passe

    // Trouver l’extrémité droite du bloc (bord droit)
    let rightNum = p.num;
    while (sel.has(makeSeatId(p.zone,p.row,rightNum+1,p.width))) rightNum++;
    const leftNum = p.num; // on est bien le bord gauche du bloc

    const blockLen = (rightNum - leftNum + 1);

    // Comptes de libres contigus à gauche/droite (bornés à 2 ; bord = 2)
    const leftAvail  = countAvailSide(p.zone,p.row,leftNum, p.width, -1, sel);
    const rightAvail = countAvailSide(p.zone,p.row,rightNum,p.width, +1, sel);
if (DEBUG) dlog('gapCheck', { row:p.row, zone:p.zone, blockLen, leftAvail, rightAvail, leftNum, rightNum });
    // Règle (STRICT) :
    //  - bloc = 1  → interdit si left==1 ou right==1
    //  - bloc ≥ 2  → interdit si left==1 OU right==1  (même un seul côté)
    if (blockLen <= 1) {
      if (leftAvail === 1)  return { zone:p.zone, row:p.row, side:'left',  seat:sid };
      if (rightAvail === 1) return { zone:p.zone, row:p.row, side:'right', seat:sid };
    } else {
      if (leftAvail === 1 && rightAvail === 1) return { zone:p.zone, row:p.row, side:'both',  seat:sid };
      if (leftAvail === 1 && rightAvail > 0)   return { zone:p.zone, row:p.row, side:'left',  seat:sid };
      if (rightAvail === 1 && leftAvail > 0)    return { zone:p.zone, row:p.row, side:'right', seat:sid };
    }

  }
  return null;
}

const STATE_CLASSES = new Set([CLASSES.available, CLASSES.booked, CLASSES.busy]);

function seatEl(sid) { return findSeatElement(sid); }

function clearStateClasses(el) {
  for (const c of STATE_CLASSES) el.classList.remove(c);
}

function setSeatState(sid, state) {
  const el = seatEl(sid);
  if (!el) return false;
  clearStateClasses(el);
  // état principal
  const st = String(state || '').toLowerCase();
  if (st === 'booked' || st === 'sold') {
    el.classList.add(CLASSES.booked);
  } else if (st === 'busy' || st === 'provisioned' || st === 'blocked') {
    el.classList.add(CLASSES.busy);
  } else {
    el.classList.add(CLASSES.available);
  }
  return true;
}

function addSeatClass(sid, cls) {
  const el = seatEl(sid); if (!el) return false;
  el.classList.add(cls); return true;
}
function removeSeatClass(sid, cls) {
  const el = seatEl(sid); if (!el) return false;
  el.classList.remove(cls); return true;
}


/* ========= Extras tarifaires (schéma strict) ========= */
 function extrasFromTariffCode(code) {
  const codeUp = String(code||'').toUpperCase();
  if (codeUp === 'NORMAL') return { needsJustif:false, fieldLabel:'', infoText:'' };
  const t = CTX.tariffMap.get(codeUp) || {};
  // STRICT: uniquement true booléen ou chaîne "true"
  const rf = t?.requiresField;
  const needsJustif = (rf === true) || (String(rf).toLowerCase() === 'true');

   const fieldLabel  = String(t?.fieldLabel || '').trim();
   const infoText    = String(t?.requiresInfo || '').trim();
   return { needsJustif, fieldLabel, infoText };
}


/* ========= PLAN (chargement inline, zoom/pan, mode immersif) ========= */
// Le plan est inséré dans la page plutôt que via un <object> : un <object>
// est un document à part, dont les gestes tactiles échappent à la page (le
// pincement zoomait toute la page au lieu du plan). Le prix : ses styles et
// ses id partagent ceux de la page ; les plans ne stylent que des éléments
// SVG (rect.seat, text.legend_*) et leurs id ne croisent pas ceux de la vue.
async function loadPlanInline(container, url) {
  const res = await fetch(url, { credentials: 'same-origin' });
  if (!res.ok) throw new Error(`plan HTTP ${res.status} (${url})`);
  const parsed = new DOMParser().parseFromString(await res.text(), 'image/svg+xml');
  // Premier <svg> du fichier, comme le faisait l'<object> : certains plans
  // ont été réenregistrés dans une enveloppe <html><body> (stadium).
  const root = parsed.documentElement?.localName === 'svg'
    ? parsed.documentElement
    : parsed.getElementsByTagNameNS('http://www.w3.org/2000/svg', 'svg')[0];
  if (!root || parsed.getElementsByTagName('parsererror').length) {
    throw new Error(`plan SVG illisible (${url})`);
  }
  // Un plan est un dessin : rien n'y s'exécute une fois dans la page.
  root.querySelectorAll('script, foreignObject').forEach((n) => n.remove());
  for (const el of [root, ...root.querySelectorAll('*')]) {
    for (const a of Array.from(el.attributes)) {
      if (/^on/i.test(a.name)) el.removeAttribute(a.name);
      else if (a.localName === 'href' && /^\s*javascript:/i.test(a.value)) el.removeAttributeNode(a);
    }
  }
  const svg = document.importNode(root, true);
  svg.setAttribute('width', '100%');
  svg.setAttribute('height', '100%');
  svg.classList.add('plan-svg');
  const vb = svg.viewBox?.baseVal;
  if (vb && vb.width && vb.height) container.style.setProperty('--plan-ratio', `${vb.width} / ${vb.height}`);
  container.replaceChildren(svg);
  return svg;
}

// Une seule mécanique de zoom : une transformation sur un <g> englobant, en
// coordonnées SVG (rendu vectoriel net, clics toujours sur le bon siège).
// Pointer Events : souris, doigt et stylet passent par le même code.
const PLAN_ZOOM_MIN = 1;
const PLAN_ZOOM_MAX = 8;
const PLAN_TAP_SLOP = 8;          // px : au-delà, le geste est un déplacement, pas un clic
const PLAN_DOUBLE_TAP_MS = 320;
const PLAN_SEAT_SELECTOR = '[data-seat-id],[data-seat],[data-zone-key],[data-zone-id]';

// Contrôleur du plan courant (boutons de zoom, mode immersif).
const PLAN_VIEW = { ctl: null, interactive: true };

function setupPlanViewport(svg, host) {
  // Les écouteurs posés sur window suivent le plan courant : un plan rechargé
  // (autre vue de salle) ne doit pas empiler les gestionnaires.
  PLAN_VIEW.listeners?.abort();
  PLAN_VIEW.listeners = new AbortController();
  const { signal } = PLAN_VIEW.listeners;
  const vb = svg.viewBox?.baseVal;
  const box = (vb && vb.width && vb.height)
    ? { x: vb.x, y: vb.y, w: vb.width, h: vb.height }
    : (() => { const b = svg.getBBox(); return { x: b.x, y: b.y, w: b.width, h: b.height }; })();
  const center = { x: box.x + box.w / 2, y: box.y + box.h / 2 };

  let s = 1, tx = 0, ty = 0;
  let anim = 0;

  // Zone réellement visible, en coordonnées SVG : sur un téléphone en
  // portrait, elle déborde largement le viewBox (plan paysage « letterboxé »).
  const visibleRect = () => {
    const m = svg.getScreenCTM();
    const r = svg.getBoundingClientRect();
    if (!m || !r.width || !r.height) return box;
    const inv = m.inverse();
    const a = new DOMPoint(r.left, r.top).matrixTransform(inv);
    const c = new DOMPoint(r.right, r.bottom).matrixTransform(inv);
    return { x: a.x, y: a.y, w: c.x - a.x, h: c.y - a.y };
  };
  // Garde le plan à l'écran : plus grand que la vue, il la recouvre toujours ;
  // plus petit, il reste entier dans la vue.
  const clamp = (st) => {
    const ns = Math.min(PLAN_ZOOM_MAX, Math.max(PLAN_ZOOM_MIN, st.s));
    const view = visibleRect();
    const lim = (v, x0, w, vx, vw) => {
      const a = vx - ns * x0;                  // bord gauche du plan au bord gauche de la vue
      const b = vx + vw - ns * (x0 + w);       // bord droit du plan au bord droit de la vue
      return Math.min(Math.max(a, b), Math.max(Math.min(a, b), v));
    };
    return {
      s: ns,
      tx: lim(st.tx, box.x, box.w, view.x, view.w),
      ty: lim(st.ty, box.y, box.h, view.y, view.h)
    };
  };
  const apply = () => host.setAttribute('transform', `translate(${tx} ${ty}) scale(${s})`);
  const set = (st) => { ({ s, tx, ty } = clamp(st)); apply(); };
  // Zoom de facteur k en gardant le point p (coordonnées SVG) immobile.
  const zoomedAt = (k, p, from = { s, tx, ty }) => {
    const ns = Math.min(PLAN_ZOOM_MAX, Math.max(PLAN_ZOOM_MIN, from.s * k));
    const r = ns / from.s;
    return clamp({ s: ns, tx: p.x - (p.x - from.tx) * r, ty: p.y - (p.y - from.ty) * r });
  };
  const animateTo = (target) => {
    cancelAnimationFrame(anim);
    const from = { s, tx, ty };
    const t0 = performance.now();
    const D = 200;
    const step = (now) => {
      const u = Math.min(1, (now - t0) / D);
      const e = 1 - Math.pow(1 - u, 3);
      s = from.s + (target.s - from.s) * e;
      tx = from.tx + (target.tx - from.tx) * e;
      ty = from.ty + (target.ty - from.ty) * e;
      apply();
      if (u < 1) anim = requestAnimationFrame(step);
    };
    anim = requestAnimationFrame(step);
  };
  const toSvg = (cx, cy) => {
    const m = svg.getScreenCTM();
    if (!m) return { x: center.x, y: center.y };
    const p = new DOMPoint(cx, cy).matrixTransform(m.inverse());
    return { x: p.x, y: p.y };
  };

  // Molette (souris, pavé tactile)
  svg.addEventListener('wheel', (evt) => {
    if (!PLAN_VIEW.interactive) return;
    evt.preventDefault();
    cancelAnimationFrame(anim);
    const delta = -(evt.deltaY || evt.wheelDelta || 0);
    set(zoomedAt(Math.exp(delta * 0.0015), toSvg(evt.clientX, evt.clientY)));
  }, { passive: false });

  // Glisser (1 pointeur) et pincer (2 pointeurs)
  const pts = new Map();          // pointerId -> {x, y} en coordonnées écran
  let gesture = null;             // { sx, sy, moved, lastMid, lastDist }
  let suppressClick = false;      // un déplacement ne doit pas aussi cliquer un siège
  let lastTap = null;
  const planBox = $('#venuePlan');

  const midpoint = () => {
    const a = Array.from(pts.values());
    return a.length >= 2 ? { x: (a[0].x + a[1].x) / 2, y: (a[0].y + a[1].y) / 2 } : a[0];
  };
  const spread = () => {
    const a = Array.from(pts.values());
    return a.length >= 2 ? Math.hypot(a[0].x - a[1].x, a[0].y - a[1].y) : 0;
  };

  svg.addEventListener('pointerdown', (e) => {
    if (!PLAN_VIEW.interactive) return;   // aperçu mobile : le geste reste à la page
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    cancelAnimationFrame(anim);
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pts.size === 1) {
      gesture = { sx: e.clientX, sy: e.clientY, moved: false };
      suppressClick = false;
    } else {
      gesture.moved = true;               // un pincement n'est jamais un clic
    }
    gesture.lastMid = midpoint();
    gesture.lastDist = spread();
  });

  window.addEventListener('pointermove', (e) => {
    if (!pts.has(e.pointerId) || !gesture) return;
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (!gesture.moved) {
      if (Math.hypot(e.clientX - gesture.sx, e.clientY - gesture.sy) < PLAN_TAP_SLOP) return;
      gesture.moved = true;
      planBox?.classList.add('grabbing');
    }
    e.preventDefault();
    const m = midpoint();
    const p0 = toSvg(gesture.lastMid.x, gesture.lastMid.y);
    const p1 = toSvg(m.x, m.y);
    let next = { s, tx: tx + (p1.x - p0.x), ty: ty + (p1.y - p0.y) };
    if (pts.size >= 2) {
      const d = spread();
      if (gesture.lastDist > 0 && d > 0) next = zoomedAt(d / gesture.lastDist, p1, next);
      gesture.lastDist = d;
    }
    set(next);
    gesture.lastMid = m;
  }, { passive: false, signal });

  const onDoubleTapCandidate = (e) => {
    // Double-toucher / double-clic sur le fond (pas sur un siège, qu'il
    // basculerait deux fois) : zoom ×2, ou retour à la vue d'ensemble au max.
    if (e.target?.closest?.(PLAN_SEAT_SELECTOR)) { lastTap = null; return; }
    const now = performance.now();
    if (lastTap && now - lastTap.t < PLAN_DOUBLE_TAP_MS
        && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 30) {
      lastTap = null;
      animateTo(s >= PLAN_ZOOM_MAX - 0.01
        ? clamp({ s: 1, tx: 0, ty: 0 })
        : zoomedAt(2, toSvg(e.clientX, e.clientY)));
      return;
    }
    lastTap = { t: now, x: e.clientX, y: e.clientY };
  };

  const endPointer = (e) => {
    if (!pts.has(e.pointerId)) return;
    pts.delete(e.pointerId);
    if (gesture?.moved) suppressClick = true;
    if (pts.size === 0) {
      const g = gesture;
      gesture = null;
      planBox?.classList.remove('grabbing');
      if (g && !g.moved && e.type === 'pointerup') onDoubleTapCandidate(e);
    } else if (gesture) {
      // Un doigt levé : on repart de ceux qui restent, sans saut.
      gesture.lastMid = midpoint();
      gesture.lastDist = spread();
    }
  };
  window.addEventListener('pointerup', endPointer, { signal });
  window.addEventListener('pointercancel', endPointer, { signal });

  // En capture sur le <svg> : arrêté ici, le clic n'atteint ni les sièges ni
  // les écouteurs posés par les vues (event.js, subscription.js…).
  svg.addEventListener('click', (e) => {
    if (!suppressClick) return;
    suppressClick = false;
    e.stopPropagation();
    e.preventDefault();
  }, true);

  // Boîte englobante d'éléments du plan, en coordonnées du contenu (celles du
  // <g> zoomé, indépendantes du zoom courant).
  const contentBoxOf = (elements) => {
    const hostM = host.getScreenCTM();
    if (!hostM) return null;
    const toContent = hostM.inverse();
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const el of elements) {
      let b, m;
      try { b = el.getBBox(); m = el.getScreenCTM(); } catch { continue; }
      if (!m || (!b.width && !b.height)) continue;
      const k = toContent.multiply(m);
      for (const [px, py] of [[b.x, b.y], [b.x + b.width, b.y], [b.x, b.y + b.height], [b.x + b.width, b.y + b.height]]) {
        const p = new DOMPoint(px, py).matrixTransform(k);
        x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y);
        x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y);
      }
    }
    return Number.isFinite(x0) ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } : null;
  };
  // Cadre la boîte au centre de la vue, avec une marge, dans les limites de zoom.
  const zoomToBox = (b, pad = 0.12) => {
    const view = visibleRect();
    const w = Math.max(b.w, 1e-3) * (1 + 2 * pad);
    const h = Math.max(b.h, 1e-3) * (1 + 2 * pad);
    const ns = Math.min(PLAN_ZOOM_MAX, Math.max(PLAN_ZOOM_MIN, Math.min(view.w / w, view.h / h)));
    const cx = b.x + b.w / 2, cy = b.y + b.h / 2;
    animateTo(clamp({ s: ns, tx: view.x + view.w / 2 - ns * cx, ty: view.y + view.h / 2 - ns * cy }));
  };

  return {
    zoomToElements: (elements) => {
      const b = contentBoxOf(elements);
      if (!b) return false;
      zoomToBox(b);
      return true;
    },
    zoomIn:  () => animateTo(zoomedAt(1.6, center)),
    zoomOut: () => animateTo(zoomedAt(1 / 1.6, center)),
    reset:   () => animateTo(clamp({ s: 1, tx: 0, ty: 0 })),
    resetNow: () => { cancelAnimationFrame(anim); set({ s: 1, tx: 0, ty: 0 }); },
    get scale() { return s; }
  };
}

// Téléphone : le plan dans la page n'est qu'un aperçu (le doigt y fait défiler
// la page). Le toucher ouvre le mode immersif : plan plein écran qui prend
// tous les gestes, boutons de zoom, bouton fermer, barre de sélection. Le
// geste/bouton « retour » du téléphone le referme (entrée d'historique).
// Même requête que le bloc « Téléphone » de generic-view.css.
const PLAN_PHONE_MQ = window.matchMedia('(max-width: 768px), (pointer: coarse) and (max-height: 520px)');

function setupPlanChrome() {
  const wrap = $('.plan-wrap');
  if (!wrap) return;
  const fsBtn = $('#fsToggle');
  let immersive = false;
  let historyPushed = false;
  let afterClose = null;

  const syncMode = () => {
    const preview = PLAN_PHONE_MQ.matches && !immersive;
    wrap.classList.toggle('is-preview', preview);
    PLAN_VIEW.interactive = !preview;
    if (preview) PLAN_VIEW.ctl?.resetNow();
    if (fsBtn) {
      $('.icon-big',   fsBtn)?.toggleAttribute('hidden',  immersive);
      $('.icon-small', fsBtn)?.toggleAttribute('hidden', !immersive);
    }
  };

  const updateBar = () => {
    const summary = $('#planBarSummary');
    if (!summary) return;
    const n = $$('#cartRows .cart-row').length;
    const total = ($('#totalBox')?.textContent || '').trim();
    summary.textContent = translate('order.planBarSummary', { n, total });
  };

  // Page zoomée (pincement, ou zoom automatique d'iOS sur un champ de
  // saisie) : un élément « fixed » suit la page, pas l'écran, et le plan plein
  // écran déborderait (boutons hors champ, à droite). On le cale alors sur la
  // zone réellement visible, ramené à l'échelle de l'écran.
  const vv = window.visualViewport;
  const FIT_PROPS = ['left', 'top', 'right', 'bottom', 'width', 'height', 'transform', 'transform-origin'];
  const fitToScreen = () => {
    if (!immersive || !vv) return;
    const zoomed = Math.abs(vv.scale - 1) > 0.01 || vv.offsetLeft > 0.5 || vv.offsetTop > 0.5;
    if (!zoomed) { FIT_PROPS.forEach((p) => wrap.style.removeProperty(p)); return; }
    Object.assign(wrap.style, {
      left: `${vv.offsetLeft}px`, top: `${vv.offsetTop}px`, right: 'auto', bottom: 'auto',
      width: `${vv.width * vv.scale}px`, height: `${vv.height * vv.scale}px`,
      transform: `scale(${1 / vv.scale})`, transformOrigin: '0 0'
    });
  };
  vv?.addEventListener('resize', fitToScreen);
  vv?.addEventListener('scroll', fitToScreen);

  const open = () => {
    if (immersive) return;
    immersive = true;
    wrap.classList.add('is-immersive');
    document.body.classList.add('plan-immersive');
    fitToScreen();
    updateBar();
    syncMode();
    history.pushState({ btsPlanImmersive: true }, '');
    historyPushed = true;
    $('#planClose')?.focus({ preventScroll: true });
  };

  // `then` s'exécute une fois l'historique revenu en place : lancé avant, un
  // défilement serait écrasé par la restauration de position du navigateur.
  const close = ({ fromHistory = false, then = null } = {}) => {
    if (!immersive) return;
    immersive = false;
    wrap.classList.remove('is-immersive');
    document.body.classList.remove('plan-immersive');
    FIT_PROPS.forEach((p) => wrap.style.removeProperty(p));
    syncMode();
    if (historyPushed && !fromHistory) {
      historyPushed = false;
      afterClose = then;
      history.back();
      return;
    }
    historyPushed = false;
    then?.();
  };

  window.addEventListener('popstate', () => {
    if (immersive) close({ fromHistory: true });
    const fn = afterClose;
    afterClose = null;
    // Deux images plus tard : la restauration de défilement qui suit popstate
    // annulerait sinon un défilement doux lancé tout de suite.
    if (fn) requestAnimationFrame(() => requestAnimationFrame(fn));
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && immersive) close();
  });

  PLAN_VIEW.openImmersive = open;
  fsBtn?.addEventListener('click', () => (immersive ? close() : open()));
  $('#planOpen')?.addEventListener('click', open);
  $('#planClose')?.addEventListener('click', () => close());
  $('#planDone')?.addEventListener('click', () => close({
    then: () => ($('#linesPanel:not([hidden])') || $('#order'))?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }));

  $$('[data-plan-zoom]', wrap).forEach((btn) => btn.addEventListener('click', () => {
    const ctl = PLAN_VIEW.ctl;
    if (!ctl) return;
    if (btn.dataset.planZoom === 'in') ctl.zoomIn();
    else if (btn.dataset.planZoom === 'out') ctl.zoomOut();
    else if (btn.dataset.planZoom === 'reset') ctl.reset();
  }));

  // La barre suit le panier quelle que soit la vue qui le modifie.
  const observer = new MutationObserver(updateBar);
  const rows = $('#cartRows');
  const total = $('#totalBox');
  if (rows) observer.observe(rows, { childList: true });
  if (total) observer.observe(total, { childList: true, characterData: true, subtree: true });

  PLAN_PHONE_MQ.addEventListener('change', syncMode);
  syncMode();
}

/* ========= PLAN : zones (zoom sur une zone, boutons des zones assises) ========= */
// Éléments d'une zone dans le plan : ses sièges (identifiant « ZONE-… », même
// règle que zoneKeyFromSeatId et le serveur) et l'aire marquée à son nom
// (data-zone-key / -id / -zone, ex. DEBOUT).
function planZoneElements(zoneKey) {
  const svg = CTX.svgDoc;
  const key = String(zoneKey || '').trim();
  if (!svg || !key) return [];
  const k = CSS.escape(key);
  return Array.from(svg.querySelectorAll(
    `[data-seat-id^="${k}-" i],[data-zone-key="${k}" i],[data-zone-id="${k}" i],[data-zone="${k}" i]`
  ));
}

// Montre une zone sur le plan. `reveal` : amener le plan à l'écran pour y
// choisir (zone assise) — sur téléphone, ouvrir le plan plein écran. Sans
// `reveal` (zone debout, la ligne est déjà ajoutée), on ne zoome que si le
// plan est déjà interactif à l'écran : l'acheteur reste dans son panier.
function focusPlanZone(zoneKey, { reveal = true } = {}) {
  const ctl = PLAN_VIEW.ctl;
  const elements = planZoneElements(zoneKey);
  if (!ctl || !elements.length) return false;
  const zoom = () => ctl.zoomToElements(elements);
  if (PLAN_PHONE_MQ.matches) {
    if (!reveal) return false;
    PLAN_VIEW.openImmersive?.();
    // Deux images plus tard : le plan a alors sa taille plein écran.
    requestAnimationFrame(() => requestAnimationFrame(zoom));
    return true;
  }
  if (reveal) {
    const box = $('#venuePlan');
    const r = box?.getBoundingClientRect();
    if (r && (r.top < 0 || r.bottom > window.innerHeight)) box.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
  return zoom();
}

// Boutons des zones assises (#seatZoneButtons), sous ceux des zones que les
// vues gèrent elles-mêmes (#zoneButtons : debout, quotas). Un clic ne choisit
// rien : il amène le plan sur la zone, où l'acheteur touche ses sièges. Le
// compteur suit les classes des sièges (disponible, déjà dans le panier),
// quelle que soit la vue qui les pose.
function renderSeatZoneButtons() {
  const box = $('#seatZoneButtons');
  const svg = CTX.svgDoc;
  if (!box || !svg) return;
  // Zone déjà proposée par la vue (bouton qui ajoute une ligne) : pas de doublon.
  const handled = new Set($$('#zoneButtons [data-zone-key]').map((b) => String(b.dataset.zoneKey).toUpperCase()));
  const free = new Map();
  for (const el of svg.querySelectorAll('[data-seat-id]')) {
    const key = zoneKeyFromSeatId(el.dataset.seatId);
    if (!key || handled.has(key.toUpperCase())) continue;
    const selected = el.classList.contains(CLASSES.selected);
    const available = el.classList.contains(CLASSES.available);
    if (!selected && !available) continue;          // zone sans place à vendre ici
    free.set(key, (free.get(key) || 0) + (available && !selected ? 1 : 0));
  }
  const keys = Array.from(free.keys()).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const existing = new Map($$('button', box).map((b) => [b.dataset.zoneKey, b]));
  box.replaceChildren(...keys.map((key) => {
    let btn = existing.get(key);
    if (!btn) {
      btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'zone-btn zone-btn-seated';
      btn.dataset.zoneKey = key;
      btn.addEventListener('click', () => focusPlanZone(key));
    }
    const n = free.get(key);
    const name = CTX.zoneNames?.get(key.toUpperCase()) || key;
    btn.title = translate('order.seatZoneTitle', { zone: name });
    btn.textContent = `${name} (${n})`;
    btn.disabled = n === 0;
    return btn;
  }));
  box.classList.toggle('hidden', keys.length === 0);
}

let seatZoneRenderPending = false;
function scheduleSeatZoneButtons() {
  if (seatZoneRenderPending) return;
  seatZoneRenderPending = true;
  requestAnimationFrame(() => { seatZoneRenderPending = false; renderSeatZoneButtons(); });
}

// Appelé à chaque plan prêt : suit les changements d'état des sièges et les
// boutons que la vue (re)dessine dans #zoneButtons.
function watchPlanZones(svg) {
  PLAN_VIEW.zoneObserver?.disconnect();
  const observer = new MutationObserver(scheduleSeatZoneButtons);
  observer.observe(svg, { subtree: true, attributes: true, attributeFilter: ['class'] });
  const viewButtons = $('#zoneButtons');
  if (viewButtons) observer.observe(viewButtons, { childList: true });
  PLAN_VIEW.zoneObserver = observer;
  scheduleSeatZoneButtons();
}

// Ligne unique des zones (#zoneTrack) : flèches gauche/droite affichées
// seulement si la ligne déborde, grisées à chaque bout. Suit le défilement,
// la taille de la ligne et les boutons que les vues ajoutent ou retirent.
function setupZoneScroller() {
  const track = $('#zoneTrack');
  if (!track) return;
  const arrows = $$('[data-zone-scroll]', track.parentElement);
  const update = () => {
    const overflow = track.scrollWidth > track.clientWidth + 1;
    for (const btn of arrows) {
      btn.hidden = !overflow;
      const dir = Number(btn.dataset.zoneScroll);
      btn.disabled = dir < 0
        ? track.scrollLeft <= 1
        : track.scrollLeft + track.clientWidth >= track.scrollWidth - 1;
    }
  };
  arrows.forEach((btn) => btn.addEventListener('click', () => {
    track.scrollBy({ left: Number(btn.dataset.zoneScroll) * track.clientWidth * 0.8, behavior: 'smooth' });
  }));
  track.addEventListener('scroll', update, { passive: true });
  new ResizeObserver(update).observe(track);
  new MutationObserver(update).observe(track, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
  update();
}

// Boutons des vues (#zoneButtons, ex. « Zone Debout ») : la vue ajoute la
// ligne ; ici, on montre en plus la zone sur le plan s'il est à l'écran.
function setupZoneButtonFocus() {
  $('#zoneButtons')?.addEventListener('click', (e) => {
    const btn = e.target.closest?.('button[data-zone-key]');
    if (btn && !btn.disabled) focusPlanZone(btn.dataset.zoneKey, { reveal: false });
  });
}

// `svg` est l'élément <svg> racine, désormais dans la page. Il reste transmis
// aux vues sous le nom historique `svgDoc` (hook planReady) : querySelector,
// addEventListener… s'y appliquent comme sur l'ancien document.
function onPlanReady(svg) {
  CTX.svgDoc = svg;

  // wrapper pan/zoom
  let host = svg.querySelector('#zoomHost');
  if (!host) {
    host = document.createElementNS('http://www.w3.org/2000/svg', 'g');
    host.setAttribute('id','zoomHost');
    while (svg.firstChild) host.appendChild(svg.firstChild);
    svg.appendChild(host);
  }

  // Les textes / libellés du plan ne captent pas les clics (ils passent aux
  // zones). Limité au plan : la page a aussi des .seat-label / .zone-label.
  try {
    const style = document.createElementNS('http://www.w3.org/2000/svg', 'style');
    style.textContent = `
      #venuePlan text, #venuePlan .zone-label, #venuePlan .seat-label, #venuePlan [data-label] { pointer-events: none; }
    `;
    svg.insertBefore(style, svg.firstChild);
  } catch (e) { /* no-op */ }

  PLAN_VIEW.ctl = setupPlanViewport(svg, host);

  // États initiaux
  if (Array.isArray(CTX.seats) && CTX.seats.length) {
    for (const s of CTX.seats) setSeatState(s.seatId, s.status);
  } else if (Array.isArray(CTX.tokenSeats)) {
    for (const sid of CTX.tokenSeats) setSeatState(sid, 'available');
  }

  // sièges autorisés (overlay doux)
  if (Array.isArray(CTX.tokenSeats)) {
    for (const sid of CTX.tokenSeats) addSeatClass(sid, CLASSES.allowed);
  }

  // sélection courante
  syncSelectedHighlights();
  watchPlanZones(svg);
  emitHook('planReady', { ctx: CTX, svgDoc: CTX.svgDoc });
}


function findSeatElement(sid) {
  const doc = CTX.svgDoc;
  if (!doc) return null;
  const escapedId = sid.replace(/([\\.])/g, '\\$1');
  const queries = [
    `[data-seat-id="${sid}"]`,
    `[data-seat="${sid}"]`,
    `#${escapedId}`,
    `#seat_${escapedId}`
  ];
  for (const sel of queries) {
    const el = doc.querySelector(sel);
    if (el) return el;
  }
  return null;
}

function syncSelectedHighlights() {
  const doc = CTX.svgDoc;
  if (!doc) return;

  // purge la classe "selected" actuelle
 doc.querySelectorAll('.' + CLASSES.selected.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&'))
    .forEach(el => el.classList.remove(CLASSES.selected));

  // ajoute pour chaque ligne du panier
  $$('.cart-row').forEach(row => {
    const sid = row.dataset.seatId || '';
    if (!sid) return;                    // ⬅️ évite querySelector('#')
    addSeatClass(sid, CLASSES.selected);
  });
}

/* ========= CONTACT : identifiant et droits ========= */
// Fournis par l'API de statut quand un bénéficiaire est connecté
// (beneficiary.identifier) ou que le partenaire déclare des droits
// (entitlements). Sans l'un ni l'autre, la ligne reste masquée.
// Lignes du panier par panier de droits, selon la règle du serveur
// (services/partner-entitlements.js, ruleForTariff) : premier panier dont la
// liste de tarifs (absente = tous) et l'origine (tariffChannel : tarif du
// partenaire ou public, cf. tariffs[].partner) couvrent le tarif choisi.
function entitlementForTariff(ents, tariffCode) {
  const code = String(tariffCode || '').toUpperCase();
  const channel = CTX.tariffMap.get(code)?.partner ? 'partner' : 'public';
  return ents.find(x => (!Array.isArray(x.tariffs) || x.tariffs.includes(code))
    && (!x.tariffChannel || x.tariffChannel === channel)) || null;
}

function cartCountsByEntitlement(ents) {
  const counts = new Map();
  document.querySelectorAll('#cartRows .cart-row').forEach(row => {
    const code = String($('.tariff-select', row)?.value || '').toUpperCase();
    if (!code) return;
    const e = entitlementForTariff(ents, code);
    if (e) counts.set(e.key, (counts.get(e.key) || 0) + 1);
  });
  return counts;
}

/**
 * Tarif par défaut d'une nouvelle ligne quand le partenaire déclare des droits :
 * le premier de la liste (tarifs du partenaire en tête) dont le panier de
 * droits a encore une place, compte tenu du panier en cours ; à défaut le
 * premier tarif public ; à défaut le premier. null : pas de droits, la règle
 * habituelle s'applique.
 */
function defaultTariffWithinEntitlements(list) {
  const ents = Array.isArray(CTX.raw?.entitlements) ? CTX.raw.entitlements : [];
  if (!ents.length || !list.length) return null;
  const inCart = cartCountsByEntitlement(ents);
  const hasRoom = (t) => {
    const e = entitlementForTariff(ents, t.code);
    if (!e || e.unlimited) return true;
    return Number(e.remaining || 0) - (inCart.get(e.key) || 0) > 0;
  };
  return list.find(hasRoom) || list.find(t => !t.partner) || list[0];
}

function renderContactExtra(data) {
  const el = document.querySelector('#contactExtra');
  if (!el) return;
  el.replaceChildren();
  const parts = [];
  const id = data?.beneficiary?.identifier;
  if (id) {
    const strong = document.createElement('strong');
    strong.textContent = String(id);
    parts.push([document.createTextNode(`${translate('order.beneficiaryIdentifier')} `), strong]);
  }
  // Résumé des droits sur une ligne, paniers dans l'ordre de la configuration :
  //   Quota ayants droit = 10 ❤️ + 1 extra (tarif public) — Disponible : 9 ❤️ + 0
  // « Disponible » est un compteur VIVANT : le reste du serveur (déjà commandé
  // déduit) moins les lignes du panier, chacune rattachée à son panier de
  // droits comme le fait le serveur. « ∞ » pour un panier sans limite.
  const ents = Array.isArray(data?.entitlements) ? data.entitlements : [];
  if (ents.length) {
    const inCart = cartCountsByEntitlement(ents);
    const label = (e) => String(e.label || e.key || '');
    const count = (e, n) => `${e.unlimited ? '∞' : n}${e.icon ? ' ' + e.icon : ''}`;
    const avail = (e) => Math.max(0, Number(e.remaining || 0) - (inCart.get(e.key) || 0));
    const [first, ...others] = ents;
    const quota = `${translate('order.entitlementQuota')} ${label(first)} = ${count(first, first.max)}`
      + others.map(e => ` + ${count(e, e.max)} ${label(e)}`).join('');
    const left = `${translate('order.entitlementAvailable')} ${count(first, avail(first))}`
      + others.map(e => ` + ${count(e, avail(e))}`).join('');
    parts.push([document.createTextNode(`${quota} — ${left}`)]);
  }
  parts.forEach((nodes, i) => {
    if (i) el.append(document.createTextNode(' · '));
    el.append(...nodes);
  });
  el.hidden = !parts.length;
}

/* ========= PLAFOND DE PLACES ========= */
// Fourni par le serveur dans le payload de statut (limits.maxItems). Absent —
// vieux cache, vue non encore adaptée — on ne plafonne pas côté client : le
// serveur reste l'autorité, mieux vaut un refus tardif qu'un blocage à tort.
function orderMaxItems() {
  return cartCap()?.max ?? 0;
}

// Plafond effectif du panier : le plus bas entre le plafond par commande
// (maxItems, 0 = aucun) et les droits restants du bénéficiaire connecté
// (entitlementMax, où 0 veut bien dire « plus aucune place »).
function cartCap() {
  const n = Number(CTX?.raw?.limits?.maxItems);
  const order = Number.isFinite(n) && n > 0 ? n : null;
  const e = CTX?.raw?.limits?.entitlementMax;
  const ent = Number.isInteger(e) && e >= 0 ? e : null;
  if (ent !== null && (order === null || ent <= order)) return { max: ent, reason: 'entitlement' };
  return order !== null ? { max: order, reason: 'order' } : null;
}

function capFeedback() {
  const cap = cartCap();
  if (cap?.reason === 'entitlement') {
    setFeedback('error', translate('generic.entitlementReachedTitle'), [
      translate('generic.entitlementReachedDetail', { max: cap.max })
    ]);
  } else {
    setFeedback('error', translate('generic.tooManyItemsTitle'), [
      translate('generic.tooManyItemsDetail', { max: orderMaxItems() })
    ]);
  }
}

function cartPlaceCount() {
  return document.querySelectorAll('#cartRows .cart-row').length;
}

function orderMaxItemsReached() {
  const cap = cartCap();
  return !!cap && cartPlaceCount() >= cap.max;
}

/* ========= LIGNES (cart) ========= */
function applyTariffExtrasOnRow(row) {
  const code = $('.tariff-select', row).value;
  const { needsJustif, fieldLabel, infoText } = extrasFromTariffCode(code);

  const $extra = $('.line-extra-inline', row);
  const $justWrap = $('.extra-justif', $extra);
  const $lab   = $('.extra-label', $extra);
  const $inp   = $('.extra-input', $extra);
  const $sep   = $('.extra-sep', $extra);
  const $info  = $('.extra-info',  $extra);

  // reset
  $lab.textContent = '';
  $inp.value = '';
  $inp.placeholder = '';
  $info.textContent = '';

  let show = false;

  if (needsJustif) {
   $justWrap.hidden = false;
   $justWrap.style.display = 'flex';     // ⬅️ force visible

   const lbl = fieldLabel || 'Justificatif';
    $lab.textContent = lbl;
    $inp.placeholder = lbl;
    show = true;
  } else {
    $justWrap.hidden = true;       // input totalement masqué
    $justWrap.style.display = 'none';     // ⬅️ force caché

    $lab.textContent = '';         // (sécurité)
    $inp.value = '';               // (sécurité)
    $inp.placeholder = '';
  }

  if (infoText) {
    $info.hidden = false;
    $info.textContent = infoText;
    show = true;
  } else {
    $info.hidden = true;
  }

  // séparateur “•” uniquement si les deux blocs sont visibles
  $sep.hidden = !(!$justWrap.hidden && !$info.hidden);
  $sep.style.display = $sep.hidden ? 'none' : '';

  $extra.hidden = !show;
  $extra.style.display = show ? 'flex' : 'none';
}

function makeRowForSeat(seat) {

  const seatId = normSeatId(seat?.seatId || seat?.id || seat?.label || '');
  const z = seat?.zoneKey ? String(seat.zoneKey) : zoneKeyFromSeatId(seatId);
  const seatDisplay = seatDisplayLabel(seat, seatId, z);   // ⬅️ “DEBOUT” plutôt que “DEBOUT-Z001”
    
    // a) abonné lié au siège (index normalisé) ou fallback sur les champs du siège
  const subs = CTX.seatSubById.get(seatId) || {
    firstName: seat?.holderFirstName ?? seat?.firstName ?? '',
    lastName : seat?.holderLastName  ?? seat?.lastName  ?? '',
    email    : seat?.holderEmail     ?? seat?.email     ?? ''
  };
  const list = tariffsForZone(CTX.tariffs, CTX.pricesIdx, z);
  // Défaut : avec des droits, le premier tarif qui a encore une place (cf.
  // defaultTariffWithinEntitlements) ; sinon le premier tarif du partenaire,
  // puis NORMAL.
  const def  = defaultTariffWithinEntitlements(list)
    || list.find(t => t.partner)
    || list.find(t => String(t.code).toUpperCase()==='NORMAL') || list[0] || null;

  const row = document.createElement('div');
  row.className = 'cart-row';
  row.dataset.seatId = seatId;
  row.dataset.zoneKey = z;

  row.innerHTML = `
    <button class="trash" title="Supprimer" aria-label="Supprimer la ligne" type="button">🗑</button>
    <div class="col name"><input type="text" class="holder-last"  placeholder="Nom" value="${subs.lastName || ''}"></div>
    <div class="col name"><input type="text" class="holder-first" placeholder="Prénom" value="${subs.firstName || ''}"></div>
    <div class="col seat"><span class="seat-label" title="${seatDisplay}">${seatDisplay}</span></div>
    <div class="col tariff"><select class="tariff-select"></select></div>
    <div class="col price"><span class="line-price"></span></div>

    <!-- sous-ligne compacte (visible uniquement si extras requis) -->
    <div class="line-extra-inline" hidden>
      <div class="extra-justif" hidden>
        <span class="extra-label"></span>
        <input type="text" class="extra-input" />
      </div>
      <span class="extra-sep" aria-hidden="true" hidden>•</span>
      <span class="extra-info" hidden></span>
    </div>
  `;

  // Tarifs pour la zone
  const $sel = $('.tariff-select', row);
  for (const t of list) {
    const opt = document.createElement('option');
    opt.value = t.code;
    const price = computeLineAmount(CTX.pricesIdx, z, t.code);
    // Préfixe d'affichage (icône du panier de droits, ex. ❤️), hors libellé.
    // Le prix n'est plus dans l'option : il a sa colonne (voir updateTotals).
    opt.textContent = `${t.icon ? t.icon + ' ' : ''}${t.label || t.code}`;
    opt.title = `${t.label || t.code} — ${fmtEuro(price)}`;
    $sel.appendChild(opt);
  }
  if (def) $sel.value = def.code;

  // Listeners
  $sel.addEventListener('change', () => { applyTariffExtrasOnRow(row); updateTotals(); updateInstallmentsPreview(); });
  $('.holder-first', row).addEventListener('input', syncPayerMaybe);
  $('.holder-last',  row).addEventListener('input', syncPayerMaybe);
  $('.trash', row).addEventListener('click', () => {
    row.remove();
    updateTotals();
    updateInstallmentsPreview();
    syncSelectedHighlights(); // MAJ plan
   emitHook('cartChanged', { ctx: CTX });
  });

  applyTariffExtrasOnRow(row);
  return row;
}

/* ========= Totaux & échéancier ========= */
function updateTotals() {
  let total = 0;
  $$('.cart-row').forEach(row => {
    const seatId = row.dataset.seatId || '';
    // ⬅️ privilégie la zone portée dans dataset (lignes “zone” incluses)
    const z = row.dataset.zoneKey || zoneKeyFromSeatId(seatId);
    const tariff = $('.tariff-select', row).value;
    const amount = computeLineAmount(CTX.pricesIdx, z, tariff);
    total += amount;
    // Prix de la ligne, dans sa colonne : suit le tarif choisi.
    const priceEl = $('.line-price', row);
    if (priceEl) priceEl.textContent = fmtEuro(amount);
  });
  CTX.currentTotal = total;
  $('#totalBox').textContent = fmtEuro(total);
  // Compteur « Disponible » du panneau Contact : suit le panier.
  if (CTX.raw) renderContactExtra(CTX.raw);
  $('#payBtn').disabled = (total <= 0);
}

function updateInstallmentsPreview() {
  const scheduleEl = $('#paySchedule');
  const previewEl  = $('#schedulePreview');
  if (!scheduleEl || !previewEl) return;
  const schedule = Number(scheduleEl.value || 1);
  const total = CTX.currentTotal || 0;
  if (schedule <= 1 || total <= 0) {
    previewEl.textContent = '—';
    return;
  }
  const base = Math.floor(total / schedule);
  const parts = Array(schedule).fill(base);
  parts[schedule-1] = total - base*(schedule-1);
  previewEl.textContent = parts.map(p => fmtEuro(p)).join(' + ');
}

function syncPayerMaybe() {
  const pf = $('#payerFirst'), pl = $('#payerLast'), pe = $('#payerEmail');
  if (!pf.value && !pl.value) {
    const firstRow = $('.cart-row');
    if (firstRow) {
      const fn = $('.holder-first', firstRow).value;
      const ln = $('.holder-last',  firstRow).value;
      if (fn) pf.value = fn;
      if (ln) pl.value = ln;
      const sid = firstRow.dataset.seatId;
      const sub = CTX.seatSubById.get(sid);
dlog('syncPayerMaybe from first row:', { sid, sub, before: { pf: pf.value, pl: pl.value, pe: pe.value }});

      if (sub?.email && !pe.value) pe.value = sub.email;
dlog('syncPayerMaybe after:', { pf: pf.value, pl: pl.value, pe: pe.value });
    }
  }
}

// Recopie le nom (ou le prénom) du panneau Contact sur les lignes du panier
// encore vides : le cas courant est l'acheteur qui s'inscrit lui-même, ou sa
// famille sous le même nom. Une ligne déjà saisie n'est jamais écrasée.
function autoFillNames(kind) {
  const inputs = Array.from(document.querySelectorAll(`#cartRows ${kind === 'first' ? '.holder-first' : '.holder-last'}`));
  const payer = document.querySelector(kind === 'first' ? '#payerFirst' : '#payerLast');
  const sourceValue = String(payer?.value || '').trim();
  if (!inputs.length || !sourceValue) return;

  inputs.forEach(inp => {
    if (!String(inp.value || '').trim()) {
      inp.value = sourceValue;
      inp.dispatchEvent(new Event('input', { bubbles: true }));
    }
  });
}

// Pictogramme « copier » (deux feuilles), à la couleur du texte.
const COPY_SVG = '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="8" y="8" width="13" height="13" rx="2.5"/><path d="M4 15V5.5A2.5 2.5 0 0 1 6.5 3H15"/></svg>';

function attachNameAutofillButtons() {
  const head = document.querySelector('.lines-head');
  if (!head) return;
  const makeBtn = (kind) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'auto-fill-btn';
    btn.innerHTML = COPY_SVG;
    btn.title = kind === 'first'
      ? translate('generic.copyFirstNameTitle')
      : translate('generic.copyLastNameTitle');
    btn.setAttribute('aria-label', btn.title);
    btn.addEventListener('click', () => autoFillNames(kind));
    return btn;
  };

  const lastNameLabel = translate('common.lastName').trim().toLowerCase();
  const firstNameLabel = translate('common.firstName').trim().toLowerCase();
  Array.from(head.children).forEach(div => {
    const label = String(div.textContent || '').trim().toLowerCase();
    if (label === lastNameLabel) div.appendChild(makeBtn('last'));
    if (label === firstNameLabel) div.appendChild(makeBtn('first'));
  });
}

/* ========= Soumission paiement ========= */
// ————— Helpers feedback (humain lisible) —————
function escapeHtml(s){ return String(s||'').replace(/[&<>"']/g, m=>({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[m])); }
const WARN_SVG = '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path fill="#F7B500" d="M1 21h22L12 2 1 21z"/><path fill="#111" d="M13 18h-2v-2h2v2zm0-4h-2V9h2v5z"/></svg>';
const OK_SVG   = '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><circle cx="12" cy="12" r="10" fill="#22c55e"/><path d="M8 12.5l2.5 2.5L16 9.5" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
function setFeedback(kind, title, details=[]) {
  const el = $('#feedback'); if (!el) return;
  el.className = `feedback ${kind==='error' ? 'err' : (kind==='ok' ? 'ok' : '')}`;
  el.setAttribute('role','alert'); // accessibilité
  const list = (details && details.length)
    ? `<ul class="fb-list">` + details.map(d=>`<li>${escapeHtml(d)}</li>`).join('') + `</ul>`
    : '';
  const icon = kind==='error' ? WARN_SVG : (kind==='ok' ? OK_SVG : '');
  el.innerHTML = `<span class="fb-icon">${icon}</span><span class="fb-text"><strong>${escapeHtml(title||'')}</strong>${list}</span>`;
}
window.BTS_VIEW.setFeedback = setFeedback;

// ——— Extraction "human-friendly" des erreurs ${currentPaymentProviderLabel()}, même quand elles
// arrivent sous forme de chaîne contenant du JSON imbriqué.
function extractHaMessages(from) {
  try {
    // Cas 1 : objet JSON déjà parsé
    if (from && typeof from === 'object') {
      if (Array.isArray(from.errors)) {
        return from.errors.map(e => e?.message || e?.code || 'Champ invalide');
      }
      if (from.error && typeof from.error === 'object' && Array.isArray(from.error.errors)) {
        return from.error.errors.map(e => e?.message || e?.code || 'Champ invalide');
      }
      // Certains backends encapsulent encore sous .error.message (string JSON)
      if (typeof from.error === 'string') {
        return extractHaMessages(from.error);
      }
    }
    // Cas 2 : chaîne brute (ex: "${currentPaymentProviderLabel()} checkout 400 {\"errors\":[{...}]}")
    const text = typeof from === 'string' ? from : '';
    if (!text) return [];
    // a) si la chaîne entière est du JSON
    if (text.trim().startsWith('{') || text.trim().startsWith('[')) {
      try {
        const j = JSON.parse(text);
        return extractHaMessages(j);
      } catch {/* on continue */}
    }
    // b) extraire toutes les valeurs "message":"...".
    const msgs = [];
    const re = /"message"\s*:\s*"([^"]+)"/g;
    let m;
    while ((m = re.exec(text))) {
      msgs.push(m[1]);
    }
    if (msgs.length) return msgs;
    // c) fallback : si on voit "${currentPaymentProviderLabel()} checkout 400", message générique
    if (/helloasso\s+checkout\s+400/i.test(text)) {
      return ['Certaines informations ne sont pas valides. Veuillez corriger les champs en erreur.'];
    }
    return [];
  } catch {
    return [];
  }
}


function collectCheckoutPayload() {
  setFeedback('', ''); // clear

  // ── Vérification: pour chaque place, au moins Nom OU Prénom ────────────────
  // Réinitialise d'éventuels marquages d'erreur précédents
  $$('.holder-first, .holder-last').forEach(inp => inp.removeAttribute('aria-invalid'));
  const missingNameRows = [];
  let firstBad = null;
  $$('.cart-row').forEach(row => {
    const fn = $('.holder-first', row)?.value?.trim();
    const ln = $('.holder-last',  row)?.value?.trim();
    if (!fn && !ln) {
      const label = $('.seat-label', row)?.textContent?.trim() || row.dataset.seatId || translate('generic.defaultRowLabel');
      missingNameRows.push(label);
      // marque les deux champs en erreur (accessibilité)
      $('.holder-first', row)?.setAttribute('aria-invalid','true');
      $('.holder-last',  row)?.setAttribute('aria-invalid','true');
      if (!firstBad) firstBad = $('.holder-last', row) || $('.holder-first', row);
    }
  });
  if (missingNameRows.length) {
    setFeedback('error', translate('generic.missingInfoTitle'), missingNameRows.map(l => translate('generic.missingNameDetail', { label: l })));
    try { firstBad?.focus(); } catch {}
    return;
  }

  const items = [];
  $$('.cart-row').forEach(row => {
    const seatId = row.dataset.seatId;
    const zoneKey = row.dataset.zoneKey || zoneKeyFromSeatId(seatId);
    const holderFirst = $('.holder-first', row).value.trim();
    const holderLast  = $('.holder-last',  row).value.trim();
    const tariffCode  = $('.tariff-select', row).value;

    const justif = $('.extra-input', row)?.value?.trim() || '';
    const info   = $('.extra-info',  row)?.textContent?.trim() || '';
    items.push({ seatId, zoneKey, firstName: holderFirst, lastName: holderLast, tariffCode, justif, info });
});

  if (!items.length) {
    setFeedback('error', translate('generic.emptyCartError'));
    return;
  }

  const payer = {
    firstName: $('#payerFirst').value.trim(),
    lastName : $('#payerLast').value.trim(),
    email    : $('#payerEmail').value.trim()
  };
  if (!payer.email) {
    setFeedback('error', translate('generic.missingEmailError'));
    try { $('#payerEmail').focus(); } catch {}
    return;
  }

  // 💡 Vérification locale “no single gap” (fenêtre ±2 ; bords autorisés)
  const gap = checkLocalNoSingleGap(items);
  if (gap) {
    setFeedback('error', translate('generic.placementRuleTitle'), [
      translate('generic.singleGapError', { location: translate('generic.singleGapLocation', { row: gap.row, zone: gap.zone }) })
    ]);
    return;
  }

  // Contrôles de panier du canal (cart-rules.json, via l'API de statut) :
  // dits ici pour ne pas perdre la saisie ; le serveur les revérifie.
  const ruleBreak = cartRuleViolation(CTX?.raw?.cartRules, items);
  if (ruleBreak) {
    setFeedback('error', translate('generic.cartRuleTitle'), [ruleBreak.message]);
    return;
  }

  const scheduleEl = $('#paySchedule');
  const schedule = Number(scheduleEl ? (scheduleEl.value || 1) : 1);
  const totalAmount = CTX.currentTotal || 0;
  return { items, payer, schedule, totalAmount };
}
window.BTS_VIEW.collectCheckoutPayload = collectCheckoutPayload;

// Même calcul que src/services/cart-rules.js (cartRuleViolation) : première
// règle enfreinte, ou null. Une ligne de panier vaut une place.
function cartRuleViolation(rules, items) {
  if (!Array.isArray(rules) || !rules.length) return null;
  const count = (set) => items.reduce(
    (n, it) => n + (set.includes(String(it.tariffCode || '').toUpperCase()) ? 1 : 0), 0);
  for (const r of rules) {
    const whenN = count(r?.when?.tariffs || []);
    if (!whenN) continue;
    const min = r?.require?.min || 1;
    const needed = r?.require?.per ? Math.ceil(whenN / r.require.per) * min : min;
    if (count(r?.require?.tariffs || []) < needed) return { key: r.key, message: r.message };
  }
  return null;
}

async function submitPayment() {
  const payload = collectCheckoutPayload();
  if (!payload) return;
  const { items, payer, schedule, totalAmount } = payload;

  // Open a blank window NOW, while we still have the user gesture context.
  // After any await the browser popup-blocker would reject window.open().
  // Do NOT use noopener here — it causes browsers to return null, losing the reference.
  const preWin = window.open('about:blank', '_blank');

  $('#payBtn').disabled = true;

  try {
    // Délai de garde sur la création du paiement.
    //
    // Sans lui, un prestataire qui ne répond pas laissait le bouton grisé et
    // la fenêtre blanche ouverte indéfiniment : l'acheteur n'avait aucun
    // signal, fermait l'onglet et recommençait. Le serveur défait la commande
    // de son côté ; ici on rend simplement la main.
    const res = await fetch(CONFIG.api.checkout, {
      method:'POST',
      headers:{ 'Content-Type':'application/json', 'Accept':'application/json' },
      credentials:'same-origin',
      body: JSON.stringify({ items, payer, schedule, totalAmount, sessionToken: SESSION_TOKEN }),
      signal: AbortSignal.timeout(CHECKOUT_TIMEOUT_MS)
    });

    if (!res.ok) {
      let title = translate('generic.genericErrorTitle');
      let details = [];
      try {
        const ct = (res.headers.get('content-type') || '').toLowerCase();
        if (ct.includes('application/json')) {
          const err = await res.json();

          // 🔹 Règle anti-trou (nouvelle clé renvoyée par l’API)
          if (err?.error === 'no_single_gap' || err?.code === 'no_single_gap' || err?.error === 'single_gap_rule') {
            title = translate('generic.placementRuleTitle');
            if (err?.message) {
              details = [err.message];
            } else {
              // Essaye d’extraire une explication depuis problems[0]
              const g = Array.isArray(err?.problems) && err.problems.length ? err.problems[0] : null;
              const row  = g?.row || err?.row || err?.rowKey || '';
              const zone = g?.zoneKey || err?.zoneKey || '';
              const location = (row || zone) ? translate('generic.singleGapLocation', { row, zone }) : '';
              details = [translate('generic.singleGapError', { location })];
            }
          }
          // 🔹 Prestataire de paiement injoignable (503/502)
          //
          // Le serveur a défait la commande et rendu les places : il faut le
          // dire, sinon l'acheteur relance à l'aveugle. C'est le message que
          // 374 commandes du match du 03/10/2026 auraient dû afficher au lieu
          // d'un « Impossible de traiter votre demande » indistinct.
          else if (err?.error === 'provider_unavailable') {
            title = translate('generic.providerUnavailableTitle');
            details = [translate('generic.providerUnavailableDetail')];
          }
          // 🔹 Données refusées par le prestataire (ex. nom de payeur) : à
          // corriger par l'acheteur, ce n'est pas une panne.
          else if (err?.error === 'payment_rejected') {
            title = translate('generic.paymentRejectedTitle');
            const reason = (Array.isArray(err?.reasons) && err.reasons.length) ? err.reasons.join(' ; ') : '—';
            details = [translate('generic.paymentRejectedDetail', { reason })];
          }
          // 🔹 Siège indisponible
          else if (err?.error === 'seat_unavailable') {
            title = translate('generic.seatUnavailableTitle');
            const sid = err?.seatId || '';
            const st  = err?.status || '';
            details = [translate('generic.seatUnavailableDetail', { seatId: sid, status: st || translate('generic.statusUnavailable') })];
          }
          // 🔹 Quota dépassé (zones)
          else if (err?.error === 'quota_exceeded') {
            title = translate('generic.quotaReachedTitle');
            const z = err?.zoneKey || '';
            const r = typeof err?.remaining === 'number' ? err.remaining : 0;
            details = [translate('generic.quotaReachedDetail', { zone: z, remaining: r })];
          }
          // 🔹 Quota prévente partenaire
          else if (err?.error === 'partner_presale_quota_exceeded') {
            title = translate('saleStatus.presaleQuotaReached');
            const r = typeof err?.remaining === 'number' ? err.remaining : 0;
            details = [translate('generic.presaleQuotaDetail', { remaining: r })];
          }
          // 🔹 Zone invalide
          else if (err?.error === 'invalid_zone') {
            title = translate('generic.unknownZoneTitle');
            details = [translate('generic.unknownZoneDetail')];
          }
          // 🔹 Billetterie fermée (évènement non ouvert)
          else if (
            err?.error === 'event_not_on_sale' ||
            (typeof err?.error === 'string' && err.error.toLowerCase().includes('vente ferm'))
          ) {
            title = translate('generic.boxOfficeClosedTitle');
            details = [translate('saleStatus.closedSub')];
          }
          // 🔹 Panier vide / email manquant / échéancier invalide
          else if (err?.error === 'no_lines') {
            title = translate('generic.emptyCartError');
          } else if (err?.error === 'payer_email_required') {
            title = translate('generic.missingEmailError');
          } else if (err?.error === 'invalid_schedule') {
            title = translate('generic.invalidScheduleTitle');
            details = [translate('generic.invalidScheduleDetail')];
          }
          // 🔹 Tableau d’erreurs ${currentPaymentProviderLabel()} structuré
          else if (Array.isArray(err?.errors) && err.errors.length) {
            title = translate('generic.fixFollowingTitle');
            details = err.errors.map(e => e?.message || e?.code || translate('generic.invalidFieldFallback'));
          }
          // 🔹 Message “métier” direct
          else if (typeof err?.message === 'string' && err.message.trim()) {
            title = err.message.trim();
          }
          // 🔹 Extraction des messages ${currentPaymentProviderLabel()} depuis une chaîne imbriquée
          else {
            const msgs = extractHaMessages(err);
            if (msgs.length) {
              title = translate('generic.fixFollowingTitle');
              details = msgs;
            } else {
              title = translate('generic.cannotProcessRetry');
            }
          }
        } else {
          // Texte brut : tenter extraction messages HA, sinon générique
        const rawText = await res.text();
        const msgs = extractHaMessages(rawText);
        if (msgs.length) {
          title = translate('generic.fixFollowingTitle');
          details = msgs;
        } else if (typeof rawText === 'string' && rawText.toLowerCase().includes('vente ferm')) {
          title = translate('generic.boxOfficeClosedTitle');
          details = [translate('saleStatus.closedSub')];
        } else {
          title = (res.status >= 500)
            ? translate('generic.technicalIssue')
            : translate('generic.cannotProcessCheckInfo');
        }
        }
      } catch {
        title = translate('generic.technicalIssue');
      }
      try { if (preWin && !preWin.closed) preWin.close(); } catch {}
      setFeedback('error', title, details);
      $('#payBtn').disabled = false;
      return;
    }


    const out = await res.json();
    const orderId     = out.orderId || '';
    const providerUrl = out.providerUrl || null;
    const statusUrl   = out.statusUrl   || null;
    const returnUrl   = out.returnUrl   || null;
    // Legacy fallback: /pay/start or checkout-embedded redirect
    const fallbackUrl = out.redirectUrl || out?.checkout?.redirectUrl || out?.checkout?.url;

    if (providerUrl && statusUrl) {
      // ── New flow: navigate the pre-opened window to the provider, show inline status panel ──
      openPaymentPanel({ orderId, providerUrl, statusUrl, returnUrl: returnUrl || fallbackUrl, win: preWin, holdExpiresAt: out.holdExpiresAt || null });
    } else if (fallbackUrl) {
      // ── Legacy flow: navigate to /pay/start ──
      if (preWin && !preWin.closed) {
        preWin.location.href = fallbackUrl;
      } else {
        setFeedback('ok', translate('generic.redirectingToPayment'));
        location.href = fallbackUrl;
      }
    } else {
      try { if (preWin && !preWin.closed) preWin.close(); } catch {}
      throw new Error(translate('generic.unexpectedServerResponse'));
    }
  } catch (e) {
    console.error('pay error:', e);
    try { if (preWin && !preWin.closed) preWin.close(); } catch {}
    if (e?.name === 'TimeoutError' || e?.name === 'AbortError') {
      setFeedback('error', translate('generic.checkoutTimeoutTitle'),
        [translate('generic.checkoutTimeoutDetail')]);
    } else {
      setFeedback('error', translate('generic.cannotStartPayment'));
    }
    $('#payBtn').disabled = false;
  }
}

// Décompte « Places réservées pendant : m:ss ».
//
// Le flux évènement a le sien (event.js), adossé aux holds posés au clic. Pour
// l'abonnement et le renouvellement, les places ne sont retenues qu'à partir du
// paiement : le décompte démarre donc ici, avec l'expiration renvoyée par le
// checkout. Sans lui, l'acheteur ignore combien de temps ses places tiennent.
function startHoldCountdown(expiresAtIso) {
  const el = document.getElementById('holdTimer');
  if (!el) return;
  // Pas d'expiration = aucune place retenue (commande en zone, par exemple) :
  // on masque explicitement plutôt que de laisser « --:-- » à l'écran.
  const expiry = expiresAtIso ? new Date(expiresAtIso).getTime() : NaN;
  if (Number.isNaN(expiry)) { el.hidden = true; return; }
  const txt = el.querySelector('.timer-text');
  el.hidden = false;

  const tick = () => {
    const remain = Math.max(0, Math.ceil((expiry - Date.now()) / 1000));
    const min = Math.floor(remain / 60);
    const sec = remain % 60;
    if (txt) txt.textContent = `${min}:${String(sec).padStart(2, '0')}`;
    // Sous une minute, la même mise en garde visuelle que le flux évènement.
    el.classList.toggle('timer-warning', remain <= 60 && remain > 0);
    if (remain <= 0) {
      clearInterval(handle);
      if (txt) txt.textContent = '0:00';
    }
  };
  const handle = setInterval(tick, 1000);
  tick();
}

function openPaymentPanel({ orderId, providerUrl, statusUrl, returnUrl, win, holdExpiresAt }) {
  // Navigate the pre-opened window (or fall back to current tab if it was blocked)
  if (win && !win.closed) {
    try { win.location.href = providerUrl; } catch {}
  } else {
    // Popup was blocked — navigate current tab; /pay/return will confirm via DB
    window.location.href = providerUrl;
    return;
  }

  // Reveal the booking status panel and its payment section
  const panel = document.getElementById('bookingStatus');
  const body  = document.getElementById('paymentPanelBody');
  if (panel) {
    panel.hidden = false;
    panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }
  if (body) body.hidden = false;
  startHoldCountdown(holdExpiresAt);

  setFeedback('ok', translate('generic.paymentOpenedNewTab'));

  if (!body) return;
  body.innerHTML = `
    <div class="pay-status-row">
      <span class="pay-spinner"></span>
      En attente de confirmation du paiement…
    </div>
    <p class="pay-status-hint">Complétez le paiement dans l\'onglet qui vient de s\'ouvrir. Cette section se mettra à jour automatiquement.</p>
  `;

  function showConfirmed() {
    // Le paiement est acquis : les places ne sont plus « retenues pendant »,
    // elles sont réservées. Laisser tourner le décompte ferait croire à un
    // délai qui n'existe plus.
    const timerEl = document.getElementById('holdTimer');
    if (timerEl) timerEl.hidden = true;
    panel?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    body.innerHTML = `
      <div class="pay-status-row pay-status-confirmed">
        <span class="pay-status-success">✓ Paiement confirmé !</span>
        <a href="${returnUrl}" class="pay-status-open-link" target="_blank">Ouvrir en plein écran ↗</a>
      </div>
      <iframe src="${returnUrl}" class="pay-return-iframe" title="Confirmation de commande"></iframe>
    `;
  }

  let confirmed = false;
  function onConfirmed() {
    if (confirmed) return;
    confirmed = true;
    clearInterval(timer);
    try { bc.close(); } catch {}
    window.removeEventListener('message', onMessage);
    try { win.close(); } catch {}
    showConfirmed();
  }

  // Fast path 1: BroadcastChannel — /pay/return posts this when state=success
  let bc;
  try {
    bc = new BroadcastChannel('bts_payment');
    bc.onmessage = function(evt) {
      if (evt.data?.type === 'paid') onConfirmed();
    };
  } catch(e) {}

  // Fast path 2: postMessage from the new tab (opener scenario)
  function onMessage(evt) {
    if (evt.data?.type === 'bts_paid') onConfirmed();
  }
  window.addEventListener('message', onMessage);

  // Fallback: poll /pay/status every 3 s in case the tab was closed before broadcasting
  let attempts = 0;
  const maxAttempts = 240; // ~12 min at 3 s intervals
  const timer = setInterval(async function () {
    attempts++;
    if (attempts > maxAttempts) {
      clearInterval(timer);
      try { bc.close(); } catch {}
      window.removeEventListener('message', onMessage);
      body.innerHTML = `<div class="pay-status-timeout">Vérification expirée. <a href="${returnUrl}">Vérifier le statut de la commande</a></div>`;
      return;
    }
    try {
      const r = await fetch(statusUrl, { cache: 'no-store', credentials: 'same-origin' });
      if (!r.ok) { console.warn('[bts/poll] status fetch non-ok:', r.status); return; }
      const d = await r.json();
      if (d.paid) onConfirmed();
    } catch (e) { console.warn('[bts/poll] fetch error:', e?.message || e); }
  }, 3000);
}

/* ========= Chargement ========= */
async function loadData() {
  if (!CONFIG.api || !CONFIG.api.status) {
    throw new Error('[BTS] Aucune URL d\'API dans BTS_VIEW_CONFIG.api.status — la page n\'a rien à interroger.');
  }
  const res = await fetch(CONFIG.api.status, { headers:{ 'Accept':'application/json' }, credentials:'same-origin' });
  // L'URL appelée dans le message : sans elle, un 404 ne dit pas SI le chemin
  // demandé était le bon, ce qui est justement la question à trancher.
  if (!res.ok) throw new Error(`API ${res.status} sur ${res.url}: ${await res.text().catch(()=>res.status)}`);
  const data = await res.json();

dlog('status payload keys:', Object.keys(data||{}));
dlog('payload sample:', {
  seats: data?.seats,
  seatSubscribers: data?.seatSubscribers,
  payer: data?.payer,
  payerFirstName: data?.payerFirstName, payerLastName: data?.payerLastName, payerEmail: data?.payerEmail
});

  CTX.seasonCode = data.seasonCode || data.season || null;
  CTX.venueSlug  = data.venueSlug  || data.venue  || null;
  CTX.tariffs    = Array.isArray(data.tariffs) ? data.tariffs : [];
  CTX.prices     = Array.isArray(data.prices)  ? data.prices  : [];
  CTX.seats      = Array.isArray(data.seats)   ? data.seats   : [];
  CTX.tokenSeats = Array.isArray(data.tokenSeats) ? data.tokenSeats.map(normSeatId) : [];
  CTX.zones      = Array.isArray(data.zones) ? data.zones : [];
  // Clé de zone (MAJUSCULES) -> nom affiché, ex. N4 -> « Tribune N4 ».
  CTX.zoneNames  = new Map(
    Object.entries(data.zonesMeta || {}).map(([k, name]) => [k.trim().toUpperCase(), name])
  );
  const resolvedVenueView = data.venueView || data.event?.venueView || null;
  if (!CONFIG.venueView && resolvedVenueView) {
    CONFIG.venueView = resolvedVenueView;
  }
  // a) seatSubscribers -> index normalisé
  CTX.seatSubscribers = data.seatSubscribers || {};
  CTX.seatSubById = new Map();
  // Index rapide des statuts de siège

  SEAT_STATUS = new Map(
    (CTX.seats || []).map(s => [ String(s.seatId).trim(), mapSeatState(s.status) ])
  );
  dlog('SEAT_STATUS sample:', Array.from(SEAT_STATUS.entries()).slice(0,8));
  

let mappedCount = 0;
if (Array.isArray(CTX.seatSubscribers)) {
  for (const sub of CTX.seatSubscribers) {
    const sid = normSeatId(sub?.seatId || sub?.id || sub?.label);
    if (!sid) continue;
    const firstName = sub?.firstName ?? sub?.holderFirstName ?? '';
    const lastName  = sub?.lastName  ?? sub?.holderLastName  ?? '';
    const email     = sub?.email     ?? sub?.holderEmail     ?? '';
    CTX.seatSubById.set(sid, { firstName, lastName, email });
    mappedCount++;
  }
} else {
dlog('seats array (raw):', CTX.seats);

for (const [rawId, sub] of Object.entries(CTX.seatSubscribers||{})) {
    const sid = normSeatId(rawId);
    const firstName = sub?.firstName ?? sub?.holderFirstName ?? '';
    const lastName  = sub?.lastName  ?? sub?.holderLastName  ?? '';
    const email     = sub?.email     ?? sub?.holderEmail     ?? '';
    CTX.seatSubById.set(sid, { firstName, lastName, email });
    mappedCount++;
  }
}
dlog('seatSubById mapped entries:', mappedCount, Array.from(CTX.seatSubById.entries()).slice(0,5));

  // 🔧 COMPLÉMENT: si des infos abonnés sont présentes dans `seats`, on les injecte
  let enriched = 0;
  for (const s of (CTX.seats || [])) {
    const sid = normSeatId(typeof s === 'string' ? s : (s?.seatId || s?.id || s?.label || ''));
    if (!sid) continue;
    const cur = CTX.seatSubById.get(sid) || {};
    const firstName = cur.firstName || s?.holderFirstName || s?.firstName || s?.subscriber?.firstName || '';
    const lastName  = cur.lastName  || s?.holderLastName  || s?.lastName  || s?.subscriber?.lastName  || '';
    const email     = cur.email     || s?.holderEmail     || s?.email     || s?.subscriber?.email     || '';
    if ((firstName || lastName || email)) {
      CTX.seatSubById.set(sid, { firstName, lastName, email });
      enriched++;
    }
  }
  dlog('seatSubById enriched from seats:', enriched, Array.from(CTX.seatSubById.entries()).slice(0,5));

if (Array.isArray(CTX.seatSubscribers)) {
    for (const sub of CTX.seatSubscribers) {
      const sid = normSeatId(sub?.seatId || sub?.id || sub?.label);
      if (!sid) continue;
      const firstName = sub?.firstName ?? sub?.holderFirstName ?? '';
      const lastName  = sub?.lastName  ?? sub?.holderLastName  ?? '';
      const email     = sub?.email     ?? sub?.holderEmail     ?? '';
      CTX.seatSubById.set(sid, { firstName, lastName, email });
    }
  } else {
    for (const [rawId, sub] of Object.entries(CTX.seatSubscribers)) {
      const sid = normSeatId(rawId);
      const firstName = sub?.firstName ?? sub?.holderFirstName ?? '';
      const lastName  = sub?.lastName  ?? sub?.holderLastName  ?? '';
      const email     = sub?.email     ?? sub?.holderEmail     ?? '';
      CTX.seatSubById.set(sid, { firstName, lastName, email });
    }
  }

  // b) payer : accepter payerFirstName/payerLastName/payerEmail
  const p = data.payer || {};
  CTX.payer = {
    firstName: p.firstName ?? p.payerFirstName ?? data.payerFirstName ?? '',
    lastName : p.lastName  ?? p.payerLastName  ?? data.payerLastName  ?? '',
    email    : p.email     ?? p.payerEmail     ?? data.payerEmail     ?? ''
  };

  CTX.pricesIdx = buildPricesIndex(CTX.prices);
  CTX.tariffMap.clear();

  dlog('payer resolved:', CTX.payer);

  for (const t of CTX.tariffs) CTX.tariffMap.set(String(t.code||'').toUpperCase(), t);

  // Plan
  const $planBox = $('#venuePlan');
  let planPath = null;
  if (typeof CONFIG.venuePlanPath === 'string' && CONFIG.venuePlanPath) {
    planPath = CONFIG.venuePlanPath;
  } else if (typeof CONFIG.venuePlanPath === 'function') {
    try {
      planPath = CONFIG.venuePlanPath(CTX.venueSlug, { assetsBase: ASSET_BASE });
    } catch (err) {
      console.warn('venuePlanPath failed:', err);
    }
  }
  if (!planPath) {
    const slug = String(CTX.venueSlug || '').trim();
    if (slug) {
      const safeSlug = encodeURIComponent(slug);
      const base = (CONFIG.venuePlanBase || `${ASSET_BASE}venues/`);
      const normalizedBase = base.endsWith('/') ? base : `${base}/`;
      if (CONFIG.venueView) {
        const viewSlug = encodeURIComponent(CONFIG.venueView);
        planPath = `${normalizedBase}${safeSlug}/views/${viewSlug}.svg`;
      } else {
        planPath = `${normalizedBase}${safeSlug}/plan.svg`;
      }
    }
  }
  // Chargé une fois par adresse : un rafraîchissement des données (refresh)
  // ne recharge pas le plan, comme l'ancien <object> dont `data` ne changeait
  // pas. Non attendu : les lignes du panier se construisent pendant ce temps.
  if (planPath && $planBox && planPath !== CTX.planPath) {
    CTX.planPath = planPath;
    loadPlanInline($planBox, planPath)
      .then((svg) => onPlanReady(svg))
      .catch((e) => console.warn('plan init failed:', e));
  }

// Lignes (renew = sièges connus) — activable/désactivable par config
const $rows = $('#cartRows');
const BUILD_ROWS = (CONFIG.buildRowsFromData !== false);
if (BUILD_ROWS) {
  $rows.innerHTML = ''; // uniquement quand on reconstruit depuis les données (ex: renew)
  // Ne pas remettre dans le panier les sièges déjà "booked" (ou "sold")
  const initialSeats = Array.isArray(CTX.seats) ? CTX.seats : [];
  for (const seat of initialSeats) {
    const st = String(seat?.status || '').toLowerCase();
    if (st === 'booked' || st === 'sold') continue; // ⛔ déjà réservés → ignorés
    $rows.appendChild(makeRowForSeat(seat));        // ✅ sièges encore à renouveler
  }
}

  // Payer — ne pas écraser ce que l'utilisateur a déjà saisi
  if (!$('#payerFirst').value) $('#payerFirst').value = CTX.payer.firstName || '';
  if (!$('#payerLast').value)  $('#payerLast').value  = CTX.payer.lastName  || '';
  if (!$('#payerEmail').value) $('#payerEmail').value = CTX.payer.email     || '';

dlog('payer inputs after set:', {
  first: $('#payerFirst').value, last: $('#payerLast').value, email: $('#payerEmail').value
});

  updateTotals(); updateInstallmentsPreview();
  syncSelectedHighlights();
  CTX.raw = data;              // expose le payload brut aux vues spécifiques
  renderContactExtra(data);
  emitHook('afterData', { ctx: CTX, data });
  // c) Si pas de contact côté API, complète depuis la 1ʳᵉ ligne
  if (!$('#payerFirst').value && !$('#payerLast').value) {
    syncPayerMaybe();
  }  
}

/* ========= Boot ========= */
document.addEventListener('DOMContentLoaded', async () => {
  dlog('boot generic-view.js v2025-09-04', { href: location.href, ts: Date.now() });

  const h1 = $('#pageTitle'); if (h1) h1.textContent = PAGE_TITLE;

  const pageEl = $('#page') || $('.page');
  // ——— gestion du layout (auto par défaut, verrou si clic utilisateur)
  const guessAutoLayout = () => (window.innerWidth > window.innerHeight) ? 'row' : 'col';
  let layoutLock = null; // null = auto ; 'row' | 'col' = verrou

  // Affiche l’icône de la **cible** (le prochain layout si on clique)
  function setLayoutIconForTarget(currentMode){
    const btn = $('#layoutToggle'); if (!btn) return;
    const target = (currentMode === 'row') ? 'col' : 'row';
    const showH = (target === 'row'); // prochain état = horizontal → icône horizontale
    $('.icon-h', btn)?.toggleAttribute('hidden', !showH);
    $('.icon-v', btn)?.toggleAttribute('hidden',  showH);
  }
  function applyLayout(){
    const mode = layoutLock || guessAutoLayout();
    if (pageEl) pageEl.setAttribute('data-layout', mode);
    setLayoutIconForTarget(mode); // affiche l’icône de la **cible** (prochain layout)
  }

  
  window.addEventListener('resize', () => { if (!layoutLock) applyLayout(); });

  window.BTS_VIEW.refresh = loadData;

  try { await loadData(); }
  catch (e) {
    console.error('load error:', e);
    $('#feedback').classList.add('err');
    $('#feedback').textContent = translate('generic.cannotLoadData');
  }
  attachNameAutofillButtons();
  $('#payBtn').addEventListener('click', submitPayment);
  window.BTS_VIEW.submitPayment = submitPayment;
  const scheduleControl = $('#paySchedule');
  if (scheduleControl) scheduleControl.addEventListener('change', updateInstallmentsPreview);

  // ——— actions Plan
  // 1) Toggle layout (verrouille le mode jusqu’à ce que l’utilisateur re-clique)
  const layoutBtn = $('#layoutToggle');
  if (layoutBtn && pageEl) {
    layoutBtn.addEventListener('click', () => {
      const current = pageEl.getAttribute('data-layout') || guessAutoLayout();
      const next = (current === 'row') ? 'col' : 'row';
      layoutLock = next;               // on verrouille
      pageEl.setAttribute('data-layout', next);
      // après bascule, la nouvelle **cible** est l’inverse de `next`
      setLayoutIconForTarget(next);
    });
  }
  // 2) Plan : mode immersif, zoom, aperçu sur téléphone, zoom sur une zone
  setupPlanChrome();
  setupZoneButtonFocus();
  setupZoneScroller();

  // layout initial (icône = cible)
  applyLayout();
});
