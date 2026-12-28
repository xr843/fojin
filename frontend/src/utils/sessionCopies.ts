import type { ChatMessageItem } from "../api/client";

/**
 * 在读者自己的浏览器里（IndexedDB）留一份看过的对话。
 *
 * 大陆线路上读旧对话常常超时（2026-12-28 核查：30 天 278 次，服务器全部正常返回）。有了这一份，
 * 再打开看过的对话时先显示它，同时照旧向服务器取最新的；取不到也不至于一片空白。
 *
 * 只是兜底：任何一步失败（无痕模式、存储满、浏览器不支持）都当作「没有这一份」。
 * 对话是私人内容，退出登录或登录态失效时整库清空（authStore.logout），键里也带用户编号。
 */
export interface SessionCopy {
  messages: ChatMessageItem[];
  hasOlder: boolean;
}

const DB_NAME = "fojin-chat-copies";
const STORE = "sessions";
const MAX_COPIES = 30;
/** 与服务器一页的条数一致：再早的消息由「加载更早」按页去取，多存会和分页对不上。 */
const MAX_MESSAGES = 50;
/** 个别浏览器打开 IndexedDB 会一直不回应；等久了就当没有，不能拖住联网那一路。 */
const READ_WAIT_MS = 400;

const keyOf = (userId: number, sessionId: number) => `${userId}:${sessionId}`;

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore(STORE, { keyPath: "key" }).createIndex("savedAt", "savedAt");
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error("blocked"));
  });
}

/** 开库 → 在一个事务里做事 → 事务完成后关库。出任何错都返回 null。 */
async function withStore<T>(mode: IDBTransactionMode, work: (store: IDBObjectStore) => IDBRequest<T> | void): Promise<T | null> {
  if (typeof indexedDB === "undefined") return null;
  try {
    const db = await openDb();
    try {
      return await new Promise<T | null>((resolve, reject) => {
        const tx = db.transaction(STORE, mode);
        const req = work(tx.objectStore(STORE));
        tx.oncomplete = () => resolve(req ? (req.result ?? null) : null);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

export async function readSessionCopy(userId: number, sessionId: number): Promise<SessionCopy | null> {
  const row = await Promise.race([
    withStore<SessionCopy>("readonly", (s) => s.get(keyOf(userId, sessionId)) as IDBRequest<SessionCopy>),
    new Promise<null>((r) => setTimeout(() => r(null), READ_WAIT_MS)),
  ]);
  if (!row || !Array.isArray(row.messages) || row.messages.length === 0) return null;
  return { messages: row.messages, hasOlder: !!row.hasOlder };
}

export async function saveSessionCopy(userId: number, sessionId: number, messages: ChatMessageItem[], hasOlder: boolean): Promise<void> {
  // 只存服务器也有的字段：检索进度、思考片段、耗时这些只属于生成那一刻。
  const kept = messages.slice(-MAX_MESSAGES).map((m) => ({
    id: m.id, role: m.role, content: m.content, sources: m.sources,
    trust_status: m.trust_status, feedback: m.feedback, created_at: m.created_at,
  }));
  await withStore("readwrite", (store) => {
    store.put({
      key: keyOf(userId, sessionId), messages: kept, hasOlder: hasOlder || messages.length > MAX_MESSAGES, savedAt: Date.now(),
    });
    // 只留最近的 MAX_COPIES 份：按保存时间从新到旧走，超出的删掉。
    let seen = 0;
    store.index("savedAt").openCursor(null, "prev").onsuccess = (e) => {
      const cursor = (e.target as IDBRequest<IDBCursorWithValue | null>).result;
      if (!cursor) return;
      if (++seen > MAX_COPIES) cursor.delete();
      cursor.continue();
    };
  });
}

export async function removeSessionCopy(userId: number, sessionId: number): Promise<void> {
  await withStore("readwrite", (s) => { s.delete(keyOf(userId, sessionId)); });
}

export async function clearSessionCopies(): Promise<void> {
  await withStore("readwrite", (s) => { s.clear(); });
}
