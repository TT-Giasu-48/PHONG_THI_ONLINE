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
   * Chuẩn hóa nhãn nguồn cho từng slot đã điền:
   * - xml_recovered : Khôi phục từ XML/OMML/MTEF/Textbox
   * - matched_file  : Khớp chéo từ file chuẩn hóa (.docx/.json)
   * - ai_assisted   : AI gợi ý (cần GV rà soát trước khi khóa đề)
   * - manual        : Giáo viên nhập tay / tải ảnh
   */
  function normalizeSourceTag(src) {
    const s = String(src || '').trim().toLowerCase();
    if (s === 'xml_recovered' || s === 'docx_inline_latex' || s === 'docx_xml_attr') return 'xml_recovered';
    if (s === 'matched_file' || s === 'auto_latex_map' || s === 'formula_map') return 'matched_file';
    if (s === 'ai_assisted' || s === 'ai_batch' || s === 'ai_ocr') return 'ai_assisted';
    return 'manual';
  }

  function getSourceBadgeMeta(source, reviewed) {
    const norm = normalizeSourceTag(source);
    if (norm === 'xml_recovered') return { tag: 'xml_recovered', label: 'XML', title: 'Khôi phục từ DOCX XML', badgeClass: 'badge-primary' };
    if (norm === 'matched_file') return { tag: 'matched_file', label: 'Khớp file', title: 'Khớp từ file chuẩn hóa LaTeX', badgeClass: 'badge-success' };
    if (norm === 'ai_assisted') {
      return reviewed === true
        ? { tag: 'ai_assisted', label: 'AI (đã duyệt)', title: 'AI gợi ý — Giáo viên đã duyệt', badgeClass: 'badge-success' }
        : { tag: 'ai_assisted', label: '🤖 AI (cần rà soát)', title: 'AI gợi ý — cần giáo viên rà soát trước khi khóa đề', badgeClass: 'badge-warning' };
    }
    return { tag: 'manual', label: 'GV nhập tay', title: 'Giáo viên chỉnh sửa thủ công', badgeClass: 'badge-success' };
  }

  /**
   * Lưu override cho 1 slotId cụ thể (không sửa đề gốc)
   */
  function setSlotOverride(examId, slotId, entry) {
    const slots = getOverrides(examId);
    const normSrc = normalizeSourceTag(entry && entry.source);
    const reviewed = (entry && typeof entry.reviewed === 'boolean')
      ? entry.reviewed
      : (normSrc !== 'ai_assisted');
    slots[slotId] = Object.assign({
      type: 'latex', // 'latex' | 'image'
      value: '',
      source: normSrc,
      reviewed,
      updatedAt: Date.now()
    }, entry, { source: normSrc, reviewed, updatedAt: Date.now() });
    _saveSlotsMap(examId, slots);
    return slots[slotId];
  }

  /**
   * Lưu hàng loạt override cho nhiều slotId (VD: nút "Áp dụng cho mẫu tương tự")
   */
  function setMultipleOverrides(examId, slotIds, entry) {
    const slots = getOverrides(examId);
    const now = Date.now();
    const normSrc = normalizeSourceTag(entry && entry.source);
    const reviewed = (entry && typeof entry.reviewed === 'boolean')
      ? entry.reviewed
      : (normSrc !== 'ai_assisted');
    (slotIds || []).forEach((sid) => {
      if (!sid) return;
      slots[sid] = Object.assign({
        type: 'latex',
        value: '',
        source: normSrc,
        reviewed
      }, entry, { source: normSrc, reviewed, updatedAt: now });
    });
    _saveSlotsMap(examId, slots);
    return slots;
  }

  function approveSlotOverride(examId, slotId) {
    const slots = getOverrides(examId);
    if (!slots[slotId]) return null;
    slots[slotId].reviewed = true;
    slots[slotId].updatedAt = Date.now();
    _saveSlotsMap(examId, slots);
    return slots[slotId];
  }

  function approveAllAiOverrides(examId) {
    const slots = getOverrides(examId);
    let count = 0;
    const now = Date.now();
    Object.keys(slots).forEach((sid) => {
      if (slots[sid] && slots[sid].source === 'ai_assisted' && slots[sid].reviewed !== true) {
        slots[sid].reviewed = true;
        slots[sid].updatedAt = now;
        count++;
      }
    });
    if (count > 0) _saveSlotsMap(examId, slots);
    return count;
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
    const regex = /<span\b[^>]*\bdata-missing-media=["']([^"']+)["'][^>]*>[\s\S]*?(?:<\/span>|$)/gi;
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
      /<span\b[^>]*\bdata-missing-media=["'][^"']+["'][^>]*>[\s\S]*?(?:<\/span>|$)/gi,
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
          const normSrc = normalizeSourceTag(ov.source);
          const needsReview = normSrc === 'ai_assisted' && ov.reviewed !== true;
          const cls = needsReview ? 'resolved-latex-slot slot-ai-review' : 'resolved-latex-slot';
          const titleAttr = needsReview ? ' title="AI gợi ý LaTeX — cần giáo viên rà soát/duyệt trước khi khóa đề"' : '';
          return `<span class="${cls}" data-resolved-slot="${slotId}" data-slot-source="${normSrc}" data-needs-review="${needsReview ? 'true' : 'false'}"${titleAttr}>${tex}</span>`;
        }
        return fullMatch;
      }
    );
  }

  /**
   * Trích xuất danh sách các công thức LaTeX ($...$ / $$...$$) theo đúng thứ tự xuất hiện trong 1 đoạn HTML/text
   */
  function extractOrderedLatexExpressions(html) {
    if (!html || typeof html !== 'string') return [];
    // Loại bỏ thẻ HTML nhưng giữ nguyên nội dung text/LaTeX
    const textOnly = html.replace(/<[^>]+>/g, ' ');
    const list = [];
    const regex = /(\$\$[\s\S]+?\$\$|(?<!\\)\$(?!\s)([^$\r\n]+?)(?<!\s)\$)/g;
    let m;
    while ((m = regex.exec(textOnly)) !== null) {
      const expr = m[1].trim();
      if (expr) list.push(expr);
    }
    return list;
  }

  function applyOverridesMap(examId, slotValueMap, defaultSource) {
    const slots = getOverrides(examId);
    const now = Date.now();
    const normDefault = normalizeSourceTag(defaultSource || 'matched_file');
    let appliedCount = 0;
    Object.keys(slotValueMap || {}).forEach((sid) => {
      const raw = slotValueMap[sid];
      if (!sid || !raw) return;
      if (typeof raw === 'string') {
        const tex = normalizeLatexInput(raw);
        if (!tex) return;
        slots[sid] = {
          type: 'latex',
          value: tex,
          source: normDefault,
          reviewed: normDefault !== 'ai_assisted',
          updatedAt: now
        };
        appliedCount++;
      } else if (typeof raw === 'object' && raw.value) {
        const type = raw.type || 'latex';
        const val = type === 'latex' ? normalizeLatexInput(raw.value) : raw.value;
        if (!val) return;
        const normSrc = normalizeSourceTag(raw.source || normDefault);
        const reviewed = typeof raw.reviewed === 'boolean' ? raw.reviewed : (normSrc !== 'ai_assisted');
        slots[sid] = Object.assign({ type, value: val, source: normSrc, reviewed, updatedAt: now }, raw, { value: val, source: normSrc, reviewed, updatedAt: now });
        appliedCount++;
      }
    });
    if (appliedCount > 0) _saveSlotsMap(examId, slots);
    return { appliedCount, slots };
  }

  function tokenizeVietnameseContext(html) {
    return String(html || '')
      .replace(/<span\b[^>]*\bdata-missing-media=[\s\S]*?(?:<\/span>|$)/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\$[^$]*\$/g, ' ')
      .toLowerCase()
      .replace(/[^a-z0-9àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ\s]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length >= 2);
  }

  function computeContextSimilarity(htmlA, htmlB) {
    const a = new Set(tokenizeVietnameseContext(htmlA));
    const b = new Set(tokenizeVietnameseContext(htmlB));
    if (a.size === 0 || b.size === 0) return 0;
    let inter = 0;
    a.forEach((w) => { if (b.has(w)) inter++; });
    return inter / Math.max(1, Math.min(a.size, b.size));
  }

  function getQuestionFieldHtmlFromParts(partsObj, partKey, qIdx, location) {
    const qList = (partsObj && partsObj[partKey]) || [];
    const q = qList[qIdx];
    if (!q) return '';
    if (!location || location === 'stem') return q.text || '';
    if (location.startsWith('option:')) {
      const optKey = location.slice(7).toUpperCase();
      const opt = (q.options || []).find((o) => String(o.key || '').toUpperCase() === optKey);
      return opt ? (opt.text || '') : '';
    }
    if (location.startsWith('statement:')) {
      const stKey = location.slice(10).toLowerCase();
      const st = (q.statements || []).find((stItem) => String(stItem.key || '').toLowerCase() === stKey);
      return st ? (st.text || '') : '';
    }
    return '';
  }

  /**
   * Tự động điền LaTeX vào các slot .wmf/.emf khớp vị trí từ:
   * - Map trực tiếp { "wmf-1": "$...$", ... }
   * - Map theo câu/vị trí { "P1_1": ["$...$"], "P1_1:option:A": ["$...$"] }
   * - Hoặc 1 đối tượng đề thi chuẩn hóa LaTeX ({ parts: { part1, part2, part3, part4 } }):
   *   khớp theo (part, questionNumber, location, slotIndex) và có fallback khớp chéo theo ngữ cảnh câu/đáp án khi thứ tự lệch!
   */
  function autoFillLatexSlots(exam, source, opts) {
    if (!exam || !exam.parts || !source) return { filledCount: 0, filledSlotIds: [], totalSlots: 0 };
    const examId = ensureExamId(exam);
    const slots = extractExamErrorSlots(exam);
    if (slots.length === 0) return { filledCount: 0, filledSlotIds: [], totalSlots: 0 };

    const existing = getOverrides(examId);
    const overwrite = Boolean(opts && opts.overwrite);
    const sourceTag = normalizeSourceTag((opts && opts.sourceTag) || 'matched_file');
    const toApply = {};

    // Trường hợp 1: source là 1 đối tượng đề thi chuẩn hóa LaTeX (có parts.part1..part4)
    const srcParts = source.parts || (source.exam && source.exam.parts) || (source.room && source.room.exam && source.room.exam.parts) || null;
    if (srcParts && (Array.isArray(srcParts.part1) || Array.isArray(srcParts.part2) || Array.isArray(srcParts.part3) || Array.isArray(srcParts.part4))) {
      // Nhóm slot của đề gốc theo khóa `${partKey}:${questionNumber - 1}:${location}`
      const grouped = new Map();
      slots.forEach((s) => {
        const key = `${s.partKey}:${s.questionNumber - 1}:${s.location}`;
        if (!grouped.has(key)) grouped.set(key, []);
        grouped.get(key).push(s);
      });

      grouped.forEach((slotGroup, gKey) => {
        const [partKey, idxStr, ...locRest] = gKey.split(':');
        const qIdx = parseInt(idxStr, 10);
        const location = locRest.join(':');
        const targetFieldHtml = getQuestionFieldHtmlFromParts(exam.parts, partKey, qIdx, location);
        const targetStemHtml = getQuestionFieldHtmlFromParts(exam.parts, partKey, qIdx, 'stem');

        // 1a. Ưu tiên khớp đúng (partKey, qIdx, location)
        let srcHtml = getQuestionFieldHtmlFromParts(srcParts, partKey, qIdx, location);
        let latexList = extractOrderedLatexExpressions(srcHtml);

        // 1b. Fallback khớp chéo theo ngữ cảnh câu trong cùng phần nếu câu bị lệch chỉ số hoặc chưa có LaTeX ở vị trí qIdx
        const srcPartList = srcParts[partKey] || [];
        if (latexList.length === 0 && srcPartList.length > 0) {
          let bestIdx = -1;
          let bestScore = 0.35;
          for (let ci = 0; ci < srcPartList.length; ci++) {
            const candStem = srcPartList[ci] ? (srcPartList[ci].text || '') : '';
            const sim = computeContextSimilarity(targetStemHtml || targetFieldHtml, candStem);
            if (sim > bestScore) {
              bestScore = sim;
              bestIdx = ci;
            }
          }
          if (bestIdx >= 0) {
            srcHtml = getQuestionFieldHtmlFromParts(srcParts, partKey, bestIdx, location);
            latexList = extractOrderedLatexExpressions(srcHtml);
          }
        }

        if (latexList.length === 0) return;

        slotGroup.forEach((slot, posIdx) => {
          if (!overwrite && existing[slot.slotId] && existing[slot.slotId].value) return;
          const tex = latexList[posIdx] || (slotGroup.length === 1 ? latexList[0] : '');
          if (tex) {
            toApply[slot.slotId] = { type: 'latex', value: normalizeLatexInput(tex), source: sourceTag, reviewed: sourceTag !== 'ai_assisted' };
          }
        });
      });
    } else if (typeof source === 'object') {
      // Trường hợp 2: Map trực tiếp theo slotId hoặc theo questionId / questionId:location
      const flatMap = source.formulaMap || source.latexMap || source.slots || source;
      const byQidLoc = new Map();
      const byQid = new Map();

      slots.forEach((s) => {
        if (!overwrite && existing[s.slotId] && existing[s.slotId].value) return;
        // 2a. Khớp trực tiếp slotId (VD: "wmf-1": "$27^\\circ\\text{C}$")
        if (flatMap[s.slotId]) {
          const v = flatMap[s.slotId];
          toApply[s.slotId] = typeof v === 'string'
            ? { type: 'latex', value: normalizeLatexInput(v), source: sourceTag, reviewed: sourceTag !== 'ai_assisted' }
            : Object.assign({ type: 'latex', source: sourceTag, reviewed: sourceTag !== 'ai_assisted' }, v);
          return;
        }
        const qlKey = `${s.qid}:${s.location}`;
        if (!byQidLoc.has(qlKey)) byQidLoc.set(qlKey, []);
        byQidLoc.get(qlKey).push(s);
        if (!byQid.has(s.qid)) byQid.set(s.qid, []);
        byQid.get(s.qid).push(s);
      });

      // 2b. Khớp theo `${qid}:${location}` (mảng công thức theo thứ tự vị trí)
      byQidLoc.forEach((slotGroup, qlKey) => {
        const entry = flatMap[qlKey];
        if (!entry) return;
        const arr = Array.isArray(entry) ? entry : [entry];
        slotGroup.forEach((s, idx) => {
          if (toApply[s.slotId]) return;
          if (arr[idx]) {
            toApply[s.slotId] = { type: 'latex', value: normalizeLatexInput(arr[idx]), source: sourceTag, reviewed: sourceTag !== 'ai_assisted' };
          }
        });
      });

      // 2c. Khớp theo `${qid}` (mảng công thức theo thứ tự xuất hiện trong cả câu)
      byQid.forEach((slotGroup, qid) => {
        const entry = flatMap[qid];
        if (!entry) return;
        const arr = Array.isArray(entry) ? entry : [entry];
        slotGroup.forEach((s, idx) => {
          if (toApply[s.slotId]) return;
          if (arr[idx]) {
            toApply[s.slotId] = { type: 'latex', value: normalizeLatexInput(arr[idx]), source: sourceTag, reviewed: sourceTag !== 'ai_assisted' };
          }
        });
      });
    }

    const filledSlotIds = Object.keys(toApply);
    if (filledSlotIds.length > 0) {
      applyOverridesMap(examId, toApply, sourceTag);
    }
    return {
      examId,
      filledCount: filledSlotIds.length,
      filledSlotIds,
      totalSlots: slots.length
    };
  }

  /**
   * Tìm các slot cùng mẫu/tương tự trên toàn đề (trùng mediaHash nhị phân HOẶC trùng ngữ cảnh liền kề)
   */
  function findSimilarSlotsInExam(exam, targetSlotId) {
    const allSlots = extractExamErrorSlots(exam);
    const cur = allSlots.find((s) => s.slotId === targetSlotId);
    if (!cur) return [];
    const byHash = cur.mediaHash
      ? allSlots.filter((s) => s.mediaHash && s.mediaHash === cur.mediaHash).map((s) => s.slotId)
      : [];
    if (byHash.length > 1) return byHash;

    // Fallback: so khớp cụm từ ngắn bao quanh slot trong HTML
    const getAroundSig = (slot) => {
      const html = getQuestionFieldHtmlFromParts(exam.parts, slot.partKey, slot.questionNumber - 1, slot.location);
      const re = new RegExp(`([^<>]{0,18})<span[^>]*data-slot-id=["']${slot.slotId.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&')}["'][^>]*>[\\s\\S]*?(?:<\\/span>|$)([^<>]{0,18})`, 'i');
      const m = html.match(re);
      if (!m) return '';
      return (m[1].trim().slice(-10) + '|' + m[2].trim().slice(0, 10)).toLowerCase().replace(/\s+/g, ' ');
    };
    const sig = getAroundSig(cur);
    if (!sig || sig === '|') return [targetSlotId];
    return allSlots.filter((s) => s.slotId === targetSlotId || getAroundSig(s) === sig).map((s) => s.slotId);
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
    normalizeSourceTag,
    getSourceBadgeMeta,
    getOverrides,
    setSlotOverride,
    setMultipleOverrides,
    approveSlotOverride,
    approveAllAiOverrides,
    applyOverridesMap,
    removeSlotOverride,
    normalizeLatexInput,
    extractOrderedLatexExpressions,
    autoFillLatexSlots,
    findSimilarSlotsInExam,
    parseSlotsInHtml,
    extractExamErrorSlots,
    resolveExamHtml,
    formatLocationLabel
  };
})(typeof window !== 'undefined' ? window : globalThis);
