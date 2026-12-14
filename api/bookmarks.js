import { requireAuth } from './_lib/auth.js';
import { addBookmark, addTagsToBookmarks, deleteBookmark, importBookmarks, renameTag, setPrimaryTags, updateBookmark } from './_lib/bookmarks.js';
import { createStore, deleteStore, listStores, mutate, readStore, storageInfo } from './_lib/github.js';
import { HttpError, readJson, send, sendError, sameOrigin } from './_lib/http.js';

const short = (text) => String(text ?? '').slice(0, 60);

export default async function handler(req, res) {
  try {
    if (!requireAuth(req, res)) return;

    if (req.method === 'GET') {
      const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
      if (url.searchParams.get('op') === 'files') return send(res, 200, { files: await listStores() });
      const file = url.searchParams.get('file') || null;
      const { data } = await readStore(file);
      return send(res, 200, { file, bookmarks: data.bookmarks, primaryTags: data.primaryTags, storage: storageInfo(data) });
    }

    if (req.method !== 'POST') {
      res.setHeader('Allow', 'GET, POST');
      throw new HttpError(405, 'Méthode non autorisée');
    }
    if (!sameOrigin(req)) throw new HttpError(403, 'Origine refusée');

    const body = await readJson(req);
    if (body.op === 'createStore') return send(res, 201, { file: await createStore(body.name), files: await listStores() });
    if (body.op === 'deleteStore') return send(res, 200, { deleted: await deleteStore(body.name), files: await listStores() });

    const file = typeof body.file === 'string' ? body.file : null;
    const force = body.force === true;
    let message;
    let change;

    switch (body.op) {
      case 'add':
        message = `Ajout : ${short(body.bookmark?.title || body.bookmark?.url || body.bookmark?.description || 'note')}`;
        change = (data) => addBookmark(data, body.bookmark, { force });
        break;
      case 'update':
        message = `Modification : ${short(body.id)}`;
        change = (data) => updateBookmark(data, body.id, body.patch, { force });
        break;
      case 'delete':
        message = `Suppression : ${short(body.id)}`;
        change = (data) => deleteBookmark(data, body.id);
        break;
      case 'primaryTags':
        message = 'Tags principaux';
        change = (data) => setPrimaryTags(data, body.tags);
        break;
      case 'addTags':
        message = `Ajout de tags à ${Array.isArray(body.ids) ? body.ids.length : 0} favoris`;
        change = (data) => addTagsToBookmarks(data, body.ids, body.tags);
        break;
      case 'renameTag':
        message = `Tag renommé : ${short(body.from)} → ${short(body.to)}`;
        change = (data) => renameTag(data, body.from, body.to);
        break;
      case 'import':
        message = `Import de ${Array.isArray(body.bookmarks) ? body.bookmarks.length : 0} marque-pages`;
        change = (data) => {
          const result = importBookmarks(data, body.bookmarks);
          // Restauration d'un export JSON : on ajoute les tags principaux qui y figuraient.
          if (Array.isArray(body.primaryTags)) setPrimaryTags(data, [...data.primaryTags, ...body.primaryTags]);
          return result;
        };
        break;
      default:
        throw new HttpError(400, 'Opération inconnue');
    }

    const { data, result } = await mutate(change, message, 4, file);
    const extra = ['import', 'renameTag', 'addTags'].includes(body.op) ? result : {};
    send(res, 200, { file, bookmarks: data.bookmarks, primaryTags: data.primaryTags, storage: storageInfo(data), ...extra });
  } catch (error) {
    sendError(res, error);
  }
}
