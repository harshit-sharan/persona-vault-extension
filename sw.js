// sw.js (MV3 service worker)
import {
  initVault,
  putRecord,
  listRecords,
  deleteRecord,
  rankMemories,
  uuid
} from "./vault.js";

let vault = null; // {db, key}
let unlocked = false;

/**
 * MV3 FIX:
 * Service workers sleep and lose in-memory variables.
 * Persist unlock state for the browser session using chrome.storage.session.
 */
async function tryAutoUnlockFromSession() {
  if (unlocked && vault) return true;

  const { sessionPassphrase } = await chrome.storage.session.get(["sessionPassphrase"]);
  if (!sessionPassphrase) return false;

  vault = await initVault(sessionPassphrase);
  unlocked = true;

  // Keep UI in sync across tabs/content scripts
  await chrome.storage.local.set({ vaultUnlocked: true });
  return true;
}

// Attempt auto-unlock on SW startup (best effort)
tryAutoUnlockFromSession().catch(() => {});

async function ensureUnlocked() {
  if (unlocked && vault) return;
  const ok = await tryAutoUnlockFromSession();
  if (!ok) throw new Error("Vault locked. Open popup and unlock.");
}

async function getActivePersona() {
  const { personaMode = "work" } = await chrome.storage.local.get(["personaMode"]);
  return String(personaMode || "work").toLowerCase() === "personal" ? "personal" : "work";
}

// ---------- Memory proposal extractor ----------
function normalize(s) {
  return (s || "").replace(/\s+/g, " ").trim();
}

function fingerprint(persona, type, text) {
  return normalize(`${persona}|${type}|${text}`).toLowerCase().slice(0, 500);
}

function extractCandidatesFromUserText(text) {
  const t = normalize(text);

  // Looser patterns: not anchored to end-of-string, handles contractions,
  // and recognizes explicit "remember ..." instructions.
  const candidates = [];

  // Explicit remember commands (strong signal)
  // e.g. "Remember that I prefer concise answers."
  const remember = t.match(/\bremember(?: that)?\b[: ]+(.+)/i);
  if (remember?.[1]) {
    candidates.push({ type: "fact", text: `Remember: ${normalize(remember[1])}` });
  }

  // Preferences
  const prefMatchers = [
    /\bi prefer\b[: ]+(.+)/i,
    /\bi like\b[: ]+(.+)/i,
    /\bplease\b.*\b(always|consistently)\b[: ]+(.+)/i,
    /\bmy preference is\b[: ]+(.+)/i,
    /\bprefer\b[: ]+(.+)/i // catches "Prefer: bullets"
  ];
  for (const re of prefMatchers) {
    const m = t.match(re);
    const val = m?.[2] || m?.[1];
    if (val) candidates.push({ type: "preference", text: `Prefer: ${normalize(val)}` });
  }

  // Facts / profile
  const factMatchers = [
    /\bmy name is\b[: ]+(.+)/i,
    /\bi live in\b[: ]+(.+)/i,
    /\bi am in\b[: ]+(.+)/i,
    /\bi'm in\b[: ]+(.+)/i,
    /\bmy timezone is\b[: ]+(.+)/i,
    /\btimezone\b[: ]+([A-Za-z_\/+-]+.+)/i
  ];
  for (const re of factMatchers) {
    const m = t.match(re);
    if (m?.[1]) candidates.push({ type: "fact", text: normalize(t) });
  }

  // Constraints
  const constraintMatchers = [
    /\bdon['’]?t\b[: ]+(.+)/i,
    /\bavoid\b[: ]+(.+)/i,
    /\bi can['’]?t\b[: ]+(.+)/i,
    /\bdo not\b[: ]+(.+)/i
  ];
  for (const re of constraintMatchers) {
    const m = t.match(re);
    if (m?.[1]) candidates.push({ type: "constraint", text: normalize(t) });
  }

  // Projects
  const projectMatchers = [
    /\bi['’]?m building\b[: ]+(.+)/i,
    /\bi am building\b[: ]+(.+)/i,
    /\bi['’]?m working on\b[: ]+(.+)/i,
    /\bi am working on\b[: ]+(.+)/i,
    /\bwe['’]?re building\b[: ]+(.+)/i,
    /\bwe are building\b[: ]+(.+)/i
  ];
  for (const re of projectMatchers) {
    const m = t.match(re);
    if (m?.[1]) candidates.push({ type: "project", text: `Project: ${normalize(m[1])}` });
  }

  // De-dupe within a single extraction
  const uniq = new Map();
  for (const c of candidates) {
    uniq.set(c.type + "|" + c.text.toLowerCase(), c);
  }
  return [...uniq.values()];
}

async function addProposalsFromChat(messages) {
  await ensureUnlocked();

  const activePersona = await getActivePersona();

  // Only create memories from user messages by default.
  const userTexts = messages
    .filter(m => ["user", "human", "me"].includes(String(m.role || "").toLowerCase()))
    .map(m => m.text);

  if (!userTexts.length) return { created: 0 };

  const existing = await listRecords(vault);
  const existingFP = new Set(existing.map(r => r.fingerprint).filter(Boolean));

  let created = 0;

  for (const ut of userTexts) {
    const cands = extractCandidatesFromUserText(ut);

    for (const c of cands) {
      const fp = fingerprint(activePersona, c.type, c.text);

      const rec = {
        id: uuid(),
        type: c.type,
        text: c.text,
        persona: activePersona,              // ✅ active persona
        sensitivity: "low",
        status: "proposed",
        created_at: Date.now(),
        updated_at: Date.now(),
        source: { app: "chatgpt" },
        fingerprint: fp                      // ✅ persona-aware dedupe
      };

      if (existingFP.has(fp)) continue;
      existingFP.add(fp);

      await putRecord(vault, rec);
      created++;
    }
  }

  return { created, persona: activePersona };
}


// ---------- Message router ----------
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    try {
      if (msg?.type === "OPEN_POPUP") {
        // Best-effort: focus the extension action. May be blocked by Chrome.
        if (chrome.action?.openPopup) {
          await chrome.action.openPopup();
          sendResponse({ ok: true });
        } else {
          sendResponse({ ok: false, error: "openPopup not supported" });
        }
        return;
      }

      if (msg?.type === "VAULT_UNLOCK") {
        vault = await initVault(msg.passphrase);
        unlocked = true;

        // ✅ Persist unlock for this browser session to survive MV3 SW sleep
        await chrome.storage.session.set({ sessionPassphrase: msg.passphrase });

        await chrome.storage.local.set({ vaultUnlocked: true });
        sendResponse({ ok: true });
        return;
      }

      if (msg?.type === "VAULT_LOCK") {
        vault = null;
        unlocked = false;

        // ✅ Clear session unlock
        await chrome.storage.session.remove(["sessionPassphrase"]);

        await chrome.storage.local.set({ vaultUnlocked: false });
        sendResponse({ ok: true });
        return;
      }

      if (msg?.type === "MEMORY_ADD") {
        await ensureUnlocked();
        const rec = {
          id: uuid(),
          type: msg.record.type || "fact",
          text: msg.record.text,
          persona: msg.record.persona || "work",
          sensitivity: msg.record.sensitivity || "low",
          status: "approved",
          created_at: Date.now(),
          updated_at: Date.now(),
          source: msg.record.source || { app: "manual" },
          fingerprint: fingerprint(
            msg.record.persona || "work",
            msg.record.type || "fact",
            msg.record.text || ""
          )
        };
        await putRecord(vault, rec);
        sendResponse({ ok: true, record: rec });
        return;
      }

      if (msg?.type === "MEMORY_LIST") {
        await ensureUnlocked();
        const records = await listRecords(vault);
        sendResponse({ ok: true, records });
        return;
      }

      if (msg?.type === "MEMORY_DELETE") {
        await ensureUnlocked();
        await deleteRecord(vault, msg.id);
        sendResponse({ ok: true });
        return;
      }

      if (msg?.type === "MEMORY_APPROVE") {
        await ensureUnlocked();
        const records = await listRecords(vault);
        const rec = records.find(r => r.id === msg.id);
        if (!rec) throw new Error("Record not found");
        rec.status = "approved";
        rec.updated_at = Date.now();
        await putRecord(vault, rec);
        sendResponse({ ok: true });
        return;
      }

      if (msg?.type === "MEMORY_REJECT") {
        await ensureUnlocked();
        const records = await listRecords(vault);
        const rec = records.find(r => r.id === msg.id);
        if (!rec) throw new Error("Record not found");
        rec.status = "rejected";
        rec.updated_at = Date.now();
        await putRecord(vault, rec);
        sendResponse({ ok: true });
        return;
      }

      if (msg?.type === "MEMORY_RELEVANT") {
        await ensureUnlocked();
        const records = await listRecords(vault);

        const persona = msg.persona || "work";
        const max = msg.max ?? 6;
        const allowHigh = !!msg.allowHigh;

        const filtered = records.filter(r =>
          r.persona === persona &&
          r.status === "approved" &&
          (allowHigh ? true : r.sensitivity !== "high")
        );

        const top = rankMemories(filtered, msg.promptText || "", { max });
        sendResponse({ ok: true, memories: top });
        return;
      }

      // 🔥 Create PROPOSED memories from ChatGPT chat
      if (msg?.type === "CHAT_APPEND") {
        const result = await addProposalsFromChat(msg.messages || []);
        sendResponse({ ok: true, ...result });
        return;
      }

      sendResponse({ ok: false, error: "Unknown message type" });
    } catch (e) {
      sendResponse({ ok: false, error: String(e?.message || e) });
    }
  })();

  return true;
});
