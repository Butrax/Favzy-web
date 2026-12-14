// Tests de l'API avec un GitHub simulé en mémoire : `npm test` (aucun réseau, aucune dépendance).
import assert from 'node:assert/strict';
import { beforeEach, describe, test } from 'node:test';

process.env.APP_PASSWORD = 'mot-de-passe-test';
process.env.SESSION_SECRET = 'secret-de-test-assez-long-0123456789';
process.env.GITHUB_TOKEN = 'ghp_fake';
process.env.GITHUB_REPO = 'moi/favzy-stock';

const { default: login } = await import('../api/login.js');
const { default: logout } = await import('../api/logout.js');
const { default: bookmarks } = await import('../api/bookmarks.js');
const { default: title } = await import('../api/title.js');
const { createSessionToken, verifySessionToken } = await import('../api/_lib/auth.js');
const { isPrivateIp, extractMeta } = await import('../api/_lib/safe-fetch.js');
const { normalizeUrl } = await import('../api/_lib/bookmarks.js');

// --- GitHub simulé -----------------------------------------------------------------
let store; // fichier historique bookmarks.json
let extraStores = new Map(); // autres fichiers JSON
let beforePut; // hook pour simuler une écriture concurrente
let repoExists;
let counter;

function fakeFetch(url, init = {}) {
  const { pathname } = new URL(url);
  const json = (status, body) => new Response(JSON.stringify(body), { status });
  if (pathname === '/repos/moi/favzy-stock') return json(repoExists ? 200 : 404, {});
  if (pathname === '/repos/moi/favzy-stock/contents') {
    if (init.method === 'GET') {
      const files = [...(store ? [{ name: 'bookmarks.json', type: 'file', size: store.text.length }] : []), ...[...extraStores].map(([name, item]) => ({ name, type: 'file', size: item.text.length }))];
      return json(200, files);
    }
  }
  if (pathname.startsWith('/repos/moi/favzy-stock/contents/')) {
    const name = decodeURIComponent(pathname.split('/').pop());
    let current = name === 'bookmarks.json' ? store : extraStores.get(name);
    if (init.method === 'GET') {
      if (!current) return json(404, { message: 'Not Found' });
      return json(200, { content: Buffer.from(current.text).toString('base64') + '\n', encoding: 'base64', sha: current.sha });
    }
    if (init.method === 'PUT') {
      beforePut?.();
      current = name === 'bookmarks.json' ? store : extraStores.get(name);
      const body = JSON.parse(init.body);
      if ((current?.sha ?? undefined) !== body.sha) return json(current ? 409 : 422, { message: 'conflict' });
      const next = { text: Buffer.from(body.content, 'base64').toString('utf8'), sha: `sha${++counter}` };
      if (name === 'bookmarks.json') store = next; else extraStores.set(name, next);
      return json(200, { content: { sha: next.sha } });
    }
    if (init.method === 'DELETE') {
      if (!current || current.sha !== JSON.parse(init.body).sha) return json(409, { message: 'conflict' });
      if (name === 'bookmarks.json') store = null; else extraStores.delete(name);
      return json(200, {});
    }
  }
  return json(500, { message: `inattendu : ${init.method} ${pathname}` });
}
globalThis.fetch = fakeFetch;

// --- Requêtes / réponses factices -----------------------------------------------------
function call(handler, { method = 'GET', url = '/', body, cookie, headers = {} } = {}) {
  const req = { method, url, body, headers: { host: 'favzy.test', ...(cookie ? { cookie } : {}), ...headers } };
  return new Promise((resolve) => {
    const res = {
      statusCode: 200,
      headers: {},
      setHeader(key, value) { this.headers[key.toLowerCase()] = value; },
      end(text) { resolve({ status: this.statusCode, headers: this.headers, json: text ? JSON.parse(text) : null }); },
    };
    handler(req, res);
  });
}

const session = () => `favzy_session=${createSessionToken()}`;
const saved = () => JSON.parse(store.text).bookmarks;

beforeEach(() => {
  store = null;
  extraStores = new Map();
  beforePut = null;
  repoExists = true;
  counter = 0;
});

describe('authentification', () => {
  test('refuse les requêtes sans cookie', async () => {
    assert.equal((await call(bookmarks)).status, 401);
    assert.equal((await call(title, { url: '/api/title?url=https://example.com' })).status, 401);
  });

  test('refuse un mauvais mot de passe, accepte le bon et pose un cookie sûr', async () => {
    const bad = await call(login, { method: 'POST', body: { password: 'non' } });
    assert.equal(bad.status, 401);
    const ok = await call(login, { method: 'POST', body: { password: 'mot-de-passe-test' }, headers: { 'x-forwarded-proto': 'https' } });
    assert.equal(ok.status, 200);
    const cookie = ok.headers['set-cookie'];
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /SameSite=Strict/);
    assert.match(cookie, /Secure/);
    const token = /favzy_session=([^;]+)/.exec(cookie)[1];
    assert.equal(verifySessionToken(token), true);
  });

  test('refuse un cookie falsifié ou expiré', () => {
    const token = createSessionToken();
    assert.equal(verifySessionToken(token + 'x'), false);
    assert.equal(verifySessionToken('abc.def'), false);
    assert.equal(verifySessionToken(token, Date.now() + 31 * 24 * 3600 * 1000), false);
  });

  test('refuse un POST venant d\'une autre origine', async () => {
    const res = await call(login, { method: 'POST', body: { password: 'mot-de-passe-test' }, headers: { origin: 'https://evil.example' } });
    assert.equal(res.status, 403);
  });

  test('logout efface le cookie', async () => {
    const res = await call(logout, { method: 'POST' });
    assert.match(res.headers['set-cookie'], /Max-Age=0/);
  });
});

describe('marque-pages', () => {
  const post = (body) => call(bookmarks, { method: 'POST', cookie: session(), body });

  test('liste vide quand le fichier n\'existe pas encore', async () => {
    const res = await call(bookmarks, { cookie: session() });
    assert.deepEqual(res.json.bookmarks, []);
    assert.deepEqual(res.json.primaryTags, []);
    assert.equal(res.json.storage.limit, 1_000_000);
    assert.ok(res.json.storage.bytes > 0 && res.json.storage.bytes < 200);
  });

  test('plusieurs fichiers : création, lecture isolée, liste et suppression', async () => {
    const cookie = session();
    let res = await call(bookmarks, { cookie, url: '/api/bookmarks?op=files' });
    assert.deepEqual(res.json.files.map((file) => file.name), ['bookmarks.json']);
    res = await call(bookmarks, { method: 'POST', cookie, body: { op: 'createStore', name: 'travail.json' } });
    assert.equal(res.status, 201);
    assert.equal(res.json.file.name, 'travail.json');
    res = await call(bookmarks, { method: 'POST', cookie, body: { op: 'add', file: 'travail.json', bookmark: { url: 'https://travail.example' } } });
    assert.equal(res.status, 200);
    res = await call(bookmarks, { cookie, url: '/api/bookmarks?file=travail.json' });
    assert.equal(res.json.bookmarks.length, 1);
    res = await call(bookmarks, { cookie });
    assert.equal(res.json.bookmarks.length, 0, 'le fichier historique reste indépendant');
    res = await call(bookmarks, { method: 'POST', cookie, body: { op: 'deleteStore', name: 'travail.json' } });
    assert.equal(res.status, 200);
    assert.equal(res.json.files.length, 1);
  });

  test('suppression du fichier historique : ne recrée pas une entrée fantôme', async () => {
    const cookie = session();
    await call(bookmarks, { method: 'POST', cookie, body: { op: 'add', bookmark: { url: 'https://historique.example' } } });
    await call(bookmarks, { method: 'POST', cookie, body: { op: 'createStore', name: 'autre.json' } });
    const res = await call(bookmarks, { method: 'POST', cookie, body: { op: 'deleteStore', name: 'bookmarks.json' } });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json.files.map((file) => file.name), ['autre.json']);
  });

  test('bibliothèques cachées : accessibles par nom, absentes de la liste et non sélectionnables par défaut', async () => {
    const cookie = session();
    let res = await call(bookmarks, { method: 'POST', cookie, body: { op: 'createStore', name: '.fichiersecret.json' } });
    assert.equal(res.status, 201);
    res = await call(bookmarks, { cookie, url: '/api/bookmarks?op=files' });
    assert.deepEqual(res.json.files.map((file) => file.name), ['bookmarks.json']);
    res = await call(bookmarks, { cookie, url: '/api/bookmarks?file=.fichiersecret.json' });
    assert.equal(res.status, 200);
    res = await call(bookmarks, { method: 'POST', cookie, body: { op: 'add', file: '.fichiersecret.json', bookmark: { url: 'https://secret.example' } } });
    assert.equal(res.status, 200);
    assert.equal(extraStores.get('.fichiersecret.json') !== undefined, true);
  });

  test('nom de fichier de sauvegarde : refuse les chemins', async () => {
    const res = await call(bookmarks, { cookie: session(), url: '/api/bookmarks?file=..%2Fsecret.json' });
    assert.equal(res.status, 400);
  });

  test('erreur claire quand le dépôt est inaccessible', async () => {
    repoExists = false;
    const res = await call(bookmarks, { cookie: session() });
    assert.equal(res.status, 502);
    assert.match(res.json.error, /Dépôt introuvable/);
  });

  test('ajout, modification, favori, suppression', async () => {
    const added = await post({ op: 'add', bookmark: { url: 'https://example.com/a', title: ' Exemple ', tags: 'Dev, outils,dev', folder: 'ignoré' } });
    assert.equal(added.status, 200);
    const [item] = added.json.bookmarks;
    assert.equal(item.title, 'Exemple');
    assert.deepEqual(item.tags, ['Dev', 'outils']); // casse conservée, doublon « dev » fusionné
    assert.equal('folder' in item, false); // les dossiers n'existent plus
    assert.equal(saved().length, 1);

    const updated = await post({ op: 'update', id: item.id, patch: { favorite: true, title: 'Nouveau' } });
    assert.equal(updated.json.bookmarks[0].favorite, true);
    assert.equal(updated.json.bookmarks[0].title, 'Nouveau');

    const deleted = await post({ op: 'delete', id: item.id });
    assert.deepEqual(deleted.json.bookmarks, []);
    assert.equal((await post({ op: 'delete', id: item.id })).status, 404);
  });

  test('détecte les doublons (ancre et utm ignorés) et accepte force', async () => {
    await post({ op: 'add', bookmark: { url: 'https://example.com/page' } });
    const dup = await post({ op: 'add', bookmark: { url: 'https://Example.com/page/?utm_source=x#haut' } });
    assert.equal(dup.status, 409);
    assert.equal(dup.json.duplicate, true);
    const forced = await post({ op: 'add', force: true, bookmark: { url: 'https://example.com/page/?utm_source=x#haut' } });
    assert.equal(forced.json.bookmarks.length, 2);
  });

  test('refuse les URL non http(s)', async () => {
    for (const url of ['javascript:alert(1)', 'file:///etc/passwd', 'pas une url', '']) {
      assert.equal((await post({ op: 'add', bookmark: { url } })).status, 400, url);
    }
  });

  test('import : ignore doublons et entrées invalides', async () => {
    await post({ op: 'add', bookmark: { url: 'https://deja.example/' } });
    const res = await post({
      op: 'import',
      bookmarks: [
        { url: 'https://deja.example', title: 'doublon' },
        { url: 'https://nouveau.example/x', title: 'Nouveau', createdAt: '2020-01-02T00:00:00Z' },
        { url: 'https://nouveau.example/x#a', title: 'doublon interne' },
        { url: 'javascript:void(0)' },
      ],
    });
    assert.equal(res.json.added, 1);
    assert.equal(res.json.skipped, 3);
    assert.equal(res.json.bookmarks.length, 2);
    assert.equal(res.json.bookmarks[0].createdAt, '2020-01-02T00:00:00.000Z');
  });

  test('conflit d\'écriture : relit, rejoue et conserve la modification concurrente', async () => {
    await post({ op: 'add', bookmark: { url: 'https://un.example' } });
    let injected = false;
    beforePut = () => {
      if (injected) return;
      injected = true;
      // Un autre appareil écrit entre notre lecture et notre écriture.
      const data = JSON.parse(store.text);
      data.bookmarks.push({ id: 'autre', url: 'https://autre.example', title: 'Autre', description: '', tags: [], folder: '', favorite: false, createdAt: new Date().toISOString() });
      store = { text: JSON.stringify(data), sha: `sha${++counter}` };
    };
    const res = await post({ op: 'add', bookmark: { url: 'https://deux.example' } });
    assert.equal(res.status, 200);
    const urls = saved().map((b) => b.url);
    assert.ok(urls.includes('https://autre.example'), 'la modification concurrente doit survivre');
    assert.ok(urls.includes('https://deux.example/'));
    assert.ok(urls.includes('https://un.example/'));
  });

  test('tolère un fichier de données contenant simplement []', async () => {
    store = { text: '[]\n', sha: 'init' };
    const res = await post({ op: 'add', bookmark: { url: 'https://example.com' } });
    assert.equal(res.status, 200);
    assert.equal(saved().length, 1);
  });

  test('un tag saisi avec une autre casse reprend l\'écriture existante', async () => {
    await post({ op: 'add', bookmark: { url: 'https://un.example', tags: 'Musique, VST' } });
    const res = await post({ op: 'add', bookmark: { url: 'https://deux.example', tags: 'musique, vst, Nouveau' } });
    assert.deepEqual(res.json.bookmarks[0].tags, ['Musique', 'VST', 'Nouveau']);
    const upd = await post({ op: 'update', id: res.json.bookmarks[0].id, patch: { tags: 'MUSIQUE' } });
    assert.deepEqual(upd.json.bookmarks[0].tags, ['Musique']);
  });

  test('tags principaux : définis parmi les tags des favoris, renvoyés par GET, conservés', async () => {
    await post({ op: 'add', bookmark: { url: 'https://un.example', tags: 'Musique, VST' } });
    await post({ op: 'add', bookmark: { url: 'https://deux.example', tags: 'Sport' } });
    const set = await post({ op: 'primaryTags', tags: ['musique', 'Sport', 'Inconnu', 'SPORT'] });
    assert.equal(set.status, 200);
    assert.deepEqual(set.json.primaryTags, ['Musique', 'Sport']); // casse canonique, inconnu écarté, pas de doublon
    assert.deepEqual(JSON.parse(store.text).primaryTags, ['Musique', 'Sport']);
    const get = await call(bookmarks, { cookie: session() });
    assert.deepEqual(get.json.primaryTags, ['Musique', 'Sport']);
    // une autre opération ne les efface pas
    const next = await post({ op: 'add', bookmark: { url: 'https://trois.example', tags: 'VST' } });
    assert.deepEqual(next.json.primaryTags, ['Musique', 'Sport']);
    assert.equal((await post({ op: 'primaryTags', tags: 'pas une liste' })).status, 400);
    const cleared = await post({ op: 'primaryTags', tags: [] });
    assert.deepEqual(cleared.json.primaryTags, []);
  });

  test('import : restaure les tags principaux d\'un export JSON', async () => {
    const res = await post({
      op: 'import',
      bookmarks: [{ url: 'https://a.example', tags: ['Musique', 'MAO'] }],
      primaryTags: ['Musique', 'Absent'],
    });
    assert.deepEqual(res.json.primaryTags, ['Musique']);
  });

  test('ancien fichier (version 1 avec dossiers) : lu tel quel, dossiers retirés à la prochaine écriture', async () => {
    const old = { version: 1, bookmarks: [{ id: 'x', url: 'https://ancien.example/', title: 'Ancien', description: '', tags: ['dev'], folder: 'Travail', favorite: false, createdAt: '2020-01-01T00:00:00.000Z' }] };
    store = { text: JSON.stringify(old), sha: 'init' };
    const got = await call(bookmarks, { cookie: session() });
    assert.equal(got.json.bookmarks.length, 1);
    assert.deepEqual(got.json.primaryTags, []);
    assert.equal('folder' in got.json.bookmarks[0], false);
    await post({ op: 'add', bookmark: { url: 'https://nouveau.example' } });
    const file = JSON.parse(store.text);
    assert.equal(file.version, 2);
    assert.ok(file.bookmarks.every((b) => !('folder' in b)));
  });

  test('renommer un tag : appliqué à tous les favoris, tag principal suivi, casse seule acceptée', async () => {
    await post({ op: 'add', bookmark: { url: 'https://a.example', tags: 'Musique, VST' } });
    await post({ op: 'add', bookmark: { url: 'https://b.example', tags: 'vst, Sport' } });
    await post({ op: 'add', bookmark: { url: 'https://c.example', tags: 'Sport' } });
    await post({ op: 'primaryTags', tags: ['Sport'] });

    const res = await post({ op: 'renameTag', from: 'VST', to: 'Plugin VST' });
    assert.equal(res.status, 200);
    assert.equal(res.json.renamed, 2);
    assert.equal(res.json.merged, false);
    const tagsOf = (json, url) => json.bookmarks.find((b) => b.url === url).tags;
    assert.deepEqual(tagsOf(res.json, 'https://a.example/'), ['Musique', 'Plugin VST']);
    assert.deepEqual(tagsOf(res.json, 'https://b.example/'), ['Plugin VST', 'Sport']);
    assert.deepEqual(saved().map((b) => b.tags.includes('VST')), [false, false, false]); // rien ne reste de l'ancien nom

    const sport = await post({ op: 'renameTag', from: 'Sport', to: 'Sports' }); // un tag principal reste principal
    assert.equal(sport.json.renamed, 2);
    assert.deepEqual(sport.json.primaryTags, ['Sports']);

    const recase = await post({ op: 'renameTag', from: 'Musique', to: 'musique' });
    assert.deepEqual(tagsOf(recase.json, 'https://a.example/'), ['musique', 'Plugin VST']);
  });

  test('renommer vers un tag existant fusionne les deux, sans doublon, en gardant le statut principal', async () => {
    await post({ op: 'add', bookmark: { url: 'https://a.example', tags: 'Info, Informatique' } });
    await post({ op: 'add', bookmark: { url: 'https://b.example', tags: 'Info' } });
    await post({ op: 'primaryTags', tags: ['Info'] });
    const res = await post({ op: 'renameTag', from: 'Info', to: 'informatique' });
    assert.equal(res.json.merged, true);
    const tagsOf = (url) => res.json.bookmarks.find((b) => b.url === url).tags;
    assert.deepEqual(tagsOf('https://a.example/'), ['Informatique']); // le favori qui avait les deux n'a plus de doublon
    assert.deepEqual(tagsOf('https://b.example/'), ['Informatique']); // l'écriture existante est reprise
    assert.deepEqual(res.json.primaryTags, ['Informatique']);
  });

  test('renommer : erreurs claires et aucune écriture en cas d\'erreur', async () => {
    await post({ op: 'add', bookmark: { url: 'https://a.example', tags: 'Musique' } });
    const before = store.sha;
    assert.equal((await post({ op: 'renameTag', from: 'Absent', to: 'X' })).status, 404);
    assert.equal((await post({ op: 'renameTag', from: 'Musique', to: '   ' })).status, 400);
    assert.equal((await post({ op: 'renameTag', from: 'Musique', to: 'a, b' })).status, 400);
    assert.equal((await post({ op: 'renameTag', from: 'Musique', to: 'Musique' })).status, 400); // aucun changement
    assert.equal(store.sha, before);
  });

  test('ajouter un lot de tags à plusieurs favoris : un seul commit, casse canonique, sans doublon', async () => {
    await post({ op: 'add', bookmark: { url: 'https://a.example', tags: 'Musique' } });
    await post({ op: 'add', bookmark: { url: 'https://b.example', tags: 'Sport' } });
    await post({ op: 'add', bookmark: { url: 'https://c.example' } });
    const all = (await call(bookmarks, { cookie: session() })).json.bookmarks;
    const id = (url) => all.find((b) => b.url === url).id;
    assert.equal(counter, 3);

    const res = await post({ op: 'addTags', ids: [id('https://a.example/'), id('https://b.example/'), 'inconnu'], tags: 'musique, Nouveau, nouveau' });
    assert.equal(res.status, 200);
    assert.equal(res.json.updated, 2);
    const tagsOf = (url) => res.json.bookmarks.find((b) => b.url === url).tags;
    assert.deepEqual(tagsOf('https://a.example/'), ['Musique', 'Nouveau']); // « musique » déjà là : pas de doublon
    assert.deepEqual(tagsOf('https://b.example/'), ['Sport', 'Musique', 'Nouveau']); // écriture existante reprise
    assert.deepEqual(tagsOf('https://c.example/'), []); // non sélectionné : intact
    assert.equal(counter, 4); // un seul commit pour tout le lot

    const again = await post({ op: 'addTags', ids: [id('https://a.example/')], tags: 'Nouveau, MUSIQUE' });
    assert.equal(again.json.updated, 0);
    assert.equal(again.json.unchanged, 1);
    assert.equal(counter, 4); // rien à changer : aucun commit

    assert.equal((await post({ op: 'addTags', ids: [], tags: 'x' })).status, 400);
    assert.equal((await post({ op: 'addTags', tags: 'x' })).status, 400);
    assert.equal((await post({ op: 'addTags', ids: [id('https://a.example/')], tags: ' , ' })).status, 400);

    const many = await post({ op: 'addTags', ids: [id('https://c.example/')], tags: Array.from({ length: 35 }, (_, i) => `t${i}`) });
    assert.equal(many.json.bookmarks.find((b) => b.url === 'https://c.example/').tags.length, 30); // plafond par favori
  });

  test('une opération qui ne change rien ne crée pas de commit', async () => {
    await post({ op: 'add', bookmark: { url: 'https://a.example', tags: 'Musique' } });
    await post({ op: 'primaryTags', tags: ['Musique'] });
    const writes = counter;
    await post({ op: 'primaryTags', tags: ['musique'] }); // même liste
    await post({ op: 'import', bookmarks: [{ url: 'https://a.example' }] }); // doublon seulement
    assert.equal(counter, writes);
  });

  test('description : les retours à la ligne sont conservés (modification comprise)', async () => {
    let res = await post({ op: 'add', bookmark: { url: 'https://multi.example', description: 'ligne 1\r\n  ligne 2  \n\n\n\nligne 4' } });
    assert.equal(res.json.bookmarks[0].description, 'ligne 1\nligne 2\n\nligne 4');
    const id = res.json.bookmarks[0].id;
    res = await post({ op: 'update', id, patch: { description: 'a\nb' } });
    assert.equal(res.json.bookmarks[0].description, 'a\nb');
    assert.equal(res.json.bookmarks[0].title, 'multi.example');
  });

  test('favori sans URL = note : titre ou description requis, jamais de doublon', async () => {
    let res = await post({ op: 'add', bookmark: { title: 'Idée', description: 'à noter\nplus tard', tags: 'Perso' } });
    assert.equal(res.status, 200);
    assert.equal(res.json.bookmarks[0].url, '');
    assert.equal(res.json.bookmarks[0].title, 'Idée');
    // Sans titre : première ligne de la description.
    res = await post({ op: 'add', bookmark: { description: '\n  Liste de courses\nlait' } });
    assert.equal(res.json.bookmarks[0].title, 'Liste de courses');
    // Deux notes identiques : pas de blocage « doublon ».
    res = await post({ op: 'add', bookmark: { title: 'Idée' } });
    assert.equal(res.status, 200);
    assert.equal(res.json.bookmarks.length, 3);
    // Ni titre, ni description, ni URL : refusé, rien n'est écrit.
    const before = store.sha;
    res = await post({ op: 'add', bookmark: { tags: 'x' } });
    assert.equal(res.status, 400);
    assert.equal(store.sha, before);
    // Une URL non vide mais invalide reste refusée.
    res = await post({ op: 'add', bookmark: { url: 'pas une url' } });
    assert.equal(res.status, 400);
  });

  test('note : on peut lui ajouter puis retirer une URL', async () => {
    let res = await post({ op: 'add', bookmark: { title: 'Note', description: 'texte' } });
    const id = res.json.bookmarks[0].id;
    res = await post({ op: 'update', id, patch: { url: 'https://devient-lien.example' } });
    assert.equal(res.json.bookmarks[0].url, 'https://devient-lien.example/');
    res = await post({ op: 'update', id, patch: { url: '', title: '' } });
    assert.equal(res.json.bookmarks[0].url, '');
    assert.equal(res.json.bookmarks[0].title, 'texte');
    // Vider titre, description et URL d'une note : refusé.
    res = await post({ op: 'update', id, patch: { url: '', title: '', description: '' } });
    assert.equal(res.status, 400);
  });

  test('import : les notes sont importées, et réimporter ne les duplique pas', async () => {
    const items = [{ title: 'Note A', description: 'x\ny', tags: ['Perso'] }, { url: 'https://lien.example' }];
    let res = await post({ op: 'import', bookmarks: items });
    assert.equal(res.json.added, 2);
    res = await post({ op: 'import', bookmarks: items });
    assert.equal(res.json.added, 0);
    assert.equal(res.json.skipped, 2);
  });

  test('stockage : la taille est annoncée, et ce qui ferait dépasser 1 Mo est refusé', async () => {
    let res = await post({ op: 'add', bookmark: { url: 'https://un.example', description: 'x'.repeat(1000) } });
    assert.equal(res.json.storage.bytes, Buffer.byteLength(store.text, 'utf8'));
    // Fichier presque plein : ~1 Mo de grosses notes.
    const filler = Array.from({ length: 205 }, (_, i) => ({ id: `n${i}`, url: '', title: `Note ${i}`, description: 'y'.repeat(4900), tags: [], favorite: false, createdAt: '2020-01-01T00:00:00.000Z' }));
    store = { text: JSON.stringify({ version: 2, primaryTags: [], bookmarks: filler }), sha: 'plein' };
    const before = store.sha;
    res = await post({ op: 'add', bookmark: { url: 'https://deux.example', description: 'z'.repeat(1000) } });
    assert.equal(res.status, 413);
    assert.match(res.json.error, /Stockage plein/);
    assert.equal(store.sha, before, 'rien ne doit être écrit');
    // Libérer de la place reste possible.
    res = await post({ op: 'delete', id: 'n0' });
    assert.equal(res.status, 200);
    assert.ok(res.json.storage.bytes < 1_000_000 + 100_000 && res.json.bookmarks.length === 204);
  });

  test('opération inconnue', async () => {
    assert.equal((await post({ op: 'detruire-tout' })).status, 400);
  });
});

describe('protection SSRF', () => {
  test('adresses privées reconnues', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '192.168.0.1', '172.16.5.5', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', '::', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:a00:1', '64:ff9b::7f00:1', '2002:7f00:1::']) {
      assert.equal(isPrivateIp(ip), true, ip);
    }
    for (const ip of ['8.8.8.8', '93.184.216.34', '2606:2800:220:1:248:1893:25c8:1946', '172.32.0.1']) {
      assert.equal(isPrivateIp(ip), false, ip);
    }
  });

  test('/api/title refuse les cibles internes', async () => {
    for (const target of ['http://localhost/', 'http://127.0.0.1/', 'http://[::1]/', 'http://169.254.169.254/latest/meta-data', 'http://intranet/', 'http://user:pw@example.com/', 'http://example.com:6379/', 'http://monserveur.local/']) {
      const res = await call(title, { cookie: session(), url: `/api/title?url=${encodeURIComponent(target)}` });
      assert.equal(res.status, 400, target);
    }
  });

  test('extraction du titre et de la description', () => {
    const html = Buffer.from('<html><head><TITLE>\n  Caf&eacute; &amp; Co &#39;test&#39;\n</TITLE><meta property="og:description" content="Une &quot;description&quot;"></head></html>');
    const meta = extractMeta(html, 'text/html; charset=utf-8', new URL('https://example.com'));
    assert.equal(meta.title, "Caf&eacute; & Co 'test'"); // entités nommées rares : volontairement non résolues
    assert.equal(meta.description, 'Une "description"');
  });
});

test('normalizeUrl', () => {
  assert.equal(normalizeUrl('https://Example.com/'), 'https://example.com');
  assert.equal(normalizeUrl('https://example.com/a/?utm_medium=x&id=3#top'), 'https://example.com/a/?id=3');
});
