const DB_NAME = "xmas-gift";
const STORE = "drafts";

function openDb() {
  return new Promise((resolve, reject) => {
    if (!window.indexedDB) { reject(new Error("IndexedDB unavailable")); return; }
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE)) request.result.createObjectStore(STORE);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => {
      request.onsuccess = () => request.result.close();
      reject(new Error("IndexedDB blocked"));
    };
  });
}

export function readLocalDraft(key) {
  try {
    return JSON.parse(localStorage.getItem(key) || "null");
  } catch (error) {
    return null;
  }
}

export async function readDraft(key) {
  const local = readLocalDraft(key);
  let db;
  try {
    db = await openDb();
    const saved = await new Promise((resolve, reject) => {
      const request = db.transaction(STORE, "readonly").objectStore(STORE).get(key);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    return saved && (local?.updatedAt || 0) <= (saved.updatedAt || 0) ? saved : local;
  } catch (error) {
    return local;
  } finally {
    if (db) db.close();
  }
}

export async function saveDraft(key, value) {
  let db;
  try {
    db = await openDb();
    await new Promise((resolve, reject) => {
      const transaction = db.transaction(STORE, "readwrite");
      transaction.objectStore(STORE).put(value, key);
      transaction.oncomplete = resolve;
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
    return true;
  } catch (error) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
      return true;
    } catch (fallbackError) {
      return false;
    }
  } finally {
    if (db) db.close();
  }
}
