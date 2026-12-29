// sync.js
// Synchronisation avec Supabase : compte arbitre, envoi/réception des matchs,
// partage public (version sans noms) et diffusion en direct vers les parents.
//
// Principe "hors ligne d'abord" : tout est enregistré sur le téléphone d'abord.
// Les matchs modifiés sont marqués "à envoyer" et partent dès que le réseau est là.

import * as M from './model.js';
import { SUPABASE_URL, SUPABASE_KEY } from './config.js';

const DIRTY_KEY = 'hmmt.dirty.v1';
const DELETED_KEY = 'hmmt.deleted.v1';
const SHARE_TTL_MS = 24 * 3600 * 1000; // le lien expire 24 h après la dernière activité

const sb = window.supabase?.createClient
  ? window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY, {
      auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
    })
  : null;

export const state = {
  available: !!sb,
  user: null,
  online: navigator.onLine,
  syncing: false,
  lastError: null,
  viewers: 0,
  liveToken: null,
  liveJoined: false,
};

let hooks = { getMatches: () => [], setMatches: () => {}, persist: () => {}, getPcEnd: () => null, getCountdown: () => true, onRemoteChange: () => {} };
const listeners = new Set();
const dirty = new Set(loadIds(DIRTY_KEY));
const deleted = new Set(loadIds(DELETED_KEY));
let pushTimer = null;
let pushing = false;
let live = null;
// Direct demandé par l'écran du match (15/12/2026) : si le compte n'est pas encore reconnecté au chargement
// de la page, le direct s'ouvre dès que la reconnexion est faite (avant : jamais, le tableau ne suivait qu'après 30 s).
let wantedLive = null;

// MARK: - Utilitaires

function loadIds(key) {
  try { return JSON.parse(localStorage.getItem(key)) || []; } catch { return []; }
}
function saveIds() {
  try {
    localStorage.setItem(DIRTY_KEY, JSON.stringify([...dirty]));
    localStorage.setItem(DELETED_KEY, JSON.stringify([...deleted]));
  } catch { /* stockage plein : pas bloquant */ }
}
function emit() { listeners.forEach((fn) => { try { fn(state); } catch (e) { console.error(e); } }); }
export function onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); }
export function pendingCount() { return dirty.size + deleted.size; }

export function appBaseUrl() {
  return location.origin + location.pathname.replace(/[^/]*$/, '');
}
export function shareUrl(token) {
  return `${appBaseUrl()}suivi.html?t=${encodeURIComponent(token)}`;
}
export function clubUrl() {
  return `${appBaseUrl()}direct.html`;
}
export function boardUrl(token) {
  return `${appBaseUrl()}tableau.html?t=${encodeURIComponent(token)}`;
}

function frenchError(err) {
  const msg = (err && (err.message || err.error_description)) || String(err);
  if (/Invalid login credentials/i.test(msg)) return 'E-mail ou mot de passe incorrect.';
  if (/Email not confirmed/i.test(msg)) return "Confirme d'abord ton adresse avec le lien reçu par e-mail.";
  if (/User already registered/i.test(msg)) return 'Un compte existe déjà avec cet e-mail. Connecte-toi.';
  if (/Password should be at least/i.test(msg)) return 'Le mot de passe doit contenir au moins 8 caractères.';
  if (/rate limit/i.test(msg)) return 'Trop de tentatives. Réessaie dans quelques minutes.';
  if (/should be different/i.test(msg)) return "Choisis un mot de passe différent de l'actuel.";
  if (/reauthenticat/i.test(msg)) return 'Pour des raisons de sécurité, déconnecte-toi puis reconnecte-toi avant de changer ton mot de passe.';
  if (/code du club/i.test(msg)) return 'Code du club incorrect. Demande-le à hockeymatchapp@icloud.com.';
  if (/Signups not allowed/i.test(msg)) return 'Les inscriptions sont fermées. Demande un compte à hockeymatchapp@icloud.com.';
  if (/Failed to fetch|NetworkError|Load failed/i.test(msg)) return 'Pas de connexion internet.';
  return msg;
}

// MARK: - Initialisation

export async function init(h) {
  hooks = { ...hooks, ...h };
  window.addEventListener('online', () => { state.online = true; emit(); schedulePush(0); reopenLive(); });
  window.addEventListener('offline', () => { state.online = false; emit(); });
  if (!sb) { emit(); return; }

  sb.auth.onAuthStateChange((event, session) => {
    const wasUser = state.user?.id;
    state.user = session?.user ?? null;
    emit();
    // Pas d'appel Supabase directement dans ce callback (recommandation Supabase) : on décale.
    if (state.user && state.user.id !== wasUser) setTimeout(() => { fullSync(); resumeLive(); }, 0);
    if (!state.user) closeLive(true); // on garde la demande : le direct reviendra après reconnexion
  });

  const { data } = await sb.auth.getSession();
  state.user = data.session?.user ?? null;
  emit();
  if (state.user) { fullSync(); resumeLive(); }
}

// MARK: - Compte

export async function signIn(email, password) {
  if (!sb) throw new Error('Synchronisation indisponible');
  const { error } = await sb.auth.signInWithPassword({ email: email.trim(), password });
  if (error) throw new Error(frenchError(error));
}

/// Retourne true si un e-mail de confirmation a été envoyé (compte pas encore actif).
/// Le code du club est vérifié par Supabase (crochet « Before User Created ») : sans le bon code, pas de compte.
export async function signUp(email, password, clubCode, displayName = '', inviteCode = '') {
  if (!sb) throw new Error('Synchronisation indisponible');
  const { data, error } = await sb.auth.signUp({
    email: email.trim(),
    password,
    options: { emailRedirectTo: appBaseUrl(), data: { club_code: (clubCode || '').trim(), display_name: (displayName || '').trim().slice(0, 40), ...(inviteCode ? { invite_code: inviteCode } : {}) } },
  });
  if (error) throw new Error(frenchError(error));
  return !data.session;
}

/// Supprime le compte et tout ce qu'il contient en ligne (matchs et partages, effacés en cascade).
/// Les matchs de ce téléphone restent sur ce téléphone.
export async function deleteAccount() {
  if (!sb || !state.user) throw new Error('Pas connecté');
  if (!navigator.onLine) throw new Error('Pas de connexion internet.');
  closeLive();
  const { error } = await sb.rpc('delete_my_account');
  if (error) throw new Error(frenchError(error));
  dirty.clear();
  deleted.clear();
  saveIds();
  try { await sb.auth.signOut({ scope: 'local' }); } catch { /* compte déjà effacé */ }
  state.user = null;
  emit();
}

/// Change le mot de passe de l'arbitre connecté (pas d'e-mail : il est déjà connecté).
export async function changePassword(password) {
  if (!sb || !state.user) throw new Error('Pas connecté');
  if (!navigator.onLine) throw new Error('Pas de connexion internet.');
  const { error } = await sb.auth.updateUser({ password });
  if (error) throw new Error(frenchError(error));
}

export async function signOut() {
  if (!sb) return;
  closeLive();
  await sb.auth.signOut();
}

// MARK: - Matchs

/// À appeler après chaque modification d'un match (déjà sauvegardé localement).
export function matchChanged(m, { dataChanged = true } = {}) {
  if (dataChanged) {
    dirty.add(m.id);
    saveIds();
  }
  if (m.share && live?.token === m.share.token) broadcast(m);
  if (dataChanged && isDuo(m)) duoBroadcast(m);
  schedulePush(dataChanged ? 800 : 300);
  emit();
}

export function matchDeleted(id) {
  dirty.delete(id);
  deleted.add(id);
  saveIds();
  schedulePush(0);
  emit();
}

function schedulePush(delay) {
  clearTimeout(pushTimer);
  pushTimer = setTimeout(push, delay);
}

export async function push() {
  if (!sb || !state.user || !navigator.onLine) return;
  if (pushing) { schedulePush(1000); return; }
  pushing = true;
  state.syncing = true;
  emit();
  try {
    const matches = hooks.getMatches();
    const ids = [...dirty];
    // Un match de plus de 12 mois n'est plus envoyé (il est effacé en ligne par la tâche de nuit)
    const all = ids.map((id) => matches.find((m) => m.id === id)).filter((m) => m && !M.isExpired(m));
    // Étape 3 : les matchs prévus du club partent par le chemin « à deux » (fusion, jamais d'écrasement)
    for (const m of all.filter(isDuo)) await duoPush(m.id);
    // Arbitre invité sans compte : ses autres matchs restent sur son téléphone (il ne peut pas en mettre en ligne)
    const toSend = isAnon() ? [] : all.filter((m) => !isDuo(m));
    if (isAnon()) all.filter((m) => !isDuo(m)).forEach((m) => dirty.delete(m.id));
    const sentVersion = new Map(toSend.map((m) => [m.id, m.updatedAt || 0]));

    if (toSend.length) {
      // Les noms des joueurs restent sur le téléphone : la copie en ligne n'a que les numéros et les rôles
      const rows = toSend.map((m) => ({ id: m.id, data: M.withoutNames(m), deleted: false, updated_at: new Date().toISOString() }));
      const { error } = await sb.from('matches').upsert(rows);
      if (error) throw error;
    }

    for (const m of toSend) {
      if (m.share?.token) await pushShare(m);
    }

    const delIds = [...deleted].filter((id) => !guestIds.has(id));
    for (const id of [...deleted].filter((id) => guestIds.has(id))) {
      await sb.rpc('hmm_duo_quitter', { p_match: id }); // match d'un autre : on le quitte, il reste chez lui
      deleted.delete(id); guestIds.delete(id); saveGuests();
    }
    if (delIds.length) {
      const rows = delIds.map((id) => ({ id, data: {}, deleted: true, updated_at: new Date().toISOString() }));
      const { error } = await sb.from('matches').upsert(rows);
      if (error) throw error;
      const { error: e2 } = await sb.from('shares').update({ enabled: false, snapshot: null }).in('match_id', delIds);
      if (e2) throw e2;
    }

    // On ne retire que ce qui a été envoyé (une modification arrivée pendant l'envoi reste en file)
    ids.forEach((id) => {
      const m = hooks.getMatches().find((x) => x.id === id);
      if (m && isDuo(m)) { if (duoSent.get(id) === (m.updatedAt || 0)) dirty.delete(id); return; }
      if (!m || M.isExpired(m) || (m.updatedAt || 0) === sentVersion.get(id)) dirty.delete(id);
    });
    delIds.forEach((id) => deleted.delete(id));
    saveIds();
    state.lastError = null;
  } catch (err) {
    state.lastError = frenchError(err);
    console.warn('Synchro', err);
    schedulePush(15000);
  } finally {
    pushing = false;
    state.syncing = false;
    emit();
  }
}

async function pushShare(m) {
  // Partage arrêté : la copie pour les parents est vidée tout de suite (le lien n'affiche plus rien)
  const snapshot = m.share.enabled
    ? M.publicSnapshot(m, { pcEnd: hooks.getPcEnd(m.id), countdown: hooks.getCountdown() })
    : null;
  const row = {
    token: m.share.token,
    match_id: m.id,
    enabled: !!m.share.enabled,
    snapshot,
    expires_at: new Date(Date.now() + SHARE_TTL_MS).toISOString(),
    updated_at: new Date().toISOString(),
  };
  // Page « En direct » du club : oui par défaut pour tout le monde (21/12/2026) ; seul un « non » explicite le retire
  row.club_page = m.share.clubPage !== false;
  const { error } = await sb.from('shares').upsert(row);
  if (error) throw error;
}

/// Écran Administration (21/12/2026) : le compte connecté est-il administrateur ? (false en cas de doute)
export async function isAdmin() {
  if (!sb || !state.user || !navigator.onLine) return false;
  try { const { data, error } = await sb.rpc('hmm_is_admin'); return !error && data === true; } catch { return false; }
}
/// Matchs de tous les arbitres (refusé par le serveur si le compte n'est pas administrateur)
export async function adminMatches() {
  if (!sb || !state.user) throw new Error('Pas connecté');
  const { data, error } = await sb.rpc('hmm_admin_matches');
  if (error) throw new Error(error.message || 'Accès refusé');
  return data || [];
}

/// Corrections de l'administrateur (stats seulement, ne modifient jamais les matchs des arbitres)
export async function adminFixes() {
  if (!sb || !state.user) throw new Error('Pas connecté');
  const { data, error } = await sb.rpc('hmm_admin_fixes_list');
  if (error) throw new Error(error.message || 'Accès refusé');
  return data || [];
}
export async function adminFixAdd(kind, matchId, data) {
  if (!sb || !state.user) throw new Error('Pas connecté');
  const { data: row, error } = await sb.rpc('hmm_admin_fix_add', { p_kind: kind, p_match_id: matchId, p_data: data });
  if (error) throw new Error(error.message || 'Correction refusée');
  return row;
}
export async function adminFixDelete(id) {
  if (!sb || !state.user) throw new Error('Pas connecté');
  const { error } = await sb.rpc('hmm_admin_fix_delete', { p_id: id });
  if (error) throw new Error(error.message || 'Annulation refusée');
}

/// Récupère les matchs du compte et les fusionne avec ceux du téléphone.
export async function pull() {
  if (!sb || !state.user || !navigator.onLine) return;
  const { data, error } = await sb.from('matches').select('id, data, deleted, rev');
  if (error) throw error;
  await duoPull();

  const list = [...hooks.getMatches()];
  const remoteIds = new Set();
  let changed = false;

  for (const row of data) {
    remoteIds.add(row.id);
    if (deleted.has(row.id)) continue;
    const i = list.findIndex((m) => m.id === row.id);
    if (row.deleted) {
      if (i >= 0 && !dirty.has(row.id)) { list.splice(i, 1); changed = true; }
      continue;
    }
    if (M.isExpired(row.data)) continue; // plus de 12 mois : pas récupéré
    if (row.data?.info?.planKey) { duoRev.set(row.id, row.rev); if (applyRemote(row.id, row.data, { silent: true })) changed = true; continue; }
    if (i < 0) { list.push(row.data); changed = true; }
    else if (!dirty.has(row.id) && (row.data.updatedAt || 0) > (list[i].updatedAt || 0)) {
      list[i] = M.restoreNames(row.data, list[i]); // la version en ligne n'a pas les noms
      changed = true;
    }
  }

  // Matchs créés sur ce téléphone et jamais envoyés (sauf ceux de plus de 12 mois)
  for (const m of list) if (!remoteIds.has(m.id) && !M.isExpired(m)) dirty.add(m.id);
  saveIds();

  if (changed) {
    hooks.setMatches(list);
    hooks.persist();
    hooks.onRemoteChange();
  }
}

export async function fullSync() {
  try {
    state.syncing = true;
    emit();
    await pull();
    await push();
    state.lastError = null;
  } catch (err) {
    state.lastError = frenchError(err);
  } finally {
    state.syncing = false;
    emit();
  }
}

// MARK: - Direct (Realtime) : diffusion vers les parents + nombre de spectateurs

export function openLive(token) {
  if (!token) return;
  wantedLive = token;
  if (!sb || !state.user) return; // reconnexion pas encore faite : resumeLive() s'en chargera
  if (live?.token === token) return;
  closeLive(true);
  const channel = sb.channel('share-' + token, { config: { broadcast: { self: false }, presence: { key: 'arbitre' } } });
  live = { token, channel, joined: false };
  state.liveToken = token;

  channel.on('presence', { event: 'sync' }, () => {
    const st = channel.presenceState();
    state.viewers = Object.entries(st)
      .filter(([key]) => key !== 'arbitre')
      .reduce((n, [, metas]) => n + metas.length, 0);
    emit();
  });

  channel.subscribe((status) => {
    if (!live || live.channel !== channel) return;
    live.joined = status === 'SUBSCRIBED';
    state.liveJoined = live.joined;
    emit();
    if (live.joined) {
      const m = hooks.getMatches().find((x) => x.share?.token === token);
      if (m) broadcast(m);
    }
  });
}

/// Ouvre le direct demandé si le compte vient d'être reconnecté.
function resumeLive() {
  if (wantedLive && state.user && !live) openLive(wantedLive);
}

/// keepWanted : fermeture technique (réseau, compte) ; le direct reprendra tout seul.
export function closeLive(keepWanted = false) {
  if (!keepWanted) wantedLive = null;
  if (live) {
    try { sb.removeChannel(live.channel); } catch { /* déjà fermé */ }
  }
  live = null;
  state.liveToken = null;
  state.liveJoined = false;
  state.viewers = 0;
  emit();
}

function reopenLive() {
  if (live && !live.joined) {
    const token = live.token;
    closeLive(true);
    openLive(token);
  }
}

function broadcast(m) {
  if (!live || !live.joined) return;
  const snapshot = M.publicSnapshot(m, { pcEnd: hooks.getPcEnd(m.id), countdown: hooks.getCountdown() });
  Promise.resolve(live.channel.send({ type: 'broadcast', event: m.share.enabled ? 'snap' : 'stop', payload: snapshot }))
    .catch(() => {});
}


// MARK: - Clubs (étape 1, 27/12/2026, appli de test)
async function rpc(fn, args) {
  if (!sb) throw new Error('Synchronisation indisponible');
  const { data, error } = await sb.rpc(fn, args);
  if (error) throw new Error(error.message || 'Erreur');
  return data;
}
export const clubOfCode = async (code) => (await rpc('hmm_club_du_code', { p_code: code }))?.[0] || null;
export const myClubs = () => rpc('hmm_mes_clubs');
export const myName = () => rpc('hmm_mon_nom');
export const setMyName = (name) => rpc('hmm_changer_nom', { p_name: name });
export const joinClub = (code) => rpc('hmm_rejoindre_club', { p_code: code });
export const leaveClub = (id) => rpc('hmm_quitter_club', { p_club: id });
export const club = (id) => rpc('hmm_club', { p_club: id });
export const clubSetCode = (id, code) => rpc('hmm_club_changer_code', { p_club: id, p_code: code });
export const clubSetRole = (id, user, role) => rpc('hmm_club_role', { p_club: id, p_user: user, p_role: role });
export const clubRemove = (id, user) => rpc('hmm_club_retirer', { p_club: id, p_user: user });
export const allClubs = () => rpc('hmm_tous_clubs');
export const createClub = (name, hb, code, adminEmail) => rpc('hmm_creer_club', { p_name: name, p_hb_name: hb, p_code: code, p_admin_email: adminEmail });

// Étape 2 : matchs prévus du club et invitation d'un arbitre extérieur (27/12/2026)
export const plannedUmpires = (club) => rpc('hmm_prevus_arbitres', { p_club: club });
export const claimPlanned = (club, key) => rpc('hmm_prendre', { p_club: club, p_key: key });
export const releasePlanned = (club, key) => rpc('hmm_lacher', { p_club: club, p_key: key });
export const removeFromPlanned = (club, key, user) => rpc('hmm_retirer_place', { p_club: club, p_key: key, p_user: user });
export const invite = (club, key, label, date, match = null) => rpc('hmm_inviter', { p_club: club, p_key: key, p_label: label, p_date: date, ...(match ? { p_match: match } : {}) });
export const inviteOff = (code) => rpc('hmm_invitation_desactiver', { p_code: code });
export const inviteInfo = (code) => rpc('hmm_invitation', { p_code: code });
export const inviteAccept = (code) => rpc('hmm_invitation_accepter', { p_code: code });

// MARK: - Arbitrage à deux (étape 3, 27/12/2026)
// Un match prévu du club (info.planKey) peut être tenu par deux arbitres. Chaque téléphone garde sa copie ;
// les changements partent en direct (canal Realtime « duo-<match> ») et en ligne (version numérotée, jamais écrasée).
const DUO_BASE = 'hmmt.duobase.';
const GUEST_KEY = 'hmmt.duoguest.v1';
const duoRev = new Map();
const duoSent = new Map();
const guestIds = new Set(loadIds(GUEST_KEY));
let srvOffset = 0;
let offsetAt = 0;
export const duo = { matchId: null, channel: null, joined: false, partners: [], names: {}, online: new Set(), log: [] };
// Journal court pour le diagnostic (appli de test)
function dlog(msg) { duo.log.unshift(new Date().toLocaleTimeString('fr-BE') + ' ' + msg); duo.log.length = Math.min(duo.log.length, 12); }
export const duoInfo = () => ({ rev: Object.fromEntries(duoRev), offset: Math.round(srvOffset), guests: [...guestIds] });
function saveGuests() { try { localStorage.setItem(GUEST_KEY, JSON.stringify([...guestIds])); } catch { /* rien */ } }

export const isDuo = (m) => !!(m?.info?.planKey && sb && state.user);
export const isGuestMatch = (id) => guestIds.has(id);
export const duoName = (id) => duo.names[id] || null;

async function syncOffset(force = false) {
  if (!force && Date.now() - offsetAt < 10 * 60 * 1000) return;
  try {
    const t0 = Date.now();
    const { data } = await sb.rpc('hmm_now');
    const t1 = Date.now();
    if (data) { srvOffset = Number(data) - (t0 + t1) / 2; offsetAt = t1; }
  } catch { /* on garde l'ancien décalage */ }
}
function baseOf(id) { try { return JSON.parse(localStorage.getItem(DUO_BASE + id)) || null; } catch { return null; } }
function setBase(id, d) { try { localStorage.setItem(DUO_BASE + id, JSON.stringify(d)); } catch { /* rien */ } }

/// Fusionne une version reçue (format en ligne) dans la copie du téléphone. Retourne true si quelque chose a changé.
function applyRemote(id, wire, { silent = false, guest = null } = {}) {
  if (!wire || !wire.teamA) return false;
  const remote = M.fromWire(wire, srvOffset);
  const list = hooks.getMatches();
  const i = list.findIndex((m) => m.id === id);
  if (guest === true) { guestIds.add(id); saveGuests(); }
  if (i < 0) {
    list.push({ ...remote, id });
    hooks.setMatches(list);
    setBase(id, remote);
    return true;
  }
  const local = list[i];
  const merged = M.restoreNames(M.mergeDuo(M.withoutNames(local), remote, baseOf(id)), local);
  setBase(id, remote);
  if (JSON.stringify(merged) === JSON.stringify(local)) return false;
  if (!silent) noticeChanges(local, merged);
  list[i] = merged;
  hooks.setMatches(list);
  // Notre version contient encore des choses que l'autre n'a pas : elle repartira
  if (JSON.stringify(M.toWire(merged, 0)) !== JSON.stringify(M.toWire(remote, 0))) { dirty.add(id); saveIds(); schedulePush(400); }
  return true;
}

/// Message court quand l'autre arbitre touche au chrono ou saisit un but.
function noticeChanges(before, after) {
  const who = (id) => duo.names[id] || 'l\'autre arbitre';
  if (M.clockSig(before) !== M.clockSig(after) && after.clockBy && after.clockBy !== state.user?.id) {
    let msg = 'Chrono ajusté';
    if (after.clockPeriodIndex > before.clockPeriodIndex) msg = `${M.periodLabel(after)} lancée`;
    else if (after.clockIsRunning && !before.clockIsRunning) msg = 'Chrono lancé';
    else if (!after.clockIsRunning && before.clockIsRunning) msg = 'Chrono arrêté';
    hooks.onDuoNotice?.(`${msg} par ${who(after.clockBy)}`);
    return;
  }
  const known = new Set((before.events || []).map((e) => e.id));
  const fresh = (after.events || []).filter((e) => !known.has(e.id) && e.by && e.by !== state.user?.id && M.isValidEvent(e));
  const goal = fresh.find((e) => e.type === 'goal');
  if (goal) hooks.onDuoNotice?.(`But ${M.teamName(after, goal.teamId)} saisi par ${who(goal.by)}`);
}

async function duoPush(id) {
  await syncOffset();
  for (let attempt = 0; attempt < 4; attempt++) {
    const m = hooks.getMatches().find((x) => x.id === id);
    if (!m) return;
    if (!duoRev.has(id)) {
      const { data, error } = await sb.rpc('hmm_duo_lire', { p_match: id });
      if (!error && data?.data?.teamA) { applyRemote(id, data.data); duoRev.set(id, data.rev); hooks.persist(); hooks.onRemoteChange(); continue; }
      duoRev.set(id, 0);
    }
    const wire = M.toWire(m, srvOffset);
    const version = m.updatedAt || 0;
    const { data: rev, error } = await sb.rpc('hmm_duo_ecrire', { p_match: id, p_data: wire, p_rev: duoRev.get(id) });
    dlog(`écrire ${id.slice(0, 6)} rev ${duoRev.get(id)} -> ${error ? 'ERREUR ' + error.message : rev}`);
    if (!error) {
      duoRev.set(id, rev);
      duoSent.set(id, version);
      setBase(id, M.fromWire(wire, srvOffset));
      duoBroadcast(m); // l'autre arbitre reçoit tout de suite ce qui a été fait (utile après une coupure)
      // Lien des parents et page du club : le propriétaire écrit le partage, l'arbitre qui a rejoint met la copie à jour
      if (m.share?.token) {
        if (!guestIds.has(id)) await pushShare(m);
        else if (m.share.enabled) {
          await sb.rpc('hmm_duo_partage', { p_token: m.share.token, p_snapshot: M.publicSnapshot(m, { pcEnd: hooks.getPcEnd(m.id), countdown: hooks.getCountdown() }) });
        }
      }
      return;
    }
    if (/accès/i.test(error.message || '') && removedFrom(id)) return;
    if (!/conflit/.test(error.message || '')) throw error;
    const { data: cur, error: e2 } = await sb.rpc('hmm_duo_lire', { p_match: id });
    if (e2) throw e2;
    applyRemote(id, cur.data);
    duoRev.set(id, cur.rev);
    hooks.persist();
    hooks.onRemoteChange();
  }
}

/// Matchs des autres que j'ai rejoints (retrouvés sur un nouveau téléphone, mis à jour sinon)
async function duoPull() {
  const { data, error } = await sb.rpc('hmm_duo_mes_matchs');
  if (error) return;
  let changed = false;
  const list = hooks.getMatches();
  for (const row of data || []) {
    if (row.deleted) {
      const i = list.findIndex((m) => m.id === row.id);
      if (i >= 0) { list.splice(i, 1); hooks.setMatches(list); changed = true; }
      continue;
    }
    duoRev.set(row.id, row.rev);
    if (applyRemote(row.id, row.data, { silent: true, guest: true })) changed = true;
  }
  if (changed) { hooks.persist(); hooks.onRemoteChange(); }
}

/// Rejoindre le match déjà créé par l'autre arbitre. Retourne l'identifiant du match.
export async function duoJoin(club, key, match = null) {
  await syncOffset(true);
  const res = await rpc('hmm_duo_rejoindre', { p_club: club, p_key: key, ...(match ? { p_match: match } : {}) });
  dlog(`rejoint ${res.id.slice(0, 6)} rev ${res.rev}`);
  duoRev.set(res.id, res.rev);
  applyRemote(res.id, res.data, { silent: true, guest: true });
  hooks.persist();
  hooks.onRemoteChange();
  return res.id;
}
export const plannedMatches = (club) => rpc('hmm_prevus_matchs', { p_club: club });

// Direct entre les deux arbitres
export async function openDuo(matchId) {
  if (!sb || !state.user) return;
  if (duo.matchId === matchId && duo.channel) return;
  closeDuo(true);
  duo.matchId = matchId;
  syncOffset(true);
  dlog(`ouvrir direct ${matchId.slice(0, 6)}`);
  sb.rpc('hmm_duo_lire', { p_match: matchId }).then(({ data, error }) => {
    if (error) dlog(`lire ${matchId.slice(0, 6)} ERREUR ${error.message}`);
    if (error || !data || duo.matchId !== matchId) return;
    duo.partners = (data.umpires || []).filter((u) => u.id !== state.user?.id);
    for (const u of data.umpires || []) duo.names[u.id] = u.name;
    if (data.data?.teamA && applyRemote(matchId, data.data, { silent: true })) { hooks.persist(); hooks.onRemoteChange(); }
    duoRev.set(matchId, data.rev);
    emit();
  });
  const me = state.user.id;
  const channel = sb.channel('duo-' + matchId, { config: { broadcast: { self: false }, presence: { key: me } } });
  duo.channel = channel;
  channel.on('broadcast', { event: 'm' }, ({ payload }) => {
    if (!payload?.data || duo.matchId !== matchId) return;
    if (payload.name) duo.names[payload.by] = payload.name;
    if (applyRemote(matchId, payload.data)) { hooks.persist(); hooks.onRemoteChange(); }
  });
  channel.on('presence', { event: 'sync' }, () => {
    const st = channel.presenceState();
    duo.online = new Set(Object.keys(st).filter((k) => k !== me));
    for (const [k, metas] of Object.entries(st)) if (metas[0]?.name) duo.names[k] = metas[0].name;
    if ([...duo.online].some((k) => !duo.partners.some((p) => p.id === k))) {
      duo.partners = [...duo.partners, ...[...duo.online].filter((k) => !duo.partners.some((p) => p.id === k)).map((k) => ({ id: k, name: duo.names[k] }))];
    }
    // Arbitre arrivé après l'ouverture : on relit la liste en ligne pour avoir son nom
    if ([...duo.online].some((k) => !duo.names[k])) refreshDuoNames(matchId);
    duo.lastSeen = { ...(duo.lastSeen || {}) };
    for (const p of duo.partners) if (duo.online.has(p.id)) duo.lastSeen[p.id] = Date.now();
    emit();
  });
  channel.subscribe(async (status) => {
    if (duo.channel !== channel) return;
    dlog(`direct ${matchId.slice(0, 6)} : ${status}`);
    duo.joined = status === 'SUBSCRIBED';
    emit();
    if (duo.joined) {
      await channel.track({ name: hooks.getMyName?.() || '' });
      const m = hooks.getMatches().find((x) => x.id === matchId);
      if (m) duoBroadcast(m);
    }
  });
}
// Filet de sécurité : relire la version en ligne toutes les 15 s (si le direct a raté un message)
setInterval(async () => {
  const id = duo.matchId;
  if (!id || !sb || !state.user || !navigator.onLine || pushing) return;
  try {
    const { data, error } = await sb.rpc('hmm_duo_lire', { p_match: id });
    if (error && /accès/i.test(error.message || '')) { removedFrom(id); return; }
    if (error) dlog(`relire ${id.slice(0, 6)} ERREUR ${error.message}`);
    else if (data.rev !== duoRev.get(id)) dlog(`relire ${id.slice(0, 6)} rev ${duoRev.get(id)} -> ${data.rev}`);
    if (error || !data?.data?.teamA || duo.matchId !== id || data.rev === duoRev.get(id)) return;
    duoRev.set(id, data.rev);
    if (applyRemote(id, data.data)) { hooks.persist(); hooks.onRemoteChange(); }
  } catch { /* réessai au prochain passage */ }
}, 15000);

/// Le créateur du match retire l'autre arbitre (28/12/2026)
export async function duoRemove(matchId, userId) {
  await rpc('hmm_duo_retirer', { p_match: matchId, p_user: userId });
  duo.online.delete(userId);
  duo.partners = duo.partners.filter((p) => p.id !== userId);
  emit();
  refreshDuoNames(matchId);
}
/// On m'a retiré d'un match rejoint : la copie de ce téléphone s'arrête
function removedFrom(id) {
  if (!guestIds.has(id)) return false;
  guestIds.delete(id); saveGuests();
  dirty.delete(id); saveIds();
  const list = hooks.getMatches();
  const i = list.findIndex((m) => m.id === id);
  if (i >= 0) { list.splice(i, 1); hooks.setMatches(list); hooks.persist(); }
  if (duo.matchId === id) closeDuo();
  hooks.onDuoNotice?.("L'autre arbitre t'a retiré de ce match.");
  hooks.onRemoteChange();
  return true;
}

async function refreshDuoNames(matchId) {
  try {
    const { data, error } = await sb.rpc('hmm_duo_lire', { p_match: matchId });
    if (error || !data || duo.matchId !== matchId) return;
    for (const u of data.umpires || []) duo.names[u.id] = u.name;
    duo.partners = (data.umpires || []).filter((u) => u.id !== state.user?.id);
    emit();
    hooks.onRemoteChange();
  } catch { /* rien */ }
}

export function closeDuo(silent = false) {
  if (duo.channel) { try { sb.removeChannel(duo.channel); } catch { /* déjà fermé */ } }
  duo.channel = null; duo.matchId = null; duo.joined = false; duo.partners = []; duo.online = new Set();
  if (!silent) emit();
}
function duoBroadcast(m) {
  if (!duo.channel || !duo.joined || duo.matchId !== m.id) return;
  Promise.resolve(duo.channel.send({ type: 'broadcast', event: 'm', payload: { by: state.user?.id, name: hooks.getMyName?.() || '', data: M.toWire(m, srvOffset) } })).catch(() => {});
}

// MARK: - Arbitre invité sans e-mail (compte anonyme, 28/12/2026)
export const isAnon = () => !!state.user?.is_anonymous;

/// Crée une session anonyme liée à ce téléphone. Le serveur ne l'accepte qu'avec une invitation valide.
export async function joinAsGuest(code, displayName) {
  if (!sb) throw new Error('Synchronisation non configurée');
  const { error } = await sb.auth.signInAnonymously({ options: { data: { invite_code: code, display_name: (displayName || '').trim().slice(0, 40) } } });
  if (error) throw new Error(/disabled|not enabled/i.test(error.message) ? "L'accès invité n'est pas activé sur le serveur." : /hook|incorrect|403/i.test(error.message) ? 'Invitation expirée ou désactivée.' : error.message);
  const { data } = await sb.auth.getUser();
  state.user = data?.user || state.user;
  emit();
}

// Liste des admins généraux, en lecture seule (28/12/2026)
export async function adminsList() {
  if (!sb) throw new Error('Synchronisation non configurée');
  const { data, error } = await sb.rpc('hmm_admins_liste');
  if (error) throw new Error(error.message);
  return data || [];
}
