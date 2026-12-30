// src/routes/event-flow.factory.js
import { Router } from 'express';
import assert from 'node:assert/strict';
import { assertOrderItemCount, countPlaces, orderMaxItems } from '../config/order-limits.js';
import mongoose, { isValidObjectId } from 'mongoose';

import { Event } from '../models/Event.js';
import { Seat } from '../models/Seat.js';
import { SeatHold } from '../models/SeatHold.js';
import { Order } from '../models/Order.js';
import { Tariff } from '../models/Tariff.js';
import { TariffPrice } from '../models/TariffPrice.js';
import { Zone } from '../models/Zone.js';
import { createCheckoutIntent, buildReturnUrls, currentPaymentProviderId, currentPaymentUxMode } from '../services/payments/index.js';
import { resolveLinePlacement } from '../utils/event-attendance.js';
import { finalizePaidIfNoConflict, sendOrderAttestationIfNeeded } from '../services/order-finalization.js';
import { markOrderFailed, FAILURE_REASONS } from '../utils/order-failure.js';
import { evaluateFreeze, resumePayload, blockedPayload } from '../services/checkout-freeze.js';
import { matchesChannel } from '../utils/channel-scopes.js';
import { filterTariffsAndPricesByChannel } from '../utils/tariff-filter.js';
import { computeEventSeatStates as computeSeatStates } from '../services/event-seat-states.js';
import { claimEventSeatHolds, releaseOrderSeatHolds } from '../services/event-seat-holds.js';
import { withMetaZonePrices } from '../utils/meta-zones.js';
import { isZoneUnit } from '../utils/seat-id.js';
import { loadZoneNames } from '../utils/zone-availability.js';
import { isEventOnSale, isPartnerSaleWindow } from '../utils/event-sale.js';
import { entitlementsForEvent, cartRefusal, ruleForTariff } from '../services/partner-entitlements.js';
import { loadCartRules, rulesForChannel, cartRuleViolation } from '../services/cart-rules.js';
import { isProviderRejection } from '../services/payments/provider-error.js';

const PAYMENT_PROVIDER_ID = currentPaymentProviderId();
const HOLD_MIN = Number(process.env.CHECKOUT_HOLD_MIN || '5');
// Durée d'un hold de sélection : une base, plus un temps par ligne du panier
// — saisir dix porteurs ne se fait pas dans le délai d'un seul. Défaut :
// 1 min + 30 s par ligne (1 ligne → 1:30, 10 lignes → 6:00).
const SEAT_HOLD_BASE_SEC = Number(process.env.SEAT_HOLD_BASE_SEC || '60');
const SEAT_HOLD_PER_LINE_SEC = Number(process.env.SEAT_HOLD_PER_LINE_SEC || '30');

/**
 * Durée du hold pour un panier de `lineCount` lignes (places en siège ET en
 * zone : c'est le nombre de porteurs à saisir). Le nombre vient du client :
 * borné par le nombre de sièges demandés en bas, et par le plafond de places
 * par commande en haut, pour qu'un client ne puisse pas s'octroyer un hold
 * sans fin.
 */
function seatHoldTtlSec(lineCount, seatCount = 1) {
  const cap = Math.max(orderMaxItems() || 30, seatCount);
  const n = Number.isInteger(lineCount) ? lineCount : seatCount;
  const lines = Math.min(Math.max(n, seatCount, 1), cap);
  return SEAT_HOLD_BASE_SEC + SEAT_HOLD_PER_LINE_SEC * lines;
}
// Durée de réutilisation de la base du plan de salle, pour l'AFFICHAGE seul.
// Le sondage des navigateurs est à 5 s : 3 s garantissent que deux sondages
// consécutifs ne retombent jamais sur la même base, tout en absorbant la
// rafale de visiteurs simultanés qui, elle, provoquait un parcours complet de
// la collection `orders` par requête.
const SEAT_STATES_CACHE_MS = Number(process.env.SEAT_STATES_CACHE_MS ?? 3000);

function buildPayStartUrl(orderId) {
  // APP_URL already contains BASE_PATH in deployed envs (same as SUMUP_RETURN_URL convention)
  const app = String(process.env.APP_URL || '').trim().replace(/\/+$/, '');
  return `${app}/pay/start?orderId=${encodeURIComponent(String(orderId))}`;
}

function buildPayStatusUrl(orderId) {
  const app = String(process.env.APP_URL || '').trim().replace(/\/+$/, '');
  return `${app}/pay/status?orderId=${encodeURIComponent(String(orderId))}`;
}

function buildPayReturnUrl(orderId, checkoutId) {
  const app = String(process.env.APP_URL || '').trim().replace(/\/+$/, '');
  const oid = encodeURIComponent(String(orderId));
  const ci  = checkoutId ? `&ci=${encodeURIComponent(String(checkoutId))}` : '';
  return `${app}/pay/return?oid=${oid}${ci}`;
}

async function loadEvent(eventIdOrSlug) {
  const q = isValidObjectId(eventIdOrSlug)
    ? { $or: [{ _id: new mongoose.Types.ObjectId(eventIdOrSlug) }, { slug: String(eventIdOrSlug) }] }
    : { slug: String(eventIdOrSlug) };
  const ev = await Event.findOne(q).lean();
  if (!ev) throw new Error('Event not found');
  return ev;
}

// Charge tarifs/prix : priorité à la table "évènement".
// Si AUCUN tarif d'évènement n'existe, fallback sur saison/lieu (mode legacy).
function shouldFallbackToPublic(channelCtx) {
  if (!channelCtx) return false;
  if (channelCtx.kind === 'partner') {
    return channelCtx.partnerConfig?.allowPublicTariffs === true;
  }
  return false;
}

function isPartnerPresaleAllowed(ev, channelCtx) {
  if (!channelCtx || channelCtx.kind !== 'partner') return false;
  if (!isPartnerSaleWindow(ev)) return false;
  const cfg = channelCtx.partnerConfig || {};
  const quota = Number(cfg?.presale?.events?.[ev?.slug]?.quota || 0);
  return quota > 0;
}

// Droits du bénéficiaire connecté (partner.json → entitlements) ; null hors
// canal partenaire ou sans règles. Lève code=partner_login_required sans session.
async function getPartnerEntitlements(ev, channelCtx) {
  if (!channelCtx || channelCtx.kind !== 'partner') return null;
  if (!Array.isArray(channelCtx.partnerConfig?.entitlements) || !channelCtx.partnerConfig.entitlements.length) return null;
  return entitlementsForEvent({
    cfg: channelCtx.partnerConfig || {},
    partnerSlug: channelCtx.partnerSlug,
    session: channelCtx.session,
    event: ev,
    tariffChannels: await partnerTariffChannels(ev, channelCtx)
  });
}

// Origine de chaque tarif proposé au partenaire : « partner » s'il lui est
// propre (canaux partner:<slug>, partner, all), « public » s'il vient de la
// grille publique (allowPublicTariffs). Base de `tariffChannel` des droits.
async function partnerTariffChannels(ev, channelCtx) {
  const { tariffs } = await loadTariffsAndPrices(ev, channelCtx);
  return new Map((tariffs || []).map(t => [
    String(t.code || '').toUpperCase(),
    matchesChannel(t.channels, channelCtx) ? 'partner' : 'public'
  ]));
}

// Refus 400/401 à renvoyer si le panier dépasse les droits ; null sinon.
async function entitlementRefusal(ev, channelCtx, lines) {
  let ent;
  try {
    ent = await getPartnerEntitlements(ev, channelCtx);
  } catch (e) {
    if (e?.code === 'partner_login_required') {
      return { status: 401, body: { ok: false, error: 'partner_login_required', message: e.message } };
    }
    throw e;
  }
  if (!ent) return null;
  const refusal = cartRefusal(ent.rules, ent.state, lines, ent.ctx);
  return refusal ? { status: 400, body: { ok: false, ...refusal } } : null;
}

// Contrôles de panier (data/customization/cart-rules.json) applicables au
// canal. Fichier mal formé : signalé au journal, et aucun contrôle plutôt
// qu'aucune vente — ce sont des règles de cohérence, pas de sécurité.
function cartRulesFor(channelCtx) {
  const channel = channelCtx?.kind === 'partner' ? `partner:${channelCtx.partnerSlug || ''}` : 'public';
  try {
    return rulesForChannel(loadCartRules(), channel);
  } catch (e) {
    console.error('[cart-rules] fichier ignoré :', e.message);
    return [];
  }
}

// Identité de l'acheteur à reporter sur la commande : c'est elle qui permet
// de décompter les droits par bénéficiaire.
function partnerHolderMeta(channelCtx) {
  const s = channelCtx?.session;
  return s?.sub ? { identifier: String(s.sub), holderName: s.name || '' } : {};
}

async function getPartnerPresaleRemaining(ev, channelCtx) {
  if (!isPartnerPresaleAllowed(ev, channelCtx)) return null;
  const cfg = channelCtx.partnerConfig || {};
  const quota = Number(cfg?.presale?.events?.[ev?.slug]?.quota || 0);
  if (!(quota > 0)) return null;
  const usedAgg = await Order.aggregate([
    {
      $match: {
        eventId: ev._id,
        'meta.partner.slug': channelCtx.partnerSlug || cfg.slug,
        status: { $nin: ['canceled', 'failed'] }
      }
    },
    { $unwind: '$lines' },
    {
      $group: {
        _id: null,
        qty: { $sum: { $ifNull: ['$lines.qty', { $ifNull: ['$lines.quantity', 1] }] } }
      }
    }
  ]);
  const used = usedAgg?.[0]?.qty || 0;
  return Math.max(0, quota - used);
}

function resolveVenueViewForEvent(ev, channelCtx) {
  if (!channelCtx || channelCtx.kind !== 'partner') {
    return ev?.venueView || null;
  }
  const cfg = channelCtx.partnerConfig || {};
  const slugKey = (ev?.slug || '').trim();
  const nameKey = (ev?.name || '').trim();
  const lowerSlug = slugKey.toLowerCase();
  const lowerName = nameKey.toLowerCase();
  const eventsMap = cfg?.venueViews?.events || {};
  const seasonsMap = cfg?.venueViews?.seasons || {};
  const seasonKey = (ev?.seasonCode || ev?.season || '').trim();
  const lowerSeason = seasonKey.toLowerCase();
  const eventView =
    eventsMap[slugKey] ||
    eventsMap[nameKey] ||
    eventsMap[lowerSlug] ||
    eventsMap[lowerName] ||
    null;
  const seasonView =
    seasonsMap[seasonKey] ||
    seasonsMap[lowerSeason] ||
    null;
  return eventView || seasonView || cfg.venueView || ev?.venueView || null;
}

async function loadTariffsAndPrices(ev, channelCtx) {
  const evTariffs = await Tariff.find({ priceTableKey: ev.priceTableKey, active: true }).lean();
  if (evTariffs.length > 0) {
    // Les zones restent celles de la saison/lieu, même pour une grille
    // dédiée à l'évènement : c'est là que vivent les méta-zones.
    const evPrices = await withMetaZonePrices(
      await TariffPrice.find({ priceTableKey: ev.priceTableKey }).lean(),
      { seasonCode: ev.seasonCode, venueSlug: ev.venueSlug }
    );
    if (shouldFallbackToPublic(channelCtx)) {
      const partnerFiltered = filterTariffsAndPricesByChannel(evTariffs, evPrices, channelCtx, { fallbackToPublic: false });
      const publicFiltered = filterTariffsAndPricesByChannel(evTariffs, evPrices, { kind: 'public' }, { fallbackToPublic: false });
      const tariffsMap = new Map();
      for (const t of publicFiltered.tariffs || []) {
        tariffsMap.set(String(t.code || '').toUpperCase(), t);
      }
      for (const t of partnerFiltered.tariffs || []) {
        tariffsMap.set(String(t.code || '').toUpperCase(), t); // partner overrides
      }
      const priceMap = new Map();
      for (const p of publicFiltered.prices || []) {
        const key = `${String(p.zoneKey || '').toUpperCase()}::${String(p.tariffCode || '').toUpperCase()}`;
        priceMap.set(key, p);
      }
      for (const p of partnerFiltered.prices || []) {
        const key = `${String(p.zoneKey || '').toUpperCase()}::${String(p.tariffCode || '').toUpperCase()}`;
        priceMap.set(key, p); // partner overrides
      }
      return {
        tariffs: Array.from(tariffsMap.values()),
        prices: Array.from(priceMap.values()),
        scope: 'event'
      };
    }
    const filtered = filterTariffsAndPricesByChannel(evTariffs, evPrices, channelCtx, { fallbackToPublic: false });
    return { ...filtered, scope: 'event' };
  }
  // Repli sur les tarifs de SAISON quand le match n'a pas de table dédiée.
  // `Tariff` est global : seasonCode/venueSlug n'existent pas au schéma et
  // étaient supprimés par strictQuery. Le bon critère est `priceTableKey: null`,
  // qui isole précisément les tarifs hors table événementielle.
  const fbTariffs = await Tariff.find({ priceTableKey: null, active: true }).lean();
  const fbPrices = await withMetaZonePrices(
    await TariffPrice.find({ seasonCode: ev.seasonCode, venueSlug: ev.venueSlug }).lean(),
    { seasonCode: ev.seasonCode, venueSlug: ev.venueSlug }
  );
  if (shouldFallbackToPublic(channelCtx)) {
    const partnerFiltered = filterTariffsAndPricesByChannel(fbTariffs, fbPrices, channelCtx, { fallbackToPublic: false });
    const publicFiltered = filterTariffsAndPricesByChannel(fbTariffs, fbPrices, { kind: 'public' }, { fallbackToPublic: false });
    const tariffsMap = new Map();
    for (const t of publicFiltered.tariffs || []) {
      tariffsMap.set(String(t.code || '').toUpperCase(), t);
    }
    for (const t of partnerFiltered.tariffs || []) {
      tariffsMap.set(String(t.code || '').toUpperCase(), t);
    }
    const priceMap = new Map();
    for (const p of publicFiltered.prices || []) {
      const key = `${String(p.zoneKey || '').toUpperCase()}::${String(p.tariffCode || '').toUpperCase()}`;
      priceMap.set(key, p);
    }
    for (const p of partnerFiltered.prices || []) {
      const key = `${String(p.zoneKey || '').toUpperCase()}::${String(p.tariffCode || '').toUpperCase()}`;
      priceMap.set(key, p);
    }
    return {
      tariffs: Array.from(tariffsMap.values()),
      prices: Array.from(priceMap.values()),
      scope: 'fallback'
    };
  }
  const filtered = filterTariffsAndPricesByChannel(fbTariffs, fbPrices, channelCtx, { fallbackToPublic: false });
  return { ...filtered, scope: 'fallback' };
}

function buildAllowedFromPrices(prices) {
  const map = new Map(); // ZONEKEY(UPPER) -> Set(TARIFF UPPER)
  for (const p of (prices || [])) {
    const z = String(p.zoneKey || '').trim().toUpperCase();
    const t = String(p.tariffCode || '').trim().toUpperCase();
    if (!map.has(z)) map.set(z, new Set());
    map.get(z).add(t);
  }
  return {
    allowedZones: Array.from(map.keys()),
    allowedTariffsByZone: Object.fromEntries(
      Array.from(map.entries()).map(([z, set]) => [z, Array.from(set)])
    )
  };
}

// computeSeatStates lives in src/services/event-seat-states.js — the
// seat-change flow must score availability with exactly the same rules.

function buildOrigin(flowKey, uiPath, extraOrigin) {
  return (req) => ({
    flow: flowKey,
    uiPath,
    apiPath: `${req.baseUrl || ''}${req.path}`,
    ...(extraOrigin || {})
  });
}

export function createEventFlowRouter({
  flowKey = 'event',
  uiPath = '/event',
  itemNamePrefix = 'EVENT',
  groupKeyPrefix = 'EVENT',
  mailTemplateKind = 'event',
  originExtras = {},
  channelResolver = () => ({ kind: 'public' }),
  originResolver = null,
  invoiceReservations = null
} = {}) {
  // mergeParams is required so nested routers (e.g., /partner/:partnerSlug/event/:eventId)
  // can access upstream params like partnerSlug in channelResolver.
  const router = Router({ mergeParams: true });
  const originBuilder = buildOrigin(flowKey, uiPath, originExtras);
  const resolveInvoiceOptions = (req, channelCtx) => {
    if (!invoiceReservations) return null;
    if (typeof invoiceReservations === 'function') {
      return invoiceReservations(req, channelCtx);
    }
    return invoiceReservations;
  };

  async function prepareOrderContext(req, ev, channelCtx) {
    const { payer, items, schedule } = req.body || {};
    assert(Array.isArray(items) && items.length > 0, 'Panier vide');
    // Avant tout travail : inutile de vérifier cent sièges pour refuser ensuite.
    assertOrderItemCount(countPlaces(items));

    const sessionToken = String(req.query?.sessionToken || req.body?.sessionToken || '').trim().slice(0, 64);
    const seats = await computeSeatStates(ev, sessionToken);
    const statusIdx = new Map(seats.map(s => [String(s.seatId), s.status]));
    for (const it of items) {
      const sidRaw = String(it.seatId || '').trim();
      const sid = (sidRaw && statusIdx.has(sidRaw)) ? sidRaw : '';
      const z = String(it.zoneKey || '').trim().toUpperCase();
      assert(z, 'zoneKey manquant');
      if (sid && statusIdx.has(sid)) {
        const st = statusIdx.get(sid) || 'available';
        assert(st === 'available', `Siège indisponible: ${sid} (${st})`);
      }
    }

    const { prices, scope } = await loadTariffsAndPrices(ev, channelCtx);
    const pmap = new Map(prices.map(p => {
      const key = `${String(p.zoneKey || '').toUpperCase()}::${String(p.tariffCode || '').toUpperCase()}`;
      const display = Number(p.priceCents) || 0;
      // Part partenaire : absente ou 0, le partenaire ne contribue pas (0).
      // L'ancien repli sur le prix affiché doublait partnerTotalCents pour
      // tous les tarifs sans part partenaire.
      const partnerRaw = p.partnerPriceCents != null && p.partnerPriceCents !== ''
        ? Number(p.partnerPriceCents) : NaN;
      const partner = Number.isFinite(partnerRaw) ? partnerRaw : 0;
      return [key, { display, partner }];
    }));

    // zoneType (the zone's physical seating character) is independent of
    // unitType (the allocation mechanism) — see src/utils/seat-id.js. A VIP
    // zone can be Zone.type === 'seated' while still being zone-allocated.
    const requestedZoneKeys = Array.from(new Set(items.map(it => String(it.zoneKey || '').trim().toUpperCase()).filter(Boolean)));
    const zoneTypeByKey = new Map();
    if (requestedZoneKeys.length) {
      const zoneDocs = await Zone.find(
        { seasonCode: ev.seasonCode, venueSlug: ev.venueSlug, key: { $in: requestedZoneKeys } },
        { key: 1, type: 1, _id: 0 }
      ).lean();
      for (const z of zoneDocs) zoneTypeByKey.set(String(z.key || '').toUpperCase(), z.type || 'seated');
    }

    const lines = items.map(it => {
      const z = String(it.zoneKey || '').toUpperCase();
      const t = String(it.tariffCode || '').toUpperCase();
      const sidRaw = String(it.seatId || '').trim();
      const realSeat = sidRaw && statusIdx.has(sidRaw);
      const sid = realSeat ? sidRaw : '';
      const key = `${z}::${t}`;
      const priceObj = pmap.get(key);
      if (!priceObj) {
        throw new Error(`Tarif indisponible pour la zone (${z}/${t})${scope === 'fallback' ? ' [fallback]' : ''}`);
      }
      const displayPrice = Number(priceObj.display) || 0;
      const partnerPrice = Number(priceObj.partner) || 0;
      const partnerTotal = displayPrice + partnerPrice;
      return {
        seatId: sid,
        zoneKey: z,
        unitType: sid ? 'seat' : 'zone',
        zoneType: zoneTypeByKey.get(z) || null,
        tariffCode: t,
        priceCents: displayPrice,
        partnerPriceCents: partnerPrice,
        partnerTotalCents: partnerTotal,
        holderFirstName: String(it.firstName || ''),
        holderLastName: String(it.lastName || ''),
        justif: String(it.justif || '').trim(),
        info: String(it.info || '').trim()
      };
    });

    const totalCents = lines.reduce((s, l) => s + (Number(l.priceCents) || 0), 0);
    const partnerTotals = channelCtx?.kind === 'partner'
      ? lines.reduce((acc, l) => {
          const partnerPrice = Number(l.partnerPriceCents) || 0;
          const displayPrice = Number(l.priceCents) || 0;
          const partnerTotal = Number(l.partnerTotalCents ?? displayPrice + partnerPrice) || 0;
          acc.partnerContribution += partnerPrice;
          acc.displayTotal += displayPrice;
          acc.partnerTotal += partnerTotal;
          return acc;
        }, { partnerContribution: 0, displayTotal: 0, partnerTotal: 0 })
      : null;
    assert(totalCents > 0, 'Montant total nul (tarifs manquants ?)');

    const normalizedPayer = {
      firstName: String(payer?.firstName || '').trim(),
      lastName: String(payer?.lastName || '').trim(),
      email: String(payer?.email || '').trim()
    };
    let scheduleValue = Number(schedule || 1);
    if (!Number.isFinite(scheduleValue) || scheduleValue <= 0) scheduleValue = 1;
    const holdable = lines.filter(ln => !!ln.seatId && statusIdx.has(ln.seatId));

    return {
      payer: normalizedPayer,
      schedule: scheduleValue,
      lines,
      totalCents,
      statusIdx,
      holdable,
      partnerTotals
    };
  }

  // GET /:eventId/status
  router.get('/:eventId/status', async (req, res) => {
    try {
      const sessionToken = String(req.query.sessionToken || '').trim().slice(0, 64);
      const channelCtx = channelResolver(req) || { kind: flowKey === 'partner' ? 'partner' : 'public' };
      const ev = await loadEvent(req.params.eventId);
      const presaleRemaining = await getPartnerPresaleRemaining(ev, channelCtx);
      const presaleQuota = isPartnerPresaleAllowed(ev, channelCtx)
        ? Number(channelCtx?.partnerConfig?.presale?.events?.[ev?.slug]?.quota || 0)
        : 0;
      const saleStatus = (() => {
        if (ev.sale === 'soldout') return 'sold_out';
        if (channelCtx.kind !== 'partner') return isEventOnSale(ev) ? 'sale_opened' : 'sale_closed';
        // Partenaire : le quota plafonne aussi pendant la vente publique.
        if (!isPartnerPresaleAllowed(ev, channelCtx)) return 'sale_closed';
        if (presaleRemaining !== null && presaleRemaining <= 0) return 'presale_quota_reached';
        return isEventOnSale(ev) ? 'sale_opened' : 'presale_opened';
      })();
      let ent = null;
      try {
        ent = await getPartnerEntitlements(ev, channelCtx);
      } catch (e) {
        if (e?.code !== 'partner_login_required') throw e;
      }
      const entitlements = ent?.state || null;
      // Plafond côté panier : somme des restes. Un panier sans limite dans cet
      // état de vente (places en plus à l'ouverture publique) lève le plafond
      // global ; le serveur contrôle toujours chaque panier au paiement.
      const entitlementMax = entitlements && !entitlements.some(r => r.unlimited)
        ? entitlements.reduce((sum, r) => sum + r.remaining, 0)
        : null;
      const session = channelCtx?.kind === 'partner' ? channelCtx.session : null;
      const resolvedVenueView = resolveVenueViewForEvent(ev, channelCtx);
      const [seatsBase, { tariffs, prices, scope }] = await Promise.all([
        // Affichage : cache autorisé (voir SEAT_STATES_CACHE_MS).
        computeSeatStates(ev, sessionToken, { cacheMs: SEAT_STATES_CACHE_MS }),
        loadTariffsAndPrices(ev, channelCtx)
      ]);

      // 1) Zones autorisées à partir des prix (UPPERCASE partout)
      const { allowedZones, allowedTariffsByZone } = buildAllowedFromPrices(prices);
      let allowedSet = new Set(
        (allowedZones || [])
          .map(z => String(z || '').trim().toUpperCase())
          .filter(Boolean)
      );

      // 2) Récupère meta zones
      let zonesMeta = {};
      let zonesKind = {}; // { KEY: 'seated'|'standing' }
      let publics = [];
      try {
        const zoneMatch = (flowKey === 'partner')
          ? { seasonCode: ev.seasonCode, venueSlug: ev.venueSlug, isActive: true, key: { $in: Array.from(allowedSet) } }
          : { seasonCode: ev.seasonCode, venueSlug: ev.venueSlug, access: 'PUBLIC', isActive: true };

        const zoneDocs = await Zone.find(
          zoneMatch,
          { key: 1, name: 1, type: 1, capacity: 1, quota: 1, _id: 0 }
        ).lean();

        // Noms de toutes les zones actives, pas seulement PUBLIC : le plan
        // montre aussi les autres, et leurs boutons doivent être nommés.
        zonesMeta = await loadZoneNames({ seasonCode: ev.seasonCode, venueSlug: ev.venueSlug });

        const seenKeys = new Set();
        publics = [];
        for (const z of (Array.isArray(zoneDocs) ? zoneDocs : [])) {
          const K = String(z.key || '').trim().toUpperCase();
          if (!K || seenKeys.has(K)) continue;
          seenKeys.add(K);
          publics.push({ ...z, key: K });
        }

        if (publics.length > 0) {
          const publicSet = new Set(publics.map(z => z.key));
          // Partner: don't shrink allowedSet; otherwise intersect with PUBLIC zones
          if (flowKey !== 'partner') {
            allowedSet = new Set([...allowedSet].filter(z => publicSet.has(String(z).trim().toUpperCase())));
          }
          zonesKind = publics.reduce((acc, z) => {
            const K = z.key || '';
            acc[K] = z.type || 'seated';
            return acc;
          }, {});
        }
      } catch {
        /* ignore filtre zones */
      }

      // 3) Marque les sièges sélectionnables (status available + zone autorisée)
      const seatsOut = (seatsBase || []).map(s => ({
        ...s,
        allowed:
          (String(s.status || '').toLowerCase() === 'available') &&
          allowedSet.has(String(s.zoneKey || '').trim().toUpperCase())
      }));

      let standingZones = [];
      const standingDocs = (publics || []).filter(z => {
        const key = String(z.key || '').trim().toUpperCase();
        return key && allowedSet.has(key) && String(z.type || '').toLowerCase() === 'standing';
      });
      if (standingDocs.length) {
        const zoneCapacity = new Map(standingDocs.map(z => {
          const key = String(z.key || '').trim().toUpperCase();
          const quota = Number(z.quota || 0);
          const capacity = Number(z.capacity || 0);
          const base = quota > 0 ? quota : capacity;
          return [key, base > 0 ? base : 0];
        }));

        const zoneSold = new Map();
        const eventOrders = await Order.find(
          {
            status: { $in: ['paid', 'tobepaid'] },
            $or: [
              { eventId: ev._id },
              { 'meta.eventId': String(ev._id) }
            ]
          },
          { lines: 1, parentOrderId: 1 }
        ).lean();

        let subscriptionOrders = [];
        const hasImportedSeason = eventOrders.some(o => o.parentOrderId);
        if (!hasImportedSeason) {
          // `phase` n'existe pas au schéma Order (strict: true) : strictQuery
          // le supprimait de la requête, qui ramenait alors TOUTES les
          // commandes de la saison — y compris celles des matchs précédents.
          // Une zone debout de 299 places s'affichait à 149 sur un match tout
          // neuf, amputée des ventes des rencontres passées.
          //
          // Le critère qui distingue réellement un abonnement est `origin.flow`
          // — et il inclut `renew` : un renouveleur ayant une place debout
          // l'occupe autant qu'un nouvel abonné. `eventId: null` écarte les
          // commandes rattachées à un match (même définition que
          // buildSeasonOrderMatch côté admin).
          subscriptionOrders = await Order.find(
            {
              seasonCode: ev.seasonCode,
              venueSlug: ev.venueSlug,
              // 'partner' compris : un abonnement souscrit par le canal
              // partenaire est un abonnement (subscription.js lui donne ce
              // flux). `eventId: null` écarte les commandes de MATCH
              // partenaire, qui portent le même flux.
              'origin.flow': { $in: ['subscription', 'renew', 'partner'] },
              eventId: null,
              status: { $in: ['paid', 'tobepaid'] }
            },
            { lines: 1 }
          ).lean();
        }

        for (const ord of eventOrders) {
          for (const line of ord?.lines || []) {
            const placement = resolveLinePlacement(line);
            if (placement.released) continue;
            const key = String(placement.zoneKey || '').trim().toUpperCase();
            if (!zoneCapacity.has(key)) continue;
            // Une place debout ne se reconnaît PAS à un seatId vide : les flux
            // d'abonnement lui donnent un identifiant virtuel (« DEBOUT-Z001 »).
            // Écarter toute ligne pourvue d'un seatId laissait donc les places
            // debout des abonnés hors du compte. isZoneUnit lit `unitType`
            // quand il est là, et retombe sur la forme de l'identifiant sinon.
            if (!isZoneUnit({ unitType: line?.unitType, seatId: placement?.seatId })) continue;
            const qtyRaw = Number(line?.qty ?? line?.quantity ?? 1);
            const qty = Number.isFinite(qtyRaw) && qtyRaw > 0 ? qtyRaw : 1;
            zoneSold.set(key, (zoneSold.get(key) || 0) + qty);
          }
        }

        for (const ord of subscriptionOrders) {
          for (const line of ord?.lines || []) {
            const key = String(line?.zoneKey || '').trim().toUpperCase();
            if (!zoneCapacity.has(key)) continue;
            if (!isZoneUnit(line)) continue;
            const qtyRaw = Number(line?.qty ?? line?.quantity ?? 1);
            const qty = Number.isFinite(qtyRaw) && qtyRaw > 0 ? qtyRaw : 1;
            zoneSold.set(key, (zoneSold.get(key) || 0) + qty);
          }
        }

        standingZones = standingDocs.map(doc => {
          const key = String(doc.key || '').toUpperCase();
          const label = doc.name || doc.key || key;
          const capacity = zoneCapacity.get(key) || 0;
          const sold = zoneSold.get(key) || 0;
          const remaining = capacity > 0 ? Math.max(0, capacity - sold) : 0;
          return { key, label, capacity, sold, remaining };
        });
      }

      res.json({
        ok: true,
        seasonCode: ev.seasonCode,
        venueSlug: ev.venueSlug,
        venueView: resolvedVenueView,
        event: {
          id: String(ev._id),
          slug: ev.slug,
          name: ev.name,
          startsAt: ev.startsAt,
          sale: ev.sale,
          venueView: resolvedVenueView,
          saleStatus
        },
        // Le front en a besoin pour refuser la place de trop AVANT le
        // paiement : un panier bâti puis rejeté au checkout fait perdre la
        // saisie des porteurs.
        // entitlementMax : places restantes au titre des droits du
        // bénéficiaire connecté. Champ distinct car 0 y veut dire « plus rien »,
        // alors que maxItems = 0 veut dire « pas de plafond ».
        limits: {
          maxItems: orderMaxItems(),
          ...(entitlementMax !== null ? { entitlementMax } : {})
        },
        entitlements,
        // Contrôles de panier du canal : le panier les vérifie avant paiement
        // (generic-view.js), le paiement les revérifie.
        cartRules: cartRulesFor(channelCtx),
        // Pré-remplit l'acheteur avec l'identité reçue à la connexion, et
        // l'affiche (identifiant) dans le panneau Contact.
        ...(session?.sub ? {
          payer: { firstName: session.firstName || '', lastName: session.lastName || '', email: session.email || '' },
          beneficiary: { identifier: String(session.sub), name: session.name || '' }
        } : {}),
        // `partner` : tarif propre au partenaire (le panier les présente en
        // tête et choisit le premier par défaut). Absent hors canal partenaire.
        // `icon` : celui du panier de droits qui couvre le tarif — préfixe
        // d'affichage (ex. ❤️), jamais écrit dans le libellé en base.
        tariffs: channelCtx?.kind === 'partner'
          ? tariffs.map(t => ({
              ...t,
              partner: matchesChannel(t.channels, channelCtx),
              icon: (ent && ruleForTariff(ent.rules, t.code, ent.ctx)?.icon) || null
            }))
          : tariffs,
        prices, scope,
        allowedZones: Array.from(allowedSet),
        allowedTariffsByZone,
        zonesMeta,
        zonesKind,
        seats: seatsOut,
        standingZones,
        presale: isPartnerPresaleAllowed(ev, channelCtx)
          ? { allowed: true, remaining: presaleRemaining ?? null, quota: presaleQuota }
          : { allowed: false },
        saleStatus,
        holdTtlSec: seatHoldTtlSec(1),
        channel: channelCtx?.kind === 'partner'
          ? `partner:${channelCtx.partnerSlug || ''}`
          : (channelCtx?.kind || 'public')
      });
    } catch (e) {
      res.status(404).json({ ok: false, error: e.message || 'Not found' });
    }
  });

  // GET /:eventId/seats — seat states only (lightweight polling)
  router.get('/:eventId/seats', async (req, res) => {
    try {
      const sessionToken = String(req.query.sessionToken || '').trim().slice(0, 64);
      const ev = await loadEvent(req.params.eventId);
      // Affichage : cache autorisé (voir SEAT_STATES_CACHE_MS).
      const seats = await computeSeatStates(ev, sessionToken, { cacheMs: SEAT_STATES_CACHE_MS });
      res.json({ ok: true, seats, ts: Date.now() });
    } catch (e) {
      res.status(404).json({ ok: false, error: e.message || 'Not found' });
    }
  });

  // POST /:eventId/hold — réserve temporaire de sièges (atomic hold-or-conflict)
  router.post('/:eventId/hold', async (req, res) => {
    try {
      const ev = await loadEvent(req.params.eventId);
      const sessionToken = String(req.body?.sessionToken || '').trim().slice(0, 64);
      if (!sessionToken) return res.status(400).json({ ok: false, error: 'sessionToken required' });

      const seatIds = (Array.isArray(req.body?.seatIds) ? req.body.seatIds : [])
        .map(s => String(s || '').trim()).filter(Boolean).slice(0, 30);
      if (!seatIds.length) return res.json({ ok: true, held: [], conflicts: [], holdTtlSec: seatHoldTtlSec(1) });

      // Le client renvoie TOUS les sièges du panier à chaque changement : ils
      // reçoivent donc tous la même échéance, calculée sur le panier entier.
      const ttlSec = seatHoldTtlSec(Number(req.body?.lineCount), seatIds.length);
      const now = new Date();
      const expiresAt = new Date(now.getTime() + ttlSec * 1000);
      const held = [];
      const conflicts = [];

      const results = await Promise.allSettled(seatIds.map(async (seatId) => {
        // 1) Renouvelle si c'est notre hold ou un hold expiré
        const updated = await SeatHold.findOneAndUpdate(
          {
            eventId: ev._id,
            seatId,
            $or: [
              { sessionToken },
              { expiresAt: { $lte: now } }
            ]
          },
          { $set: { sessionToken, expiresAt, seasonCode: ev.seasonCode, venueSlug: ev.venueSlug, reason: 'selection' } },
          { new: true }
        );
        if (updated) return { seatId, status: 'held' };

        // 2) Vérifie si un hold actif d'une autre session existe
        const activeHold = await SeatHold.findOne(
          { eventId: ev._id, seatId, expiresAt: { $gt: now } },
          { _id: 1 }
        ).lean();
        if (activeHold) return { seatId, status: 'conflict' };

        // 3) Aucun hold → crée (catch 11000 si index unique actif)
        try {
          await SeatHold.create({
            eventId: ev._id, seatId, sessionToken, expiresAt,
            seasonCode: ev.seasonCode, venueSlug: ev.venueSlug, reason: 'selection'
          });
          return { seatId, status: 'held' };
        } catch (err) {
          if (err.code === 11000) return { seatId, status: 'conflict' };
          throw err;
        }
      }));

      for (const r of results) {
        if (r.status === 'fulfilled') {
          if (r.value.status === 'held') held.push(r.value.seatId);
          else conflicts.push(r.value.seatId);
        }
      }

      const ok = conflicts.length === 0 && held.length > 0;
      res.json({ ok, held, conflicts, heldUntil: expiresAt.toISOString(), holdTtlSec: ttlSec });
    } catch (e) {
      res.status(500).json({ ok: false, error: e.message });
    }
  });

  // DELETE /:eventId/hold — libère les holds d'une session (seatIds précis ou tous)
  router.delete('/:eventId/hold', async (req, res) => {
    try {
      const ev = await loadEvent(req.params.eventId);
      const sessionToken = String(req.body?.sessionToken || '').trim().slice(0, 64);
      if (!sessionToken) return res.status(400).json({ ok: false, error: 'sessionToken required' });

      const seatIds = (Array.isArray(req.body?.seatIds) ? req.body.seatIds : [])
        .map(s => String(s || '').trim()).filter(Boolean);

      const filter = seatIds.length
        ? { eventId: ev._id, sessionToken, seatId: { $in: seatIds } }
        : { eventId: ev._id, sessionToken };

      await SeatHold.deleteMany(filter);
      res.json({ ok: true });
    } catch (e) {
      res.status(500).json({ ok: false, error: e.message });
    }
  });

  // POST /:eventId/checkout
  router.post('/:eventId/checkout', async (req, res) => {
    try {
      const channelCtx = channelResolver(req) || { kind: flowKey === 'partner' ? 'partner' : 'public' };
      const ev = await loadEvent(req.params.eventId);
      const isPartner = channelCtx.kind === 'partner';
      const remaining = await getPartnerPresaleRemaining(ev, channelCtx);
      assert(isPartner ? (remaining ?? 0) > 0 : isEventOnSale(ev), 'Vente fermée pour cet événement.');

      const ctxData = await prepareOrderContext(req, ev, channelCtx);
      const ruleBreak = cartRuleViolation(cartRulesFor(channelCtx), ctxData.lines);
      if (ruleBreak) return res.status(400).json({ ok: false, ...ruleBreak });
      const entRefusal = await entitlementRefusal(ev, channelCtx, ctxData.lines);
      if (entRefusal) return res.status(entRefusal.status).json(entRefusal.body);
      if (isPartner) {
        const qty = ctxData.lines.reduce((sum, ln) => sum + Number(ln.qty ?? ln.quantity ?? 1), 0);
        if ((remaining ?? 0) <= 0 || qty > (remaining ?? 0)) {
          return res.status(400).json({
            ok: false,
            error: 'partner_presale_quota_exceeded',
            remaining: remaining ?? 0,
            message: `Quota prévente atteint (restant: ${remaining ?? 0})`
          });
        }
      }
      const payerInfo = ctxData.payer;
      const scheduleValue = ctxData.schedule;
      // slug is stamped for every partner-channel order (not just split-payment
      // ones) so meta.partner.slug is reliable wherever it's queried: presale
      // quota tracking (getPartnerPresaleRemaining above), the admin partner
      // orders listing, and theme resolution (resolveThemeForOrder).
      const partnerMeta = (channelCtx?.kind === 'partner')
        ? {
            slug: channelCtx.partnerSlug || null,
            ...partnerHolderMeta(channelCtx),
            ...(ctxData.partnerTotals ? {
              displayTotalCents: ctxData.partnerTotals.displayTotal,
              partnerContributionCents: ctxData.partnerTotals.partnerContribution,
              partnerTotalCents: ctxData.partnerTotals.partnerTotal
            } : {})
          }
        : null;

      // Gel : un seul paiement en vol par onglet. Revenir en arrière et
      // relancer ne doit pas créer une seconde commande payable — c'est ce
      // qui faisait échouer le paiement du premier lien après encaissement.
      const freezeToken = String(req.query.sessionToken || req.body?.sessionToken || '').trim().slice(0, 64);
      if (freezeToken) {
        const freeze = await evaluateFreeze({
          sessionToken: freezeToken, eventId: ev._id, lines: ctxData.lines
        });
        if (freeze?.action === 'resume') {
          return res.json(resumePayload(freeze));
        }
        if (freeze?.action === 'blocked') {
          return res.status(409).json(blockedPayload(freeze));
        }
      }

      // Crée order "pending" + hold
      const now = new Date();
      const until = new Date(now.getTime() + HOLD_MIN * 60 * 1000);
      const uniqueGroupKey = `${groupKeyPrefix}-${ev.slug}-${new mongoose.Types.ObjectId().toString()}`;

      const baseOrigin = originBuilder(req);
      const resolvedOrigin = typeof originResolver === 'function'
        ? originResolver(req, baseOrigin, channelCtx) || baseOrigin
        : baseOrigin;

      const ord = await Order.create({
        eventId: ev._id,
        itemName: `${itemNamePrefix}_${ev.slug}`,
        phase: 'event',
        paymentProvider: PAYMENT_PROVIDER_ID,
        // Le jeton d'onglet est conservé ici : c'est la clé du gel.
        paymentProviderMeta: freezeToken ? { checkoutSessionToken: freezeToken } : {},

        createdAt: now,
        status: 'pending',
        groupKey: uniqueGroupKey,
        payer: payerInfo,
        lines: ctxData.lines,
        payerFirstName: payerInfo.firstName,
        payerLastName: payerInfo.lastName,
        payerEmail: payerInfo.email,
        totalCents: ctxData.totalCents,
        installment: scheduleValue,
        paymentSplit: scheduleValue,
        seasonCode: ev.seasonCode,
        venueSlug: ev.venueSlug,
        schedule: scheduleValue,
        meta: {
          eventId: String(ev._id),
          eventSlug: ev.slug,
          eventName: ev.name,
          eventStartsAt: ev.startsAt,
          provider: PAYMENT_PROVIDER_ID,
          ...(partnerMeta ? { partner: partnerMeta } : {})
        },

        origin: resolvedOrigin,
        mailTemplateKind,
        locale: req.locale,
        hold: { until }
      });

      const checkoutSessionToken = String(req.query.sessionToken || req.body?.sessionToken || '').trim().slice(0, 64);
      const holdSeatIds = ctxData.holdable.map(ln => String(ln.seatId));

      // Libère les SeatHolds pre-checkout de cette session pour les places
      // RETIRÉES du panier ; celles qui restent sont converties en hold de
      // commande juste après (les supprimer d'abord rouvrirait une fenêtre où
      // un autre acheteur pourrait les prendre).
      if (checkoutSessionToken) {
        SeatHold.deleteMany({
          eventId: ev._id,
          sessionToken: checkoutSessionToken,
          seatId: { $nin: holdSeatIds }
        }).catch(() => {});
      }

      // Verrou faisant autorité (voir claimEventSeatHolds).
      if (holdSeatIds.length) {
        const claim = await claimEventSeatHolds({
          ev, order: ord, seatIds: holdSeatIds, sessionToken: checkoutSessionToken, until
        });
        if (!claim.ok) {
          markOrderFailed(ord, FAILURE_REASONS.SEAT_HOLD_CONFLICT,
            { reason: 'seat_hold_conflict', seats: claim.conflicts });
          await ord.save();
          return res.status(409).json({ ok: false, error: 'seat_unavailable', seatIds: claim.conflicts });
        }
      }

      // Hold historique côté Seat, conservé pour les places dont l'état saison
      // le permet (best-effort : il ne couvre pas les places rendues).
      if (ctxData.holdable.length) {
        await Promise.all(ctxData.holdable.map(ln =>
          Seat.updateOne(
            { seasonCode: ev.seasonCode, venueSlug: ev.venueSlug, seatId: ln.seatId, status: { $ne: 'booked' } },
            { $set: { status: 'busy', 'meta.hold': { orderId: String(ord._id), until } } }
          )
        ));
      }

      // Intent paiement
      //
      // La commande existe déjà et tient ses places : l'intent ne peut pas
      // être créé avant elle, puisque son `returnUrl` et son `metadata`
      // portent l'identifiant de commande — c'est par là que le webhook et la
      // page de retour la retrouvent. L'ordre est donc imposé, et ce qui
      // manquait n'était pas un autre ordre mais le DÉFAIRE.
      //
      // Sans lui, un appel au prestataire qui échoue laissait une commande
      // « mort-née » : `pending`, sans intent, donc impayable, mais tenant ses
      // sièges jusqu'à l'expiration du verrou, et balayée beaucoup plus tard
      // par la sentinelle. C'est le cas dominant du match du 03/10/2026—
      // 374 des 430 commandes annulées n'ont jamais obtenu d'intent, et les
      // acheteurs ont recommencé jusqu'à 19 fois, trouvant à chaque tour les
      // places bloquées par les cadavres du tour précédent.
      const rollbackStillbornOrder = async (cause) => {
        markOrderFailed(ord, FAILURE_REASONS.PROVIDER_UNAVAILABLE, {
          providerError: String(cause || '').slice(0, 500),
          stillbornAt: new Date()
        });
        // `failed` et non `canceled` : rien n'a été encaissé, et la nuance
        // sépare la panne du prestataire de l'abandon d'un acheteur dans les
        // relevés. Les deux sortent du calcul d'occupation et de la fenêtre
        // de gel (findLiveCheckout ne regarde que pending/tobepaid), donc
        // l'acheteur peut relancer immédiatement.
        await ord.save().catch(() => { /* la libération des places primera */ });

        // Rendre les places TOUT DE SUITE, sans attendre le TTL : c'est ce qui
        // rendait les nouvelles tentatives stériles.
        await releaseOrderSeatHolds(ord);
      };

      let intent = null;
      try {
        const urls = buildReturnUrls(ord);
        intent = await createCheckoutIntent({
          order: ord,
          returnUrl: urls.returnUrl,
          backUrl: urls.backUrl,
          errorUrl: urls.errorUrl
        });
      } catch (err) {
        console.error(`[${flowKey}/checkout] provider intent failed:`, err?.message || err);
        await rollbackStillbornOrder(err?.message || err);
        // Le prestataire a répondu mais refuse les données (ex. HelloAsso :
        // « Le champ nom est invalide ») : l'acheteur peut corriger, ce n'est
        // pas une panne.
        if (isProviderRejection(err)) {
          return res.status(400).json({
            ok: false,
            error: 'payment_rejected',
            reasons: err.providerMessages || [],
            retryable: false
          });
        }
        return res.status(503).json({
          ok: false,
          error: 'provider_unavailable',
          retryable: true
        });
      }

      const checkoutId = String(
        intent?.id || intent?.checkoutReference || intent?.raw?.checkout_reference || ''
      );
      if (!checkoutId) {
        // Une réponse sans identifiant n'est pas un succès : elle produisait
        // exactement la même commande impayable, mais en répondant `ok` — le
        // navigateur ouvrait alors une page de paiement vide.
        console.error(`[${flowKey}/checkout] provider returned no checkout id`);
        await rollbackStillbornOrder('provider returned no checkout id');
        return res.status(502).json({
          ok: false,
          error: 'provider_unavailable',
          retryable: true
        });
      }

      ord.paymentProvider = PAYMENT_PROVIDER_ID;
      ord.paymentProviderMeta = {
        ...(ord.paymentProviderMeta || {}),
        name: PAYMENT_PROVIDER_ID,
        checkoutIntentId: checkoutId,
        checkoutReference: intent.checkoutReference || intent.raw?.checkout_reference || checkoutId,
        providerRedirectUrl: intent.redirectUrl || intent.url || null,
        providerOrderId:
          intent.providerOrderId ||
          intent.raw?.order?.id ||
          intent.raw?.orderId ||
          intent.raw?.transaction_code ||
          intent.raw?.transaction_id ||
          intent.raw?.id ||
          null
      };
      try {
        await ord.save();
      } catch (err) {
        // L'intent existe chez le prestataire mais nous n'avons pas pu le
        // retenir : la commande serait payable sans que nous sachions la
        // retrouver. On la défait comme une panne.
        console.error(`[${flowKey}/checkout] intent save failed:`, err?.message || err);
        await rollbackStillbornOrder(`intent save failed: ${err?.message || err}`);
        return res.status(503).json({
          ok: false,
          error: 'provider_unavailable',
          retryable: true
        });
      }

      const redirectUrl = buildPayStartUrl(ord._id);
      res.json({
        ok: true,
        orderId:     String(ord._id),
        redirectUrl,                                              // /pay/start (legacy fallback)
        providerUrl: intent.redirectUrl || intent.url || null,   // direct provider URL (SumUp hosted checkout)
        statusUrl:   buildPayStatusUrl(ord._id),                 // polling endpoint
        returnUrl:   buildPayReturnUrl(ord._id, checkoutId),     // final confirmation page
        checkout:    intent
      });
    } catch (e) {
      // Un refus de plafond porte un corps structuré : le front doit pouvoir le
      // distinguer d'une erreur de panier quelconque.
      if (e?.refusal) return res.status(400).json({ ok: false, ...e.refusal });
      console.error(`[${flowKey}/checkout] error:`, e?.message || e);
      res.status(400).json({ ok: false, error: e.message || 'Checkout error' });
    }
  });

  router.post('/:eventId/reserve', async (req, res) => {
    const channelCtx = channelResolver(req) || { kind: flowKey === 'partner' ? 'partner' : 'public' };
    const invoiceOpts = resolveInvoiceOptions(req, channelCtx);
    if (!invoiceOpts?.enabled) {
      return res.status(404).json({ ok: false, error: 'reservation_unavailable' });
    }

      try {
        const ev = await loadEvent(req.params.eventId);
        const isPartner = channelCtx.kind === 'partner';
        const remaining = await getPartnerPresaleRemaining(ev, channelCtx);
        assert(isPartner ? (remaining ?? 0) > 0 : isEventOnSale(ev), 'Vente fermée pour cet événement.');

        const ctxData = await prepareOrderContext(req, ev, channelCtx);
        const ruleBreak = cartRuleViolation(cartRulesFor(channelCtx), ctxData.lines);
        if (ruleBreak) return res.status(400).json({ ok: false, ...ruleBreak });
        const entRefusal = await entitlementRefusal(ev, channelCtx, ctxData.lines);
        if (entRefusal) return res.status(entRefusal.status).json(entRefusal.body);
        if (isPartner) {
          const qty = ctxData.lines.reduce((sum, ln) => sum + Number(ln.qty ?? ln.quantity ?? 1), 0);
          if ((remaining ?? 0) <= 0 || qty > (remaining ?? 0)) {
            return res.status(400).json({
              ok: false,
              error: 'partner_presale_quota_exceeded',
              remaining: remaining ?? 0,
              message: `Quota prévente atteint (restant: ${remaining ?? 0})`
            });
          }
        }
        const now = new Date();
        const until = new Date(now.getTime() + HOLD_MIN * 60 * 1000);
        const uniqueGroupKey = `${groupKeyPrefix}-${ev.slug}-INV-${new mongoose.Types.ObjectId().toString()}`;

        const baseOrigin = originBuilder(req);
        const resolvedOrigin = typeof originResolver === 'function'
          ? originResolver(req, baseOrigin, channelCtx) || baseOrigin
          : baseOrigin;
        const partnerMeta = (channelCtx?.kind === 'partner')
          ? {
              slug: channelCtx.partnerSlug || null,
            ...partnerHolderMeta(channelCtx),
              ...(ctxData.partnerTotals ? {
                displayTotalCents: ctxData.partnerTotals.displayTotal,
                partnerContributionCents: ctxData.partnerTotals.partnerContribution,
                partnerTotalCents: ctxData.partnerTotals.partnerTotal
              } : {})
            }
          : null;

        const ord = await Order.create({
          eventId: ev._id,
          itemName: `${itemNamePrefix}_${ev.slug}`,
          phase: 'event',
          paymentProvider: invoiceOpts.paymentProvider || 'invoice',
          paymentProviderMeta: {
            mode: 'invoice',
            ...(invoiceOpts.paymentProviderMeta || {}),
            channel: channelCtx?.kind || null,
            partnerSlug: channelCtx?.partnerSlug || null
          },
          createdAt: now,
          status: invoiceOpts.status || 'pending_invoice',
          groupKey: uniqueGroupKey,
          payer: ctxData.payer,
          lines: ctxData.lines,
          payerFirstName: ctxData.payer.firstName,
          payerLastName: ctxData.payer.lastName,
          payerEmail: ctxData.payer.email,
          totalCents: ctxData.totalCents,
          installment: ctxData.schedule,
          paymentSplit: ctxData.schedule,
          seasonCode: ev.seasonCode,
          venueSlug: ev.venueSlug,
          schedule: ctxData.schedule,
          meta: {
            eventId: String(ev._id),
            eventSlug: ev.slug,
            eventName: ev.name,
            eventStartsAt: ev.startsAt,
            provider: invoiceOpts.paymentProvider || 'invoice',
            invoiceMode: invoiceOpts.invoiceMode || 'deferred',
            partnerSlug: channelCtx?.partnerSlug || null,
            ...(partnerMeta ? { partner: partnerMeta } : {})
          },
          origin: resolvedOrigin,
          mailTemplateKind: invoiceOpts.mailTemplateKind || mailTemplateKind,
          locale: req.locale,
          hold: { until }
        });

        if (ctxData.holdable.length) {
          const reserveSessionToken = String(req.query.sessionToken || req.body?.sessionToken || '').trim().slice(0, 64);
          const claim = await claimEventSeatHolds({
            ev, order: ord,
            seatIds: ctxData.holdable.map(ln => String(ln.seatId)),
            sessionToken: reserveSessionToken,
            until
          });
          if (!claim.ok) {
            markOrderFailed(ord, FAILURE_REASONS.SEAT_HOLD_CONFLICT,
              { reason: 'seat_hold_conflict', seats: claim.conflicts });
            await ord.save();
            return res.status(409).json({ ok: false, error: 'seat_unavailable', seatIds: claim.conflicts });
          }

          await Promise.all(ctxData.holdable.map(ln =>
            Seat.updateOne(
              { seasonCode: ev.seasonCode, venueSlug: ev.venueSlug, seatId: ln.seatId, status: { $ne: 'booked' } },
              { $set: { status: 'busy', 'meta.hold': { orderId: String(ord._id), until } } }
            )
          ));
        }

        if (invoiceOpts.autoFinalize) {
          const finalizeResult = await finalizePaidIfNoConflict(ord);
          if (!finalizeResult.ok) {
            return res.status(409).json({ ok: false, error: 'seat_conflict', details: finalizeResult.conflicts });
          }
          if (invoiceOpts.sendTickets !== false) {
            try {
              await sendOrderAttestationIfNeeded(ord, { force: true, source: 'partner-reserve' });
            } catch (err) {
              console.warn('[partner/reserve] attestation send failed:', err.message);
            }
          }
        }

        res.json({ ok: true, orderId: String(ord._id), status: ord.status });
      } catch (e) {
        if (e?.refusal) return res.status(400).json({ ok: false, ...e.refusal });
        console.error(`[${flowKey}/reserve] error:`, e?.message || e);
        res.status(400).json({ ok: false, error: e.message || 'Reservation error' });
      }
  });

  return router;
}

export default createEventFlowRouter;
