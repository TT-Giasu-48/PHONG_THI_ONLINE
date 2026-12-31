/* ==========================================================================
   src/storageAdapter.js
   Lớp lưu trữ thống nhất cho chế độ Offline (localStorage) & Online (Supabase / Firebase):
   - Giao diện chuẩn:
     * createRoom(roomPayload)          -> tách examPublic (không chứa answerKey) lưu vào rooms/{roomId},
                                           lưu riêng answerKey cục bộ (và bảng riêng GV khi Online)
     * getPublicRoom(roomCode)          -> đọc đề công khai (không có đáp án) cho Học sinh
     * getRoomForTeacher(roomCode)      -> ghép lại answerKey riêng của GV để tự chấm điểm
     * saveDraft(roomCode, submission)  -> lưu nháp 10s + đồng bộ tiến độ & cảnh báo chuyển tab
     * submitExam(roomCode, submission) -> nộp bài chính thức lên submissions
     * subscribeSubmissions(roomCode, cb) -> theo dõi bài nộp & vi phạm realtime
   - Giữ tương thích ngược với các tên hàm cũ (saveRoom, getRoom, listRooms, deleteRoom, saveSubmission, getSubmissions, deleteSubmission, subscribeRoom).
   ========================================================================== */
(function (global) {
  'use strict';

  global.PTO = global.PTO || {};

  const CONFIG_KEY = 'pto_storage_config_v1';
  const ROOMS_KEY = 'pto_rooms_v1';
  const TEACHER_KEYS_PREFIX = 'pto_teacher_key_v1_';
  const SUB_PREFIX = 'pto_subs_v1_';
  const CHANNEL_NAME = 'pto_realtime_sync_v1';

  /* ------------------------------------------------------------------------
     CẤU HÌNH ADAPTER (local | supabase | firebase) + HỖ TRỢ #cfg= TRONG LINK THI
     ------------------------------------------------------------------------ */
  function loadConfig() {
    let base = {
      mode: 'local', // 'local' | 'supabase' | 'firebase'
      supabaseUrl: '',
      supabaseAnonKey: '',
      firebaseProjectId: '',
      firebaseApiKey: ''
    };
    try {
      const raw = localStorage.getItem(CONFIG_KEY);
      if (raw) base = Object.assign(base, JSON.parse(raw));
    } catch (_) {}

    // Nếu giáo viên chia sẻ link online có đính kèm cấu hình công khai trong hash (#cfg=base64)
    try {
      if (typeof window !== 'undefined' && window.location && window.location.hash) {
        const m = window.location.hash.match(/cfg=([^&]+)/);
        if (m && m[1]) {
          const decoded = JSON.parse(decodeURIComponent(escape(atob(decodeURIComponent(m[1])))));
          if (decoded && (decoded.mode === 'supabase' || decoded.mode === 'firebase')) {
            base = Object.assign(base, decoded);
          }
        }
      }
    } catch (_) {}

    return base;
  }

  function saveConfig(cfg) {
    localStorage.setItem(CONFIG_KEY, JSON.stringify(cfg));
  }

  /* ------------------------------------------------------------------------
     TÁCH examPublic (KHÔNG CHỨA answerKey) & LƯU RIÊNG answerKey CHO GIÁO VIÊN
     ------------------------------------------------------------------------ */
  function stripExamForPublic(exam) {
    if (!exam) return null;
    const copy = JSON.parse(JSON.stringify(exam));
    const p = copy.parts || {};
    (p.part1 || []).forEach((q) => { q.answer = ''; });
    (p.part2 || []).forEach((q) => {
      (q.statements || []).forEach((st) => { st.answer = null; });
    });
    (p.part3 || []).forEach((q) => { q.answer = ''; });
    (p.part4 || []).forEach((q) => { q.rubric = ''; });
    delete copy.answerKeySection;
    delete copy._parserWarnings;
    return copy;
  }

  function extractTeacherPrivateKey(room) {
    const exam = (room && room.exam) || { parts: {} };
    const p = exam.parts || {};
    return {
      roomCode: String((room && room.code) || '').trim().toUpperCase(),
      examId: exam.examId || '',
      updatedAt: Date.now(),
      scoring: room.scoring || { part1PerQ: 0.25, part2PerQ: 1.0, part3PerQ: 0.5 },
      part1: (p.part1 || []).reduce((acc, q) => { if (q.answer) acc[q.id] = q.answer; return acc; }, {}),
      part2: (p.part2 || []).reduce((acc, q) => {
        const map = {};
        (q.statements || []).forEach((st) => {
          if (st.answer === true || st.answer === false) map[st.key] = st.answer;
        });
        if (Object.keys(map).length) acc[q.id] = map;
        return acc;
      }, {}),
      part3: (p.part3 || []).reduce((acc, q) => { if (q.answer) acc[q.id] = q.answer; return acc; }, {}),
      part4Rubrics: (p.part4 || []).reduce((acc, q) => { if (q.rubric) acc[q.id] = q.rubric; return acc; }, {})
    };
  }

  function saveTeacherKeyLocal(roomCode, privateKeyObj) {
    const code = String(roomCode || '').trim().toUpperCase();
    if (!code) return;
    try {
      localStorage.setItem(TEACHER_KEYS_PREFIX + code, JSON.stringify(privateKeyObj));
    } catch (_) {}
  }

  function loadTeacherKeyLocal(roomCode) {
    const code = String(roomCode || '').trim().toUpperCase();
    if (!code) return null;
    try {
      const raw = localStorage.getItem(TEACHER_KEYS_PREFIX + code);
      return raw ? JSON.parse(raw) : null;
    } catch (_) {
      return null;
    }
  }

  function deleteTeacherKeyLocal(roomCode) {
    const code = String(roomCode || '').trim().toUpperCase();
    try { localStorage.removeItem(TEACHER_KEYS_PREFIX + code); } catch (_) {}
  }

  function mergeTeacherKeyIntoRoom(room, keyObj) {
    if (!room) return null;
    const merged = JSON.parse(JSON.stringify(room));
    // Khôi phục exam từ examPublic nếu lưu ở dạng tách riêng
    if (!merged.exam && merged.examPublic) {
      merged.exam = JSON.parse(JSON.stringify(merged.examPublic));
    }
    if (!keyObj || !merged.exam || !merged.exam.parts) return merged;
    const p = merged.exam.parts;
    (p.part1 || []).forEach((q) => {
      if (!q.answer && keyObj.part1 && keyObj.part1[q.id]) q.answer = keyObj.part1[q.id];
    });
    (p.part2 || []).forEach((q) => {
      const kMap = keyObj.part2 && keyObj.part2[q.id];
      if (kMap) {
        (q.statements || []).forEach((st) => {
          if (st.answer !== true && st.answer !== false && typeof kMap[st.key] === 'boolean') {
            st.answer = kMap[st.key];
          }
        });
      }
    });
    (p.part3 || []).forEach((q) => {
      if (!q.answer && keyObj.part3 && keyObj.part3[q.id]) q.answer = keyObj.part3[q.id];
    });
    (p.part4 || []).forEach((q) => {
      if (!q.rubric && keyObj.part4Rubrics && keyObj.part4Rubrics[q.id]) q.rubric = keyObj.part4Rubrics[q.id];
    });
    return merged;
  }

  function buildPublicRoomPayload(room) {
    const examPublic = stripExamForPublic(room.exam || room.examPublic);
    const isOpen = (room.is_open !== undefined && room.is_open !== null)
      ? Boolean(room.is_open)
      : (room.status !== 'closed');
    const pub = {
      code: String(room.code || '').trim().toUpperCase(),
      title: room.title || '',
      duration: Number(room.duration) || 45,
      is_open: isOpen,
      status: isOpen ? 'open' : 'closed',
      createdAt: room.createdAt || Date.now(),
      updatedAt: Date.now(),
      scoring: room.scoring || { part1PerQ: 0.25, part2PerQ: 1.0, part3PerQ: 0.5 },
      options: room.options || {},
      examPublic,
      exam: examPublic, // Giữ tương thích với giao diện Student đang đọc room.exam
      slotOverrides: room.slotOverrides || room.wmfOverrides || {},
      wmfOverrides: room.wmfOverrides || room.slotOverrides || {},
      isPublicSanitized: true
    };
    return pub;
  }

  /* ------------------------------------------------------------------------
     1. LOCAL STORAGE ADAPTER (Mặc định - Offline / BroadcastChannel)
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
      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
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
      try { return JSON.parse(localStorage.getItem(ROOMS_KEY) || '{}'); } catch (_) { return {}; }
    }

    _writeRoomsMap(map) {
      try {
        localStorage.setItem(ROOMS_KEY, JSON.stringify(map));
      } catch (err) {
        if (err && err.name === 'QuotaExceededError') {
          throw new Error('Bộ nhớ trình duyệt (localStorage) đã đầy! Hãy xóa bớt phòng thi cũ hoặc giảm dung lượng ảnh.');
        }
        throw err;
      }
    }

    async createRoom(room) {
      const code = String(room.code || '').trim().toUpperCase();
      room.code = code;
      // Lưu riêng answerKey cho giáo viên
      const privateKey = extractTeacherPrivateKey(room);
      saveTeacherKeyLocal(code, privateKey);

      const map = this._readRoomsMap();
      const publicRoom = buildPublicRoomPayload(room);
      map[code] = publicRoom;
      this._writeRoomsMap(map);
      this._broadcast(code, 'room_updated');
      const merged = mergeTeacherKeyIntoRoom(publicRoom, privateKey);
      merged._syncStatus = {
        synced: true,
        provider: 'local',
        adaptedColumns: [],
        usedLegacySchema: false,
        syncedAt: Date.now()
      };
      return merged;
    }

    async getPublicRoom(roomCode) {
      const code = String(roomCode || '').trim().toUpperCase();
      const map = this._readRoomsMap();
      const raw = map[code];
      if (!raw) return null;
      return buildPublicRoomPayload(raw);
    }

    async getRoomForTeacher(roomCode) {
      const code = String(roomCode || '').trim().toUpperCase();
      const map = this._readRoomsMap();
      const raw = map[code];
      if (!raw) return null;
      const key = loadTeacherKeyLocal(code);
      return mergeTeacherKeyIntoRoom(raw, key);
    }

    async listRooms() {
      const map = this._readRoomsMap();
      return Object.values(map)
        .map((r) => mergeTeacherKeyIntoRoom(r, loadTeacherKeyLocal(r.code)))
        .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    }

    async deleteRoom(roomCode) {
      const code = String(roomCode || '').trim().toUpperCase();
      const map = this._readRoomsMap();
      delete map[code];
      this._writeRoomsMap(map);
      deleteTeacherKeyLocal(code);
      localStorage.removeItem(SUB_PREFIX + code);
      this._broadcast(code, 'room_deleted');
    }

    async setRoomOpenStatus(roomCode, isOpen) {
      const code = String(roomCode || '').trim().toUpperCase();
      const openFlag = Boolean(isOpen);
      const map = this._readRoomsMap();
      if (!map[code]) throw new Error('Không tìm thấy phòng thi ' + code);
      map[code].is_open = openFlag;
      map[code].status = openFlag ? 'open' : 'closed';
      map[code].updatedAt = Date.now();
      this._writeRoomsMap(map);
      this._broadcast(code, 'room_status_changed');
      return mergeTeacherKeyIntoRoom(map[code], loadTeacherKeyLocal(code));
    }

    async saveDraft(roomCode, submission) {
      return this._writeSubmission(roomCode, submission);
    }

    async submitExam(roomCode, submission) {
      return this._writeSubmission(roomCode, submission);
    }

    async _writeSubmission(roomCode, submission) {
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

    subscribeSubmissions(roomCode, callback) {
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
     2. SUPABASE V2 BRIDGE ADAPTER (Ủy quyền cho src/supabaseAdapter.js dùng @supabase/supabase-js v2 + Realtime,
        giữ LocalStorageAdapter làm fallback dự phòng khi Offline)
     ------------------------------------------------------------------------ */
  class SupabaseAdapter {
    constructor(cfg) {
      this.name = 'supabase';
      this.label = '⚡ Online (Supabase)';
      this.cfg = cfg || {};
      this.fallbackLocal = new LocalStorageAdapter();
      this.v2 = global.PTO && global.PTO.SupabaseAdapterClass
        ? new global.PTO.SupabaseAdapterClass(this.cfg)
        : null;
    }

    _requireV2() {
      if (!this.v2 && global.PTO && global.PTO.SupabaseAdapterClass) {
        this.v2 = new global.PTO.SupabaseAdapterClass(this.cfg);
      }
      if (!this.v2) throw new Error('Module src/supabaseAdapter.js chưa được nạp.');
      return this.v2;
    }

    async testConnection() {
      return this._requireV2().testConnection();
    }

    async createRoom(room) {
      const code = String(room.code || '').trim().toUpperCase();
      room.code = code;
      const privateKey = extractTeacherPrivateKey(room);
      // 1. Lưu dự phòng localStorage + lưu khóa riêng GV
      saveTeacherKeyLocal(code, privateKey);
      await this.fallbackLocal.createRoom(room);
      // 2. Đẩy exam_public (KHÔNG có đáp án) lên bảng `rooms` qua Supabase v2
      const pubRoom = await this._requireV2().publishRoom(room, privateKey);
      const merged = mergeTeacherKeyIntoRoom(pubRoom, privateKey);
      if (pubRoom && pubRoom._syncStatus) merged._syncStatus = pubRoom._syncStatus;
      return merged;
    }

    async getPublicRoom(roomCode) {
      const code = String(roomCode || '').trim().toUpperCase();
      try {
        const pub = await this._requireV2().fetchStudentRoom(code);
        if (pub) return pub;
      } catch (err) {
        console.warn('Supabase fetchStudentRoom fallback local:', err.message);
      }
      return this.fallbackLocal.getPublicRoom(code);
    }

    async getRoomForTeacher(roomCode) {
      const code = String(roomCode || '').trim().toUpperCase();
      const pub = await this.getPublicRoom(code);
      if (!pub) return null;
      let keyObj = loadTeacherKeyLocal(code);
      if (!keyObj) {
        try { keyObj = await this._requireV2().fetchTeacherKeyFromCloud(code); } catch (_) {}
      }
      return mergeTeacherKeyIntoRoom(pub, keyObj);
    }

    async listRooms() {
      try {
        const list = await this._requireV2().listRooms();
        if (Array.isArray(list)) {
          return list.map((r) => mergeTeacherKeyIntoRoom(r, loadTeacherKeyLocal(r.code)));
        }
      } catch (err) {
        console.warn('Supabase listRooms fallback local:', err.message);
      }
      return this.fallbackLocal.listRooms();
    }

    async deleteRoom(roomCode) {
      const code = String(roomCode || '').trim().toUpperCase();
      await this.fallbackLocal.deleteRoom(code);
      await this._requireV2().deleteRoom(code);
    }

    async setRoomOpenStatus(roomCode, isOpen) {
      const code = String(roomCode || '').trim().toUpperCase();
      const openFlag = Boolean(isOpen);
      try { await this.fallbackLocal.setRoomOpenStatus(code, openFlag); } catch (_) {}
      await this._requireV2().setRoomOpenStatus(code, openFlag);
      return { code, is_open: openFlag, status: openFlag ? 'open' : 'closed' };
    }

    async saveDraft(roomCode, submission) {
      const code = String(roomCode || '').trim().toUpperCase();
      submission.roomCode = code;
      submission.studentCode = submission.studentCode || submission.id;
      await this.fallbackLocal.saveDraft(code, submission);
      return this._requireV2().upsertDraft(submission);
    }

    async submitExam(roomCode, submission) {
      const code = String(roomCode || '').trim().toUpperCase();
      submission.roomCode = code;
      submission.studentCode = submission.studentCode || submission.id;
      await this.fallbackLocal.submitExam(code, submission);
      return this._requireV2().submitExam(submission);
    }

    async getSubmissions(roomCode) {
      const code = String(roomCode || '').trim().toUpperCase();
      try {
        const list = await this._requireV2().getSubmissions(code);
        if (Array.isArray(list)) return list;
      } catch (err) {
        console.warn('Supabase getSubmissions fallback local:', err.message);
      }
      return this.fallbackLocal.getSubmissions(code);
    }

    async deleteSubmission(roomCode, submissionId) {
      await this.fallbackLocal.deleteSubmission(roomCode, submissionId);
      await this._requireV2().deleteSubmission(roomCode, submissionId);
    }

    subscribeSubmissions(roomCode, callback) {
      const code = String(roomCode || '').trim().toUpperCase();
      try {
        return this._requireV2().subscribeRoomSubmissions(code, callback);
      } catch (err) {
        console.warn('Supabase subscribeRoomSubmissions fallback local:', err.message);
        return this.fallbackLocal.subscribeSubmissions(code, callback);
      }
    }
  }

  /* ------------------------------------------------------------------------
     3. FIREBASE FIRESTORE REST ADAPTER (Online - tách rooms/{roomId} & room_keys/{roomId})
     ------------------------------------------------------------------------ */
  class FirebaseFirestoreAdapter {
    constructor(cfg) {
      this.name = 'firebase';
      this.label = '🔥 Online (Firebase)';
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
          const v = extraFields[k];
          if (typeof v === 'number') fields[k] = { integerValue: String(Math.round(v)) };
          else fields[k] = { stringValue: String(v) };
        });
      }
      return { fields };
    }

    _unpackDoc(doc) {
      if (!doc || !doc.fields || !doc.fields.payload) return null;
      try { return JSON.parse(doc.fields.payload.stringValue); } catch (_) { return null; }
    }

    async createRoom(room) {
      const code = String(room.code || '').trim().toUpperCase();
      room.code = code;
      const privateKey = extractTeacherPrivateKey(room);
      const publicRoom = buildPublicRoomPayload(room);

      // 1. Lưu answerKey riêng cục bộ trên máy GV
      saveTeacherKeyLocal(code, privateKey);
      await this.fallbackLocal.createRoom(room);

      // 2. CHỈ lưu examPublic (không chứa answerKey) vào rooms/{roomId}
      const res = await fetch(this._baseUrl('rooms/' + encodeURIComponent(code)), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(this._packDoc(publicRoom, { code, status: publicRoom.status }))
      });
      if (!res.ok) throw new Error('Lỗi lưu phòng lên Firestore (' + res.status + ')');

      return mergeTeacherKeyIntoRoom(publicRoom, privateKey);
    }

    async getPublicRoom(roomCode) {
      const code = String(roomCode || '').trim().toUpperCase();
      try {
        const res = await fetch(this._baseUrl('rooms/' + encodeURIComponent(code)));
        if (res.ok) {
          const doc = await res.json();
          const parsed = this._unpackDoc(doc);
          if (parsed) return buildPublicRoomPayload(parsed);
        }
      } catch (err) {
        console.warn('Firestore getPublicRoom fallback local:', err);
      }
      return this.fallbackLocal.getPublicRoom(code);
    }

    async getRoomForTeacher(roomCode) {
      const code = String(roomCode || '').trim().toUpperCase();
      const pub = await this.getPublicRoom(code);
      if (!pub) return null;
      return mergeTeacherKeyIntoRoom(pub, loadTeacherKeyLocal(code));
    }

    async listRooms() {
      try {
        const res = await fetch(this._baseUrl('rooms'));
        if (res.ok) {
          const json = await res.json();
          const docs = json.documents || [];
          return docs
            .map((d) => this._unpackDoc(d))
            .filter(Boolean)
            .map((r) => mergeTeacherKeyIntoRoom(r, loadTeacherKeyLocal(r.code)))
            .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
        }
      } catch (err) {
        console.warn('Firestore listRooms fallback local:', err);
      }
      return this.fallbackLocal.listRooms();
    }

    async deleteRoom(roomCode) {
      const code = String(roomCode || '').trim().toUpperCase();
      await this.fallbackLocal.deleteRoom(code);
      await fetch(this._baseUrl('rooms/' + encodeURIComponent(code)), { method: 'DELETE' });
    }

    async setRoomOpenStatus(roomCode, isOpen) {
      const code = String(roomCode || '').trim().toUpperCase();
      const openFlag = Boolean(isOpen);
      const room = await this.getRoomForTeacher(code);
      if (!room) throw new Error('Không tìm thấy phòng ' + code);
      room.is_open = openFlag;
      room.status = openFlag ? 'open' : 'closed';
      return this.createRoom(room);
    }

    async saveDraft(roomCode, submission) {
      return this._patchSubmission(roomCode, submission);
    }

    async submitExam(roomCode, submission) {
      return this._patchSubmission(roomCode, submission);
    }

    async _patchSubmission(roomCode, submission) {
      const code = String(roomCode || '').trim().toUpperCase();
      submission.updatedAt = Date.now();
      await this.fallbackLocal.saveDraft(code, submission);
      const docPath = `rooms/${encodeURIComponent(code)}/submissions/${encodeURIComponent(submission.id)}`;
      const res = await fetch(this._baseUrl(docPath), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(this._packDoc(submission, {
          roomCode: code,
          status: submission.status || 'in_progress',
          violations: Number(submission.violations) || 0
        }))
      });
      if (!res.ok) throw new Error('Lỗi lưu bài nộp lên Firestore (' + res.status + ')');
      return submission;
    }

    async getSubmissions(roomCode) {
      const code = String(roomCode || '').trim().toUpperCase();
      try {
        const res = await fetch(this._baseUrl(`rooms/${encodeURIComponent(code)}/submissions`));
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
      const docPath = `rooms/${encodeURIComponent(code)}/submissions/${encodeURIComponent(submissionId)}`;
      await fetch(this._baseUrl(docPath), { method: 'DELETE' });
    }

    subscribeSubmissions(roomCode, callback) {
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
     HELPER TẠO LINK THI TRỰC TUYẾN CHO HỌC SINH (?mode=student&room=XXXXXX)
     ------------------------------------------------------------------------ */
  function buildStudentShareUrl(roomCode, includeCloudConfigHash) {
    const code = String(roomCode || '').trim().toUpperCase();
    const base = (typeof window !== 'undefined' && window.location)
      ? (window.location.origin === 'null' ? window.location.href.split('?')[0].split('#')[0] : (window.location.origin + window.location.pathname))
      : 'index.html';
    let url = `${base}?mode=student&room=${encodeURIComponent(code)}`;

    const cfg = currentConfig;
    if (includeCloudConfigHash && cfg && (cfg.mode === 'supabase' || cfg.mode === 'firebase')) {
      const pubCfg = cfg.mode === 'supabase'
        ? { mode: 'supabase', supabaseUrl: cfg.supabaseUrl, supabaseAnonKey: cfg.supabaseAnonKey }
        : { mode: 'firebase', firebaseProjectId: cfg.firebaseProjectId, firebaseApiKey: cfg.firebaseApiKey };
      try {
        const encoded = encodeURIComponent(btoa(unescape(encodeURIComponent(JSON.stringify(pubCfg)))));
        url += `#cfg=${encoded}`;
      } catch (_) {}
    }
    return url;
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

  const StorageAPI = {
    getConfig() { return Object.assign({}, currentConfig); },
    setConfig(newCfg) {
      currentConfig = Object.assign(loadConfig(), newCfg);
      saveConfig(currentConfig);
      currentAdapter = createAdapter(currentConfig);
      return currentAdapter;
    },
    getAdapter() { return currentAdapter; },
    getMode() { return currentAdapter.name; },
    isOnlineMode() { return currentAdapter.name === 'supabase' || currentAdapter.name === 'firebase'; },
    getLabel() { return currentAdapter.label; },
    buildStudentShareUrl,
    stripExamForPublic,
    extractTeacherPrivateKey,
    mergeTeacherKeyIntoRoom,

    // Giao diện thống nhất mới + alias khớp supabaseAdapter.js
    createRoom: (room) => currentAdapter.createRoom(room),
    setRoomOpenStatus: (code, isOpen) => currentAdapter.setRoomOpenStatus(code, isOpen),
    publishRoom: (room, answerKey) => (currentAdapter.v2 ? currentAdapter.v2.publishRoom(room, answerKey) : currentAdapter.createRoom(room)),
    getPublicRoom: (code) => currentAdapter.getPublicRoom(code),
    fetchStudentRoom: (code) => currentAdapter.getPublicRoom(code),
    getRoomForTeacher: (code) => currentAdapter.getRoomForTeacher(code),
    saveDraft: (code, sub) => currentAdapter.saveDraft(code, sub),
    upsertDraft: (sub) => currentAdapter.saveDraft(sub.roomCode || sub.room_code, sub),
    submitExam: (code, sub) => currentAdapter.submitExam(code, sub),
    subscribeSubmissions: (code, cb) => currentAdapter.subscribeSubmissions(code, cb),
    subscribeRoomSubmissions: (code, cb) => currentAdapter.subscribeSubmissions(code, cb),
    testSupabaseConnection: async (url, anonKey) => {
      if (!global.PTO.SupabaseAdapterClass) throw new Error('Module src/supabaseAdapter.js chưa sẵn sàng.');
      const tester = new global.PTO.SupabaseAdapterClass({ supabaseUrl: url, supabaseAnonKey: anonKey });
      return tester.testConnection();
    },

    // Giữ tương thích ngược cho toàn bộ module hiện có
    saveRoom: (room) => currentAdapter.createRoom(room),
    getRoom: (code) => currentAdapter.getRoomForTeacher(code),
    listRooms: () => currentAdapter.listRooms(),
    deleteRoom: (code) => currentAdapter.deleteRoom(code),
    saveSubmission: (code, sub) => currentAdapter.saveDraft(code, sub),
    getSubmissions: (code) => currentAdapter.getSubmissions(code),
    deleteSubmission: (code, id) => currentAdapter.deleteSubmission(code, id),
    subscribeRoom: (code, cb) => currentAdapter.subscribeSubmissions(code, cb)
  };

  global.PTO.Storage = StorageAPI;
  global.PTO.StorageAdapter = StorageAPI;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = StorageAPI;
  }
})(typeof window !== 'undefined' ? window : globalThis);
