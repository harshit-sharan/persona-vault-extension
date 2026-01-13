// content-chatgpt.js
// Real-time banner updates for vault lock/unlock (from popup) via chrome.storage.onChanged.
// Also captures chat deltas and proposes memories (via SW).

let bannerEl = null;
const seen = new Set();
let scheduled = false;
let lastSentAt = 0;

let vaultUnlockedCached = false;

function normalizeText(t) {
  return (t || "").replace(/\s+/g, " ").trim();
}

function hashKey(role, text) {
  return `${role}:${text.slice(0, 300)}`;
}

function ensureBanner() {
  if (bannerEl) return bannerEl;
  bannerEl = document.createElement("div");
  bannerEl.style.cssText = `
    position: fixed; bottom: 16px; left: 16px; z-index: 999999;
    background: white; border: 1px solid #ddd; border-radius: 12px;
    padding: 8px 10px; box-shadow: 0 6px 20px rgba(0,0,0,0.12);
    font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
    font-size: 12px; max-width: 360px;
  `;
  bannerEl.innerHTML = `
    <div style="display:flex; gap:8px; align-items:center; justify-content:space-between;">
      <div><b>Persona Vault</b> <span id="pv-status">…</span></div>
      <button id="pv-help" style="padding:3px 8px; border-radius:10px; border:1px solid #ddd; background:#fff; cursor:pointer;">?</button>
    </div>
    <div id="pv-detail" style="margin-top:6px; color:#444;"></div>
  `;
  document.body.appendChild(bannerEl);

  bannerEl.querySelector("#pv-help").addEventListener("click", () => {
    const d = bannerEl.querySelector("#pv-detail");
    d.textContent = vaultUnlockedCached
      ? "Vault unlocked: new memory proposals will be stored."
      : "Vault locked: chats can be captured, but proposals are not stored. Unlock in the extension popup.";
  });

  updateBannerState("ready");
  return bannerEl;
}

function updateBannerState(activityText) {
  // activityText is like: "ready", "capturing", "stored +2", "not storing", etc.
  ensureBanner();
  const status = bannerEl.querySelector("#pv-status");
  const detail = bannerEl.querySelector("#pv-detail");

  if (!vaultUnlockedCached) {
    status.textContent = `vault locked`;
    detail.textContent = `Not storing new memories. (${activityText || "idle"})`;
  } else {
    status.textContent = `unlocked`;
    detail.textContent = `${activityText || "idle"}`;
  }
}

async function refreshVaultFlag() {
  const { vaultUnlocked = false } = await chrome.storage.local.get(["vaultUnlocked"]);
  vaultUnlockedCached = !!vaultUnlocked;
  updateBannerState("ready");
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes.vaultUnlocked) {
    vaultUnlockedCached = !!changes.vaultUnlocked.newValue;
    updateBannerState("ready"); // <-- realtime UI update
  }
});

// Try best-effort extraction from multiple ChatGPT UI shapes
function extractMessages() {
  const out = [];

  // Preferred selector (often present)
  const roleNodes = document.querySelectorAll("[data-message-author-role]");
  if (roleNodes?.length) {
    for (const node of roleNodes) {
      const role = node.getAttribute("data-message-author-role"); // user/assistant
      const text = normalizeText(node.innerText);
      if (!text) continue;

      const key = hashKey(role, text);
      if (seen.has(key)) continue;
      seen.add(key);

      out.push({ role, text, ts: Date.now() });
    }
    return out;
  }

  // Fallback
  const turns = document.querySelectorAll('[data-testid="conversation-turn"], article');
  for (const t of turns) {
    const text = normalizeText(t.innerText);
    if (!text) continue;
    const role = "assistant"; // unknown; keep as assistant to avoid extracting user facts incorrectly
    const key = hashKey(role, text);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ role, text, ts: Date.now() });
  }

  return out;
}

async function tick() {
  scheduled = false;

  const now = Date.now();
  if (now - lastSentAt < 400) return;

  const messages = extractMessages();
  if (!messages.length) return;

  lastSentAt = now;
  updateBannerState(`capturing (${messages.length})…`);

  try {
    const res = await chrome.runtime.sendMessage({ type: "CHAT_APPEND", messages });

    if (res?.ok) {
      if (typeof res.created === "number") {
        updateBannerState(`captured; proposed +${res.created}`);
      } else {
        updateBannerState(`captured`);
      }
    } else {
      updateBannerState(`not storing (${res?.error || "unknown"})`);
    }
  } catch (e) {
    updateBannerState("capture error (reload tab)");
  }
}

const obs = new MutationObserver(() => {
  if (scheduled) return;
  scheduled = true;
  setTimeout(tick, 250);
});

obs.observe(document.documentElement, { childList: true, subtree: true });

// init
ensureBanner();
refreshVaultFlag();
tick();
