/**
 * PDF Studio — Editor
 * Handles: page rendering, selection, deletion, drag-reorder, rotation, compression export.
 */

pdfjsLib.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL('lib/pdf.worker.min.js');

// ─── State ────────────────────────────────────────────────────────────────
const state = {
  fileName: '',
  fileSize: 0,           // bytes
  pdf: null,             // pdf.js document
  pdfBytes: null,        // original bytes for pdf-lib loading

  // Per-page state. Each entry: { origIndex, deleted, rotation (0/90/180/270), selected, w, h }
  pages: [],

  // Compression settings
  preset: 'balanced',
  dpi: 120,
  quality: 75,
  colorMode: 'color',

  // Page scope (for compression)
  scope: 'all',          // 'all' | 'selected'

  // UI
  thumbSize: 160,
};

// ─── Preset definitions ──────────────────────────────────────────────────
const PRESETS = {
  lossless:  { dpi: 300, quality: 95, label: 'Lossless'  },
  balanced:  { dpi: 120, quality: 75, label: 'Balanced'  },
  email:     { dpi: 96,  quality: 60, label: 'Email'     },
  max:       { dpi: 72,  quality: 45, label: 'Maximum'   },
};

// ─── DOM ──────────────────────────────────────────────────────────────────
const $ = id => document.getElementById(id);
const grid       = $('pageGrid');
const loadingEl  = $('loadingScreen');
const loadingTxt = $('loadingText');
const toolbar    = $('gridToolbar');
const fileInfoEl = $('fileInfo');
const fileNameEl = $('fileName');
const fileMetaEl = $('fileMeta');
const btnExport  = $('btnExport');
const btnReset   = $('btnReset');

// ─── Helpers ──────────────────────────────────────────────────────────────
function fmtBytes(b) {
  if (b < 1024)         return b + ' B';
  if (b < 1024 * 1024)  return (b / 1024).toFixed(1) + ' KB';
  if (b < 1024 ** 3)    return (b / 1024 / 1024).toFixed(2) + ' MB';
  return (b / 1024 ** 3).toFixed(2) + ' GB';
}

function showToast(msg, ms = 3500) {
  const t = $('toast');
  t.textContent = '⚠  ' + msg;
  t.classList.add('on');
  setTimeout(() => t.classList.remove('on'), ms);
}

// ─── IndexedDB helper to retrieve stashed file ────────────────────────────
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

async function fetchAndClearFile(id) {
  const db = await openDB();
  const record = await new Promise((resolve, reject) => {
    const tx = db.transaction('handoff', 'readonly');
    const req = tx.objectStore('handoff').get(id);
    req.onsuccess = () => resolve(req.result);
    req.onerror   = () => reject(req.error);
  });
  // Clear the entry
  await new Promise((resolve) => {
    const tx = db.transaction('handoff', 'readwrite');
    tx.objectStore('handoff').delete(id);
    tx.oncomplete = resolve;
    tx.onerror    = resolve;
  });
  // Cleanup any older records (>10 min)
  await new Promise((resolve) => {
    const tx = db.transaction('handoff', 'readwrite');
    const store = tx.objectStore('handoff');
    const cutoff = Date.now() - 10 * 60 * 1000;
    store.openCursor().onsuccess = (e) => {
      const cur = e.target.result;
      if (!cur) return;
      if (cur.value.ts && cur.value.ts < cutoff) cur.delete();
      cur.continue();
    };
    tx.oncomplete = resolve;
    tx.onerror    = resolve;
  });
  db.close();
  return record;
}

// ─── Load PDF on startup ──────────────────────────────────────────────────
async function init() {
  const params = new URLSearchParams(window.location.search);
  const key = params.get('k');

  if (!key) {
    loadingTxt.textContent = 'NO FILE PROVIDED';
    return;
  }

  loadingTxt.textContent = 'LOADING PDF…';

  try {
    const record = await fetchAndClearFile(key);
    if (!record) {
      loadingTxt.textContent = 'FILE DATA NOT FOUND — REOPEN FROM POPUP';
      return;
    }

    state.fileName = record.name;
    state.fileSize = record.size;

    // Store as a plain Array (not ArrayBuffer/Uint8Array) so it can NEVER be
    // transferred or detached by pdf.js or pdf-lib on repeated exports.
    // We convert back to Uint8Array on demand for each library call.
    const u8 = new Uint8Array(record.data);
    state.pdfBytes = Array.from(u8);   // plain JS Array — immune to transfer/detach

    // Load with pdf.js — give it a fresh copy, not the stored array
    state.pdf = await pdfjsLib.getDocument({ data: new Uint8Array(state.pdfBytes) }).promise;

    // Initialize page state
    state.pages = [];
    for (let i = 1; i <= state.pdf.numPages; i++) {
      state.pages.push({
        origIndex: i,
        deleted: false,
        rotation: 0,
        selected: false,
        w: 0, h: 0,
      });
    }

    // Show file info
    fileInfoEl.style.display = 'flex';
    fileNameEl.textContent = state.fileName;
    fileMetaEl.textContent = fmtBytes(state.fileSize) + ' · ' + state.pdf.numPages + ' pages';

    // Hide loading, show toolbar
    loadingEl.style.display = 'none';
    toolbar.style.display = 'flex';
    btnExport.disabled = false;
    btnReset.disabled = false;

    // Render initial grid
    renderGrid();
    updateStats();
    updateToolbarInfo();

  } catch (err) {
    console.error('Init error:', err);
    loadingTxt.textContent = 'FAILED TO LOAD: ' + (err.message || err);
  }
}

// ─── Rendering ────────────────────────────────────────────────────────────
function renderGrid() {
  grid.innerHTML = '';
  state.pages.forEach((page, idx) => {
    const card = buildCard(page, idx);
    grid.appendChild(card);
  });
  // Lazy render thumbnails as they come into view
  requestIdleCallback ? requestIdleCallback(renderVisibleThumbs) : setTimeout(renderVisibleThumbs, 50);
}

function buildCard(page, displayIdx) {
  const card = document.createElement('div');
  card.className = 'page-card';
  if (page.deleted)  card.classList.add('deleted');
  if (page.selected) card.classList.add('selected');
  if (page.rotation === 90)  card.classList.add('rotated-90');
  if (page.rotation === 180) card.classList.add('rotated-180');
  if (page.rotation === 270) card.classList.add('rotated-270');
  card.draggable = !page.deleted;
  card.dataset.idx = displayIdx;

  // Thumbnail container
  const thumb = document.createElement('div');
  thumb.className = 'page-thumb';
  // Skeleton until rendered
  const skel = document.createElement('div');
  skel.className = 'page-thumb-skel';
  thumb.appendChild(skel);
  card.appendChild(thumb);

  // Hover overlay actions
  const overlay = document.createElement('div');
  overlay.className = 'page-overlay';
  const overlayActions = document.createElement('div');
  overlayActions.className = 'page-actions-top';
  overlayActions.innerHTML = `
    <button class="pa-btn" data-act="rot-l" title="Rotate left">
      <svg viewBox="0 0 14 14" fill="none"><path d="M3 7a4 4 0 101.5-3.1M3 2v3h3" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>
    </button>
    <button class="pa-btn" data-act="rot-r" title="Rotate right">
      <svg viewBox="0 0 14 14" fill="none"><path d="M11 7a4 4 0 11-1.5-3.1M11 2v3h-3" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>
    </button>
    <button class="pa-btn danger" data-act="del" title="Delete page">
      <svg viewBox="0 0 14 14" fill="none"><path d="M3 4h8M5.5 4V3a1 1 0 011-1h1a1 1 0 011 1v1M4.5 4l.5 8a1 1 0 001 1h3a1 1 0 001-1l.5-8" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>
    </button>`;
  overlay.appendChild(overlayActions);
  card.appendChild(overlay);

  // Footer
  const meta = document.createElement('div');
  meta.className = 'page-meta';
  const num = document.createElement('span');
  num.className = 'page-num';
  num.innerHTML = (displayIdx + 1) + '<span class="orig"> / orig p' + page.origIndex + '</span>';
  const size = document.createElement('span');
  size.className = 'page-size';
  size.textContent = page.rotation ? page.rotation + '°' : '';
  meta.appendChild(num);
  meta.appendChild(size);
  card.appendChild(meta);

  // Click-to-toggle selection
  card.addEventListener('click', (e) => {
    // Skip if clicking on action button
    if (e.target.closest('.pa-btn')) return;
    if (page.deleted) return;
    page.selected = !page.selected;
    card.classList.toggle('selected');
    updateToolbarInfo();
    updateStats();
  });

  // Action buttons
  overlayActions.querySelectorAll('.pa-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const act = btn.dataset.act;
      if (act === 'del') {
        page.deleted = true;
        page.selected = false;
        card.classList.add('deleted');
        card.classList.remove('selected');
        card.draggable = false;
        updateStats();
        updateToolbarInfo();
      } else if (act === 'rot-l') {
        rotatePage(currentIdx(card), -90);
      } else if (act === 'rot-r') {
        rotatePage(currentIdx(card), 90);
      }
    });
  });

  // Drag & drop reorder
  card.addEventListener('dragstart', (e) => {
    if (page.deleted) { e.preventDefault(); return; }
    card.classList.add('dragging');
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', String(currentIdx(card)));
  });
  card.addEventListener('dragend', () => {
    card.classList.remove('dragging');
    document.querySelectorAll('.page-card').forEach(c => {
      c.classList.remove('drag-over-left', 'drag-over-right');
    });
  });
  card.addEventListener('dragover', (e) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    // Skip indicator when hovering the dragged card itself
    if (card.classList.contains('dragging')) {
      document.querySelectorAll('.page-card').forEach(c => {
        c.classList.remove('drag-over-left', 'drag-over-right');
      });
      return;
    }
    const rect = card.getBoundingClientRect();
    const isLeft = (e.clientX - rect.left) < rect.width / 2;
    document.querySelectorAll('.page-card').forEach(c => {
      c.classList.remove('drag-over-left', 'drag-over-right');
    });
    card.classList.add(isLeft ? 'drag-over-left' : 'drag-over-right');
  });
  card.addEventListener('dragleave', () => {
    card.classList.remove('drag-over-left', 'drag-over-right');
  });
  card.addEventListener('drop', (e) => {
    e.preventDefault();
    const fromIdx = parseInt(e.dataTransfer.getData('text/plain'), 10);
    const thisIdx = currentIdx(card);
    if (isNaN(fromIdx) || fromIdx === thisIdx) return;
    const rect = card.getBoundingClientRect();
    const isLeft = (e.clientX - rect.left) < rect.width / 2;
    let toIdx = thisIdx + (isLeft ? 0 : 1);
    if (fromIdx < toIdx) toIdx -= 1;
    movePage(fromIdx, toIdx);
  });

  return card;
}

function rotatePage(displayIdx, delta) {
  const p = state.pages[displayIdx];
  p.rotation = ((p.rotation + delta) % 360 + 360) % 360;
  // Re-render this single card to apply rotation
  const oldCard = grid.children[displayIdx];
  const newCard = buildCard(p, displayIdx);
  // Preserve cached thumbnail
  const oldThumbCanvas = oldCard.querySelector('.page-thumb canvas');
  if (oldThumbCanvas) {
    const newThumb = newCard.querySelector('.page-thumb');
    newThumb.innerHTML = '';
    newThumb.appendChild(oldThumbCanvas);
  }
  grid.replaceChild(newCard, oldCard);
  // Re-render thumbnails for newly-visible cards (no-op for already-rendered)
  requestIdleCallback ? requestIdleCallback(renderVisibleThumbs) : setTimeout(renderVisibleThumbs, 30);
}

function currentIdx(card) {
  return Array.prototype.indexOf.call(grid.children, card);
}

function movePage(fromIdx, toIdx) {
  if (fromIdx === toIdx) return;
  // Update state array
  const [moved] = state.pages.splice(fromIdx, 1);
  state.pages.splice(toIdx, 0, moved);
  // Move the DOM node directly — preserves rendered thumbnails, no flicker, no re-render
  const movingCard = grid.children[fromIdx];
  if (!movingCard) return;
  grid.removeChild(movingCard);
  // After removal, insert before the child currently at toIdx (or append if past end)
  const anchor = grid.children[toIdx] || null;
  grid.insertBefore(movingCard, anchor);
  // Refresh display page numbers for all cards (indices shifted)
  updatePageNumbers();
  updateStats();
  updateToolbarInfo();
}

function updatePageNumbers() {
  Array.from(grid.children).forEach((card, idx) => {
    const numEl = card.querySelector('.page-num');
    if (!numEl) return;
    const page = state.pages[idx];
    if (!page) return;
    numEl.innerHTML = (idx + 1) + '<span class="orig"> / orig p' + page.origIndex + '</span>';
  });
}

// ─── Lazy thumbnail rendering ─────────────────────────────────────────────
let thumbnailRenderQueue = [];
let renderingThumb = false;

function renderVisibleThumbs() {
  // Find cards whose skeleton is still showing and are reasonably close to viewport
  const cards = Array.from(grid.children);
  const viewport = document.querySelector('.canvas-area').getBoundingClientRect();
  const buffer = 800; // px above/below viewport to pre-render

  cards.forEach((card, idx) => {
    const rect = card.getBoundingClientRect();
    const visible = rect.bottom > viewport.top - buffer && rect.top < viewport.bottom + buffer;
    if (!visible) return;
    const thumb = card.querySelector('.page-thumb');
    if (!thumb || thumb.querySelector('canvas')) return;
    const page = state.pages[idx];
    if (!page) return;
    if (!thumbnailRenderQueue.find(q => q.origIndex === page.origIndex && q.thumb === thumb)) {
      thumbnailRenderQueue.push({ origIndex: page.origIndex, thumb });
    }
  });

  if (!renderingThumb) processThumbQueue();
}

async function processThumbQueue() {
  if (thumbnailRenderQueue.length === 0) {
    renderingThumb = false;
    return;
  }
  renderingThumb = true;
  const { origIndex, thumb } = thumbnailRenderQueue.shift();

  try {
    // Skip if thumb is no longer in the DOM
    if (!thumb.isConnected) {
      requestAnimationFrame(processThumbQueue);
      return;
    }
    const pdfPage = await state.pdf.getPage(origIndex);
    const vp1 = pdfPage.getViewport({ scale: 1 });
    const targetW = state.thumbSize;
    const scale = targetW / vp1.width;
    const vp = pdfPage.getViewport({ scale });

    // Cache page natural dimensions in state
    const stIndex = state.pages.findIndex(p => p.origIndex === origIndex);
    if (stIndex !== -1) {
      state.pages[stIndex].w = vp1.width;
      state.pages[stIndex].h = vp1.height;
    }

    const canvas = document.createElement('canvas');
    canvas.width  = Math.floor(vp.width);
    canvas.height = Math.floor(vp.height);
    const ctx = canvas.getContext('2d');
    await pdfPage.render({ canvasContext: ctx, viewport: vp }).promise;

    if (thumb.isConnected) {
      thumb.innerHTML = '';
      thumb.appendChild(canvas);
    }
  } catch (e) {
    console.error('Thumb render error', e);
  }

  requestAnimationFrame(processThumbQueue);
}

// Re-trigger lazy render on scroll
$('canvasArea').addEventListener('scroll', () => {
  if (requestIdleCallback) {
    requestIdleCallback(renderVisibleThumbs);
  } else {
    setTimeout(renderVisibleThumbs, 50);
  }
});

// ─── Toolbar / Sidebar wiring ─────────────────────────────────────────────
function updateToolbarInfo() {
  const total    = state.pages.length;
  const kept     = state.pages.filter(p => !p.deleted).length;
  const selected = state.pages.filter(p => p.selected && !p.deleted).length;
  $('tbCount').textContent = kept + (kept === 1 ? ' page' : ' pages')
                              + (kept !== total ? ` (${total - kept} deleted)` : '');
  $('tbSelected').textContent = selected + ' selected';
}

function updateStats() {
  const kept = state.pages.filter(p => !p.deleted).length;
  $('statOriginal').textContent = fmtBytes(state.fileSize);
  $('statPages').textContent    = kept + ' / ' + state.pages.length;

  // Estimate output size: scale by page ratio + compression factor
  if (kept === 0) {
    $('statEstimated').textContent = '—';
    $('statSavings').textContent   = '—';
    return;
  }
  const pageRatio = kept / state.pages.length;
  const dpiFactor = Math.pow(state.dpi / 200, 2); // size scales ~ DPI²
  const qualFactor = state.colorMode === 'grayscale' ? 0.55 : 1;
  // JPEG quality affects size roughly linearly above 50, super-linear below
  const qBase = state.quality / 100;
  const qMul = qBase < 0.5 ? Math.pow(qBase, 1.5) : qBase;
  // Heuristic: lossless preset ≈ 0.85x of original (just structure dedupe + recompress)
  let est;
  if (state.preset === 'lossless') {
    est = state.fileSize * pageRatio * 0.92;
  } else {
    // The base assumption: full quality color at 200 DPI ≈ original size
    est = state.fileSize * pageRatio * Math.max(0.05, dpiFactor * qMul * qualFactor);
  }
  est = Math.round(est);

  $('statEstimated').textContent = fmtBytes(est);
  const savePct = Math.max(0, Math.round((1 - est / state.fileSize) * 100));
  $('statSavings').textContent   = '−' + savePct + '%';
}

// Preset card clicks
document.querySelectorAll('.preset').forEach(card => {
  card.addEventListener('click', () => {
    document.querySelectorAll('.preset').forEach(c => c.classList.remove('active'));
    card.classList.add('active');
    const p = card.dataset.preset;
    state.preset = p;
    state.dpi     = PRESETS[p].dpi;
    state.quality = PRESETS[p].quality;
    $('dpiSlider').value     = state.dpi;
    $('qualitySlider').value = state.quality;
    $('dpiValue').textContent     = state.dpi;
    $('qualityValue').textContent = state.quality + '%';
    updateStats();
  });
});

// Sliders
$('dpiSlider').addEventListener('input', e => {
  state.dpi = parseInt(e.target.value, 10);
  $('dpiValue').textContent = state.dpi;
  // Switch preset off when manually adjusting
  document.querySelectorAll('.preset').forEach(c => c.classList.remove('active'));
  state.preset = 'custom';
  updateStats();
});
$('qualitySlider').addEventListener('input', e => {
  state.quality = parseInt(e.target.value, 10);
  $('qualityValue').textContent = state.quality + '%';
  document.querySelectorAll('.preset').forEach(c => c.classList.remove('active'));
  state.preset = 'custom';
  updateStats();
});
$('colorMode').addEventListener('change', e => {
  state.colorMode = e.target.value;
  $('colorValue').textContent = state.colorMode === 'grayscale' ? 'Gray' : 'Color';
  updateStats();
});

// Toolbar buttons
$('tbSelectAll').addEventListener('click', selectAll);
$('tbDeselectAll').addEventListener('click', deselectAll);
$('tbDelete').addEventListener('click', deleteSelected);
$('tbRotL').addEventListener('click', () => rotateSelected(-90));
$('tbRotR').addEventListener('click', () => rotateSelected(90));
$('tbZoomIn').addEventListener('click', () => zoom(1));
$('tbZoomOut').addEventListener('click', () => zoom(-1));

$('actSelectAll').addEventListener('click', selectAll);
$('actInvertSel').addEventListener('click', invertSelection);
$('actDeleteSel').addEventListener('click', deleteSelected);
$('actRotateLeft').addEventListener('click', () => rotateSelected(-90));
$('actRotateRight').addEventListener('click', () => rotateSelected(90));

function selectAll() {
  state.pages.forEach(p => { if (!p.deleted) p.selected = true; });
  refreshCardSelectionState();
}
function deselectAll() {
  state.pages.forEach(p => p.selected = false);
  refreshCardSelectionState();
}
function invertSelection() {
  state.pages.forEach(p => { if (!p.deleted) p.selected = !p.selected; });
  refreshCardSelectionState();
}
function deleteSelected() {
  let count = 0;
  state.pages.forEach(p => {
    if (p.selected && !p.deleted) { p.deleted = true; p.selected = false; count++; }
  });
  if (count === 0) {
    showToast('No pages selected to delete');
    return;
  }
  renderGrid();
  updateStats();
  updateToolbarInfo();
}
function rotateSelected(delta) {
  let count = 0;
  state.pages.forEach(p => {
    if (p.selected && !p.deleted) {
      p.rotation = ((p.rotation + delta) % 360 + 360) % 360;
      count++;
    }
  });
  if (count === 0) {
    showToast('No pages selected to rotate');
    return;
  }
  renderGrid();
  updateStats();
}
function refreshCardSelectionState() {
  Array.from(grid.children).forEach((card, i) => {
    const p = state.pages[i];
    if (!p) return;
    card.classList.toggle('selected', !!p.selected);
  });
  updateToolbarInfo();
  updateStats();
}

function zoom(direction) {
  const sizes = [110, 130, 160, 190, 230, 270];
  let idx = sizes.indexOf(state.thumbSize);
  if (idx === -1) idx = 2;
  idx = Math.max(0, Math.min(sizes.length - 1, idx + direction));
  state.thumbSize = sizes[idx];
  grid.style.setProperty('--thumb-w', state.thumbSize + 'px');
  $('tbZoomVal').textContent = state.thumbSize + 'px';
  // Re-render thumbnails at new size
  Array.from(grid.children).forEach((card) => {
    const thumb = card.querySelector('.page-thumb');
    if (thumb) {
      thumb.innerHTML = '';
      const skel = document.createElement('div');
      skel.className = 'page-thumb-skel';
      thumb.appendChild(skel);
    }
  });
  thumbnailRenderQueue = [];
  setTimeout(renderVisibleThumbs, 50);
}

// Reset
btnReset.addEventListener('click', () => {
  if (!confirm('Reset all changes? This will undo all deletions, reorders, and rotations.')) return;
  // Restore original order
  state.pages.sort((a, b) => a.origIndex - b.origIndex);
  state.pages.forEach(p => {
    p.deleted = false;
    p.selected = false;
    p.rotation = 0;
  });
  renderGrid();
  updateStats();
  updateToolbarInfo();
});

// Keyboard shortcuts
window.addEventListener('keydown', (e) => {
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT') return;
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
    e.preventDefault();
    selectAll();
  } else if (e.key === 'Delete' || e.key === 'Backspace') {
    if (state.pages.some(p => p.selected)) {
      e.preventDefault();
      deleteSelected();
    }
  } else if (e.key === 'Escape') {
    deselectAll();
  }
});

// ─── Export — the actual heavy lifting ────────────────────────────────────
btnExport.addEventListener('click', exportPDF);

async function exportPDF() {
  const keptPages = state.pages.filter(p => !p.deleted);
  if (keptPages.length === 0) {
    showToast('No pages to export. Add or restore at least one page.');
    return;
  }

  const modal = $('exportModal');

  // Fully rebuild modal body HTML every time — showSuccess() wipes it,
  // so cached element refs ($('exportTitle') etc.) become null on 2nd export.
  $('exportModalBody').className = 'modal';
  $('exportModalBody').innerHTML = `
    <div class="modal-title" id="exportTitle">
      <svg viewBox="0 0 14 14" fill="none" style="width:14px;height:14px;color:var(--indigo)">
        <path d="M2 4h10M2 10h10M5 6.5l2-2 2 2M9 7.5l-2 2-2-2"
          stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
      </svg>
      Building your PDF
    </div>
    <div class="modal-sub" id="exportSub">${
      state.preset === 'lossless'
        ? 'Lossless: copying pages without re-rasterizing…'
        : `${PRESETS[state.preset]?.label || 'Custom'} compression at ${state.dpi} DPI, quality ${state.quality}%…`
    }</div>
    <div class="modal-prog-track">
      <div class="modal-prog-fill" id="exportFill"></div>
    </div>
    <div class="modal-prog-detail">
      <span id="exportStep">Preparing…</span>
      <span id="exportPct">0%</span>
    </div>
  `;

  modal.classList.add('on');

  // Now safe to grab refs — elements were just created above
  const exportStep = $('exportStep');
  const exportPct  = $('exportPct');
  const exportFill = $('exportFill');

  const setProg = (pct, step) => {
    exportFill.style.width = pct + '%';
    exportPct.textContent = Math.round(pct) + '%';
    if (step) exportStep.textContent = step;
  };

  try {
    setProg(2, 'Initializing…');

    const { PDFDocument, degrees } = PDFLib;
    const t0 = performance.now();

    let outputBytes;

    if (state.preset === 'lossless') {
      // Lossless: use pdf-lib to copy + apply rotations + reorder, no re-rasterizing
      setProg(8, 'Loading source…');
      const srcDoc = await PDFDocument.load(new Uint8Array(state.pdfBytes));
      const newDoc = await PDFDocument.create();

      const orderedOrigIndices = keptPages.map(p => p.origIndex - 1);
      setProg(20, 'Copying pages…');
      const copied = await newDoc.copyPages(srcDoc, orderedOrigIndices);

      copied.forEach((page, i) => {
        const orig = keptPages[i];
        if (orig.rotation) {
          // pdf-lib accepts degrees (can be cumulative on existing rotation)
          const existing = page.getRotation().angle || 0;
          page.setRotation(degrees(existing + orig.rotation));
        }
        newDoc.addPage(page);
        const pct = 20 + ((i + 1) / copied.length) * 60;
        setProg(pct, `Copying page ${i + 1} of ${copied.length}`);
      });

      setProg(85, 'Saving (with object dedupe)…');
      // useObjectStreams=true and addDefaultPage:false enable structural compression
      outputBytes = await newDoc.save({ useObjectStreams: true });
    } else {
      // Re-rasterize each kept page at target DPI/quality.
      // IMPORTANT: always load a FRESH pdf.js document for export.
      // Reusing state.pdf causes getPage() to return a cached page object whose
      // internal render stream may be exhausted from a previous export, causing
      // subsequent exports to silently produce nothing.
      setProg(4, 'Loading fresh render source…');
      const renderDoc = await pdfjsLib.getDocument({ data: new Uint8Array(state.pdfBytes) }).promise;

      const newDoc = await PDFDocument.create();
      const total = keptPages.length;

      // PDF.js uses 96 DPI = scale 1.0
      const scale = state.dpi / 96;
      const jpegQ = state.quality / 100;

      for (let i = 0; i < total; i++) {
        const meta = keptPages[i];
        const pct = 5 + (i / total) * 88;
        setProg(pct, `Compressing page ${i + 1} of ${total}…`);

        // Use renderDoc (fresh instance) — never reuse state.pdf for export
        const pdfPage = await renderDoc.getPage(meta.origIndex);
        const vp1 = pdfPage.getViewport({ scale: 1 });
        const vp  = pdfPage.getViewport({ scale });

        const canvas = document.createElement('canvas');
        canvas.width  = Math.floor(vp.width);
        canvas.height = Math.floor(vp.height);
        const ctx = canvas.getContext('2d');

        // White background to avoid transparency overhead in JPEG
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        await pdfPage.render({ canvasContext: ctx, viewport: vp }).promise;

        // Grayscale conversion
        if (state.colorMode === 'grayscale') {
          const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
          const d = imgData.data;
          for (let j = 0; j < d.length; j += 4) {
            const g = Math.round(d[j] * 0.299 + d[j + 1] * 0.587 + d[j + 2] * 0.114);
            d[j] = d[j + 1] = d[j + 2] = g;
          }
          ctx.putImageData(imgData, 0, 0);
        }

        const jpegDataUrl = canvas.toDataURL('image/jpeg', jpegQ);
        const jpegBytes = base64ToUint8Array(jpegDataUrl.split(',')[1]);
        const embeddedJpg = await newDoc.embedJpg(jpegBytes);

        // Page dimensions in PDF points (1 inch = 72 points)
        // Match natural page size (vp1 is 96 DPI px). Convert to points: px / 96 * 72 = px * 0.75
        let pageW = vp1.width  * 72 / 96;
        let pageH = vp1.height * 72 / 96;

        // Apply rotation: if 90/270, swap dimensions
        const rot = meta.rotation;
        if (rot === 90 || rot === 270) {
          [pageW, pageH] = [pageH, pageW];
        }

        const newPage = newDoc.addPage([pageW, pageH]);

        // Draw image filling the page; account for rotation
        if (rot === 0) {
          newPage.drawImage(embeddedJpg, { x: 0, y: 0, width: pageW, height: pageH });
        } else if (rot === 90) {
          // Page is now WxH (rotated). Draw image at origin, then rotate the page itself
          // Easiest: draw image to fit unrotated dim, then call setRotation
          newPage.drawImage(embeddedJpg, { x: 0, y: 0, width: pageH, height: pageW, rotate: degrees(0) });
          // Adjust: rotate via page metadata so PDF viewer rotates display
          newPage.setRotation(degrees(90));
        } else if (rot === 180) {
          newPage.drawImage(embeddedJpg, { x: 0, y: 0, width: pageW, height: pageH });
          newPage.setRotation(degrees(180));
        } else if (rot === 270) {
          newPage.drawImage(embeddedJpg, { x: 0, y: 0, width: pageH, height: pageW });
          newPage.setRotation(degrees(270));
        }

        // Free canvas memory
        canvas.width = 0;
        canvas.height = 0;
      }

      setProg(95, 'Saving…');
      outputBytes = await newDoc.save({ useObjectStreams: true });

      // Free the temporary render document
      renderDoc.destroy();
    }

    setProg(99, 'Triggering download…');

    // Build output filename
    let outName = state.fileName.replace(/\.pdf$/i, '');
    outName += '_compressed.pdf';

    // Trigger download via Blob + anchor (no permissions needed)
    const blob = new Blob([outputBytes], { type: 'application/pdf' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = outName;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 5000);

    setProg(100, 'Done!');

    const elapsed = ((performance.now() - t0) / 1000).toFixed(1);
    showSuccess(state.fileSize, outputBytes.byteLength, elapsed, keptPages.length);

  } catch (err) {
    console.error('Export error:', err);
    showToast('Export failed: ' + (err.message || err));
    setTimeout(() => modal.classList.remove('on'), 800);
  }
}

function base64ToUint8Array(b64) {
  const binary = atob(b64);
  const u8 = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) u8[i] = binary.charCodeAt(i);
  return u8;
}

function showSuccess(originalSize, newSize, elapsed, pageCount) {
  const modalBody = $('exportModalBody');
  modalBody.className = 'modal success-modal';
  const savedPct = Math.max(0, Math.round((1 - newSize / originalSize) * 100));
  modalBody.innerHTML = `
    <div class="success-tick">
      <svg viewBox="0 0 16 16" fill="none"><path d="M3 8l3.5 3.5L13 5" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>
    </div>
    <h2>PDF exported successfully</h2>
    <p>Your file is downloading now.</p>
    <div class="success-stats">
      <div class="ss-cell">
        <div class="ss-cell-label">Pages</div>
        <div class="ss-cell-value">${pageCount}</div>
      </div>
      <div class="ss-cell">
        <div class="ss-cell-label">New size</div>
        <div class="ss-cell-value indigo">${fmtBytes(newSize)}</div>
      </div>
      <div class="ss-cell">
        <div class="ss-cell-label">Saved</div>
        <div class="ss-cell-value green">−${savedPct}%</div>
      </div>
    </div>
    <div class="modal-buttons">
      <button class="btn" id="btnCloseModal">Close</button>
    </div>
  `;
  $('btnCloseModal').addEventListener('click', () => {
    $('exportModal').classList.remove('on');
  });
}

// ─── Boot ─────────────────────────────────────────────────────────────────
init();
