/* ===========================
   Xpress — app.js (clone di CSVXpressSmart, logica invariata)
   + Listino PDF con immagini: vedi pdf-listino.js (unico aggancio: onTableRendered)
   Fix: decimali con virgola + report smart formattato + tabella stabile
   + Feature: "Sconto Cliente" (flag) che sostituisce sconto1/sconto2/margine mantenendo invariato il prezzo finale
   =========================== */

// Registra il Service Worker (PWA) — update robusto (iOS/Android/Desktop)
// - registra con cache-bust (?v=...)
// - check update ad ogni apertura
// - attiva subito la nuova versione (skipWaiting via message)
// - ricarica automaticamente quando il nuovo SW prende il controllo
if ('serviceWorker' in navigator) {
  // true solo se la pagina è GIÀ controllata: al primissimo avvio non serve reload
  const HAD_CONTROLLER = !!navigator.serviceWorker.controller;
  let swReloading = false;

  // Ricarica per usare subito i nuovi asset:
  // - prima installazione (pagina non controllata): nessun reload a sorpresa;
  // - un solo reload per istanza di pagina;
  // - anti-loop: al massimo un reload automatico ogni 10 secondi.
  function onSwControllerChange() {
    if (!HAD_CONTROLLER || swReloading) return;

    try {
      const last = Number(sessionStorage.getItem('sw_reload_at') || 0);
      if (Date.now() - last < 10000) return;
      sessionStorage.setItem('sw_reload_at', String(Date.now()));
    } catch (_) { /* storage non disponibile: si procede comunque */ }

    swReloading = true;

    // Ricaricare nell'istante esatto del cambio controller fa ripartire la
    // pagina SENZA service worker (registrazione ancora in assestamento):
    // l'app resterebbe senza offline e potrebbe pescare asset dalla cache HTTP.
    // Si attende che la registrazione sia pronta, poi si ricarica.
    const ricarica = () => window.location.reload();
    navigator.serviceWorker.ready.then(() => setTimeout(ricarica, 250)).catch(ricarica);
  }

  // IMPORTANTE: in ascolto PRIMA di registrare. Un SW nuovo con skipWaiting
  // può prendere il controllo mentre register()/update() sono ancora in corso:
  // agganciando l'evento dopo, l'aggiornamento passerebbe inosservato e
  // l'utente resterebbe su CSS/JS vecchi fino al riavvio successivo.
  navigator.serviceWorker.addEventListener('controllerchange', onSwControllerChange);

  window.addEventListener('load', async () => {
    const VER = document.documentElement.getAttribute('data-ver') || 'dev';
    const SW_URL = `service-worker.js?v=${encodeURIComponent(VER)}`;

    try {
      const reg = await navigator.serviceWorker.register(SW_URL);

      // SW già in attesa (installato ma non attivo) -> sbloccalo subito
      if (reg.waiting) {
        try { reg.waiting.postMessage({ type: 'SKIP_WAITING' }); } catch (_) {}
      }

      reg.addEventListener('updatefound', () => {
        const nw = reg.installing;
        if (!nw) return;
        nw.addEventListener('statechange', () => {
          // nuovo SW pronto e c'è già un controller -> forza attivazione
          if (nw.state === 'installed' && navigator.serviceWorker.controller) {
            try { nw.postMessage({ type: 'SKIP_WAITING' }); } catch (_) {}
          }
        });
      });

      try { await reg.update(); } catch (_) {}
    } catch (err) {
      // Nessun SW = app comunque funzionante (solo senza offline)
      console.warn('Service Worker non registrato', err);
    }
  });
}


// Variabili globali
let listino = [];
let articoliAggiunti = [];
// Edizione agenti (file HTML condiviso): listino a prezzi di vendita incorporato
const XPRESS_AGENT = (() => { try { const el = document.getElementById('xpress-agent-package'); return el ? JSON.parse(el.textContent) : null; } catch (e) { return null; } })();
const AGENT_MAX_DISC = XPRESS_AGENT ? Math.max(0, Math.min(100, Number(XPRESS_AGENT.maxDisc) || 0)) : 100;
let autoPopolaCosti = false; // Xpress: di default trasporto/installazione non popolati
let mostraDettagliServizi = true;
let currencySymbol = '€'; // Global variable for currency symbol

// New helper function to format currency values
// Stesso formato dell'Xpress originale (es. 720.00€): solo il simbolo e' configurabile.
function formatCurrency(num, decimals = 2, trim = false) {
  if (!Number.isFinite(num)) return '';
  return `${(Math.round(num * 100) / 100).toFixed(decimals)}${currencySymbol}`;
}
// Make it globally accessible for pdf-listino.js
window.formatCurrency = formatCurrency;

// -------------------- HELPERS NUMERICI (virgola/decimali) --------------------
// parseDec(val) -> number
// Accetta: numeri JS (Excel), stringhe in formato IT/USA/misto.
//   - EU:  "4.380,00" -> 4380   "60,43" -> 60.43   "1.234.567" -> 1234567
//   - USA: "4,380.00" -> 4380   "60.43" -> 60.43   "1,234,567" -> 1234567
//   - IT abbreviato: " 10.850 " -> 10850 (1 separatore + 3 cifre = migliaia)
//   - "" / null / non valido -> 0
// Regole: separatori multipli dello stesso tipo = migliaia; con entrambi i
// tipi l'ULTIMO è il decimale; con un solo separatore + 3 cifre dopo = migliaia.
function parseDec(val) {
  // Se è già un numero (es. da Excel/SheetJS), restituiscilo direttamente
  if (typeof val === 'number') return Number.isFinite(val) ? val : 0;

  let s = String(val ?? '').trim().replace(/\s+/g, '');
  if (!s) return 0;

  const commaCount = (s.match(/,/g) || []).length;
  const dotCount = (s.match(/\./g) || []).length;

  if (commaCount === 0 && dotCount === 0) {
    const n = parseFloat(s);
    return Number.isFinite(n) ? n : 0;
  }

  // Multipli separatori dello stesso tipo: sono separatori migliaia
  if (commaCount > 1 && dotCount === 0) {
    // Es. "1,234,567" formato USA senza decimali
    s = s.replace(/,/g, '');
  } else if (dotCount > 1 && commaCount === 0) {
    // Es. "1.234.567" formato IT senza decimali
    s = s.replace(/\./g, '');
  } else if (commaCount >= 1 && dotCount >= 1) {
    // Entrambi presenti: l'ULTIMO separatore è il decimale, gli altri migliaia
    const lastComma = s.lastIndexOf(',');
    const lastDot = s.lastIndexOf('.');
    if (lastComma > lastDot) {
      // Es. "4.380,00" → "4380.00"
      s = s.replace(/\./g, '').replace(',', '.');
    } else {
      // Es. "4,380.00" → "4380.00"
      s = s.replace(/,/g, '');
    }
  } else {
    // UN solo separatore: ambiguo. Euristica:
    // - "10.850" (3 cifre dopo) → migliaia, formato italiano abbreviato
    // - "60.43" / "60,43" / "1.5" → decimale
    const sep = commaCount > 0 ? ',' : '.';
    const parts = s.split(sep);
    if (parts.length === 2 && parts[1].length === 3 && /^\d+$/.test(parts[1])) {
      // 3 cifre dopo separatore = migliaia (convenzione internazionale)
      s = s.replace(sep, '');
    } else {
      // Decimale: normalizza a punto
      if (sep === ',') s = s.replace(',', '.');
    }
  }

  const n = parseFloat(s);
  return Number.isFinite(n) ? n : 0;
}

function fmtDec(num, decimals = 2, trim = true) {
  if (!Number.isFinite(num)) return '';
  let s = Number(num).toFixed(decimals);
  if (trim) s = s.replace(/\.?0+$/, '');
  return s.replace('.', ',');
}

function roundTwo(num) { return Math.round(num * 100) / 100; }
function clamp(num, min, max) { return Math.max(min, Math.min(max, num)); }

// Mantiene il valore "in digitazione" senza forzare formati mentre scrivi (evita che la virgola venga “mangiata”)
function sanitizeDecimalTyping(str) {
  let s = String(str ?? '');
  // consenti solo numeri, - (inizio), virgola/punto
  s = s.replace(/[^\d,.\-]/g, '');
  // solo un eventuale '-' all’inizio
  s = s.replace(/(?!^)-/g, '');
  // se ci sono più separatori, tieni il primo e rimuovi gli altri
  const firstSep = s.search(/[.,]/);
  if (firstSep !== -1) {
    const head = s.slice(0, firstSep + 1);
    const tail = s.slice(firstSep + 1).replace(/[.,]/g, '');
    s = head + tail;
  }
  return s;
}

// Importi in euro: solo cifre, punto e virgola (migliaia ammesse, es. "1.320,00")
function sanitizeImportoTyping(str) {
  return String(str ?? '').replace(/[^\d,.]/g, '');
}

// -------------------- SICUREZZA OUTPUT --------------------
// I dati arrivano da CSV/Excel dell'utente: vanno inseriti come testo, mai come HTML.
function escapeHtml(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// -------------------- EXPORT FILE (Android-safe) --------------------
// Scarica un file di testo funzionando su Chrome Android, Samsung Internet,
// Firefox Android, iOS Safari e desktop.
// Note importanti:
//  - l'Object URL NON va revocato subito: su Android il download parte in modo
//    asincrono e revocare troppo presto lo annulla (file vuoto / "download fallito");
//  - il bridge nativo window.Android è OPZIONALE: se manca si usa il browser.
function downloadTextFile(filename, text) {
  const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });

  // 1) Bridge app nativa (facoltativo, mai obbligatorio per il web)
  try {
    const bridge = window.Android;
    if (bridge) {
      if (typeof bridge.saveTextFile === 'function') { bridge.saveTextFile(filename, text); return true; }
      if (typeof bridge.saveFile === 'function') { bridge.saveFile(filename, text); return true; }
    }
  } catch (_) { /* bridge assente o non compatibile: si prosegue col browser */ }

  // 2) Percorso standard browser: <a download> + Object URL
  const supportsDownload = typeof document.createElement('a').download !== 'undefined';
  if (supportsDownload) {
    try {
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      link.rel = 'noopener';
      link.style.display = 'none';
      document.body.appendChild(link);
      link.click();

      // Pulizia ritardata: il download deve avere il tempo di partire
      setTimeout(() => {
        try { link.remove(); } catch (_) {}
        try { URL.revokeObjectURL(url); } catch (_) {}
      }, 60000);

      return true;
    } catch (err) {
      console.warn('Download via <a download> non riuscito, provo il fallback:', err);
    }
  }

  // 3) Fallback: apri il contenuto in una nuova scheda (l'utente salva/condivide)
  try {
    const url = URL.createObjectURL(blob);
    const win = window.open(url, '_blank');
    if (!win) window.location.href = url;
    setTimeout(() => { try { URL.revokeObjectURL(url); } catch (_) {} }, 60000);
    return true;
  } catch (err) {
    console.error('Impossibile generare il file:', err);
    alert('Impossibile generare il file su questo browser. Il report resta visibile qui sotto: puoi selezionarlo e copiarlo.');
    return false;
  }
}

// Mostra il report generato in pagina (utile su Android dove il download è silenzioso)
function mostraAnteprimaReport(text) {
  const el = document.getElementById('reportPreview');
  if (!el) return;
  el.textContent = text;
  el.style.display = 'block';
}

// -------------------- WHATSAPP (Android-safe) --------------------
function apriWhatsAppConTesto(testo) {
  // wa.me è l'endpoint ufficiale: su Android apre direttamente l'app WhatsApp
  const url = 'https://wa.me/?text=' + encodeURIComponent(testo);

  try {
    const win = window.open(url, '_blank', 'noopener');
    // popup bloccato (frequente in PWA standalone): naviga nella stessa scheda
    if (!win || win.closed || typeof win.closed === 'undefined') {
      window.location.href = url;
    }
  } catch (_) {
    window.location.href = url;
  }
}

// -------------------- CSV MEMORY (IndexedDB) --------------------
const CSV_DB_NAME = 'xpress_db_v1';
const CSV_STORE = 'kv';
const CSV_KEY = 'last_csv_payload';
const CSV_REMEMBER_KEY = 'xpress_remember_csv_v1';

// Connessione riusata (evita di aprire una connessione IndexedDB per ogni operazione)
let csvDbPromise = null;

function openCsvDB() {
  if (csvDbPromise) return csvDbPromise;

  csvDbPromise = new Promise((resolve, reject) => {
    if (!('indexedDB' in window) || !window.indexedDB) {
      reject(new Error('IndexedDB non disponibile'));
      return;
    }
    const req = indexedDB.open(CSV_DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(CSV_STORE)) db.createObjectStore(CSV_STORE);
    };
    req.onsuccess = () => {
      const db = req.result;
      // se il DB viene chiuso/aggiornato altrove, la prossima apertura riparte pulita
      db.onclose = () => { csvDbPromise = null; };
      db.onversionchange = () => { try { db.close(); } catch (_) {} csvDbPromise = null; };
      resolve(db);
    };
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('IndexedDB bloccato'));
  });

  // in caso di errore (es. modalità privata) permetti un nuovo tentativo
  csvDbPromise.catch(() => { csvDbPromise = null; });

  return csvDbPromise;
}

async function idbSet(key, value) {
  const db = await openCsvDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(CSV_STORE, 'readwrite');
    tx.objectStore(CSV_STORE).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function idbGet(key) {
  const db = await openCsvDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(CSV_STORE, 'readonly');
    const req = tx.objectStore(CSV_STORE).get(key);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbDel(key) {
  const db = await openCsvDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(CSV_STORE, 'readwrite');
    tx.objectStore(CSV_STORE).delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

function csvFingerprintFromFile(file) {
  if (!file) return null;
  return `${file.name}|${file.size}|${file.lastModified}`;
}

function formatDateTime(ts) {
  try { return new Date(ts).toLocaleString('it-IT'); } catch (_) { return ''; }
}

function updateSavedCsvInfoUI(payload) {
  const info = document.getElementById('savedCsvInfo');
  if (!info) return;

  if (!payload || !payload.listino?.length) {
    info.textContent = 'Nessun CSV salvato.';
    return;
  }

  const name = payload.meta?.name ? `“${payload.meta.name}”` : 'CSV';
  const when = payload.savedAt ? formatDateTime(payload.savedAt) : '';
  const rows = payload.listino?.length || 0;

  info.textContent = `Salvato: ${name} • Righe: ${rows}${when ? ' • ' + when : ''}`;
}

async function saveLastCsvPayload({ listinoRows, meta }) {
  const remember = document.getElementById('toggleRememberCSV');
  if (remember && !remember.checked) return;

  const payload = { savedAt: Date.now(), meta: meta || {}, listino: listinoRows || [] };

  try {
    await idbSet(CSV_KEY, payload);
    updateSavedCsvInfoUI(payload);
  } catch (e) {
    console.warn('Impossibile salvare CSV in IndexedDB:', e);
  }
}

async function loadLastCsvPayload() {
  try { return await idbGet(CSV_KEY); }
  catch (e) { console.warn('Impossibile leggere CSV da IndexedDB:', e); return null; }
}

async function clearLastCsvPayload() {
  try { await idbDel(CSV_KEY); }
  catch (e) { console.warn('Impossibile cancellare CSV da IndexedDB:', e); }
  updateSavedCsvInfoUI(null);
}

async function tryAutoLoadSavedCsvOnStart() {
  if (XPRESS_AGENT) { listino = XPRESS_AGENT.listino || []; aggiornaListinoSelect(); return; }
  const payload = await loadLastCsvPayload();
  updateSavedCsvInfoUI(payload);

  if (payload && Array.isArray(payload.listino) && payload.listino.length) {
    listino = payload.listino;
    const err = document.getElementById("csvError");
    if (err) err.style.display = "none";
    aggiornaListinoSelect();
  }
}

function bindCsvMemoryUI() {
  const btnLoad = document.getElementById('btnLoadSavedCSV');
  const btnClear = document.getElementById('btnClearSavedCSV');
  const chkRemember = document.getElementById('toggleRememberCSV');

  // La preferenza "ricorda listino" ora sopravvive alla chiusura dell'app
  if (chkRemember) {
    try {
      const saved = localStorage.getItem(CSV_REMEMBER_KEY);
      if (saved !== null) chkRemember.checked = (saved === '1');
    } catch (_) {}

    chkRemember.addEventListener('change', async () => {
      try { localStorage.setItem(CSV_REMEMBER_KEY, chkRemember.checked ? '1' : '0'); } catch (_) {}

      if (!chkRemember.checked) {
        // privacy: se l'utente disattiva la memoria, il listino salvato viene rimosso subito
        await clearLastCsvPayload();
      } else if (listino.length) {
        await saveLastCsvPayload({ listinoRows: listino, meta: { name: 'listino in uso' } });
      }
    });
  }

  if (btnLoad) {
    btnLoad.addEventListener('click', async () => {
      const payload = await loadLastCsvPayload();
      if (!payload || !payload.listino?.length) {
        alert('Nessun CSV salvato trovato.');
        return;
      }
      listino = payload.listino;
      const err = document.getElementById("csvError");
      if (err) err.style.display = "none";
      aggiornaListinoSelect();
      updateSavedCsvInfoUI(payload);
    });
  }

  if (btnClear) {
    btnClear.addEventListener('click', async () => {
      await clearLastCsvPayload();
      alert('CSV salvato cancellato.');
    });
  }

  loadLastCsvPayload().then(updateSavedCsvInfoUI).catch(() => {});
}

// ALIAS COLONNE — case-insensitive, accetta italiano/inglese/varianti
const LISTINO_ALIASES = {
  codice:             ["codice", "code", "codiceart", "codarticolo", "id"],
  descrizione:        ["descrizione", "description", "desc", "articolo"],
  prezzoLordo:        ["prezzolordo", "prezzo", "prezzo_eur", "price", "importo", "listino", "prezzo lordo"],
  costoTrasporto:     ["costotrasporto", "trasporto", "shipping", "spedizione"],
  costoInstallazione: ["costoinstallazione", "installazione", "installation", "montaggio"],
  famiglia:           ["famiglia", "family", "linea"],
  categoria:          ["categoria", "category", "tipo"],
  pagine:             ["pagine", "pages", "pagina", "page", "catalogo"]
};

// Storage warning ultima normalizzazione (per debug console)
let lastNormalizeWarnings = [];

function pickByAlias(row, aliases) {
  // normalizza chiavi del row: trim + lowercase
  const normRow = {};
  for (const k in row) {
    if (Object.prototype.hasOwnProperty.call(row, k)) {
      normRow[String(k).trim().toLowerCase()] = row[k];
    }
  }
  for (const alias of aliases) {
    const v = normRow[alias];
    if (v !== undefined && v !== null && String(v).trim() !== "") return v;
  }
  return undefined;
}

function normalizeListino(rows) {
  lastNormalizeWarnings = [];
  const out = [];
  rows.forEach((row, idx) => {
    const codiceRaw = pickByAlias(row, LISTINO_ALIASES.codice);
    const prezzoRaw = pickByAlias(row, LISTINO_ALIASES.prezzoLordo);

    // Validazione: codice e prezzo obbligatori
    if (codiceRaw === undefined || prezzoRaw === undefined) {
      lastNormalizeWarnings.push({
        row: idx + 1,
        reason: codiceRaw === undefined ? "manca codice" : "manca prezzo"
      });
      return;
    }

    const codice = String(codiceRaw).trim();
    if (!codice) {
      lastNormalizeWarnings.push({ row: idx + 1, reason: "codice vuoto" });
      return;
    }

    const prezzoLordo = parseDec(String(prezzoRaw));
    if (!isFinite(prezzoLordo) || prezzoLordo <= 0) {
      lastNormalizeWarnings.push({ row: idx + 1, reason: "prezzo non valido" });
      return;
    }

    const descrizioneRaw = pickByAlias(row, LISTINO_ALIASES.descrizione);
    const descrizione = descrizioneRaw !== undefined
      ? String(descrizioneRaw).trim()
      : "(senza descrizione)";

    const costoTrasportoRaw = pickByAlias(row, LISTINO_ALIASES.costoTrasporto);
    const costoInstallazioneRaw = pickByAlias(row, LISTINO_ALIASES.costoInstallazione);
    const famigliaRaw = pickByAlias(row, LISTINO_ALIASES.famiglia);
    const categoriaRaw = pickByAlias(row, LISTINO_ALIASES.categoria);
    const pagineRaw = pickByAlias(row, LISTINO_ALIASES.pagine);

    out.push({
      codice,
      descrizione,
      prezzoLordo,
      sconto: 0,
      sconto2: 0,
      margine: 0,
      scontoCliente: 0,
      costoTrasporto: costoTrasportoRaw !== undefined ? parseDec(String(costoTrasportoRaw)) : 0,
      costoInstallazione: costoInstallazioneRaw !== undefined ? parseDec(String(costoInstallazioneRaw)) : 0,
      // Campi nuovi (persistiti per future versioni, non usati in UI ora)
      famiglia: famigliaRaw !== undefined ? String(famigliaRaw).trim() : "",
      categoria: categoriaRaw !== undefined ? String(categoriaRaw).trim() : "",
      pagine: pagineRaw !== undefined ? String(pagineRaw).trim() : "",
      quantita: 1,
      venduto: 0
    });
  });

  if (lastNormalizeWarnings.length) {
    console.warn(`[normalizeListino] ${lastNormalizeWarnings.length} righe ignorate:`, lastNormalizeWarnings);
  }

  return out;
}

// --- SMART SETTINGS
const SMART_KEY = 'xpress_settings_v1';
let smartSettings = {
  smartMode: false,
  showVAT: false,
  vatRate: 22,
  hideVenduto: true,
  hideDiff: true,
  hideDiscounts: true,
  showClientDiscount: false, // flag "Sconto Cliente"
  includeTrasporto: true,      // Trasporto conteggiato nel preventivo
  includeInstallazione: true   // Installazione conteggiata nel preventivo
};

function loadSmartSettings() {
  try {
    const raw = localStorage.getItem(SMART_KEY);
    if (!raw) return;
    const obj = JSON.parse(raw);
    smartSettings = { ...smartSettings, ...obj };
  // Ensure currencySymbol is always a string and not empty
  if (typeof smartSettings.currencySymbol !== 'string' || smartSettings.currencySymbol.trim() === '') {
    smartSettings.currencySymbol = '€';
  }
  } catch (_) {}
}

function saveSmartSettings() {
  try { localStorage.setItem(SMART_KEY, JSON.stringify(smartSettings)); } catch (_) {}
}

// -------------------- SCONTO CLIENTE (MODE SWITCH) --------------------
function computeClientDiscountFromCurrent(articolo) {
  const prezzoLordo = parseDec(articolo.prezzoLordo || 0);
  if (prezzoLordo <= 0) return 0;

  // prezzo "venduto al cliente" (senza servizi) = conMargineUnit
  // uso __ignoreClientDiscount per leggere il valore reale anche se il flag è attivo
  const r = computeRow({ ...articolo, __ignoreClientDiscount: true });
  const target = parseDec(r.conMargineUnit || 0);

  const eq = (1 - (target / prezzoLordo)) * 100;
  return clamp(eq, 0, 100);
}

function applyClientDiscountMode(enabled) {
  articoliAggiunti = articoliAggiunti.map(a => {
    const item = { ...a };

    if (enabled) {
      // backup dei valori originali (una sola volta)
      if (item._bakSconto === undefined) item._bakSconto = parseDec(item.sconto || 0);
      if (item._bakSconto2 === undefined) item._bakSconto2 = parseDec(item.sconto2 || 0);
      if (item._bakMargine === undefined) item._bakMargine = parseDec(item.margine || 0);

      // calcola sconto cliente equivalente per mantenere invariato il prezzo finale
      item.scontoCliente = computeClientDiscountFromCurrent(item);

      // azzera i campi "interni" (restano in backup)
      item.sconto = 0;
      item.sconto2 = 0;
      item.margine = 0;

    } else {
      // ripristina i valori originali
      if (item._bakSconto !== undefined) item.sconto = item._bakSconto;
      if (item._bakSconto2 !== undefined) item.sconto2 = item._bakSconto2;
      if (item._bakMargine !== undefined) item.margine = item._bakMargine;
      // lascio item.scontoCliente come memoria
    }

    return item;
  });

  renderTabellaArticoli();
  aggiornaTotaliGenerali();
  updateEquivalentDiscountDisplay();
}

// -------------------- SCONTO EQUIVALENTE CLIENTE (UI) --------------------
function updateEquivalentDiscountDisplay() {
  const el = document.getElementById('smartEquivalentDiscount');
  if (!el) return;

  let base = 0;
  let final = 0;

  articoliAggiunti.forEach(a => {
    const qta = a.quantita || 1;
    const prezzoLordo = a.prezzoLordo || 0;
    const r = computeRow(a);
    base += (prezzoLordo * qta);
    final += (r.conMargineUnit * qta);
  });

  base = roundTwo(base);
  final = roundTwo(final);

  if (!base || base <= 0) {
    el.textContent = '—';
    return;
  }

  let eq = (1 - (final / base)) * 100;
  eq = clamp(eq, -9999, 9999);

  el.textContent = `${eq.toFixed(2)}%`;
}

// -------------------- INIT --------------------
document.addEventListener("DOMContentLoaded", function () {
  loadSmartSettings();

  // Micro-fix layout tabella (stabilizza allineamento colonne anche senza toccare style.css)
  const table = document.getElementById('articoli-table');
  if (table) {
    table.style.width = '100%';
    table.style.tableLayout = 'fixed';
    table.style.borderCollapse = 'collapse';
  }

  bindCsvMemoryUI();
  tryAutoLoadSavedCsvOnStart();

  const fileInput = document.getElementById("csvFileInput");
  if (fileInput) fileInput.addEventListener("change", handleCSVUpload);

  const searchInput = document.getElementById("searchListino");
  if (searchInput) searchInput.addEventListener("input", aggiornaListinoSelect);

  // Checkboxes (già presenti)
  const checkbox1 = document.createElement("label");
  checkbox1.innerHTML = `
    <input type="checkbox" id="toggleCosti" onchange="togglePopolaCosti()"> Popola automaticamente Trasporto e Installazione
  `;
  document.getElementById("upload-section").appendChild(checkbox1);

  const checkbox2 = document.createElement("label");
  checkbox2.innerHTML = `
    <br><input type="checkbox" id="toggleMostraServizi" checked disabled> Mostra dettagli Trasporto/Installazione nel report
  `;
  document.getElementById("upload-section").appendChild(checkbox2);

  // Bottone manuale
  const manualButton = document.createElement("button");
  manualButton.textContent = "Aggiungi Articolo Manualmente";
  manualButton.onclick = mostraFormArticoloManuale;
  document.getElementById("listino-section").appendChild(manualButton);

  bindSmartControls();
  bindPacchettoUI();

  // Se l'utente aveva già attivo il flag, applicalo alla tabella caricata
  if (smartSettings.showClientDiscount) applyClientDiscountMode(true);

  if (XPRESS_AGENT) setupAgentEdition();

  // Prima render
  renderTabellaArticoli();          // crea righe e input una sola volta
  aggiornaTotaliGenerali();
  applyColumnVisibility();
  updateEquivalentDiscountDisplay();
});

// -------------------- EDIZIONE AGENTI --------------------
// Il file HTML condiviso con gli agenti: prezzi di vendita, foto, nessun costo o margine.
function agentToast(msg) {
  let t = document.getElementById('agentToast');
  if (!t) { t = document.createElement('div'); t.id = 'agentToast'; t.className = 'agent-toast'; document.body.appendChild(t); }
  t.textContent = msg; t.classList.add('on');
  clearTimeout(agentToast._t); agentToast._t = setTimeout(() => t.classList.remove('on'), 2200);
}
function setupAgentEdition() {
  document.documentElement.classList.add('xp-agent');
  // sconto cliente sempre attivo: Sc.1/Sc.2/Marg. (interni) non esistono per l'agente
  smartSettings.showClientDiscount = true;
  smartSettings.hideVenduto = true;
  smartSettings.hideDiff = true;
  smartSettings.hideDiscounts = true;
  // trasporto/installazione: le spunte passano nella sezione del listino
  const ls = document.getElementById('listino-section');
  ['toggleCosti', 'toggleMostraServizi'].forEach(id => { const i = document.getElementById(id); if (i && ls) ls.appendChild(i.closest('label')); });
  // sezioni e comandi riservati al titolare
  ['upload-section', 'pdf-section', 'agenti-section'].forEach(id => { const e = document.getElementById(id); if (e) e.remove(); });
  ['btnWASenzaMargine', 'btnTXTSenzaMargine', 'btnPrintSenzaMargine'].forEach(id => { const e = document.getElementById(id); if (e) e.remove(); });
  ['toggleShowClientDiscount', 'toggleHideVenduto', 'toggleHideDiff', 'toggleHideDiscounts'].forEach(id => { const e = document.getElementById(id); const l = e && e.closest('label'); if (l) l.remove(); });
  // sconti non consentiti: niente colonna Sc.Cliente%, niente "Sconto eq. cliente", niente sconto in stampa
  if (!AGENT_MAX_DISC) {
    document.documentElement.classList.add('xp-agent-nodisc');
    const eq = document.getElementById('smartEquivalentDiscount'); const info = eq && eq.closest('.smart-info'); if (info) info.remove();
    const ps = document.getElementById('togglePrintSconto');
    if (ps) { ps.checked = false; const l = ps.closest('label'); if (l) l.remove(); }
  }
  // intestazione
  const a = XPRESS_AGENT, main = document.querySelector('main') || document.body;
  const box = document.createElement('div');
  box.className = 'agent-banner';
  const d = a.createdAt ? new Date(a.createdAt).toLocaleDateString('it-IT') : '';
  box.innerHTML = `<b></b><span></span>`;
  box.querySelector('b').textContent = a.title || 'Listino agenti';
  box.querySelector('span').textContent = `Prezzi di vendita${d ? ' aggiornati al ' + d : ''} · ${(a.listino || []).length} articoli · ${AGENT_MAX_DISC ? 'sconto massimo ' + String(AGENT_MAX_DISC).replace('.', ',') + '%' : 'sconti non consentiti'}`;
  main.insertBefore(box, main.firstChild);
  document.title = (a.title || 'Listino') + ' · Listino agenti';
  // per l'agente il "prezzo lordo" e' il suo prezzo di vendita
  document.querySelectorAll('th[data-col="prezzoLordo"]').forEach(th => { th.textContent = 'Prezzo'; th.title = 'Prezzo di vendita'; });
}

// -------------------- SMART CONTROLS --------------------
function bindSmartControls() {
  const elSmart = document.getElementById('toggleSmartMode');
  const elVat = document.getElementById('toggleShowVAT');
  const elVatRate = document.getElementById('vatRate');
  const elHideVenduto = document.getElementById('toggleHideVenduto');
  const elHideDiff = document.getElementById('toggleHideDiff');
  const elHideDiscounts = document.getElementById('toggleHideDiscounts');
  const elShowClientDiscount = document.getElementById('toggleShowClientDiscount');
  const elIncTr = document.getElementById('toggleIncludiTrasporto');
  const elIncIns = document.getElementById('toggleIncludiInstallazione');
  const elCurrencySymbol = document.getElementById('currencySymbol');

  if (elSmart) elSmart.checked = !!smartSettings.smartMode;
  if (elVat) elVat.checked = !!smartSettings.showVAT;
  if (elVatRate) elVatRate.value = smartSettings.vatRate ?? 22;
  if (elHideVenduto) elHideVenduto.checked = !!smartSettings.hideVenduto;
  if (elHideDiff) elHideDiff.checked = !!smartSettings.hideDiff;
  if (elHideDiscounts) elHideDiscounts.checked = !!smartSettings.hideDiscounts;
  if (elShowClientDiscount) elShowClientDiscount.checked = !!smartSettings.showClientDiscount;
  if (elIncTr) elIncTr.checked = smartSettings.includeTrasporto !== false;
  if (elIncIns) elIncIns.checked = smartSettings.includeInstallazione !== false;
  if (elCurrencySymbol) elCurrencySymbol.value = smartSettings.currencySymbol ?? '€';

  const onChange = () => {
    const prevClient = !!smartSettings.showClientDiscount;

    smartSettings.smartMode = !!elSmart?.checked;
    smartSettings.showVAT = !!elVat?.checked;

    const rate = parseDec(elVatRate?.value || '22');
    smartSettings.vatRate = clamp(rate, 0, 100);

    smartSettings.hideVenduto = !!elHideVenduto?.checked;
    smartSettings.hideDiff = !!elHideDiff?.checked;
    smartSettings.hideDiscounts = !!elHideDiscounts?.checked;
    smartSettings.showClientDiscount = !!elShowClientDiscount?.checked;
    if (elIncTr) smartSettings.includeTrasporto = !!elIncTr.checked;
    if (elIncIns) smartSettings.includeInstallazione = !!elIncIns.checked;
    smartSettings.currencySymbol = elCurrencySymbol?.value?.trim() || '€';
    currencySymbol = smartSettings.currencySymbol; // Update global variable

    // Se smart attivo: forza alcune scelte (e allinea le checkbox a video)
    if (smartSettings.smartMode) {
      smartSettings.hideVenduto = true;
      smartSettings.hideDiff = true;
      smartSettings.hideDiscounts = true;
      if (elHideVenduto) elHideVenduto.checked = true;
      if (elHideDiff) elHideDiff.checked = true;
      if (elHideDiscounts) elHideDiscounts.checked = true;
    }

    saveSmartSettings();

    // Se cambia la modalità sconto cliente -> switch completo (mantiene invariato prezzo finale)
    if (prevClient !== !!smartSettings.showClientDiscount) {
      applyClientDiscountMode(!!smartSettings.showClientDiscount);
      return; // applyClientDiscountMode già fa render + totali
    }

    applyColumnVisibility();
    aggiornaCalcoliRighe();   // aggiorna SOLO celle numeriche, senza ricreare input
    aggiornaTotaliGenerali();
    updateEquivalentDiscountDisplay();
  };

  [elSmart, elVat, elVatRate, elHideVenduto, elHideDiff, elHideDiscounts, elShowClientDiscount, elIncTr, elIncIns, elCurrencySymbol]
    .filter(Boolean)
    .forEach(el => el.addEventListener('change', onChange));
}

function applyColumnVisibility() {
  const hideVenduto = smartSettings.smartMode ? true : smartSettings.hideVenduto;
  const hideDiff = smartSettings.smartMode ? true : smartSettings.hideDiff;

  setColHidden('venduto', hideVenduto);
  setColHidden('diff', hideDiff);

  const clientMode = !!smartSettings.showClientDiscount;

  // modalità sconto cliente: sostituisce input in tabella
  setColHidden('sconto1', clientMode);
  setColHidden('sconto2', clientMode);
  setColHidden('margine', smartSettings.smartMode || clientMode);
  setColHidden('scontoCliente', !clientMode);

  // smart: nascondo prezzo lordo (interno)
  setColHidden('prezzoLordo', smartSettings.smartMode);
}

function setColHidden(colKey, hidden) {
  document.querySelectorAll(`th[data-col="${colKey}"]`).forEach(th => th.classList.toggle('col-hidden', !!hidden));
  document.querySelectorAll(`td[data-col="${colKey}"]`).forEach(td => td.classList.toggle('col-hidden', !!hidden));
}

// -------------------- POPOLA COSTI --------------------
function togglePopolaCosti() {
  autoPopolaCosti = document.getElementById("toggleCosti").checked;
  const secondCheckbox = document.getElementById("toggleMostraServizi");
  secondCheckbox.disabled = !autoPopolaCosti;
  mostraDettagliServizi = secondCheckbox.checked;

  articoliAggiunti = articoliAggiunti.map(articolo => {
    const listinoOriginale = listino.find(item => item.codice === articolo.codice);
    return {
      ...articolo,
      costoTrasporto: autoPopolaCosti && listinoOriginale ? listinoOriginale.costoTrasporto : 0,
      costoInstallazione: autoPopolaCosti && listinoOriginale ? listinoOriginale.costoInstallazione : 0
    };
  });

  renderTabellaArticoli();
  aggiornaTotaliGenerali();
  updateEquivalentDiscountDisplay();
}

// -------------------- CSV UPLOAD --------------------
function handleCSVUpload(event) {
  const input = event.target;
  const file = input.files && input.files[0];

  // reset immediato: permette di riselezionare lo STESSO file una seconda volta
  // (su Android senza questo reset il secondo tentativo non genera l'evento change)
  const resetInput = () => { try { input.value = ''; } catch (_) {} };

  if (!file) { resetInput(); return; }

  hideCsvError();

  const fileName = (file.name || "").toLowerCase();

  if (/\.(xlsx|xlsm|xls)$/.test(fileName)) {
    parseExcelFile(file);
    resetInput();
    return;
  }

  if (/\.(csv|txt|tsv)$/.test(fileName)) {
    parseCsvFile(file);
    resetInput();
    return;
  }

  // Nome senza estensione riconoscibile: succede con alcuni picker Android
  // (Google Drive, Documenti, allegati). Si riconosce il formato dai primi byte.
  sniffAndParse(file);
  resetInput();
}

// Riconoscimento formato dai magic bytes:
//  - "PK"   (50 4B)             -> xlsx / xlsm (contenitore ZIP)
//  - OLE2   (D0 CF 11 E0)       -> xls (Excel 97-2003)
//  - altro                      -> trattato come testo/CSV
function sniffAndParse(file) {
  let reader;
  try { reader = new FileReader(); } catch (_) { parseCsvFile(file); return; }

  reader.onload = (e) => {
    try {
      const b = new Uint8Array(e.target.result || new ArrayBuffer(0));
      const isZip = b[0] === 0x50 && b[1] === 0x4B;
      const isOle = b[0] === 0xD0 && b[1] === 0xCF && b[2] === 0x11 && b[3] === 0xE0;
      if (isZip || isOle) parseExcelFile(file);
      else parseCsvFile(file);
    } catch (_) {
      parseCsvFile(file);
    }
  };
  reader.onerror = () => parseCsvFile(file);

  try { reader.readAsArrayBuffer(file.slice(0, 8)); }
  catch (_) { parseCsvFile(file); }
}

function parseCsvFile(file) {
  if (typeof Papa === 'undefined') {
    console.error("PapaParse non caricato");
    showCsvError("Libreria CSV non disponibile. Ricarica la pagina.");
    return;
  }

  Papa.parse(file, {
    header: true,
    skipEmptyLines: true,
    complete: function(results) {
      if (!results.data.length) {
        showCsvError("Il file non contiene righe leggibili.");
        return;
      }
      finalizeListino(results.data, file);
    },
    error: function(err) {
      console.error("Errore CSV:", err);
      showCsvError();
    }
  });
}

function parseExcelFile(file) {
  if (typeof XLSX === 'undefined') {
    console.error("SheetJS non caricato");
    showCsvError("Libreria Excel non disponibile. Ricarica la pagina.");
    return;
  }

  const reader = new FileReader();

  reader.onload = function(e) {
    try {
      const data = new Uint8Array(e.target.result);
      const workbook = XLSX.read(data, { type: 'array' });
      const firstSheetName = workbook.SheetNames[0];
      const worksheet = workbook.Sheets[firstSheetName];
      const rows = XLSX.utils.sheet_to_json(worksheet, { defval: "", blankrows: false });

      if (!rows.length) {
        showCsvError("Il file Excel non contiene righe valide.");
        return;
      }

      finalizeListino(rows, file);
    } catch (err) {
      console.error("Errore parsing Excel:", err);
      showCsvError("Errore nel caricamento del file Excel.");
    }
  };

  reader.onerror = function() {
    console.error("Errore lettura file Excel");
    showCsvError("Impossibile leggere il file.");
  };

  reader.readAsArrayBuffer(file);
}

function finalizeListino(rawRows, file) {
  listino = normalizeListino(rawRows);

  const loaded = listino.length;
  const ignored = rawRows.length - loaded;

  if (!loaded) {
    updateCsvLoadStatus(0, ignored);
    showCsvError("Nessun articolo valido: servono almeno le colonne “Codice” e “Prezzo”.");
    aggiornaListinoSelect();
    return;
  }

  saveLastCsvPayload({
    listinoRows: listino,
    meta: { name: file.name, size: file.size, lastModified: file.lastModified, fp: csvFingerprintFromFile(file) }
  });

  hideCsvError();
  updateCsvLoadStatus(loaded, ignored);
  aggiornaListinoSelect();
  if (window.XpressAgenti) window.XpressAgenti.dopoCaricamento();
}

const CSV_ERROR_DEFAULT = "Errore nel caricamento del file. Formati supportati: CSV, XLSX, XLSM, XLS.";

function showCsvError(message) {
  const el = document.getElementById("csvError");
  if (!el) return;
  el.textContent = message || CSV_ERROR_DEFAULT;
  el.style.display = "block";
}

function hideCsvError() {
  const el = document.getElementById("csvError");
  if (el) el.style.display = "none";
}

function updateCsvLoadStatus(loaded, ignored) {
  const el = document.getElementById("csvLoadStatus");
  if (!el) return;
  const artW = loaded === 1 ? "articolo" : "articoli";
  if (ignored > 0) {
    const rigW = ignored === 1 ? "riga ignorata" : "righe ignorate";
    el.textContent = `Caricati ${loaded} ${artW} su ${loaded + ignored} (${ignored} ${rigW})`;
    el.style.color = "#e65100";
  } else {
    el.textContent = `Caricati ${loaded} ${artW}`;
    el.style.color = "#555";
  }
  el.style.display = "block";
}

function aggiornaListinoSelect() {
  if (window.XpressAgenti) setTimeout(() => window.XpressAgenti.aggiorna(), 0);
  const select = document.getElementById("listinoSelect");
  const search = document.getElementById("searchListino");
  if (!select) return;

  const searchTerm = (search ? search.value : "").trim().toLowerCase();

  // fragment: un solo reflow anche con listini da migliaia di righe (mobile)
  const frag = document.createDocumentFragment();
  let trovati = 0;

  listino.forEach((item) => {
    if (!searchTerm
      || item.codice.toLowerCase().includes(searchTerm)
      || item.descrizione.toLowerCase().includes(searchTerm)) {
      const option = document.createElement("option");
      option.value = item.codice;
      option.textContent = `${item.codice} - ${item.descrizione} - ${formatCurrency(roundTwo(item.prezzoLordo))}`;
      frag.appendChild(option);
      trovati++;
    }
  });

  select.innerHTML = "";

  if (!trovati) {
    const option = document.createElement("option");
    option.value = "";
    option.textContent = listino.length ? "Nessun articolo trovato" : "Nessun listino caricato";
    option.disabled = true;
    select.appendChild(option);
    return;
  }

  select.appendChild(frag);
}

function aggiungiArticoloDaListino() {

  const select = document.getElementById("listinoSelect");
  if (!select.value) return;

  const articolo = listino.find(item => item.codice === select.value);
  if (!articolo) {
    alert("Errore: articolo non trovato nel listino.");
    return;
  }

  const nuovoArticolo = { ...articolo };
  if (!autoPopolaCosti) {
    nuovoArticolo.costoTrasporto = 0;
    nuovoArticolo.costoInstallazione = 0;
  }

  // se modalità sconto cliente è attiva, inizializza con sconto cliente equivalente
  if (smartSettings.showClientDiscount) {
    nuovoArticolo.scontoCliente = computeClientDiscountFromCurrent(nuovoArticolo);
  }

  articoliAggiunti.push(nuovoArticolo);
  renderTabellaArticoli();
  aggiornaTotaliGenerali();
  updateEquivalentDiscountDisplay();
}

// -------------------- SERVIZI (TRASPORTO / INSTALLAZIONE) --------------------
// Importi unitari dei servizi effettivamente conteggiati (rispetta le spunte
// "Includi Trasporto/Installazione nel preventivo").
function serviziArticolo(articolo) {
  const tr = smartSettings.includeTrasporto === false ? 0 : Math.max(0, roundTwo(parseDec(articolo.costoTrasporto || 0)));
  const ins = smartSettings.includeInstallazione === false ? 0 : Math.max(0, roundTwo(parseDec(articolo.costoInstallazione || 0)));
  return { tr, ins };
}

// Righe servizi da stampare sotto un articolo: solo quelle con importo > 0
function righeServiziArticolo(articolo, sep) {
  const { tr, ins } = serviziArticolo(articolo);
  const out = [];
  if (tr > 0) out.push(`Trasporto${sep}${tr.toFixed(2)}€`);
  if (ins > 0) out.push(`Installazione${sep}${ins.toFixed(2)}€`);
  return out;
}

// Dicitura corretta in base a cosa è davvero incluso nel preventivo.
// es. { inclusi: "incluso Trasporto", esclusi: "esclusa Installazione" }
function descriviServizi(totTrasporto, totInstallazione) {
  const hasTr = totTrasporto > 0, hasIns = totInstallazione > 0;
  let inclusi = "", esclusi = "";
  if (hasTr && hasIns) inclusi = "inclusi Trasporto e Installazione";
  else if (hasTr) { inclusi = "incluso Trasporto"; esclusi = "esclusa Installazione"; }
  else if (hasIns) { inclusi = "inclusa Installazione"; esclusi = "escluso Trasporto"; }
  else esclusi = "esclusi Trasporto e Installazione";
  const nomiInclusi = hasTr && hasIns ? "Trasporto e Installazione" : hasTr ? "Trasporto" : hasIns ? "Installazione" : "";
  return { inclusi, esclusi, nomiInclusi, hasServizi: hasTr || hasIns };
}

// Righe di totale "Netto" / "Complessivo" con diciture coerenti
function righeTotaliServizi(totaleSenzaServizi, totaleConServizi, totTr, totIns) {
  const d = descriviServizi(totTr, totIns);
  const out = [];
  if (d.hasServizi) {
    out.push(`Totale Netto (senza ${d.nomiInclusi}): ${formatCurrency(totaleSenzaServizi)}`);
    const nota = d.esclusi ? `${d.inclusi}, ${d.esclusi}` : d.inclusi;
    out.push(`Totale Complessivo (${nota}): ${formatCurrency(totaleConServizi)}`);
  } else {
    out.push(`Totale Netto (${d.esclusi}): ${formatCurrency(totaleSenzaServizi)}`);
  }
  return out;
}

// -------------------- CALCOLI RIGA --------------------
function computeRow(articolo) {
  const prezzoLordo = parseDec(articolo.prezzoLordo || 0);
  const qta = Math.max(1, parseInt(articolo.quantita || 1, 10) || 1);

  // modalità "Sconto Cliente" attiva (salvo override interno)
  const useClientDiscount = !!smartSettings.showClientDiscount && !articolo.__ignoreClientDiscount;

  let sconto1 = 0;
  let sconto2 = 0;
  let margine = 0;

  let totaleNettoUnit = 0;   // valore mostrato come "Prezzo netto" (tabella/report)
  let conMargineUnit = 0;    // prezzo venduto al cliente (senza servizi)

  if (useClientDiscount) {
    const scontoCliente = clamp(parseDec(articolo.scontoCliente || 0), 0, XPRESS_AGENT ? AGENT_MAX_DISC : 100);
    conMargineUnit = roundTwo(prezzoLordo * (1 - scontoCliente / 100));
    totaleNettoUnit = conMargineUnit;

  } else {
    sconto1 = clamp(parseDec(articolo.sconto || 0), 0, 100);
    sconto2 = clamp(parseDec(articolo.sconto2 || 0), 0, 100);

    const prezzoScontato = prezzoLordo * (1 - sconto1 / 100) * (1 - sconto2 / 100);
    totaleNettoUnit = roundTwo(prezzoScontato);

    margine = clamp(parseDec(articolo.margine || 0), 0, 99.99);
    conMargineUnit = roundTwo(totaleNettoUnit / (1 - margine / 100));
  }

  const servizi = serviziArticolo(articolo);
  const serviziUnit = roundTwo(servizi.tr + servizi.ins);
  const granTotRiga = roundTwo((conMargineUnit + serviziUnit) * qta);

  const venduto = parseDec(articolo.venduto || 0);
  const differenza = roundTwo(venduto - granTotRiga);

  const nettoCadSmart = roundTwo(granTotRiga / qta);

  return { sconto1, sconto2, totaleNettoUnit, conMargineUnit, qta, serviziUnit,
    trasportoUnit: servizi.tr, installazioneUnit: servizi.ins,
    granTotRiga, venduto, differenza, nettoCadSmart };
}

// -------------------- NETTO SCRITTO A MANO --------------------
// Si scrive il prezzo netto e l'app ricava lo sconto che porta il prezzo lordo a quel
// netto: così report, "sconto applicato" e stampa restano coerenti con il resto.
// Articolo manuale senza prezzo lordo (o con netto più alto): il lordo diventa il netto.
// Restituisce il netto effettivo (può essere diverso se lo sconto supera il massimo consentito).
function applicaNettoDigitato(articolo, nettoVoluto) {
  const netto = Math.max(0, roundTwo(parseDec(nettoVoluto)));
  let lordo = roundTwo(parseDec(articolo.prezzoLordo || 0));
  if (!(lordo > 0) || (articolo.manuale && netto > lordo)) {
    articolo.prezzoLordo = netto;
    lordo = netto;
  }
  if (!(lordo > 0)) {
    articolo.sconto = 0; articolo.sconto2 = 0; articolo.scontoCliente = 0;
    return 0;
  }

  if (smartSettings.showClientDiscount) {
    const max = XPRESS_AGENT ? AGENT_MAX_DISC : 100;
    articolo.scontoCliente = clamp((1 - netto / lordo) * 100, 0, max);
  } else {
    let s2 = clamp(parseDec(articolo.sconto2 || 0), 0, 100);
    let base = lordo * (1 - s2 / 100);
    if (netto > base || !(base > 0)) { s2 = 0; base = lordo; }
    articolo.sconto2 = s2;
    articolo.sconto = clamp((1 - netto / base) * 100, 0, 100);
    articolo.scontoCliente = computeClientDiscountFromCurrent(articolo);
  }
  return computeRow(articolo).totaleNettoUnit;
}

// -------------------- PACCHETTO / PROMO COMBINATA --------------------
// Nome (titolo del preventivo), note e netto totale da distribuire sugli articoli.
// Vale solo per il preventivo in corso: il listino non cambia.
function pacchettoNome() {
  const e = document.getElementById('pkNome');
  return e ? String(e.value || '').replace(/\s+/g, ' ').trim() : '';
}

function pacchettoNote() {
  const e = document.getElementById('pkNote');
  if (!e) return [];
  return String(e.value || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
}

function titoloReport(predefinito) {
  return pacchettoNome() || predefinito;
}

// Blocco note (da mettere dopo gli articoli, prima dei totali)
function bloccoNotePacchetto() {
  const note = pacchettoNote();
  return note.length ? `Note:\n${note.join('\n')}\n\n` : '';
}

// Distribuisce un netto totale sugli articoli in proporzione ai prezzi attuali.
// Si lavora sul prezzo al cliente (con margine, senza trasporto/installazione);
// gli eventuali centesimi di arrotondamento vanno sulla riga più cara con quantità 1.
function distribuisciNettoPacchetto(totaleVoluto) {
  if (!articoliAggiunti.length) return { ok: false, msg: 'Aggiungi prima gli articoli del pacchetto.' };
  const target = roundTwo(parseDec(totaleVoluto));
  if (!(target > 0)) return { ok: false, msg: 'Scrivi il netto totale del pacchetto (es. 2500).' };

  const rows = articoliAggiunti.map(a => computeRow(a));
  const base = rows.reduce((s, r) => s + r.conMargineUnit * r.qta, 0);
  if (!(base > 0)) return { ok: false, msg: 'Gli articoli non hanno ancora un prezzo: scrivi prima il netto di ogni riga.' };

  const k = target / base;
  const voluti = rows.map(r => roundTwo(r.conMargineUnit * k));
  const somma = voluti.reduce((s, v, i) => s + v * rows[i].qta, 0);
  const resto = roundTwo(target - somma);
  if (resto !== 0) {
    let best = -1;
    voluti.forEach((v, i) => { if (rows[i].qta === 1 && (best < 0 || v > voluti[best])) best = i; });
    if (best >= 0) voluti[best] = roundTwo(voluti[best] + resto);
  }

  articoliAggiunti.forEach((a, i) => {
    const m = smartSettings.showClientDiscount ? 0 : clamp(parseDec(a.margine || 0), 0, 99.99);
    applicaNettoDigitato(a, m > 0 ? voluti[i] * (1 - m / 100) : voluti[i]);
  });

  renderTabellaArticoli();
  aggiornaTotaliGenerali();
  updateEquivalentDiscountDisplay();

  const ottenuto = roundTwo(articoliAggiunti.reduce((s, a) => { const r = computeRow(a); return s + r.conMargineUnit * r.qta; }, 0));
  if (Math.abs(ottenuto - target) >= 0.01) {
    return { ok: true, ottenuto, msg: `Totale articoli ottenuto: ${formatCurrency(ottenuto)} invece di ${formatCurrency(target)} (alcuni prezzi non possono superare il listino o lo sconto massimo, oppure per gli arrotondamenti). Puoi ritoccare il Netto delle righe a mano.` };
  }
  return { ok: true, ottenuto, msg: `Fatto: totale articoli ${formatCurrency(ottenuto)}, trasporto e installazione esclusi. I netti delle righe sono aggiornati.` };
}

function bindPacchettoUI() {
  const btn = document.getElementById('pkApplica');
  const inp = document.getElementById('pkNetto');
  const esito = document.getElementById('pkEsito');
  const run = () => {
    const r = distribuisciNettoPacchetto(inp ? inp.value : 0);
    if (esito) { esito.textContent = r.msg; esito.classList.toggle('pk-esito--err', !r.ok); }
  };
  if (inp) {
    inp.addEventListener('input', () => { inp.value = sanitizeImportoTyping(inp.value); });
    inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); run(); } });
  }
  if (btn) btn.addEventListener('click', run);
}

function azzeraPacchetto() {
  ['pkNome', 'pkNote', 'pkNetto'].forEach(id => { const e = document.getElementById(id); if (e) e.value = ''; });
  const esito = document.getElementById('pkEsito');
  if (esito) esito.textContent = '';
}

// -------------------- TABELLA: RENDER 1 VOLTA + UPDATE CELLE --------------------
function renderTabellaArticoli() {
  const tableBody = document.querySelector("#articoli-table tbody");
  if (!tableBody) return;
  tableBody.innerHTML = "";

  articoliAggiunti.forEach((articolo, index) => {
    const r = computeRow(articolo);

    const row = document.createElement("tr");
    row.dataset.index = String(index);

    row.innerHTML = `
      <td data-col="codice">${escapeHtml(articolo.codice)}</td>
      <td data-col="descrizione">${escapeHtml(articolo.descrizione)}</td>

      <td data-col="prezzoLordo" class="cell-prezzoLordo">${formatCurrency(parseDec(articolo.prezzoLordo))}</td>

      <td data-col="sconto1">
        <input class="cell-input" type="text" inputmode="decimal" autocomplete="off" spellcheck="false"
          value="${fmtDec(r.sconto1, 2, true)}"
          data-index="${index}" data-field="sconto" />
      </td>

      <td data-col="sconto2">
        <input class="cell-input" type="text" inputmode="decimal" autocomplete="off" spellcheck="false"
          value="${fmtDec(r.sconto2, 2, true)}"
          data-index="${index}" data-field="sconto2" />
      </td>

      <td data-col="scontoCliente">
        <input class="cell-input" type="text" inputmode="decimal" autocomplete="off" spellcheck="false"
          value="${fmtDec(parseDec(articolo.scontoCliente || 0), 2, true)}"
          data-index="${index}" data-field="scontoCliente" />
      </td>

      <td data-col="margine">
        <input class="cell-input" type="text" inputmode="decimal" autocomplete="off" spellcheck="false"
          value="${fmtDec(parseDec(articolo.margine || 0), 2, true)}"
          data-index="${index}" data-field="margine" />
      </td>

      <td data-col="totaleNetto" class="cell-totaleNetto">
        <input class="cell-input cell-netto" type="text" inputmode="decimal" autocomplete="off" spellcheck="false"
          title="Prezzo netto: puoi scriverlo direttamente (lo sconto si ricalcola da solo)"
          value="${fmtDec(r.totaleNettoUnit, 2, false)}"
          data-index="${index}" data-field="netto" />
      </td>

      <td data-col="trasporto">
        <input class="cell-input" type="text" inputmode="decimal" autocomplete="off" spellcheck="false"
          value="${fmtDec(parseDec(articolo.costoTrasporto || 0), 2, true)}"
          data-index="${index}" data-field="costoTrasporto" />
      </td>

      <td data-col="installazione">
        <input class="cell-input" type="text" inputmode="decimal" autocomplete="off" spellcheck="false"
          value="${fmtDec(parseDec(articolo.costoInstallazione || 0), 2, true)}"
          data-index="${index}" data-field="costoInstallazione" />
      </td>

      <td data-col="qta">
        <input class="cell-input" type="number" min="1" step="1"
          value="${r.qta}"
          data-index="${index}" data-field="quantita" />
      </td>

      <td data-col="granTot" class="cell-granTot">${formatCurrency(r.granTotRiga)}</td>

      <td data-col="venduto">
        <input class="cell-input" type="text" inputmode="decimal" autocomplete="off" spellcheck="false"
          value="${fmtDec(r.venduto, 2, true)}"
          data-index="${index}" data-field="venduto" />
      </td>

      <td data-col="diff" class="cell-diff">${formatCurrency(r.differenza)}</td>

      <td data-col="azioni"><button onclick="rimuoviArticolo(${index})">Rimuovi</button></td>
    `;

    tableBody.appendChild(row);
  });

  // Delegation: una sola volta (ma sicuro) — rimuovo prima per evitare doppioni
  tableBody.removeEventListener('input', onTableInput, true);
  tableBody.addEventListener('input', onTableInput, true);
  tableBody.removeEventListener('focusout', onTableBlur, true);
  tableBody.addEventListener('focusout', onTableBlur, true);
  tableBody.removeEventListener('focusin', onTableFocus, true);
  tableBody.addEventListener('focusin', onTableFocus, true);

  // Micro stile input (stabilizza layout)
  tableBody.querySelectorAll('input.cell-input').forEach(inp => {
    // Evita width inline: la larghezza su mobile è gestita da CSS (cards)
    inp.style.boxSizing = 'border-box';
  });

  applyColumnVisibility();

  // Xpress: miniature dal listino PDF accanto al codice (solo visualizzazione)
  if (typeof window !== 'undefined' && window.XpressPDF && typeof window.XpressPDF.onTableRendered === 'function') {
    try { window.XpressPDF.onTableRendered(); } catch (e) { console.warn('[PDF] miniature', e); }
  }
}

function onTableInput(e) {
  const target = e.target;
  if (!(target instanceof HTMLInputElement)) return;
  target.__xpSel = false;

  const idx = parseInt(target.dataset.index || '-1', 10);
  const field = target.dataset.field || '';
  if (idx < 0 || !field) return;

  // Per i campi testuali decimali: permetti virgola e non distruggere il testo mentre digita
  if (field !== 'quantita') {
    // nel Netto si possono scrivere anche i punti delle migliaia (1.320,00)
    const cleaned = field === 'netto' ? sanitizeImportoTyping(target.value) : sanitizeDecimalTyping(target.value);
    if (cleaned !== target.value) {
      const pos = target.selectionStart ?? cleaned.length;
      target.value = cleaned;
      try { target.setSelectionRange(pos, pos); } catch (_) {}
    }
  }

  // Aggiorna solo il dato in memoria (senza re-render della tabella)
  if (field === 'quantita') {
    let v = parseInt(String(target.value || '1'), 10) || 1;
    if (v < 1) v = 1;
    articoliAggiunti[idx][field] = v;
  } else {
    let v = parseDec(target.value);
    if (field === "sconto" || field === "sconto2" || field === "scontoCliente") v = clamp(v, 0, 100);
    if (XPRESS_AGENT && field === "scontoCliente" && v > AGENT_MAX_DISC) {
      v = AGENT_MAX_DISC;
      target.value = String(AGENT_MAX_DISC).replace('.', ',');
      agentToast(`Sconto massimo consentito: ${String(AGENT_MAX_DISC).replace('.', ',')}%`);
    }
    if (field === "margine") v = clamp(v, 0, 99.99);
    if (field === "costoTrasporto" || field === "costoInstallazione" || field === "venduto") v = Math.max(0, v);

    if (field === "netto") {
      // netto scritto a mano: si ricalcola lo sconto, poi si aggiorna la riga
      const effettivo = applicaNettoDigitato(articoliAggiunti[idx], v);
      if (XPRESS_AGENT && roundTwo(effettivo) > roundTwo(Math.max(0, v)) + 0.004) {
        agentToast(`Sconto massimo consentito: ${String(AGENT_MAX_DISC).replace('.', ',')}% (netto minimo ${formatCurrency(effettivo)})`);
      }
      aggiornaCalcoliRiga(idx);
      aggiornaTotaliGenerali();
      updateEquivalentDiscountDisplay();
      return;
    }

    articoliAggiunti[idx][field] = v;

    // se l'utente cambia sconto1/sconto2/margine mentre client mode è OFF,
    // aggiorno "sconto cliente" mostrato sopra come equivalente (non tocco la tabella)
    if (!smartSettings.showClientDiscount && (field === 'sconto' || field === 'sconto2' || field === 'margine')) {
      articoliAggiunti[idx].scontoCliente = computeClientDiscountFromCurrent(articoliAggiunti[idx]);
    }
  }

  // Aggiorna SOLO celle calcolate della riga (mantieni focus e caret)
  aggiornaCalcoliRiga(idx);

  // Totali e sconto equivalente
  aggiornaTotaliGenerali();
  updateEquivalentDiscountDisplay();
}

function aggiornaCalcoliRiga(index) {
  const row = document.querySelector(`#articoli-table tbody tr[data-index="${index}"]`);
  if (!row) return;

  const articolo = articoliAggiunti[index];
  const r = computeRow(articolo);

  const tdTotaleNetto = row.querySelector('.cell-totaleNetto');
  const tdGranTot = row.querySelector('.cell-granTot');
  const tdDiff = row.querySelector('.cell-diff');
  const tdPrezzoLordo = row.querySelector('.cell-prezzoLordo');

  if (tdPrezzoLordo) tdPrezzoLordo.textContent = formatCurrency(parseDec(articolo.prezzoLordo));
  if (tdGranTot) tdGranTot.textContent = formatCurrency(r.granTotRiga);
  if (tdDiff) tdDiff.textContent = formatCurrency(r.differenza);

  // campi della riga: si aggiornano tutti tranne quello in cui si sta scrivendo
  const attivo = document.activeElement;
  const setIn = (field, val) => {
    const inp = row.querySelector(`input[data-field="${field}"]`);
    if (inp && inp !== attivo) inp.value = val;
  };
  if (tdTotaleNetto && !tdTotaleNetto.querySelector('input')) tdTotaleNetto.textContent = formatCurrency(r.totaleNettoUnit);
  setIn('netto', fmtDec(r.totaleNettoUnit, 2, false));
  setIn('sconto', fmtDec(r.sconto1, 2, true));
  setIn('sconto2', fmtDec(r.sconto2, 2, true));
  setIn('scontoCliente', fmtDec(parseDec(articolo.scontoCliente || 0), 2, true));
}

// Entrando nel campo Netto si seleziona il valore: si scrive subito quello nuovo
function onTableFocus(e) {
  const t = e.target;
  if (t instanceof HTMLInputElement && t.dataset.field === 'netto') selezionaAlFocus(t);
}

// Seleziona il contenuto appena entrati nel campo (dopo il tocco), ma non se si è già
// iniziato a scrivere: così il primo tasto sostituisce il valore senza perdere caratteri.
function selezionaAlFocus(inp) {
  inp.__xpSel = true;
  try { inp.select(); } catch (_) {}
  setTimeout(() => { if (inp.__xpSel && document.activeElement === inp) { try { inp.select(); } catch (_) {} } inp.__xpSel = false; }, 0);
}

// Uscendo dal campo Netto si mostra il valore effettivo (formattato)
function onTableBlur(e) {
  const t = e.target;
  if (!(t instanceof HTMLInputElement) || t.dataset.field !== 'netto') return;
  const idx = parseInt(t.dataset.index || '-1', 10);
  const art = articoliAggiunti[idx];
  if (art) t.value = fmtDec(computeRow(art).totaleNettoUnit, 2, false);
}

function aggiornaCalcoliRighe() {
  for (let i = 0; i < articoliAggiunti.length; i++) aggiornaCalcoliRiga(i);
}

// -------------------- RIMOZIONE --------------------
function rimuoviArticolo(index) {
  articoliAggiunti.splice(index, 1);
  renderTabellaArticoli();
  aggiornaTotaliGenerali();
  updateEquivalentDiscountDisplay();
}

function svuotaPreventivo() {
  if (articoliAggiunti.length === 0) {
    alert("Il preventivo è già vuoto.");
    return;
  }
  if (!confirm("Sei sicuro di voler rimuovere tutti gli articoli dal preventivo? Questa azione non può essere annullata.")) {
    return;
  }
  articoliAggiunti = [];
  renderTabellaArticoli();
  aggiornaTotaliGenerali();
  updateEquivalentDiscountDisplay();
  annullaArticoloManuale(); // Chiude la riga di input manuale se aperta
  azzeraPacchetto();        // nuovo preventivo: niente nome/note del pacchetto precedente
}

// -------------------- TOTALI --------------------
function aggiornaTotaliGenerali() {
  let totaleSenzaServizi = 0;
  let totaleConServizi = 0;
  let totaleVenduto = 0;
  let totaleDifferenzaSconto = 0;
  let totTr = 0, totIns = 0;

  articoliAggiunti.forEach(articolo => {
    const r = computeRow(articolo);
    totaleSenzaServizi += r.conMargineUnit * r.qta;
    totaleConServizi += r.granTotRiga;
    totaleVenduto += r.venduto;
    totaleDifferenzaSconto += r.differenza;
    totTr += r.trasportoUnit * r.qta;
    totIns += r.installazioneUnit * r.qta;
  });

  const imponibile = roundTwo(totaleConServizi);
  const vatRate = clamp(parseDec(smartSettings.vatRate ?? 22), 0, 100);
  const iva = roundTwo(imponibile * (vatRate / 100));
  const totaleIvato = roundTwo(imponibile + iva);

  let totaleDiv = document.getElementById("totaleGenerale");
  if (!totaleDiv) {
    totaleDiv = document.createElement("div");
    totaleDiv.id = "totaleGenerale";
    totaleDiv.style.padding = "1em";
    document.getElementById("report-section").insertAdjacentElement("beforebegin", totaleDiv);
  }

  const smart = !!smartSettings.smartMode;

  let html = "";
  if (!smart) {
    righeTotaliServizi(totaleSenzaServizi, totaleConServizi, totTr, totIns).forEach(riga => {
      const i = riga.lastIndexOf(':');
      html += `<strong>${riga.slice(0, i + 1)}</strong>${riga.slice(i + 1)}<br>`;
    });
    if (!XPRESS_AGENT) {
      html += `<strong>Totale Venduto:</strong> ${formatCurrency(totaleVenduto)}<br>`;
      html += `<strong>Totale Differenza Sconto:</strong> ${formatCurrency(totaleDifferenzaSconto)}`;
    }
  } else {
    const d = descriviServizi(totTr, totIns);
    const nota = [d.inclusi, d.esclusi].filter(Boolean).join(', ');
    html += `<strong>Imponibile (${nota}):</strong> ${formatCurrency(imponibile)}<br>`;
    if (smartSettings.showVAT) {
      html += `<strong>IVA (${vatRate.toFixed(1)}%):</strong> ${formatCurrency(iva)}<br>`;
      html += `<strong>Totale + IVA:</strong> ${formatCurrency(totaleIvato)}`;
    } else {
      html += `<strong>Totale:</strong> ${formatCurrency(imponibile)}`;
    }
  }

  if (!smart && smartSettings.showVAT) {
    html += `<br><br><strong>Imponibile:</strong> ${formatCurrency(imponibile)}<br>`;
    html += `<strong>IVA (${vatRate.toFixed(1)}%):</strong> ${formatCurrency(iva)}<br>`;
    html += `<strong>Totale + IVA:</strong> ${formatCurrency(totaleIvato)}`;
  }

  totaleDiv.innerHTML = html;
}

// -------------------- MANUALE --------------------
let manualeImmagine = '';          // foto scelta per la riga manuale (dataURL)
let manualeNettoDigitato = null;   // netto scritto a mano nella riga manuale (o null)

function mostraFormArticoloManuale() {
  const tableBody = document.querySelector("#articoli-table tbody");
  if (!tableBody) return;
  if (document.getElementById("manual-input-row")) return;

  const row = document.createElement("tr");
  row.id = "manual-input-row";

  manualeImmagine = '';
  manualeNettoDigitato = null;
  const accettaPdf = !!window.pdfjsLib;
  row.innerHTML = `
    <td data-col="codice">
      <input type="text" id="manualCodice" placeholder="Codice" />
      <span class="xp-man-foto">
        <label class="xp-man-foto-btn" title="Aggiungi la foto dell'articolo (JPG, PNG${accettaPdf ? ' o depliant PDF' : ''})">📷 Foto
          <input type="file" id="manualFoto" accept="image/*${accettaPdf ? ',application/pdf,.pdf' : ''}" hidden />
        </label>
        <span id="manualFotoPrev" class="xp-man-foto-prev" hidden></span>
      </span>
    </td>
    <td data-col="descrizione"><input type="text" id="manualDescrizione" placeholder="Descrizione" /></td>

    <td data-col="prezzoLordo"><input type="text" inputmode="decimal" id="manualPrezzo" placeholder="€" value="0" /></td>

    <td data-col="sconto1"><input type="text" inputmode="decimal" id="manualSconto1" placeholder="%" value="0" /></td>
    <td data-col="sconto2"><input type="text" inputmode="decimal" id="manualSconto2" placeholder="%" value="0" /></td>

    <td data-col="scontoCliente"><input type="text" inputmode="decimal" id="manualScontoCliente" placeholder="%" value="0" /></td>

    <td data-col="margine"><input type="text" inputmode="decimal" id="manualMargine" placeholder="%" value="0" /></td>

    <td data-col="totaleNetto"><input type="text" inputmode="decimal" id="manualNetto" placeholder="Netto €" title="Prezzo netto: puoi scriverlo direttamente" /></td>

    <td data-col="trasporto"><input type="text" inputmode="decimal" id="manualTrasporto" placeholder="€" value="0" /></td>
    <td data-col="installazione"><input type="text" inputmode="decimal" id="manualInstallazione" placeholder="€" value="0" /></td>

    <td data-col="qta"><input type="number" id="manualQuantita" placeholder="1" value="1" min="1" step="1" /></td>

    <td data-col="granTot"><span id="manualGranTotale">—</span></td>

    <td data-col="venduto"><input type="text" inputmode="decimal" id="manualVenduto" placeholder="€" value="0" /></td>
    <td data-col="diff"><span id="manualDifferenza">—</span></td>

    <td data-col="azioni">
      <button onclick="aggiungiArticoloManuale()">✅</button>
      <button onclick="annullaArticoloManuale()">❌</button>
    </td>
  `;

  tableBody.appendChild(row);

  [
    "manualPrezzo", "manualSconto1", "manualSconto2", "manualScontoCliente", "manualMargine",
    "manualTrasporto", "manualInstallazione", "manualQuantita", "manualVenduto"
  ].forEach(id => {
    const el = document.getElementById(id);
    if (!el) return;
    el.addEventListener("input", () => {
      if (el.type === 'text') el.value = sanitizeDecimalTyping(el.value);
      // cambiano prezzo/sconti/margine: il netto torna calcolato
      if (/^manual(Prezzo|Sconto1|Sconto2|ScontoCliente|Margine)$/.test(id)) manualeNettoDigitato = null;
      calcolaRigaManuale();
    });
  });

  // Netto scritto a mano: si ricavano lo sconto (o il lordo, se manca) e si aggiornano i campi
  const netEl = document.getElementById("manualNetto");
  if (netEl) {
    netEl.addEventListener("input", () => {
      netEl.__xpSel = false;
      netEl.value = sanitizeImportoTyping(netEl.value);
      const tmp = leggiRigaManuale();
      manualeNettoDigitato = netEl.value.trim() ? parseDec(netEl.value) : null;
      applicaNettoDigitato(tmp, parseDec(netEl.value));
      const put = (id, v) => { const x = document.getElementById(id); if (x) x.value = v; };
      put("manualPrezzo", fmtDec(parseDec(tmp.prezzoLordo), 2, true) || "0");
      put("manualSconto1", fmtDec(parseDec(tmp.sconto), 2, true) || "0");
      put("manualSconto2", fmtDec(parseDec(tmp.sconto2), 2, true) || "0");
      put("manualScontoCliente", fmtDec(parseDec(tmp.scontoCliente), 2, true) || "0");
      calcolaRigaManuale();
    });
    netEl.addEventListener("blur", () => calcolaRigaManuale(true));
    netEl.addEventListener("focus", () => selezionaAlFocus(netEl));
  }

  // Foto dell'articolo (immagine o depliant PDF): resta nel preventivo e va in stampa
  const fotoEl = document.getElementById("manualFoto");
  if (fotoEl) {
    fotoEl.addEventListener("change", async () => {
      const f = fotoEl.files && fotoEl.files[0];
      try { fotoEl.value = ''; } catch (_) {}
      if (!f) return;
      const prev = document.getElementById("manualFotoPrev");
      if (prev) { prev.hidden = false; prev.textContent = '…'; }
      try {
        const codice = (document.getElementById("manualCodice") || {}).value || '';
        manualeImmagine = await preparaImmagineArticolo(f, codice);
        if (prev) {
          prev.textContent = '';
          const img = new Image();
          img.alt = 'Foto articolo';
          img.src = manualeImmagine;
          const rm = document.createElement('button');
          rm.type = 'button';
          rm.className = 'xp-man-foto-rm';
          rm.title = 'Togli la foto';
          rm.textContent = '✕';
          rm.onclick = () => { manualeImmagine = ''; prev.textContent = ''; prev.hidden = true; };
          prev.appendChild(img);
          prev.appendChild(rm);
        }
      } catch (e) {
        console.warn('[Manuale] foto non caricata', e);
        manualeImmagine = '';
        if (prev) { prev.textContent = ''; prev.hidden = true; }
        alert(e && e.message ? e.message : "Impossibile usare questo file come foto. Prova con un JPG o PNG.");
      }
    });
  }

  applyColumnVisibility();
  calcolaRigaManuale(true);
}

// Foto per un articolo manuale -> dataURL JPEG ridimensionato (stesso formato delle miniature)
function preparaImmagineArticolo(file, codice) {
  if (window.XpressPDF && typeof window.XpressPDF.immagineDaFile === 'function') {
    return window.XpressPDF.immagineDaFile(file, codice);
  }
  return Promise.reject(new Error("Foto non disponibile in questa versione dell'app."));
}

// Valori correnti della riga manuale come oggetto articolo
function leggiRigaManuale() {
  const v = id => (document.getElementById(id) || {}).value;
  return {
    manuale: true,
    prezzoLordo: parseDec(v("manualPrezzo")),
    sconto: clamp(parseDec(v("manualSconto1")), 0, 100),
    sconto2: clamp(parseDec(v("manualSconto2")), 0, 100),
    scontoCliente: clamp(parseDec(v("manualScontoCliente")), 0, 100),
    margine: clamp(parseDec(v("manualMargine")), 0, 99.99)
  };
}

function calcolaRigaManuale(aggiornaNetto) {
  if (!document.getElementById("manualPrezzo")) return;
  const prezzoLordo = parseDec(document.getElementById("manualPrezzo").value);

  const sconto1 = clamp(parseDec(document.getElementById("manualSconto1").value), 0, 100);
  const sconto2 = clamp(parseDec(document.getElementById("manualSconto2").value), 0, 100);
  const scontoCliente = clamp(parseDec(document.getElementById("manualScontoCliente").value), 0, 100);

  const margine = clamp(parseDec(document.getElementById("manualMargine").value), 0, 99.99);

  const trasporto = Math.max(0, parseDec(document.getElementById("manualTrasporto").value));
  const installazione = Math.max(0, parseDec(document.getElementById("manualInstallazione").value));
  const quantita = Math.max(1, parseInt(document.getElementById("manualQuantita").value || '1', 10) || 1);
  const venduto = Math.max(0, parseDec(document.getElementById("manualVenduto").value));

  let conMargine = 0;
  let nettoMostrato = 0;

  if (manualeNettoDigitato !== null) {
    // netto scritto a mano: stesso calcolo che avrà la riga una volta aggiunta
    const tmp = leggiRigaManuale();
    applicaNettoDigitato(tmp, manualeNettoDigitato);
    const r = computeRow({ ...tmp, quantita: 1 });
    conMargine = r.conMargineUnit;
    nettoMostrato = r.totaleNettoUnit;
  } else if (smartSettings.showClientDiscount) {
    conMargine = roundTwo(prezzoLordo * (1 - scontoCliente / 100));
    nettoMostrato = conMargine;
  } else {
    const scontato = roundTwo(prezzoLordo * (1 - sconto1 / 100) * (1 - sconto2 / 100));
    conMargine = roundTwo(scontato / (1 - margine / 100));
    nettoMostrato = scontato;
  }

  const granTot = roundTwo((conMargine + trasporto + installazione) * quantita);
  const differenza = roundTwo(venduto - granTot);

  const netEl = document.getElementById("manualNetto");
  if (netEl && (aggiornaNetto === true || document.activeElement !== netEl)) {
    netEl.value = nettoMostrato > 0 ? fmtDec(nettoMostrato, 2, false) : '';
  }
  document.getElementById("manualGranTotale").textContent = formatCurrency(granTot);
  document.getElementById("manualDifferenza").textContent = formatCurrency(differenza);
}

function aggiungiArticoloManuale() {

  const codice = document.getElementById("manualCodice").value.trim();
  const descrizione = document.getElementById("manualDescrizione").value.trim();

  const prezzoLordo = parseDec(document.getElementById("manualPrezzo").value);
  const sconto = clamp(parseDec(document.getElementById("manualSconto1").value), 0, 100);
  const sconto2 = clamp(parseDec(document.getElementById("manualSconto2").value), 0, 100);
  const scontoCliente = clamp(parseDec(document.getElementById("manualScontoCliente").value), 0, 100);
  const margine = clamp(parseDec(document.getElementById("manualMargine").value), 0, 99.99);

  const costoTrasporto = Math.max(0, parseDec(document.getElementById("manualTrasporto").value));
  const costoInstallazione = Math.max(0, parseDec(document.getElementById("manualInstallazione").value));
  const quantita = Math.max(1, parseInt(document.getElementById("manualQuantita").value || '1', 10) || 1);
  const venduto = Math.max(0, parseDec(document.getElementById("manualVenduto").value));

  const nuovoArticolo = {
    codice,
    descrizione,
    prezzoLordo,
    sconto,
    sconto2,
    margine,
    scontoCliente,
    costoTrasporto,
    costoInstallazione,
    quantita,
    venduto,
    manuale: true
  };
  if (manualeImmagine) nuovoArticolo.immagine = manualeImmagine;
  // trasporto/installazione scritti nella riga manuale: il calcolo automatico non li sovrascrive
  if (costoTrasporto > 0) nuovoArticolo.__trManuale = true;
  if (costoInstallazione > 0) nuovoArticolo.__insManuale = true;

  // modalità "Sconto cliente": vale lo sconto cliente scritto nella riga
  // (sconti interni e margine sono nascosti e non devono sovrascriverlo)
  if (smartSettings.showClientDiscount) {
    nuovoArticolo.sconto = 0;
    nuovoArticolo.sconto2 = 0;
    nuovoArticolo.margine = 0;
  }

  // netto scritto a mano: si riapplica sui valori esatti (gli sconti a video sono arrotondati)
  if (manualeNettoDigitato !== null) applicaNettoDigitato(nuovoArticolo, manualeNettoDigitato);

  articoliAggiunti.push(nuovoArticolo);

  annullaArticoloManuale();
  renderTabellaArticoli();
  aggiornaTotaliGenerali();
  updateEquivalentDiscountDisplay();
}

function annullaArticoloManuale() {
  const row = document.getElementById("manual-input-row");
  if (row) row.remove();
  manualeImmagine = '';
  manualeNettoDigitato = null;
}

// -------------------- REPORTS --------------------
function generaReportSmartCliente() {
  let report = `${titoloReport("PREVENTIVO / ORDINE")}\n\n`;
  let imponibile = 0;

  const checkboxServizi = document.getElementById("toggleMostraServizi");
  const mostraServizi = !checkboxServizi || checkboxServizi.checked;
  let totTr = 0, totIns = 0;

  articoliAggiunti.forEach((articolo, index) => {
    const r = computeRow(articolo);

    const nettoCad = r.nettoCadSmart;
    const qta = r.qta;
    const totRiga = r.granTotRiga;

    imponibile += totRiga;
    totTr += r.trasportoUnit * qta;
    totIns += r.installazioneUnit * qta;

    report += `${index + 1}) ${articolo.descrizione}\n`;
    report += `Codice: ${articolo.codice}\n`;
    report += `Q.tà: ${qta}\n`;
    report += `Netto/cad: ${formatCurrency(nettoCad)}\n`;

    if (mostraServizi) {
      const righe = righeServiziArticolo(articolo, ' ');
      if (righe.length) report += `Servizi:\n${righe.join('\n')}\n`;
    }

    report += `Totale riga: ${formatCurrency(totRiga)}\n\n`;
  });

  imponibile = roundTwo(imponibile);
  report += bloccoNotePacchetto();

  const vatRate = clamp(parseDec(smartSettings.vatRate ?? 22), 0, 100);
  const iva = roundTwo(imponibile * (vatRate / 100));
  const totaleIvato = roundTwo(imponibile + iva);

  const d = descriviServizi(totTr, totIns);

  report += `RIEPILOGO\n`;
  report += `Imponibile (${[d.inclusi, d.esclusi].filter(Boolean).join(', ')}): ${formatCurrency(imponibile)}\n`;

  if (smartSettings.showVAT) {
    report += `IVA (${vatRate.toFixed(1)}%): ${formatCurrency(iva)}\n`;
    report += `Totale + IVA: ${formatCurrency(totaleIvato)}\n`;
  } else {
    report += `Totale: ${formatCurrency(imponibile)}\n`;
  }

  return report;
}

function generaReportTesto() {
  if (smartSettings.smartMode) return generaReportSmartCliente();

  let report = `${titoloReport("Report Articoli:")}\n\n`;
  let totaleSenzaServizi = 0;
  let totaleConServizi = 0;
  let sommaDifferenze = 0;
  let totaleVenduto = 0;

  const checkboxServizi = document.getElementById("toggleMostraServizi");
  mostraDettagliServizi = checkboxServizi && checkboxServizi.checked;

  const clientMode = !!smartSettings.showClientDiscount;
  let totTr = 0, totIns = 0;

  articoliAggiunti.forEach((articolo, index) => {
    const r = computeRow(articolo);

    totTr += r.trasportoUnit * r.qta;
    totIns += r.installazioneUnit * r.qta;
    sommaDifferenze += r.differenza;
    totaleVenduto += r.venduto;
    totaleSenzaServizi += r.conMargineUnit * r.qta;
    totaleConServizi += r.granTotRiga;

    report += `${index + 1}. Codice: ${articolo.codice}\n`;
    report += `Descrizione: ${articolo.descrizione}\n`;
    report += `Prezzo netto: ${formatCurrency(r.totaleNettoUnit)}\n`;

    if (!smartSettings.hideDiscounts) {
      if (clientMode) {
        report += `Sconto cliente: ${clamp(parseDec(articolo.scontoCliente || 0), 0, 100).toFixed(2)}%\n`;
      } else {
        report += `Sconto 1: ${r.sconto1}%\n`;
        report += `Sconto 2: ${r.sconto2}%\n`;
      }
    }

    report += `Quantità: ${r.qta}\n`;

    if (mostraDettagliServizi !== false) {
      righeServiziArticolo(articolo, ': ').forEach(riga => { report += `${riga}\n`; });
    }

    report += `Totale: ${formatCurrency(r.granTotRiga)}\n`;

    if (!smartSettings.hideVenduto) report += `Venduto A: ${formatCurrency(r.venduto || 0)}\n`;
    if (!smartSettings.hideDiff) report += `Differenza sconto: ${formatCurrency(r.differenza)}\n`;

    report += `\n`;
  });

  report += bloccoNotePacchetto();
  righeTotaliServizi(roundTwo(totaleSenzaServizi), roundTwo(totaleConServizi), totTr, totIns)
    .forEach(riga => { report += `${riga}\n`; });

  if (!smartSettings.hideVenduto) report += `Totale Venduto: ${totaleVenduto.toFixed(2)}€\n`;
  if (!smartSettings.hideDiff) report += `Totale Differenza Sconto: ${sommaDifferenze.toFixed(2)}€\n`;

  if (smartSettings.showVAT) {
    const imponibile = roundTwo(totaleConServizi);
    const vatRate = clamp(parseDec(smartSettings.vatRate ?? 22), 0, 100);
    const iva = roundTwo(imponibile * (vatRate / 100));
    const totaleIvato = roundTwo(imponibile + iva);

    report += `\nRIEPILOGO IVA\n`;
    report += `Imponibile: ${formatCurrency(imponibile)}\n`;
    report += `IVA (${vatRate.toFixed(1)}%): ${formatCurrency(iva)}\n`;
    report += `Totale + IVA: ${formatCurrency(totaleIvato)}\n`;
  }

  return report;
}

function reportVuoto() {
  if (articoliAggiunti.length) return false;
  alert("Nessun articolo nel preventivo: aggiungi almeno un articolo.");
  return true;
}

function inviaReportWhatsApp() {
  if (reportVuoto()) return;
  const report = generaReportTesto();
  mostraAnteprimaReport(report);
  apriWhatsAppConTesto(report);
}

// Nome storico mantenuto (usato dall'onclick in index.html): genera il TXT
function generaPDFReport() {
  if (reportVuoto()) return;
  const report = generaReportTesto();
  mostraAnteprimaReport(report);
  downloadTextFile(smartSettings.smartMode ? "preventivo_smart.txt" : "report.txt", report);
}

function generaReportTestoSenzaMargine() {
  if (smartSettings.smartMode) return generaReportSmartCliente();

  let report = `${titoloReport("Report Articoli (senza Margine):")}\n\n`;
  let totaleSenzaServizi = 0;
  let totaleConServizi = 0;

  const checkboxServizi = document.getElementById("toggleMostraServizi");
  const mostraServizi = !checkboxServizi || checkboxServizi.checked;

  const clientMode = !!smartSettings.showClientDiscount;
  let totTr = 0, totIns = 0;

  articoliAggiunti.forEach((articolo, index) => {
    const prezzoLordo = parseDec(articolo.prezzoLordo || 0);
    const quantita = Math.max(1, parseInt(articolo.quantita || 1, 10) || 1);

    let prezzoNetto = 0;

    if (clientMode) {
      const sc = clamp(parseDec(articolo.scontoCliente || 0), 0, 100);
      prezzoNetto = roundTwo(prezzoLordo * (1 - sc / 100));
    } else {
      const sconto1 = clamp(parseDec(articolo.sconto || 0), 0, 100);
      const sconto2 = clamp(parseDec(articolo.sconto2 || 0), 0, 100);
      prezzoNetto = roundTwo(prezzoLordo * (1 - sconto1 / 100) * (1 - sconto2 / 100));
    }

    const servizi = serviziArticolo(articolo);
    totTr += servizi.tr * quantita;
    totIns += servizi.ins * quantita;

    const granTotale = (prezzoNetto + servizi.tr + servizi.ins) * quantita;

    const granTotaleFinal = roundTwo(granTotale);

    totaleSenzaServizi += prezzoNetto * quantita;
    totaleConServizi += granTotaleFinal;

    report += `${index + 1}. Codice: ${articolo.codice}\n`;
    report += `Descrizione: ${articolo.descrizione}\n`;
    report += `Prezzo netto: ${formatCurrency(prezzoNetto)}\n`;

    if (!smartSettings.hideDiscounts) {
      if (clientMode) {
        report += `Sconto cliente: ${clamp(parseDec(articolo.scontoCliente || 0), 0, 100).toFixed(2)}%\n`;
      } else {
        report += `Sconto 1: ${clamp(parseDec(articolo.sconto || 0), 0, 100)}%\n`;
        report += `Sconto 2: ${clamp(parseDec(articolo.sconto2 || 0), 0, 100)}%\n`;
      }
    }

    report += `Quantità: ${quantita}\n`;

    if (mostraServizi) {
      righeServiziArticolo(articolo, ': ').forEach(riga => { report += `${riga}\n`; });
    }

    report += `Totale: ${formatCurrency(granTotaleFinal)}\n\n`;
  });

  report += bloccoNotePacchetto();
  righeTotaliServizi(roundTwo(totaleSenzaServizi), roundTwo(totaleConServizi), totTr, totIns)
    .forEach(riga => { report += `${riga}\n`; });

  if (smartSettings.showVAT) {
    const imponibile = roundTwo(totaleConServizi);
    const vatRate = clamp(parseDec(smartSettings.vatRate ?? 22), 0, 100);
    const iva = roundTwo(imponibile * (vatRate / 100));
    const totaleIvato = roundTwo(imponibile + iva);

    report += `\nRIEPILOGO IVA\n`;
    report += `Imponibile: ${formatCurrency(imponibile)}\n`;
    report += `IVA (${vatRate.toFixed(1)}%): ${formatCurrency(iva)}\n`;
    report += `Totale + IVA: ${formatCurrency(totaleIvato)}\n`;
  }

  return report;
}

function inviaReportWhatsAppSenzaMargine() {
  if (reportVuoto()) return;
  const report = generaReportTestoSenzaMargine();
  mostraAnteprimaReport(report);
  apriWhatsAppConTesto(report);
}

function generaTXTReportSenzaMargine() {
  if (reportVuoto()) return;
  const report = generaReportTestoSenzaMargine();
  mostraAnteprimaReport(report);
  downloadTextFile(smartSettings.smartMode ? "preventivo_smart.txt" : "report_senza_margine.txt", report);
}
