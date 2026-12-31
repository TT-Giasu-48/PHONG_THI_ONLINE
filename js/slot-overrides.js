/* ==========================================================================
   js/slot-overrides.js
   Quản lý metadata cho các slot ảnh/công thức lỗi (.wmf/.emf) và lưu overrides
   riêng theo examId trong localStorage (KHÔNG ghi đè nội dung đề gốc).
   - slotId ổn định: wmf-1, wmf-2, ..., wmf-16, emf-17...
   - Vị trí chính xác: stem | option:A..D | statement:a..d
   - Thay thế động bằng ảnh PNG/JPG/WebP (đã nén Canvas) hoặc công thức LaTeX ($...$ / $$...$$)
   ========================================================================== */
(function (global) {
  'use strict';

  global.PTO = global.PTO || {};

  const OVERRIDE_PREFIX = 'pto_slot_overrides_v1_';

  /**
   * Băm FNV-1a 32-bit nhanh để tạo examId ổn định hoặc nhận diện ảnh .wmf trùng lặp
   */
  function fastHash(str) {
    const s = String(str || '');
    let h = 2166136261 >>> 0;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(36);
  }

  /**
   * Đảm bảo mỗi đề thi có 1 examId ổn định (không đổi khi tải lại cùng file)
   */
  function ensureExamId(exam) {
    if (!exam) return 'exam_default';
    if (exam.examId) return exam.examId;
    const p = exam.parts || {};
    const rep = exam._importReport || {};
    const sig = [
      rep.fileName || '',
      exam.title || '',
      (p.part1 || []).length,
      (p.part2 || []).length,
      (p.part3 || []).length,
      (p.part4 || []).length,
      ((p.part1 || [])[0] && (p.part1[0].text || '').slice(0, 40)) || ''
    ].join('|');
    exam.examId = 'exam_' + fastHash(sig);
    return exam.examId;
  }

  function storageKey(examId) {
    return OVERRIDE_PREFIX + String(examId || 'default');
  }

  /**
   * Đọc bản ghi overrides theo examId từ localStorage
   */
  function getOverrides(examId) {
    if (!examId) return {};
    try {
      const raw = localStorage.getItem(storageKey(examId));
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      return (parsed && parsed.slots) ? parsed.slots : {};
    } catch (_) {
      return {};
    }
  }

  function _saveSlotsMap(examId, slotsMap) {
    if (!examId) return;
    try {
      localStorage.setItem(storageKey(examId), JSON.stringify({
        examId,
        updatedAt: Date.now(),
        slots: slotsMap
      }));
    } catch (err) {
      if (err && err.name === 'QuotaExceededError') {
        throw new Error('Bộ nhớ localStorage đã đầy khi lưu ảnh thay thế! Hãy giảm bớt ảnh hoặc chuyển sang nhập LaTeX.');
      }
      throw err;
    }
  }

  /**
   * Lưu override cho 1 slotId cụ thể (không sửa đề gốc)
   */
  function setSlotOverride(examId, slotId, entry) {
    const slots = getOverrides(examId);
    slots[slotId] = Object.assign({
      type: 'latex', // 'latex' | 'image'
      value: '',
      updatedAt: Date.now()
    }, entry, { updatedAt: Date.now() });
    _saveSlotsMap(examId, slots);
    return slots[slotId];
  }

  /**
   * Lưu hàng loạt override cho nhiều slotId (VD: nút "Áp dụng cho toàn bộ đề")
   */
  function setMultipleOverrides(examId, slotIds, entry) {
    const slots = getOverrides(examId);
    const now = Date.now();
    (slotIds || []).forEach((sid) => {
      if (!sid) return;
      slots[sid] = Object.assign({
        type: 'latex',
        value: ''
      }, entry, { updatedAt: now });
    });
    _saveSlotsMap(examId, slots);
    return slots;
  }

  /**
   * Xóa override của 1 slotId (khôi phục về trạng thái gốc chưa sửa)
   */
  function removeSlotOverride(examId, slotId) {
    const slots = getOverrides(examId);
    delete slots[slotId];
    _saveSlotsMap(examId, slots);
    return slots;
  }

  /**
   * Chuẩn hóa chuỗi LaTeX người dùng nhập: tự bọc $...$ nếu chưa có delimiter
   */
  function normalizeLatexInput(raw) {
    const t = String(raw || '').trim();
    if (!t) return '';
    if (/^\$\$[\s\S]*\$\$$/.test(t) || /^\$[\s\S]*\$$/.test(t) || /^\\\([\s\S]*\\\)$/.test(t) || /^\\\[[\s\S]*\\\]$/.test(t)) {
      return t;
    }
    return `$${t}$`;
  }

  /**
   * Trích xuất toàn bộ metadata các slot lỗi (.wmf/.emf) nằm trong 1 đoạn HTML
   */
  function parseSlotsInHtml(html, metaBase) {
    const list = [];
    if (!html || !String(html).includes('data-missing-media')) return list;
    const regex = /<span\b[^>]*\bdata-missing-media=["']([^"']+)["'][^>]*>[\s\S]*?<\/span>/gi;
    let m;
    while ((m = regex.exec(String(html))) !== null) {
      const tag = m[0];
      const fmt = m[1] || 'WMF';
      const sidMatch = tag.match(/\bdata-slot-id=["']([^"']+)["']/i);
      const ctMatch = tag.match(/\bdata-content-type=["']([^"']+)["']/i);
      const hashMatch = tag.match(/\bdata-media-hash=["']([^"']+)["']/i);
      const slotId = sidMatch ? sidMatch[1] : `${fmt.toLowerCase()}-${list.length + 1}`;
      list.push(Object.assign({}, metaBase, {
        slotId,
        format: fmt.toUpperCase(),
        contentType: ctMatch ? ctMatch[1] : (fmt.toUpperCase() === 'EMF' ? 'image/x-emf' : 'image/x-wmf'),
        mediaHash: hashMatch ? hashMatch[1] : ''
      }));
    }
    return list;
  }

  /**
   * Quét toàn bộ đề thi để sinh bảng metadata đầy đủ cho từng slot lỗi:
   * { slotId, qid, partLabel, questionNumber, location ('stem' | 'option:A..D' | 'statement:a..d'), contentType, format, mediaHash }
   */
  function extractExamErrorSlots(exam) {
    const slots = [];
    if (!exam || !exam.parts) return slots;
    const p = exam.parts;

    (p.part1 || []).forEach((q, i) => {
      slots.push.apply(slots, parseSlotsInHtml(q.text, { qid: q.id, partKey: 'part1', partLabel: 'Phần I', questionNumber: i + 1, location: 'stem' }));
      (q.options || []).forEach((op) => {
        slots.push.apply(slots, parseSlotsInHtml(op.text, { qid: q.id, partKey: 'part1', partLabel: 'Phần I', questionNumber: i + 1, location: 'option:' + op.key }));
      });
    });

    (p.part2 || []).forEach((q, i) => {
      slots.push.apply(slots, parseSlotsInHtml(q.text, { qid: q.id, partKey: 'part2', partLabel: 'Phần II', questionNumber: i + 1, location: 'stem' }));
      (q.statements || []).forEach((st) => {
        slots.push.apply(slots, parseSlotsInHtml(st.text, { qid: q.id, partKey: 'part2', partLabel: 'Phần II', questionNumber: i + 1, location: 'statement:' + st.key }));
      });
    });

    (p.part3 || []).forEach((q, i) => {
      slots.push.apply(slots, parseSlotsInHtml(q.text, { qid: q.id, partKey: 'part3', partLabel: 'Phần III', questionNumber: i + 1, location: 'stem' }));
    });

    (p.part4 || []).forEach((q, i) => {
      slots.push.apply(slots, parseSlotsInHtml(q.text, { qid: q.id, partKey: 'part4', partLabel: 'Phần IV', questionNumber: i + 1, location: 'stem' }));
    });

    exam.errorSlots = slots;
    return slots;
  }

  /**
   * Thay thế động các placeholder <span data-missing-media ... data-slot-id="..."> bằng override hợp lệ
   * (ảnh Base64 hoặc LaTeX) khi hiển thị hoặc kiểm tra cảnh báo — KHÔNG làm thay đổi đề gốc.
   */
  function resolveExamHtml(examId, html, externalOverridesMap) {
    if (!html || !String(html).includes('data-missing-media')) return html || '';
    const localMap = examId ? getOverrides(examId) : {};
    const overrides = externalOverridesMap ? Object.assign({}, externalOverridesMap, localMap) : localMap;
    if (!overrides || Object.keys(overrides).length === 0) return html;

    return String(html).replace(
      /<span\b[^>]*\bdata-missing-media=["'][^"']+["'][^>]*>[\s\S]*?<\/span>/gi,
      (fullMatch) => {
        const sidMatch = fullMatch.match(/\bdata-slot-id=["']([^"']+)["']/i);
        if (!sidMatch) return fullMatch;
        const slotId = sidMatch[1];
        const ov = overrides[slotId];
        if (!ov || !ov.value) return fullMatch;

        if (ov.type === 'image' && String(ov.value).startsWith('data:image/')) {
          return `<img class="exam-media-img resolved-img-slot" data-resolved-slot="${slotId}" src="${ov.value}" alt="Ảnh thay thế ${slotId}" style="display:block;margin:8px auto;max-width:100%;height:auto;" />`;
        }
        if (ov.type === 'latex') {
          const tex = normalizeLatexInput(ov.value);
          return `<span class="resolved-latex-slot" data-resolved-slot="${slotId}">${tex}</span>`;
        }
        return fullMatch;
      }
    );
  }

  function formatLocationLabel(location) {
    if (!location || location === 'stem') return 'Đề câu hỏi (stem)';
    if (location.startsWith('option:')) return `Đáp án ${location.slice(7)} (${location})`;
    if (location.startsWith('statement:')) return `Ý ${location.slice(10)}) (${location})`;
    return location;
  }

  global.PTO.SlotOverrides = {
    fastHash,
    ensureExamId,
    getOverrides,
    setSlotOverride,
    setMultipleOverrides,
    removeSlotOverride,
    normalizeLatexInput,
    parseSlotsInHtml,
    extractExamErrorSlots,
    resolveExamHtml,
    formatLocationLabel
  };
})(typeof window !== 'undefined' ? window : globalThis);
