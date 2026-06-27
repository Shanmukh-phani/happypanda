const express = require("express");
const compression = require("compression");
const multer = require("multer");
const archiver = require("archiver");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { customAlphabet } = require("nanoid");

const app = express();
app.set("trust proxy", 1);
const PORT = process.env.PORT || 3000;
const DATA_DIR = path.join(__dirname, "data");
const MAX_FILE_SIZE = 50 * 1024 * 1024; // 50 MB per file
const MAX_TEXT_SIZE = 2 * 1024 * 1024; // 2 MB text
const ROOM_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const generateCode = customAlphabet("ABCDEFGHJKLMNPQRSTUVWXYZ23456789", 6);

const roomListeners = new Map();
const metaCache = new Map();

if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

function roomDir(code) {
  return path.join(DATA_DIR, code.toUpperCase());
}

function metaPath(code) {
  return path.join(roomDir(code), "meta.json");
}

function filesDir(code) {
  return path.join(roomDir(code), "files");
}

function readMeta(code) {
  const upper = code.toUpperCase();
  const file = metaPath(upper);
  if (!fs.existsSync(file)) return null;
  try {
    const mtime = fs.statSync(file).mtimeMs;
    const cached = metaCache.get(upper);
    if (cached && cached.mtime === mtime) return cached.meta;
    const meta = JSON.parse(fs.readFileSync(file, "utf8"));
    metaCache.set(upper, { mtime, meta });
    return meta;
  } catch {
    return null;
  }
}

function writeMeta(code, meta) {
  const upper = code.toUpperCase();
  const dir = roomDir(upper);
  fs.mkdirSync(dir, { recursive: true });
  const file = metaPath(upper);
  fs.writeFileSync(file, JSON.stringify(meta));
  metaCache.set(upper, { mtime: fs.statSync(file).mtimeMs, meta });
}

function touchMeta(meta) {
  const now = Date.now();
  meta.updatedAt = now;
  meta.lastAccess = now;
  return meta;
}

function ensureRoom(code) {
  const upper = code.toUpperCase();
  let meta = readMeta(upper);
  if (!meta) return null;
  meta.lastAccess = Date.now();
  writeMeta(upper, meta);
  return upper;
}

function createRoom() {
  let code;
  do {
    code = generateCode();
  } while (fs.existsSync(roomDir(code)));

  const meta = {
    code,
    createdAt: Date.now(),
    lastAccess: Date.now(),
    updatedAt: Date.now(),
    text: "",
    textUpdatedAt: null,
    files: [],
  };
  writeMeta(code, meta);
  fs.mkdirSync(filesDir(code), { recursive: true });
  return code;
}

function notifyRoom(code, updatedAt) {
  const listeners = roomListeners.get(code);
  if (!listeners) return;
  const payload = JSON.stringify({ updatedAt: updatedAt || Date.now() });
  for (const res of listeners) {
    res.write(`data: ${payload}\n\n`);
  }
}

function cleanupExpiredRooms() {
  if (!fs.existsSync(DATA_DIR)) return;
  for (const entry of fs.readdirSync(DATA_DIR)) {
    const meta = readMeta(entry);
    if (!meta) continue;
    if (Date.now() - meta.lastAccess > ROOM_TTL_MS) {
      metaCache.delete(entry);
      fs.rmSync(roomDir(entry), { recursive: true, force: true });
    }
  }
}

setInterval(cleanupExpiredRooms, 60 * 60 * 1000);

const upload = multer({
  storage: multer.diskStorage({
    destination(req, _file, cb) {
      const code = ensureRoom(req.params.code);
      if (!code) return cb(new Error("Room not found"));
      const dir = filesDir(code);
      fs.mkdirSync(dir, { recursive: true });
      cb(null, dir);
    },
    filename(_req, file, cb) {
      const safe = file.originalname.replace(/[^\w.\-() ]/g, "_");
      cb(null, `${Date.now()}-${safe}`);
    },
  }),
  limits: { fileSize: MAX_FILE_SIZE },
});

app.use(compression());
app.use(express.json({ limit: "2mb" }));

app.get("/health", (_req, res) => {
  res.json({ ok: true });
});

app.post("/api/rooms", (_req, res) => {
  const code = createRoom();
  res.json({ code, url: `${reqBase(_req)}/?room=${code}` });
});

app.get("/api/rooms/:code", (req, res) => {
  const code = ensureRoom(req.params.code);
  if (!code) return res.status(404).json({ error: "Room not found or expired" });
  const meta = readMeta(code);
  res.json({
    code,
    createdAt: meta.createdAt,
    textUpdatedAt: meta.textUpdatedAt,
    fileCount: meta.files.length,
  });
});

app.get("/api/rooms/:code/status", (req, res) => {
  const code = ensureRoom(req.params.code);
  if (!code) return res.status(404).json({ error: "Room not found or expired" });
  const meta = readMeta(code);
  res.set("Cache-Control", "no-store");
  res.json({
    updatedAt: meta.updatedAt || meta.lastAccess,
    textUpdatedAt: meta.textUpdatedAt,
    fileCount: meta.files.length,
  });
});

app.get("/api/rooms/:code/content", (req, res) => {
  const code = ensureRoom(req.params.code);
  if (!code) return res.status(404).json({ error: "Room not found or expired" });
  const meta = readMeta(code);
  res.set("Cache-Control", "no-store");
  res.json({
    updatedAt: meta.updatedAt || meta.lastAccess,
    text: meta.text,
    textUpdatedAt: meta.textUpdatedAt,
    files: meta.files.map((f) => ({
      id: f.id,
      name: f.name,
      size: f.size,
      uploadedAt: f.uploadedAt,
    })),
  });
});

app.put("/api/rooms/:code/text", (req, res) => {
  const code = ensureRoom(req.params.code);
  if (!code) return res.status(404).json({ error: "Room not found or expired" });

  const text = typeof req.body.text === "string" ? req.body.text : "";
  if (Buffer.byteLength(text, "utf8") > MAX_TEXT_SIZE) {
    return res.status(413).json({ error: "Text too large (max 2 MB)" });
  }

  const meta = readMeta(code);
  meta.text = text;
  meta.textUpdatedAt = Date.now();
  touchMeta(meta);
  writeMeta(code, meta);
  notifyRoom(code, meta.updatedAt);
  res.json({ ok: true, textUpdatedAt: meta.textUpdatedAt, updatedAt: meta.updatedAt });
});

app.post("/api/rooms/:code/files", (req, res) => {
  const code = ensureRoom(req.params.code);
  if (!code) return res.status(404).json({ error: "Room not found or expired" });

  upload.array("files", 20)(req, res, (err) => {
    if (err) {
      const msg =
        err.code === "LIMIT_FILE_SIZE"
          ? "File too large (max 50 MB each)"
          : err.message || "Upload failed";
      return res.status(400).json({ error: msg });
    }

    if (!req.files || req.files.length === 0) {
      return res.status(400).json({ error: "No files uploaded" });
    }

    const meta = readMeta(code);
    for (const file of req.files) {
      meta.files.push({
        id: crypto.randomUUID(),
        name: file.originalname,
        storedAs: path.basename(file.path),
        size: file.size,
        uploadedAt: Date.now(),
      });
    }
    touchMeta(meta);
    writeMeta(code, meta);
    notifyRoom(code, meta.updatedAt);
    res.json({ ok: true, added: req.files.length, updatedAt: meta.updatedAt });
  });
});

app.get("/api/rooms/:code/files/:id", (req, res) => {
  const code = ensureRoom(req.params.code);
  if (!code) return res.status(404).json({ error: "Room not found or expired" });

  const meta = readMeta(code);
  const file = meta.files.find((f) => f.id === req.params.id);
  if (!file) return res.status(404).json({ error: "File not found" });

  const filePath = path.join(filesDir(code), file.storedAs);
  if (!fs.existsSync(filePath)) return res.status(404).json({ error: "File missing" });

  res.download(filePath, file.name);
});

app.get("/api/rooms/:code/zip", (req, res) => {
  const code = ensureRoom(req.params.code);
  if (!code) return res.status(404).json({ error: "Room not found or expired" });

  const meta = readMeta(code);
  if (meta.files.length === 0) {
    return res.status(404).json({ error: "No files to zip" });
  }

  res.setHeader("Content-Type", "application/zip");
  res.setHeader("Content-Disposition", `attachment; filename="${code}-files.zip"`);

  const archive = archiver("zip", { zlib: { level: 1 } });
  archive.on("error", (err) => {
    if (!res.headersSent) res.status(500).json({ error: err.message });
  });
  archive.pipe(res);

  for (const file of meta.files) {
    const filePath = path.join(filesDir(code), file.storedAs);
    if (fs.existsSync(filePath)) {
      archive.file(filePath, { name: file.name });
    }
  }
  archive.finalize();
});

app.delete("/api/rooms/:code", (req, res) => {
  const code = req.params.code.toUpperCase();
  if (!readMeta(code)) return res.status(404).json({ error: "Room not found" });
  metaCache.delete(code);
  fs.rmSync(roomDir(code), { recursive: true, force: true });
  notifyRoom(code);
  res.json({ ok: true });
});

app.get("/api/rooms/:code/events", (req, res) => {
  const code = ensureRoom(req.params.code);
  if (!code) return res.status(404).end();

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders();
  res.write(": connected\n\n");

  if (!roomListeners.has(code)) roomListeners.set(code, new Set());
  roomListeners.get(code).add(res);

  req.on("close", () => {
    const set = roomListeners.get(code);
    if (set) {
      set.delete(res);
      if (set.size === 0) roomListeners.delete(code);
    }
  });
});

function reqBase(req) {
  const proto = req.headers["x-forwarded-proto"] || req.protocol;
  const host = req.headers["x-forwarded-host"] || req.get("host");
  return `${proto}://${host}`;
}

app.get("/", (_req, res) => {
  res.type("html").send(HTML);
});

app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(500).json({ error: "Internal server error" });
});

app.listen(PORT, () => {
  console.log(`HappyPanda running on http://localhost:${PORT}`);
});

const HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>HappyPanda — Share code between laptops</title>
<style>
  *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
  :root {
    --bg: #0f1117;
    --surface: #1a1d27;
    --surface2: #242836;
    --border: #2e3344;
    --text: #e8eaef;
    --muted: #8b92a5;
    --accent: #5b8def;
    --accent-hover: #4a7de0;
    --green: #3dd68c;
    --orange: #f5a623;
    --red: #ef5350;
    --radius: 10px;
    --font: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    --mono: "SF Mono", "Fira Code", "Cascadia Code", Consolas, monospace;
  }
  body {
    font-family: var(--font);
    background: var(--bg);
    color: var(--text);
    min-height: 100vh;
    line-height: 1.5;
  }
  .wrap { max-width: 960px; margin: 0 auto; padding: 24px 16px 48px; }
  header { text-align: center; margin-bottom: 32px; }
  header h1 { font-size: 1.75rem; font-weight: 700; letter-spacing: -0.02em; }
  header h1 span { color: var(--accent); }
  header p { color: var(--muted); margin-top: 6px; font-size: 0.95rem; }

  .card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 24px;
    margin-bottom: 20px;
  }
  .card h2 {
    font-size: 1rem;
    font-weight: 600;
    margin-bottom: 16px;
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .badge {
    font-size: 0.7rem;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    padding: 2px 8px;
    border-radius: 4px;
    background: var(--surface2);
    color: var(--muted);
  }
  .badge.live { background: #1a3a2a; color: var(--green); }
  .badge.polling { background: #3a301a; color: var(--orange); }
  .badge.offline { background: #3a1a1a; color: var(--red); }

  .join-row { display: flex; gap: 10px; flex-wrap: wrap; }
  .join-row input {
    flex: 1;
    min-width: 160px;
    padding: 12px 16px;
    background: var(--surface2);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    color: var(--text);
    font-size: 1.1rem;
    font-family: var(--mono);
    letter-spacing: 0.15em;
    text-transform: uppercase;
    text-align: center;
  }
  .join-row input:focus { outline: 2px solid var(--accent); border-color: transparent; }

  .btn {
    padding: 12px 20px;
    border: none;
    border-radius: var(--radius);
    font-size: 0.9rem;
    font-weight: 600;
    cursor: pointer;
    transition: background 0.15s, opacity 0.15s;
    white-space: nowrap;
  }
  .btn:disabled { opacity: 0.45; cursor: not-allowed; }
  .btn-primary { background: var(--accent); color: #fff; }
  .btn-primary:hover:not(:disabled) { background: var(--accent-hover); }
  .btn-secondary { background: var(--surface2); color: var(--text); border: 1px solid var(--border); }
  .btn-secondary:hover:not(:disabled) { background: var(--border); }
  .btn-green { background: #1a5c3a; color: var(--green); border: 1px solid #2a7a4f; }
  .btn-green:hover:not(:disabled) { background: #226644; }
  .btn-danger { background: #3a1a1a; color: var(--red); border: 1px solid #5a2a2a; }
  .btn-danger:hover:not(:disabled) { background: #4a2222; }
  .btn-sm { padding: 8px 14px; font-size: 0.82rem; }
  a.btn { display: inline-block; text-decoration: none; line-height: 1.2; }

  .room-banner {
    display: none;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
    background: linear-gradient(135deg, #1a2744, #1a1d27);
    border: 1px solid #2a4070;
    border-radius: var(--radius);
    padding: 16px 20px;
    margin-bottom: 20px;
  }
  .room-banner.active { display: flex; }
  .room-code {
    font-family: var(--mono);
    font-size: 1.5rem;
    font-weight: 700;
    letter-spacing: 0.2em;
    color: var(--accent);
  }
  .room-actions { display: flex; gap: 8px; flex-wrap: wrap; }

  .steps {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: 12px;
    margin-bottom: 24px;
  }
  @media (max-width: 600px) { .steps { grid-template-columns: 1fr; } }
  .step {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 14px 16px;
    font-size: 0.85rem;
    color: var(--muted);
  }
  .step strong { color: var(--text); display: block; margin-bottom: 4px; }
  .step-num {
    display: inline-block;
    width: 22px; height: 22px;
    background: var(--accent);
    color: #fff;
    border-radius: 50%;
    text-align: center;
    line-height: 22px;
    font-size: 0.75rem;
    font-weight: 700;
    margin-right: 6px;
  }

  .workspace { display: none; }
  .workspace.active { display: block; }

  textarea {
    width: 100%;
    min-height: 220px;
    padding: 14px;
    background: var(--surface2);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    color: var(--text);
    font-family: var(--mono);
    font-size: 0.85rem;
    line-height: 1.6;
    resize: vertical;
  }
  textarea:focus { outline: 2px solid var(--accent); border-color: transparent; }
  textarea.readonly { opacity: 0.92; }

  .toolbar {
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
    margin-top: 12px;
    align-items: center;
  }
  .toolbar .hint { color: var(--muted); font-size: 0.82rem; margin-left: auto; }

  .dropzone {
    border: 2px dashed var(--border);
    border-radius: var(--radius);
    padding: 32px 20px;
    text-align: center;
    cursor: pointer;
    transition: border-color 0.15s, background 0.15s;
    color: var(--muted);
    font-size: 0.9rem;
  }
  .dropzone:hover, .dropzone.dragover {
    border-color: var(--accent);
    background: rgba(91, 141, 239, 0.06);
    color: var(--text);
  }
  .dropzone strong { color: var(--accent); }
  .dropzone input { display: none; }

  .file-list { margin-top: 16px; }
  .file-item {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 10px 14px;
    background: var(--surface2);
    border: 1px solid var(--border);
    border-radius: 8px;
    margin-bottom: 8px;
    font-size: 0.88rem;
  }
  .file-item .name { flex: 1; font-family: var(--mono); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .file-item .size { color: var(--muted); font-size: 0.8rem; white-space: nowrap; }
  .empty { color: var(--muted); font-size: 0.88rem; text-align: center; padding: 16px; }

  .toast {
    position: fixed;
    bottom: 24px;
    left: 50%;
    transform: translateX(-50%) translateY(80px);
    background: var(--surface2);
    border: 1px solid var(--border);
    color: var(--text);
    padding: 12px 24px;
    border-radius: var(--radius);
    font-size: 0.88rem;
    font-weight: 500;
    opacity: 0;
    transition: transform 0.25s, opacity 0.25s;
    z-index: 100;
    pointer-events: none;
  }
  .toast.show { transform: translateX(-50%) translateY(0); opacity: 1; }
  .toast.ok { border-color: #2a7a4f; color: var(--green); }

  .status-dot {
    width: 8px; height: 8px;
    border-radius: 50%;
    background: var(--muted);
    display: inline-block;
  }
  .status-dot.on { background: var(--green); box-shadow: 0 0 6px var(--green); }

  .hidden { display: none !important; }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <h1>Happy<span>Panda</span></h1>
    <p>Share code, text, and files between your personal &amp; office laptop</p>
  </header>

  <div class="steps">
    <div class="step"><span class="step-num">1</span><strong>Create or join a room</strong>Use the same 6-letter code on both laptops</div>
    <div class="step"><span class="step-num">2</span><strong>Personal laptop</strong>Paste code or upload files / zip</div>
    <div class="step"><span class="step-num">3</span><strong>Office laptop</strong>Copy text or download files — works on strict networks too</div>
  </div>

  <div id="joinSection" class="card">
    <h2>Connect to a room</h2>
    <div class="join-row">
      <input id="codeInput" maxlength="6" placeholder="ABC123" autocomplete="off" spellcheck="false">
      <button class="btn btn-primary" id="joinBtn">Join Room</button>
      <button class="btn btn-secondary" id="createBtn">Create New Room</button>
    </div>
  </div>

  <div id="roomBanner" class="room-banner">
    <div>
      <div style="font-size:0.8rem;color:var(--muted);margin-bottom:4px">Connected — share this code on both laptops</div>
      <div class="room-code" id="roomCodeDisplay"></div>
    </div>
    <div class="room-actions">
      <button class="btn btn-secondary btn-sm" id="copyCodeBtn">Copy Code</button>
      <button class="btn btn-secondary btn-sm" id="copyUrlBtn">Copy Link</button>
      <button class="btn btn-danger btn-sm" id="leaveBtn">Leave</button>
    </div>
  </div>

  <div id="workspace" class="workspace">
    <div class="card">
      <h2>Text / Code <span class="badge" id="textBadge">paste here</span></h2>
      <textarea id="textArea" placeholder="Paste your code or text here on your personal laptop...&#10;&#10;It will appear automatically on your office laptop."></textarea>
      <div class="toolbar">
        <button class="btn btn-primary btn-sm" id="saveTextBtn">Save Text</button>
        <button class="btn btn-green btn-sm" id="copyTextBtn">Copy Text</button>
        <button class="btn btn-secondary btn-sm" id="selectTextBtn">Select All</button>
        <button class="btn btn-secondary btn-sm" id="clearTextBtn">Clear</button>
        <button class="btn btn-secondary btn-sm" id="refreshBtn">Refresh</button>
        <span class="hint" id="textHint"></span>
      </div>
    </div>

    <div class="card">
      <h2>Files <span class="badge live" id="syncBadge"><span class="status-dot on" id="liveDot"></span> <span id="syncLabel">connecting</span></span></h2>
      <div class="dropzone" id="dropzone">
        <input type="file" id="fileInput" multiple>
        <div><strong>Click to upload</strong> or drag &amp; drop files here</div>
        <div style="margin-top:6px;font-size:0.82rem">Supports individual files or .zip — max 50 MB each</div>
      </div>
      <div class="toolbar" style="margin-top:12px">
        <button class="btn btn-secondary btn-sm" id="downloadZipBtn" disabled>Download All as ZIP</button>
        <span class="hint" id="fileHint"></span>
      </div>
      <div class="file-list" id="fileList"><div class="empty">No files yet</div></div>
    </div>
  </div>
</div>

<div class="toast" id="toast"></div>

<script>
(function () {
  var room = null;
  var eventSource = null;
  var pollTimer = null;
  var textDirty = false;
  var saveTimer = null;
  var lastUpdatedAt = 0;
  var lastFilesJson = "";
  var sseFailed = false;
  var POLL_MS = 2500;

  var $ = function (id) { return document.getElementById(id); };

  function toast(msg, ok) {
    var el = $("toast");
    el.textContent = msg;
    el.className = "toast show" + (ok ? " ok" : "");
    clearTimeout(el._t);
    el._t = setTimeout(function () { el.classList.remove("show"); }, 2800);
  }

  function copyToClipboard(text, emptyMsg) {
    if (!text) return toast(emptyMsg || "Nothing to copy");
    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(text).then(
        function () { toast("Copied", true); },
        function () { fallbackCopy(text); }
      );
      return;
    }
    fallbackCopy(text);
  }

  function fallbackCopy(text) {
    var ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.top = "0";
    ta.style.left = "-9999px";
    document.body.appendChild(ta);
    ta.select();
    var ok = false;
    try { ok = document.execCommand("copy"); } catch (_) {}
    document.body.removeChild(ta);
    if (ok) toast("Copied", true);
    else {
      $("textArea").focus();
      $("textArea").select();
      toast("Selected — press Ctrl+C (or Cmd+C) to copy");
    }
  }

  function setSyncMode(mode) {
    var badge = $("syncBadge");
    var dot = $("liveDot");
    var label = $("syncLabel");
    badge.className = "badge " + mode;
    if (mode === "live") {
      dot.classList.add("on");
      label.textContent = "live sync";
    } else if (mode === "polling") {
      dot.classList.add("on");
      label.textContent = "polling (office-safe)";
    } else {
      dot.classList.remove("on");
      label.textContent = "offline — click Refresh";
    }
  }

  function fmtSize(bytes) {
    if (bytes < 1024) return bytes + " B";
    if (bytes < 1048576) return (bytes / 1024).toFixed(1) + " KB";
    return (bytes / 1048576).toFixed(1) + " MB";
  }

  function fmtTime(ts) {
    if (!ts) return "";
    return new Date(ts).toLocaleString();
  }

  function api(path, opts) {
    return fetch(path, opts).then(function (res) {
      var ct = res.headers.get("content-type") || "";
      var data = ct.indexOf("json") !== -1 ? res.json() : Promise.resolve(null);
      return data.then(function (json) {
        if (!res.ok) throw new Error((json && json.error) || "Request failed");
        return json;
      });
    });
  }

  function stopSync() {
    if (eventSource) { eventSource.close(); eventSource = null; }
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  }

  function setRoom(code) {
    room = code.toUpperCase();
    history.replaceState(null, "", "?room=" + room);
    $("joinSection").classList.add("hidden");
    $("roomBanner").classList.add("active");
    $("workspace").classList.add("active");
    $("roomCodeDisplay").textContent = room;
    lastUpdatedAt = 0;
    lastFilesJson = "";
    sseFailed = false;
    startSync();
    refreshContent(true);
  }

  function leaveRoom() {
    stopSync();
    room = null;
    textDirty = false;
    lastUpdatedAt = 0;
    lastFilesJson = "";
    history.replaceState(null, "", "/");
    $("joinSection").classList.remove("hidden");
    $("roomBanner").classList.remove("active");
    $("workspace").classList.remove("active");
    $("textArea").value = "";
    $("fileList").innerHTML = '<div class="empty">No files yet</div>';
    $("downloadZipBtn").disabled = true;
    $("textHint").textContent = "";
    $("fileHint").textContent = "";
    setSyncMode("offline");
  }

  function startPolling() {
    if (pollTimer) return;
    setSyncMode("polling");
    pollTimer = setInterval(checkForUpdates, POLL_MS);
  }

  function startSync() {
    stopSync();
    setSyncMode("live");

    if (typeof EventSource === "undefined") {
      sseFailed = true;
      startPolling();
      return;
    }

    try {
      eventSource = new EventSource("/api/rooms/" + room + "/events");
    } catch (_) {
      sseFailed = true;
      startPolling();
      return;
    }

    eventSource.onopen = function () {
      setSyncMode("live");
      sseFailed = false;
    };

    eventSource.onmessage = function (ev) {
      var updatedAt = 0;
      try {
        updatedAt = JSON.parse(ev.data).updatedAt || 0;
      } catch (_) {}
      if (updatedAt && updatedAt !== lastUpdatedAt) {
        refreshContent(false);
      } else if (!updatedAt) {
        checkForUpdates();
      }
    };

    eventSource.onerror = function () {
      if (eventSource) { eventSource.close(); eventSource = null; }
      if (!sseFailed) {
        sseFailed = true;
        toast("Live sync blocked — using polling (works on office networks)");
      }
      setSyncMode("polling");
      startPolling();
    };

    setTimeout(function () {
      if (!sseFailed && eventSource && eventSource.readyState !== 1) {
        eventSource.close();
        eventSource = null;
        sseFailed = true;
        startPolling();
      }
    }, 4000);
  }

  function checkForUpdates() {
    if (!room) return;
    api("/api/rooms/" + room + "/status").then(function (data) {
      if (data.updatedAt !== lastUpdatedAt) refreshContent(false);
      else if (pollTimer) setSyncMode("polling");
    }).catch(function () {
      setSyncMode("offline");
    });
  }

  function refreshContent(force) {
    if (!room) return;
    api("/api/rooms/" + room + "/content").then(function (data) {
      lastUpdatedAt = data.updatedAt || 0;
      if (!textDirty || force) {
        $("textArea").value = data.text || "";
        $("textHint").textContent = data.textUpdatedAt ? "Updated: " + fmtTime(data.textUpdatedAt) : "";
        if (force) textDirty = false;
      }
      renderFiles(data.files);
      if (!pollTimer && !sseFailed) setSyncMode("live");
      else if (pollTimer) setSyncMode("polling");
    }).catch(function (e) {
      setSyncMode("offline");
      toast(e.message);
    });
  }

  function renderFiles(files) {
    var json = JSON.stringify(files);
    if (json === lastFilesJson) return;
    lastFilesJson = json;

    var list = $("fileList");
    $("downloadZipBtn").disabled = !files.length;
    $("fileHint").textContent = files.length ? files.length + " file(s)" : "";
    if (!files.length) {
      list.innerHTML = '<div class="empty">No files yet</div>';
      return;
    }
    list.innerHTML = files.map(function (f) {
      var href = "/api/rooms/" + room + "/files/" + f.id;
      return '<div class="file-item">' +
        '<span class="name">' + esc(f.name) + '</span>' +
        '<span class="size">' + fmtSize(f.size) + '</span>' +
        '<a class="btn btn-green btn-sm" href="' + href + '" download="' + escAttr(f.name) + '">Download</a>' +
      '</div>';
    }).join("");
  }

  function esc(s) {
    var d = document.createElement("div");
    d.textContent = s;
    return d.innerHTML;
  }

  function escAttr(s) {
    return String(s).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
  }

  function saveText(silent) {
    if (!room) return Promise.resolve();
    return api("/api/rooms/" + room + "/text", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: $("textArea").value }),
    }).then(function (data) {
      textDirty = false;
      lastUpdatedAt = data.updatedAt || lastUpdatedAt;
      $("textHint").textContent = "Saved: " + fmtTime(data.textUpdatedAt);
      if (!silent) toast("Text saved", true);
    }).catch(function (e) {
      toast(e.message);
    });
  }

  function uploadFiles(fileList) {
    if (!room || !fileList.length) return;
    var fd = new FormData();
    for (var i = 0; i < fileList.length; i++) fd.append("files", fileList[i]);
    fetch("/api/rooms/" + room + "/files", { method: "POST", body: fd })
      .then(function (res) {
        return res.json().then(function (data) {
          if (!res.ok) throw new Error(data.error || "Upload failed");
          return data;
        });
      })
      .then(function (data) {
        toast(data.added + " file(s) uploaded", true);
        lastUpdatedAt = 0;
        refreshContent(false);
      })
      .catch(function (e) { toast(e.message); });
  }

  $("createBtn").onclick = function () {
    api("/api/rooms", { method: "POST" }).then(function (data) {
      setRoom(data.code);
      toast("Room created: " + data.code, true);
    }).catch(function (e) { toast(e.message); });
  };

  $("joinBtn").onclick = function () {
    var code = $("codeInput").value.trim().toUpperCase();
    if (code.length !== 6) return toast("Enter a 6-character room code");
    api("/api/rooms/" + code).then(function () {
      setRoom(code);
      toast("Joined room " + code, true);
    }).catch(function (e) { toast(e.message); });
  };

  $("codeInput").onkeydown = function (e) {
    if (e.key === "Enter") $("joinBtn").click();
  };

  $("copyCodeBtn").onclick = function () {
    copyToClipboard(room, "No room code");
  };

  $("copyUrlBtn").onclick = function () {
    copyToClipboard(location.href, "No link");
  };

  $("leaveBtn").onclick = leaveRoom;
  $("saveTextBtn").onclick = function () { saveText(false); };
  $("refreshBtn").onclick = function () { refreshContent(true); toast("Refreshed", true); };

  $("copyTextBtn").onclick = function () {
    copyToClipboard($("textArea").value, "Nothing to copy");
  };

  $("selectTextBtn").onclick = function () {
    $("textArea").focus();
    $("textArea").select();
    toast("All text selected — press Ctrl+C to copy", true);
  };

  $("clearTextBtn").onclick = function () {
    $("textArea").value = "";
    textDirty = true;
  };

  $("downloadZipBtn").onclick = function () {
    var a = document.createElement("a");
    a.href = "/api/rooms/" + room + "/zip";
    a.download = room + "-files.zip";
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  };

  $("textArea").oninput = function () {
    textDirty = true;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(function () { saveText(true); }, 2000);
  };

  document.addEventListener("visibilitychange", function () {
    if (!document.hidden && room) checkForUpdates();
  });

  var dz = $("dropzone");
  var fi = $("fileInput");
  dz.onclick = function () { fi.click(); };
  fi.onchange = function () { uploadFiles(fi.files); fi.value = ""; };
  dz.ondragover = function (e) { e.preventDefault(); dz.classList.add("dragover"); };
  dz.ondragleave = function () { dz.classList.remove("dragover"); };
  dz.ondrop = function (e) {
    e.preventDefault();
    dz.classList.remove("dragover");
    uploadFiles(e.dataTransfer.files);
  };

  var params = new URLSearchParams(location.search);
  var fromUrl = params.get("room");
  if (fromUrl && fromUrl.length === 6) {
    $("codeInput").value = fromUrl.toUpperCase();
    $("joinBtn").click();
  }
})();
</script>
</body>
</html>`;
