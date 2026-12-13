/*
 * File Hub: a static file manager that keeps files in a private GitHub repository.
 *
 * Everything runs in the browser. The only network calls go to api.github.com,
 * authenticated with a fine-grained token the user pastes in (kept in local/session storage).
 *
 * Storage layout in the repository:   files/<your folders and files>
 * Empty folders are kept alive with a hidden ".keep" file (git cannot store empty folders).
 * Files over 24 MB are split: files/<path>.fhbig (marker) + chunks/<marker sha>/00001, 00002, …
 * Writes use the Git Data API (blobs -> tree -> commit -> move branch), so a whole
 * folder upload, delete or move lands as a single commit.
 */
'use strict';

(() => {
  const API = 'https://api.github.com';
  const ROOT = 'files/';
  const KEEP = '.keep';
  // GitHub refuses single git objects over 100 MB, so bigger files are stored as 24 MB pieces
  // under chunks/<marker sha>/ plus a small marker file "<name>.fhbig" where the file appears.
  const CHUNK_BYTES = 24 * 1024 * 1024;
  const MAX_FILE_BYTES = 2 * 1024 * 1024 * 1024; // downloads are reassembled in memory
  const BIG_EXT = '.fhbig';
  const PARTS_ROOT = 'chunks/';
  // The website can hold the connection details locked with a password (AES-GCM, key from PBKDF2),
  // so a new device only needs the password, or a link that carries it after "#unlock=".
  const LOCK_FILE = 'hub-config.json';
  const LOCK_ITERATIONS = 600_000;
  const MIN_PASSWORD = 10;
  const CFG_KEY = 'filehub.config';
  const UPLOAD_CONCURRENCY = 3;
  const COMMIT_BATCH = 300; // files per commit, keeps tree requests a sane size

  // ---------------------------------------------------------------- helpers

  const $ = (sel) => document.querySelector(sel);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function el(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (v == null || v === false) continue;
      if (k === 'class') node.className = v;
      else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
      else if (k in node) node[k] = v;
      else node.setAttribute(k, v);
    }
    for (const c of children) if (c != null) node.append(c);
    return node;
  }

  function formatBytes(n) {
    if (n == null) return '';
    if (n < 1024) return `${n} B`;
    const units = ['KB', 'MB', 'GB', 'TB'];
    let i = -1;
    do { n /= 1024; i++; } while (n >= 1024 && i < units.length - 1);
    return `${n < 10 ? n.toFixed(1) : Math.round(n)} ${units[i]}`;
  }

  const baseName = (p) => p.replace(/\/$/, '').split('/').pop();
  const parentOf = (p) => { const s = p.replace(/\/$/, ''); const i = s.lastIndexOf('/'); return i < 0 ? '' : s.slice(0, i + 1); };

  /** Normalises a user-typed path and rejects anything git or GitHub would refuse. */
  function cleanPath(input) {
    const parts = String(input).split('/').map((s) => s.trim()).filter(Boolean);
    if (!parts.length) throw new Error('Please enter a name.');
    for (const p of parts) {
      if (p === '.' || p === '..') throw new Error('"." and ".." are not allowed in names.');
      if (p.toLowerCase() === '.git') throw new Error('".git" is not allowed as a name.');
      if (/[\u0000-\u001f\\]/.test(p)) throw new Error('Names cannot contain control characters or backslashes.');
    }
    return parts.join('/');
  }

  const EXT_TYPES = {
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
    svg: 'image/svg+xml', bmp: 'image/bmp', ico: 'image/x-icon', avif: 'image/avif', heic: 'image/heic',
    mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', m4v: 'video/mp4',
    mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4', flac: 'audio/flac', aac: 'audio/aac',
    pdf: 'application/pdf',
    txt: 'text/plain', md: 'text/plain', csv: 'text/plain', tsv: 'text/plain', log: 'text/plain', json: 'text/plain',
    xml: 'text/plain', yml: 'text/plain', yaml: 'text/plain', ini: 'text/plain', toml: 'text/plain', conf: 'text/plain',
    js: 'text/plain', ts: 'text/plain', py: 'text/plain', java: 'text/plain', c: 'text/plain', cpp: 'text/plain',
    h: 'text/plain', cs: 'text/plain', go: 'text/plain', rs: 'text/plain', rb: 'text/plain', php: 'text/plain',
    sh: 'text/plain', ps1: 'text/plain', bat: 'text/plain', sql: 'text/plain', css: 'text/plain', html: 'text/plain',
    htm: 'text/plain', srt: 'text/plain', vtt: 'text/plain',
  };
  const extOf = (name) => { const m = /\.([^.\/]+)$/.exec(name); return m ? m[1].toLowerCase() : ''; };
  const typeOf = (name) => EXT_TYPES[extOf(name)] || 'application/octet-stream';

  function iconFor(name) {
    const t = typeOf(name);
    const ext = extOf(name);
    if (t.startsWith('image/')) return '🖼️';
    if (t.startsWith('video/')) return '🎬';
    if (t.startsWith('audio/')) return '🎵';
    if (t === 'application/pdf') return '📕';
    if (['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz'].includes(ext)) return '🗜️';
    if (['doc', 'docx', 'odt', 'rtf'].includes(ext)) return '📘';
    if (['xls', 'xlsx', 'ods', 'csv', 'tsv'].includes(ext)) return '📊';
    if (['ppt', 'pptx', 'odp', 'key'].includes(ext)) return '📙';
    if (t === 'text/plain') return '📝';
    return '📄';
  }

  function readAsBase64(file) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => { const s = r.result; resolve(s.slice(s.indexOf(',') + 1)); };
      r.onerror = () => reject(r.error || new Error('Could not read the file.'));
      r.readAsDataURL(file);
    });
  }

  function saveBlob(blob, name) {
    const url = URL.createObjectURL(blob);
    const a = el('a', { href: url, download: name });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }

  // ------------------------------------------------------------- zip writer
  // Minimal "stored" (uncompressed) zip so folders can be downloaded without any library.

  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c >>> 0;
    }
    return t;
  })();

  function crc32(bytes) {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }

  function makeZip(entries /* [{name, bytes: Uint8Array}] */) {
    const enc = new TextEncoder();
    const now = new Date();
    const time = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
    const date = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
    const chunks = [];
    const central = [];
    let offset = 0;

    for (const { name, bytes } of entries) {
      const nameBytes = enc.encode(name);
      const crc = crc32(bytes);
      const local = new DataView(new ArrayBuffer(30));
      local.setUint32(0, 0x04034b50, true);
      local.setUint16(4, 20, true);
      local.setUint16(6, 0x0800, true); // UTF-8 names
      local.setUint16(8, 0, true);      // stored
      local.setUint16(10, time, true);
      local.setUint16(12, date, true);
      local.setUint32(14, crc, true);
      local.setUint32(18, bytes.length, true);
      local.setUint32(22, bytes.length, true);
      local.setUint16(26, nameBytes.length, true);
      local.setUint16(28, 0, true);
      chunks.push(local.buffer, nameBytes, bytes);

      const cen = new DataView(new ArrayBuffer(46));
      cen.setUint32(0, 0x02014b50, true);
      cen.setUint16(4, 20, true);
      cen.setUint16(6, 20, true);
      cen.setUint16(8, 0x0800, true);
      cen.setUint16(10, 0, true);
      cen.setUint16(12, time, true);
      cen.setUint16(14, date, true);
      cen.setUint32(16, crc, true);
      cen.setUint32(20, bytes.length, true);
      cen.setUint32(24, bytes.length, true);
      cen.setUint16(28, nameBytes.length, true);
      cen.setUint32(42, offset, true);
      central.push(cen.buffer, nameBytes);

      offset += 30 + nameBytes.length + bytes.length;
    }

    const centralSize = central.reduce((s, b) => s + b.byteLength, 0);
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true);
    end.setUint16(8, entries.length, true);
    end.setUint16(10, entries.length, true);
    end.setUint32(12, centralSize, true);
    end.setUint32(16, offset, true);
    return new Blob([...chunks, ...central, end.buffer], { type: 'application/zip' });
  }

  // ------------------------------------------------- password lock (crypto)

  const toB64 = (buf) => { let s = ''; for (const b of new Uint8Array(buf)) s += String.fromCharCode(b); return btoa(s); };
  const fromB64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

  async function deriveKey(password, salt, iterations) {
    const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey']);
    return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, base,
      { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  }

  async function lockConfig(cfg, password) {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const key = await deriveKey(password, salt, LOCK_ITERATIONS);
    const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(JSON.stringify(cfg)));
    return { fileHub: 1, kdf: 'PBKDF2-SHA256', cipher: 'AES-256-GCM', iterations: LOCK_ITERATIONS, salt: toB64(salt), iv: toB64(iv), data: toB64(data) };
  }

  async function unlockConfig(locked, password) {
    const key = await deriveKey(password, fromB64(locked.salt), locked.iterations);
    let plain;
    try {
      plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64(locked.iv) }, key, fromB64(locked.data));
    } catch {
      throw new Error('Wrong password.');
    }
    return JSON.parse(new TextDecoder().decode(plain));
  }

  /** The locked connection published with the website, or null if there is none. */
  async function fetchLocked() {
    try {
      const res = await fetch(LOCK_FILE, { cache: 'no-store' });
      if (!res.ok) return null;
      const j = await res.json();
      return j && j.fileHub === 1 && j.data ? j : null;
    } catch {
      return null;
    }
  }

  /** "owner/repo" of the GitHub Pages site we are running on, when that can be worked out. */
  function siteRepo() {
    const m = /^([^.]+)\.github\.io$/i.exec(location.hostname);
    if (!m) return '';
    const first = location.pathname.split('/').filter(Boolean)[0];
    return `${m[1]}/${first && !first.includes('.') ? first : `${m[1]}.github.io`}`;
  }

  /** Password carried by a link like ".../#unlock=secret"; removed from the address bar once read. */
  function takeUnlockFromHash() {
    const m = /^#unlock=(.+)$/.exec(location.hash);
    if (!m) return null;
    history.replaceState(null, '', `${location.pathname}${location.search}#/`);
    try { return decodeURIComponent(m[1]); } catch { return m[1]; }
  }

  // ------------------------------------------------------- config storage

  const config = {
    load() {
      for (const s of [localStorage, sessionStorage]) {
        const v = s.getItem(CFG_KEY);
        if (v) { try { return { ...JSON.parse(v), remember: s === localStorage }; } catch { /* ignore */ } }
      }
      return null;
    },
    save({ token, repo, branch }, remember) {
      this.clear();
      (remember ? localStorage : sessionStorage).setItem(CFG_KEY, JSON.stringify({ token, repo, branch }));
    },
    clear() {
      localStorage.removeItem(CFG_KEY);
      sessionStorage.removeItem(CFG_KEY);
    },
  };

  // ------------------------------------------------- GitHub storage backend

  class ApiError extends Error {
    constructor(message, status) { super(message); this.status = status; }
  }

  function friendlyError(status, apiMessage) {
    switch (status) {
      case 401: return 'GitHub rejected the token. It may be mistyped, expired or deleted.';
      case 403: return `The token is not allowed to do this. It needs "Contents: Read and write" on the storage repository.${apiMessage ? ` (${apiMessage})` : ''}`;
      case 404: return 'Repository not found. Check the owner/name, and that the token was given access to this repository.';
      case 413: return 'That file is too large for GitHub.';
      default: return apiMessage || `GitHub returned an error (${status}).`;
    }
  }

  /** How long to wait before retrying, or null if the response is not a rate-limit response. */
  function throttleDelay(status, getHeader, bodyText) {
    if (status !== 403 && status !== 429) return null;
    const retryAfter = Number(getHeader('retry-after'));
    if (retryAfter > 0) return retryAfter * 1000;
    if (getHeader('x-ratelimit-remaining') === '0') {
      const wait = Number(getHeader('x-ratelimit-reset')) * 1000 - Date.now();
      return wait > 0 && wait < 180_000 ? wait + 1000 : null;
    }
    if (/secondary rate limit|abuse/i.test(bodyText || '')) return 60_000;
    return status === 429 ? 30_000 : null;
  }

  class GitHubStorage {
    constructor({ token, repo, branch }) {
      this.token = String(token || '').trim();
      const parts = String(repo || '').trim()
        .replace(/^https?:\/\/github\.com\//i, '')
        .replace(/\.git$/i, '')
        .split('/').filter(Boolean);
      if (parts.length !== 2) throw new Error('Repository must look like owner/name, e.g. jane/my-files.');
      if (!this.token) throw new Error('Please paste your access token.');
      this.repo = parts.join('/');
      this.base = `${API}/repos/${encodeURIComponent(parts[0])}/${encodeURIComponent(parts[1])}`;
      this.branch = String(branch || '').trim();
      this.head = null;       // last commit sha we know the branch points at
      this.onThrottle = null; // (ms) => void, so the UI can say "waiting"
    }

    headers(accept = 'application/vnd.github+json') {
      return {
        Authorization: `Bearer ${this.token}`,
        Accept: accept,
        'X-GitHub-Api-Version': '2022-11-28',
      };
    }

    async request(method, path, body, { accept, raw = false } = {}) {
      for (let attempt = 0; ; attempt++) {
        let res;
        try {
          res = await fetch(this.base + path, {
            method,
            headers: { ...this.headers(accept), ...(body ? { 'Content-Type': 'application/json' } : {}) },
            body: body ? JSON.stringify(body) : undefined,
            cache: 'no-store',
          });
        } catch {
          if (attempt < 3) { await sleep(1000 * 2 ** attempt); continue; }
          throw new ApiError('Could not reach GitHub. Check your internet connection.', 0);
        }
        if (res.ok) return raw ? res : res.status === 204 ? null : res.json();

        const text = await res.text();
        const wait = throttleDelay(res.status, (h) => res.headers.get(h), text);
        if (wait != null && attempt < 4) { this.onThrottle?.(wait); await sleep(wait); continue; }
        if (res.status >= 500 && attempt < 3) { await sleep(1000 * 2 ** attempt); continue; }
        let msg;
        try { msg = JSON.parse(text).message; } catch { /* not json */ }
        throw new ApiError(friendlyError(res.status, msg), res.status);
      }
    }

    /** Checks the token and repository, and creates a first commit if the repository is empty. */
    async connect() {
      const info = await this.request('GET', '');
      this.isPrivate = info.private;
      this.sizeKB = info.size;
      this.defaultBranch = info.default_branch;
      if (!this.branch) this.branch = info.default_branch || 'main';
      if (info.permissions && info.permissions.push === false) {
        throw new ApiError('This token can read the repository but not write to it. Give it "Contents: Read and write".', 403);
      }
      await this.getHead();
      return info;
    }

    async getHead() {
      try {
        const ref = await this.request('GET', `/git/ref/heads/${encodeURIComponent(this.branch)}`);
        this.head = ref.object.sha;
        return this.head;
      } catch (e) {
        // 409 = completely empty repository (no commits yet): make one so the Git Data API works.
        if (e.status === 409 && !this._initialised) {
          this._initialised = true;
          await this.request('PUT', '/contents/README.md', {
            message: 'Set up File Hub storage',
            content: btoa('# File Hub storage\n\nFiles uploaded with File Hub live in the `files/` folder.\n'),
            ...(this.branch && this.branch !== this.defaultBranch ? { branch: this.branch } : {}),
          });
          return this.getHead();
        }
        if (e.status === 404) throw new ApiError(`Branch "${this.branch}" does not exist in ${this.repo}.`, 404);
        throw e;
      }
    }

    /** Returns every stored file as {path, sha, size}, paths relative to files/. */
    async list() {
      const head = await this.getHead();
      const commit = await this.request('GET', `/git/commits/${head}`);
      const tree = await this.request('GET', `/git/trees/${commit.tree.sha}?recursive=1`);
      this.truncated = !!tree.truncated;
      const parts = new Map(); // marker sha -> [{path, sha, size}]
      for (const t of tree.tree) {
        if (t.type !== 'blob' || !t.path.startsWith(PARTS_ROOT)) continue;
        const rest = t.path.slice(PARTS_ROOT.length);
        const key = rest.slice(0, rest.indexOf('/'));
        if (!parts.has(key)) parts.set(key, []);
        parts.get(key).push({ path: t.path, sha: t.sha, size: t.size });
      }
      const files = [];
      for (const t of tree.tree) {
        if (t.type !== 'blob' || !t.path.startsWith(ROOT)) continue;
        const path = t.path.slice(ROOT.length);
        if (path.endsWith(BIG_EXT)) {
          const ps = (parts.get(t.sha) || []).sort((a, b) => (a.path < b.path ? -1 : 1));
          files.push({ path: path.slice(0, -BIG_EXT.length), sha: t.sha, size: ps.reduce((n, p) => n + p.size, 0), big: true, parts: ps });
        } else {
          files.push({ path, sha: t.sha, size: t.size });
        }
      }
      return files;
    }

    async refreshSize() {
      try { this.sizeKB = (await this.request('GET', '')).size; } catch { /* not important */ }
      return this.sizeKB;
    }

    /** Uploads raw bytes as a git blob, reporting upload progress (0..1). Returns the blob sha. */
    async createBlob(file, onProgress) {
      const content = await readAsBase64(file);
      const body = JSON.stringify({ content, encoding: 'base64' });
      for (let attempt = 0; ; attempt++) {
        try {
          return await new Promise((resolve, reject) => {
            const xhr = new XMLHttpRequest();
            xhr.open('POST', `${this.base}/git/blobs`);
            for (const [k, v] of Object.entries(this.headers())) xhr.setRequestHeader(k, v);
            xhr.setRequestHeader('Content-Type', 'application/json');
            xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress?.(e.loaded / e.total); };
            xhr.onload = () => {
              if (xhr.status >= 200 && xhr.status < 300) { onProgress?.(1); resolve(JSON.parse(xhr.responseText).sha); return; }
              const err = new ApiError('', xhr.status);
              err.wait = throttleDelay(xhr.status, (h) => xhr.getResponseHeader(h), xhr.responseText);
              let msg;
              try { msg = JSON.parse(xhr.responseText).message; } catch { /* ignore */ }
              err.message = friendlyError(xhr.status, msg);
              reject(err);
            };
            xhr.onerror = () => reject(new ApiError('Could not reach GitHub. Check your internet connection.', 0));
            xhr.send(body);
          });
        } catch (e) {
          if (e.wait != null && attempt < 4) { this.onThrottle?.(e.wait); await sleep(e.wait); continue; }
          if ((e.status === 0 || e.status >= 500) && attempt < 3) { await sleep(1500 * 2 ** attempt); continue; }
          throw e;
        }
      }
    }

    /**
     * Applies changes in one commit. changes: [{path, sha}] with full repository paths;
     * sha null deletes the path.
     * Retries if someone else (another device) moved the branch in the meantime.
     */
    async commit(changes, message) {
      for (let attempt = 0; ; attempt++) {
        const parent = this.head || (await this.getHead());
        const parentCommit = await this.request('GET', `/git/commits/${parent}`);
        const tree = await this.request('POST', '/git/trees', {
          base_tree: parentCommit.tree.sha,
          tree: changes.map((c) => ({ path: c.path, mode: '100644', type: 'blob', sha: c.sha })),
        });
        const commit = await this.request('POST', '/git/commits', { message, tree: tree.sha, parents: [parent] });
        try {
          await this.request('PATCH', `/git/refs/heads/${encodeURIComponent(this.branch)}`, { sha: commit.sha });
          this.head = commit.sha;
          return commit.sha;
        } catch (e) {
          if (e.status !== 422 || attempt >= 3) throw e;
          this.head = null; // branch moved under us: rebuild on top of the new head
          await this.getHead();
        }
      }
    }

    async download(sha) {
      const res = await this.request('GET', `/git/blobs/${sha}`, null, { accept: 'application/vnd.github.raw+json', raw: true });
      return res.blob();
    }

    /** Downloads a listed file, reassembling it from its pieces if it was stored in parts. */
    async downloadEntry(f, onProgress) {
      if (!f.big) { const b = await this.download(f.sha); onProgress?.(1); return b; }
      let manifest;
      try { manifest = JSON.parse(await (await this.download(f.sha)).text()); } catch { manifest = null; }
      if (!manifest || manifest.parts !== f.parts.length || manifest.size !== f.size) {
        throw new Error('Some pieces of this file are missing from storage, so it cannot be rebuilt.');
      }
      const pieces = [];
      let got = 0;
      for (const p of f.parts) {
        pieces.push(await this.download(p.sha));
        got += p.size;
        onProgress?.(got / (f.size || 1));
      }
      return new Blob(pieces);
    }
  }

  // --------------------------------------------------------------- UI state

  const state = {
    storage: null,
    files: [],          // [{path, sha, size}]
    cwd: '',            // '' or 'a/b/'
    query: '',
    selected: new Set(), // keys: "f:path" or "d:prefix/"
    busy: false,
  };

  const ui = {
    setupView: $('#setupView'), hubView: $('#hubView'), topActions: $('#topActions'),
    repoLabel: $('#repoLabel'), setupForm: $('#setupForm'), setupTitle: $('#setupTitle'),
    repoInput: $('#repoInput'), tokenInput: $('#tokenInput'), tokenHint: $('#tokenHint'),
    branchInput: $('#branchInput'), rememberInput: $('#rememberInput'), setupError: $('#setupError'),
    connectBtn: $('#connectBtn'), cancelSetupBtn: $('#cancelSetupBtn'), howto: $('#howto'),
    crumbs: $('#crumbs'), fileBody: $('#fileBody'), emptyState: $('#emptyState'), loadingState: $('#loadingState'),
    fileTable: $('#fileTable'), selectAll: $('#selectAll'), searchInput: $('#searchInput'),
    bulkBar: $('#bulkBar'), bulkCount: $('#bulkCount'), usage: $('#usage'), publicWarning: $('#publicWarning'),
    fileInput: $('#fileInput'), folderInput: $('#folderInput'),
    progressPanel: $('#progressPanel'), progressTitle: $('#progressTitle'), progressFill: $('#progressFill'),
    progressText: $('#progressText'), progressErrors: $('#progressErrors'), progressClose: $('#progressClose'),
    previewDialog: $('#previewDialog'), previewName: $('#previewName'), previewBody: $('#previewBody'),
    askDialog: $('#askDialog'), askForm: $('#askForm'), askTitle: $('#askTitle'), askMessage: $('#askMessage'),
    askInput: $('#askInput'), askOk: $('#askOk'),
    dropOverlay: $('#dropOverlay'), dropTarget: $('#dropTarget'), toast: $('#toast'),
    unlockView: $('#unlockView'), unlockForm: $('#unlockForm'), unlockPassword: $('#unlockPassword'),
    unlockRemember: $('#unlockRemember'), unlockError: $('#unlockError'), unlockBtn: $('#unlockBtn'),
    lockInput: $('#lockInput'), lockLabel: $('#lockLabel'), lockFields: $('#lockFields'),
    lockPassword: $('#lockPassword'), lockPassword2: $('#lockPassword2'), siteRepoInput: $('#siteRepoInput'),
  };

  let toastTimer;
  function toast(msg, ms = 3500) {
    ui.toast.textContent = msg;
    ui.toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => ui.toast.classList.remove('show'), ms);
  }

  /** Promise-based replacement for prompt()/confirm(). Resolves to the text, true, or null on cancel. */
  function ask({ title, message = '', value, okText = 'OK', danger = false }) {
    ui.askTitle.textContent = title;
    ui.askMessage.textContent = message;
    ui.askMessage.hidden = !message;
    const wantsInput = value !== undefined;
    ui.askInput.hidden = !wantsInput;
    ui.askInput.value = wantsInput ? value : '';
    ui.askOk.textContent = okText;
    ui.askOk.className = `btn ${danger ? 'danger' : 'primary'}`;
    ui.askDialog.returnValue = '';
    ui.askDialog.showModal();
    if (wantsInput) {
      ui.askInput.focus();
      const dot = ui.askInput.value.lastIndexOf('.');
      const slash = ui.askInput.value.lastIndexOf('/');
      ui.askInput.setSelectionRange(slash + 1, dot > slash + 1 ? dot : ui.askInput.value.length);
    }
    return new Promise((resolve) => {
      ui.askDialog.addEventListener('close', () => {
        if (ui.askDialog.returnValue !== 'ok') resolve(null);
        else resolve(wantsInput ? ui.askInput.value : true);
      }, { once: true });
    });
  }

  ui.askInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); ui.askDialog.close('ok'); }
  });

  // ---------------------------------------------------------------- progress

  const progress = {
    start(title) {
      ui.progressTitle.textContent = title;
      ui.progressFill.style.width = '0%';
      ui.progressText.textContent = '';
      ui.progressErrors.replaceChildren();
      ui.progressClose.hidden = true;
      ui.progressPanel.hidden = false;
    },
    update(fraction, text) {
      ui.progressFill.style.width = `${Math.max(0, Math.min(1, fraction)) * 100}%`;
      if (text != null) ui.progressText.textContent = text;
    },
    error(text) { ui.progressErrors.append(el('li', { textContent: text })); },
    finish(title, { keepOpen = false } = {}) {
      ui.progressTitle.textContent = title;
      ui.progressFill.style.width = '100%';
      ui.progressClose.hidden = false;
      ui.progressText.textContent = '';
      if (!keepOpen && !ui.progressErrors.children.length) setTimeout(() => { ui.progressPanel.hidden = true; }, 2500);
    },
  };
  ui.progressClose.addEventListener('click', () => { ui.progressPanel.hidden = true; });

  // ------------------------------------------------------------ view model

  /** Folders and files directly inside `dir`. */
  function childrenOf(dir) {
    const folders = new Map();
    const files = [];
    for (const f of state.files) {
      if (!f.path.startsWith(dir)) continue;
      const rest = f.path.slice(dir.length);
      const slash = rest.indexOf('/');
      if (slash >= 0) {
        const name = rest.slice(0, slash);
        const d = folders.get(name) || { kind: 'dir', name, path: `${dir}${name}/`, size: 0, count: 0 };
        if (baseName(f.path) !== KEEP) { d.size += f.size; d.count++; }
        folders.set(name, d);
      } else if (rest !== KEEP) {
        files.push({ kind: 'file', name: rest, ...f });
      }
    }
    const byName = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
    return [...[...folders.values()].sort(byName), ...files.sort(byName)];
  }

  function visibleItems() {
    if (!state.query) return childrenOf(state.cwd);
    const q = state.query.toLowerCase();
    return state.files
      .filter((f) => baseName(f.path) !== KEEP && f.path.toLowerCase().includes(q))
      .map((f) => ({ kind: 'file', name: baseName(f.path), showPath: true, ...f }))
      .sort((a, b) => a.path.localeCompare(b.path));
  }

  const keyOf = (item) => (item.kind === 'dir' ? `d:${item.path}` : `f:${item.path}`);
  const filesUnder = (prefix) => state.files.filter((f) => f.path.startsWith(prefix));

  /** Expands the current selection into the stored files it covers. */
  function selectedFiles() {
    const out = new Map();
    for (const key of state.selected) {
      const p = key.slice(2);
      const list = key.startsWith('d:') ? filesUnder(p) : state.files.filter((f) => f.path === p);
      for (const f of list) out.set(f.path, f);
    }
    return [...out.values()];
  }

  // ---------------------------------------------------------------- render

  function render() {
    renderCrumbs();
    const items = visibleItems();
    ui.fileBody.replaceChildren(...items.map(renderRow));
    ui.fileTable.hidden = items.length === 0;
    ui.emptyState.hidden = items.length !== 0;
    ui.emptyState.querySelector('strong').textContent = state.query ? 'No matching files.' : 'This folder is empty.';

    const keys = items.map(keyOf);
    const selectedHere = keys.filter((k) => state.selected.has(k)).length;
    ui.selectAll.checked = keys.length > 0 && selectedHere === keys.length;
    ui.selectAll.indeterminate = selectedHere > 0 && selectedHere < keys.length;

    ui.bulkBar.hidden = state.selected.size === 0;
    ui.bulkCount.textContent = `${state.selected.size} selected`;
    renderUsage();
  }

  function renderCrumbs() {
    const parts = state.cwd.split('/').filter(Boolean);
    const nodes = [el('a', { href: '#/', textContent: 'Home' })];
    let acc = '';
    for (const p of parts) {
      acc += `${p}/`;
      nodes.push(el('span', { class: 'sep', textContent: '/' }));
      nodes.push(el('a', { href: `#/${encodePath(acc)}`, textContent: p }));
    }
    if (state.query) nodes.push(el('span', { class: 'sep', textContent: `· search: "${state.query}"` }));
    ui.crumbs.replaceChildren(...nodes);
  }

  function renderRow(item) {
    const key = keyOf(item);
    const isDir = item.kind === 'dir';
    const check = el('input', {
      type: 'checkbox', checked: state.selected.has(key), 'aria-label': `Select ${item.name}`,
      onchange: (e) => { e.target.checked ? state.selected.add(key) : state.selected.delete(key); render(); },
    });

    const label = el('span', { class: 'nm', textContent: item.name });
    const nameBox = item.showPath
      ? el('span', { class: 'path-wrap' }, label, el('span', { class: 'path', textContent: parentOf(item.path) || '/' }))
      : label;
    const nameBtn = el('button', {
      type: 'button', class: 'name-btn', title: item.path,
      onclick: () => (isDir ? openFolder(item.path) : preview(item)),
    }, el('span', { class: 'ico', textContent: isDir ? '📁' : iconFor(item.name) }), nameBox);

    const size = isDir ? `${item.count} item${item.count === 1 ? '' : 's'}` : formatBytes(item.size);
    const actions = el('td', { class: 'c-actions' },
      el('button', {
        type: 'button', class: 'btn ghost act', title: isDir ? 'Download as .zip' : 'Download', 'aria-label': 'Download',
        textContent: '⬇', onclick: () => (isDir ? downloadZip(filesUnder(item.path), item.path) : downloadFile(item)),
      }),
      el('button', {
        type: 'button', class: 'btn ghost act optional', title: 'Rename or move', 'aria-label': 'Rename or move',
        textContent: '✎', onclick: () => renameItem(item),
      }),
      el('button', {
        type: 'button', class: 'btn ghost act', title: 'Delete', 'aria-label': 'Delete',
        textContent: '🗑', onclick: () => deleteItems([item]),
      }));

    return el('tr', { class: state.selected.has(key) ? 'selected' : '' },
      el('td', { class: 'c-check' }, check),
      el('td', { class: 'name-cell' }, nameBtn),
      el('td', { class: 'c-size', textContent: size }),
      actions);
  }

  function renderUsage() {
    const s = state.storage;
    if (!s) return;
    const total = state.files.reduce((n, f) => n + (baseName(f.path) === KEEP ? 0 : 1), 0);
    const bytes = state.files.reduce((n, f) => n + f.size, 0);
    const repoSize = s.sizeKB != null ? ` · repository on GitHub ≈ ${formatBytes(s.sizeKB * 1024)} including history` : '';
    ui.usage.textContent = `${total} file${total === 1 ? '' : 's'}, ${formatBytes(bytes)}${repoSize}. `
      + 'GitHub recommends keeping a repository under about 1–5 GB.';
    if (s.truncated) ui.usage.textContent += ' ⚠️ Too many files to list them all.';
  }

  // -------------------------------------------------------------- navigation

  const encodePath = (p) => p.split('/').map(encodeURIComponent).join('/');

  function openFolder(path) {
    location.hash = `#/${encodePath(path)}`;
  }

  function readHash() {
    if (location.hash.startsWith('#unlock=')) return;
    let p = location.hash.replace(/^#\/?/, '');
    try { p = p.split('/').map(decodeURIComponent).join('/'); } catch { p = ''; }
    p = p.split('/').filter(Boolean).join('/');
    state.cwd = p ? `${p}/` : '';
    state.query = '';
    ui.searchInput.value = '';
    state.selected.clear();
    if (state.storage) render();
  }
  window.addEventListener('hashchange', readHash);

  // -------------------------------------------------------------- data ops

  async function refresh({ quiet = false } = {}) {
    if (!quiet) { ui.loadingState.hidden = false; ui.fileTable.hidden = true; ui.emptyState.hidden = true; }
    try {
      state.storage.head = null;
      state.files = await state.storage.list();
      const valid = new Set(state.files.map((f) => f.path));
      for (const k of [...state.selected]) {
        if (k.startsWith('f:') ? !valid.has(k.slice(2)) : !state.files.some((f) => f.path.startsWith(k.slice(2)))) state.selected.delete(k);
      }
    } catch (e) {
      toast(e.message, 6000);
    } finally {
      ui.loadingState.hidden = true;
      render();
    }
    state.storage.refreshSize().then(renderUsage);
  }

  /*
   * The UI works with "logical" changes: [{path, sha, size, big?, parts?}] where path is what you see
   * (relative to files/) and sha null means delete. These helpers turn them into repository changes,
   * taking care of big-file markers and their pieces.
   */
  function simulate(before, changes) {
    const after = new Map(before);
    for (const c of changes) {
      if (c.sha == null) { after.delete(c.path); continue; }
      const entry = { path: c.path, sha: c.sha, size: c.size ?? before.get(c.path)?.size ?? 0 };
      if (c.big) { entry.big = true; entry.parts = c.parts; }
      after.set(c.path, entry);
    }
    return after;
  }

  function repoChangesFor(changes) {
    const before = new Map(state.files.map((f) => [f.path, f]));
    const after = simulate(before, changes);
    const stillUsed = new Set([...after.values()].filter((f) => f.big).map((f) => f.sha));
    const out = new Map(); // repository path -> sha | null (later entries win)
    const drop = (f) => {
      if (f.big) {
        out.set(ROOT + f.path + BIG_EXT, null);
        if (!stillUsed.has(f.sha)) for (const p of f.parts) out.set(p.path, null);
      } else {
        out.set(ROOT + f.path, null);
      }
    };
    for (const c of changes) {
      const old = before.get(c.path);
      const now = after.get(c.path);
      const same = old && now && old.sha === now.sha && !!old.big === !!now.big;
      if (old && !same) drop(old);
      if (now && !same) out.set(ROOT + now.path + (now.big ? BIG_EXT : ''), now.sha);
    }
    return [...out].map(([path, sha]) => ({ path, sha }));
  }

  /** Commits logical changes (plus raw repository entries such as new file pieces) and updates the list. */
  async function save(changes, message, extra = []) {
    const repoChanges = [...extra, ...repoChangesFor(changes)];
    if (repoChanges.length) await state.storage.commit(repoChanges, message);
    applyLocal(changes);
  }

  /** Updates the local list after a successful commit so the UI does not wait for GitHub. */
  function applyLocal(changes) {
    state.files = [...simulate(new Map(state.files.map((f) => [f.path, f])), changes).values()];
  }

  async function guarded(fn) {
    if (state.busy) { toast('Please wait for the current task to finish.'); return; }
    state.busy = true;
    try { await fn(); } catch (e) { console.error(e); toast(e.message || String(e), 7000); } finally { state.busy = false; }
  }

  // ---- upload

  /** items: [{path (relative to the current folder), file}] */
  function upload(items) {
    return guarded(async () => {
      if (!items.length) return;
      const dir = state.cwd;
      const tooBig = items.filter((i) => i.file.size > MAX_FILE_BYTES);
      let todo = items.filter((i) => i.file.size <= MAX_FILE_BYTES)
        .map((i) => ({ ...i, full: cleanPath(dir + i.path) }));

      if (tooBig.length) {
        const names = tooBig.slice(0, 5).map((i) => `• ${i.path} (${formatBytes(i.file.size)})`).join('\n');
        const ok = await ask({
          title: `${tooBig.length} file${tooBig.length > 1 ? 's are' : ' is'} over 2 GB`,
          message: `File Hub handles files up to 2 GB each, so these will be skipped:\n${names}${tooBig.length > 5 ? '\n…' : ''}`,
          okText: todo.length ? 'Upload the rest' : 'OK',
        });
        if (!ok || !todo.length) return;
      }

      const existing = new Set(state.files.map((f) => f.path));
      const clashes = todo.filter((i) => existing.has(i.full));
      if (clashes.length) {
        const ok = await ask({
          title: 'Replace existing files?',
          message: `${clashes.length} file${clashes.length > 1 ? 's' : ''} already exist${clashes.length > 1 ? '' : 's'} with the same name (e.g. "${clashes[0].full}"). Older versions stay in the repository history.`,
          okText: 'Replace',
        });
        if (!ok) return;
      }

      try {
        await runUpload(todo, dir);
      } catch (e) {
        progress.error(e.message);
        progress.finish('Upload failed', { keepOpen: true });
      } finally {
        state.storage.onThrottle = null;
        render();
      }
    });
  }

  async function runUpload(todo, dir) {
    // One job per small file; files over CHUNK_BYTES become one job per 24 MB piece.
    const jobs = [];
    for (const item of todo) {
      const size = item.file.size;
      if (size <= CHUNK_BYTES) {
        jobs.push({ item, blob: item.file, size });
      } else {
        item.pieces = [];
        for (let i = 0, off = 0; off < size; i++, off += CHUNK_BYTES) {
          jobs.push({ item, index: i, blob: item.file.slice(off, off + CHUNK_BYTES), size: Math.min(CHUNK_BYTES, size - off) });
        }
      }
    }

    const totalBytes = todo.reduce((n, i) => n + i.file.size, 0) || 1;
    const loaded = new Map();
    const sumLoaded = () => [...loaded.values()].reduce((a, b) => a + b, 0);
    let finished = 0;
    progress.start(`Uploading ${todo.length} file${todo.length > 1 ? 's' : ''}`);
    state.storage.onThrottle = (ms) => progress.update(sumLoaded() / totalBytes, `GitHub asked us to slow down, waiting ${Math.ceil(ms / 1000)} s…`);
    const remaining = new Map(todo.map((i) => [i, jobs.filter((j) => j.item === i).length]));

    const queue = jobs.map((job, id) => ({ ...job, id }));
    const worker = async () => {
      while (queue.length) {
        const job = queue.shift();
        const { item } = job;
        if (!item.error) try {
          const sha = await state.storage.createBlob(job.blob, (f) => {
            loaded.set(job.id, f * job.size);
            const piece = job.index != null ? ` (part ${job.index + 1} of ${Math.ceil(item.file.size / CHUNK_BYTES)})` : '';
            progress.update(sumLoaded() / totalBytes, `${finished}/${todo.length} · ${item.full}${piece}`);
          });
          if (job.index != null) item.pieces[job.index] = { sha, size: job.size };
          else item.sha = sha;
        } catch (e) {
          item.error = e;
          progress.error(`${item.full}: ${e.message}`);
        }
        loaded.set(job.id, job.size);
        remaining.set(item, remaining.get(item) - 1);
        if (remaining.get(item) === 0) finished++;
        progress.update(sumLoaded() / totalBytes, `${finished}/${todo.length} uploaded`);
      }
    };
    await Promise.all(Array.from({ length: UPLOAD_CONCURRENCY }, worker));

    // Turn finished uploads into logical changes; big files also need a marker and their pieces.
    const ready = [];
    for (const item of todo) {
      if (item.error) continue;
      if (!item.pieces) {
        ready.push({ change: { path: item.full, sha: item.sha, size: item.file.size }, extra: [] });
        continue;
      }
      progress.update(1, `Finishing ${item.full}…`);
      const id = (crypto.randomUUID && crypto.randomUUID()) || `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const marker = JSON.stringify({ fileHub: 1, id, name: baseName(item.full), size: item.file.size, parts: item.pieces.length, partSize: CHUNK_BYTES });
      const markerSha = await state.storage.createBlob(new Blob([marker]));
      const parts = item.pieces.map((p, i) => ({ path: `${PARTS_ROOT}${markerSha}/${String(i + 1).padStart(5, '0')}`, sha: p.sha, size: p.size }));
      ready.push({
        change: { path: item.full, sha: markerSha, size: item.file.size, big: true, parts },
        extra: parts.map((p) => ({ path: p.path, sha: p.sha })),
      });
    }

    if (ready.length) {
      progress.update(1, 'Saving…');
      // Keep each commit's tree to a sane number of entries.
      for (let i = 0; i < ready.length;) {
        const batch = [];
        let entries = 0;
        while (i < ready.length && (batch.length === 0 || entries + 1 + ready[i].extra.length <= COMMIT_BATCH)) {
          entries += 1 + ready[i].extra.length;
          batch.push(ready[i++]);
        }
        const label = batch.length === 1 ? `Upload ${batch[0].change.path}` : `Upload ${batch.length} files to /${dir}`;
        await save(batch.map((b) => b.change), label, batch.flatMap((b) => b.extra));
      }
    }
    const failed = todo.length - ready.length;
    progress.finish(failed ? `Uploaded ${ready.length}, ${failed} failed` : `Uploaded ${ready.length} file${ready.length === 1 ? '' : 's'}`);
    state.storage.refreshSize().then(renderUsage);
  }

  // ---- download

  async function downloadFile(item) {
    const name = item.name || baseName(item.path);
    const large = item.size > 20 * 1024 * 1024;
    if (large) progress.start(`Downloading ${name}`);
    else toast(`Downloading ${name}…`);
    try {
      const blob = await state.storage.downloadEntry(item, (f) => large && progress.update(f, `${formatBytes(f * item.size)} of ${formatBytes(item.size)}`));
      saveBlob(new Blob([blob], { type: typeOf(name) }), name);
      if (large) progress.finish(`Downloaded ${name}`);
    } catch (e) {
      if (large) { progress.error(e.message); progress.finish('Download failed', { keepOpen: true }); }
      else toast(e.message, 6000);
    }
  }

  function downloadZip(files, baseDir) {
    return guarded(async () => {
      files = files.filter((f) => baseName(f.path) !== KEEP);
      if (!files.length) { toast('Nothing to download.'); return; }
      const total = files.reduce((n, f) => n + f.size, 0);
      if (total > 1.5 * 1024 ** 3) throw new Error(`That is ${formatBytes(total)}; please download less than 1.5 GB at a time.`);
      // Paths inside the zip are relative to the folder being downloaded (or the current folder).
      const common = baseDir ?? state.cwd;
      const strip = parentOf(common.replace(/\/$/, '')) || '';
      const zipName = `${baseName(common) || 'files'}.zip`;

      progress.start(`Preparing ${zipName}`);
      const entries = [];
      let got = 0;
      for (const f of files) {
        progress.update(got / (total || 1), `${entries.length}/${files.length} · ${f.path}`);
        try {
          const blob = await state.storage.downloadEntry(f);
          entries.push({ name: f.path.startsWith(strip) ? f.path.slice(strip.length) : f.path, bytes: new Uint8Array(await blob.arrayBuffer()) });
        } catch (e) {
          progress.error(`${f.path}: ${e.message}`);
        }
        got += f.size;
      }
      if (!entries.length) { progress.finish('Download failed', { keepOpen: true }); return; }
      saveBlob(makeZip(entries), zipName);
      progress.finish(entries.length < files.length ? `Downloaded ${zipName} (some files failed)` : `Downloaded ${zipName}`);
    });
  }

  // ---- preview

  let previewUrl = null;
  let previewItem = null;

  async function preview(item) {
    previewItem = item;
    ui.previewName.textContent = item.path;
    ui.previewBody.replaceChildren(el('div', { class: 'no-preview muted', textContent: 'Loading…' }));
    ui.previewDialog.showModal();
    const type = typeOf(item.name);
    const previewable = /^(image|video|audio)\//.test(type) || type === 'application/pdf' || type === 'text/plain';
    if (!previewable) {
      ui.previewBody.replaceChildren(el('div', { class: 'no-preview' },
        el('div', { class: 'empty-icon', textContent: iconFor(item.name) }),
        el('p', { textContent: `${item.name} · ${formatBytes(item.size)}` }),
        el('p', { class: 'muted', textContent: 'No preview for this file type. Use Download to save it.' })));
      return;
    }
    if (item.size > (type.startsWith('video/') || type.startsWith('audio/') ? 500 : 60) * 1024 * 1024) {
      ui.previewBody.replaceChildren(el('div', { class: 'no-preview muted', textContent: 'This file is large; use Download instead.' }));
      return;
    }
    try {
      const blob = new Blob([await state.storage.downloadEntry(item)], { type });
      if (previewItem !== item) return; // the user opened something else meanwhile
      if (previewUrl) URL.revokeObjectURL(previewUrl);
      previewUrl = URL.createObjectURL(blob);
      let node;
      if (type.startsWith('image/')) node = el('img', { src: previewUrl, alt: item.name });
      else if (type.startsWith('video/')) node = el('video', { src: previewUrl, controls: true, playsInline: true });
      else if (type.startsWith('audio/')) node = el('audio', { src: previewUrl, controls: true });
      else if (type === 'application/pdf') node = el('iframe', { src: previewUrl, title: item.name });
      else {
        const text = await blob.slice(0, 2 * 1024 * 1024).text();
        node = el('pre', { textContent: text + (blob.size > 2 * 1024 * 1024 ? '\n\n… (truncated, download to see the rest)' : '') });
      }
      ui.previewBody.replaceChildren(node);
    } catch (e) {
      ui.previewBody.replaceChildren(el('div', { class: 'no-preview error', textContent: e.message }));
    }
  }

  ui.previewDialog.addEventListener('close', () => {
    ui.previewBody.replaceChildren();
    if (previewUrl) { URL.revokeObjectURL(previewUrl); previewUrl = null; }
    previewItem = null;
  });
  $('#previewClose').addEventListener('click', () => ui.previewDialog.close());
  $('#previewDownloadBtn').addEventListener('click', () => previewItem && downloadFile(previewItem));
  $('#previewOpenBtn').addEventListener('click', () => {
    if (previewItem && extOf(previewItem.name) === 'svg') { toast('Use Download for SVG files.'); return; }
    if (previewUrl) window.open(previewUrl, '_blank', 'noopener');
    else if (previewItem) toast('Nothing to open yet; use Download.');
  });

  // ---- new folder / rename / move / delete

  function newFolder() {
    return guarded(async () => {
      const name = await ask({ title: 'New folder', message: `Inside /${state.cwd}`, value: '', okText: 'Create' });
      if (name == null) return;
      const path = `${cleanPath(state.cwd + name)}/`;
      if (state.files.some((f) => f.path.startsWith(path))) throw new Error('A folder with that name already exists.');
      const sha = await state.storage.createBlob(new Blob([]));
      const change = { path: path + KEEP, sha, size: 0 };
      await save([change], `Create folder ${path}`);
      render();
      toast(`Created ${baseName(path)}`);
    });
  }

  /** Builds commit changes that move `files` from oldPrefix to newPrefix (works for single files too). */
  function moveChanges(files, oldPrefix, newPrefix) {
    const existing = new Set(state.files.map((f) => f.path));
    const moving = new Set(files.map((f) => f.path));
    const changes = [];
    for (const f of files) {
      const to = newPrefix + f.path.slice(oldPrefix.length);
      if (to === f.path) continue;
      if (existing.has(to) && !moving.has(to)) throw new Error(`"${to}" already exists.`);
      changes.push({ path: to, sha: f.sha, size: f.size, big: f.big, parts: f.parts });
    }
    const targets = new Set(changes.map((c) => c.path));
    for (const f of files) if (!targets.has(f.path)) changes.push({ path: f.path, sha: null });
    return changes;
  }

  function renameItem(item) {
    return guarded(async () => {
      const isDir = item.kind === 'dir';
      const current = item.path.replace(/\/$/, '');
      const answer = await ask({
        title: isDir ? 'Rename or move folder' : 'Rename or move file',
        message: 'Change the name, or edit the path to move it (e.g. "photos/2024/name").',
        value: current, okText: 'Save',
      });
      if (answer == null) return;
      const target = cleanPath(answer);
      if (target === current) return;
      let changes;
      if (isDir) {
        if (`${target}/`.startsWith(item.path)) throw new Error('A folder cannot be moved inside itself.');
        changes = moveChanges(filesUnder(item.path), item.path, `${target}/`);
      } else {
        changes = moveChanges([item], item.path, target);
      }
      if (!changes.length) return;
      await save(changes, `Move ${current} → ${target}`);
      state.selected.clear();
      render();
      toast('Saved');
    });
  }

  function moveSelected() {
    return guarded(async () => {
      const answer = await ask({
        title: `Move ${state.selected.size} item${state.selected.size === 1 ? '' : 's'}`,
        message: 'Destination folder (leave empty for Home). Folders that don\'t exist yet are created.',
        value: state.cwd.replace(/\/$/, ''), okText: 'Move',
      });
      if (answer == null) return;
      const dest = answer.trim() ? `${cleanPath(answer)}/` : '';
      const changes = [];
      for (const key of state.selected) {
        const p = key.slice(2);
        if (key.startsWith('d:')) {
          if (dest.startsWith(p)) throw new Error('A folder cannot be moved inside itself.');
          changes.push(...moveChanges(filesUnder(p), p, dest + baseName(p) + '/'));
        } else {
          const f = state.files.find((x) => x.path === p);
          if (f) changes.push(...moveChanges([f], f.path, dest + baseName(p)));
        }
      }
      if (!changes.length) return;
      await save(changes, `Move ${state.selected.size} item(s) to /${dest}`);
      state.selected.clear();
      render();
      toast('Moved');
    });
  }

  function deleteItems(items, { fromSelection = false } = {}) {
    return guarded(async () => {
      const files = fromSelection
        ? selectedFiles()
        : items.flatMap((i) => (i.kind === 'dir' ? filesUnder(i.path) : state.files.filter((f) => f.path === i.path)));
      if (!files.length) return;
      const what = !fromSelection && items.length === 1
        ? `"${items[0].name}"${items[0].kind === 'dir' ? ' and everything in it' : ''}`
        : `${state.selected.size} selected item${state.selected.size === 1 ? '' : 's'}`;
      const ok = await ask({
        title: 'Delete?',
        message: `Delete ${what}? Deleted files can still be recovered from the repository's history on GitHub.`,
        okText: 'Delete', danger: true,
      });
      if (!ok) return;
      const changes = files.map((f) => ({ path: f.path, sha: null }));
      const gone = new Set(changes.map((c) => c.path));
      // Keep the current folder alive if we just emptied it.
      if (state.cwd && !state.files.some((f) => f.path.startsWith(state.cwd) && !gone.has(f.path))) {
        const sha = await state.storage.createBlob(new Blob([]));
        changes.push({ path: state.cwd + KEEP, sha, size: 0 });
      }
      await save(changes, `Delete ${files.length} file${files.length === 1 ? '' : 's'}`);
      state.selected.clear();
      render();
      toast('Deleted');
    });
  }

  // --------------------------------------------------- drag & drop, pickers

  async function filesFromDrop(dataTransfer) {
    // Entries must be grabbed synchronously, before the first await.
    const entries = [...(dataTransfer.items || [])]
      .filter((i) => i.kind === 'file')
      .map((i) => (i.webkitGetAsEntry ? i.webkitGetAsEntry() : null));
    if (!entries.length || entries.some((e) => !e)) {
      return [...dataTransfer.files].map((f) => ({ path: f.name, file: f }));
    }
    const out = [];
    const walk = async (entry, prefix) => {
      if (entry.isFile) {
        const file = await new Promise((res, rej) => entry.file(res, rej));
        out.push({ path: prefix + file.name, file });
      } else if (entry.isDirectory) {
        const reader = entry.createReader();
        let batch;
        do {
          batch = await new Promise((res, rej) => reader.readEntries(res, rej));
          for (const child of batch) await walk(child, `${prefix}${entry.name}/`);
        } while (batch.length);
      }
    };
    for (const e of entries) await walk(e, '');
    return out;
  }

  let dragDepth = 0;
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  window.addEventListener('dragenter', (e) => {
    if (!state.storage || !hasFiles(e)) return;
    e.preventDefault();
    dragDepth++;
    ui.dropTarget.textContent = `/${state.cwd}`;
    ui.dropOverlay.hidden = false;
  });
  window.addEventListener('dragover', (e) => { if (state.storage && hasFiles(e)) e.preventDefault(); });
  window.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; ui.dropOverlay.hidden = true; } });
  window.addEventListener('drop', async (e) => {
    if (!state.storage || !hasFiles(e)) return;
    e.preventDefault();
    dragDepth = 0;
    ui.dropOverlay.hidden = true;
    try { upload(await filesFromDrop(e.dataTransfer)); } catch (err) { toast(err.message); }
  });

  $('#uploadFilesBtn').addEventListener('click', () => ui.fileInput.click());
  $('#uploadFolderBtn').addEventListener('click', () => ui.folderInput.click());
  ui.fileInput.addEventListener('change', () => {
    const items = [...ui.fileInput.files].map((f) => ({ path: f.name, file: f }));
    ui.fileInput.value = '';
    upload(items);
  });
  ui.folderInput.addEventListener('change', () => {
    const items = [...ui.folderInput.files].map((f) => ({ path: f.webkitRelativePath || f.name, file: f }));
    ui.folderInput.value = '';
    upload(items);
  });

  $('#newFolderBtn').addEventListener('click', newFolder);
  $('#refreshBtn').addEventListener('click', () => refresh());
  $('#bulkClearBtn').addEventListener('click', () => { state.selected.clear(); render(); });
  $('#bulkDeleteBtn').addEventListener('click', () => deleteItems([], { fromSelection: true }));
  $('#bulkMoveBtn').addEventListener('click', moveSelected);
  $('#bulkDownloadBtn').addEventListener('click', () => {
    const files = selectedFiles();
    const single = state.selected.size === 1 ? [...state.selected][0] : null;
    if (single && single.startsWith('f:') && files.length === 1) downloadFile({ ...files[0], name: baseName(files[0].path) });
    else downloadZip(files, single && single.startsWith('d:') ? single.slice(2) : state.cwd);
  });
  ui.selectAll.addEventListener('change', () => {
    for (const item of visibleItems()) {
      const k = keyOf(item);
      ui.selectAll.checked ? state.selected.add(k) : state.selected.delete(k);
    }
    render();
  });

  let searchTimer;
  ui.searchInput.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { state.query = ui.searchInput.value.trim(); state.selected.clear(); render(); }, 150);
  });

  window.addEventListener('beforeunload', (e) => { if (state.busy) { e.preventDefault(); e.returnValue = ''; } });

  // ------------------------------------------------------- connect / setup

  let lockedConfig = null; // the website's password-locked connection, if it has one

  function showView(name) {
    ui.setupView.hidden = name !== 'setup';
    ui.unlockView.hidden = name !== 'unlock';
    ui.hubView.hidden = name !== 'hub';
  }

  function showSetup({ editing = false } = {}) {
    const saved = config.load();
    ui.setupTitle.textContent = editing ? 'Storage settings' : 'Connect your storage';
    ui.repoInput.value = saved?.repo || '';
    ui.branchInput.value = saved?.branch || '';
    ui.rememberInput.checked = saved ? saved.remember : true;
    ui.tokenInput.value = '';
    ui.tokenInput.required = !saved;
    ui.tokenHint.textContent = saved ? 'Leave empty to keep the saved token.' : '';
    ui.lockInput.checked = !lockedConfig;
    ui.lockLabel.textContent = lockedConfig
      ? 'Change the password other devices use to sign in'
      : 'Let my other devices sign in with just a password';
    ui.lockPassword.value = '';
    ui.lockPassword2.value = '';
    ui.siteRepoInput.value = ui.siteRepoInput.value || siteRepo();
    ui.lockFields.hidden = !ui.lockInput.checked;
    ui.cancelSetupBtn.hidden = !editing;
    ui.howto.open = !saved;
    ui.setupError.hidden = true;
    showView('setup');
    ui.topActions.hidden = !editing;
  }
  ui.lockInput.addEventListener('change', () => { ui.lockFields.hidden = !ui.lockInput.checked; });

  function showUnlock(message) {
    ui.unlockPassword.value = '';
    ui.unlockError.textContent = message || '';
    ui.unlockError.hidden = !message;
    ui.topActions.hidden = true;
    showView('unlock');
    ui.unlockPassword.focus();
  }

  async function connect(cfg, { remember, save: persist = false } = {}) {
    const storage = new GitHubStorage(cfg);
    await storage.connect();
    state.storage = storage;
    if (persist) config.save({ token: storage.token, repo: storage.repo, branch: cfg.branch || '' }, remember);
    ui.repoLabel.textContent = `${storage.repo}${storage.branch !== storage.defaultBranch ? ` @ ${storage.branch}` : ''}`;
    ui.publicWarning.hidden = storage.isPrivate !== false;
    showView('hub');
    ui.topActions.hidden = false;
    readHash();
    await refresh();
  }

  async function unlockWith(password, remember) {
    const cfg = await unlockConfig(lockedConfig, password);
    try {
      await connect(cfg, { remember, save: true });
    } catch (e) {
      if (e.status === 401) {
        throw new Error('The password is right, but GitHub no longer accepts the saved token (it may have expired). '
          + 'Choose "Set up with a token instead" and enter a new token.');
      }
      throw e;
    }
  }

  /** Publishes the locked connection next to the website so every device can unlock it. */
  async function publishLock(token, repoFull, locked) {
    const parts = repoFull.trim().split('/').filter(Boolean);
    if (parts.length !== 2) throw new Error('Website repository must look like owner/name.');
    const url = `${API}/repos/${parts.map(encodeURIComponent).join('/')}/contents/${LOCK_FILE}`;
    const headers = { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
    const current = await fetch(url, { headers, cache: 'no-store' });
    const sha = current.ok ? (await current.json()).sha : undefined;
    const res = await fetch(url, {
      method: 'PUT',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: 'Update File Hub password lock',
        content: btoa(`${JSON.stringify(locked, null, 2)}\n`),
        ...(sha ? { sha } : {}),
      }),
    });
    if (!res.ok) throw new ApiError(friendlyError(res.status), res.status);
  }

  async function setUpLock(cfg, password, repoFull) {
    const locked = await lockConfig(cfg, password);
    try {
      await publishLock(cfg.token, repoFull, locked);
      lockedConfig = locked;
      await ask({
        title: 'Password saved',
        message: 'In about a minute, any device that opens this website can sign in with the password alone, '
          + `or with this link (keep it private):\n${location.origin}${location.pathname}#unlock=${encodeURIComponent(password)}`,
        okText: 'OK',
      });
    } catch {
      // The token can't write to the website's repository: hand the file over for a manual upload.
      const ok = await ask({
        title: 'One more step',
        message: `This token can't save files to ${repoFull}, so download the password file and add it yourself:\n`
          + `1. Download "${LOCK_FILE}".\n2. On GitHub open ${repoFull} → Add file → Upload files.\n`
          + '3. Drop the file in and press Commit changes.',
        okText: `Download ${LOCK_FILE}`,
      });
      if (ok) saveBlob(new Blob([`${JSON.stringify(locked, null, 2)}\n`], { type: 'application/json' }), LOCK_FILE);
    }
  }

  ui.setupForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const saved = config.load();
    const cfg = {
      repo: ui.repoInput.value,
      token: ui.tokenInput.value.trim() || saved?.token || '',
      branch: ui.branchInput.value.trim(),
    };
    const wantsLock = ui.lockInput.checked;
    const showError = (msg) => { ui.setupError.textContent = msg; ui.setupError.hidden = false; };
    if (wantsLock) {
      if (ui.lockPassword.value.length < MIN_PASSWORD) return showError(`The password needs at least ${MIN_PASSWORD} characters.`);
      if (ui.lockPassword.value !== ui.lockPassword2.value) return showError('The two passwords are not the same.');
      if (!ui.siteRepoInput.value.trim()) return showError('Enter the website repository, e.g. your-name/file_hub.');
    }
    ui.connectBtn.disabled = true;
    ui.connectBtn.textContent = 'Connecting…';
    ui.setupError.hidden = true;
    try {
      await connect(cfg, { remember: ui.rememberInput.checked, save: true });
      const live = state.storage;
      if (wantsLock) {
        await setUpLock({ repo: live.repo, token: live.token, branch: cfg.branch }, ui.lockPassword.value, ui.siteRepoInput.value);
      } else {
        toast('Connected');
      }
    } catch (err) {
      showError(err.message);
    } finally {
      ui.connectBtn.disabled = false;
      ui.connectBtn.textContent = 'Connect';
      ui.lockPassword.value = '';
      ui.lockPassword2.value = '';
    }
  });

  ui.unlockForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    ui.unlockBtn.disabled = true;
    ui.unlockBtn.textContent = 'Unlocking…';
    ui.unlockError.hidden = true;
    try {
      await unlockWith(ui.unlockPassword.value, ui.unlockRemember.checked);
      toast('Signed in');
    } catch (err) {
      showView('unlock');
      ui.unlockError.textContent = err.message;
      ui.unlockError.hidden = false;
    } finally {
      ui.unlockBtn.disabled = false;
      ui.unlockBtn.textContent = 'Unlock';
    }
  });
  $('#unlockManualBtn').addEventListener('click', () => showSetup());

  ui.cancelSetupBtn.addEventListener('click', () => { showView('hub'); });
  $('#settingsBtn').addEventListener('click', () => showSetup({ editing: true }));
  $('#signOutBtn').addEventListener('click', async () => {
    const ok = await ask({
      title: 'Sign out?',
      message: lockedConfig
        ? 'This device will need the File Hub password (or your sign-in link) again. Your files stay safe on GitHub.'
        : 'This removes the token from this browser. Your files stay safe on GitHub.',
      okText: 'Sign out',
    });
    if (!ok) return;
    config.clear();
    state.storage = null;
    state.files = [];
    if (lockedConfig) showUnlock();
    else showSetup();
  });

  // ------------------------------------------------------------------ start

  (async function start() {
    const linkPassword = takeUnlockFromHash();
    const saved = config.load();
    showView('hub');
    ui.loadingState.hidden = false;
    lockedConfig = await fetchLocked();

    if (saved && !linkPassword) {
      try {
        await connect(saved);
        return;
      } catch (e) {
        if (!lockedConfig) {
          showSetup();
          ui.setupError.textContent = `Could not connect: ${e.message}`;
          ui.setupError.hidden = false;
          return;
        }
        // Fall through: the website's locked connection may hold a newer token.
      }
    }

    if (!lockedConfig) { showSetup(); return; }
    if (linkPassword) {
      try {
        await unlockWith(linkPassword, true);
        toast('Signed in. This device will stay signed in.');
        return;
      } catch (e) {
        showUnlock(e.message === 'Wrong password.' ? 'That sign-in link has an old or wrong password.' : e.message);
        return;
      }
    }
    showUnlock(saved ? 'Please sign in again.' : '');
  })();
})();
