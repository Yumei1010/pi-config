import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { hashText } from "./document.ts";
import type { MemoryIndex } from "./indexing.ts";

export const databasePath = (file: string): string => join(dirname(file), "memory.sqlite");
export const discardDatabase = (file: string): void => rmSync(databasePath(file), { force: true });
export function sourceId(file: string): string {
  const path = resolve(file);
  return hashText(process.platform === "win32" ? path.toLowerCase() : path);
}

/** Short-lived connections avoid leaked file handles across /reload and /new. */
function withDatabase<T>(file: string, action: (db: DatabaseSync) => T): T {
  mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(databasePath(file));
  try {
    const version = Number(db.prepare("PRAGMA user_version").get()?.user_version ?? 0);
    if (version !== 0 && version !== 1) throw new Error("未知的记忆数据库版本，请升级插件或重建缓存");
    db.exec(`PRAGMA busy_timeout=1500; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS sources (
        id TEXT PRIMARY KEY, path TEXT NOT NULL, scope TEXT NOT NULL, fingerprint TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS chunks (
        source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
        id TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(source_id,id)
      );
      CREATE TABLE IF NOT EXISTS embeddings (
        source_id TEXT NOT NULL, chunk_id TEXT NOT NULL, model_key TEXT NOT NULL,
        dimensions INTEGER NOT NULL, vector BLOB NOT NULL,
        PRIMARY KEY(source_id,chunk_id,model_key),
        FOREIGN KEY(source_id,chunk_id) REFERENCES chunks(source_id,id) ON DELETE CASCADE
      );
      PRAGMA user_version=1;`);
    return action(db);
  } finally { db.close(); }
}

/** Replace a source's snapshot atomically; unchanged chunks retain their vectors. */
export function syncSource(index: MemoryIndex): void {
  withDatabase(index.sourcePath, (db) => {
    const source = sourceId(index.sourcePath);
    const fingerprint = hashText(JSON.stringify(index.chunks));
    db.exec("BEGIN IMMEDIATE");
    try {
      const old = db.prepare("SELECT fingerprint FROM sources WHERE id=?").get(source);
      if (old?.fingerprint !== fingerprint) {
        db.prepare(`INSERT INTO sources VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET
          path=excluded.path, scope=excluded.scope, fingerprint=excluded.fingerprint`)
          .run(source, index.sourcePath, index.scope, fingerprint);
        const ids = new Set(index.chunks.map((chunk) => chunk.id));
        const remove = db.prepare("DELETE FROM chunks WHERE source_id=? AND id=?");
        for (const row of db.prepare("SELECT id FROM chunks WHERE source_id=?").all(source)) {
          if (!ids.has(String(row.id))) remove.run(source, row.id);
        }
        const put = db.prepare(`INSERT INTO chunks VALUES (?,?,?) ON CONFLICT(source_id,id)
          DO UPDATE SET payload=excluded.payload`);
        for (const chunk of index.chunks) put.run(source, chunk.id, JSON.stringify(chunk));
      }
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  });
}

export function readVectors(index: MemoryIndex, modelKey: string): Map<string, number[]> {
  if (!index.chunks.length || !existsSync(databasePath(index.sourcePath))) return new Map();
  const db = new DatabaseSync(databasePath(index.sourcePath), { readOnly: true });
  try {
    const result = new Map<string, number[]>();
    const live = new Set(index.chunks.map((chunk) => chunk.id));
    for (const row of db.prepare("SELECT chunk_id,dimensions,vector FROM embeddings WHERE source_id=? AND model_key=?")
      .all(sourceId(index.sourcePath), modelKey)) {
      if (!live.has(String(row.chunk_id)) || !(row.vector instanceof Uint8Array) || row.vector.byteLength !== Number(row.dimensions) * 4) continue;
      const bytes = Buffer.from(row.vector);
      const vector = Array.from({ length: Number(row.dimensions) }, (_, i) => bytes.readFloatLE(i * 4));
      if (vector.every(Number.isFinite)) result.set(String(row.chunk_id), vector);
    }
    return result;
  } finally { db.close(); }
}

/** Only update existing chunks: an asynchronous response cannot resurrect deleted memory. */
export function saveVectors(index: MemoryIndex, modelKey: string, vectors: Array<{ id: string; vector: number[] }>): void {
  if (!vectors.length || !existsSync(databasePath(index.sourcePath))) return;
  withDatabase(index.sourcePath, (db) => {
    const statement = db.prepare(`INSERT INTO embeddings(source_id,chunk_id,model_key,dimensions,vector)
      SELECT ?,?,?,?,? WHERE EXISTS (SELECT 1 FROM chunks WHERE source_id=? AND id=?)
      ON CONFLICT(source_id,chunk_id,model_key) DO UPDATE SET dimensions=excluded.dimensions, vector=excluded.vector`);
    const source = sourceId(index.sourcePath);
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const { id, vector } of vectors) {
        const bytes = Buffer.alloc(vector.length * 4);
        vector.forEach((value, i) => bytes.writeFloatLE(value, i * 4));
        statement.run(source, id, modelKey, vector.length, bytes, source, id);
      }
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  });
}
