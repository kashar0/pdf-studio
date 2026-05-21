/**
 * Popup launcher — receives the dropped PDF and opens the editor in a new tab.
 * Uses IndexedDB to hand off file bytes (no size limit, no base64 inflation).
 */

const fileInput = document.getElementById('fileInput');
const dz = document.getElementById('dz');
const errEl = document.getElementById('err');

function showErr(msg) {
  errEl.textContent = '⚠  ' + msg;
  errEl.classList.add('on');
}
function clearErr() {
  errEl.classList.remove('on');
  errEl.textContent = '';
}

// ─── Tiny IndexedDB helper ────────────────────────────────────────────────
function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('pdfstudio', 1);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains('handoff')) {
        db.createObjectStore('handoff', { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror   = () => reject(req.error);
  });
}

async function stashFile(file) {
  const db = await openDB();
  const id = 'pdf_' + Date.now();
  const buf = await file.arrayBuffer();
  await new Promise((resolve, reject) => {
    const tx = db.transaction('handoff', 'readwrite');
    tx.objectStore('handoff').put({
      id,
      name: file.name,
      size: file.size,
      data: buf,        // ArrayBuffer stored directly
      ts: Date.now(),
    });
    tx.oncomplete = resolve;
    tx.onerror    = () => reject(tx.error);
  });
  db.close();
  return id;
}

async function openInEditor(file) {
  clearErr();
  if (!file.name.toLowerCase().endsWith('.pdf')) {
    showErr('Please select a valid .pdf file.');
    return;
  }

  try {
    const id = await stashFile(file);
    const url = chrome.runtime.getURL('editor.html') + '?k=' + encodeURIComponent(id);
    chrome.tabs.create({ url });
    window.close();
  } catch (err) {
    showErr('Could not load file: ' + (err.message || err));
  }
}

fileInput.addEventListener('change', () => {
  const f = fileInput.files[0];
  if (f) openInEditor(f);
});

dz.addEventListener('dragover', e => {
  e.preventDefault();
  dz.classList.add('over');
});
dz.addEventListener('dragleave', () => dz.classList.remove('over'));
dz.addEventListener('drop', e => {
  e.preventDefault();
  dz.classList.remove('over');
  const f = e.dataTransfer.files[0];
  if (f) openInEditor(f);
});
