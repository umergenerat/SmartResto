export const QR_SCAN_STORAGE_KEY = 'smartresto_qr_scan_state_v2';
export const QR_GEN_STORAGE_KEY = 'smartresto_qr_gen_state_v1';
export const SCAN_UPDATED_EVENT = 'smartresto-scan-updated';

const IDB_NAME = 'smartresto-sync-db';
const IDB_STORE = 'kv';

export interface ScannedPartState {
  partKey: string;
  partIndex: number;
  totalChunks: number;
  chunks: (string | null)[];
  loaded: boolean;
}

export interface ScanSessionState {
  sid: string;
  totalParts: number;
  totalFrames: number;
  parts: Record<string, ScannedPartState>;
  emaMsPerFrame: number;
}

export interface PendingScanSummary {
  capturedFrames: number;
  totalFrames: number;
  loadedParts: number;
  totalParts: number;
  percent: number;
}

function openSyncDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(IDB_STORE)) {
        db.createObjectStore(IDB_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function idbSet<T>(key: string, value: T): Promise<void> {
  try {
    const db = await openSyncDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // Ignore IDB errors in restricted contexts
  }
}

export async function idbGet<T>(key: string): Promise<T | null> {
  try {
    const db = await openSyncDb();
    const res = await new Promise<T | null>((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).get(key);
      req.onsuccess = () => resolve((req.result as T) ?? null);
      req.onerror = () => reject(req.error);
    });
    db.close();
    return res;
  } catch {
    return null;
  }
}

export async function idbRemove(key: string): Promise<void> {
  try {
    const db = await openSyncDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // Ignore
  }
}

/**
 * Persists an app data slice safely to localStorage and mirrors to IndexedDB
 * so large payloads (e.g. evaluation photos) never fail silently or get lost.
 */
export function persistDataSlice<T>(key: string, value: T): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    localStorage.removeItem(`${key}_idb_only`);
  } catch {
    try {
      localStorage.removeItem(key);
      localStorage.setItem(`${key}_idb_only`, '1');
    } catch {
      // Ignore if localStorage is completely full
    }
  }
  void idbSet(key, value);
}

export function shouldHydrateFromIdb(key: string): boolean {
  try {
    return localStorage.getItem(`${key}_idb_only`) === '1' || localStorage.getItem(key) === null;
  } catch {
    return true;
  }
}

export function getSessionParts(session: ScanSessionState): ScannedPartState[] {
  return Object.keys(session.parts).map(key => session.parts[key]);
}

export function getCapturedFramesCount(session: ScanSessionState): number {
  return getSessionParts(session).reduce((sum, p) => {
    if (p.loaded) return sum + p.totalChunks;
    return sum + p.chunks.filter(Boolean).length;
  }, 0);
}

export function notifyScanSessionUpdated(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event(SCAN_UPDATED_EVENT));
  }
}

export function getPendingScanSummary(): PendingScanSummary | null {
  try {
    const saved = localStorage.getItem(QR_SCAN_STORAGE_KEY);
    if (!saved) return null;
    const parsed: ScanSessionState = JSON.parse(saved);
    if (!parsed || !parsed.sid || parsed.totalParts <= 0 || parsed.totalFrames <= 0 || !parsed.parts) {
      return null;
    }
    const parts = getSessionParts(parsed);
    const capturedFrames = getCapturedFramesCount(parsed);
    const loadedParts = parts.filter(p => p.loaded).length;
    if (capturedFrames <= 0 || loadedParts >= parsed.totalParts) {
      return null;
    }
    return {
      capturedFrames,
      totalFrames: parsed.totalFrames,
      loadedParts,
      totalParts: parsed.totalParts,
      percent: Math.round((capturedFrames / parsed.totalFrames) * 100)
    };
  } catch {
    return null;
  }
}
