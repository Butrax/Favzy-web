// Favzy — interface (JavaScript natif, aucune dépendance).
// Tout le texte venant des données est inséré via textContent / createTextNode : jamais d'innerHTML.
import { buildNetscape, parseNetscape } from './netscape.js';
import { analyze, buildIndex, compareNames, compareText, fold, tagKey } from './tagnav.js';

const $ = (selector) => document.querySelector(selector);

const state = {
  bookmarks: [],
  primaryTags: [], // noms des tags principaux (le reste est secondaire)
  query: '', // recherche texte
  favOnly: false,
  untagged: false, // n'afficher que les favoris sans aucun tag
  selected: [], // clés des tags sélectionnés — tous combinés en ET
  boxQuery: { primary: '', secondary: '' },
  sort: 'recent',
  editingId: null,
  selecting: false, // mode « sélection » pour les actions groupées
  picked: new Set(), // ids des favoris cochés
  lastPicked: null, // dernier favori coché (Maj+clic = plage)
  activeFile: null,
  stores: [],
};
let visibleIds = []; // ids des favoris affichés, dans l'ordre

// Lien ouvert depuis le bookmarklet ou le menu « Partager » d'Android.
let incoming = readIncoming();

// --- Utilitaires ----------------------------------------------------------------

function h(tag, props = {}, ...children) {
  const element = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === false || value == null) continue;
    if (key === 'class') element.className = value;
    else if (key.startsWith('on')) element.addEventListener(key.slice(2), value);
    else element.setAttribute(key, value === true ? '' : value);
  }
  for (const child of children.flat()) {
    if (child != null && child !== false) element.append(child.nodeType ? child : document.createTextNode(String(child)));
  }
  return element;
}

// Même logique que normalizeUrl dans api/_lib/bookmarks.js (détection de doublons).
function normalizeUrl(href) {
  try {
    const url = new URL(href);
    url.hash = '';
    for (const key of [...url.searchParams.keys()]) {
      if (/^(utm_|fbclid$|gclid$)/i.test(key)) url.searchParams.delete(key);
    }
    let out = url.href;
    if (url.pathname.length > 1 && url.pathname.endsWith('/') && !url.search) out = out.slice(0, -1);
    if (url.pathname === '/' && !url.search) out = out.replace(/\/$/, '');
    return out;
  } catch {
    return '';
  }
}

const hostOf = (href) => {
  try {
    return new URL(href).hostname.replace(/^www\./, '');
  } catch {
    return href;
  }
};
const safeHref = (href) => (/^https?:\/\//i.test(href) ? href : '#');
const hueOf = (text) => [...text].reduce((sum, c) => (sum * 31 + c.charCodeAt(0)) % 360, 7);
const byName = compareNames; // tri alphabétique des tags, partout

let toastTimer;
function toast(message, bad = false) {
  const element = $('#toast');
  element.textContent = message;
  element.classList.toggle('bad', bad);
  element.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (element.hidden = true), 3200);
}

class ApiError extends Error {
  constructor(status, message, data) {
    super(message);
    this.status = status;
    this.data = data;
  }
}

async function api(path, { method = 'GET', body } = {}) {
  if (path === '/api/bookmarks' && method === 'GET' && state.activeFile) {
    path += `?file=${encodeURIComponent(state.activeFile)}`;
  }
  if (path === '/api/bookmarks' && method === 'POST' && body && !['createStore', 'deleteStore'].includes(body.op) && state.activeFile) {
    body = { ...body, file: state.activeFile };
  }
  const response = await fetch(path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    credentials: 'same-origin',
  });
  const data = await response.json().catch(() => null);
  if (response.status === 401 && path !== '/api/login') {
    showLogin();
    throw new ApiError(401, 'Session expirée : reconnecte-toi', data);
  }
  if (!response.ok) throw new ApiError(response.status, data?.error || `Erreur ${response.status}`, data);
  return data;
}

function applyData(data) {
  state.bookmarks = data.bookmarks;
  if (Array.isArray(data.primaryTags)) state.primaryTags = data.primaryTags;
  if (data.storage) renderStorage(data.storage);
}

// Place utilisée dans le fichier de données (limite de 1 Mo de l'API GitHub).
function renderStorage({ bytes, limit }) {
  const used = Math.min(100, (bytes / limit) * 100);
  // « 0 % utilisé » n'est vrai que pour un fichier vide ; sinon on arrondit vers le haut pour ne jamais sous-estimer.
  const usedPct = bytes ? Math.min(100, Math.max(1, Math.ceil(used))) : 0;
  const size = bytes < 1000 ? `${bytes} o` : bytes < 1_000_000 ? `${Math.round(bytes / 1000)} Ko` : `${(bytes / 1_000_000).toFixed(2).replace('.', ',')} Mo`;
  const box = $('#storage');
  box.hidden = false;
  box.classList.toggle('warn', usedPct >= 80);
  box.classList.toggle('full', usedPct >= 95);
  $('#storage-fill').style.width = `${usedPct}%`;
  const left = 100 - usedPct;
  $('#storage-text').textContent =
    `Stockage : ${left}\u00a0% restant (${size.replace(' ', '\u00a0')} sur 1\u00a0Mo)` +
    (usedPct >= 95 ? ' — presque plein, exporte une sauvegarde et fais du tri' : usedPct >= 80 ? ' — se remplit' : '');
}

function readIncoming() {
  const params = new URLSearchParams(location.search);
  let url = params.get('url') || '';
  if (!url) url = (params.get('text') || '').match(/https?:\/\/\S+/)?.[0] ?? '';
  if (!/^https?:\/\//i.test(url)) return null;
  history.replaceState(null, '', location.pathname); // retire les paramètres de l'adresse
  return { url, title: params.get('title') || '' };
}

// --- Connexion / session -------------------------------------------------------

function showLogin() {
  for (const dialog of document.querySelectorAll('dialog[open]')) dialog.close();
  $('#app').hidden = true;
  $('#login').hidden = false;
  $('#login-password').value = '';
  $('#login-password').focus();
}

function showApp() {
  $('#login').hidden = true;
  $('#app').hidden = false;
}

const PREF_DEFAULT = 'favzy.defaultFile';
const PREF_LAST = 'favzy.lastFile';
const PREF_USE_LAST = 'favzy.useLastFile';
function preference(key, fallback = '') {
  try { return localStorage.getItem(key) ?? fallback; } catch { return fallback; }
}
function setPreference(key, value) {
  try { localStorage.setItem(key, value); } catch { /* préférences locales indisponibles */ }
}

async function refreshStores() {
  const result = await api('/api/bookmarks?op=files');
  state.stores = result.files ?? [];
  renderStoreSettings();
  return state.stores;
}

function renderStoreSettings() {
  const active = $('#store-active');
  const preferred = $('#store-default');
  if (!active || !preferred) return;
  active.replaceChildren();
  preferred.replaceChildren();
  for (const file of state.stores) {
    active.append(h('option', { value: file.name }, file.name));
    preferred.append(h('option', { value: file.name }, file.name));
  }
  active.value = state.activeFile ?? '';
  const savedDefault = preference(PREF_DEFAULT, state.stores.find((file) => file.isDefault)?.name ?? '');
  preferred.value = state.stores.some((file) => file.name === savedDefault) ? savedDefault : (state.stores.find((file) => file.isDefault)?.name ?? state.stores[0]?.name ?? '');
  $('#store-last').checked = preference(PREF_USE_LAST) === 'true';
  $('#store-delete').disabled = state.stores.length <= 1 && !state.activeFile?.startsWith('.');
  $('#store-status').textContent = state.activeFile ? `Fichier actuellement ouvert : ${state.activeFile}` : '';
}

async function openStore(file, { hidden = false } = {}) {
  const isHidden = file.startsWith('.');
  if (isHidden && !hidden) throw new Error('Une bibliothèque cachée doit être ouverte manuellement');
  if (!isHidden && !state.stores.some((item) => item.name === file)) throw new Error('Fichier de sauvegarde introuvable');
  const previous = state.activeFile;
  state.activeFile = file;
  try {
    applyData(await api('/api/bookmarks'));
    if (!isHidden) setPreference(PREF_LAST, file);
    state.picked.clear();
    state.selected = [];
    render();
    renderStoreSettings();
    toast(`Sauvegarde ouverte : ${file}`);
  } catch (error) {
    state.activeFile = previous;
    throw error;
  }
}

async function loadAll() {
  const files = await refreshStores();
  if (!files.length) throw new Error('Aucun fichier de sauvegarde disponible');
  const fallback = files.find((file) => file.isDefault)?.name ?? files[0].name;
  const useLast = preference(PREF_USE_LAST) === 'true';
  const wanted = useLast ? preference(PREF_LAST, fallback) : preference(PREF_DEFAULT, fallback);
  state.activeFile = files.some((file) => file.name === wanted && !file.name.startsWith('.')) ? wanted : fallback;
  applyData(await api('/api/bookmarks'));
  setPreference(PREF_LAST, state.activeFile);
  showApp();
  renderStoreSettings();
  render();
  if (incoming) {
    const link = incoming;
    incoming = null;
    openEditor(null, link);
  }
}

$('#login-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const error = $('#login-error');
  const button = event.submitter ?? $('#login-form button');
  error.hidden = true;
  button.disabled = true;
  try {
    await api('/api/login', { method: 'POST', body: { password: $('#login-password').value } });
    await loadAll();
  } catch (e) {
    if (e.status !== 401 || $('#login').hidden === false) {
      error.textContent = e.message;
      error.hidden = false;
    }
  } finally {
    button.disabled = false;
  }
});

$('#logout').addEventListener('click', async () => {
  try {
    await api('/api/logout', { method: 'POST', body: {} });
  } catch { /* déjà déconnecté */ }
  state.bookmarks = [];
  state.primaryTags = [];
  state.picked.clear();
  state.selecting = false;
  $('#tools-dialog').close();
  showLogin();
});

// --- Navigation par tags : calcul ---------------------------------------------------

function library() {
  return { index: buildIndex(state.bookmarks), primaryKeys: new Set(state.primaryTags.map(tagKey)) };
}

// Tout est recalculé à chaque affichage à partir de l'état : aucune donnée dérivée n'est stockée.
function compute() {
  const { index, primaryKeys } = library();
  state.selected = state.selected.filter((key) => index.has(key)); // un tag qui n'existe plus est retiré
  const known = new Set(state.bookmarks.map((b) => b.id));
  for (const id of [...state.picked]) if (!known.has(id)) state.picked.delete(id); // favori supprimé : décoché
  const tokens = fold(state.query).split(/\s+/).filter(Boolean);
  const candidates = state.bookmarks.filter((b) => {
    if (state.favOnly && !b.favorite) return false;
    if (state.untagged && b.tags.length) return false;
    if (!tokens.length) return true;
    return tokens.every((token) => fold(`${b.title} ${b.url} ${b.description} ${b.tags.join(' ')}`).includes(token));
  });
  const view = analyze(candidates, primaryKeys, state.selected, index);
  const by = {
    recent: (a, b) => b.createdAt.localeCompare(a.createdAt),
    oldest: (a, b) => a.createdAt.localeCompare(b.createdAt),
    title: (a, b) => a.title.localeCompare(b.title, 'fr', { sensitivity: 'base' }),
  };
  view.results.sort(by[state.sort]);
  return { index, primaryKeys, view };
}

const filtersActive = () => state.selected.length > 0 || state.favOnly || state.untagged || state.query.trim() !== '';

function toggleTag(key) {
  const at = state.selected.indexOf(key);
  if (at >= 0) state.selected.splice(at, 1);
  else {
    state.selected.push(key);
    state.untagged = false;
  }
  render();
}

function addTagFilter(key) {
  if (!state.selected.includes(key)) state.selected.push(key);
  state.untagged = false;
  render();
}

function resetFilters() {
  state.selected = [];
  state.favOnly = false;
  state.untagged = false;
  state.query = '';
  state.boxQuery = { primary: '', secondary: '' };
  $('#search').value = '';
  $('#primary-search').value = '';
  $('#secondary-search').value = '';
  render();
}

// --- Navigation par tags : affichage ------------------------------------------------

function pill(entry, selected) {
  return h(
    'button',
    { class: 'tag', type: 'button', 'data-key': entry.key, 'aria-pressed': String(selected), onclick: () => toggleTag(entry.key) },
    entry.name,
    h('span', { class: 'n' }, entry.count),
  );
}

function fillBox(kind, entries, emptyMessage) {
  const query = fold(state.boxQuery[kind]).trim();
  const shown = query ? entries.filter((entry) => fold(entry.name).includes(query)) : entries;
  $(`#${kind}-list`).replaceChildren(...shown.map((entry) => pill(entry, entry.selected)));
  $(`#${kind}-note`).textContent = shown.length ? '' : query ? 'Aucun tag ne correspond.' : emptyMessage;
}

function renderBoxes({ index, primaryKeys, view }) {
  const hasPrimary = [...primaryKeys].some((key) => index.has(key));

  // Boîte 1 : tags principaux sélectionnés (en tête) puis ceux qui restent compatibles avec la sélection.
  const picked = view.selected.filter((tag) => tag.primary).map((tag) => ({ ...tag, count: view.results.length, selected: true }));
  // Ordre alphabétique pour l'ensemble : un tag ne change pas de place quand on le sélectionne.
  const primary = [...picked, ...view.primary.map((tag) => ({ ...tag, selected: false }))].sort(byName);
  fillBox(
    'primary',
    primary,
    hasPrimary
      ? 'Aucun autre tag principal pour cette sélection.'
      : index.size
        ? 'Aucun tag principal défini. Utilise ⚙ pour en choisir parmi tes tags.'
        : 'Ajoute des tags à tes favoris pour les retrouver ici.',
  );

  // Boîte 2 : liste unique des secondaires qui coexistent avec la sélection (jamais tous d'un coup).
  const showSecondary = state.selected.length > 0 || state.boxQuery.secondary.trim() !== '';
  fillBox(
    'secondary',
    showSecondary ? view.secondary.map((tag) => ({ ...tag, selected: false })) : [],
    showSecondary
      ? 'Aucun autre tag pour cette sélection.'
      : hasPrimary
        ? 'Choisis un tag principal pour voir les tags associés.'
        : 'Définis d\'abord des tags principaux avec ⚙ ci-dessus.',
  );

  if (state.untagged) {
    for (const kind of ['primary', 'secondary']) {
      $(`#${kind}-list`).replaceChildren();
      $(`#${kind}-note`).textContent = 'Le filtre « Sans tag » est actif : ces favoris n\'ont aucun tag.';
    }
  }
  $('#untagged-count').textContent = state.bookmarks.filter((b) => !b.tags.length).length;
  $('#untagged-toggle').setAttribute('aria-pressed', String(state.untagged));
  const favorites = state.bookmarks.filter((b) => b.favorite).length;
  $('#fav-count').textContent = favorites;
  $('#fav-toggle').setAttribute('aria-pressed', String(state.favOnly));
}

function renderActive(view) {
  const chips = view.selected.map((tag) =>
    h(
      'button',
      { class: `chip${tag.primary ? ' primary' : ''}`, type: 'button', 'data-key': tag.key, 'aria-label': `Retirer le filtre ${tag.name}`, onclick: () => toggleTag(tag.key) },
      tag.name,
      h('span', { 'aria-hidden': 'true' }, ' ✕'),
    ),
  );
  if (state.favOnly) {
    chips.push(h('button', { class: 'chip', type: 'button', 'aria-label': 'Retirer le filtre Favoris', onclick: () => { state.favOnly = false; render(); } }, '★ Favoris', h('span', { 'aria-hidden': 'true' }, ' ✕')));
  }
  if (state.query.trim()) {
    chips.push(h('button', { class: 'chip', type: 'button', 'aria-label': 'Effacer la recherche', onclick: () => { state.query = ''; $('#search').value = ''; render(); } }, `« ${state.query.trim()} »`, h('span', { 'aria-hidden': 'true' }, ' ✕')));
  }
  if (state.untagged) {
    chips.push(h('button', { class: 'chip', type: 'button', 'aria-label': 'Retirer le filtre Sans tag', onclick: () => { state.untagged = false; render(); } }, 'Sans tag', h('span', { 'aria-hidden': 'true' }, ' ✕')));
  }
  $('#active-chips').replaceChildren(...chips);
  $('#active').hidden = !filtersActive();
}

function card(b) {
  const isNote = !b.url;
  const host = isNote ? 'Note' : hostOf(b.url);
  const picked = state.picked.has(b.id);
  const letter = isNote ? '✎' : host.charAt(0) || '?';
  // En mode sélection, la pastille d'initiale devient une case à cocher (Maj+clic : plage).
  const mark = state.selecting
    ? h('button', { class: 'mark check', type: 'button', role: 'checkbox', 'data-pick': b.id, 'aria-checked': String(picked), 'aria-label': `Sélectionner ${b.title}`, onclick: (event) => togglePick(b.id, event.shiftKey) }, picked ? '✓' : letter)
    : h('div', { class: 'mark', 'aria-hidden': 'true' }, letter);
  mark.style.setProperty('--hue', hueOf(host));
  const meta = [host, new Date(b.createdAt).toLocaleDateString('fr-FR')].join(' · ');
  const tags = [...b.tags].sort(compareText);
  return h(
    'article',
    { class: picked ? 'bm picked' : 'bm' },
    mark,
    h(
      'div',
      { class: 'bm-main' },
      isNote
        ? h('div', { class: 'bm-title' }, b.title)
        : h('a', { class: 'bm-title', href: safeHref(b.url), target: '_blank', rel: 'noopener noreferrer' }, b.title),
      h('div', { class: 'bm-meta' }, meta),
      b.description ? h('p', { class: isNote ? 'bm-desc note-text' : 'bm-desc' }, b.description) : null,
      tags.length
        ? h('div', { class: 'bm-tags' }, tags.map((tag) => h('button', { class: 'tag', type: 'button', title: 'Filtrer sur ce tag', onclick: () => addTagFilter(tagKey(tag)) }, tag)))
        : null,
    ),
    h(
      'div',
      { class: 'bm-actions' },
      h('button', { class: 'icon-btn fav', type: 'button', title: 'Favori', 'aria-label': 'Favori', 'aria-pressed': String(b.favorite), onclick: () => toggleFavorite(b) }, '★'),
      h('button', { class: 'icon-btn', type: 'button', title: 'Modifier', 'aria-label': 'Modifier', onclick: () => openEditor(b) }, '✎'),
      h('button', { class: 'icon-btn', type: 'button', title: 'Supprimer', 'aria-label': 'Supprimer', onclick: () => removeBookmark(b) }, '🗑'),
    ),
  );
}

function renderList({ view }) {
  const total = state.bookmarks.length;
  const n = view.results.length;
  $('#list-title').textContent = filtersActive() ? 'Résultats' : 'Tous les marque-pages';
  const word = (count) => `${count} ${count > 1 ? 'favoris' : 'favori'}`;
  $('#list-count').textContent = filtersActive() ? `${n} sur ${word(total)}` : word(n);
  visibleIds = view.results.map((b) => b.id);
  $('#list').replaceChildren(...view.results.map(card));

  const empty = $('#empty');
  empty.hidden = n > 0;
  if (n > 0) return;
  if (!total) {
    empty.replaceChildren('Aucun marque-page pour l\'instant. Clique sur « Ajouter » ou importe tes favoris depuis ⚙.');
  } else {
    empty.replaceChildren(
      h('p', {}, state.untagged && !state.favOnly && !state.query.trim() ? 'Tous tes favoris ont au moins un tag.' : 'Aucun favori ne correspond à ces filtres.'),
      h('button', { class: 'btn', type: 'button', onclick: resetFilters }, 'Tout réinitialiser'),
    );
  }
}

function render() {
  const focused = document.activeElement?.closest?.('[data-key]')?.dataset.key;
  const focusedPick = document.activeElement?.dataset?.pick;
  const context = compute();
  renderBoxes(context);
  renderActive(context.view);
  renderList(context);
  renderBulk(context.view);
  // Le bouton cliqué est reconstruit : on rend le focus à son équivalent (navigation au clavier).
  if (focused && !$('#app').hidden) document.querySelector(`button[data-key="${CSS.escape(focused)}"]`)?.focus();
  if (focusedPick && !$('#app').hidden) document.querySelector(`button[data-pick="${CSS.escape(focusedPick)}"]`)?.focus();
}

$('#search').addEventListener('input', (event) => {
  state.query = event.target.value;
  render();
});
$('#primary-search').addEventListener('input', (event) => {
  state.boxQuery.primary = event.target.value;
  render();
});
$('#secondary-search').addEventListener('input', (event) => {
  state.boxQuery.secondary = event.target.value;
  render();
});
$('#sort').addEventListener('change', (event) => {
  state.sort = event.target.value;
  render();
});
$('#fav-toggle').addEventListener('click', () => {
  state.favOnly = !state.favOnly;
  render();
});
$('#untagged-toggle').addEventListener('click', () => {
  state.untagged = !state.untagged;
  if (state.untagged) state.selected = []; // un favori sans tag ne peut pas porter un tag sélectionné
  render();
});
$('#reset').addEventListener('click', resetFilters);
$('#toggle-filters').addEventListener('click', (event) => {
  const open = document.body.classList.toggle('filters-open');
  event.currentTarget.setAttribute('aria-expanded', String(open));
});

document.addEventListener('keydown', (event) => {
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName ?? '');
  if (event.key === '/' && !typing && !event.ctrlKey && !event.metaKey && !$('#app').hidden) {
    event.preventDefault();
    $('#search').focus();
  } else if (event.key === 'Escape' && document.activeElement === $('#search')) {
    $('#search').value = '';
    state.query = '';
    render();
    $('#search').blur();
  }
});

// --- Choix des tags principaux (bouton ⚙ de la boîte 1) --------------------------------

const primaryDialog = $('#primary-dialog');
let pickEntries = [];
let pickChecked = new Set();

function updatePickCount() {
  const n = pickChecked.size;
  $('#pick-count').textContent = `${n} tag${n > 1 ? 's principaux sélectionnés' : ' principal sélectionné'} sur ${pickEntries.length}`;
}

function renderPick() {
  const query = fold($('#pick-filter').value).trim();
  const rows = pickEntries
    .filter((entry) => !query || fold(entry.name).includes(query))
    .map((entry) => {
      const input = h('input', { type: 'checkbox', 'aria-label': entry.name });
      input.checked = pickChecked.has(entry.key);
      input.addEventListener('change', () => {
        if (input.checked) pickChecked.add(entry.key);
        else pickChecked.delete(entry.key);
        updatePickCount();
      });
      return h(
        'div',
        { class: 'pick' },
        h('label', { class: 'pick-main' }, input, h('span', { class: 'pick-name' }, entry.name), h('span', { class: 'n' }, entry.total)),
        h('button', { class: 'icon-btn', type: 'button', title: `Renommer « ${entry.name} »`, 'aria-label': `Renommer ${entry.name}`, onclick: () => openRename(entry) }, '✎'),
      );
    });
  $('#pick-list').replaceChildren(...rows);
  const note = $('#pick-empty');
  note.hidden = rows.length > 0;
  note.textContent = pickEntries.length ? 'Aucun tag ne correspond.' : 'Aucun tag pour l\'instant : ajoute des tags à tes favoris.';
  updatePickCount();
}

function openManage() {
  const { index, primaryKeys } = library();
  pickEntries = [...index.values()].sort(byName);
  pickChecked = new Set(pickEntries.filter((entry) => primaryKeys.has(entry.key)).map((entry) => entry.key));
  $('#pick-filter').value = '';
  renderPick();
  primaryDialog.showModal();
}
$('#manage-primary').addEventListener('click', openManage);
$('#manage-secondary').addEventListener('click', openManage);
$('#pick-filter').addEventListener('input', renderPick);

// --- Renommer un tag : appliqué à tous les favoris qui le portent ------------------------

const renameDialog = $('#rename-dialog');
let renaming = null; // { key, name, total } du tag en cours de renommage

const cleanName = () => $('#rename-input').value.trim().replace(/\s+/g, ' ');

function checkRename() {
  const value = cleanName();
  const key = tagKey(value);
  const clash = key && key !== renaming.key ? library().index.get(key) : null; // un autre tag porte déjà ce nom
  const warning = $('#rename-warning');
  warning.hidden = !clash;
  if (clash) warning.textContent = `« ${clash.name} » existe déjà (${clash.total} favori${clash.total > 1 ? 's' : ''}) : les deux tags seront fusionnés.`;
  const comma = value.includes(',');
  const error = $('#rename-error');
  error.hidden = !comma;
  error.textContent = comma ? 'Un tag ne peut pas contenir de virgule.' : '';
  $('#rename-save').disabled = !key || comma || value === renaming.name;
  $('#rename-save').textContent = clash ? 'Fusionner' : 'Renommer';
}

function openRename(entry) {
  renaming = entry;
  $('#rename-title').textContent = `Renommer « ${entry.name} »`;
  $('#rename-info').textContent = `Ce tag est porté par ${entry.total} favori${entry.total > 1 ? 's' : ''} : ${entry.total > 1 ? 'ils seront tous mis à jour' : 'il sera mis à jour'}.`;
  $('#rename-input').value = entry.name;
  checkRename();
  renameDialog.showModal();
  $('#rename-input').select();
}

$('#rename-input').addEventListener('input', checkRename);
$('#rename-cancel').addEventListener('click', () => renameDialog.close());
$('#rename-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const save = $('#rename-save');
  if (save.disabled) return;
  const to = cleanName();
  const { key: oldKey, name: from } = renaming;
  save.disabled = true;
  try {
    const result = await api('/api/bookmarks', { method: 'POST', body: { op: 'renameTag', from, to } });
    applyData(result);
    const newKey = tagKey(to);
    // Le filtre actif et la case « principal » en attente suivent le tag renommé.
    const at = state.selected.indexOf(oldKey);
    if (at >= 0) {
      state.selected.splice(at, 1);
      if (!state.selected.includes(newKey)) state.selected.splice(at, 0, newKey);
    }
    if (pickChecked.delete(oldKey)) pickChecked.add(newKey);
    pickEntries = [...library().index.values()].sort(byName);
    renderPick();
    render();
    renameDialog.close();
    const n = result.renamed;
    toast(result.merged ? `Tags fusionnés (${n} favori${n > 1 ? 's' : ''} mis à jour)` : `Tag renommé dans ${n} favori${n > 1 ? 's' : ''}`);
  } catch (e) {
    if (e.status !== 401) {
      $('#rename-error').textContent = e.message;
      $('#rename-error').hidden = false;
    }
    save.disabled = false;
  }
});
$('#primary-cancel').addEventListener('click', () => primaryDialog.close());
$('#primary-save').addEventListener('click', async (event) => {
  const button = event.currentTarget;
  button.disabled = true;
  try {
    const tags = pickEntries.filter((entry) => pickChecked.has(entry.key)).map((entry) => entry.name);
    applyData(await api('/api/bookmarks', { method: 'POST', body: { op: 'primaryTags', tags } }));
    primaryDialog.close();
    render();
    toast('Tags principaux enregistrés');
  } catch (e) {
    if (e.status !== 401) toast(e.message, true);
  } finally {
    button.disabled = false;
  }
});

// --- Actions sur un marque-page -----------------------------------------------------

async function toggleFavorite(bookmark) {
  const previous = bookmark.favorite;
  bookmark.favorite = !previous; // mise à jour immédiate, annulée en cas d'échec
  render();
  try {
    applyData(await api('/api/bookmarks', { method: 'POST', body: { op: 'update', id: bookmark.id, patch: { favorite: !previous } } }));
  } catch (e) {
    bookmark.favorite = previous;
    if (e.status !== 401) toast(e.message, true);
  }
  render();
}

async function removeBookmark(bookmark) {
  if (!confirm(`Supprimer « ${bookmark.title} » ?`)) return;
  try {
    applyData(await api('/api/bookmarks', { method: 'POST', body: { op: 'delete', id: bookmark.id } }));
    render();
    toast('Supprimé');
  } catch (e) {
    if (e.status !== 401) toast(e.message, true);
  }
}

// --- Ajout / modification ---------------------------------------------------------

const editor = $('#edit-dialog');

// Pastilles « tags existants » sous un champ de tags : un clic ajoute ou retire le tag du champ.
function renderSuggestions(input, container) {
  const { index } = library();
  const current = new Set(input.value.split(',').map(tagKey).filter(Boolean));
  container.replaceChildren(
    ...[...index.values()].sort(byName).map((entry) =>
      h(
        'button',
        {
          class: 'tag',
          type: 'button',
          'aria-pressed': String(current.has(entry.key)),
          onclick: () => {
            toggleListedTag(input, entry);
            input.dispatchEvent(new Event('input')); // met à jour les pastilles et le résumé
          },
        },
        entry.name,
      ),
    ),
  );
}

function toggleListedTag(input, entry) {
  const parts = input.value.split(',').map((tag) => tag.trim()).filter(Boolean);
  const at = parts.findIndex((tag) => tagKey(tag) === entry.key);
  if (at >= 0) parts.splice(at, 1);
  else parts.push(entry.name);
  input.value = parts.join(', ');
}

// Suggestions contextuelles : tags fréquemment présents sur les mêmes favoris
// que les tags déjà validés (ceux qui précèdent la dernière virgule).
const ASSOCIATED_MAX = 8;
function renderTagSuggestions() {
  const input = $('#f-tags');
  const container = $('#tag-suggestions');
  const parts = input.value.split(',');
  parts.pop(); // le dernier segment est encore en cours de saisie
  const selected = new Set(parts.map(tagKey).filter(Boolean));
  const scores = new Map();

  if (selected.size) {
    for (const bookmark of state.bookmarks) {
      const bookmarkKeys = new Set(bookmark.tags.map(tagKey));
      if (![...selected].some((key) => bookmarkKeys.has(key))) continue;
      for (const key of bookmarkKeys) {
        if (!selected.has(key)) scores.set(key, (scores.get(key) ?? 0) + 1);
      }
    }
  }

  const { index } = library();
  const suggestions = [...scores]
    .filter(([key]) => index.has(key))
    .sort((a, b) => b[1] - a[1] || byName(index.get(a[0]), index.get(b[0])))
    .slice(0, ASSOCIATED_MAX)
    .map(([key]) => index.get(key));

  container.replaceChildren(
    ...suggestions.map((entry) => h('button', {
      class: 'tag', type: 'button',
      onclick: () => {
        const current = input.value.split(',').map((tag) => tag.trim()).filter(Boolean);
        if (!current.some((tag) => tagKey(tag) === entry.key)) current.push(entry.name);
        input.value = current.join(', ') + ', ';
        input.dispatchEvent(new Event('input'));
        input.focus();
      },
    }, entry.name)),
  );
  container.hidden = suggestions.length === 0;
  $('#tag-suggestions-label').hidden = suggestions.length === 0;
}

// Complétion par préfixe : d'après le début du tag en cours de frappe (après la dernière virgule),
// propose les tags existants qui commencent par les mêmes lettres (sans casse ni accents).
// Un clic remplace le début saisi par le tag complet et prépare le tag suivant.
const PREFIX_MAX = 8;

function renderPrefix(input, container, { clear = false, after = () => {} } = {}) {
  const parts = input.value.split(',');
  const fragment = (parts.pop() ?? '').trim();
  const done = new Set(parts.map(tagKey).filter(Boolean));
  const start = fold(fragment);
  const matches =
    clear || !start
      ? []
      : [...library().index.values()]
          .filter((entry) => !done.has(entry.key) && entry.key !== tagKey(fragment) && fold(entry.name).startsWith(start))
          .sort(byName)
          .slice(0, PREFIX_MAX);
  container.replaceChildren(
    ...matches.map((entry) =>
      h(
        'button',
        {
          class: 'tag',
          type: 'button',
          onclick: () => {
            const kept = parts.map((tag) => tag.trim()).filter(Boolean);
            input.value = [...kept, entry.name].join(', ') + ', ';
            input.dispatchEvent(new Event('input')); // met à jour pastilles, résumé et propositions
            input.focus();
          },
        },
        // La partie déjà saisie est en gras, le reste de la proposition en normal.
        h('strong', {}, entry.name.slice(0, fragment.length)),
        entry.name.slice(fragment.length),
      ),
    ),
  );
  after();
}
const renderEditorPrefix = (clear = false) => renderPrefix($('#f-tags'), $('#prefix-suggestions'), { clear, after: syncTagHelper });

// À l'ajout : proposition d'ajouter d'un clic tous les tags du favori le plus récent (date d'ajout).
function recentTagsOffer() {
  const last = state.editingId ? null : state.bookmarks.reduce((best, b) => (!best || b.createdAt > best.createdAt ? b : best), null);
  const names = last ? [...last.tags].sort(compareText) : [];
  const typed = new Set($('#f-tags').value.split(',').map(tagKey).filter(Boolean));
  return { last, names, missing: names.filter((name) => !typed.has(tagKey(name))) };
}

// Proposition « dernier favori » + propositions par préfixe partagent la même ligne : elle disparaît si les deux sont vides.
function syncTagHelper() {
  $('#recent-tags').hidden = $('#recent-btn').hidden && !$('#prefix-suggestions').childElementCount;
}

function updateRecentTags() {
  const { last, names, missing } = recentTagsOffer();
  $('#recent-btn').hidden = missing.length === 0;
  $('#recent-list').hidden = missing.length === 0;
  syncTagHelper();
  if (!missing.length) return;
  const title = last.title.length > 40 ? `${last.title.slice(0, 40)}…` : last.title;
  $('#recent-list').textContent = `« ${title} » : ${names.join(', ')}`;
}

function openEditor(bookmark, prefill) {
  state.editingId = bookmark?.id ?? null;
  const { index } = library();
  $('#edit-title').textContent = bookmark ? 'Modifier le marque-page' : 'Ajouter un marque-page';
  $('#f-url').value = bookmark?.url ?? prefill?.url ?? '';
  $('#f-title').value = bookmark?.title ?? prefill?.title ?? '';
  $('#f-description').value = bookmark?.description ?? '';
  // Un nouveau favori reprend les tags actuellement sélectionnés : on ajoute dans ce qu'on regarde.
  const tags = bookmark ? bookmark.tags : state.selected.map((key) => index.get(key)?.name ?? key);
  $('#f-tags').value = tags.join(', ');
  $('#f-favorite').checked = bookmark?.favorite ?? state.favOnly;
  $('#edit-error').hidden = true;
  $('#edit-force').hidden = true;
  updateDuplicateWarning();
  renderTagSuggestions();
  renderEditorPrefix(true); // les propositions n'apparaissent qu'une fois qu'on tape
  updateRecentTags();
  editor.showModal();
  if (!bookmark && prefill?.url && !prefill.title) fetchTitle({ silent: true });
  else if (!bookmark && !prefill) $('#f-url').focus();
}

function updateDuplicateWarning() {
  const key = normalizeUrl($('#f-url').value.trim());
  const existing = key && state.bookmarks.find((b) => b.id !== state.editingId && normalizeUrl(b.url) === key);
  const warning = $('#dup-warning');
  warning.hidden = !existing;
  if (existing) warning.textContent = `Déjà enregistré : « ${existing.title} »`;
}

async function fetchTitle({ silent = false } = {}) {
  const url = $('#f-url').value.trim();
  if (!url) {
    if (!silent) toast('Saisis d\u2019abord une adresse (sans adresse, le favori est une note)', true);
    return;
  }
  const button = $('#fetch-title');
  button.disabled = true;
  button.textContent = 'recherche…';
  try {
    const meta = await api(`/api/title?url=${encodeURIComponent(url)}`);
    if (meta.title && (!silent || !$('#f-title').value)) $('#f-title').value = meta.title;
    if (meta.description && !$('#f-description').value) $('#f-description').value = meta.description;
    if (!meta.title && !silent) toast('Titre introuvable pour cette page', true);
  } catch (e) {
    if (!silent && e.status !== 401) toast(e.message, true);
  } finally {
    button.disabled = false;
    button.textContent = 'récupérer automatiquement';
  }
}

async function saveEditor(force = false) {
  const fields = {
    url: $('#f-url').value.trim(),
    title: $('#f-title').value,
    description: $('#f-description').value,
    tags: $('#f-tags').value.split(',').map((tag) => tag.trim()).filter(Boolean),
    favorite: $('#f-favorite').checked,
  };
  const error = $('#edit-error');
  const save = $('#edit-save');
  error.hidden = true;
  save.disabled = true;
  save.textContent = 'Enregistrement…';
  try {
    const body = state.editingId ? { op: 'update', id: state.editingId, patch: fields, force } : { op: 'add', bookmark: fields, force };
    applyData(await api('/api/bookmarks', { method: 'POST', body }));
    editor.close();
    render();
    toast('Enregistré');
  } catch (e) {
    if (e.status === 409 && e.data?.duplicate) {
      $('#edit-force').hidden = false;
      error.textContent = 'Cette adresse est déjà dans tes marque-pages.';
    } else if (e.status !== 401) {
      error.textContent = e.message;
    }
    error.hidden = e.status === 401;
  } finally {
    save.disabled = false;
    save.textContent = 'Enregistrer';
  }
}

$('#add-btn').addEventListener('click', () => openEditor(null));
$('#f-url').addEventListener('input', updateDuplicateWarning);
$('#f-url').addEventListener('change', () => {
  if (!state.editingId && !$('#f-title').value && $('#f-url').value.trim()) fetchTitle({ silent: true });
});
$('#f-tags').addEventListener('input', () => {
  renderTagSuggestions();
  renderEditorPrefix();
  updateRecentTags();
});
$('#recent-btn').addEventListener('click', () => {
  const { missing } = recentTagsOffer();
  const input = $('#f-tags');
  input.value = [...input.value.split(',').map((tag) => tag.trim()).filter(Boolean), ...missing].join(', ');
  input.dispatchEvent(new Event('input')); // met à jour pastilles et proposition
  input.focus();
});
$('#fetch-title').addEventListener('click', () => fetchTitle());
$('#edit-form').addEventListener('submit', (event) => {
  event.preventDefault();
  saveEditor(false);
});
$('#edit-force').addEventListener('click', () => saveEditor(true));
$('#edit-cancel').addEventListener('click', () => editor.close());

// Fermer un dialogue en cliquant sur le fond.
for (const dialog of document.querySelectorAll('dialog')) {
  dialog.addEventListener('mousedown', (event) => {
    if (event.target === dialog) dialog.close();
  });
}

// --- Sélection multiple : ajouter un lot de tags à plusieurs favoris ----------------------

const bulkDialog = $('#bulk-dialog');

function setSelecting(on) {
  state.selecting = on;
  if (!on) {
    state.picked.clear();
    state.lastPicked = null;
  }
  render();
}

function togglePick(id, range = false) {
  const on = !state.picked.has(id);
  const last = visibleIds.indexOf(state.lastPicked);
  if (range && last >= 0 && visibleIds.includes(id)) {
    const [from, to] = [last, visibleIds.indexOf(id)].sort((a, b) => a - b);
    for (const key of visibleIds.slice(from, to + 1)) {
      if (on) state.picked.add(key);
      else state.picked.delete(key);
    }
  } else if (on) {
    state.picked.add(id);
  } else {
    state.picked.delete(id);
  }
  state.lastPicked = id;
  render();
}

function renderBulk(view) {
  $('#bulk').hidden = !state.selecting;
  const toggle = $('#select-toggle');
  toggle.setAttribute('aria-pressed', String(state.selecting));
  toggle.textContent = state.selecting ? 'Terminer la sélection' : 'Sélectionner';
  if (!state.selecting) return;
  const n = state.picked.size;
  const shown = new Set(view.results.map((b) => b.id));
  const hidden = [...state.picked].filter((id) => !shown.has(id)).length; // cochés mais masqués par les filtres
  $('#bulk-count').textContent = n
    ? `${n} sélectionné${n > 1 ? 's' : ''}${hidden ? ` (dont ${hidden} masqué${hidden > 1 ? 's' : ''} par les filtres)` : ''}`
    : 'Aucun favori sélectionné';
  $('#bulk-all').textContent = `Tout sélectionner (${view.results.length})`;
  $('#bulk-all').disabled = view.results.length === 0;
  $('#bulk-none').disabled = n === 0;
  $('#bulk-tag').disabled = n === 0;
}

const bulkNames = () => $('#bulk-tags').value.split(',').map((tag) => tag.trim()).filter(Boolean);

function updateBulk(clearPrefix = false) {
  renderSuggestions($('#bulk-tags'), $('#bulk-suggestions'));
  renderPrefix($('#bulk-tags'), $('#bulk-prefix'), { clear: clearPrefix });
  const { index } = library();
  const names = bulkNames();
  const fresh = [...new Map(names.filter((name) => !index.has(tagKey(name))).map((name) => [tagKey(name), name])).values()];
  $('#bulk-summary').textContent = !names.length
    ? ''
    : fresh.length
      ? `Nouveau${fresh.length > 1 ? 'x' : ''} tag${fresh.length > 1 ? 's' : ''} : ${fresh.map((name) => `« ${name} »`).join(', ')}`
      : 'Tous ces tags existent déjà.';
  $('#bulk-save').disabled = !names.length;
}

function openBulk() {
  const n = state.picked.size;
  if (!n) return;
  $('#bulk-title').textContent = `Ajouter des tags à ${n} favori${n > 1 ? 's' : ''}`;
  $('#bulk-info').textContent = `Les tags saisis sont ajoutés à ${n > 1 ? 'chacun des' : 'ce'} ${n > 1 ? `${n} favoris sélectionnés` : 'favori'} ; leurs autres tags ne changent pas.`;
  $('#bulk-tags').value = '';
  $('#bulk-error').hidden = true;
  updateBulk(true);
  bulkDialog.showModal();
  $('#bulk-tags').focus();
}

$('#select-toggle').addEventListener('click', () => setSelecting(!state.selecting));
$('#bulk-done').addEventListener('click', () => setSelecting(false));
$('#bulk-all').addEventListener('click', () => {
  for (const id of visibleIds) state.picked.add(id);
  render();
});
$('#bulk-none').addEventListener('click', () => {
  state.picked.clear();
  state.lastPicked = null;
  render();
});
$('#bulk-tag').addEventListener('click', openBulk);
$('#bulk-tags').addEventListener('input', () => updateBulk());
$('#bulk-cancel').addEventListener('click', () => bulkDialog.close());
$('#bulk-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const save = $('#bulk-save');
  if (save.disabled) return;
  save.disabled = true;
  save.textContent = 'Ajout…';
  $('#bulk-error').hidden = true;
  try {
    const result = await api('/api/bookmarks', { method: 'POST', body: { op: 'addTags', ids: [...state.picked], tags: bulkNames() } });
    applyData(result);
    bulkDialog.close();
    render();
    const n = result.updated;
    toast(
      n
        ? `Tags ajoutés à ${n} favori${n > 1 ? 's' : ''}${result.unchanged ? ` (${result.unchanged} les avaient déjà)` : ''}`
        : 'Ces favoris ont déjà tous ces tags',
    );
  } catch (e) {
    if (e.status !== 401) {
      $('#bulk-error').textContent = e.message;
      $('#bulk-error').hidden = false;
    }
  } finally {
    save.textContent = 'Ajouter';
    updateBulk(); // réactive le bouton si des tags sont saisis
  }
});

// --- Outils : import, export, bookmarklet -----------------------------------------

const tools = $('#tools-dialog');
$('#tools-btn').addEventListener('click', () => {
  const code =
    "javascript:(()=>{window.open('" + location.origin +
    "/?url='+encodeURIComponent(location.href)+'&title='+encodeURIComponent(document.title),'_blank')})()";
  $('#bookmarklet').setAttribute('href', code);
  $('#bookmarklet-code').value = code;
  tools.showModal();
});
$('#tools-close').addEventListener('click', () => tools.close());
$('#store-switch').addEventListener('click', async () => {
  const file = $('#store-active').value;
  if (!file || file === state.activeFile) return;
  try { await openStore(file); } catch (error) { toast(error.message, true); }
});
$('#store-default').addEventListener('change', (event) => {
  setPreference(PREF_DEFAULT, event.target.value);
  toast(`Fichier par défaut : ${event.target.value}`);
});
$('#store-last').addEventListener('change', (event) => {
  setPreference(PREF_USE_LAST, String(event.target.checked));
  toast(event.target.checked ? 'Le dernier fichier ouvert sera utilisé au prochain démarrage' : 'Le fichier par défaut sera utilisé au prochain démarrage');
});
$('#store-create-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const input = $('#store-new-name');
  let name = input.value.trim();
  if (!name) return;
  if (!name.toLowerCase().endsWith('.json')) name += '.json';
  const button = event.submitter;
  button.disabled = true;
  try {
    await api('/api/bookmarks', { method: 'POST', body: { op: 'createStore', name } });
    await refreshStores();
    input.value = '';
    await openStore(name);
  } catch (error) { toast(error.message, true); }
  finally { button.disabled = false; }
});
$('#store-hidden-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const input = $('#store-hidden-name');
  const name = input.value.trim();
  const button = event.submitter;
  button.disabled = true;
  try {
    if (!name.startsWith('.')) throw new Error('Le nom doit commencer par un point');
    if (!name.toLowerCase().endsWith('.json')) throw new Error('Le nom doit se terminer par .json');
    await openStore(name, { hidden: true });
    input.value = '';
  } catch (error) { toast(error.message, true); }
  finally { button.disabled = false; }
});
$('#store-delete').addEventListener('click', async () => {
  const file = state.activeFile;
  if (!file || (state.stores.length <= 1 && !file.startsWith('.'))) return;
  if (!confirm(`Supprimer définitivement « ${file} » ? Cette action ne peut pas être annulée.`)) return;
  const next = state.stores.find((item) => item.name !== file)?.name;
  try {
    await api('/api/bookmarks', { method: 'POST', body: { op: 'deleteStore', name: file } });
    await refreshStores();
    if (preference(PREF_DEFAULT) === file) setPreference(PREF_DEFAULT, next);
    if (preference(PREF_LAST) === file) setPreference(PREF_LAST, next);
    await openStore(next);
    toast(`Sauvegarde supprimée : ${file}`);
  } catch (error) { toast(error.message, true); }
});
$('#bookmarklet').addEventListener('click', (event) => {
  event.preventDefault();
  toast('Glisse ce bouton dans ta barre de favoris');
});
$('#bookmarklet-code').addEventListener('focus', (event) => event.target.select());

function download(filename, content, type) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const link = h('a', { href: url, download: filename });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
const today = () => new Date().toISOString().slice(0, 10);

$('#export-html').addEventListener('click', () => download(`favzy-${today()}.html`, buildNetscape(state.bookmarks), 'text/html'));
$('#export-json').addEventListener('click', () =>
  download(`favzy-${today()}.json`, JSON.stringify({ version: 2, primaryTags: state.primaryTags, bookmarks: state.bookmarks }, null, 2), 'application/json'));

$('#import-file').addEventListener('change', async (event) => {
  const input = event.target;
  const file = input.files[0];
  if (!file) return;
  try {
    const text = await file.text();
    let items;
    let primaryTags;
    if (/\.json$/i.test(file.name)) {
      const parsed = JSON.parse(text);
      items = Array.isArray(parsed) ? parsed : parsed.bookmarks;
      primaryTags = Array.isArray(parsed.primaryTags) ? parsed.primaryTags : undefined;
    } else {
      items = parseNetscape(text);
    }
    if (!Array.isArray(items) || !items.length) throw new Error('Aucun marque-page trouvé dans ce fichier');

    toast(`Import de ${items.length} marque-pages en cours…`);
    let added = 0;
    let skipped = 0;
    for (let start = 0; start < items.length; start += 1000) {
      const result = await api('/api/bookmarks', { method: 'POST', body: { op: 'import', bookmarks: items.slice(start, start + 1000), primaryTags } });
      added += result.added;
      skipped += result.skipped;
      applyData(result);
    }
    render();
    tools.close();
    toast(`${added} ajouté${added > 1 ? 's' : ''}, ${skipped} ignoré${skipped > 1 ? 's' : ''} (doublons ou adresses invalides)`);
  } catch (e) {
    if (e.status !== 401) toast(e.message || 'Import impossible', true);
  } finally {
    input.value = '';
  }
});

// --- Démarrage ----------------------------------------------------------------

loadAll().catch((e) => {
  if (e.status === 401) return; // l'écran de connexion est déjà affiché
  showApp();
  $('#empty').hidden = false;
  $('#empty').textContent = e.message;
});
