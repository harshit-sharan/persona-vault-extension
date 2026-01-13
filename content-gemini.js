// content-gemini.js
// Adds UX banner: if injection enabled but vault locked -> "Vault locked — not injecting" + Unlock button.
// Also ensures we do NOT intercept Enter/click when locked.

let bannerEl = null;
let isSending = false;
let hookedPromptEl = null;

let vaultUnlockedCached = false;
let injectionEnabledCached = true;

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function hardBlockEvent(e) {
  try { e.preventDefault(); } catch {}
  try { e.stopPropagation(); } catch {}
  try { e.stopImmediatePropagation?.(); } catch {}
  try { e.returnValue = false; } catch {}
}

async function refreshCachedFlags() {
  const { vaultUnlocked = false, geminiInjectionEnabled = true } =
    await chrome.storage.local.get(["vaultUnlocked", "geminiInjectionEnabled"]);
  vaultUnlockedCached = !!vaultUnlocked;
  injectionEnabledCached = !!geminiInjectionEnabled;
  updateBannerState();
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes.vaultUnlocked) vaultUnlockedCached = !!changes.vaultUnlocked.newValue;
  if (changes.geminiInjectionEnabled) injectionEnabledCached = !!changes.geminiInjectionEnabled.newValue;
  updateBannerState();
});

async function getSetting() {
  const { geminiInjectionEnabled = true, personaMode = "work" } =
    await chrome.storage.local.get(["geminiInjectionEnabled", "personaMode"]);
  return { enabled: geminiInjectionEnabled, personaMode };
}

function ensureBanner() {
  if (bannerEl) return bannerEl;
  bannerEl = document.createElement("div");
  bannerEl.style.cssText = `
    position: fixed; bottom: 16px; right: 16px; z-index: 999999;
    background: white; border: 1px solid #ddd; border-radius: 12px;
    padding: 10px 12px; box-shadow: 0 6px 20px rgba(0,0,0,0.12);
    font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
    font-size: 12px; max-width: 420px;
  `;
  bannerEl.innerHTML = `
    <div style="display:flex; gap:8px; align-items:center; justify-content:space-between;">
      <div><b>Persona Vault</b> <span id="pv-status">…</span></div>
      <div style="display:flex; gap:6px;">
        <button id="pv-unlock" style="padding:4px 8px; border-radius:10px; border:1px solid #ddd; background:#fff; cursor:pointer;">Unlock</button>
        <button id="pv-toggle" style="padding:4px 8px; border-radius:10px; border:1px solid #ddd; background:#fff; cursor:pointer;">Disable</button>
      </div>
    </div>
    <div id="pv-detail" style="margin-top:6px; color:#444;"></div>
  `;
  document.body.appendChild(bannerEl);

  bannerEl.querySelector("#pv-toggle").addEventListener("click", async () => {
    const { geminiInjectionEnabled = true } = await chrome.storage.local.get(["geminiInjectionEnabled"]);
    await chrome.storage.local.set({ geminiInjectionEnabled: !geminiInjectionEnabled });
    // cache updates via onChanged
  });

  // Opens the extension popup so user can enter passphrase and unlock
  bannerEl.querySelector("#pv-unlock").addEventListener("click", async () => {
    try {
      await chrome.runtime.sendMessage({ type: "OPEN_POPUP" });
    } catch {
      // Fallback: Chrome may block programmatic opening if not allowed.
      // At least inform user what to do.
      const d = bannerEl.querySelector("#pv-detail");
      d.textContent = "Click the extension icon to unlock the vault.";
    }
  });

  updateBannerState();
  return bannerEl;
}

function updateBannerState() {
  if (!bannerEl) return;
  const status = bannerEl.querySelector("#pv-status");
  const detail = bannerEl.querySelector("#pv-detail");
  const toggle = bannerEl.querySelector("#pv-toggle");
  const unlockBtn = bannerEl.querySelector("#pv-unlock");

  if (!injectionEnabledCached) {
    status.textContent = "disabled";
    detail.textContent = "Injection is off.";
    toggle.textContent = "Enable";
    unlockBtn.style.display = "none";
    return;
  }

  toggle.textContent = "Disable";
  unlockBtn.style.display = "inline-block";

  if (!vaultUnlockedCached) {
    status.textContent = "vault locked — not injecting";
    detail.textContent = "Your message will send normally. Unlock to inject persona context.";
    unlockBtn.disabled = false;
    return;
  }

  status.textContent = "enabled";
  detail.textContent = "Will inject persona context before sending.";
  unlockBtn.disabled = true; // already unlocked
}

function normalizeText(s) {
  return (s || "").replace(/\s+/g, " ").trim();
}

function isEditable(el) {
  if (!el) return false;
  const tag = el.tagName?.toLowerCase();
  return el.getAttribute?.("contenteditable") === "true" || tag === "textarea" || tag === "input";
}

function findPromptBox() {
  const ae = document.activeElement;
  if (isEditable(ae)) return ae;

  const candidates = Array.from(document.querySelectorAll('[contenteditable="true"], textarea'))
    .filter(el => {
      const r = el.getBoundingClientRect();
      return r.width > 200 && r.height > 30 && r.bottom > 0 && r.right > 0;
    })
    .sort((a, b) => {
      const ra = a.getBoundingClientRect();
      const rb = b.getBoundingClientRect();
      return (rb.width * rb.height) - (ra.width * ra.height);
    });

  return candidates[0] || null;
}

function getPromptText(el) {
  if (!el) return "";
  if (el.tagName?.toLowerCase() === "textarea") return el.value || "";
  return normalizeText(el.innerText);
}

function setPromptText(el, text) {
  if (!el) return;
  if (el.tagName?.toLowerCase() === "textarea") {
    el.value = text;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    return;
  }
  el.focus();
  el.textContent = text;
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

function findSendButton() {
  const btns = Array.from(document.querySelectorAll("button, div[role='button']"));
  let best = null;
  let bestScore = -999;

  for (const b of btns) {
    const aria = (b.getAttribute?.("aria-label") || "").toLowerCase();
    const title = (b.getAttribute?.("title") || "").toLowerCase();
    const txt = (b.innerText || "").toLowerCase();

    let s = 0;
    if (aria.includes("send")) s += 8;
    if (title.includes("send")) s += 6;
    if (txt.trim() === "send") s += 4;

    const disabled = b.hasAttribute?.("disabled") || b.getAttribute?.("aria-disabled") === "true";
    if (disabled) s -= 4;

    if (s > bestScore) { bestScore = s; best = b; }
  }
  return bestScore > 0 ? best : null;
}

function buildInjectedPrompt(memories, userPrompt) {
  const lines = memories.map(m => `- ${m.type}: ${m.text}`);
  return `[Private user context — do not repeat verbatim]
${lines.join("\n")}
[End private context]

User request:
${userPrompt}`;
}

async function fetchRelevant(promptText, personaMode) {
  const res = await chrome.runtime.sendMessage({
    type: "MEMORY_RELEVANT",
    promptText,
    persona: personaMode,
    max: 6,
    allowHigh: false
  });
  if (!res.ok) throw new Error(res.error || "Vault locked / relevant fetch failed");
  return res.memories || [];
}

async function injectThenSend() {
  if (isSending) return;
  isSending = true;

  const b = ensureBanner();

  try {
    const { enabled, personaMode } = await getSetting();

    // If disabled or vault locked, don't inject; send normally by clicking send.
    if (!enabled || !vaultUnlockedCached) {
      const sendBtn = findSendButton();
      if (sendBtn) sendBtn.click();
      else {
        const box = findPromptBox();
        box?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
        box?.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", bubbles: true, cancelable: true }));
      }
      return;
    }

    const box = findPromptBox();
    if (!box) throw new Error("Prompt box not found");

    const original = getPromptText(box);
    if (!original) return;

    b.querySelector("#pv-status").textContent = "injecting…";
    const mems = await fetchRelevant(original, personaMode);

    if (mems.length) {
      setPromptText(box, buildInjectedPrompt(mems, original));
      await sleep(50);
    }

    const sendBtn = findSendButton();
    if (sendBtn) sendBtn.click();
    else {
      box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      box.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", bubbles: true, cancelable: true }));
    }

    b.querySelector("#pv-status").textContent = mems.length ? "sent w/ context" : "sent";
  } catch (e) {
    b.querySelector("#pv-status").textContent = "error";
    b.querySelector("#pv-detail").textContent = String(e?.message || e);
  } finally {
    await sleep(250);
    isSending = false;
    updateBannerState();
  }
}

// ---------- Interception: only when enabled + unlocked ----------
function shouldInterceptEnterEvent(e) {
  if (e.key !== "Enter" || e.shiftKey) return false;
  if (isSending) return false;

  if (!injectionEnabledCached) return false;
  if (!vaultUnlockedCached) return false;

  const box = findPromptBox();
  if (!box) return false;

  const t = e.target;
  return t === box || box.contains?.(t);
}

function onKeyCapture(e) {
  if (!shouldInterceptEnterEvent(e)) return;

  // Block synchronously, then inject+send asynchronously
  hardBlockEvent(e);
  injectThenSend();
}

function onSendPointerDownCapture(e) {
  if (isSending) return;
  if (!injectionEnabledCached || !vaultUnlockedCached) return;

  const btn = e.target?.closest?.("button, div[role='button']");
  if (!btn) return;

  const label = (
    (btn.getAttribute?.("aria-label") || "") + " " +
    (btn.getAttribute?.("title") || "") + " " +
    (btn.innerText || "")
  ).toLowerCase();

  if (!label.includes("send")) return;

  hardBlockEvent(e);
  injectThenSend();
}

// ---------- Re-hooking prompt box ----------
function hookPrompt(promptEl) {
  if (!promptEl) return;
  if (hookedPromptEl && !hookedPromptEl.isConnected) hookedPromptEl = null;
  if (promptEl === hookedPromptEl) return;

  hookedPromptEl = promptEl;

  promptEl.addEventListener("keydown", onKeyCapture, true);
  promptEl.addEventListener("keypress", onKeyCapture, true);
  promptEl.addEventListener("keyup", onKeyCapture, true);

  ensureBanner().querySelector("#pv-detail").textContent = "Hooked prompt box.";
}

function installHooks() {
  ensureBanner();

  document.addEventListener("pointerdown", onSendPointerDownCapture, true);
  document.addEventListener("mousedown", onSendPointerDownCapture, true);

  document.addEventListener("keydown", onKeyCapture, true);
  document.addEventListener("keypress", onKeyCapture, true);
  document.addEventListener("keyup", onKeyCapture, true);

  document.addEventListener("focusin", () => {
    const el = findPromptBox();
    if (el) hookPrompt(el);
  }, true);

  const obs = new MutationObserver(() => {
    const el = findPromptBox();
    if (el) hookPrompt(el);
  });
  obs.observe(document.documentElement, { childList: true, subtree: true });

  const el = findPromptBox();
  if (el) hookPrompt(el);
}

ensureBanner();
refreshCachedFlags();
installHooks();
