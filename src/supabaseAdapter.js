/* ==========================================================================
   src/supabaseAdapter.js
   Storage Adapter chính cho chế độ Online sử dụng @supabase/supabase-js v2 (CDN):
   - Lưu SUPABASE_URL + SUPABASE_ANON_KEY cục bộ (chặn service_role key để bảo mật)
   - publishRoom(roomPayload, answerKey):
       ghi exam_public (không chứa đáp án) vào bảng `rooms`,
       lưu answerKey cục bộ theo room_code (và bảng `room_keys` nếu GV đã đăng nhập Auth)
   - fetchStudentRoom(roomCode): đọc bảng `rooms` theo room_code
   - upsertDraft(submission) / submitExam(submission):
       nén ảnh Tự luận Phần IV bằng Canvas trước khi ghi,
       upsert theo khóa (room_code, student_code) mỗi 10s và khi nộp bài
   - subscribeRoomSubmissions(roomCode, onChange):
       lắng nghe Realtime `postgres_changes` trên bảng `submissions`
   ========================================================================== */
(function (global) {
  'use strict';

  global.PTO = global.PTO || {};

  const TEACHER_KEYS_PREFIX = 'pto_teacher_key_v1_';

  /**
   * Kiểm tra nhanh JWT của Supabase key: từ chối nếu giáo viên dán nhầm service_role key!
   */
  function isServiceRoleKey(key) {
    try {
      const parts = String(key || '').trim().split('.');
      if (parts.length !== 3) return false;
      const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
      const pad = b64.length % 4 ? b64 + '='.repeat(4 - (b64.length % 4)) : b64;
      const jsonStr = typeof atob === 'function'
        ? atob(pad)
        : Buffer.from(pad, 'base64').toString('utf8');
      const payload = JSON.parse(jsonStr);
      return payload && payload.role === 'service_role';
    } catch (_) {
      return false;
    }
  }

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

  function saveTeacherKeyLocal(roomCode, answerKey) {
    const code = String(roomCode || '').trim().toUpperCase();
    if (!code || !answerKey) return;
    try {
      localStorage.setItem(TEACHER_KEYS_PREFIX + code, JSON.stringify(answerKey));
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

  /**
   * Nén ảnh bài làm Tự luận Phần IV bằng Canvas trước khi ghi lên Supabase
   */
  async function compressSubmissionEssayImages(submission) {
    if (!submission || !submission.answers || !submission.answers.part4) return submission;
    const clone = JSON.parse(JSON.stringify(submission));
    const p4 = clone.answers.part4;
    const hasOptimizer = global.PTO && global.PTO.Parser && typeof global.PTO.Parser.optimizeImageDataUrl === 'function';
    if (!hasOptimizer) return clone;

    const qids = Object.keys(p4);
    for (let i = 0; i < qids.length; i++) {
      const entry = p4[qids[i]];
      if (!entry || !Array.isArray(entry.images) || entry.images.length === 0) continue;
      const compressedList = [];
      for (let j = 0; j < entry.images.length; j++) {
        const src = entry.images[j];
        try {
          const res = await global.PTO.Parser.optimizeImageDataUrl(src, {
            maxWidth: 1280,
            maxHeight: 1280,
            quality: 0.72,
            minBytesToCompress: 25 * 1024
          });
          compressedList.push(res.dataUrl || src);
        } catch (_) {
          compressedList.push(src);
        }
      }
      entry.images = compressedList;
    }
    return clone;
  }

  function extractMissingColumnFromError(error) {
    if (!error) return null;
    const msg = String(error.message || error.details || error.hint || '');
    const code = String(error.code || '');
    const m1 = msg.match(/Could not find the '([^']+)' column of '(?:[^']*\.)?[^']+' in the schema cache/i);
    if (m1) return m1[1];
    const m2 = msg.match(/Could not find the '([^']+)' column/i);
    if (m2) return m2[1];
    const m3 = msg.match(/column\s+["']?([a-zA-Z0-9_]+)["']?\s+of relation\s+["']?(?:[^"'\s]+\.)?[^"'\s]+["']?\s+does not exist/i);
    if (m3) return m3[1];
    const m4 = msg.match(/column\s+(?:[a-zA-Z0-9_]+\.)?([a-zA-Z0-9_]+)\s+does not exist/i);
    if (m4 && (code === '42703' || code === 'PGRST204' || !code)) return m4[1];
    return null;
  }

  function mapRoomRowToAppRoom(row) {
    if (!row) return null;
    const rawExamPublic = row.exam_public || (row.data && (row.data.examPublic || row.data.exam)) || null;
    const metaFromExam = (rawExamPublic && rawExamPublic._roomMeta) || {};
    const metaFromOpts = (row.options && row.options._roomMeta) || {};
    const metaFromData = (row.data && row.data._roomMeta) || {};
    const meta = Object.assign({}, metaFromExam, metaFromOpts, metaFromData);

    // Làm sạch bản sao examPublic trả về cho ứng dụng (giữ nguyên câu hỏi & ảnh)
    let examPublic = rawExamPublic;
    if (examPublic && examPublic._roomMeta) {
      examPublic = Object.assign({}, examPublic);
      delete examPublic._roomMeta;
    }

    const scoreCfg = row.score_config || meta.score_config || (row.data && row.data.scoring) || { part1PerQ: 0.25, part2PerQ: 1.0, part3PerQ: 0.5 };
    const overrides = row.wmf_overrides || meta.wmf_overrides || (row.data && (row.data.wmfOverrides || row.data.slotOverrides)) || {};
    const rawOptions = Object.assign({}, (row.data && row.data.options) || {}, row.options || {});
    delete rawOptions._roomMeta;

    const isOpen = (row.is_open !== undefined && row.is_open !== null)
      ? Boolean(row.is_open)
      : (meta.is_open !== undefined && meta.is_open !== null)
        ? Boolean(meta.is_open)
        : ((row.status || meta.status || (row.data && row.data.status) || 'open') !== 'closed');

    const durationVal = Number(
      row.duration_minutes != null ? row.duration_minutes
        : (row.duration != null ? row.duration
          : (meta.duration_minutes != null ? meta.duration_minutes
            : (row.data && row.data.duration != null ? row.data.duration : 45)))
    ) || 45;

    return {
      code: String(row.room_code || row.code || meta.room_code || '').trim().toUpperCase(),
      title: row.title || meta.title || (row.data && row.data.title) || '',
      duration: durationVal,
      is_open: isOpen,
      status: isOpen ? 'open' : 'closed',
      scoring: {
        part1PerQ: scoreCfg.part1PerQ != null ? Number(scoreCfg.part1PerQ) : 0.25,
        part2PerQ: scoreCfg.part2PerQ != null ? Number(scoreCfg.part2PerQ) : 1.0,
        part3PerQ: scoreCfg.part3PerQ != null ? Number(scoreCfg.part3PerQ) : 0.5
      },
      options: rawOptions,
      examPublic,
      exam: examPublic,
      slotOverrides: overrides,
      wmfOverrides: overrides,
      pipelineMode: meta.pipeline_mode || (examPublic && examPublic._pipelineMode) || '',
      preservedImagesCount: meta.preserved_images_count != null ? Number(meta.preserved_images_count) : null,
      isPublicSanitized: true,
      createdAt: row.created_at ? new Date(row.created_at).getTime() : Date.now(),
      updatedAt: row.updated_at ? new Date(row.updated_at).getTime() : Date.now()
    };
  }

  function mapSubmissionRowToAppSub(row) {
    if (!row) return null;
    const resolvedViolationLog = (row.data && row.data.violation_log !== undefined && row.data.violation_log !== null)
      ? row.data.violation_log
      : (row.violation_log !== undefined && row.violation_log !== null)
        ? row.violation_log
        : ((row.data && row.data.violationLog !== undefined && row.data.violationLog !== null) ? row.data.violationLog : []);

    if (row.data && typeof row.data === 'object') {
      return Object.assign({}, row.data, {
        id: row.student_code || row.data.id,
        studentCode: row.student_code || row.data.studentCode || row.data.id,
        roomCode: row.room_code || row.data.roomCode,
        status: row.status || row.data.status || 'in_progress',
        violations: row.violations != null ? Number(row.violations) : (row.data.violations || 0),
        violationLog: resolvedViolationLog,
        violation_log: resolvedViolationLog,
        updatedAt: row.updated_at ? new Date(row.updated_at).getTime() : (row.data.updatedAt || Date.now())
      });
    }
    return {
      id: row.student_code,
      studentCode: row.student_code,
      roomCode: row.room_code,
      studentName: row.student_name || '',
      className: row.class_name || '',
      status: row.status || 'in_progress',
      violations: Number(row.violations) || 0,
      violationLog: resolvedViolationLog,
      violation_log: resolvedViolationLog,
      answers: row.answers || { part1: {}, part2: {}, part3: {}, part4: {} },
      manualScores: row.manual_scores || {},
      manualFeedback: row.manual_feedback || {},
      updatedAt: row.updated_at ? new Date(row.updated_at).getTime() : Date.now()
    };
  }

  class SupabaseV2Adapter {
    constructor(cfg) {
      this.name = 'supabase';
      this.label = '⚡ Online (Supabase)';
      this.url = String((cfg && cfg.supabaseUrl) || '').trim().replace(/\/+$/, '');
      this.anonKey = String((cfg && cfg.supabaseAnonKey) || '').trim();
      this._client = null;
      this._unsupportedRoomColumns = new Set();
      this._unsupportedSubmissionColumns = new Set();
      this._useLegacyCodeDataSchema = false;
    }

    _getClient() {
      if (!this.url || !this.anonKey) {
        throw new Error('Chưa nhập đầy đủ SUPABASE_URL và SUPABASE_ANON_KEY trong mục ⚙️ Cấu hình.');
      }
      if (isServiceRoleKey(this.anonKey)) {
        throw new Error('Từ chối kết nối: Bạn đang dán nhầm service_role key! Hãy chỉ dùng SUPABASE_ANON_KEY (public anon key).');
      }
      if (this._client) return this._client;
      if (!global.supabase || typeof global.supabase.createClient !== 'function') {
        throw new Error('Thư viện @supabase/supabase-js v2 chưa tải xong từ CDN. Hãy kiểm tra kết nối Internet.');
      }
      this._client = global.supabase.createClient(this.url, this.anonKey, {
        auth: { persistSession: true, autoRefreshToken: false }
      });
      return this._client;
    }

    /**
     * Kiểm tra kết nối nhanh với bảng `rooms` trên Supabase (hỗ trợ cả schema room_code lẫn code/data)
     */
    async testConnection() {
      const client = this._getClient();
      const { error } = await client.from('rooms').select('*').limit(1);
      if (error) {
        throw new Error(`Lỗi kết nối Supabase (${error.code || ''}): ${error.message}. Hãy chắc chắn đã chạy file supabase-schema.sql!`);
      }
      return { ok: true, message: 'Kết nối Supabase thành công (bảng rooms sẵn sàng)!' };
    }

    /**
     * publishRoom(roomPayload, answerKey):
     * - Ghi exam_public (KHÔNG chứa đáp án) vào bảng `rooms`
     * - Tương thích linh hoạt với mọi biến thể schema của public.rooms:
     *   nếu PostgREST báo thiếu cột (VD: "Could not find the 'duration_minutes' column of 'rooms' in the schema cache"),
     *   tự động gom giá trị cột thiếu vào `options._roomMeta` & `exam_public._roomMeta` (hoặc fallback `{ code, data }`) rồi thử lại an toàn.
     * - Lưu answerKey cục bộ theo room_code (và bảng `room_keys` nếu GV đã đăng nhập Supabase Auth)
     */
    async publishRoom(roomPayload, answerKey) {
      const client = this._getClient();
      const roomCode = String(roomPayload.code || roomPayload.room_code || '').trim().toUpperCase();
      const examPublicBase = stripExamForPublic(roomPayload.exam || roomPayload.examPublic);
      const scoreConfig = roomPayload.scoring || roomPayload.score_config || { part1PerQ: 0.25, part2PerQ: 1.0, part3PerQ: 0.5 };
      const overrides = roomPayload.wmfOverrides || roomPayload.slotOverrides || {};
      const durationMinutes = Number(roomPayload.duration || roomPayload.duration_minutes) || 45;
      const isOpen = roomPayload.is_open !== undefined ? Boolean(roomPayload.is_open) : (roomPayload.status !== 'closed');
      const nowIso = new Date().toISOString();

      // 1. Luôn lưu answerKey an toàn cục bộ trên máy GV theo room_code
      if (answerKey) saveTeacherKeyLocal(roomCode, answerKey);

      // Metadata phòng được bảo toàn song song trong JSONB để không bao giờ mất khi bảng rooms thiếu cột tùy chọn
      const parts = (examPublicBase && examPublicBase.parts) || {};
      const mediaInv = (examPublicBase && Array.isArray(examPublicBase.mediaInventory)) ? examPublicBase.mediaInventory : [];
      const roomMeta = {
        room_code: roomCode,
        title: roomPayload.title || '',
        duration_minutes: durationMinutes,
        is_open: isOpen,
        status: isOpen ? 'open' : 'closed',
        score_config: scoreConfig,
        wmf_overrides: overrides,
        pipeline_mode: roomPayload.pipelineMode || (examPublicBase && examPublicBase._pipelineMode) || 'latex_normalized',
        preserved_images_count: mediaInv.filter((m) => m.preservedOriginal !== false).length,
        question_counts: {
          p1: (parts.part1 || []).length,
          p2: (parts.part2 || []).length,
          p3: (parts.part3 || []).length,
          p4: (parts.part4 || []).length
        },
        updated_at: nowIso
      };

      const examPublicWithMeta = examPublicBase
        ? Object.assign({}, examPublicBase, { _roomMeta: roomMeta })
        : { title: roomPayload.title || '', parts: { part1: [], part2: [], part3: [], part4: [] }, _roomMeta: roomMeta };

      const optionsWithMeta = Object.assign({}, roomPayload.options || {}, { _roomMeta: roomMeta });

      const canonicalRow = {
        room_code: roomCode,
        title: roomPayload.title || '',
        duration_minutes: durationMinutes,
        is_open: isOpen,
        status: isOpen ? 'open' : 'closed',
        score_config: scoreConfig,
        options: optionsWithMeta,
        exam_public: examPublicWithMeta,
        wmf_overrides: overrides,
        updated_at: nowIso
      };

      const legacyDataObj = {
        code: roomCode,
        title: roomPayload.title || '',
        duration: durationMinutes,
        duration_minutes: durationMinutes,
        is_open: isOpen,
        status: isOpen ? 'open' : 'closed',
        scoring: scoreConfig,
        options: roomPayload.options || {},
        examPublic: examPublicBase,
        exam: examPublicBase,
        wmfOverrides: overrides,
        slotOverrides: overrides,
        _roomMeta: roomMeta,
        updatedAt: Date.now()
      };

      const adaptedColumns = [];
      let lastError = null;
      let succeededRow = null;

      for (let attempt = 0; attempt < 12; attempt++) {
        let payload;
        let onConflict;

        if (this._useLegacyCodeDataSchema) {
          payload = { code: roomCode, data: legacyDataObj, updated_at: nowIso };
          this._unsupportedRoomColumns.forEach((col) => {
            if (col !== 'code' && col !== 'data') delete payload[col];
          });
          onConflict = 'code';
        } else {
          payload = Object.assign({}, canonicalRow);
          this._unsupportedRoomColumns.forEach((col) => {
            delete payload[col];
          });
          onConflict = 'room_code';
        }

        const { error } = await client.from('rooms').upsert(payload, { onConflict });
        if (!error) {
          succeededRow = Object.assign({}, canonicalRow, payload);
          lastError = null;
          break;
        }

        lastError = error;
        const missingCol = extractMissingColumnFromError(error);
        if (!missingCol) break;

        if (!adaptedColumns.includes(missingCol)) adaptedColumns.push(missingCol);
        this._unsupportedRoomColumns.add(missingCol);

        // Nếu bảng public.rooms dùng schema cũ { code, data } thay vì { room_code, exam_public }
        if (!this._useLegacyCodeDataSchema && (missingCol === 'room_code' || missingCol === 'exam_public')) {
          this._useLegacyCodeDataSchema = true;
          continue;
        }

        // Nếu ngay cả schema legacy cũng thiếu cột bắt buộc 'code' hoặc 'data' thì dừng
        if (this._useLegacyCodeDataSchema && (missingCol === 'code' || missingCol === 'data')) {
          break;
        }
      }

      if (lastError) {
        throw new Error('Lỗi publishRoom lên Supabase: ' + lastError.message);
      }

      // 3. Nếu GV đã đăng nhập Supabase Auth -> lưu dự phòng answerKey lên bảng `room_keys`
      let syncedAnswerKeyCloud = false;
      if (answerKey) {
        try {
          const { data: authData } = await client.auth.getSession();
          if (authData && authData.session && authData.session.user) {
            const { error: keyErr } = await client.from('room_keys').upsert({
              room_code: roomCode,
              answer_key: answerKey,
              updated_at: nowIso
            }, { onConflict: 'room_code' });
            if (!keyErr) syncedAnswerKeyCloud = true;
          }
        } catch (_) {}
      }

      const mapped = mapRoomRowToAppRoom(succeededRow || canonicalRow);
      mapped._syncStatus = {
        synced: true,
        provider: 'supabase',
        adaptedColumns,
        usedLegacySchema: this._useLegacyCodeDataSchema,
        syncedAnswerKeyCloud,
        syncedAt: Date.now()
      };
      return mapped;
    }

    /**
     * fetchStudentRoom(roomCode): đọc đề công khai từ bảng `rooms` theo room_code (fallback code nếu schema cũ)
     */
    async fetchStudentRoom(roomCode) {
      const client = this._getClient();
      const code = String(roomCode || '').trim().toUpperCase();
      const keyCol = this._useLegacyCodeDataSchema ? 'code' : 'room_code';
      let { data, error } = await client
        .from('rooms')
        .select('*')
        .eq(keyCol, code)
        .maybeSingle();

      if (error) {
        const missingCol = extractMissingColumnFromError(error);
        if (missingCol === 'room_code') {
          this._useLegacyCodeDataSchema = true;
          const retry = await client.from('rooms').select('*').eq('code', code).maybeSingle();
          data = retry.data;
          error = retry.error;
        }
      }

      if (error) throw new Error('Lỗi fetchStudentRoom từ Supabase: ' + error.message);
      return mapRoomRowToAppRoom(data);
    }

    async fetchTeacherKeyFromCloud(roomCode) {
      const code = String(roomCode || '').trim().toUpperCase();
      const localKey = loadTeacherKeyLocal(code);
      if (localKey) return localKey;
      try {
        const client = this._getClient();
        const { data: authData } = await client.auth.getSession();
        if (authData && authData.session) {
          const { data } = await client.from('room_keys').select('answer_key').eq('room_code', code).maybeSingle();
          if (data && data.answer_key) {
            saveTeacherKeyLocal(code, data.answer_key);
            return data.answer_key;
          }
        }
      } catch (_) {}
      return null;
    }

    async listRooms() {
      const client = this._getClient();
      const { data, error } = await client
        .from('rooms')
        .select('*')
        .order('updated_at', { ascending: false });
      if (error) throw new Error('Lỗi listRooms từ Supabase: ' + error.message);
      return (data || []).map(mapRoomRowToAppRoom);
    }

    async deleteRoom(roomCode) {
      const client = this._getClient();
      const code = String(roomCode || '').trim().toUpperCase();
      const keyCol = this._useLegacyCodeDataSchema ? 'code' : 'room_code';
      let { error } = await client.from('rooms').delete().eq(keyCol, code);
      if (error && extractMissingColumnFromError(error) === 'room_code') {
        this._useLegacyCodeDataSchema = true;
        const retry = await client.from('rooms').delete().eq('code', code);
        error = retry.error;
      }
      if (error) throw new Error('Lỗi xóa phòng trên Supabase: ' + error.message);
    }

    /**
     * Cập nhật nhanh trạng thái mở/đóng phòng (`is_open` & `status`) trên bảng `rooms`
     * (tự động thích nghi nếu bảng rooms chưa có cột is_open hoặc status)
     */
    async setRoomOpenStatus(roomCode, isOpen) {
      const client = this._getClient();
      const code = String(roomCode || '').trim().toUpperCase();
      const openFlag = Boolean(isOpen);
      const nowIso = new Date().toISOString();

      if (!this._useLegacyCodeDataSchema) {
        const patch = {
          is_open: openFlag,
          status: openFlag ? 'open' : 'closed',
          updated_at: nowIso
        };
        this._unsupportedRoomColumns.forEach((c) => { delete patch[c]; });

        for (let attempt = 0; attempt < 5; attempt++) {
          if (Object.keys(patch).length === 0) break;
          const { error } = await client.from('rooms').update(patch).eq('room_code', code);
          if (!error) {
            return { code, is_open: openFlag, status: openFlag ? 'open' : 'closed' };
          }
          const missingCol = extractMissingColumnFromError(error);
          if (!missingCol) throw new Error('Lỗi cập nhật is_open trên Supabase: ' + error.message);
          this._unsupportedRoomColumns.add(missingCol);
          if (missingCol === 'room_code') {
            this._useLegacyCodeDataSchema = true;
            break;
          }
          delete patch[missingCol];
        }
      }

      // Fallback an toàn: tải phòng hiện tại, cập nhật is_open/status trong metadata và publish lại
      const existing = await this.fetchStudentRoom(code);
      if (!existing) throw new Error('Không tìm thấy phòng ' + code + ' trên Supabase.');
      existing.is_open = openFlag;
      existing.status = openFlag ? 'open' : 'closed';
      await this.publishRoom(existing, null);
      return { code, is_open: openFlag, status: openFlag ? 'open' : 'closed' };
    }

    /**
     * upsertDraft(submission): nén ảnh Tự luận bằng Canvas & upsert theo (room_code, student_code) mỗi 10s
     */
    async upsertDraft(submission) {
      return this._upsertSubmission(submission, submission.status || 'in_progress');
    }

    /**
     * submitExam(submission): nén ảnh Tự luận bằng Canvas & ghi nhận bài nộp chính thức
     */
    async submitExam(submission) {
      const finalStatus = submission.status === 'locked' ? 'locked' : 'submitted';
      return this._upsertSubmission(submission, finalStatus);
    }

    async _upsertSubmission(submission, statusOverride) {
      const client = this._getClient();
      const compressedSub = await compressSubmissionEssayImages(submission);
      const roomCode = String(compressedSub.roomCode || compressedSub.room_code || '').trim().toUpperCase();
      const studentCode = String(compressedSub.studentCode || compressedSub.id || '').trim();
      if (!roomCode || !studentCode) {
        throw new Error('Thiếu room_code hoặc student_code khi lưu bài lên Supabase.');
      }

      const violationLog = Array.isArray(compressedSub.violationLog)
        ? compressedSub.violationLog
        : (Array.isArray(compressedSub.violation_log) ? compressedSub.violation_log : []);

      compressedSub.roomCode = roomCode;
      compressedSub.studentCode = studentCode;
      compressedSub.id = studentCode;
      compressedSub.status = statusOverride || compressedSub.status || 'in_progress';
      compressedSub.violationLog = violationLog;
      compressedSub.violation_log = violationLog;
      compressedSub.updatedAt = Date.now();

      const dataPayload = Object.assign({}, compressedSub, {
        violation_log: violationLog
      });

      const canonicalRow = {
        room_code: roomCode,
        student_code: studentCode,
        student_name: compressedSub.studentName || '',
        class_name: compressedSub.className || '',
        status: compressedSub.status,
        violations: Number(compressedSub.violations) || 0,
        answers: compressedSub.answers || { part1: {}, part2: {}, part3: {}, part4: {} },
        data: dataPayload,
        submitted_at: compressedSub.submittedAt ? new Date(compressedSub.submittedAt).toISOString() : null,
        updated_at: new Date().toISOString()
      };
      // Đảm bảo tuyệt đối KHÔNG bao giờ có key violation_log ở cấp ngoài cùng payload
      delete canonicalRow.violation_log;

      let lastError = null;
      for (let attempt = 0; attempt < 10; attempt++) {
        const payload = Object.assign({}, canonicalRow);
        delete payload.violation_log;
        this._unsupportedSubmissionColumns.forEach((col) => {
          if (col !== 'room_code' && col !== 'student_code' && col !== 'data') {
            delete payload[col];
          }
        });

        const { error } = await client
          .from('submissions')
          .upsert(payload, { onConflict: 'room_code,student_code' });

        if (!error) {
          lastError = null;
          break;
        }
        lastError = error;
        const missingCol = extractMissingColumnFromError(error);
        if (!missingCol || missingCol === 'room_code' || missingCol === 'student_code' || missingCol === 'data') {
          break;
        }
        this._unsupportedSubmissionColumns.add(missingCol);
      }

      if (lastError) {
        throw new Error('Lỗi lưu bài lên Supabase: ' + lastError.message);
      }
      return compressedSub;
    }

    async getSubmissions(roomCode) {
      const client = this._getClient();
      const code = String(roomCode || '').trim().toUpperCase();
      const { data, error } = await client
        .from('submissions')
        .select('*')
        .eq('room_code', code)
        .order('updated_at', { ascending: false });
      if (error) throw new Error('Lỗi đọc danh sách submissions: ' + error.message);
      return (data || []).map(mapSubmissionRowToAppSub);
    }

    async deleteSubmission(roomCode, studentCode) {
      const client = this._getClient();
      const code = String(roomCode || '').trim().toUpperCase();
      const { error } = await client
        .from('submissions')
        .delete()
        .eq('room_code', code)
        .eq('student_code', String(studentCode));
      if (error) throw new Error('Lỗi xóa bài nộp trên Supabase: ' + error.message);
    }

    /**
     * subscribeRoomSubmissions(roomCode, onChange):
     * Lắng nghe Realtime `postgres_changes` trên bảng `submissions` (lọc theo room_code)
     * để cập nhật bảng Theo dõi trực tiếp gần như tức thời.
     */
    subscribeRoomSubmissions(roomCode, onChange) {
      const code = String(roomCode || '').trim().toUpperCase();
      let active = true;
      let channel = null;

      const refreshNow = async () => {
        if (!active) return;
        try {
          const list = await this.getSubmissions(code);
          if (active && typeof onChange === 'function') onChange(list);
        } catch (err) {
          console.warn('Supabase refresh submissions warning:', err.message);
        }
      };

      // Tải danh sách ban đầu ngay lập tức
      refreshNow();

      // Đăng ký Realtime postgres_changes qua @supabase/supabase-js v2
      try {
        const client = this._getClient();
        channel = client
          .channel(`pto-submissions-${code}-${Date.now()}`)
          .on(
            'postgres_changes',
            {
              event: '*',
              schema: 'public',
              table: 'submissions',
              filter: `room_code=eq.${code}`
            },
            () => {
              refreshNow();
            }
          )
          .subscribe();
      } catch (err) {
        console.warn('Supabase Realtime subscribe fallback to polling:', err.message);
      }

      // Polling dự phòng nhẹ mỗi 15s phòng trường hợp dự án Supabase chưa bật Realtime publication
      const backupTimer = setInterval(refreshNow, 15000);

      return () => {
        active = false;
        clearInterval(backupTimer);
        if (channel) {
          try {
            const client = this._getClient();
            client.removeChannel(channel);
          } catch (_) {}
        }
      };
    }
  }

  global.PTO.SupabaseAdapterClass = SupabaseV2Adapter;
  global.PTO.SupabaseHelper = {
    isServiceRoleKey,
    stripExamForPublic,
    extractMissingColumnFromError,
    compressSubmissionEssayImages,
    mapRoomRowToAppRoom,
    mapSubmissionRowToAppSub
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { SupabaseV2Adapter, isServiceRoleKey, stripExamForPublic, extractMissingColumnFromError, mapRoomRowToAppRoom, mapSubmissionRowToAppSub };
  }
})(typeof window !== 'undefined' ? window : globalThis);
