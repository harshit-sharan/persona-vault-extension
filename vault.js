// vault.js
// Minimal encrypted record store using WebCrypto + IndexedDB.
// - Key derived from passphrase via PBKDF2
// - Records encrypted with AES-GCM
// - Stores per-record iv + ciphertext

const DB_NAME = "persona_vault_db";
const DB_VERSION = 1;
const STORE = "records";
const META_STORE = "meta";

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onerror = () => reject(req.error);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: "id" });
      if (!db.objectStoreNames.contains(META_STORE)) db.createObjectStore(META_STORE, { keyPath: "k" });
    };
    req.onsuccess = () => resolve(req.result);
  });
}

function b64(bytes) {
  const bin = String.fromCharCode(...bytes);
  return btoa(bin);
}
function unb64(str) {
  const bin = atob(str);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

async function getOrCreateSalt(db) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(META_STORE, "readwrite");
    const st = tx.objectStore(META_STORE);
    const getReq = st.get("salt");
    getReq.onerror = () => reject(getReq.error);
    getReq.onsuccess = () => {
      if (getReq.result?.v) return resolve(unb64(getReq.result.v));
      const salt = crypto.getRandomValues(new Uint8Array(16));
      const putReq = st.put({ k: "salt", v: b64(salt) });
      putReq.onerror = () => reject(putReq.error);
      putReq.onsuccess = () => resolve(salt);
    };
  });
}

async function deriveKeyFromPassphrase(passphrase, salt) {
  const enc = new TextEncoder();
  const baseKey = await crypto.subtle.importKey(
    "raw",
    enc.encode(passphrase),
    "PBKDF2",
    false,
    ["deriveKey"]
  );

  return crypto.subtle.deriveKey(
    {
      name: "PBKDF2",
      salt,
      iterations: 250_000,
      hash: "SHA-256"
    },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

export async function initVault(passphrase) {
  const db = await openDb();
  const salt = await getOrCreateSalt(db);
  const key = await deriveKeyFromPassphrase(passphrase, salt);
  return { db, key };
}

async function encryptJson(key, obj) {
  const enc = new TextEncoder();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = enc.encode(JSON.stringify(obj));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plaintext)
  );
  return { iv: b64(iv), ct: b64(ciphertext) };
}

async function decryptJson(key, payload) {
  const dec = new TextDecoder();
  const iv = unb64(payload.iv);
  const ct = unb64(payload.ct);
  const plaintext = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ct);
  return JSON.parse(dec.decode(new Uint8Array(plaintext)));
}

export async function putRecord(vault, record) {
  const { db, key } = vault;
  const { iv, ct } = await encryptJson(key, record);
  const wrapped = { id: record.id, iv, ct, updated_at: Date.now() };

  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, "readwrite");
    const st = tx.objectStore(STORE);
    const req = st.put(wrapped);
    req.onerror = () => reject(req.error);
    req.onsuccess = () => resolve(true);
  });
}

export async function listRecords(vault) {
  const { db, key } = vault;
  const wrapped = await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, "readonly");
    const st = tx.objectStore(STORE);
    const req = st.getAll();
    req.onerror = () => reject(req.error);
    req.onsuccess = () => resolve(req.result || []);
  });

  const out = [];
  for (const w of wrapped) {
    try {
      out.push(await decryptJson(key, w));
    } catch {
      // ignore records that fail decryption (wrong passphrase)
    }
  }
  return out.sort((a, b) => (b.updated_at || 0) - (a.updated_at || 0));
}

export async function deleteRecord(vault, id) {
  const { db } = vault;
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, "readwrite");
    const st = tx.objectStore(STORE);
    const req = st.delete(id);
    req.onerror = () => reject(req.error);
    req.onsuccess = () => resolve(true);
  });
}

// Very simple relevance scoring (upgrade later to embeddings)
export function rankMemories(memories, promptText, { max = 6 } = {}) {
  const terms = new Set(
    promptText
      .toLowerCase()
      .split(/[^a-z0-9]+/g)
      .filter(t => t.length >= 3)
  );

  function score(m) {
    const text = (m.text || "").toLowerCase();
    let s = 0;
    for (const t of terms) {
      if (text.includes(t)) s += 2;
    }
    // Always give a baseline to "preference" items
    if (m.type === "preference") s += 3;
    // Downrank high sensitivity
    if (m.sensitivity === "high") s -= 5;
    // Slight recency bonus
    const ageDays = (Date.now() - (m.updated_at || m.created_at || Date.now())) / (1000 * 60 * 60 * 24);
    s += Math.max(0, 2 - ageDays / 30);
    return s;
  }

  return [...memories]
    .filter(m => m.status === "approved")
    .sort((a, b) => score(b) - score(a))
    .slice(0, max);
}

export function uuid() {
  // Simple UUID v4-ish for demo
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, c => {
    const r = (crypto.getRandomValues(new Uint8Array(1))[0] & 15) >> 0;
    const v = c === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}
