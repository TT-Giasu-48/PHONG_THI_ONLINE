/* ==========================================================================
   storage-adapter.js
   Lớp trừu tượng lưu trữ (Storage Adapter):
   - Mặc định: LocalStorageAdapter + BroadcastChannel (đồng bộ realtime giữa các tab cùng máy)
   - Tùy chọn mở rộng: SupabaseAdapter (REST API) & FirebaseFirestoreAdapter (REST API)
   ========================================================================== */
(function (global) {
  'use strict';

  global.PTO = global.PTO || {};

  const CONFIG_KEY = 'pto_storage_config_v1';
  const ROOMS_KEY = 'pto_rooms_v1';
  const SUB_PREFIX = 'pto_subs_v1_';
  const CHANNEL_NAME = 'pto_realtime_sync_v1';

  function loadConfig() {
    try {
      const raw = localStorage.getItem(CONFIG_KEY);
      if (raw) return JSON.parse(raw);
    } catch (_) {}
    return {
      mode: 'local', // 'local' | 'supabase' | 'firebase'
      supabaseUrl: '',
      supabaseAnonKey: '',
      firebaseProjectId: '',
      firebaseApiKey: ''
    };
  }

  function saveConfig(cfg) {
    localStorage.setItem(CONFIG_KEY, JSON.stringify(cfg));
  }

  /* ------------------------------------------------------------------------
     1. LOCAL STORAGE ADAPTER (Mặc định - 100% Offline)
     ------------------------------------------------------------------------ */
  class LocalStorageAdapter {
    constructor() {
      this.name = 'local';
      this.label = '💾 Offline / Cục bộ';
      this.channel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel(CHANNEL_NAME) : null;
      this.listeners = new Map();

      if (this.channel) {
        this.channel.onmessage = (ev) => {
          const msg = ev.data || {};
          if (msg.roomCode) this._notify(msg.roomCode);
        };
      }
      window.addEventListener('storage', (ev) => {
        if (!ev.key) return;
        if (ev.key.startsWith(SUB_PREFIX)) {
          const code = ev.key.slice(SUB_PREFIX.length);
          this._notify(code);
        } else if (ev.key === ROOMS_KEY) {
          this.listeners.forEach((_, code) => this._notify(code));
        }
      });
    }

    _notify(roomCode) {
      const cbs = this.listeners.get(roomCode);
      if (cbs) {
        this.getSubmissions(roomCode).then((subs) => {
          cbs.forEach((cb) => cb(subs));
        });
      }
    }

    _broadcast(roomCode, type) {
      if (this.channel) {
        try { this.channel.postMessage({ roomCode, type, ts: Date.now() }); } catch (_) {}
      }
      this._notify(roomCode);
    }

    _readRoomsMap() {
      try {
        return JSON.parse(localStorage.getItem(ROOMS_KEY) || '{}');
      } catch (_) {
        return {};
      }
    }

    _writeRoomsMap(map) {
      try {
        localStorage.setItem(ROOMS_KEY, JSON.stringify(map));
      } catch (err) {
        if (err && err.name === 'QuotaExceededError') {
          throw new Error('Bộ nhớ trình duyệt (localStorage) đã đầy! Hãy xóa bớt phòng thi cũ hoặc giảm dung lượng ảnh trong đề.');
        }
        throw err;
      }
    }

    async saveRoom(room) {
      const map = this._readRoomsMap();
      room.updatedAt = Date.now();
      map[room.code] = room;
      this._writeRoomsMap(map);
      this._broadcast(room.code, 'room_updated');
      return room;
    }

    async getRoom(roomCode) {
      const code = String(roomCode || '').trim().toUpperCase();
      const map = this._readRoomsMap();
      return map[code] || null;
    }

    async listRooms() {
      const map = this._readRoomsMap();
      return Object.values(map).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    }

    async deleteRoom(roomCode) {
      const code = String(roomCode || '').trim().toUpperCase();
      const map = this._readRoomsMap();
      delete map[code];
      this._writeRoomsMap(map);
      localStorage.removeItem(SUB_PREFIX + code);
      this._broadcast(code, 'room_deleted');
    }

    async saveSubmission(roomCode, submission) {
      const code = String(roomCode || '').trim().toUpperCase();
      const key = SUB_PREFIX + code;
      let subsMap = {};
      try { subsMap = JSON.parse(localStorage.getItem(key) || '{}'); } catch (_) {}
      submission.updatedAt = Date.now();
      subsMap[submission.id] = submission;
      try {
        localStorage.setItem(key, JSON.stringify(subsMap));
      } catch (err) {
        if (err && err.name === 'QuotaExceededError') {
          throw new Error('Bộ nhớ localStorage đã đầy (có thể do ảnh Tự luận lớn). Hãy tải file bài nộp (.json) dự phòng ngay!');
        }
        throw err;
      }
      this._broadcast(code, 'submission_updated');
      return submission;
    }

    async getSubmissions(roomCode) {
      const code = String(roomCode || '').trim().toUpperCase();
      try {
        const subsMap = JSON.parse(localStorage.getItem(SUB_PREFIX + code) || '{}');
        return Object.values(subsMap).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      } catch (_) {
        return [];
      }
    }

    async deleteSubmission(roomCode, submissionId) {
      const code = String(roomCode || '').trim().toUpperCase();
      const key = SUB_PREFIX + code;
      let subsMap = {};
      try { subsMap = JSON.parse(localStorage.getItem(key) || '{}'); } catch (_) {}
      delete subsMap[submissionId];
      localStorage.setItem(key, JSON.stringify(subsMap));
      this._broadcast(code, 'submission_deleted');
    }

    subscribeRoom(roomCode, callback) {
      const code = String(roomCode || '').trim().toUpperCase();
      if (!this.listeners.has(code)) this.listeners.set(code, new Set());
      this.listeners.get(code).add(callback);
      this.getSubmissions(code).then(callback);
      return () => {
        const set = this.listeners.get(code);
        if (set) set.delete(callback);
      };
    }
  }

  /* ------------------------------------------------------------------------
     2. SUPABASE REST ADAPTER (Thu bài trực tuyến qua Internet)
     ------------------------------------------------------------------------ */
  class SupabaseAdapter {
    constructor(cfg) {
      this.name = 'supabase';
      this.label = '⚡ Supabase Cloud';
      this.url = (cfg.supabaseUrl || '').replace(/\/+$/, '');
      this.key = cfg.supabaseAnonKey || '';
      this.fallbackLocal = new LocalStorageAdapter();
    }

    _headers(extra) {
      return Object.assign({
        'apikey': this.key,
        'Authorization': 'Bearer ' + this.key,
        'Content-Type': 'application/json'
      }, extra || {});
    }

    async _req(path, options) {
      if (!this.url || !this.key) {
        throw new Error('Chưa cấu hình đầy đủ Supabase URL và Anon Key.');
      }
      const res = await fetch(this.url + '/rest/v1/' + path, options);
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error('Lỗi Supabase (' + res.status + '): ' + text.slice(0, 180));
      }
      const ct = res.headers.get('content-type') || '';
      return ct.includes('application/json') ? res.json() : null;
    }

    async saveRoom(room) {
      room.updatedAt = Date.now();
      await this.fallbackLocal.saveRoom(room); // Cache cục bộ phòng mất mạng
      await this._req('pto_rooms', {
        method: 'POST',
        headers: this._headers({ 'Prefer': 'resolution=merge-duplicates' }),
        body: JSON.stringify({ code: room.code, data: room, updated_at: new Date().toISOString() })
      });
      return room;
    }

    async getRoom(roomCode) {
      const code = String(roomCode || '').trim().toUpperCase();
      try {
        const rows = await this._req('pto_rooms?code=eq.' + encodeURIComponent(code) + '&select=data', {
          headers: this._headers()
        });
        if (rows && rows.length) return rows[0].data;
      } catch (err) {
        console.warn('Supabase getRoom fallback local:', err);
      }
      return this.fallbackLocal.getRoom(code);
    }

    async listRooms() {
      try {
        const rows = await this._req('pto_rooms?select=data&order=updated_at.desc', {
          headers: this._headers()
        });
        if (Array.isArray(rows)) return rows.map((r) => r.data);
      } catch (err) {
        console.warn('Supabase listRooms fallback local:', err);
      }
      return this.fallbackLocal.listRooms();
    }

    async deleteRoom(roomCode) {
      const code = String(roomCode || '').trim().toUpperCase();
      await this.fallbackLocal.deleteRoom(code);
      await this._req('pto_rooms?code=eq.' + encodeURIComponent(code), {
        method: 'DELETE',
        headers: this._headers()
      });
      await this._req('pto_submissions?room_code=eq.' + encodeURIComponent(code), {
        method: 'DELETE',
        headers: this._headers()
      });
    }

    async saveSubmission(roomCode, submission) {
      const code = String(roomCode || '').trim().toUpperCase();
      submission.updatedAt = Date.now();
      await this.fallbackLocal.saveSubmission(code, submission);
      await this._req('pto_submissions', {
        method: 'POST',
        headers: this._headers({ 'Prefer': 'resolution=merge-duplicates' }),
        body: JSON.stringify({
          id: submission.id,
          room_code: code,
          data: submission,
          updated_at: new Date().toISOString()
        })
      });
      return submission;
    }

    async getSubmissions(roomCode) {
      const code = String(roomCode || '').trim().toUpperCase();
      try {
        const rows = await this._req('pto_submissions?room_code=eq.' + encodeURIComponent(code) + '&select=data&order=updated_at.desc', {
          headers: this._headers()
        });
        if (Array.isArray(rows)) return rows.map((r) => r.data);
      } catch (err) {
        console.warn('Supabase getSubmissions fallback local:', err);
      }
      return this.fallbackLocal.getSubmissions(code);
    }

    async deleteSubmission(roomCode, submissionId) {
      await this.fallbackLocal.deleteSubmission(roomCode, submissionId);
      await this._req('pto_submissions?id=eq.' + encodeURIComponent(submissionId), {
        method: 'DELETE',
        headers: this._headers()
      });
    }

    subscribeRoom(roomCode, callback) {
      const code = String(roomCode || '').trim().toUpperCase();
      let active = true;
      const poll = async () => {
        if (!active) return;
        try {
          const subs = await this.getSubmissions(code);
          if (active) callback(subs);
        } catch (_) {}
      };
      poll();
      const timer = setInterval(poll, 5000);
      return () => { active = false; clearInterval(timer); };
    }
  }

  /* ------------------------------------------------------------------------
     3. FIREBASE FIRESTORE REST ADAPTER (Không cần build/SDK)
     ------------------------------------------------------------------------ */
  class FirebaseFirestoreAdapter {
    constructor(cfg) {
      this.name = 'firebase';
      this.label = '🔥 Firebase Firestore';
      this.projectId = (cfg.firebaseProjectId || '').trim();
      this.apiKey = (cfg.firebaseApiKey || '').trim();
      this.fallbackLocal = new LocalStorageAdapter();
    }

    _baseUrl(docPath) {
      if (!this.projectId) throw new Error('Chưa cấu hình Firebase Project ID.');
      const keyParam = this.apiKey ? '?key=' + encodeURIComponent(this.apiKey) : '';
      return `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(this.projectId)}/databases/(default)/documents/${docPath}${keyParam}`;
    }

    _packDoc(obj, extraFields) {
      const fields = {
        payload: { stringValue: JSON.stringify(obj) },
        updatedAt: { integerValue: String(Date.now()) }
      };
      if (extraFields) {
        Object.keys(extraFields).forEach((k) => {
          fields[k] = { stringValue: String(extraFields[k]) };
        });
      }
      return { fields };
    }

    _unpackDoc(doc) {
      if (!doc || !doc.fields || !doc.fields.payload) return null;
      try { return JSON.parse(doc.fields.payload.stringValue); } catch (_) { return null; }
    }

    async saveRoom(room) {
      room.updatedAt = Date.now();
      await this.fallbackLocal.saveRoom(room);
      const res = await fetch(this._baseUrl('pto_rooms/' + encodeURIComponent(room.code)), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(this._packDoc(room, { code: room.code }))
      });
      if (!res.ok) throw new Error('Lỗi lưu phòng lên Firestore (' + res.status + ')');
      return room;
    }

    async getRoom(roomCode) {
      const code = String(roomCode || '').trim().toUpperCase();
      try {
        const res = await fetch(this._baseUrl('pto_rooms/' + encodeURIComponent(code)));
        if (res.ok) {
          const doc = await res.json();
          const parsed = this._unpackDoc(doc);
          if (parsed) return parsed;
        }
      } catch (err) {
        console.warn('Firestore getRoom fallback local:', err);
      }
      return this.fallbackLocal.getRoom(code);
    }

    async listRooms() {
      try {
        const res = await fetch(this._baseUrl('pto_rooms'));
        if (res.ok) {
          const json = await res.json();
          const docs = json.documents || [];
          return docs.map((d) => this._unpackDoc(d)).filter(Boolean).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
        }
      } catch (err) {
        console.warn('Firestore listRooms fallback local:', err);
      }
      return this.fallbackLocal.listRooms();
    }

    async deleteRoom(roomCode) {
      const code = String(roomCode || '').trim().toUpperCase();
      await this.fallbackLocal.deleteRoom(code);
      await fetch(this._baseUrl('pto_rooms/' + encodeURIComponent(code)), { method: 'DELETE' });
    }

    async saveSubmission(roomCode, submission) {
      const code = String(roomCode || '').trim().toUpperCase();
      submission.updatedAt = Date.now();
      await this.fallbackLocal.saveSubmission(code, submission);
      const docPath = `pto_rooms/${encodeURIComponent(code)}/submissions/${encodeURIComponent(submission.id)}`;
      const res = await fetch(this._baseUrl(docPath), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(this._packDoc(submission, { roomCode: code }))
      });
      if (!res.ok) throw new Error('Lỗi lưu bài nộp lên Firestore (' + res.status + ')');
      return submission;
    }

    async getSubmissions(roomCode) {
      const code = String(roomCode || '').trim().toUpperCase();
      try {
        const res = await fetch(this._baseUrl(`pto_rooms/${encodeURIComponent(code)}/submissions`));
        if (res.ok) {
          const json = await res.json();
          const docs = json.documents || [];
          return docs.map((d) => this._unpackDoc(d)).filter(Boolean).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
        }
      } catch (err) {
        console.warn('Firestore getSubmissions fallback local:', err);
      }
      return this.fallbackLocal.getSubmissions(code);
    }

    async deleteSubmission(roomCode, submissionId) {
      const code = String(roomCode || '').trim().toUpperCase();
      await this.fallbackLocal.deleteSubmission(code, submissionId);
      const docPath = `pto_rooms/${encodeURIComponent(code)}/submissions/${encodeURIComponent(submissionId)}`;
      await fetch(this._baseUrl(docPath), { method: 'DELETE' });
    }

    subscribeRoom(roomCode, callback) {
      const code = String(roomCode || '').trim().toUpperCase();
      let active = true;
      const poll = async () => {
        if (!active) return;
        try {
          const subs = await this.getSubmissions(code);
          if (active) callback(subs);
        } catch (_) {}
      };
      poll();
      const timer = setInterval(poll, 5000);
      return () => { active = false; clearInterval(timer); };
    }
  }

  /* ------------------------------------------------------------------------
     STORAGE MANAGER SINGLETON
     ------------------------------------------------------------------------ */
  let currentConfig = loadConfig();
  let currentAdapter = createAdapter(currentConfig);

  function createAdapter(cfg) {
    if (cfg.mode === 'supabase') return new SupabaseAdapter(cfg);
    if (cfg.mode === 'firebase') return new FirebaseFirestoreAdapter(cfg);
    return new LocalStorageAdapter();
  }

  global.PTO.Storage = {
    getConfig() { return Object.assign({}, currentConfig); },
    setConfig(newCfg) {
      currentConfig = Object.assign(loadConfig(), newCfg);
      saveConfig(currentConfig);
      currentAdapter = createAdapter(currentConfig);
      return currentAdapter;
    },
    getAdapter() { return currentAdapter; },
    getLabel() { return currentAdapter.label; },
    saveRoom: (room) => currentAdapter.saveRoom(room),
    getRoom: (code) => currentAdapter.getRoom(code),
    listRooms: () => currentAdapter.listRooms(),
    deleteRoom: (code) => currentAdapter.deleteRoom(code),
    saveSubmission: (code, sub) => currentAdapter.saveSubmission(code, sub),
    getSubmissions: (code) => currentAdapter.getSubmissions(code),
    deleteSubmission: (code, id) => currentAdapter.deleteSubmission(code, id),
    subscribeRoom: (code, cb) => currentAdapter.subscribeRoom(code, cb)
  };
})(window);
