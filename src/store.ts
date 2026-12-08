// 作業の途中経過を、この端末のブラウザ(IndexedDB)に残す。ページを更新・閉じても、続きから再開できるようにするため。
// サーバーには送らない。写真は別の入れ物(files)に、1枚ずつ保存する。

const DB_NAME = 'slip-reader';
const META = 'meta'; // 項目の中身(写真以外)
const FILES = 'files'; // 写真
const ARCHIVE = 'archive'; // 読み取った伝票の記録(検索用。「全部消して最初から」では消えない)

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 2);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(META)) db.createObjectStore(META, { keyPath: 'id' });
      if (!db.objectStoreNames.contains(FILES)) db.createObjectStore(FILES);
      if (!db.objectStoreNames.contains(ARCHIVE)) db.createObjectStore(ARCHIVE, { keyPath: 'aid' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('保存先を開けませんでした'));
  });
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('保存できませんでした'));
    tx.onabort = () => reject(tx.error ?? new Error('保存できませんでした'));
  });
}

const getAll = <T>(store: IDBObjectStore): Promise<T[]> =>
  new Promise((resolve, reject) => {
    const r = store.getAll();
    r.onsuccess = () => resolve(r.result as T[]);
    r.onerror = () => reject(r.error);
  });

// 項目の中身を、まるごと置き換えて保存する(写真は含めない)
export async function saveMeta<T extends { id: number }>(items: T[]): Promise<void> {
  const db = await open();
  const tx = db.transaction(META, 'readwrite');
  const s = tx.objectStore(META);
  s.clear();
  items.forEach((it) => s.put(it));
  await done(tx);
  db.close();
}

export async function putFile(id: number, file: Blob): Promise<void> {
  const db = await open();
  const tx = db.transaction(FILES, 'readwrite');
  tx.objectStore(FILES).put(file, id);
  await done(tx);
  db.close();
}

export async function deleteFile(id: number): Promise<void> {
  const db = await open();
  const tx = db.transaction(FILES, 'readwrite');
  tx.objectStore(FILES).delete(id);
  await done(tx);
  db.close();
}

export async function loadAll<T extends { id: number }>(): Promise<{ items: T[]; files: Map<number, File> }> {
  const db = await open();
  const tx = db.transaction([META, FILES], 'readonly');
  const items = await getAll<T>(tx.objectStore(META));
  const files = new Map<number, File>();
  const fs = tx.objectStore(FILES);
  await Promise.all(
    items.map(
      (it) =>
        new Promise<void>((resolve) => {
          const r = fs.get(it.id);
          r.onsuccess = () => {
            if (r.result) files.set(it.id, r.result as File);
            resolve();
          };
          r.onerror = () => resolve();
        }),
    ),
  );
  db.close();
  return { items, files };
}

export async function clearAll(): Promise<void> {
  const db = await open();
  const tx = db.transaction([META, FILES], 'readwrite');
  tx.objectStore(META).clear();
  tx.objectStore(FILES).clear();
  await done(tx);
  db.close();
}

// ---- 記録(検索用) ----

// 同じ aid は上書き、新しいものは追加する(消さない)
export async function archivePut<T extends { aid: string }>(list: T[]): Promise<void> {
  if (list.length === 0) return;
  const db = await open();
  const tx = db.transaction(ARCHIVE, 'readwrite');
  list.forEach((r) => tx.objectStore(ARCHIVE).put(r));
  await done(tx);
  db.close();
}

export async function archiveDelete(aids: string[]): Promise<void> {
  if (aids.length === 0) return;
  const db = await open();
  const tx = db.transaction(ARCHIVE, 'readwrite');
  aids.forEach((a) => tx.objectStore(ARCHIVE).delete(a));
  await done(tx);
  db.close();
}

export async function archiveAll<T>(): Promise<T[]> {
  const db = await open();
  const list = await getAll<T>(db.transaction(ARCHIVE, 'readonly').objectStore(ARCHIVE));
  db.close();
  return list;
}

export async function archiveClear(): Promise<void> {
  const db = await open();
  const tx = db.transaction(ARCHIVE, 'readwrite');
  tx.objectStore(ARCHIVE).clear();
  await done(tx);
  db.close();
}
