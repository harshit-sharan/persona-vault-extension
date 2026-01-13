// popup.js
const $ = (id) => document.getElementById(id);

async function send(msg) {
  return chrome.runtime.sendMessage(msg);
}

async function setStatus(text, cls) {
  const el = $("status");
  el.textContent = text;
  el.className = "small " + (cls || "");
}

async function loadInjectionSetting() {
  const { geminiInjectionEnabled = true } = await chrome.storage.local.get(["geminiInjectionEnabled"]);
  return geminiInjectionEnabled;
}

async function toggleInjection() {
  const enabled = await loadInjectionSetting();
  await chrome.storage.local.set({ geminiInjectionEnabled: !enabled });
  $("msg").textContent = `Gemini injection: ${!enabled ? "ON" : "OFF"}`;
}

async function refreshList() {
  const res = await send({ type: "MEMORY_LIST" });
  const list = $("list");
  list.innerHTML = "";
  if (!res.ok) {
    list.innerHTML = `<div class="err">Error: ${res.error}</div>`;
    return;
  }

  const records = res.records || [];
  const proposed = records.filter(r => r.status === "proposed");
  const approved = records.filter(r => r.status === "approved");

  const section = (title) => {
    const h = document.createElement("div");
    h.style.margin = "10px 0 6px";
    h.innerHTML = `<b>${title}</b>`;
    list.appendChild(h);
  };

  if (proposed.length) {
    section(`Proposed (${proposed.length})`);
    for (const m of proposed) {
      const div = document.createElement("div");
      div.className = "mem";
      div.innerHTML = `
        <div><b>${escapeHtml(m.type)}</b> • ${escapeHtml(m.persona)} • <span class="small">${escapeHtml(m.sensitivity)}</span></div>
        <div style="margin-top:6px;">${escapeHtml(m.text)}</div>
        <div class="row" style="margin-top:8px;">
          <button data-approve="${m.id}">Approve</button>
          <button data-reject="${m.id}">Reject</button>
        </div>
      `;
      list.appendChild(div);
    }
  }

  section(`Approved (${approved.length})`);
  for (const m of approved) {
    const div = document.createElement("div");
    div.className = "mem";
    div.innerHTML = `
      <div><b>${escapeHtml(m.type)}</b> • ${escapeHtml(m.persona)} • <span class="small">${escapeHtml(m.sensitivity)}</span></div>
      <div style="margin-top:6px;">${escapeHtml(m.text)}</div>
      <div class="row" style="margin-top:8px;">
        <button data-del="${m.id}">Delete</button>
      </div>
    `;
    list.appendChild(div);
  }

  list.querySelectorAll("button[data-del]").forEach(btn => {
    btn.addEventListener("click", async () => {
      const id = btn.getAttribute("data-del");
      const r = await send({ type: "MEMORY_DELETE", id });
      $("msg").textContent = r.ok ? "Deleted." : `Delete failed: ${r.error}`;
      await refreshList();
    });
  });

  list.querySelectorAll("button[data-approve]").forEach(btn => {
    btn.addEventListener("click", async () => {
      const id = btn.getAttribute("data-approve");
      const r = await send({ type: "MEMORY_APPROVE", id });
      $("msg").textContent = r.ok ? "Approved." : `Approve failed: ${r.error}`;
      await refreshList();
    });
  });

  list.querySelectorAll("button[data-reject]").forEach(btn => {
    btn.addEventListener("click", async () => {
      const id = btn.getAttribute("data-reject");
      const r = await send({ type: "MEMORY_REJECT", id });
      $("msg").textContent = r.ok ? "Rejected." : `Reject failed: ${r.error}`;
      await refreshList();
    });
  });
}

async function loadPersonaMode() {
  const { personaMode = "work" } = await chrome.storage.local.get(["personaMode"]);
  $("activePersona").value = personaMode;

  // ✅ keep manual add persona in sync with active persona
  const personaSelect = document.getElementById("persona");
  if (personaSelect) personaSelect.value = personaMode;
}


$("activePersona").addEventListener("change", async () => {
  const v = $("activePersona").value;
  await chrome.storage.local.set({ personaMode: v });
  $("msg").textContent = `Active persona set to: ${v}`;

  const personaSelect = document.getElementById("persona");
  if (personaSelect) personaSelect.value = v;
});



function escapeHtml(s) {
  return String(s || "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

$("unlock").addEventListener("click", async () => {
  const pass = $("pass").value;
  if (!pass) return setStatus("Enter a passphrase.", "err");
  const res = await send({ type: "VAULT_UNLOCK", passphrase: pass });
  if (res.ok) {
    setStatus("Vault unlocked.", "ok");
    await refreshList();
  } else setStatus(`Unlock failed: ${res.error}`, "err");
});

$("lock").addEventListener("click", async () => {
  const res = await send({ type: "VAULT_LOCK" });
  setStatus(res.ok ? "Vault locked." : `Lock failed: ${res.error}`, res.ok ? "" : "err");
  $("list").innerHTML = "";
});

$("add").addEventListener("click", async () => {
  const text = $("text").value.trim();
  if (!text) { $("msg").textContent = "Enter memory text."; return; }

  const record = {
    text,
    type: $("type").value,
    persona: $("persona").value,
    sensitivity: $("sens").value,
    source: { app: "manual" }
  };
  const res = await send({ type: "MEMORY_ADD", record });
  $("msg").textContent = res.ok ? "Saved." : `Save failed: ${res.error}`;
  if (res.ok) $("text").value = "";
  await refreshList();
});

$("refresh").addEventListener("click", refreshList);
$("toggleGemini").addEventListener("click", toggleInjection);

(async () => {
  const enabled = await loadInjectionSetting();
  $("msg").textContent = `Gemini injection: ${enabled ? "ON" : "OFF"}`;
  setStatus("Locked until you unlock.", "");
  await loadPersonaMode();
})();
