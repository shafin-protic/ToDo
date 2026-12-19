// DayMark Desktop Web — Real-time Firebase Auth + Firestore Auto Sync
// Uses the official Firebase Modular Web SDK v11 to support named Firestore databases
// and match the Android app's exact Firestore schema & security rules.

const DEFAULT_CONFIG = {
  apiKey: "AIzaSyDkRdgxMcqfgLl31OVAoYopZLTh9qFMeFI",
  authDomain: "gen-lang-client-0557129362.firebaseapp.com",
  projectId: "gen-lang-client-0557129362",
  storageBucket: "gen-lang-client-0557129362.firebasestorage.app",
  messagingSenderId: "1093123735652",
  appId: "",
  databaseId: "ai-studio-android-daymark-868e85cc-de74-4c24-aa92-3052c421564f"
};

const CONFIG_STORAGE_KEY = "daymark_web_firebase_config_v1";
const AUTOSYNC_STORAGE_KEY = "daymark_web_firebase_autosync_v1";
const ID_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;
const HEX_REGEX = /^#[0-9A-Fa-f]{6}$/;

let sdk = null;
let appInstance = null;
let authInstance = null;
let dbInstance = null;
let authUnsub = null;
let snapshotUnsubs = [];

let currentConfig = loadConfig();
let autoSyncEnabled = loadAutoSync();
let currentUser = null;
let syncState = "offline"; // "offline" | "syncing" | "synced" | "error"
let lastSyncedAt = null;
let lastError = null;
let initialSyncDone = false;

const knownRemoteIds = {
  folders: new Set(),
  tags: new Set(),
  tasks: new Set()
};

const callbacks = {
  onStatusChange: () => {},
  getLocalState: () => ({ folders: [], tags: [], tasks: [] }),
  onRemoteSync: () => {}
};

function loadConfig() {
  try {
    const raw = localStorage.getItem(CONFIG_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_CONFIG };
    const parsed = JSON.parse(raw);
    return {
      apiKey: String(parsed.apiKey || DEFAULT_CONFIG.apiKey).trim(),
      authDomain: String(parsed.authDomain || DEFAULT_CONFIG.authDomain).trim(),
      projectId: String(parsed.projectId || DEFAULT_CONFIG.projectId).trim(),
      storageBucket: String(parsed.storageBucket || DEFAULT_CONFIG.storageBucket).trim(),
      messagingSenderId: String(parsed.messagingSenderId || DEFAULT_CONFIG.messagingSenderId).trim(),
      appId: String(parsed.appId || "").trim(),
      databaseId: String(parsed.databaseId || DEFAULT_CONFIG.databaseId).trim()
    };
  } catch (_err) {
    return { ...DEFAULT_CONFIG };
  }
}

function saveConfig(cfg) {
  currentConfig = {
    apiKey: String(cfg.apiKey || "").trim(),
    authDomain: String(cfg.authDomain || "").trim(),
    projectId: String(cfg.projectId || "").trim(),
    storageBucket: String(cfg.storageBucket || DEFAULT_CONFIG.storageBucket).trim(),
    messagingSenderId: String(cfg.messagingSenderId || "").trim(),
    appId: String(cfg.appId || "").trim(),
    databaseId: String(cfg.databaseId || "").trim()
  };
  try {
    localStorage.setItem(CONFIG_STORAGE_KEY, JSON.stringify(currentConfig));
  } catch (_err) {
    // Ignore storage error
  }
}

function loadAutoSync() {
  try {
    const raw = localStorage.getItem(AUTOSYNC_STORAGE_KEY);
    return raw === null ? true : raw === "true";
  } catch (_err) {
    return true;
  }
}

function emitStatus(nextState, errMsg) {
  if (nextState) syncState = nextState;
  lastError = errMsg !== undefined ? errMsg : lastError;
  if (syncState === "synced") {
    lastSyncedAt = Date.now();
    lastError = null;
  }
  callbacks.onStatusChange(getStatusSnapshot());
}

function getStatusSnapshot() {
  return {
    sdkReady: Boolean(sdk),
    user: currentUser ? {
      uid: currentUser.uid,
      email: currentUser.email || "",
      displayName: currentUser.displayName || "Google Account",
      photoURL: currentUser.photoURL || ""
    } : null,
    autoSyncEnabled,
    state: syncState,
    lastSyncedAt,
    error: lastError,
    config: { ...currentConfig },
    isFileProtocol: window.location.protocol === "file:"
  };
}

function safeHex(raw, fallback) {
  const clean = String(raw || "").trim();
  return HEX_REGEX.test(clean) ? clean : (fallback || "#2DD4BF");
}

function safeDocId(raw) {
  const clean = String(raw || "").trim();
  return ID_REGEX.test(clean) ? clean : null;
}

function timestampToMs(ts, fallback) {
  if (!ts) return fallback || Date.now();
  if (typeof ts.toMillis === "function") return ts.toMillis();
  if (typeof ts.seconds === "number") return ts.seconds * 1000 + Math.floor((ts.nanoseconds || 0) / 1e6);
  return fallback || Date.now();
}

function friendlyError(err) {
  const code = (err && err.code) || "";
  const msg = (err && err.message) || String(err || "Unknown error");
  if (code === "auth/unauthorized-domain") {
    return `Domain "${window.location.hostname}" is not authorized in Firebase Console → Authentication → Settings → Authorized domains.`;
  }
  if (code === "auth/popup-blocked") {
    return "Sign-in popup was blocked by your browser. Allow popups for this page and try again.";
  }
  if (code === "auth/popup-closed-by-user") {
    return "Sign-in was cancelled.";
  }
  if (code === "auth/operation-not-supported-in-this-environment") {
    return "Google Sign-In requires http://localhost or https:// (not file://).";
  }
  if (code === "permission-denied" || msg.includes("Missing or insufficient permissions")) {
    return "Firestore permission denied. Verify you are signed in with the right Google account and project rules.";
  }
  if (code === "unavailable" || msg.toLowerCase().includes("offline")) {
    return "Network unavailable. Changes stay saved locally and will sync when back online.";
  }
  return msg;
}

function teardownListeners() {
  for (const unsub of snapshotUnsubs) {
    try { unsub(); } catch (_err) { /* ignore */ }
  }
  snapshotUnsubs = [];
  knownRemoteIds.folders.clear();
  knownRemoteIds.tags.clear();
  knownRemoteIds.tasks.clear();
  initialSyncDone = false;
}

async function ensureSdkLoaded() {
  if (sdk) return sdk;
  const [appMod, authMod, fsMod] = await Promise.all([
    import("https://www.gstatic.com/firebasejs/11.0.2/firebase-app.js"),
    import("https://www.gstatic.com/firebasejs/11.0.2/firebase-auth.js"),
    import("https://www.gstatic.com/firebasejs/11.0.2/firebase-firestore.js")
  ]);
  sdk = { appMod, authMod, fsMod };
  return sdk;
}

function buildFirebaseConfigObject() {
  const obj = {
    apiKey: currentConfig.apiKey,
    authDomain: currentConfig.authDomain,
    projectId: currentConfig.projectId
  };
  if (currentConfig.storageBucket) obj.storageBucket = currentConfig.storageBucket;
  if (currentConfig.messagingSenderId) obj.messagingSenderId = currentConfig.messagingSenderId;
  if (currentConfig.appId) obj.appId = currentConfig.appId;
  return obj;
}

async function initializeFirebase() {
  try {
    await ensureSdkLoaded();
  } catch (err) {
    emitStatus("error", "Could not load Firebase SDK (check your internet connection). Local storage still works offline.");
    return false;
  }

  if (authUnsub) {
    try { authUnsub(); } catch (_err) { /* ignore */ }
    authUnsub = null;
  }
  teardownListeners();

  if (appInstance) {
    try { await sdk.appMod.deleteApp(appInstance); } catch (_err) { /* ignore */ }
    appInstance = null;
    authInstance = null;
    dbInstance = null;
  }

  if (!currentConfig.apiKey || !currentConfig.projectId || !currentConfig.authDomain) {
    emitStatus("error", "Firebase Project ID, Web API Key, and Auth Domain are required.");
    return false;
  }

  try {
    const appName = "daymark-web-" + Date.now();
    appInstance = sdk.appMod.initializeApp(buildFirebaseConfigObject(), appName);
    authInstance = sdk.authMod.getAuth(appInstance);
    const dbId = currentConfig.databaseId && currentConfig.databaseId !== "(default)"
      ? currentConfig.databaseId
      : undefined;
    dbInstance = dbId
      ? sdk.fsMod.getFirestore(appInstance, dbId)
      : sdk.fsMod.getFirestore(appInstance);

    authUnsub = sdk.authMod.onAuthStateChanged(authInstance, async (user) => {
      currentUser = user || null;
      teardownListeners();
      if (currentUser) {
        if (autoSyncEnabled) {
          await startRealtimeSync();
        } else {
          emitStatus("offline", null);
        }
      } else {
        emitStatus("offline", null);
      }
    });

    emitStatus(currentUser ? syncState : "offline", null);
    return true;
  } catch (err) {
    emitStatus("error", friendlyError(err));
    return false;
  }
}

// ---------------------------------------------------------------------------
// Strict Firestore Schema Builders (mirrors firestore.rules exactly)
// ---------------------------------------------------------------------------
function folderCreatePayload(uid, f) {
  return {
    userId: uid,
    name: String(f.name || "").trim().slice(0, 50) || "Folder",
    colorHex: safeHex(f.colorHex, "#2DD4BF"),
    iconKey: String(f.iconKey || "📁").trim().slice(0, 32) || "📁",
    sortOrder: Math.min(10000, Math.max(0, Math.round(Number(f.sortOrder) || 0))),
    createdAt: sdk.fsMod.serverTimestamp(),
    updatedAt: sdk.fsMod.serverTimestamp()
  };
}

function folderUpdatePayload(f) {
  return {
    name: String(f.name || "").trim().slice(0, 50) || "Folder",
    colorHex: safeHex(f.colorHex, "#2DD4BF"),
    iconKey: String(f.iconKey || "📁").trim().slice(0, 32) || "📁",
    sortOrder: Math.min(10000, Math.max(0, Math.round(Number(f.sortOrder) || 0))),
    updatedAt: sdk.fsMod.serverTimestamp()
  };
}

function tagCreatePayload(uid, t) {
  return {
    userId: uid,
    name: String(t.name || "").trim().replace(/^#+/, "").slice(0, 32) || "tag",
    colorHex: safeHex(t.colorHex, "#818CF8"),
    createdAt: sdk.fsMod.serverTimestamp(),
    updatedAt: sdk.fsMod.serverTimestamp()
  };
}

function tagUpdatePayload(t) {
  return {
    name: String(t.name || "").trim().replace(/^#+/, "").slice(0, 32) || "tag",
    colorHex: safeHex(t.colorHex, "#818CF8"),
    updatedAt: sdk.fsMod.serverTimestamp()
  };
}

function cleanTaskTags(tags) {
  if (!Array.isArray(tags)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of tags) {
    const clean = String(raw || "").trim().replace(/^#+/, "").slice(0, 32);
    const low = clean.toLowerCase();
    if (clean && !seen.has(low) && out.length < 15) {
      seen.add(low);
      out.push(clean);
    }
  }
  return out;
}

function cleanTaskSubtasks(subtasks) {
  if (!Array.isArray(subtasks)) return [];
  const out = [];
  for (const raw of subtasks) {
    if (!raw || typeof raw !== "object") continue;
    const title = String(raw.title || "").trim().slice(0, 160);
    if (!title) continue;
    const id = String(raw.id || "").trim().slice(0, 128) || ("st_" + Math.random().toString(36).slice(2, 10));
    out.push({ id, title, completed: Boolean(raw.completed) });
    if (out.length >= 50) break;
  }
  return out;
}

function taskCreatePayload(uid, t) {
  const hasDue = t.dueDateMillis !== null && t.dueDateMillis !== undefined && Number.isFinite(Number(t.dueDateMillis)) && Number(t.dueDateMillis) >= 0;
  const payload = {
    userId: uid,
    title: String(t.title || "").trim().slice(0, 200) || "Untitled task",
    notes: String(t.notes || "").trim().slice(0, 2000),
    folderId: String(t.folderId || "").trim().slice(0, 128),
    tags: cleanTaskTags(t.tags),
    hasDueTime: hasDue && Boolean(t.hasDueTime),
    priority: ["NONE", "LOW", "MEDIUM", "HIGH"].includes(t.priority) ? t.priority : "NONE",
    status: ["ACTIVE", "COMPLETED", "SKIPPED", "ARCHIVED"].includes(t.status) ? t.status : "ACTIVE",
    reminderEnabled: hasDue && Boolean(t.reminderEnabled),
    reminderOffsetMinutes: Math.min(10080, Math.max(0, Math.round(Number(t.reminderOffsetMinutes) || 0))),
    subtasks: cleanTaskSubtasks(t.subtasks),
    createdAt: sdk.fsMod.serverTimestamp(),
    updatedAt: sdk.fsMod.serverTimestamp()
  };
  if (hasDue) {
    payload.dueDateMillis = Math.round(Number(t.dueDateMillis));
  }
  return payload;
}

function taskUpdatePayload(t) {
  const hasDue = t.dueDateMillis !== null && t.dueDateMillis !== undefined && Number.isFinite(Number(t.dueDateMillis)) && Number(t.dueDateMillis) >= 0;
  return {
    title: String(t.title || "").trim().slice(0, 200) || "Untitled task",
    notes: String(t.notes || "").trim().slice(0, 2000),
    folderId: String(t.folderId || "").trim().slice(0, 128),
    tags: cleanTaskTags(t.tags),
    dueDateMillis: hasDue ? Math.round(Number(t.dueDateMillis)) : sdk.fsMod.deleteField(),
    hasDueTime: hasDue && Boolean(t.hasDueTime),
    priority: ["NONE", "LOW", "MEDIUM", "HIGH"].includes(t.priority) ? t.priority : "NONE",
    status: ["ACTIVE", "COMPLETED", "SKIPPED", "ARCHIVED"].includes(t.status) ? t.status : "ACTIVE",
    reminderEnabled: hasDue && Boolean(t.reminderEnabled),
    reminderOffsetMinutes: Math.min(10080, Math.max(0, Math.round(Number(t.reminderOffsetMinutes) || 0))),
    subtasks: cleanTaskSubtasks(t.subtasks),
    updatedAt: sdk.fsMod.serverTimestamp()
  };
}

function docToFolder(d) {
  const data = d.data({ serverTimestamps: "estimate" }) || {};
  const now = Date.now();
  return {
    id: d.id,
    name: String(data.name || "").trim().slice(0, 50) || "Folder",
    colorHex: safeHex(data.colorHex, "#2DD4BF"),
    iconKey: String(data.iconKey || "📁").trim().slice(0, 32) || "📁",
    sortOrder: Number.isFinite(Number(data.sortOrder)) ? Number(data.sortOrder) : 0,
    createdAtMs: timestampToMs(data.createdAt, now),
    updatedAtMs: timestampToMs(data.updatedAt, now)
  };
}

function docToTag(d) {
  const data = d.data({ serverTimestamps: "estimate" }) || {};
  const now = Date.now();
  return {
    id: d.id,
    name: String(data.name || "").trim().replace(/^#+/, "").slice(0, 32) || "tag",
    colorHex: safeHex(data.colorHex, "#818CF8"),
    createdAtMs: timestampToMs(data.createdAt, now),
    updatedAtMs: timestampToMs(data.updatedAt, now)
  };
}

function docToTask(d) {
  const data = d.data({ serverTimestamps: "estimate" }) || {};
  const now = Date.now();
  const hasDue = typeof data.dueDateMillis === "number" && Number.isFinite(data.dueDateMillis) && data.dueDateMillis >= 0;
  return {
    id: d.id,
    title: String(data.title || "").trim().slice(0, 200) || "Untitled task",
    notes: String(data.notes || "").trim().slice(0, 2000),
    folderId: String(data.folderId || "").trim().slice(0, 128),
    tags: cleanTaskTags(data.tags),
    dueDateMillis: hasDue ? data.dueDateMillis : null,
    hasDueTime: hasDue && Boolean(data.hasDueTime),
    priority: ["NONE", "LOW", "MEDIUM", "HIGH"].includes(data.priority) ? data.priority : "NONE",
    status: ["ACTIVE", "COMPLETED", "SKIPPED", "ARCHIVED"].includes(data.status) ? data.status : "ACTIVE",
    reminderEnabled: hasDue && Boolean(data.reminderEnabled),
    reminderOffsetMinutes: Number.isFinite(Number(data.reminderOffsetMinutes)) ? Number(data.reminderOffsetMinutes) : 0,
    subtasks: cleanTaskSubtasks(data.subtasks),
    createdAtMs: timestampToMs(data.createdAt, now),
    updatedAtMs: timestampToMs(data.updatedAt, now)
  };
}

function canWriteCloud() {
  return Boolean(sdk && dbInstance && currentUser && autoSyncEnabled);
}

function userCol(colName) {
  return sdk.fsMod.collection(dbInstance, "users", currentUser.uid, colName);
}

function userDoc(colName, docId) {
  return sdk.fsMod.doc(dbInstance, "users", currentUser.uid, colName, docId);
}

// ---------------------------------------------------------------------------
// Initial Reconciliation + Live Listeners
// ---------------------------------------------------------------------------
async function pushLocalOnlyOnInitialLink() {
  const uid = currentUser.uid;
  const local = callbacks.getLocalState();
  const batch = sdk.fsMod.writeBatch(dbInstance);
  let ops = 0;

  // Fetch remote starter names so we don't duplicate default local folders
  const remoteFolderSnap = await sdk.fsMod.getDocs(userCol("folders"));
  const remoteFolders = remoteFolderSnap.docs.map(docToFolder);
  knownRemoteIds.folders = new Set(remoteFolders.map((f) => f.id));
  const remoteFolderNames = new Set(remoteFolders.map((f) => f.name.toLowerCase()));
  const folderRemap = new Map();

  for (const f of local.folders) {
    const id = safeDocId(f.id);
    if (!id || knownRemoteIds.folders.has(id)) continue;
    const isStarter = id.startsWith("folder_");
    const matchingRemote = remoteFolders.find((rf) => rf.name.toLowerCase() === f.name.toLowerCase());
    if (isStarter && matchingRemote) {
      folderRemap.set(id, matchingRemote.id);
      continue;
    }
    if (ops < 400) {
      batch.set(userDoc("folders", id), folderCreatePayload(uid, f));
      knownRemoteIds.folders.add(id);
      ops++;
    }
  }

  const remoteTagSnap = await sdk.fsMod.getDocs(userCol("tags"));
  const remoteTags = remoteTagSnap.docs.map(docToTag);
  knownRemoteIds.tags = new Set(remoteTags.map((t) => t.id));
  const remoteTagNames = new Set(remoteTags.map((t) => t.name.toLowerCase()));

  for (const t of local.tags) {
    const id = safeDocId(t.id);
    if (!id || knownRemoteIds.tags.has(id) || remoteTagNames.has(t.name.toLowerCase())) continue;
    if (ops < 400) {
      batch.set(userDoc("tags", id), tagCreatePayload(uid, t));
      knownRemoteIds.tags.add(id);
      ops++;
    }
  }

  const remoteTaskSnap = await sdk.fsMod.getDocs(userCol("tasks"));
  const remoteTasks = remoteTaskSnap.docs.map(docToTask);
  knownRemoteIds.tasks = new Set(remoteTasks.map((t) => t.id));

  for (const task of local.tasks) {
    const id = safeDocId(task.id);
    if (!id || knownRemoteIds.tasks.has(id)) continue;
    const remapped = folderRemap.has(task.folderId)
      ? { ...task, folderId: folderRemap.get(task.folderId) }
      : task;
    if (ops < 400) {
      batch.set(userDoc("tasks", id), taskCreatePayload(uid, remapped));
      knownRemoteIds.tasks.add(id);
      ops++;
    }
  }

  if (ops > 0) {
    await batch.commit();
  }

  // Push remote state into local app before live listeners settle
  if (remoteFolders.length > 0 || local.folders.length === 0 || ops > 0) {
    callbacks.onRemoteSync("folders", remoteFolders);
  }
  callbacks.onRemoteSync("tags", remoteTags);
  callbacks.onRemoteSync("tasks", remoteTasks);
  void remoteFolderNames;
}

async function startRealtimeSync() {
  if (!sdk || !dbInstance || !currentUser) return;
  teardownListeners();
  emitStatus("syncing", null);

  try {
    await pushLocalOnlyOnInitialLink();

    const attach = (colName, converter) => {
      const unsub = sdk.fsMod.onSnapshot(
        userCol(colName),
        (snapshot) => {
          const items = snapshot.docs.map(converter);
          knownRemoteIds[colName] = new Set(items.map((x) => x.id));
          if (!snapshot.metadata.hasPendingWrites) {
            callbacks.onRemoteSync(colName, items);
            emitStatus("synced", null);
          }
        },
        (err) => {
          emitStatus("error", friendlyError(err));
        }
      );
      snapshotUnsubs.push(unsub);
    };

    attach("folders", docToFolder);
    attach("tags", docToTag);
    attach("tasks", docToTask);
    initialSyncDone = true;
    emitStatus("synced", null);
  } catch (err) {
    emitStatus("error", friendlyError(err));
  }
}

// ---------------------------------------------------------------------------
// Public Mutation API called by app.js
// ---------------------------------------------------------------------------
async function safeCloudOp(fn) {
  if (!canWriteCloud()) return;
  emitStatus("syncing", null);
  try {
    await fn();
    emitStatus("synced", null);
  } catch (err) {
    emitStatus("error", friendlyError(err));
  }
}

async function upsertTask(task) {
  const id = safeDocId(task && task.id);
  if (!id) return;
  await safeCloudOp(async () => {
    const ref = userDoc("tasks", id);
    if (knownRemoteIds.tasks.has(id)) {
      await sdk.fsMod.updateDoc(ref, taskUpdatePayload(task));
    } else {
      await sdk.fsMod.setDoc(ref, taskCreatePayload(currentUser.uid, task));
      knownRemoteIds.tasks.add(id);
    }
  });
}

async function updateTaskStatus(taskId, status) {
  const id = safeDocId(taskId);
  if (!id || !knownRemoteIds.tasks.has(id)) return;
  await safeCloudOp(async () => {
    await sdk.fsMod.updateDoc(userDoc("tasks", id), {
      status: ["ACTIVE", "COMPLETED", "SKIPPED", "ARCHIVED"].includes(status) ? status : "ACTIVE",
      updatedAt: sdk.fsMod.serverTimestamp()
    });
  });
}

async function updateTaskSubtasks(taskId, subtasks, status) {
  const id = safeDocId(taskId);
  if (!id || !knownRemoteIds.tasks.has(id)) return;
  await safeCloudOp(async () => {
    const payload = {
      subtasks: cleanTaskSubtasks(subtasks),
      updatedAt: sdk.fsMod.serverTimestamp()
    };
    if (status && ["ACTIVE", "COMPLETED", "SKIPPED", "ARCHIVED"].includes(status)) {
      payload.status = status;
    }
    await sdk.fsMod.updateDoc(userDoc("tasks", id), payload);
  });
}

async function deleteTask(taskId) {
  const id = safeDocId(taskId);
  if (!id) return;
  await safeCloudOp(async () => {
    await sdk.fsMod.deleteDoc(userDoc("tasks", id));
    knownRemoteIds.tasks.delete(id);
  });
}

async function upsertFolder(folder) {
  const id = safeDocId(folder && folder.id);
  if (!id) return;
  await safeCloudOp(async () => {
    const ref = userDoc("folders", id);
    if (knownRemoteIds.folders.has(id)) {
      await sdk.fsMod.updateDoc(ref, folderUpdatePayload(folder));
    } else {
      await sdk.fsMod.setDoc(ref, folderCreatePayload(currentUser.uid, folder));
      knownRemoteIds.folders.add(id);
    }
  });
}

async function deleteFolder(folderId) {
  const id = safeDocId(folderId);
  if (!id) return;
  await safeCloudOp(async () => {
    await sdk.fsMod.deleteDoc(userDoc("folders", id));
    knownRemoteIds.folders.delete(id);
  });
}

async function upsertTag(tag) {
  const id = safeDocId(tag && tag.id);
  if (!id) return;
  await safeCloudOp(async () => {
    const ref = userDoc("tags", id);
    if (knownRemoteIds.tags.has(id)) {
      await sdk.fsMod.updateDoc(ref, tagUpdatePayload(tag));
    } else {
      await sdk.fsMod.setDoc(ref, tagCreatePayload(currentUser.uid, tag));
      knownRemoteIds.tags.add(id);
    }
  });
}

async function deleteTag(tagId) {
  const id = safeDocId(tagId);
  if (!id) return;
  await safeCloudOp(async () => {
    await sdk.fsMod.deleteDoc(userDoc("tags", id));
    knownRemoteIds.tags.delete(id);
  });
}

async function pushAllState(localState, replaceRemote) {
  if (!canWriteCloud()) return;
  await safeCloudOp(async () => {
    const uid = currentUser.uid;
    const ops = [];

    if (replaceRemote) {
      for (const colName of ["folders", "tags", "tasks"]) {
        const snap = await sdk.fsMod.getDocs(userCol(colName));
        const keep = new Set((localState[colName] || []).map((x) => x.id));
        for (const d of snap.docs) {
          if (!keep.has(d.id)) {
            ops.push((b) => b.delete(d.ref));
          }
        }
        knownRemoteIds[colName] = new Set();
      }
    }

    for (const f of localState.folders || []) {
      const id = safeDocId(f.id);
      if (!id) continue;
      const ref = userDoc("folders", id);
      if (!replaceRemote && knownRemoteIds.folders.has(id)) {
        ops.push((b) => b.update(ref, folderUpdatePayload(f)));
      } else {
        ops.push((b) => b.set(ref, folderCreatePayload(uid, f)));
        knownRemoteIds.folders.add(id);
      }
    }

    for (const t of localState.tags || []) {
      const id = safeDocId(t.id);
      if (!id) continue;
      const ref = userDoc("tags", id);
      if (!replaceRemote && knownRemoteIds.tags.has(id)) {
        ops.push((b) => b.update(ref, tagUpdatePayload(t)));
      } else {
        ops.push((b) => b.set(ref, tagCreatePayload(uid, t)));
        knownRemoteIds.tags.add(id);
      }
    }

    for (const task of localState.tasks || []) {
      const id = safeDocId(task.id);
      if (!id) continue;
      const ref = userDoc("tasks", id);
      if (!replaceRemote && knownRemoteIds.tasks.has(id)) {
        ops.push((b) => b.update(ref, taskUpdatePayload(task)));
      } else {
        ops.push((b) => b.set(ref, taskCreatePayload(uid, task)));
        knownRemoteIds.tasks.add(id);
      }
    }

    for (let i = 0; i < ops.length; i += 400) {
      const batch = sdk.fsMod.writeBatch(dbInstance);
      ops.slice(i, i + 400).forEach((fn) => fn(batch));
      await batch.commit();
    }
  });
}

async function signInWithGoogle() {
  if (!sdk || !authInstance) {
    const ok = await initializeFirebase();
    if (!ok) return;
  }
  emitStatus("syncing", null);
  try {
    const provider = new sdk.authMod.GoogleAuthProvider();
    provider.setCustomParameters({ prompt: "select_account" });
    await sdk.authMod.signInWithPopup(authInstance, provider);
  } catch (err) {
    emitStatus("error", friendlyError(err));
  }
}

async function signOut() {
  if (!sdk || !authInstance) return;
  teardownListeners();
  try {
    await sdk.authMod.signOut(authInstance);
  } catch (err) {
    emitStatus("error", friendlyError(err));
  }
}

async function setAutoSync(enabled) {
  autoSyncEnabled = Boolean(enabled);
  try {
    localStorage.setItem(AUTOSYNC_STORAGE_KEY, String(autoSyncEnabled));
  } catch (_err) {
    // ignore
  }
  if (autoSyncEnabled && currentUser) {
    await startRealtimeSync();
  } else {
    teardownListeners();
    emitStatus("offline", null);
  }
}

async function syncNow() {
  if (!currentUser) {
    emitStatus("offline", "Sign in with Google to sync.");
    return;
  }
  if (!initialSyncDone) {
    await startRealtimeSync();
  } else {
    await pushAllState(callbacks.getLocalState(), false);
  }
}

async function updateConfig(newCfg) {
  saveConfig(newCfg);
  await initializeFirebase();
}

async function resetConfig() {
  saveConfig(DEFAULT_CONFIG);
  try {
    localStorage.removeItem(CONFIG_STORAGE_KEY);
  } catch (_err) {
    // ignore
  }
  await initializeFirebase();
}

// ---------------------------------------------------------------------------
// Google Calendar OAuth (calendar.readonly) & Events API
// ---------------------------------------------------------------------------
const GCAL_TOKEN_KEY = "protik_gcal_token_v1";
const GCAL_SCOPE = "https://www.googleapis.com/auth/calendar.readonly";
const GCAL_COLORS = {
  "1": "#7986CB", "2": "#33B679", "3": "#8E24AA", "4": "#E67C73",
  "5": "#F6BF26", "6": "#F4511E", "7": "#039BE5", "8": "#616161",
  "9": "#3F51B5", "10": "#0B8043", "11": "#D50000"
};

function getStoredGCalToken() {
  try {
    const raw = sessionStorage.getItem(GCAL_TOKEN_KEY);
    if (!raw) return null;
    const obj = JSON.parse(raw);
    if (!obj || !obj.token || (obj.expiresAt && Date.now() > obj.expiresAt)) {
      sessionStorage.removeItem(GCAL_TOKEN_KEY);
      return null;
    }
    return obj.token;
  } catch (_err) {
    return null;
  }
}

function setStoredGCalToken(token) {
  try {
    if (!token) {
      sessionStorage.removeItem(GCAL_TOKEN_KEY);
    } else {
      sessionStorage.setItem(GCAL_TOKEN_KEY, JSON.stringify({
        token,
        expiresAt: Date.now() + 50 * 60 * 1000
      }));
    }
  } catch (_err) {
    // ignore
  }
}

function isGoogleCalendarConnected() {
  return Boolean(getStoredGCalToken());
}

function disconnectGoogleCalendar() {
  setStoredGCalToken(null);
}

async function connectGoogleCalendar() {
  if (!sdk || !authInstance) {
    const ok = await initializeFirebase();
    if (!ok) throw new Error("Firebase auth is not configured.");
  }
  const provider = new sdk.authMod.GoogleAuthProvider();
  provider.addScope(GCAL_SCOPE);
  provider.setCustomParameters({ prompt: "consent select_account" });
  const result = await sdk.authMod.signInWithPopup(authInstance, provider);
  const credential = sdk.authMod.GoogleAuthProvider.credentialFromResult(result);
  const token = credential && credential.accessToken;
  if (!token) {
    throw new Error("Could not obtain Google Calendar access token.");
  }
  setStoredGCalToken(token);
  return token;
}

async function fetchGoogleCalendarEvents(timeMinIso, timeMaxIso) {
  const token = getStoredGCalToken();
  if (!token) {
    const err = new Error("Google Calendar is not connected.");
    err.code = "gcal/not-connected";
    throw err;
  }
  const url =
    "https://www.googleapis.com/calendar/v3/calendars/primary/events" +
    `?timeMin=${encodeURIComponent(timeMinIso)}` +
    `&timeMax=${encodeURIComponent(timeMaxIso)}` +
    "&singleEvents=true&orderBy=startTime&maxResults=250";

  const resp = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json"
    }
  });
  if (!resp.ok) {
    if (resp.status === 401 || resp.status === 403) {
      setStoredGCalToken(null);
      const err = new Error("Google Calendar authorization expired. Please reconnect.");
      err.code = "gcal/expired";
      throw err;
    }
    throw new Error(`Failed to fetch Google Calendar events (${resp.status}).`);
  }
  const data = await resp.json();
  const items = Array.isArray(data && data.items) ? data.items : [];
  return items
    .filter((ev) => ev && ev.status !== "cancelled" && ev.start)
    .map((ev) => {
      const isAllDay = Boolean(ev.start.date && !ev.start.dateTime);
      let startMs = 0;
      let endMs = 0;
      if (isAllDay) {
        const [sy, sm, sd] = String(ev.start.date).split("-").map(Number);
        startMs = new Date(sy, (sm || 1) - 1, sd || 1, 0, 0, 0, 0).getTime();
        if (ev.end && ev.end.date) {
          const [ey, em, ed] = String(ev.end.date).split("-").map(Number);
          endMs = new Date(ey, (em || 1) - 1, ed || 1, 0, 0, 0, 0).getTime();
        } else {
          endMs = startMs + 86400000;
        }
      } else {
        startMs = Date.parse(ev.start.dateTime);
        endMs = ev.end && ev.end.dateTime ? Date.parse(ev.end.dateTime) : startMs + 3600000;
      }
      return {
        id: String(ev.id || ""),
        title: String(ev.summary || "(No title)").trim(),
        startMillis: startMs,
        endMillis: endMs,
        isAllDay,
        location: String(ev.location || "").trim(),
        colorHex: GCAL_COLORS[String(ev.colorId || "")] || "#38BDF8"
      };
    })
    .filter((ev) => ev.id && Number.isFinite(ev.startMillis));
}

// Public bridge exposed for app.js
window.DayMarkCloud = {
  configure(cbs) {
    if (cbs.onStatusChange) callbacks.onStatusChange = cbs.onStatusChange;
    if (cbs.getLocalState) callbacks.getLocalState = cbs.getLocalState;
    if (cbs.onRemoteSync) callbacks.onRemoteSync = cbs.onRemoteSync;
    callbacks.onStatusChange(getStatusSnapshot());
  },
  getStatus: getStatusSnapshot,
  getDefaultConfig: () => ({ ...DEFAULT_CONFIG }),
  signInWithGoogle,
  signOut,
  setAutoSync,
  syncNow,
  updateConfig,
  resetConfig,
  upsertTask,
  updateTaskStatus,
  updateTaskSubtasks,
  deleteTask,
  upsertFolder,
  deleteFolder,
  upsertTag,
  deleteTag,
  pushAllState,
  isGoogleCalendarConnected,
  connectGoogleCalendar,
  disconnectGoogleCalendar,
  fetchGoogleCalendarEvents
};

window.dispatchEvent(new CustomEvent("daymark-cloud-ready"));
initializeFirebase();
