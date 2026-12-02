// =========================================================================
// KONFIGURASI URL WEB APP GOOGLE APPS SCRIPT & SESI
// =========================================================================
const API_URL = "https://script.google.com/macros/s/AKfycbzlqHoDtxYfOhaDXlpu9750pS4FVIU7NUCms1WJNjMvbxC-e1ELc_oqi5hUhoZoXN00/exec";
const SESSION_STORAGE_KEY = "clouddrive_user";
const LOGOUT_FLAG_KEY = "clouddrive_logged_out";
const PENDING_SHARE_KEY = "clouddrive_pending_share";
const LOGIN_PAGE_URL = "index.html";

const STORAGE_LIMIT_GB = 10;
const STORAGE_LIMIT_BYTES = STORAGE_LIMIT_GB * 1024 * 1024 * 1024;
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

let currentFolderId = "1SoRNMaVW_ykiChJ4vk1JHtnI2RIercdP";
let folderHistory = [];
let allItems = [];
let viewMode = "grid";
let isTrashView = false;
let activeNavTab = "my_drive"; // "home" | "my_drive" | "computer" | "trash"
let activeMenuItemId = null;

let currentUserSession = null;
let currentUserId = "";
let isSessionGuardActive = false;

// Cache pratinjau halaman 1 PDF (key: id atau nama file -> dataUrl gambar)
const pdfThumbCache = new Map();
const PDF_CACHE_STORAGE_KEY = "clouddrive_pdf_thumbs_v1";

if (typeof pdfjsLib !== "undefined") {
  pdfjsLib.GlobalWorkerOptions.workerSrc =
    "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js";
}

// =========================================================================
// LOCALDRIVE CACHE (STALE-WHILE-REVALIDATE PER USER & DIREKTORI)
// =========================================================================
const LOCAL_DRIVE_CACHE_KEY = "clouddrive_local_cache_v1";
const LOCAL_DRIVE_CACHE_TTL_MS = 5 * 60 * 1000; // 5 menit
const localDriveMemoryCache = new Map();
const backgroundSyncKeys = new Set();

function getLocalDriveCacheKey(viewKey, userId = currentUserId) {
  return `${String(userId || "guest").trim()}::${String(viewKey || "default").trim()}`;
}

function loadLocalDriveCacheFromStorage() {
  try {
    const raw = localStorage.getItem(LOCAL_DRIVE_CACHE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object") {
      Object.entries(parsed).forEach(([key, entry]) => {
        if (entry && typeof entry === "object" && "data" in entry) {
          localDriveMemoryCache.set(key, entry);
        }
      });
    }
  } catch (e) {
    // Abaikan jika storage penuh atau diblokir
  }
}

function persistLocalDriveCacheToStorage() {
  try {
    const entries = Array.from(localDriveMemoryCache.entries())
      .sort((a, b) => (b[1].savedAt || 0) - (a[1].savedAt || 0))
      .slice(0, 40);
    localStorage.setItem(LOCAL_DRIVE_CACHE_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch (e) {
    // Abaikan jika kuota localStorage penuh
  }
}

function getCachedDriveView(viewKey, allowExpired = true) {
  const fullKey = getLocalDriveCacheKey(viewKey);
  let entry = localDriveMemoryCache.get(fullKey);

  if (!entry) {
    loadLocalDriveCacheFromStorage();
    entry = localDriveMemoryCache.get(fullKey);
  }

  if (!entry || !entry.data) return null;
  const age = Date.now() - Number(entry.savedAt || 0);
  if (!allowExpired && age > LOCAL_DRIVE_CACHE_TTL_MS) {
    return null;
  }
  return entry.data;
}

function setCachedDriveView(viewKey, data) {
  if (!data) return;
  const fullKey = getLocalDriveCacheKey(viewKey);
  localDriveMemoryCache.set(fullKey, {
    data: data,
    savedAt: Date.now()
  });
  persistLocalDriveCacheToStorage();
}

function invalidateLocalDriveCache(userId = currentUserId) {
  const prefix = `${String(userId || "guest").trim()}::`;
  Array.from(localDriveMemoryCache.keys()).forEach((key) => {
    if (key.startsWith(prefix)) {
      localDriveMemoryCache.delete(key);
    }
  });
  persistLocalDriveCacheToStorage();
}

// State untuk fitur Atur -> Pindahkan
let moveState = {
  itemId: null,
  itemType: null,
  itemName: "",
  currentLocationName: "My Drive",
  browseStack: [],
  folders: [],
  selectedTargetId: null,
  selectedTargetName: ""
};

// State untuk fitur Bagikan (default terkunci / restricted sebelum data server dimuat)
let shareState = {
  itemId: null,
  itemType: "file",
  itemName: "",
  url: "",
  ownerEmail: "",
  generalAccess: "restricted",
  generalRole: "viewer",
  sharedUsers: []
};

// State untuk fitur Permohonan Izin Akses
let pendingAccessRequest = {
  itemId: null,
  itemType: "file",
  itemName: "",
  ownerEmail: ""
};

// =========================================================================
// SESI ID_USER, PENDING SHARE, GUARD BACK/FORWARD & LOGOUT
// =========================================================================
function savePendingShareFromUrl() {
  try {
    const params = new URLSearchParams(window.location.search);
    const shareId = (params.get("shareId") || "").trim();
    const type = (params.get("type") || "file").trim();

    if (shareId) {
      sessionStorage.setItem(
        PENDING_SHARE_KEY,
        JSON.stringify({ shareId, type, savedAt: Date.now() })
      );
    }
  } catch (e) {
    // Abaikan jika storage diblokir
  }
}

function redirectToLoginPage() {
  savePendingShareFromUrl();
  try {
    sessionStorage.removeItem(SESSION_STORAGE_KEY);
    sessionStorage.setItem(LOGOUT_FLAG_KEY, "1");
    localStorage.setItem(LOGOUT_FLAG_KEY, String(Date.now()));
  } catch (e) {
    // Abaikan jika storage diblokir
  }
  window.location.replace(LOGIN_PAGE_URL);
}

function getActiveSession() {
  try {
    if (sessionStorage.getItem(LOGOUT_FLAG_KEY) === "1") {
      return null;
    }
  } catch (e) {
    // Abaikan jika storage diblokir
  }

  const params = new URLSearchParams(window.location.search);
  const queryIdUser = (params.get("id_user") || "").trim();

  try {
    const raw = sessionStorage.getItem(SESSION_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && parsed.id_user) {
        if (!queryIdUser || queryIdUser === parsed.id_user) {
          return parsed;
        }
      }
    }
  } catch (e) {
    // Abaikan jika JSON tidak valid
  }

  return queryIdUser ? { id_user: queryIdUser, name: "Pengguna" } : null;
}

function enforceAuthenticatedSession(allowQueryFallback = true) {
  const session = getActiveSession();
  if (!session || !session.id_user) {
    redirectToLoginPage();
    return null;
  }

  if (!allowQueryFallback) {
    try {
      const raw = sessionStorage.getItem(SESSION_STORAGE_KEY);
      if (!raw) {
        redirectToLoginPage();
        return null;
      }
    } catch (e) {
      redirectToLoginPage();
      return null;
    }
  }

  currentUserSession = session;
  currentUserId = String(session.id_user).trim();

  // Bersihkan parameter id_user di URL agar tidak mudah disalahgunakan saat navigasi history
  try {
    const url = new URL(window.location.href);
    if (url.searchParams.has("id_user")) {
      url.searchParams.delete("id_user");
      window.history.replaceState({ guarded: true }, "", url.toString());
    }
  } catch (e) {
    // Abaikan jika replaceState tidak didukung
  }

  return session;
}

function installHistoryGuards() {
  if (isSessionGuardActive) return;
  isSessionGuardActive = true;

  try {
    window.history.replaceState({ clouddrivePage: "landing", ts: Date.now() }, "", window.location.href);
    window.history.pushState({ clouddriveGuard: true, ts: Date.now() }, "", window.location.href);
  } catch (e) {
    // Abaikan jika history API dibatasi
  }

  window.addEventListener("popstate", () => {
    const active = enforceAuthenticatedSession(false);
    if (!active) return;
    try {
      window.history.pushState({ clouddriveGuard: true, ts: Date.now() }, "", window.location.href);
    } catch (e) {
      // Abaikan
    }
  });

  window.addEventListener("pageshow", (event) => {
    const loggedOutNow = (() => {
      try {
        return (
          sessionStorage.getItem(LOGOUT_FLAG_KEY) === "1" ||
          !sessionStorage.getItem(SESSION_STORAGE_KEY)
        );
      } catch (e) {
        return true;
      }
    })();

    if (event.persisted || loggedOutNow) {
      enforceAuthenticatedSession(false);
    }
  });

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      enforceAuthenticatedSession(false);
    }
  });
}

function renderSessionBadge(session) {
  const badge = document.getElementById("userSessionBadge");
  const nameEl = document.getElementById("sessionUserName");
  const idEl = document.getElementById("sessionUserId");
  if (!badge || !nameEl || !idEl || !session) return;

  nameEl.innerText = session.name || session.email || "Pengguna";
  idEl.innerText = session.id_user;
  badge.classList.remove("hidden");
  badge.classList.add("sm:flex");
}

function logoutUser() {
  const activeId = currentUserId || (getActiveSession() && getActiveSession().id_user) || "";

  try {
    sessionStorage.removeItem(SESSION_STORAGE_KEY);
    sessionStorage.setItem(LOGOUT_FLAG_KEY, "1");
    localStorage.setItem(LOGOUT_FLAG_KEY, String(Date.now()));
  } catch (e) {
    // Abaikan jika storage diblokir
  }

  if (activeId && API_URL && !API_URL.includes("MASUKKAN_URL")) {
    fetch(API_URL, {
      method: "POST",
      keepalive: true,
      body: JSON.stringify({ action: "logout", userId: activeId })
    }).catch(() => {});
  }

  window.location.replace(LOGIN_PAGE_URL);
}

// =========================================================================
// INDIKATOR KUOTA PENYIMPANAN (BATAS 10 GB) & CACHE THUMBNAIL PDF
// =========================================================================
function formatQuotaGb(bytes) {
  const safeBytes = Math.max(0, Number(bytes) || 0);
  const gb = safeBytes / (1024 * 1024 * 1024);
  if (gb > 0 && gb < 0.01) {
    return gb.toFixed(3).replace(".", ",");
  }
  return gb.toFixed(2).replace(".", ",");
}

function renderStorageQuota(storage) {
  const barEl = document.getElementById("storageProgressBar");
  const textEl = document.getElementById("storageQuotaText");
  if (!barEl || !textEl) return;

  const usedBytes = storage && typeof storage.usedBytes === "number"
    ? storage.usedBytes
    : 0;
  const limitBytes = storage && typeof storage.limitBytes === "number" && storage.limitBytes > 0
    ? storage.limitBytes
    : STORAGE_LIMIT_BYTES;
  const limitGb = storage && typeof storage.limitGb === "number" && storage.limitGb > 0
    ? storage.limitGb
    : STORAGE_LIMIT_GB;

  const percent = Math.min(100, Math.max(0, (usedBytes / limitBytes) * 100));
  barEl.style.width = `${percent.toFixed(1)}%`;

  barEl.classList.remove("bg-blue-600", "bg-amber-500", "bg-red-600");
  if (percent >= 90) {
    barEl.classList.add("bg-red-600");
  } else if (percent >= 75) {
    barEl.classList.add("bg-amber-500");
  } else {
    barEl.classList.add("bg-blue-600");
  }

  textEl.innerHTML = `${formatQuotaGb(usedBytes)} GB dari ${limitGb} GB telah digunakan`;
}

function loadPdfCacheFromStorage() {
  try {
    const raw = sessionStorage.getItem(PDF_CACHE_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object") {
      Object.entries(parsed).forEach(([k, v]) => pdfThumbCache.set(k, v));
    }
  } catch (e) {
    // Abaikan jika storage penuh atau diblokir
  }
}

function savePdfThumbToCache(key, dataUrl) {
  pdfThumbCache.set(key, dataUrl);
  try {
    const obj = Object.fromEntries(pdfThumbCache.entries());
    sessionStorage.setItem(PDF_CACHE_STORAGE_KEY, JSON.stringify(obj));
  } catch (e) {
    // Tetap gunakan cache di memori jika sessionStorage penuh
  }
}

async function renderPdfFirstPageToDataUrl(pdfSource) {
  if (typeof pdfjsLib === "undefined") return null;
  try {
    const loadingTask = pdfjsLib.getDocument(pdfSource);
    const pdfDoc = await loadingTask.promise;
    const page = await pdfDoc.getPage(1);

    const viewport = page.getViewport({ scale: 0.75 });
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.floor(viewport.width));
    canvas.height = Math.max(1, Math.floor(viewport.height));

    const ctx = canvas.getContext("2d");
    await page.render({ canvasContext: ctx, viewport }).promise;

    return canvas.toDataURL("image/jpeg", 0.82);
  } catch (err) {
    console.warn("Gagal merender halaman 1 PDF:", err);
    return null;
  }
}

// =========================================================================
// INISIALISASI HALAMAN & EVENT LISTENER DOM
// =========================================================================
function initApp() {
  loadPdfCacheFromStorage();

  if (API_URL.includes("MASUKKAN_URL")) {
    alert("Harap masukkan URL Web App Google Apps Script Anda pada variabel API_URL di dalam app.js.");
    return;
  }

  const session = enforceAuthenticatedSession(true);
  if (!session) return;

  loadLocalDriveCacheFromStorage();
  installHistoryGuards();
  renderSessionBadge(currentUserSession);

  const initialCached = getCachedDriveView("folder:my_drive:root", true);
  renderStorageQuota(initialCached && initialCached.storage ? initialCached.storage : null);

  const searchInputEl = document.getElementById("searchInput");
  if (searchInputEl) {
    searchInputEl.addEventListener("input", (e) => {
      const q = e.target.value.toLowerCase();
      const filtered = allItems.filter(item => item.name.toLowerCase().includes(q));
      renderItems(filtered);
    });
  }

  const dropZone = document.getElementById("dropZone");
  if (dropZone) {
    dropZone.addEventListener("dragover", (e) => {
      e.preventDefault();
      if (!isTrashView) dropZone.classList.add("drop-active");
    });
    dropZone.addEventListener("dragleave", () => dropZone.classList.remove("drop-active"));
    dropZone.addEventListener("drop", (e) => {
      e.preventDefault();
      dropZone.classList.remove("drop-active");
      if (!isTrashView && e.dataTransfer && e.dataTransfer.files.length > 0) {
        handleFilesSelected(e.dataTransfer.files);
      }
    });
  }

  const urlParams = new URLSearchParams(window.location.search);
  const sharedTargetId = (urlParams.get("shareId") || "").trim();
  const sharedTargetType = (urlParams.get("type") || "file").trim();

  if (sharedTargetId) {
    openSharedTargetFromUrl(sharedTargetId, sharedTargetType);
  } else {
    loadMyDrive();
  }
}

window.addEventListener("DOMContentLoaded", initApp);
window.addEventListener("resize", hideFloatingMenu);

// =========================================================================
// NAVIGASI FOLDER, BERANDA, KOMPUTER & SAMPAH (DENGAN LOCALDRIVE CACHE)
// =========================================================================
function setActiveNav(tabName) {
  activeNavTab = tabName;
  isTrashView = tabName === "trash";

  const navHome = document.getElementById("navHome");
  const navDrive = document.getElementById("navDrive");
  const navComputer = document.getElementById("navComputer");
  const navTrash = document.getElementById("navTrash");

  const baseClass = "w-full flex items-center gap-3 px-4 py-2.5 rounded-xl text-slate-600 hover:bg-slate-100 font-medium text-sm transition";
  const activeBlueClass = "w-full flex items-center gap-3 px-4 py-2.5 rounded-xl bg-sky-100 text-sky-900 font-semibold text-sm transition";
  const activeRedClass = "w-full flex items-center gap-3 px-4 py-2.5 rounded-xl bg-red-50 text-red-700 font-semibold text-sm transition";

  if (navHome) navHome.className = tabName === "home" ? activeBlueClass : baseClass;
  if (navDrive) navDrive.className = tabName === "my_drive" ? activeBlueClass : baseClass;
  if (navComputer) navComputer.className = tabName === "computer" ? activeBlueClass : baseClass;
  if (navTrash) navTrash.className = tabName === "trash" ? activeRedClass : baseClass;
}

async function callApi(payload, options = {}) {
  const silent = Boolean(options.silent);
  if (!silent) {
    showLoader(true, payload.loadingText || "Memproses...");
  }
  try {
    const bodyData = {
      ...payload,
      userId: payload.userId || currentUserId,
      userEmail: payload.userEmail || (currentUserSession && currentUserSession.email) || ""
    };
    const response = await fetch(API_URL, {
      method: "POST",
      body: JSON.stringify(bodyData)
    });
    const res = await response.json();
    if (res.status === "error") throw new Error(res.message);
    return res.data;
  } catch (err) {
    if (!silent) {
      alert("Terjadi kesalahan: " + err.message);
    }
    console.error(err);
    return null;
  } finally {
    if (!silent) {
      showLoader(false);
    }
  }
}

function applyDriveListData(data, folderName = null, isBack = false, targetTab = null, isHome = false, isTrash = false) {
  if (!data) return;

  if (isTrash) {
    allItems = Array.isArray(data.items) ? data.items : [];
    renderStorageQuota(data.storage);
    renderItems(allItems);
    return;
  }

  if (isHome) {
    allItems = Array.isArray(data.items) ? data.items : [];
    renderStorageQuota(data.storage);
    renderItems(allItems);
    return;
  }

  currentFolderId = data.currentFolderId;
  allItems = Array.isArray(data.items) ? data.items : [];
  renderStorageQuota(data.storage);

  if (folderHistory.length === 0) {
    folderHistory = [{ id: data.currentFolderId, name: folderName || data.currentFolderName }];
    if (data.currentFolderId !== "" && folderName && folderName !== data.currentFolderName) {
      folderHistory.push({ id: data.currentFolderId, name: folderName });
    }
  } else if (!isBack) {
    const lastItem = folderHistory[folderHistory.length - 1];
    if (lastItem && lastItem.id !== data.currentFolderId) {
      folderHistory.push({
        id: data.currentFolderId,
        name: folderName || data.currentFolderName
      });
    }
  }

  if (targetTab) {
    renderBreadcrumb();
  }
  renderItems(allItems);
}

async function syncDriveViewInBackground(cacheKey, requestPayload, onFreshData) {
  const fullKey = getLocalDriveCacheKey(cacheKey);
  if (backgroundSyncKeys.has(fullKey)) return;
  backgroundSyncKeys.add(fullKey);

  try {
    const freshData = await callApi(requestPayload, { silent: true });
    if (freshData) {
      setCachedDriveView(cacheKey, freshData);
      if (typeof onFreshData === "function") {
        onFreshData(freshData);
      }
    }
  } finally {
    backgroundSyncKeys.delete(fullKey);
  }
}

async function loadHome(forceRefresh = false) {
  hideFloatingMenu();
  setActiveNav("home");
  folderHistory = [{ id: "", name: "Beranda" }];

  const breadcrumbEl = document.getElementById("breadcrumb");
  if (breadcrumbEl) {
    breadcrumbEl.innerHTML = `<span class="font-bold text-slate-900">Beranda</span>`;
  }

  const cacheKey = "home";
  const payload = {
    action: "listHome",
    loadingText: "Memuat file & folder yang dibagikan dengan link..."
  };

  const cached = !forceRefresh ? getCachedDriveView(cacheKey, true) : null;
  if (cached) {
    applyDriveListData(cached, null, false, null, true, false);
    syncDriveViewInBackground(cacheKey, payload, (fresh) => {
      if (activeNavTab === "home") {
        applyDriveListData(fresh, null, false, null, true, false);
      }
    });
    return;
  }

  const data = await callApi(payload);
  if (!data) return;
  setCachedDriveView(cacheKey, data);
  applyDriveListData(data, null, false, null, true, false);
}

async function loadMyDrive(forceRefresh = false) {
  folderHistory = [];
  await loadFolder("", "Drive Saya", false, "my_drive", forceRefresh);
}

async function loadComputer(forceRefresh = false) {
  folderHistory = [];
  await loadFolder("", "Komputer", false, "computer", forceRefresh);
}

async function loadFolder(folderId, folderName = null, isBack = false, scope = null, forceRefresh = false) {
  hideFloatingMenu();
  const targetTab = scope || (activeNavTab === "home" || activeNavTab === "trash" ? "my_drive" : activeNavTab);
  setActiveNav(targetTab);

  const cacheKey = `folder:${targetTab}:${folderId || "root"}`;
  const payload = {
    action: "list",
    folderId: folderId,
    scope: targetTab,
    loadingText: "Memuat file & folder..."
  };

  const cached = !forceRefresh ? getCachedDriveView(cacheKey, true) : null;
  if (cached) {
    applyDriveListData(cached, folderName, isBack, targetTab, false, false);
    syncDriveViewInBackground(cacheKey, payload, (fresh) => {
      if (activeNavTab === targetTab && String(currentFolderId) === String(fresh.currentFolderId)) {
        applyDriveListData(fresh, folderName, true, targetTab, false, false);
      }
    });
    return;
  }

  const data = await callApi(payload);
  if (!data) return;
  setCachedDriveView(cacheKey, data);
  applyDriveListData(data, folderName, isBack, targetTab, false, false);
}

async function loadTrash(forceRefresh = false) {
  hideFloatingMenu();
  setActiveNav("trash");
  folderHistory = [];
  const breadcrumbEl = document.getElementById("breadcrumb");
  if (breadcrumbEl) {
    breadcrumbEl.innerHTML = `<span class="font-bold text-slate-900">Sampah</span>`;
  }

  const cacheKey = "trash";
  const payload = {
    action: "listTrash",
    loadingText: "Memuat direktori sampah..."
  };

  const cached = !forceRefresh ? getCachedDriveView(cacheKey, true) : null;
  if (cached) {
    applyDriveListData(cached, null, false, null, false, true);
    syncDriveViewInBackground(cacheKey, payload, (fresh) => {
      if (activeNavTab === "trash") {
        applyDriveListData(fresh, null, false, null, false, true);
      }
    });
    return;
  }

  const data = await callApi(payload);
  if (!data) return;
  setCachedDriveView(cacheKey, data);
  applyDriveListData(data, null, false, null, false, true);
}

function navigateToRoot() {
  folderHistory = [];
  loadFolder("", null, false, activeNavTab === "home" || activeNavTab === "trash" ? "my_drive" : activeNavTab);
}

function navigateBreadcrumb(index) {
  const target = folderHistory[index];
  if (!target) return;
  if (activeNavTab === "home" && index === 0) {
    loadHome();
    return;
  }
  folderHistory = folderHistory.slice(0, index + 1);
  loadFolder(target.id, null, true, activeNavTab);
}

function refreshCurrentFolder() {
  invalidateLocalDriveCache();
  if (activeNavTab === "trash") {
    loadTrash(true);
  } else if (activeNavTab === "home") {
    loadHome(true);
  } else {
    loadFolder(currentFolderId, null, true, activeNavTab, true);
  }
}

function renderBreadcrumb() {
  const container = document.getElementById("breadcrumb");
  if (!container) return;
  container.innerHTML = folderHistory.map((item, idx) => {
    const isLast = idx === folderHistory.length - 1;
    return `
      <button onclick="navigateBreadcrumb(${idx})"
        class="${isLast ? 'font-bold text-slate-900' : 'hover:text-blue-600'} whitespace-nowrap font-semibold">
        ${escapeHtml(item.name)}
      </button>
      ${!isLast ? '<i class="fa-solid fa-chevron-right text-xs text-slate-400 mx-1"></i>' : ''}
    `;
  }).join("");
}

// =========================================================================
// RENDER ITEM (GRID & LIST), IKON & FLOATING MENU
// =========================================================================
function isImageFile(item) {
  if (item.type !== "file") return false;
  const mime = item.mimeType || "";
  const ext = (item.name.split(".").pop() || "").toLowerCase();
  return mime.includes("image") || ["jpg", "jpeg", "png", "gif", "webp", "bmp"].includes(ext);
}

function isPdfFile(item) {
  if (item.type !== "file") return false;
  const mime = (item.mimeType || "").toLowerCase();
  const ext = (item.name.split(".").pop() || "").toLowerCase();
  return mime.includes("pdf") || ext === "pdf";
}

function getPdfPreviewSrc(item) {
  if (pdfThumbCache.has(item.id)) return pdfThumbCache.get(item.id);
  if (pdfThumbCache.has(item.name)) return pdfThumbCache.get(item.name);
  return getThumbnailUrl(item);
}

function getThumbnailUrl(item) {
  return `https://drive.google.com/thumbnail?id=${item.id}&sz=w400`;
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function escapeAttr(str) {
  return String(str || "").replace(/\\/g, "\\\\").replace(/'/g, "\\'").replace(/"/g, "&quot;");
}

function renderOwnerCell(item) {
  const email = String(
    (item && item.ownerEmail) ||
    (currentUserSession && currentUserSession.email) ||
    "pemilik@clouddrive.local"
  ).trim();
  const initial = (email.charAt(0) || "P").toUpperCase();

  return `
    <div class="flex items-center gap-2.5 min-w-0">
      <span class="w-6 h-6 rounded-full bg-teal-800 text-white text-[11px] font-semibold flex items-center justify-center shrink-0">
        ${escapeHtml(initial)}
      </span>
      <span class="text-xs text-slate-600 truncate max-w-[210px]" title="${escapeAttr(email)}">
        ${escapeHtml(email)}
      </span>
    </div>
  `;
}

function renderThumbnailMedia(item, sizeClass, iconClass) {
  if (isImageFile(item)) {
    return `
      <div class="${sizeClass} rounded-lg overflow-hidden border border-slate-200 bg-slate-100 shrink-0">
        <img src="${getThumbnailUrl(item)}" class="w-full h-full object-cover transition-transform group-hover:scale-105" alt="${escapeAttr(item.name)}" referrerpolicy="no-referrer" onerror="this.style.display='none'; this.nextElementSibling.style.display='flex';">
        <div class="hidden w-full h-full items-center justify-center text-purple-400 ${iconClass}">
          <i class="fa-solid fa-file-image"></i>
        </div>
      </div>
    `;
  }
  if (isPdfFile(item)) {
    return `
      <div class="${sizeClass} rounded-lg overflow-hidden border border-slate-200 bg-slate-100 shrink-0">
        <img src="${getPdfPreviewSrc(item)}" class="w-full h-full object-cover object-top transition-transform group-hover:scale-105" alt="${escapeAttr(item.name)}" referrerpolicy="no-referrer" onerror="this.style.display='none'; this.nextElementSibling.style.display='flex';">
        <div class="hidden w-full h-full items-center justify-center text-red-500 ${iconClass}">
          <i class="fa-solid fa-file-pdf"></i>
        </div>
      </div>
    `;
  }
  return null;
}

function renderItems(items) {
  hideFloatingMenu();
  const container = document.getElementById("itemsContainer");
  if (!container) return;

  if (!items || items.length === 0) {
    const emptyTitle = isTrashView
      ? "Direktori sampah kosong"
      : activeNavTab === "home"
        ? "Belum ada file atau folder yang dibagikan dengan link"
        : "Folder ini masih kosong";
    const emptyDesc = isTrashView
      ? "Item yang dihapus dari tampilan utama akan muncul di sini"
      : activeNavTab === "home"
        ? "File atau folder milik pengguna lain yang dibagikan dengan Anda akan tampil di sini"
        : 'Klik tombol "Baru" atau tarik file ke sini untuk mengunggah';

    container.innerHTML = `
      <div class="h-full flex flex-col items-center justify-center text-slate-400 py-24">
        <i class="fa-regular ${isTrashView ? 'fa-trash-can' : activeNavTab === 'home' ? 'fa-house' : 'fa-folder-open'} text-5xl mb-3"></i>
        <p class="text-sm font-medium">${emptyTitle}</p>
        <p class="text-xs mt-1">${emptyDesc}</p>
      </div>
    `;
    return;
  }

  if (viewMode === "list") {
    container.innerHTML = `
      <div class="bg-white rounded-2xl border border-slate-200 overflow-hidden">
        <table class="w-full text-left border-collapse">
          <thead>
            <tr class="border-b border-slate-200 text-xs text-slate-500 bg-slate-50">
              <th class="py-3 px-4 font-semibold">Nama</th>
              <th class="py-3 px-4 font-semibold hidden md:table-cell">Pemilik</th>
              <th class="py-3 px-4 font-semibold hidden sm:table-cell">${isTrashView ? 'Dihapus Pada' : 'Terakhir Diubah'}</th>
              <th class="py-3 px-4 font-semibold hidden lg:table-cell font-mono">Ukuran</th>
              <th class="py-3 px-4 text-right font-semibold pr-5 w-14"></th>
            </tr>
          </thead>
          <tbody class="divide-y divide-slate-100 text-sm">
            ${items.map(item => {
              const listThumb = renderThumbnailMedia(item, "w-8 h-8", "text-base");
              return `
                <tr class="hover:bg-slate-50/80 transition group">
                  <td class="py-3.5 px-4 flex items-center gap-3 cursor-pointer" onclick="handleItemClick('${escapeAttr(item.id)}', '${escapeAttr(item.type)}')">
                    ${listThumb || getFileIcon(item)}
                    <span class="font-medium text-slate-700 group-hover:text-blue-600 truncate max-w-[180px] sm:max-w-md">${escapeHtml(item.name)}</span>
                  </td>
                  <td class="py-3.5 px-4 hidden md:table-cell">
                    ${renderOwnerCell(item)}
                  </td>
                  <td class="py-3.5 px-4 text-slate-500 text-xs hidden sm:table-cell">
                    ${new Date(item.updatedAt).toLocaleDateString("id-ID", { day: "numeric", month: "short", year: "numeric" })}
                  </td>
                  <td class="py-3.5 px-4 text-slate-500 text-xs hidden lg:table-cell font-mono">${escapeHtml(item.size)}</td>
                  <td class="py-3.5 px-4 text-right whitespace-nowrap pr-4">
                    <button onclick="openFloatingMenu(event, '${escapeAttr(item.id)}')" title="Opsi lainnya" class="p-2 text-slate-400 hover:text-slate-700 hover:bg-slate-100 rounded-full transition">
                      <i class="fa-solid fa-ellipsis-vertical"></i>
                    </button>
                  </td>
                </tr>
              `;
            }).join("")}
          </tbody>
        </table>
      </div>
    `;
  } else {
    container.innerHTML = `
      <div class="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 gap-4">
        ${items.map(item => {
          const isMedia = isImageFile(item) || isPdfFile(item);
          const mediaHtml = isImageFile(item)
            ? `
              <img src="${getThumbnailUrl(item)}" class="w-full h-full object-cover transition-transform group-hover:scale-105" alt="${escapeAttr(item.name)}" referrerpolicy="no-referrer" onerror="this.style.display='none'; this.nextElementSibling.style.display='flex';">
              <div class="hidden w-full h-full items-center justify-center text-purple-400 text-4xl">
                <i class="fa-solid fa-file-image"></i>
              </div>
            `
            : isPdfFile(item)
              ? `
                <img src="${getPdfPreviewSrc(item)}" class="w-full h-full object-cover object-top transition-transform group-hover:scale-105" alt="${escapeAttr(item.name)}" referrerpolicy="no-referrer" onerror="this.style.display='none'; this.nextElementSibling.style.display='flex';">
                <div class="hidden w-full h-full items-center justify-center text-red-500 text-4xl">
                  <i class="fa-solid fa-file-pdf"></i>
                </div>
              `
              : `
                <div class="text-4xl text-slate-400 drop-shadow-sm py-2">
                  ${getFileIconLarge(item)}
                </div>
              `;

          return `
            <div class="bg-white border border-slate-200 rounded-2xl p-3 hover:shadow-md transition-all flex flex-col justify-between min-w-0 group">
              <div class="flex items-center justify-between gap-1.5 mb-2 min-w-0">
                <div class="flex items-center gap-2 min-w-0 flex-1 cursor-pointer" onclick="handleItemClick('${escapeAttr(item.id)}', '${escapeAttr(item.type)}')">
                  <span class="shrink-0">${getFileIcon(item)}</span>
                  <span class="text-xs font-semibold text-slate-700 group-hover:text-blue-600 truncate">${escapeHtml(item.name)}</span>
                </div>
                <button onclick="openFloatingMenu(event, '${escapeAttr(item.id)}')" title="Opsi lainnya" class="p-1.5 text-slate-400 hover:text-slate-700 hover:bg-slate-100 rounded-full transition shrink-0">
                  <i class="fa-solid fa-ellipsis-vertical"></i>
                </button>
              </div>

              <div onclick="handleItemClick('${escapeAttr(item.id)}', '${escapeAttr(item.type)}')" class="cursor-pointer flex flex-col items-center justify-center h-32 ${isMedia ? '' : 'p-1 '}bg-slate-50/70 hover:bg-slate-50 rounded-xl border border-slate-100 overflow-hidden relative mb-2">
                ${mediaHtml}
              </div>

              <div class="pt-2 border-t border-slate-100 flex items-center justify-between text-[11px] text-slate-400 font-mono">
                <span class="truncate">${escapeHtml(item.size)}</span>
                <span class="shrink-0 ml-2">${new Date(item.updatedAt).toLocaleDateString("id-ID", { day: "numeric", month: "short" })}</span>
              </div>
            </div>
          `;
        }).join("")}
      </div>
    `;
  }
}

function openFloatingMenu(event, itemId) {
  event.stopPropagation();
  const newMenu = document.getElementById("newMenu");
  if (newMenu) newMenu.classList.add("hidden");

  const menu = document.getElementById("floatingActionMenu");
  if (!menu) return;

  if (activeMenuItemId === itemId && !menu.classList.contains("hidden")) {
    hideFloatingMenu();
    return;
  }

  const item = allItems.find(i => i.id === itemId);
  if (!item) return;

  activeMenuItemId = itemId;
  menu.innerHTML = getActionMenuItems(item);
  menu.classList.remove("hidden");

  const btnRect = event.currentTarget.getBoundingClientRect();
  const menuRect = menu.getBoundingClientRect();
  const pad = 12;

  const sidebarEl = document.querySelector("aside");
  const sidebarVisible = sidebarEl && window.getComputedStyle(sidebarEl).display !== "none";
  const minLeft = sidebarVisible ? sidebarEl.getBoundingClientRect().right + 8 : pad;

  let left = btnRect.right - menuRect.width;
  if (left + menuRect.width > window.innerWidth - pad) {
    left = window.innerWidth - menuRect.width - pad;
  }
  if (left < minLeft) {
    left = Math.min(btnRect.left, window.innerWidth - menuRect.width - pad);
    if (left < pad) left = pad;
  }

  let top = btnRect.bottom + 6;
  if (top + menuRect.height > window.innerHeight - pad) {
    top = btnRect.top - menuRect.height - 6;
  }
  if (top < pad) top = pad;

  menu.style.left = `${Math.round(left)}px`;
  menu.style.top = `${Math.round(top)}px`;
}

function hideFloatingMenu() {
  activeMenuItemId = null;
  const menu = document.getElementById("floatingActionMenu");
  if (menu) menu.classList.add("hidden");
}

function closeAllDropdowns() {
  hideFloatingMenu();
  const newMenu = document.getElementById("newMenu");
  if (newMenu) newMenu.classList.add("hidden");
}

function getActionMenuItems(item) {
  const safeId = escapeAttr(item.id);
  const safeType = escapeAttr(item.type);
  const safeName = escapeAttr(item.name);

  if (!isTrashView) {
    return `
      <button onclick="hideFloatingMenu(); handleItemClick('${safeId}', '${safeType}')" class="w-full px-4 py-2 text-left text-xs text-slate-700 hover:bg-slate-50 flex items-center gap-2.5">
        <i class="fa-solid fa-eye text-slate-400 w-4"></i> Lihat Pratinjau
      </button>
      ${item.type === "file" ? `
        <a href="${escapeAttr(item.downloadUrl)}" target="_blank" rel="noopener noreferrer" onclick="hideFloatingMenu()" class="w-full px-4 py-2 text-left text-xs text-slate-700 hover:bg-slate-50 flex items-center gap-2.5">
          <i class="fa-solid fa-download text-slate-400 w-4"></i> Download
        </a>
      ` : `
        <button onclick="hideFloatingMenu(); downloadFolderArchive('${safeId}', '${safeName}', 'zip')" class="w-full px-4 py-2 text-left text-xs text-slate-700 hover:bg-slate-50 flex items-center gap-2.5">
          <i class="fa-solid fa-file-zipper text-amber-500 w-4"></i> Download Folder (.zip)
        </button>
        <button onclick="hideFloatingMenu(); downloadFolderArchive('${safeId}', '${safeName}', 'rar')" class="w-full px-4 py-2 text-left text-xs text-slate-700 hover:bg-slate-50 flex items-center gap-2.5">
          <i class="fa-solid fa-file-archive text-orange-500 w-4"></i> Download Folder (.rar)
        </button>
      `}
      <button onclick="hideFloatingMenu(); openShareModal('${safeId}', '${safeType}', '${safeName}')" class="w-full px-4 py-2 text-left text-xs text-slate-700 hover:bg-slate-50 flex items-center gap-2.5">
        <i class="fa-solid fa-user-plus text-slate-500 w-4"></i> Bagikan
      </button>
      <button onclick="hideFloatingMenu(); copyItemLink('${safeId}')" class="w-full px-4 py-2 text-left text-xs text-slate-700 hover:bg-slate-50 flex items-center gap-2.5">
        <i class="fa-solid fa-link text-slate-500 w-4"></i> Salin link
      </button>
      <button onclick="hideFloatingMenu(); openMoveModal('${safeId}', '${safeType}', '${safeName}')" class="w-full px-4 py-2 text-left text-xs text-slate-700 hover:bg-slate-50 flex items-center gap-2.5">
        <i class="fa-solid fa-folder-tree text-blue-500 w-4"></i> Atur &rarr; Pindahkan
      </button>
      <button onclick="hideFloatingMenu(); renameItemPrompt('${safeId}', '${safeType}', '${safeName}')" class="w-full px-4 py-2 text-left text-xs text-slate-700 hover:bg-slate-50 flex items-center gap-2.5">
        <i class="fa-solid fa-pen text-slate-400 w-4"></i> Ganti Nama
      </button>
      <hr class="my-1 border-slate-100">
      <button onclick="hideFloatingMenu(); deleteItemConfirm('${safeId}', '${safeType}', '${safeName}')" class="w-full px-4 py-2 text-left text-xs text-red-600 hover:bg-red-50 flex items-center gap-2.5 font-medium">
        <i class="fa-solid fa-trash-can text-red-400 w-4"></i> Pindahkan ke Sampah
      </button>
    `;
  }

  return `
    <button onclick="hideFloatingMenu(); restoreItemConfirm('${safeId}', '${safeName}')" class="w-full px-4 py-2 text-left text-xs text-emerald-700 hover:bg-emerald-50 flex items-center gap-2.5 font-medium">
      <i class="fa-solid fa-rotate-left text-emerald-500 w-4"></i> Pulihkan
    </button>
    <button onclick="hideFloatingMenu(); deletePermanentConfirm('${safeId}', '${safeType}', '${safeName}')" class="w-full px-4 py-2 text-left text-xs text-red-700 hover:bg-red-50 flex items-center gap-2.5 font-bold">
      <i class="fa-solid fa-trash-can text-red-500 w-4"></i> Hapus Permanen
    </button>
  `;
}

// =========================================================================
// LOGIKA SALIN LINK, PERMOHONAN AKSES & MODAL BAGIKAN FILE / FOLDER
// =========================================================================
function buildAppShareLink(itemOrId, itemType = "file") {
  const baseUrl = `${window.location.origin}${window.location.pathname}`;
  const id = typeof itemOrId === "object" && itemOrId !== null ? itemOrId.id : itemOrId;
  const type = typeof itemOrId === "object" && itemOrId !== null
    ? (itemOrId.type || "file")
    : (itemType || "file");

  const url = new URL(baseUrl);
  url.searchParams.set("shareId", id);
  url.searchParams.set("type", type);
  return url.toString();
}

async function copyTextToClipboard(text) {
  const value = String(text || "");
  if (!value) return false;

  if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
    try {
      await navigator.clipboard.writeText(value);
      return true;
    } catch (e) {
      // Lanjut ke fallback execCommand
    }
  }

  try {
    const textarea = document.createElement("textarea");
    textarea.value = value;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.top = "-9999px";
    textarea.style.left = "-9999px";
    document.body.appendChild(textarea);
    textarea.select();
    textarea.setSelectionRange(0, textarea.value.length);
    const ok = document.execCommand("copy");
    document.body.removeChild(textarea);
    return Boolean(ok);
  } catch (e) {
    return false;
  }
}

async function copyItemLink(itemId) {
  const item = allItems.find(i => i.id === itemId);
  const link = item
    ? buildAppShareLink(item)
    : buildAppShareLink(itemId, shareState.itemType || "file");

  const copied = await copyTextToClipboard(link);
  if (copied) {
    alert(`Link aplikasi untuk "${item ? item.name : "item"}" berhasil disalin ke clipboard.`);
  } else {
    prompt("Salin link berikut secara manual:", link);
  }
}

async function copyCurrentShareLink() {
  const link = shareState.url || buildAppShareLink(shareState.itemId, shareState.itemType);
  const copied = await copyTextToClipboard(link);
  const btn = document.getElementById("shareCopyLinkBtn");
  if (copied && btn) {
    const prevHtml = btn.innerHTML;
    btn.innerHTML = `<i class="fa-solid fa-check"></i> <span>Link disalin</span>`;
    setTimeout(() => {
      btn.innerHTML = prevHtml;
    }, 1800);
  } else if (!copied) {
    prompt("Salin link berikut secara manual:", link);
  }
}

function openRequestAccessModal(info = {}) {
  pendingAccessRequest = {
    itemId: info.itemId || "",
    itemType: info.itemType || "file",
    itemName: info.itemName || "Item",
    ownerEmail: info.ownerEmail || "pemilik@clouddrive.local"
  };

  const nameEl = document.getElementById("reqAccessItemName");
  const ownerEl = document.getElementById("reqAccessOwnerEmail");
  const noteEl = document.getElementById("reqAccessNoteInput");

  if (nameEl) nameEl.innerText = pendingAccessRequest.itemName;
  if (ownerEl) ownerEl.innerText = pendingAccessRequest.ownerEmail;
  if (noteEl) noteEl.value = "";

  const modalEl = document.getElementById("requestAccessModal");
  if (modalEl) modalEl.classList.remove("hidden");
}

async function submitRequestAccess(event) {
  if (event && typeof event.preventDefault === "function") {
    event.preventDefault();
  }
  if (!pendingAccessRequest.itemId) return;

  const noteEl = document.getElementById("reqAccessNoteInput");
  const note = noteEl ? noteEl.value.trim() : "";

  const res = await callApi({
    action: "requestAccess",
    id: pendingAccessRequest.itemId,
    type: pendingAccessRequest.itemType,
    note: note,
    loadingText: "Mengirim permohonan izin akses..."
  });

  if (res) {
    closeModal("requestAccessModal");
    alert(`Permohonan akses untuk "${pendingAccessRequest.itemName}" telah dikirim ke pemilik.`);
  }
}

async function openSharedTargetFromUrl(itemId, itemType = "file") {
  const info = await callApi({
    action: "getShareInfo",
    id: itemId,
    type: itemType,
    loadingText: "Memeriksa akses item yang dibagikan..."
  });

  if (!info) {
    await loadHome();
    return;
  }

  if (info.accessDenied || info.generalAccess === "restricted") {
    await loadHome();
    openRequestAccessModal(info);
    return;
  }

  await loadHome();

  if (itemType === "folder" || info.itemType === "folder") {
    await loadFolder(itemId, info.itemName || "Folder Bersama", false, "home");
    return;
  }

  const previewUrl = `https://drive.google.com/file/d/${itemId}/preview`;
  const downloadUrl = `https://drive.google.com/uc?export=download&id=${itemId}`;
  document.getElementById("previewTitle").innerText = info.itemName || "Pratinjau File";
  document.getElementById("previewFrame").src = previewUrl;
  document.getElementById("previewDownloadBtn").href = downloadUrl;
  document.getElementById("previewModal").classList.remove("hidden");
}

function toggleShareHelp() {
  const helpBox = document.getElementById("shareHelpBox");
  if (helpBox) helpBox.classList.toggle("hidden");
}

function renderShareModalData(data) {
  if (!data) return;

  shareState.itemId = data.itemId || shareState.itemId;
  shareState.itemType = data.itemType || shareState.itemType;
  shareState.itemName = data.itemName || shareState.itemName;
  shareState.url = buildAppShareLink(shareState.itemId, shareState.itemType);
  shareState.ownerEmail = data.ownerEmail || shareState.ownerEmail || (currentUserSession && currentUserSession.email) || "pemilik@clouddrive.local";
  shareState.generalAccess = data.generalAccess === "anyone_with_link" ? "anyone_with_link" : "restricted";
  shareState.generalRole = data.generalRole === "editor" ? "editor" : "viewer";
  shareState.sharedUsers = Array.isArray(data.sharedUsers) ? data.sharedUsers : [];

  const titleEl = document.getElementById("shareModalTitle");
  if (titleEl) {
    titleEl.innerText = `Bagikan "${shareState.itemName}"`;
  }

  const listEl = document.getElementById("shareAccessList");
  if (listEl) {
    const ownerName = (currentUserSession && currentUserSession.name) || "Pemilik Akun";
    const ownerLabel = shareState.ownerEmail;
    const ownerInitial = String(ownerName || ownerLabel || "P").charAt(0).toUpperCase();

    const ownerHtml = `
      <div class="flex items-center justify-between gap-3 py-1">
        <div class="flex items-center gap-3 min-w-0 flex-1">
          <div class="w-8 h-8 rounded-full bg-blue-600 text-white font-semibold text-xs flex items-center justify-center shrink-0">
            ${escapeHtml(ownerInitial)}
          </div>
          <div class="min-w-0 flex-1">
            <p class="text-sm font-medium text-slate-800 truncate">${escapeHtml(ownerName)}</p>
            <p class="text-xs text-slate-500 truncate">${escapeHtml(ownerLabel)}</p>
          </div>
        </div>
        <span class="text-xs font-medium text-slate-500 shrink-0">Pemilik</span>
      </div>
    `;

    const usersHtml = shareState.sharedUsers.map(u => {
      const email = String(u.email || "");
      const role = u.role === "editor" ? "Editor" : "Viewer";
      const initial = (email.charAt(0) || "U").toUpperCase();
      return `
        <div class="flex items-center justify-between gap-3 py-1">
          <div class="flex items-center gap-3 min-w-0 flex-1">
            <div class="w-8 h-8 rounded-full bg-slate-200 text-slate-700 font-semibold text-xs flex items-center justify-center shrink-0">
              ${escapeHtml(initial)}
            </div>
            <div class="min-w-0 flex-1">
              <p class="text-sm font-medium text-slate-800 truncate">${escapeHtml(email)}</p>
              <p class="text-xs text-slate-400 truncate">Diakses via email</p>
            </div>
          </div>
          <div class="flex items-center gap-2 shrink-0">
            <span class="text-xs font-medium text-slate-600">${escapeHtml(role)}</span>
            <button type="button" onclick="removeSharedUser('${escapeAttr(email)}')" title="Hapus akses"
              class="p-1.5 text-slate-400 hover:text-red-600 hover:bg-red-50 rounded-lg transition">
              <i class="fa-solid fa-xmark text-xs"></i>
            </button>
          </div>
        </div>
      `;
    }).join("");

    listEl.innerHTML = ownerHtml + usersHtml;
  }

  const accessSelect = document.getElementById("shareGeneralAccessSelect");
  const roleSelect = document.getElementById("shareGeneralRoleSelect");
  const descEl = document.getElementById("shareGeneralDesc");
  const iconWrap = document.getElementById("shareGeneralIconWrap");
  const iconEl = document.getElementById("shareGeneralIcon");

  if (accessSelect) accessSelect.value = shareState.generalAccess;
  if (roleSelect) {
    roleSelect.value = shareState.generalRole;
    roleSelect.classList.toggle("hidden", shareState.generalAccess !== "anyone_with_link");
  }

  if (shareState.generalAccess === "anyone_with_link") {
    if (descEl) {
      descEl.innerText = shareState.generalRole === "editor"
        ? "Siapa saja di internet yang memiliki link dapat mengedit"
        : "Siapa saja di internet yang memiliki link dapat melihat";
    }
    if (iconWrap) {
      iconWrap.className = "w-9 h-9 rounded-full bg-emerald-100 text-emerald-700 flex items-center justify-center shrink-0";
    }
    if (iconEl) {
      iconEl.className = "fa-solid fa-earth-americas text-sm";
    }
  } else {
    if (descEl) {
      descEl.innerText = "Hanya orang yang memiliki akses yang dapat membuka dengan link ini";
    }
    if (iconWrap) {
      iconWrap.className = "w-9 h-9 rounded-full bg-slate-200 text-slate-700 flex items-center justify-center shrink-0";
    }
    if (iconEl) {
      iconEl.className = "fa-solid fa-lock text-sm";
    }
  }
}

async function openShareModal(itemId, itemType = "file", itemName = "") {
  const item = allItems.find(i => i.id === itemId);
  const resolvedType = itemType || (item && item.type) || "file";
  shareState = {
    itemId: itemId,
    itemType: resolvedType,
    itemName: itemName || (item && item.name) || "Item",
    url: buildAppShareLink(item || itemId, resolvedType),
    ownerEmail: (currentUserSession && currentUserSession.email) || "pemilik@clouddrive.local",
    generalAccess: "restricted",
    generalRole: "viewer",
    sharedUsers: []
  };

  const emailInput = document.getElementById("shareEmailInput");
  const roleInput = document.getElementById("shareUserRoleSelect");
  const helpBox = document.getElementById("shareHelpBox");
  if (emailInput) emailInput.value = "";
  if (roleInput) roleInput.value = "viewer";
  if (helpBox) helpBox.classList.add("hidden");

  renderShareModalData(shareState);
  const modalEl = document.getElementById("shareModal");
  if (modalEl) modalEl.classList.remove("hidden");

  const data = await callApi({
    action: "getShareInfo",
    id: shareState.itemId,
    type: shareState.itemType,
    userId: currentUserId,
    loadingText: `Memuat pengaturan berbagi "${shareState.itemName}"...`
  });

  if (data) {
    renderShareModalData(data);
  }
}

async function submitAddShareUser(event) {
  if (event && typeof event.preventDefault === "function") {
    event.preventDefault();
  }
  if (!shareState.itemId) return;

  const emailInput = document.getElementById("shareEmailInput");
  const roleSelect = document.getElementById("shareUserRoleSelect");
  const email = emailInput ? emailInput.value.trim() : "";
  const role = roleSelect ? roleSelect.value : "viewer";

  if (!email) return;

  const data = await callApi({
    action: "addShareUser",
    id: shareState.itemId,
    type: shareState.itemType,
    email: email,
    role: role,
    userId: currentUserId,
    loadingText: `Menambahkan akses untuk ${email}...`
  });

  if (data) {
    if (emailInput) emailInput.value = "";
    renderShareModalData(data);
  }
}

async function changeGeneralAccess() {
  if (!shareState.itemId) return;

  const accessSelect = document.getElementById("shareGeneralAccessSelect");
  const roleSelect = document.getElementById("shareGeneralRoleSelect");
  const generalAccess = accessSelect ? accessSelect.value : "restricted";
  const generalRole = roleSelect ? roleSelect.value : "viewer";

  const data = await callApi({
    action: "updateGeneralAccess",
    id: shareState.itemId,
    type: shareState.itemType,
    generalAccess: generalAccess,
    generalRole: generalRole,
    userId: currentUserId,
    loadingText: "Memperbarui akses umum..."
  });

  if (data) {
    renderShareModalData(data);
  } else {
    renderShareModalData(shareState);
  }
}

async function removeSharedUser(email) {
  if (!shareState.itemId || !email) return;

  const data = await callApi({
    action: "removeShareUser",
    id: shareState.itemId,
    type: shareState.itemType,
    email: email,
    userId: currentUserId,
    loadingText: `Menghapus akses ${email}...`
  });

  if (data) {
    renderShareModalData(data);
  }
}

// =========================================================================
// LOGIKA MODAL PINDAHKAN (ATUR -> PINDAHKAN)
// =========================================================================
async function openMoveModal(itemId, itemType, itemName) {
  const activeLoc = folderHistory.length > 0
    ? folderHistory[folderHistory.length - 1].name
    : "My Drive";

  moveState = {
    itemId: itemId,
    itemType: itemType,
    itemName: itemName,
    currentLocationName: activeLoc,
    browseStack: [],
    folders: [],
    selectedTargetId: null,
    selectedTargetName: ""
  };

  document.getElementById("moveModalTitle").innerText = `Pindahkan "${itemName}"`;
  document.getElementById("moveCurrentLocationText").innerText = activeLoc;
  document.getElementById("moveFolderSearch").value = "";
  document.getElementById("moveModal").classList.remove("hidden");

  await loadMoveBrowseLevel("", "My Drive", true);
}

async function loadMoveBrowseLevel(parentId, parentName, isReset = false) {
  const data = await callApi({
    action: "listFolders",
    parentId: parentId,
    excludeId: moveState.itemType === "folder" ? moveState.itemId : "",
    loadingText: "Memuat daftar folder..."
  });
  if (!data) return;

  if (isReset) {
    moveState.browseStack = [{ id: data.parentId, name: data.parentName }];
  } else {
    moveState.browseStack.push({ id: data.parentId, name: data.parentName });
  }

  moveState.folders = data.folders || [];
  moveState.selectedTargetId = data.parentId;
  moveState.selectedTargetName = data.parentName;

  renderMoveBrowseHeader();
  renderMoveFolderList(moveState.folders);
  updateMoveTargetLabel();
}

async function navigateMoveBack() {
  if (moveState.browseStack.length <= 1) return;
  moveState.browseStack.pop();
  const prev = moveState.browseStack[moveState.browseStack.length - 1];

  const data = await callApi({
    action: "listFolders",
    parentId: prev.id,
    excludeId: moveState.itemType === "folder" ? moveState.itemId : "",
    loadingText: "Memuat daftar folder..."
  });
  if (!data) return;

  moveState.folders = data.folders || [];
  moveState.selectedTargetId = prev.id;
  moveState.selectedTargetName = prev.name;

  renderMoveBrowseHeader();
  renderMoveFolderList(moveState.folders);
  updateMoveTargetLabel();
}

function renderMoveBrowseHeader() {
  const backBtn = document.getElementById("moveBackBtn");
  const crumb = document.getElementById("moveFolderBreadcrumb");

  if (backBtn) {
    backBtn.classList.toggle("hidden", moveState.browseStack.length <= 1);
  }

  const topLevel = moveState.browseStack[moveState.browseStack.length - 1];
  if (crumb) {
    crumb.innerHTML = `<span class="truncate">${escapeHtml(topLevel ? topLevel.name : "My Drive")}</span>`;
  }
}

function filterMoveFolders() {
  const inputEl = document.getElementById("moveFolderSearch");
  const q = inputEl ? inputEl.value.trim().toLowerCase() : "";
  if (!q) {
    renderMoveFolderList(moveState.folders);
    return;
  }
  const filtered = moveState.folders.filter(f => f.name.toLowerCase().includes(q));
  renderMoveFolderList(filtered);
}

function renderMoveFolderList(folders) {
  const listEl = document.getElementById("moveFolderList");
  if (!listEl) return;

  if (!folders || folders.length === 0) {
    listEl.innerHTML = `
      <div class="py-10 text-center text-xs text-slate-400">
        <i class="fa-regular fa-folder text-2xl mb-2 block"></i>
        Tidak ada sub-folder ditemukan di lokasi ini
      </div>
    `;
    return;
  }

  listEl.innerHTML = folders.map(f => {
    const isSelected = moveState.selectedTargetId === f.id;
    const safeId = escapeAttr(f.id);
    const safeFName = escapeAttr(f.name);
    return `
      <div onclick="selectMoveTarget('${safeId}', '${safeFName}')"
           ondblclick="loadMoveBrowseLevel('${safeId}', '${safeFName}')"
           class="flex items-center justify-between gap-3 px-3 py-2.5 rounded-xl cursor-pointer transition ${isSelected ? 'bg-blue-50 text-blue-700 font-semibold' : 'hover:bg-slate-50 text-slate-700'}">
        <div class="flex items-center gap-3 min-w-0 flex-1">
          <i class="fa-solid ${f.isRoot ? 'fa-hard-drive text-slate-600' : 'fa-folder text-slate-600'} text-sm shrink-0"></i>
          <span class="text-sm truncate">${escapeHtml(f.name)}</span>
        </div>
        <button type="button" onclick="event.stopPropagation(); loadMoveBrowseLevel('${safeId}', '${safeFName}')"
          title="Buka sub-folder"
          class="px-2 py-1 text-[11px] text-slate-400 hover:text-blue-600 hover:bg-blue-50 rounded-md transition shrink-0">
          <i class="fa-solid fa-chevron-right"></i>
        </button>
      </div>
    `;
  }).join("");
}

function selectMoveTarget(folderId, folderName) {
  moveState.selectedTargetId = folderId;
  moveState.selectedTargetName = folderName;
  updateMoveTargetLabel();

  const inputEl = document.getElementById("moveFolderSearch");
  const q = inputEl ? inputEl.value.trim().toLowerCase() : "";
  const visibleFolders = q
    ? moveState.folders.filter(f => f.name.toLowerCase().includes(q))
    : moveState.folders;
  renderMoveFolderList(visibleFolders);
}

function updateMoveTargetLabel() {
  const labelEl = document.getElementById("moveTargetLabel");
  if (labelEl) {
    labelEl.innerText = moveState.selectedTargetName || "My Drive";
  }
}

async function submitMoveItem() {
  if (!moveState.itemId || !moveState.selectedTargetId) return;

  if (moveState.itemType === "folder" && moveState.itemId === moveState.selectedTargetId) {
    alert("Folder tujuan tidak boleh sama dengan folder yang dipindahkan.");
    return;
  }

  const targetId = moveState.selectedTargetId;
  const targetName = moveState.selectedTargetName;
  const itemId = moveState.itemId;
  const itemType = moveState.itemType;
  const itemName = moveState.itemName;

  closeModal("moveModal");

  const res = await callApi({
    action: "move",
    id: itemId,
    type: itemType,
    targetFolderId: targetId,
    loadingText: `Memindahkan "${itemName}" ke "${targetName}"...`
  });

  if (res) {
    invalidateLocalDriveCache();
    refreshCurrentFolder();
  }
}

// =========================================================================
// LOGIKA DOWNLOAD FOLDER (.ZIP / .RAR), PRATINJAU, UPLOAD & CRUD ITEM
// =========================================================================
async function downloadFolderArchive(folderId, folderName, ext = "zip") {
  if (typeof JSZip === "undefined") {
    alert("Library JSZip belum termuat. Periksa koneksi internet atau tag script JSZip di landing.html.");
    return;
  }

  const cleanExt = ext === "rar" ? "rar" : "zip";
  const exported = await callApi({
    action: "exportFolder",
    folderId: folderId,
    loadingText: `Mengambil isi folder "${folderName}"...`
  });

  if (!exported) return;

  if (!exported.files || exported.files.length === 0) {
    alert(`Folder "${folderName}" kosong, tidak ada file untuk diunduh.`);
    return;
  }

  showLoader(true, `Mengemas ${exported.fileCount} file menjadi .${cleanExt}...`);
  try {
    const zip = new JSZip();

    if (Array.isArray(exported.folders)) {
      exported.folders.forEach(folderPath => {
        zip.folder(folderPath);
      });
    }

    exported.files.forEach(f => {
      zip.file(f.path, f.base64Data, { base64: true });
    });

    const blob = await zip.generateAsync({
      type: "blob",
      compression: "DEFLATE",
      compressionOptions: { level: 6 }
    });

    const mime = cleanExt === "rar" ? "application/x-rar-compressed" : "application/zip";
    const finalBlob = new Blob([blob], { type: mime });
    const url = URL.createObjectURL(finalBlob);

    const a = document.createElement("a");
    a.href = url;
    a.download = `${exported.folderName || folderName}.${cleanExt}`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  } catch (err) {
    alert("Gagal membuat file arsip: " + err.message);
    console.error(err);
  } finally {
    showLoader(false);
  }
}

function handleItemClick(id, type) {
  const item = allItems.find(i => i.id === id);
  if (!item) return;

  if (type === "folder" && !isTrashView) {
    loadFolder(item.id, item.name, false, activeNavTab);
  } else if (type === "file" && item.previewUrl) {
    document.getElementById("previewTitle").innerText = item.name;
    document.getElementById("previewFrame").src = item.previewUrl;
    document.getElementById("previewDownloadBtn").href = item.downloadUrl;
    document.getElementById("previewModal").classList.remove("hidden");
  }
}

function getFileIcon(item, large = false) {
  const size = large ? "text-5xl" : "text-base";
  const fallbackColor = large ? "text-slate-300" : "text-slate-400";
  if (item.type === "folder") return `<i class="fa-solid fa-folder text-amber-400 ${size}"></i>`;
  const mime = item.mimeType || "";
  if (mime.includes("image")) return `<i class="fa-solid fa-file-image text-purple-500 ${size}"></i>`;
  if (mime.includes("pdf")) return `<i class="fa-solid fa-file-pdf text-red-500 ${size}"></i>`;
  if (mime.includes("spreadsheet") || mime.includes("excel") || mime.includes("csv")) return `<i class="fa-solid fa-file-excel text-emerald-600 ${size}"></i>`;
  if (mime.includes("word") || mime.includes("document")) return `<i class="fa-solid fa-file-word text-blue-600 ${size}"></i>`;
  if (mime.includes("video")) return `<i class="fa-solid fa-file-video text-pink-500 ${size}"></i>`;
  if (mime.includes("zip") || mime.includes("rar")) return `<i class="fa-solid fa-file-zipper text-orange-500 ${size}"></i>`;
  return `<i class="fa-solid fa-file ${fallbackColor} ${size}"></i>`;
}

function getFileIconLarge(item) {
  return getFileIcon(item, true);
}

function triggerFileUpload() {
  const newMenu = document.getElementById("newMenu");
  const fileInput = document.getElementById("fileInput");
  if (newMenu) newMenu.classList.add("hidden");
  if (fileInput) fileInput.click();
}

async function handleFilesSelected(files) {
  let hasUploaded = false;
  for (const file of files) {
    if (file.size > MAX_UPLOAD_BYTES) {
      alert(`File "${file.name}" melebihi batas maksimal 25MB untuk unggahan via Apps Script.`);
      continue;
    }

    const isPdf = (file.type || "").toLowerCase().includes("pdf") || file.name.toLowerCase().endsWith(".pdf");
    const base64Data = await toBase64(file);

    if (isPdf) {
      const thumbDataUrl = await renderPdfFirstPageToDataUrl(base64Data);
      if (thumbDataUrl) {
        savePdfThumbToCache(file.name, thumbDataUrl);
      }
    }

    const uploaded = await callApi({
      action: "upload",
      folderId: currentFolderId,
      fileName: file.name,
      mimeType: file.type || "application/octet-stream",
      base64Data: base64Data.split(",")[1],
      loadingText: `Mengunggah ${file.name}...`
    });

    if (uploaded) {
      hasUploaded = true;
      if (isPdf && uploaded.id && pdfThumbCache.has(file.name)) {
        savePdfThumbToCache(uploaded.id, pdfThumbCache.get(file.name));
      }
    }
  }
  const fileInput = document.getElementById("fileInput");
  if (fileInput) fileInput.value = "";
  if (hasUploaded) {
    invalidateLocalDriveCache();
    refreshCurrentFolder();
  }
}

function toBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.readAsDataURL(file);
    reader.onload = () => resolve(reader.result);
    reader.onerror = error => reject(error);
  });
}

function openCreateFolderModal() {
  const newMenu = document.getElementById("newMenu");
  const folderModal = document.getElementById("folderModal");
  const folderInput = document.getElementById("newFolderName");
  if (newMenu) newMenu.classList.add("hidden");
  if (folderModal) folderModal.classList.remove("hidden");
  if (folderInput) {
    folderInput.value = "Folder Tanpa Judul";
    folderInput.focus();
  }
}

async function submitCreateFolder() {
  const folderInput = document.getElementById("newFolderName");
  const name = folderInput ? folderInput.value.trim() : "";
  if (!name) return;
  if (folderInput) folderInput.value = "Folder Tanpa Judul";
  closeModal("folderModal");
  const created = await callApi({
    action: "createFolder",
    parentId: currentFolderId,
    name: name,
    loadingText: "Membuat folder..."
  });
  if (created) {
    invalidateLocalDriveCache();
    refreshCurrentFolder();
  }
}

async function renameItemPrompt(id, type, oldName) {
  const newName = prompt("Masukkan nama baru:", oldName);
  if (!newName || newName.trim() === "" || newName === oldName) return;
  const renamed = await callApi({
    action: "rename",
    id: id,
    type: type,
    newName: newName.trim(),
    loadingText: "Mengubah nama..."
  });
  if (renamed) {
    invalidateLocalDriveCache();
    refreshCurrentFolder();
  }
}

async function deleteItemConfirm(id, type, name) {
  if (!confirm(`Pindahkan "${name}" ke direktori Sampah? File dan URL di Drive tidak langsung dihapus.`)) return;
  const deleted = await callApi({
    action: "delete",
    id: id,
    type: type,
    loadingText: "Memindahkan ke sampah..."
  });
  if (deleted) {
    invalidateLocalDriveCache();
    refreshCurrentFolder();
  }
}

async function restoreItemConfirm(id, name) {
  if (!confirm(`Pulihkan "${name}" kembali ke menu utama?`)) return;
  const restored = await callApi({
    action: "restore",
    id: id,
    loadingText: "Memulihkan item..."
  });
  if (restored) {
    invalidateLocalDriveCache();
    loadTrash(true);
  }
}

async function deletePermanentConfirm(id, type, name) {
  if (!confirm(`Hapus PERMANEN "${name}"? Tindakan ini akan menghapus item dari Google Drive dan tidak dapat dibatalkan.`)) return;
  const deletedPerm = await callApi({
    action: "deletePermanent",
    id: id,
    type: type,
    loadingText: "Menghapus permanen dari Drive..."
  });
  if (deletedPerm) {
    invalidateLocalDriveCache();
    loadTrash(true);
  }
}

function toggleNewMenu(event) {
  event.stopPropagation();
  hideFloatingMenu();
  const newMenu = document.getElementById("newMenu");
  if (newMenu) newMenu.classList.toggle("hidden");
}

function closeModal(id) {
  const modalEl = document.getElementById(id);
  if (modalEl) modalEl.classList.add("hidden");
  if (id === "previewModal") {
    const frameEl = document.getElementById("previewFrame");
    if (frameEl) frameEl.src = "";
  }
}

function showLoader(show, text = "") {
  const loader = document.getElementById("loader");
  const loaderText = document.getElementById("loaderText");
  if (loaderText) loaderText.innerText = text;
  if (loader) loader.classList.toggle("hidden", !show);
}

function setView(mode) {
  viewMode = mode;
  const btnList = document.getElementById("btnListView");
  const btnGrid = document.getElementById("btnGridView");
  if (btnList) {
    btnList.className = mode === "list"
      ? "px-2.5 py-1 rounded-md bg-white shadow-sm text-slate-700 text-xs transition"
      : "px-2.5 py-1 rounded-md text-slate-500 text-xs transition";
  }
  if (btnGrid) {
    btnGrid.className = mode === "grid"
      ? "px-2.5 py-1 rounded-md bg-white shadow-sm text-slate-700 text-xs transition"
      : "px-2.5 py-1 rounded-md text-slate-500 text-xs transition";
  }
  renderItems(allItems);
}
