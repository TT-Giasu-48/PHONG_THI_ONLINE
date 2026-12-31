/* ==========================================================================
   teacher.js
   Phân hệ Giáo viên (Quản trị phòng thi):
   - Tạo & cấu hình phòng thi (mã 6 ký tự, thời gian, đảo câu/đáp án, thang điểm CV 7991)
   - Nạp đề từ .docx / .json / dán trực tiếp / đề mẫu Vật lí 12
   - Kiểm tra nhanh số câu, ảnh & Xem trước/Sửa đáp án
   - Theo dõi trực tiếp thí sinh, tiến độ, cảnh báo gian lận
   - Chấm điểm Phần I-II-III tự động, chấm Phần IV thủ công + Gemini AI, xuất Excel/JSON/ZIP
   ========================================================================== */
(function (global) {
  'use strict';

  global.PTO = global.PTO || {};

  const DEFAULT_ROOM_TITLE = 'Kiểm tra cuối kì 1 - Vật lí 12';
  const MAX_ROOM_TITLE_LEN = 120;

  let currentRoom = null;
  let currentExam = null;
  let currentSubmissions = [];
  let unsubscribeMonitor = null;
  let editingSubmissionId = null;
  let activeFixQid = null;
  let lastOcrSlotMap = {};
  let inlinePreviewFilter = 'all'; // 'all' | 'media' | 'wmf' | 'noanswer' | 'warn'

  function createCleanExamSessionState(roomId) {
    return {
      roomId: roomId || '',
      examId: '',
      pipelineMode: 'latex_normalized',
      pipelineLabel: '',
      rawDocxMeta: null, // Chỉ tồn tại khi có phiên parse .docx hợp lệ (rawDocxMeta.fileName)
      examDraft: null,
      examPublic: null,
      answerKey: { part1: [], part2: [], part3: [] },
      roomKeys: null,
      scoreConfig: { part1PerQ: 0.25, part2PerQ: 1.0, part3PerQ: 0.5 },
      wmfOverrides: {},
      mediaInventory: [],
      brokenRenderImages: new Set(),
      normalizationReport: null,
      preservedOriginalImages: 0,
      isReadyToOpenRoom: false,
      lastPublishStatus: null,
      syncedAt: 0,
      questions: [],
      parts: { part1: [], part2: [], part3: [], part4: [] },
      wmfStats: { totalWmfErrors: 0, resolvedSlotCount: 0, groupedCount: 0 },
      orphanWmfCount: 0,
      warnings: []
    };
  }

  let examSessionState = createCleanExamSessionState('');

  const $ = (id) => document.getElementById(id);

  /**
   * Kiểm tra văn bản có phải là nội dung đề thi (nhiều dòng, > 120 ký tự, hoặc bắt đầu bằng "Câu "/"PHẦN "/"Bài ")
   * để chặn dán nhầm vào ô Tên kỳ thi / Bài kiểm tra.
   */
  function isDisallowedExamTitleText(raw) {
    const s = String(raw || '').trim();
    if (!s) return false;
    if (/[\r\n]/.test(s)) return true;
    if (s.length > MAX_ROOM_TITLE_LEN) return true;
    if (/^(?:C[âa]u|B[àa]i|PH[ẦA]N)\s*(?:\d+|I|II|III|IV)?\b/i.test(s)) return true;
    return false;
  }

  function sanitizeRoomTitle(raw) {
    const cleaned = String(raw || '').replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (!cleaned || isDisallowedExamTitleText(cleaned)) return DEFAULT_ROOM_TITLE;
    return cleaned.slice(0, MAX_ROOM_TITLE_LEN);
  }

  /**
   * Reset sạch toàn bộ state đề thi & cảnh báo (questions, parts, wmfStats, orphanWmfCount, warnings)
   * khi tạo phòng mới, đổi phòng hoặc trước khi nạp file .docx/.json mới.
   */
  function resetExamSessionState(nextRoomId, opts) {
    const keepPasteBox = Boolean(opts && opts.keepPasteBox);
    currentExam = null;
    activeFixQid = null;
    lastOcrSlotMap = {};
    inlinePreviewFilter = 'all';
    examSessionState = createCleanExamSessionState(nextRoomId || ($('roomCode') ? $('roomCode').value.trim().toUpperCase() : ''));

    if ($('inlinePreviewFilters')) {
      $('inlinePreviewFilters').querySelectorAll('[data-pfilter]').forEach((b) => {
        const active = b.dataset.pfilter === 'all';
        b.classList.toggle('btn-primary', active);
        b.classList.toggle('btn-outline', !active);
      });
    }
    if (!keepPasteBox && $('pasteExamText')) $('pasteExamText').value = '';
    if ($('quickAnswerInput')) $('quickAnswerInput').value = '';
    if ($('inlineMediaAlerts')) { $('inlineMediaAlerts').innerHTML = ''; $('inlineMediaAlerts').classList.add('hidden'); }
    if ($('autoNormalizeStatusBar')) { $('autoNormalizeStatusBar').innerHTML = ''; $('autoNormalizeStatusBar').classList.add('hidden'); }
    if ($('inlineAnswerKeyBox')) { $('inlineAnswerKeyBox').innerHTML = ''; $('inlineAnswerKeyBox').classList.add('hidden'); }
    if ($('inlinePreviewContent')) $('inlinePreviewContent').innerHTML = '';
    if ($('inlinePreviewCard')) $('inlinePreviewCard').classList.add('hidden');
    if ($('examCheckWarnings')) { $('examCheckWarnings').innerHTML = ''; $('examCheckWarnings').classList.add('hidden'); }
    if ($('roomReadinessBanner')) { $('roomReadinessBanner').innerHTML = ''; $('roomReadinessBanner').classList.add('hidden'); }
    if ($('roomPublishStatusSummary')) { $('roomPublishStatusSummary').innerHTML = ''; $('roomPublishStatusSummary').classList.add('hidden'); }
    if ($('inlineReadinessBadge')) $('inlineReadinessBadge').classList.add('hidden');
    if ($('inlineScoreScaleBadge')) $('inlineScoreScaleBadge').classList.add('hidden');
  }

  /**
   * Hiển thị tóm tắt trạng thái phòng sau khi "Lưu & Mở phòng thi" thành công:
   * - Mã phòng, số câu Phần I–III (và IV nếu có), số ảnh gốc giữ nguyên, luồng phân tích & trạng thái đồng bộ Supabase/Offline
   */
  function renderPublishStatusSummary(room, checkRes) {
    const box = $('roomPublishStatusSummary');
    if (!box || !room) return;
    const c = (checkRes && checkRes.counts) || {
      p1: ((room.exam && room.exam.parts && room.exam.parts.part1) || []).length,
      p2: ((room.exam && room.exam.parts && room.exam.parts.part2) || []).length,
      p3: ((room.exam && room.exam.parts && room.exam.parts.part3) || []).length,
      p4: ((room.exam && room.exam.parts && room.exam.parts.part4) || []).length,
      total: 0
    };
    const total = c.total || (c.p1 + c.p2 + c.p3 + c.p4);
    const preservedImgs = (checkRes && checkRes.preservedOriginalImages != null)
      ? checkRes.preservedOriginalImages
      : ((room.preservedImagesCount != null) ? room.preservedImagesCount : (checkRes ? checkRes.imgCount : 0));
    const totalImgs = (checkRes && checkRes.imgCount != null) ? checkRes.imgCount : preservedImgs;
    const sync = room._syncStatus || examSessionState.lastPublishStatus || null;
    const isSupa = (sync && sync.provider === 'supabase') || PTO.Storage.getMode() === 'supabase';
    const isFb = (sync && sync.provider === 'firebase') || PTO.Storage.getMode() === 'firebase';

    let syncBadgeHtml = '<span class="badge badge-muted">💾 Offline (localStorage)</span>';
    if (isSupa) {
      const adapted = (sync && Array.isArray(sync.adaptedColumns) && sync.adaptedColumns.length > 0)
        ? ` (tự tương thích cột: ${sync.adaptedColumns.join(', ')})`
        : '';
      syncBadgeHtml = `<span class="badge badge-success">☁️ Đã đồng bộ Supabase${PTO.Math.escapeHtml(adapted)}</span>`;
    } else if (isFb) {
      syncBadgeHtml = '<span class="badge badge-success">🔥 Đã đồng bộ Firebase</span>';
    }

    const pipeLabel = (checkRes && checkRes.pipelineLabel) || examSessionState.pipelineLabel || (room.exam && room.exam._pipelineLabel) || '';
    const qPartsSummary = `${c.p1} TN + ${c.p2} Đ/S + ${c.p3} TLN${c.p4 > 0 ? ` + ${c.p4} TL` : ''} (${total} câu)`;

    box.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
        <span>📌 <strong>Phòng ${PTO.Math.escapeHtml(room.code)}</strong> • ${PTO.Math.escapeHtml(qPartsSummary)} • 🖼️ <strong>${preservedImgs}/${totalImgs}</strong> ảnh gốc giữ nguyên • ⏱️ ${Number(room.duration) || 45} phút</span>
        ${syncBadgeHtml}
      </div>
      ${pipeLabel ? `<div style="margin-top:3px;color:#475569;">🔀 ${PTO.Math.escapeHtml(pipeLabel)}</div>` : ''}
    `;
    box.classList.remove('hidden');
  }

  function generateRoomCode() {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let code = '';
    for (let i = 0; i < 6; i++) {
      code += chars[Math.floor(Math.random() * chars.length)];
    }
    return code;
  }

  function getScoringFromForm() {
    const p1 = parseFloat($('scoreP1').value);
    const p2 = parseFloat($('scoreP2').value);
    const p3 = parseFloat($('scoreP3').value);
    return {
      part1PerQ: Number.isFinite(p1) && p1 >= 0 ? p1 : 0.25,
      part2PerQ: Number.isFinite(p2) && p2 >= 0 ? p2 : 1.0,
      part3PerQ: Number.isFinite(p3) && p3 >= 0 ? p3 : 0.5
    };
  }

  function detachRoomIfCodeChanged(newCode) {
    const cleanCode = String(newCode || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
    examSessionState.roomId = cleanCode;
    if (currentRoom && currentRoom.code !== cleanCode) {
      if (unsubscribeMonitor) { unsubscribeMonitor(); unsubscribeMonitor = null; }
      currentRoom = null;
      currentSubmissions = [];
      $('teacherRoomSelect').value = '';
      $('roomStatusPill').className = 'badge badge-muted';
      $('roomStatusPill').textContent = 'Mã mới (chưa lưu)';
      $('btnToggleRoomStatus').classList.add('hidden');
      $('btnDeleteRoom').classList.add('hidden');
      $('roomShareBox').classList.add('hidden');
      $('monitorCountBadge').textContent = '0';
      renderMonitorTab();
      renderGradingTab();
    }
  }

  function init() {
    // Tab switching
    $('teacherTabs').addEventListener('click', (e) => {
      const btn = e.target.closest('.tab-btn');
      if (!btn) return;
      switchTab(btn.dataset.tab);
    });

    // Ràng buộc chặt ô "Tên kỳ thi / Bài kiểm tra" (chặn dán nội dung đề, tối đa 120 ký tự)
    const roomTitleEl = $('roomTitle');
    roomTitleEl.addEventListener('paste', (ev) => {
      const pasted = (ev.clipboardData && ev.clipboardData.getData('text')) || '';
      if (isDisallowedExamTitleText(pasted)) {
        ev.preventDefault();
        const acc = document.querySelector('.paste-accordion');
        if (acc) acc.open = true;
        PTO.App.toast('⚠️ Đã chặn dán nội dung đề thi / văn bản dài vào ô Tên kỳ thi! Hãy dán vào mục "Dán trực tiếp nội dung đề thi" bên phải.', 'warning');
      }
    });
    roomTitleEl.addEventListener('input', () => {
      let val = roomTitleEl.value.replace(/[\r\n]+/g, ' ');
      if (val.length > MAX_ROOM_TITLE_LEN) val = val.slice(0, MAX_ROOM_TITLE_LEN);
      if (val !== roomTitleEl.value) roomTitleEl.value = val;
    });
    $('btnResetRoomTitle').addEventListener('click', () => {
      roomTitleEl.value = DEFAULT_ROOM_TITLE;
      PTO.App.toast('Đã đặt lại tên kỳ thi mặc định.', 'info');
    });

    $('btnGenCode').addEventListener('click', () => {
      const nextCode = generateRoomCode();
      $('roomCode').value = nextCode;
      detachRoomIfCodeChanged(nextCode);
    });

    $('roomCode').addEventListener('input', () => {
      detachRoomIfCodeChanged($('roomCode').value);
    });

    $('btnNewRoom').addEventListener('click', () => {
      resetRoomForm();
      PTO.App.toast('Đã khởi tạo biểu mẫu phòng thi mới và xóa sạch dữ liệu phòng cũ.', 'info');
    });

    $('teacherRoomSelect').addEventListener('change', async (e) => {
      const code = e.target.value;
      if (!code) {
        resetRoomForm();
        return;
      }
      resetExamSessionState(code);
      const room = await PTO.Storage.getRoom(code);
      if (room) loadRoomIntoUI(room);
    });

    // Cập nhật tổng điểm nhanh khi thay đổi thang điểm
    ['scoreP1', 'scoreP2', 'scoreP3'].forEach((id) => {
      $(id).addEventListener('input', () => updateQuickCheckUI(false));
    });

    // Nạp đề mẫu Vật lí 12 (đủ 4 phần + đáp án mẫu + cập nhật ngay mọi ô thống kê)
    $('btnLoadSampleExam').addEventListener('click', () => {
      resetExamSessionState($('roomCode').value.trim().toUpperCase());
      currentExam = JSON.parse(JSON.stringify(PTO.App.getSampleExam()));
      currentExam._importReport = null; // Không mang metadata .docx cũ
      if (PTO.SlotOverrides) PTO.SlotOverrides.ensureExamId(currentExam);
      const curTitle = $('roomTitle').value.trim();
      if (!curTitle || curTitle === DEFAULT_ROOM_TITLE || curTitle.includes('Kiểm tra định kỳ')) {
        $('roomTitle').value = sanitizeRoomTitle(currentExam.title);
      }
      const check = updateQuickCheckUI(true);
      PTO.App.toast(`Đã nạp đề mẫu Vật lí 12 (${check.counts.total} câu đủ đáp án, tổng ${check.totalScore} điểm)!`, 'success');
    });

    // File upload & drag-drop
    const dropzone = $('examDropzone');
    const fileInput = $('examFileInput');
    $('btnPickExamFile').addEventListener('click', () => fileInput.click());
    dropzone.addEventListener('dragover', (e) => { e.preventDefault(); dropzone.classList.add('dragover'); });
    dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
    dropzone.addEventListener('drop', (e) => {
      e.preventDefault();
      dropzone.classList.remove('dragover');
      if (e.dataTransfer.files && e.dataTransfer.files[0]) handleExamFile(e.dataTransfer.files[0]);
    });
    fileInput.addEventListener('change', (e) => {
      if (e.target.files && e.target.files[0]) {
        handleExamFile(e.target.files[0]);
        fileInput.value = '';
      }
    });

    // Dán nội dung đề thi (tách biệt hoàn toàn, chạy qua cùng Auto-Normalize Pipeline 4 bước & KHÔNG bao giờ ghi đè vào ô Tên kỳ thi)
    $('btnParsePastedText').addEventListener('click', async () => {
      const text = $('pasteExamText').value;
      await runAutoNormalizeAndSyncUI({ kind: 'text', text }, { keepPasteBox: true, preserveRoomTitle: true });
    });

    $('btnShowFormatGuide').addEventListener('click', () => PTO.App.openModal('modalFormatGuide'));
    $('btnOpenDocxConverter').addEventListener('click', () => PTO.App.openModal('modalDocxConverter'));
    $('btnDownloadConvertPs1').addEventListener('click', downloadConvertDocxPs1);
    $('btnCopyConvertCmd').addEventListener('click', () => {
      const cmd = $('convertCmdCode').textContent.trim();
      if (navigator.clipboard) navigator.clipboard.writeText(cmd).catch(() => {});
      PTO.App.toast('Đã sao chép lệnh PowerShell!', 'success');
    });
    $('btnConverterRunOcr').addEventListener('click', () => $('converterOcrFileInput').click());
    $('converterOcrFileInput').addEventListener('change', handleConverterOcrFile);

    // Đóng & đồng bộ khi hoàn tất modal Sửa slot lỗi
    $('btnFinishFixSlots').addEventListener('click', finishAndCloseFixSlotsModal);
    $('btnCloseFixSlotsX').addEventListener('click', finishAndCloseFixSlotsModal);
    $('fixSlotsBackdrop').addEventListener('click', finishAndCloseFixSlotsModal);

    // Kiểm tra nhanh & Xem trước
    $('btnQuickCheck').addEventListener('click', () => updateQuickCheckUI(true));
    $('btnPreviewExam').addEventListener('click', openPreviewModal);
    $('btnSavePreviewEdits').addEventListener('click', savePreviewEdits);

    // Khung Xem trước đề thi trực tiếp (Inline Preview)
    $('btnQuickAnswerImport').addEventListener('click', openQuickAnswerModal);
    if ($('btnAutoFillLatexMap') && $('latexMapFileInput')) {
      $('btnAutoFillLatexMap').addEventListener('click', () => $('latexMapFileInput').click());
      $('latexMapFileInput').addEventListener('change', handleAutoFillLatexMapFile);
    }
    if ($('btnAiBatchFillLatex')) {
      $('btnAiBatchFillLatex').addEventListener('click', runAiBatchFillMissingSlots);
    }
    if ($('btnApproveAllAiSlots')) {
      $('btnApproveAllAiSlots').addEventListener('click', approveAllAiSlotsAction);
    }
    $('btnFillQuickAnsTextTemplate').addEventListener('click', () => { fillQuickAnswerTextTemplate(); renderQuickAnswerAudit(); });
    $('btnFillQuickAnsJsonTemplate').addEventListener('click', () => { fillQuickAnswerJsonTemplate(); renderQuickAnswerAudit(); });
    $('btnApplyQuickAnswers').addEventListener('click', applyQuickAnswersFromModal);
    $('quickAnswerInput').addEventListener('input', renderQuickAnswerAudit);

    $('btnExportExamJsonLocal').addEventListener('click', () => {
      if (!currentExam) return PTO.App.toast('Chưa có đề thi để lưu JSON.', 'warning');
      const examId = PTO.SlotOverrides ? PTO.SlotOverrides.ensureExamId(currentExam) : '';
      const wmfOverrides = (examId && PTO.SlotOverrides) ? PTO.SlotOverrides.getOverrides(examId) : {};
      const answerKey = (PTO.Cv7991Parser && PTO.Cv7991Parser.extractAnswerKeySnapshot)
        ? PTO.Cv7991Parser.extractAnswerKeySnapshot(currentExam)
        : { part1: [], part2: [], part3: [] };
      const cleanExam = {
        format: 'PTO_EXAM_V2',
        examId,
        title: $('roomTitle').value.trim() || currentExam.title,
        subject: currentExam.subject || 'Vật lí',
        school: currentExam.school || 'Trường THPT Phạm Văn Đồng',
        standard: currentExam.standard || 'CV-7991',
        exportedAt: new Date().toISOString(),
        parts: currentExam.parts,
        answerKey,
        wmfOverrides,
        answerKeySection: currentExam.answerKeySection || { found: false }
      };
      PTO.Export.exportJson(`DeThi_CV7991_${PTO.Export.safeFilename(cleanExam.title)}.json`, cleanExam);
      PTO.App.toast(`Đã tải JSON đề thi (kèm answerKey & ${Object.keys(wmfOverrides).length} wmfOverrides)!`, 'success');
    });
    $('btnOpenAnswerEditorFromInline').addEventListener('click', openPreviewModal);
    $('btnToggleInlinePreview').addEventListener('click', () => {
      const wrap = $('inlinePreviewWrapper');
      const isHidden = wrap.classList.toggle('hidden');
      $('btnToggleInlinePreview').textContent = isHidden ? 'Mở rộng' : 'Thu gọn';
    });
    $('inlinePreviewFilters').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-pfilter]');
      if (!btn) return;
      inlinePreviewFilter = btn.dataset.pfilter;
      $('inlinePreviewFilters').querySelectorAll('[data-pfilter]').forEach((b) => {
        const active = b.dataset.pfilter === inlinePreviewFilter;
        b.classList.toggle('btn-primary', active);
        b.classList.toggle('btn-outline', !active);
      });
      renderInlinePreview(PTO.Parser.quickValidateExam(currentExam, getScoringFromForm(), examSessionState.rawDocxMeta));
    });

    // Lưu & Mở phòng / Đóng phòng / Xóa / Xuất gói đề
    $('btnSaveOpenRoom').addEventListener('click', saveAndOpenRoom);
    $('btnToggleRoomStatus').addEventListener('click', toggleRoomStatus);
    $('btnDeleteRoom').addEventListener('click', deleteCurrentRoom);
    $('btnExportRoomPackage').addEventListener('click', () => {
      const check = PTO.Parser.quickValidateExam(currentExam, getScoringFromForm(), examSessionState.rawDocxMeta);
      if (check.counts.total === 0) {
        PTO.App.toast('Đề thi đang trống (0 câu hỏi) — không thể xuất gói đề (.json)!', 'warning');
        return;
      }
      if (!currentRoom) {
        PTO.App.toast('Hãy bấm "🚀 Lưu & Mở phòng thi" trước khi xuất gói đề phòng thi.', 'warning');
        return;
      }
      PTO.Export.exportRoomPackage(currentRoom);
      PTO.App.toast('Đã tải xuống file gói đề (.json) cho phòng ' + currentRoom.code, 'success');
    });

    $('btnCopyRoomCode').addEventListener('click', async () => {
      if (!currentRoom) return;
      await copyTextToClipboard(currentRoom.code);
      PTO.App.toast('Đã sao chép mã phòng: ' + currentRoom.code, 'success');
    });

    $('btnCopyStudentLink').addEventListener('click', copyStudentLinkAction);
    $('btnQuickToggleRoom').addEventListener('click', toggleRoomStatus);
    $('btnMonitorCopyLink').addEventListener('click', copyStudentLinkAction);
    $('btnMonitorToggleRoom').addEventListener('click', toggleRoomStatus);

    $('btnTestAsStudent').addEventListener('click', () => {
      if (!currentRoom) return;
      PTO.App.openStudentWithCode(currentRoom.code);
    });

    // Live Monitor actions
    $('btnRefreshMonitor').addEventListener('click', refreshSubmissions);
    $('btnImportSubmissions').addEventListener('click', () => $('importSubmissionInput').click());
    $('importSubmissionInput').addEventListener('change', handleImportSubmissions);

    // Grading & Report actions
    $('btnRecalculateAll').addEventListener('click', () => {
      if (currentRoom) {
        currentRoom.scoring = getScoringFromForm();
      }
      renderMonitorTab();
      renderGradingTab();
      const sc = getScoringFromForm();
      PTO.App.toast(`Đã chấm lại Phần I–III theo thang điểm (${sc.part1PerQ} / ${sc.part2PerQ} / ${sc.part3PerQ}) cho ${currentSubmissions.length} bài!`, 'success');
    });
    $('btnExportXlsx').addEventListener('click', () => {
      if (!currentRoom) return PTO.App.toast('Chưa chọn phòng thi.', 'warning');
      try {
        PTO.Export.exportExcel(currentRoom, currentSubmissions);
        PTO.App.toast('Đã xuất bảng điểm Excel (.xlsx)!', 'success');
      } catch (err) {
        PTO.App.toast(err.message, 'danger');
      }
    });
    $('btnExportJsonBackup').addEventListener('click', () => {
      if (!currentRoom) return PTO.App.toast('Chưa chọn phòng thi.', 'warning');
      PTO.Export.exportJson(`SaoLuu_Phong_${currentRoom.code}.json`, {
        format: 'PTO_ARCHIVE_V1',
        exportedAt: new Date().toISOString(),
        room: currentRoom,
        submissions: currentSubmissions
      });
      PTO.App.toast('Đã xuất file sao lưu JSON!', 'success');
    });
    $('btnExportZipArchive').addEventListener('click', async () => {
      if (!currentRoom) return PTO.App.toast('Chưa chọn phòng thi.', 'warning');
      try {
        await PTO.Export.exportZipArchive(currentRoom, currentSubmissions);
        PTO.App.toast('Đã xuất gói lưu trữ ZIP (kèm ảnh bài làm)!', 'success');
      } catch (err) {
        PTO.App.toast(err.message, 'danger');
      }
    });

    $('btnAiSummarizeStats').addEventListener('click', runAiSummary);
    $('btnSaveManualGrade').addEventListener('click', saveManualGradeFromModal);
  }

  async function onEnterView() {
    await refreshRoomSelector();
    if (!currentRoom) {
      const rooms = await PTO.Storage.listRooms();
      if (rooms.length > 0) {
        loadRoomIntoUI(rooms[0]);
      } else {
        resetRoomForm();
      }
    } else {
      subscribeToRoom(currentRoom.code);
    }
  }

  function switchTab(tabName) {
    document.querySelectorAll('#teacherTabs .tab-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.tab === tabName);
    });
    $('teacherTabSetup').classList.toggle('active', tabName === 'setup');
    $('teacherTabMonitor').classList.toggle('active', tabName === 'monitor');
    $('teacherTabGrading').classList.toggle('active', tabName === 'grading');

    if (tabName === 'monitor') renderMonitorTab();
    if (tabName === 'grading') renderGradingTab();
  }

  async function refreshRoomSelector() {
    const rooms = await PTO.Storage.listRooms();
    const sel = $('teacherRoomSelect');
    const prev = currentRoom ? currentRoom.code : sel.value;
    sel.innerHTML = '<option value="">-- Tạo phòng mới / Chọn phòng --</option>';
    rooms.forEach((r) => {
      const opt = document.createElement('option');
      opt.value = r.code;
      const statusTag = r.status === 'open' ? '🟢' : '🔒';
      opt.textContent = `${statusTag} [${r.code}] ${r.title}`;
      sel.appendChild(opt);
    });
    if (prev && rooms.some((r) => r.code === prev)) sel.value = prev;
  }

  function resetRoomForm() {
    if (unsubscribeMonitor) { unsubscribeMonitor(); unsubscribeMonitor = null; }
    currentRoom = null;
    currentSubmissions = [];

    const freshCode = generateRoomCode();
    resetExamSessionState(freshCode);

    $('teacherRoomSelect').value = '';
    $('roomTitle').value = DEFAULT_ROOM_TITLE;
    $('roomCode').value = freshCode;
    $('roomDuration').value = 45;
    $('scoreP1').value = 0.25;
    $('scoreP2').value = 1;
    $('scoreP3').value = 0.5;
    $('optShuffleQuestions').checked = false;
    $('optShuffleOptions').checked = false;
    $('optShowScoreAfterSubmit').checked = true;
    $('optRequireFullscreen').checked = true;

    $('roomStatusPill').className = 'badge badge-muted';
    $('roomStatusPill').textContent = 'Chưa lưu';
    $('btnToggleRoomStatus').classList.add('hidden');
    $('btnDeleteRoom').classList.add('hidden');
    $('roomShareBox').classList.add('hidden');
    if ($('monitorRoomStatusBadge')) $('monitorRoomStatusBadge').classList.add('hidden');
    if ($('btnMonitorCopyLink')) $('btnMonitorCopyLink').classList.add('hidden');
    if ($('btnMonitorToggleRoom')) $('btnMonitorToggleRoom').classList.add('hidden');
    $('monitorCountBadge').textContent = '0';

    updateQuickCheckUI(false);
    renderMonitorTab();
    renderGradingTab();
  }

  function loadRoomIntoUI(room) {
    resetExamSessionState(room.code);
    currentRoom = room;
    examSessionState.lastPublishStatus = room._syncStatus || null;
    currentExam = room.exam ? PTO.Parser.normalizeExamObject(room.exam) : null;
    if (currentExam && currentExam._importReport && currentExam._importReport.sourceType === 'docx' && currentExam._importReport.fileName) {
      examSessionState.rawDocxMeta = currentExam._importReport;
    }

    $('teacherRoomSelect').value = room.code;
    $('roomTitle').value = sanitizeRoomTitle(room.title || DEFAULT_ROOM_TITLE);
    $('roomCode').value = room.code || '';
    $('roomDuration').value = room.duration || 45;
    $('scoreP1').value = (room.scoring && room.scoring.part1PerQ != null) ? room.scoring.part1PerQ : 0.25;
    $('scoreP2').value = (room.scoring && room.scoring.part2PerQ != null) ? room.scoring.part2PerQ : 1;
    $('scoreP3').value = (room.scoring && room.scoring.part3PerQ != null) ? room.scoring.part3PerQ : 0.5;

    const opts = room.options || {};
    $('optShuffleQuestions').checked = Boolean(opts.shuffleQuestions);
    $('optShuffleOptions').checked = Boolean(opts.shuffleOptions);
    $('optShowScoreAfterSubmit').checked = opts.showScoreAfterSubmit !== false;
    $('optRequireFullscreen').checked = opts.requireFullscreen !== false;

    const isOpen = (room.is_open !== undefined && room.is_open !== null)
      ? Boolean(room.is_open)
      : (room.status !== 'closed');
    currentRoom.is_open = isOpen;
    currentRoom.status = isOpen ? 'open' : 'closed';

    $('btnToggleRoomStatus').classList.remove('hidden');
    $('btnDeleteRoom').classList.remove('hidden');
    $('roomShareBox').classList.remove('hidden');
    $('shareRoomCodeText').textContent = room.code;

    const studentUrl = PTO.Storage.buildStudentShareUrl
      ? PTO.Storage.buildStudentShareUrl(room.code, PTO.Storage.isOnlineMode())
      : `${window.location.origin}${window.location.pathname}?mode=student&room=${room.code}`;
    if ($('shareStudentUrlInput')) $('shareStudentUrlInput').value = studentUrl;
    if ($('fileProtocolWarning')) {
      $('fileProtocolWarning').classList.toggle('hidden', window.location.protocol !== 'file:');
    }

    $('monitorRoomCode').textContent = room.code;
    $('monitorRoomSubtitle').textContent = `${room.title} • Thời gian: ${room.duration} phút`;
    if ($('btnMonitorCopyLink')) $('btnMonitorCopyLink').classList.remove('hidden');
    if ($('btnMonitorToggleRoom')) $('btnMonitorToggleRoom').classList.remove('hidden');

    syncRoomOpenStatusUI(isOpen);
    const loadedCheck = updateQuickCheckUI(false);
    renderPublishStatusSummary(currentRoom, loadedCheck);
    subscribeToRoom(room.code);
  }

  function syncRoomOpenStatusUI(isOpen) {
    const openFlag = Boolean(isOpen);
    if ($('roomStatusPill')) {
      $('roomStatusPill').className = openFlag ? 'badge badge-success' : 'badge badge-danger';
      $('roomStatusPill').textContent = openFlag ? '🟢 Đang mở' : '🔴 Đã đóng';
    }
    if ($('shareRoomStatusBadge')) {
      $('shareRoomStatusBadge').className = openFlag ? 'badge badge-success' : 'badge badge-danger';
      $('shareRoomStatusBadge').textContent = openFlag ? '🟢 Đang mở' : '🔴 Đã đóng';
    }
    if ($('monitorRoomStatusBadge')) {
      $('monitorRoomStatusBadge').classList.remove('hidden');
      $('monitorRoomStatusBadge').className = openFlag ? 'badge badge-success' : 'badge badge-danger';
      $('monitorRoomStatusBadge').textContent = openFlag ? '🟢 Đang mở' : '🔴 Đã đóng';
    }
    if ($('btnToggleRoomStatus')) {
      $('btnToggleRoomStatus').textContent = openFlag ? '🔒 Đóng phòng' : '🔓 Mở lại phòng';
      $('btnToggleRoomStatus').className = openFlag ? 'btn btn-warning' : 'btn btn-success';
    }
    if ($('btnQuickToggleRoom')) {
      $('btnQuickToggleRoom').textContent = openFlag ? '🔒 Đóng phòng nhanh' : '🔓 Mở lại phòng';
      $('btnQuickToggleRoom').className = openFlag ? 'btn btn-sm btn-warning' : 'btn btn-sm btn-success';
    }
    if ($('btnMonitorToggleRoom')) {
      $('btnMonitorToggleRoom').textContent = openFlag ? '🔒 Đóng phòng & Thu bài' : '🔓 Mở lại phòng';
      $('btnMonitorToggleRoom').className = openFlag ? 'btn btn-sm btn-danger' : 'btn btn-sm btn-success';
    }
  }

  async function copyTextToClipboard(text) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch (_) {}
    }
    // Fallback textarea khi trình duyệt chặn navigator.clipboard (HTTP / file://)
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.left = '-9999px';
      ta.style.top = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    } catch (_) {
      return false;
    }
  }

  async function copyStudentLinkAction() {
    if (!currentRoom) {
      return PTO.App.toast('Hãy bấm "🚀 Lưu & Mở phòng thi" trước khi sao chép link học sinh.', 'warning');
    }
    const url = PTO.Storage.buildStudentShareUrl
      ? PTO.Storage.buildStudentShareUrl(currentRoom.code, PTO.Storage.isOnlineMode())
      : `${window.location.origin}${window.location.pathname}?mode=student&room=${encodeURIComponent(currentRoom.code)}`;
    if ($('shareStudentUrlInput')) $('shareStudentUrlInput').value = url;

    await copyTextToClipboard(url);

    if (window.location.protocol === 'file:') {
      if ($('fileProtocolWarning')) $('fileProtocolWarning').classList.remove('hidden');
      PTO.App.toast('Đã sao chép đường dẫn, nhưng bạn đang mở qua file:// — hãy đưa lên GitHub Pages/HTTPS để gửi học sinh làm từ xa!', 'warning');
    } else {
      PTO.App.toast('Đã sao chép link phòng thi!', 'success');
    }
  }

  function subscribeToRoom(roomCode) {
    if (unsubscribeMonitor) unsubscribeMonitor();
    unsubscribeMonitor = PTO.Storage.subscribeSubmissions(roomCode, (subs) => {
      currentSubmissions = subs || [];
      $('monitorCountBadge').textContent = String(currentSubmissions.length);
      renderMonitorTab();
      renderGradingTab();
    });
  }

  async function refreshSubmissions() {
    if (!currentRoom) return;
    currentSubmissions = await PTO.Storage.getSubmissions(currentRoom.code);
    $('monitorCountBadge').textContent = String(currentSubmissions.length);
    renderMonitorTab();
    renderGradingTab();
    PTO.App.toast('Đã làm mới danh sách thí sinh.', 'info');
  }

  /**
   * Luồng Auto-Normalize & Auto-Update thống nhất khi nạp .docx / .json / dán văn bản:
   * 1. Xóa sạch cache/state/ảnh/đáp án của đề cũ
   * 2. Chạy Auto-Normalize Pipeline 4 bước (tách media -> phân luồng LaTeX -> phục hồi cấu trúc CV 7991 -> bảo toàn đồ thị)
   * 3. Tự động ghi đè đồng bộ examDraft, examPublic, answerKey, roomKeys, scoreConfig, wmfOverrides
   * 4. Tự render lại Kiểm tra nhanh + Xem trước MathJax v3 + cờ trạng thái mở phòng ngay trong cùng lượt nạp (không cần tải lại trang)
   */
  async function runAutoNormalizeAndSyncUI(input, opts) {
    const options = opts || {};
    const roomCode = $('roomCode').value.trim().toUpperCase();
    resetExamSessionState(roomCode, { keepPasteBox: Boolean(options.keepPasteBox) });
    if (currentRoom) {
      examSessionState.lastPublishStatus = null;
      if ($('roomPublishStatusSummary')) $('roomPublishStatusSummary').classList.add('hidden');
    }

    try {
      if (input.kind === 'docx') {
        PTO.App.toast('Đang chạy Auto-Normalize (giải nén .docx, phân luồng LaTeX, phục hồi cấu trúc CV 7991 & bảo toàn đồ thị)...', 'info');
      }

      const normRes = await PTO.Parser.autoNormalizeExamInput(input, {
        roomCode,
        scoreConfig: getScoringFromForm()
      });

      currentExam = normRes.exam;
      examSessionState.normalizationReport = normRes.normalizationReport;
      if (currentExam && currentExam._importReport && currentExam._importReport.sourceType === 'docx') {
        examSessionState.rawDocxMeta = currentExam._importReport;
      }

      if (!options.preserveRoomTitle && currentExam.title && !isDisallowedExamTitleText(currentExam.title)) {
        const curTitle = $('roomTitle').value.trim();
        if (input.kind === 'json' || !curTitle || curTitle === DEFAULT_ROOM_TITLE || curTitle.includes('Kiểm tra định kỳ')) {
          $('roomTitle').value = sanitizeRoomTitle(currentExam.title);
        }
      }

      // Đồng bộ tức thì toàn bộ state + Kiểm tra nhanh + Xem trước MathJax v3
      const check = updateQuickCheckUI(true);
      const rep = normRes.normalizationReport;

      if (check.counts.total === 0) {
        PTO.App.toast(`Không tách được câu hỏi chuẩn CV 7991 từ "${rep.sourceName}". Kiểm tra lại tiêu đề PHẦN I/II/III/IV.`, 'warning');
      } else if (check.realMediaErrorsCount > 0) {
        PTO.App.toast(`Đã chuẩn hóa ${check.counts.total} câu — phát hiện ${check.realMediaErrorsCount} ảnh đồ thị thật bị thiếu / 0 byte / hỏng!`, 'warning');
      } else if (check.totalWmfErrors > 0) {
        PTO.App.toast(`Đã chuẩn hóa ${check.counts.total} câu (${check.pipelineLabel}) — còn ${check.totalWmfErrors} slot .wmf/.emf chưa có LaTeX!`, 'warning');
      } else {
        const extras = [];
        if (rep.unprefixedQuestionsRecovered > 0) extras.push(`phục hồi ${rep.unprefixedQuestionsRecovered} câu thiếu tiền tố`);
        if (rep.inlineAnswerTagsExtracted > 0) extras.push(`gom ${rep.inlineAnswerTagsExtracted} thẻ (ĐS:...)`);
        if (rep.restoredOverrides > 0) extras.push(`khôi phục ${rep.restoredOverrides} wmfOverrides`);
        PTO.App.toast(
          `Auto-Normalize hoàn tất (${rep.sourceName}): ${check.counts.total} câu (${check.counts.p1} TN + ${check.counts.p2} Đ/S + ${check.counts.p3} TLN), ${check.preservedOriginalImages}/${check.imgCount} ảnh gốc${extras.length ? ' • ' + extras.join(', ') : ''}!`,
          'success'
        );
      }
      return normRes;
    } catch (err) {
      updateQuickCheckUI(true);
      PTO.App.toast('Lỗi nạp & chuẩn hóa đề: ' + err.message, 'danger');
      return null;
    }
  }

  async function handleExamFile(file) {
    const ext = (file.name.split('.').pop() || '').toLowerCase();
    if (ext === 'docx') {
      await runAutoNormalizeAndSyncUI({ kind: 'docx', file });
    } else if (ext === 'json') {
      await runAutoNormalizeAndSyncUI({ kind: 'json', file });
    } else {
      resetExamSessionState($('roomCode').value.trim().toUpperCase());
      updateQuickCheckUI(false);
      PTO.App.toast('Chỉ hỗ trợ file .docx hoặc .json.', 'warning');
    }
  }

  function persistCurrentExamDraftOverrides() {
    if (!currentExam || !PTO.SlotOverrides) return;
    const examId = PTO.SlotOverrides.ensureExamId(currentExam);
    const ov = PTO.SlotOverrides.getOverrides(examId);
    examSessionState.wmfOverrides = ov;
    if (currentRoom) {
      currentRoom.slotOverrides = ov;
      currentRoom.wmfOverrides = ov;
      currentRoom.exam = currentExam;
      PTO.Storage.saveRoom(currentRoom).catch(() => {});
    }
  }

  async function handleAutoFillLatexMapFile(e) {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!file || !currentExam) return;
    const ext = (file.name.split('.').pop() || '').toLowerCase();
    try {
      let source = null;
      if (ext === 'json') {
        source = JSON.parse(await file.text());
      } else if (ext === 'docx') {
        PTO.App.toast('Đang đọc file đối chiếu LaTeX (.docx) để khớp chéo theo câu/đáp án & ngữ cảnh...', 'info');
        source = await PTO.Parser.parseDocxFile(file);
      } else {
        return PTO.App.toast('Chỉ hỗ trợ file .docx (bản chuẩn hóa LaTeX) hoặc .json (map công thức).', 'warning');
      }

      const res = PTO.Parser.applyLatexFormulaMap(currentExam, source, { sourceTag: 'matched_file', overwrite: false });
      persistCurrentExamDraftOverrides();
      const check = updateQuickCheckUI(true);
      if ($('inlinePreviewContent')) PTO.Math.renderMath($('inlinePreviewContent'));
      if (res.filledCount > 0) {
        PTO.App.toast(
          `Đã khớp chéo & tự điền LaTeX [matched_file] cho ${res.filledCount}/${res.totalSlots} slot .wmf/.emf! Còn lại: ${check.totalWmfErrors} slot chưa thay thế.`,
          check.totalWmfErrors === 0 ? 'success' : 'info'
        );
      } else {
        PTO.App.toast('Không tìm thấy slot .wmf/.emf nào khớp vị trí/ngữ cảnh để điền tự động.', 'warning');
      }
    } catch (err) {
      PTO.App.toast('Lỗi nạp file đối chiếu LaTeX: ' + err.message, 'danger');
    }
  }

  /**
   * Điền LaTeX còn thiếu theo lô bằng Gemini AI CHỈ cho các slot [wmf-k] trống sau bước XML & khớp file.
   * Gắn nhãn nguồn ai_assisted (reviewed = false) bắt buộc hiện viền/nhãn rà soát; TUYỆT ĐỐI không tự bịa đáp án Đ/S hay TLN.
   */
  async function runAiBatchFillMissingSlots() {
    if (!currentExam || !PTO.SlotOverrides) return;
    if (!PTO.Gemini || !PTO.Gemini.hasApiKey()) {
      PTO.App.toast('Chưa cấu hình Gemini API Key! Mở ⚙️ Cấu hình để nhập API Key trước khi điền bằng AI.', 'warning');
      if (PTO.App && PTO.App.openSettingsModal) PTO.App.openSettingsModal();
      return;
    }

    const examId = PTO.SlotOverrides.ensureExamId(currentExam);
    const allSlots = PTO.SlotOverrides.extractExamErrorSlots(currentExam);
    const overrides = PTO.SlotOverrides.getOverrides(examId);
    const missingSlots = allSlots.filter((s) => !(overrides[s.slotId] && overrides[s.slotId].value));
    if (missingSlots.length === 0) {
      return PTO.App.toast('Không còn slot .wmf/.emf trống nào cần AI điền!', 'info');
    }

    // Chuẩn bị ngữ cảnh thuần (không gửi đáp án, không gửi ảnh .wmf thô)
    const getPlainContext = (slot) => {
      const ctx = findQuestionContextById(slot.qid);
      if (!ctx || !ctx.q) return '';
      const strip = (h) => String(h || '')
        .replace(/<span\b[^>]*\bdata-slot-id=["']([^"']+)["'][^>]*>[\s\S]*?(?:<\/span>|$)/gi, ' [$1] ')
        .replace(/<img\b[^>]*>/gi, ' [HÌNH] ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      const parts = [strip(ctx.q.text)];
      if (ctx.partKey === 'part1' && Array.isArray(ctx.q.options)) {
        ctx.q.options.forEach((o) => parts.push(`${o.key}. ${strip(o.text)}`));
      } else if (ctx.partKey === 'part2' && Array.isArray(ctx.q.statements)) {
        ctx.q.statements.forEach((st) => parts.push(`${st.key}) ${strip(st.text)}`));
      }
      return parts.join(' | ').slice(0, 650);
    };

    const slotContexts = missingSlots.map((s) => ({
      slotId: s.slotId,
      questionLabel: `${s.partLabel} - Câu ${s.questionNumber}`,
      location: s.location,
      contextText: getPlainContext(s)
    }));

    const btn = $('btnAiBatchFillLatex');
    const prevLabel = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = `⏳ AI đang điền 0/${slotContexts.length}...`; }

    try {
      const res = await PTO.Gemini.fillMissingLatexSlotsBatch(slotContexts, {
        batchSize: 6,
        maxRetries: 2,
        timeoutMs: 22000,
        onProgress: ({ batchIndex, totalBatches, doneSlots, totalSlots }) => {
          if (btn) btn.textContent = `⏳ Lô ${batchIndex}/${totalBatches} (${doneSlots}/${totalSlots})...`;
        }
      });

      if (res.filledCount > 0) {
        PTO.SlotOverrides.applyOverridesMap(examId, res.filledMap, 'ai_assisted');
        persistCurrentExamDraftOverrides();
      }
      const check = updateQuickCheckUI(true);
      if ($('inlinePreviewContent')) PTO.Math.renderMath($('inlinePreviewContent'));

      if (res.filledCount > 0) {
        PTO.App.toast(
          `AI (${res.modelUsed || 'Gemini'}) đã gợi ý LaTeX cho ${res.filledCount}/${slotContexts.length} slot [ai_assisted]! Vui lòng rà soát các công thức viền vàng rồi bấm "✅ Duyệt slot AI".`,
          'warning'
        );
      } else {
        PTO.App.toast('AI không đủ ngữ cảnh chắc chắn để điền tự động slot nào (không đoán bừa). Hãy dùng "Sửa slot lỗi" hoặc OCR ảnh chụp.', 'info');
      }
    } catch (err) {
      PTO.App.toast('Lỗi AI điền LaTeX theo lô: ' + err.message, 'danger');
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = prevLabel || '🤖 Điền LaTeX còn thiếu bằng AI'; }
    }
  }

  function approveAllAiSlotsAction() {
    if (!currentExam || !PTO.SlotOverrides) return;
    const examId = PTO.SlotOverrides.ensureExamId(currentExam);
    const count = PTO.SlotOverrides.approveAllAiOverrides(examId);
    if (count === 0) {
      return PTO.App.toast('Không có slot AI nào đang chờ duyệt.', 'info');
    }
    persistCurrentExamDraftOverrides();
    updateQuickCheckUI(true);
    if ($('inlinePreviewContent')) PTO.Math.renderMath($('inlinePreviewContent'));
    PTO.App.toast(`Đã duyệt xong ${count} slot LaTeX do AI gợi ý!`, 'success');
  }

  function approveSingleSlot(slotId) {
    if (!currentExam || !PTO.SlotOverrides) return;
    const examId = PTO.SlotOverrides.ensureExamId(currentExam);
    PTO.SlotOverrides.approveSlotOverride(examId, slotId);
    afterSlotOverrideChanged(slotId);
    PTO.App.toast(`Đã duyệt slot AI [${slotId}]!`, 'success');
  }

  function updateQuickCheckUI(showMessages) {
    const scoreConfig = getScoringFromForm();
    const res = PTO.Parser.quickValidateExam(currentExam, scoreConfig, examSessionState.rawDocxMeta, examSessionState.brokenRenderImages);

    // Đồng bộ đầy đủ examSessionState: examDraft, examPublic (không chứa đáp án), answerKey, roomKeys, scoreConfig, wmfOverrides, mediaInventory
    const roomId = $('roomCode').value.trim().toUpperCase();
    const parts = (currentExam && currentExam.parts) || { part1: [], part2: [], part3: [], part4: [] };
    const wmfOverrides = (res.examId && PTO.SlotOverrides) ? PTO.SlotOverrides.getOverrides(res.examId) : {};
    const answerKey = (currentExam && PTO.Cv7991Parser && PTO.Cv7991Parser.extractAnswerKeySnapshot)
      ? PTO.Cv7991Parser.extractAnswerKeySnapshot(currentExam)
      : { part1: [], part2: [], part3: [] };
    const examPublic = (currentExam && PTO.Storage && PTO.Storage.stripExamForPublic)
      ? PTO.Storage.stripExamForPublic(currentExam)
      : null;
    const roomKeys = (currentExam && PTO.Storage && PTO.Storage.extractTeacherPrivateKey)
      ? PTO.Storage.extractTeacherPrivateKey({ code: roomId, scoring: scoreConfig, exam: currentExam })
      : null;

    examSessionState.roomId = roomId;
    examSessionState.examId = res.examId || '';
    examSessionState.pipelineMode = res.pipelineMode || 'latex_normalized';
    examSessionState.pipelineLabel = res.pipelineLabel || '';
    examSessionState.examDraft = currentExam;
    examSessionState.examPublic = examPublic;
    examSessionState.answerKey = answerKey;
    examSessionState.roomKeys = roomKeys;
    examSessionState.scoreConfig = scoreConfig;
    examSessionState.wmfOverrides = wmfOverrides;
    examSessionState.mediaInventory = res.mediaInventory || [];
    examSessionState.preservedOriginalImages = res.preservedOriginalImages || 0;
    examSessionState.isReadyToOpenRoom = Boolean(res.isReadyToOpenRoom);
    examSessionState.syncedAt = Date.now();
    examSessionState.parts = parts;
    examSessionState.questions = [].concat(parts.part1 || [], parts.part2 || [], parts.part3 || [], parts.part4 || []);
    examSessionState.wmfStats = {
      totalWmfErrors: res.totalWmfErrors,
      resolvedSlotCount: res.resolvedSlotCount,
      groupedCount: (res.wmfGroupedByQuestion || []).length
    };
    examSessionState.orphanWmfCount = res.orphanWmfCount || 0;
    examSessionState.warnings = res.warnings.slice();

    $('statP1').textContent = res.counts.p1;
    $('statP2').textContent = res.counts.p2;
    $('statP3').textContent = res.counts.p3;
    $('statP4').textContent = res.counts.p4;
    $('statImg').textContent = res.imgCount;
    $('statTotalScore').textContent = res.totalScore;

    // Chặn thao tác sai luồng: disable "Lưu & Mở phòng thi" và "Xuất gói đề (.json)" khi totalQuestions === 0
    const isEmpty = res.counts.total === 0;
    const btnSave = $('btnSaveOpenRoom');
    const btnExportPkg = $('btnExportRoomPackage');
    if (btnSave) {
      btnSave.disabled = isEmpty;
      btnSave.title = isEmpty ? 'Hãy nạp đề thi (ít nhất 1 câu hỏi) trước khi mở phòng' : 'Lưu cấu hình & mở phòng thi';
    }
    if (btnExportPkg) {
      btnExportPkg.disabled = isEmpty;
      btnExportPkg.title = isEmpty ? 'Đề đang trống (0 câu) — nạp đề trước khi xuất gói' : 'Xuất file JSON gói đề (kèm answerKey & wmfOverrides)';
    }

    const warnBox = $('examCheckWarnings');
    if (!showMessages && isEmpty) {
      warnBox.classList.add('hidden');
    } else {
      warnBox.classList.remove('hidden', 'ok', 'warn');
      if (res.warnings.length === 0) {
        warnBox.classList.add('ok');
        warnBox.innerHTML = `<strong>✅ Đề thi hợp lệ!</strong> Tổng ${res.counts.total} câu (${res.counts.p1} TN + ${res.counts.p2} Đ/S + ${res.counts.p3} TLN + ${res.counts.p4} TL), ${res.imgCount} ảnh/đồ thị (${PTO.Parser.formatBytes(res.payloadBytes)}), tổng thang điểm <strong>${res.totalScore}</strong>.`;
      } else {
        warnBox.classList.add('warn');
        warnBox.innerHTML = `<strong>⚠️ Cần kiểm tra (${res.warnings.length} lưu ý):</strong><ul style="margin:6px 0 0;padding-left:18px;">${res.warnings.slice(0, 8).map((w) => `<li>${PTO.Math.escapeHtml(w)}</li>`).join('')}${res.warnings.length > 8 ? `<li>... và ${res.warnings.length - 8} mục khác (xem chi tiết tại khung Xem trước bên dưới).</li>` : ''}</ul>`;
      }
    }

    // Hiển thị rõ trạng thái "Chưa đủ dữ liệu mở phòng" nếu còn slot .wmf/.emf chưa thay thế
    // + cảnh báo nhẹ màu vàng bên cạnh badge xanh nếu Tổng điểm != 10
    const readyBanner = $('roomReadinessBanner');
    const readyBadge = $('inlineReadinessBadge');
    const scoreScaleBadge = $('inlineScoreScaleBadge');
    const scoreNotTen = res.counts.total > 0 && Math.abs(res.totalScore - 10) > 0.001;
    const scoreScaleNoteHtml = scoreNotTen
      ? `<div style="margin-top:6px;padding:6px 9px;border-radius:6px;background:#fef3c7;border:1px solid #fcd34d;color:#92400e;font-size:0.82rem;">⚠️ <strong>Lưu ý:</strong> Tổng điểm hiện là <strong>${res.totalScore} ≠ 10.0</strong> — hãy điều chỉnh điểm/câu ở bảng <em>Cấu hình phòng thi</em> nếu cần thang 10.</div>`
      : '';

    if (scoreScaleBadge) {
      if (scoreNotTen) {
        scoreScaleBadge.className = 'badge badge-warning';
        scoreScaleBadge.textContent = `⚠️ Lưu ý: Tổng điểm hiện là ${res.totalScore} ≠ 10.0 — hãy điều chỉnh điểm/câu ở bảng Cấu hình phòng thi nếu cần thang 10`;
      } else {
        scoreScaleBadge.classList.add('hidden');
      }
    }

    const realMediaErrs = res.realMediaErrorsCount || 0;
    const unreviewedAi = res.unreviewedAiSlotsCount || 0;
    const fStats = res.inlineFormulaStats || {};
    const autoFilledNote = res.autoResolvedFormulaCount > 0
      ? ` (đã tự điền LaTeX cho ${res.autoResolvedFormulaCount} slot)`
      : '';
    const formulaOkNote = fStats.totalFormulaCount > 0
      ? ` • 📐 ${fStats.totalFormulaCount} công thức LaTeX/OMML sẵn sàng${autoFilledNote}`
      : '';

    if ($('btnAutoFillLatexMap')) {
      $('btnAutoFillLatexMap').classList.toggle('hidden', !currentExam || res.totalWmfErrors === 0);
    }
    if ($('btnAiBatchFillLatex')) {
      $('btnAiBatchFillLatex').classList.toggle('hidden', !currentExam || res.totalWmfErrors === 0);
    }
    if ($('btnApproveAllAiSlots')) {
      $('btnApproveAllAiSlots').classList.toggle('hidden', !currentExam || unreviewedAi === 0);
      if (unreviewedAi > 0) $('btnApproveAllAiSlots').textContent = `✅ Duyệt ${unreviewedAi} slot AI`;
    }

    if (!currentExam || res.counts.total === 0) {
      readyBanner.classList.add('hidden');
      readyBadge.classList.add('hidden');
    } else if (realMediaErrs > 0) {
      // (a) Lỗi chặn mở phòng: thiếu / hỏng / 0 byte ảnh đồ thị thật
      const reasons = [];
      if (res.brokenRealImages && res.brokenRealImages.length > 0) {
        reasons.push(`<strong>${res.brokenRealImages.length} ảnh đồ thị thật bị hỏng / 0 byte / không render được</strong>`);
      }
      if (res.missingRealFigureQuestions && res.missingRealFigureQuestions.length > 0) {
        reasons.push(`<strong>${res.missingRealFigureQuestions.length} câu thiếu ảnh đồ thị thật</strong>`);
      }
      if (res.droppedMediaCount > 0) {
        reasons.push(`<strong>${res.droppedMediaCount} ảnh đồ thị neo trong document.xml chưa gắn vào câu</strong>`);
      }
      readyBanner.className = 'check-warnings warn mt-12';
      readyBanner.innerHTML = `<strong>🚫 Lỗi chặn mở phòng (Ảnh đồ thị thật):</strong> ${reasons.join(' • ')}.${scoreScaleNoteHtml}`;
      readyBadge.className = 'badge badge-danger';
      readyBadge.textContent = `🚫 Lỗi ảnh đồ thị thật (${realMediaErrs})`;
    } else if (res.totalWmfErrors > 0 || unreviewedAi > 0 || res.missingAnswerCount > 0) {
      // (b) Cảnh báo rà soát: còn slot .wmf chưa điền, slot AI chưa duyệt hoặc đáp án trống — vẫn cho lưu nháp / chạy thử
      const reviewReasons = [];
      if (res.totalWmfErrors > 0) reviewReasons.push(`còn <strong>${res.totalWmfErrors} slot .wmf/.emf</strong> chưa có LaTeX`);
      if (unreviewedAi > 0) reviewReasons.push(`<strong>${unreviewedAi} slot AI (viền vàng)</strong> chưa duyệt`);
      if (res.missingAnswerCount > 0) reviewReasons.push(`<strong>${res.missingAnswerCount} câu</strong> thiếu đáp án (Phần I–III)`);
      readyBanner.className = 'check-warnings warn mt-12';
      readyBanner.innerHTML = `<strong>⚠️ Cảnh báo rà soát (vẫn cho lưu nháp / chạy thử):</strong> ${reviewReasons.join(' • ')}. (Ảnh đồ thị thật: <strong>${res.preservedOriginalImages}/${res.imgCount} hợp lệ</strong>).${scoreScaleNoteHtml}`;
      readyBadge.className = 'badge badge-warning';
      readyBadge.textContent = `⚠️ Cần rà soát (${res.totalWmfErrors ? `${res.totalWmfErrors} slot` : (unreviewedAi ? `${unreviewedAi} AI` : `${res.missingAnswerCount} đáp án`)})`;
    } else {
      readyBanner.className = 'check-warnings ok mt-12';
      readyBanner.innerHTML = `<strong>✅ Đủ dữ liệu mở phòng:</strong> Đủ đáp án Phần I–III • 🖼️ <strong>${res.preservedOriginalImages}/${res.imgCount} ảnh đồ thị thật hợp lệ</strong>${formulaOkNote}.${scoreScaleNoteHtml}`;
      readyBadge.className = 'badge badge-success';
      readyBadge.textContent = '✅ Đủ dữ liệu mở phòng';
    }

    renderInlinePreview(res);
    return res;
  }

  /**
   * Hiển thị khung "Xem trước đề thi" ngay sau khi nạp .docx / .json / dán văn bản:
   * - Thống kê tổng số câu hỏi, số ảnh trích xuất thành công, cảnh báo thiếu ảnh/WMF-EMF, dung lượng localStorage
   * - Tự động render công thức $...$ và $$...$$ bằng MathJax v3
   */
  function renderInlinePreview(checkRes) {
    const card = $('inlinePreviewCard');
    if (!currentExam || !checkRes || checkRes.counts.total === 0) {
      card.classList.add('hidden');
      return;
    }

    card.classList.remove('hidden');
    const c = checkRes.counts;
    const rep = checkRes.importReport || null;
    const missingTotal = checkRes.missingMediaQuestions.length + (checkRes.unsupportedImages.length > 0 && checkRes.missingMediaQuestions.filter((m) => m.type === 'wmf_emf').length === 0 ? checkRes.unsupportedImages.length : 0);

    const metaParts = [
      (currentExam.title || 'Đề thi').replace(/\s+/g, ' ').trim(),
      checkRes.pipelineLabel || '',
      rep && rep.fileName ? `Nguồn: ${rep.fileName}` : '',
      rep && rep.ommlConvertedCount ? `Đã khôi phục ${rep.ommlConvertedCount} công thức Word OMML → LaTeX` : ''
    ].filter(Boolean);
    $('inlinePreviewMeta').textContent = metaParts.join(' • ');
    $('pvTotalQ').textContent = c.total;
    $('pvBreakdownQ').textContent = `${c.p1} TN • ${c.p2} Đ/S • ${c.p3} TLN • ${c.p4} TL`;

    $('pvExtractedImg').textContent = checkRes.imgCount;
    if (checkRes.imgCount > 0) {
      const pres = checkRes.preservedOriginalImages != null ? checkRes.preservedOriginalImages : checkRes.imgCount;
      if (rep && rep.compressedImages > 0 && rep.originalImageBytes > 0) {
        const savedPct = Math.max(0, Math.round((1 - rep.optimizedImageBytes / rep.originalImageBytes) * 100));
        $('pvImgOptInfo').textContent = `Giữ nguyên ${pres}/${checkRes.imgCount} ảnh gốc • Nén ${rep.compressedImages} ảnh nặng (-${savedPct}%)`;
      } else {
        $('pvImgOptInfo').textContent = `Giữ nguyên ${pres}/${checkRes.imgCount} ảnh gốc sắc nét (PNG/JPEG/SVG)`;
      }
    } else {
      $('pvImgOptInfo').textContent = 'Không có ảnh nhúng';
    }

    const realErrCount = checkRes.realMediaErrorsCount || 0;
    const unresolvedWmf = checkRes.totalWmfErrors || 0;
    const blockingMediaCount = realErrCount + unresolvedWmf;
    $('pvMissingImg').textContent = blockingMediaCount;
    const missBox = $('pvMissingMetricBox');
    // Chỉ tô đỏ/cam khi có ảnh đồ thị thật bị thiếu/hỏng (0 byte / không render được) hoặc còn slot .wmf chưa có LaTeX
    missBox.classList.toggle('p-metric-danger', realErrCount > 0 || unresolvedWmf > 0);
    missBox.classList.toggle('p-metric-amber', false);
    missBox.classList.toggle('p-metric-green', blockingMediaCount === 0);
    if (blockingMediaCount === 0) {
      const fTotal = (checkRes.inlineFormulaStats && checkRes.inlineFormulaStats.totalFormulaCount) || 0;
      $('pvMissingSub').textContent = fTotal > 0
        ? `0 ảnh đồ thị lỗi • ${fTotal} công thức đã có LaTeX`
        : '0 ảnh đồ thị lỗi / thiếu';
    } else {
      const subParts = [];
      if (checkRes.brokenRealImages && checkRes.brokenRealImages.length) subParts.push(`${checkRes.brokenRealImages.length} ảnh hỏng/0B`);
      if (checkRes.missingRealFigureQuestions && checkRes.missingRealFigureQuestions.length) subParts.push(`${checkRes.missingRealFigureQuestions.length} thiếu đồ thị`);
      if (unresolvedWmf > 0) subParts.push(`${unresolvedWmf} slot .wmf chưa có LaTeX`);
      $('pvMissingSub').textContent = subParts.join(' • ');
    }

    $('pvPayloadSize').textContent = PTO.Parser.formatBytes(checkRes.payloadBytes);
    $('pvQuotaPercent').textContent = `${checkRes.quotaPercent}% / 5 MB giới hạn localStorage`;

    // Thanh tóm tắt kết quả Auto-Normalize 4 bước (hiển thị minh bạch trạng thái chuẩn hóa & dữ liệu còn thiếu nếu có)
    const normBar = $('autoNormalizeStatusBar');
    if (normBar) {
      const sr = checkRes.structureRecovery || {};
      const fStats = checkRes.inlineFormulaStats || {};
      const badges = [
        `<strong>${PTO.Math.escapeHtml(checkRes.pipelineLabel || 'Auto-Normalize CV 7991')}</strong>`,
        `CV 7991: ${c.p1} TN + ${c.p2} Đ/S + ${c.p3} TLN${c.p4 ? ` + ${c.p4} TL` : ''}`,
        `Đồ thị thật: ${checkRes.preservedOriginalImages}/${checkRes.imgCount} gốc`
      ];
      if (fStats.ommlCount > 0 || fStats.symCount > 0) {
        badges.push(`Khôi phục XML: ${fStats.ommlCount} OMML${fStats.symCount ? ` + ${fStats.symCount} ký hiệu` : ''}`);
      }
      if (sr.unprefixedQuestionsRecovered > 0) {
        badges.push(`Phục hồi ${sr.unprefixedQuestionsRecovered} câu thiếu "Câu X."`);
      }
      if (sr.inlineAnswerTagsExtracted > 0) {
        badges.push(`Gom ${sr.inlineAnswerTagsExtracted} thẻ (ĐS:...)`);
      }
      if (checkRes.missingAnswerCount > 0) {
        badges.push(`⚠️ Thiếu đáp án: ${checkRes.missingAnswerCount} câu`);
      }
      if (unresolvedWmf > 0) {
        badges.push(`⚠️ Thiếu công thức gốc: ${unresolvedWmf} slot .wmf/.emf`);
      }
      if (checkRes.unreviewedAiSlotsCount > 0) {
        badges.push(`🤖 Cần rà soát: ${checkRes.unreviewedAiSlotsCount} slot AI`);
      }
      if (realErrCount > 0) {
        badges.push(`🚨 Lỗi/Thiếu ảnh đồ thị: ${realErrCount}`);
      }
      const hasAnyMissing = realErrCount > 0 || unresolvedWmf > 0 || checkRes.missingAnswerCount > 0 || checkRes.unreviewedAiSlotsCount > 0;
      normBar.className = `check-warnings ${hasAnyMissing ? 'warn' : 'ok'}`;
      normBar.innerHTML = `🔄 <strong>Auto-Normalize &amp; Auto-Update:</strong> ${badges.join(' • ')}`;
      normBar.classList.remove('hidden');
    }

    // Hộp cảnh báo đỏ/cam: CHỈ hiển thị cho ảnh đồ thị thật bị thiếu/hỏng (0 byte / không render được)
    // hoặc slot .wmf/.emf THẬT SỰ chưa điền LaTeX (KHÔNG báo đỏ cho công thức đã có LaTeX!)
    const alertsEl = $('inlineMediaAlerts');
    let alertHtml = '';
    if (realErrCount > 0) {
      const realItems = [];
      (checkRes.brokenRealImages || []).forEach((b) => {
        realItems.push(`${b.questionId} (${b.fileName}): ${b.isZeroByte ? 'ảnh 0 byte' : 'ảnh hỏng hoặc trình duyệt không render được'}.`);
      });
      (checkRes.missingRealFigureQuestions || []).forEach((m) => {
        realItems.push(m.reason);
      });
      if (checkRes.droppedMediaCount > 0) {
        realItems.push(`Thiếu ${checkRes.droppedMediaCount} ảnh đồ thị thật (PNG/JPG/SVG) từ word/document.xml.`);
      }
      alertHtml += `
        <div class="media-alert-box media-alert-danger">
          <strong>🚨 Phát hiện ${realErrCount} lỗi ảnh đồ thị thật (PNG/JPG/SVG bị thiếu, 0 byte hoặc không render được):</strong>
          <ul>
            ${realItems.map((txt) => `<li>${PTO.Math.escapeHtml(txt)}</li>`).join('')}
          </ul>
        </div>`;
    }
    if (unresolvedWmf > 0) {
      const grouped = checkRes.wmfGroupedByQuestion || [];
      alertHtml += `
        <div class="media-alert-box media-alert-warn">
          <strong>⚠️ Còn ${unresolvedWmf} slot công thức .WMF / .EMF chưa có LaTeX${grouped.length ? ` trên ${grouped.length} câu` : ''}:</strong>
          <p style="margin:4px 0;">Bấm <strong>"📐 Tự điền LaTeX (.docx/.json)"</strong> để tự khớp từ bản chuẩn hóa LaTeX, hoặc bấm <strong>"🛠️ Sửa slot lỗi"</strong> từng câu.</p>
          ${grouped.length ? `
            <div class="wmf-group-chips">
              ${grouped.map((g) => `<span class="wmf-chip">${PTO.Math.escapeHtml(g.label)}: <span>${g.count} slot chưa có LaTeX</span></span>`).join('')}
            </div>` : ''}
        </div>`;
    }
    const otherWarnings = (checkRes.nonWmfWarnings || []).filter((w) => !/ảnh đồ thị thật|hình vẽ\/đồ thị thật|0 byte/i.test(w));
    if (otherWarnings.length > 0) {
      alertHtml += `
        <div class="media-alert-box media-alert-warn">
          <strong>ℹ️ Lưu ý cấu trúc / đáp án (${otherWarnings.length} mục):</strong>
          <ul>
            ${otherWarnings.map((w) => `<li>${PTO.Math.escapeHtml(w)}</li>`).join('')}
          </ul>
        </div>`;
    }
    if (alertHtml) {
      alertsEl.innerHTML = alertHtml;
      alertsEl.classList.remove('hidden');
    } else {
      alertsEl.innerHTML = '';
      alertsEl.classList.add('hidden');
    }

    // Hiển thị phần ĐÁP ÁN / HƯỚNG DẪN CHẤM đã tách riêng ở cuối file (nếu có)
    const akBox = $('inlineAnswerKeyBox');
    const ak = checkRes.answerKeySection;
    if (ak && ak.found) {
      akBox.innerHTML = `
        <details class="paste-accordion" style="margin-bottom:14px;background:#f0fdf4;border-color:#86efac;">
          <summary style="color:#15803d;">📑 Đã tự động tách riêng phần "${PTO.Math.escapeHtml(ak.heading || 'ĐÁP ÁN / HƯỚNG DẪN CHẤM')}" ở cuối file (tự khớp ${ak.appliedCount || 0} đáp án/gợi ý)</summary>
          <div style="margin-top:10px;max-height:220px;overflow:auto;background:#fff;padding:10px;border-radius:8px;border:1px solid #bbf7d0;font-size:0.86rem;">
            ${ak.rawHtml ? PTO.Math.sanitizeExamHtml(ak.rawHtml) : PTO.Math.escapeHtml(ak.plainText || '')}
          </div>
        </details>`;
      akBox.classList.remove('hidden');
      PTO.Math.renderMath(akBox);
    } else {
      akBox.innerHTML = '';
      akBox.classList.add('hidden');
    }

    // Danh sách câu hỏi xem trước (áp dụng overrides động theo examId mà KHÔNG ghi đè đề gốc)
    const examId = PTO.SlotOverrides ? PTO.SlotOverrides.ensureExamId(currentExam) : '';
    const overridesMap = (examId && PTO.SlotOverrides) ? PTO.SlotOverrides.getOverrides(examId) : {};
    const resolveHtml = (raw) => (PTO.SlotOverrides ? PTO.SlotOverrides.resolveExamHtml(examId, raw, overridesMap) : (raw || ''));
    const allErrorSlots = checkRes.errorSlots || (PTO.SlotOverrides ? PTO.SlotOverrides.extractExamErrorSlots(currentExam) : []);

    const getSlotActionBtn = (qid) => {
      const qSlots = allErrorSlots.filter((s) => s.qid === qid);
      if (qSlots.length === 0) return '';
      const unresolved = qSlots.filter((s) => !overridesMap[s.slotId] || !overridesMap[s.slotId].value).length;
      if (unresolved > 0) {
        return `<button type="button" class="btn btn-xs btn-danger" onclick="PTO.Teacher.openFixSlotsModal('${qid}')">🛠️ Sửa slot lỗi (${unresolved})</button>`;
      }
      return `<button type="button" class="btn btn-xs btn-outline" onclick="PTO.Teacher.openFixSlotsModal('${qid}')">✅ Đã thay ${qSlots.length} slot</button>`;
    };

    const wmfQIds = new Set((checkRes.wmfGroupedByQuestion || []).map((g) => g.qid));
    const noAnswerQIds = new Set();
    const warnQIds = new Set(checkRes.missingMediaQuestions.map((m) => m.qid));
    const p = currentExam.parts;
    p.part1.forEach((q) => {
      if (!q.answer) noAnswerQIds.add(q.id);
      if (!q.options || q.options.length < 4 || !q.answer) warnQIds.add(q.id);
    });
    p.part2.forEach((q) => {
      const missAns = !q.statements || q.statements.length === 0 || q.statements.some((s) => s.answer !== true && s.answer !== false);
      if (missAns) noAnswerQIds.add(q.id);
      if (!q.statements || q.statements.length < 4 || missAns) warnQIds.add(q.id);
    });
    p.part3.forEach((q) => {
      if (!q.answer) { noAnswerQIds.add(q.id); warnQIds.add(q.id); }
    });
    const matchFilter = (qid, rawHtmlAll) => {
      const resolvedAll = resolveHtml(rawHtmlAll);
      if (inlinePreviewFilter === 'media') return PTO.Math.countEmbeddedMedia(resolvedAll) > 0;
      if (inlinePreviewFilter === 'wmf') return wmfQIds.has(qid) || PTO.Math.countMissingMediaMarkers(resolvedAll) > 0;
      if (inlinePreviewFilter === 'noanswer') return noAnswerQIds.has(qid);
      if (inlinePreviewFilter === 'warn') return warnQIds.has(qid) || PTO.Math.countMissingMediaMarkers(resolvedAll) > 0;
      return true;
    };

    let bodyHtml = '';

    // PHẦN I
    const p1Filtered = p.part1.map((q, i) => ({ q, i })).filter(({ q }) => matchFilter(q.id, q.text + q.options.map((o) => o.text).join('')));
    if (p1Filtered.length) {
      bodyHtml += `<div class="part-banner">PHẦN I. Trắc nghiệm nhiều lựa chọn (${p1Filtered.length}/${p.part1.length} câu)</div>`;
      p1Filtered.forEach(({ q, i }) => {
        const resolvedOpts = q.options.map((o) => ({ key: o.key, text: resolveHtml(o.text) }));
        const gridCls = PTO.Math.getPart1GridClass(resolvedOpts);
        const hasWarn = warnQIds.has(q.id);
        const hasWmf = wmfQIds.has(q.id);
        bodyHtml += `
          <div class="preview-item ${hasWarn ? 'has-media-warn' : ''}">
            <div class="preview-item-head">
              <strong>Câu ${i + 1}</strong>
              <div class="header-actions">
                ${hasWmf ? '<span class="badge badge-danger">⚠️ Thiếu/Lỗi ảnh</span>' : ''}
                ${getSlotActionBtn(q.id)}
                ${q.answer ? `<span class="badge badge-success">Đáp án: ${q.answer}</span>` : '<span class="badge badge-warning">Chưa có đáp án</span>'}
              </div>
            </div>
            <div class="q-stem">${PTO.Math.sanitizeExamHtml(resolveHtml(q.text))}</div>
            <div class="options-grid ${gridCls}">
              ${resolvedOpts.map((o) => `
                <div class="option-item ${q.answer === o.key ? 'selected' : ''}">
                  <span class="option-letter">${o.key}</span>
                  <div class="option-text">${PTO.Math.sanitizeExamHtml(o.text)}</div>
                </div>`).join('')}
            </div>
          </div>`;
      });
    }

    // PHẦN II
    const p2Filtered = p.part2.map((q, i) => ({ q, i })).filter(({ q }) => matchFilter(q.id, q.text + q.statements.map((s) => s.text).join('')));
    if (p2Filtered.length) {
      bodyHtml += `<div class="part-banner">PHẦN II. Trắc nghiệm Đúng / Sai (${p2Filtered.length}/${p.part2.length} câu)</div>`;
      p2Filtered.forEach(({ q, i }) => {
        const hasWarn = warnQIds.has(q.id);
        const hasWmf = wmfQIds.has(q.id);
        bodyHtml += `
          <div class="preview-item ${hasWarn ? 'has-media-warn' : ''}">
            <div class="preview-item-head">
              <strong>Câu ${i + 1}</strong>
              <div class="header-actions">
                ${hasWmf ? '<span class="badge badge-danger">⚠️ Thiếu/Lỗi ảnh</span>' : ''}
                ${getSlotActionBtn(q.id)}
              </div>
            </div>
            <div class="q-stem">${PTO.Math.sanitizeExamHtml(resolveHtml(q.text))}</div>
            <div class="tf-table">
              ${q.statements.map((st) => `
                <div class="tf-row">
                  <div class="tf-statement"><strong>${st.key})</strong> ${PTO.Math.sanitizeExamHtml(resolveHtml(st.text))}</div>
                  <span class="badge ${st.answer === true ? 'badge-success' : (st.answer === false ? 'badge-danger' : 'badge-warning')}">
                    ${st.answer === true ? 'Đúng' : (st.answer === false ? 'Sai' : 'Chưa đặt')}
                  </span>
                </div>`).join('')}
            </div>
          </div>`;
      });
    }

    // PHẦN III
    const p3Filtered = p.part3.map((q, i) => ({ q, i })).filter(({ q }) => matchFilter(q.id, q.text));
    if (p3Filtered.length) {
      bodyHtml += `<div class="part-banner">PHẦN III. Trả lời ngắn (${p3Filtered.length}/${p.part3.length} câu)</div>`;
      p3Filtered.forEach(({ q, i }) => {
        const hasWarn = warnQIds.has(q.id);
        const hasWmf = wmfQIds.has(q.id);
        bodyHtml += `
          <div class="preview-item ${hasWarn ? 'has-media-warn' : ''}">
            <div class="preview-item-head">
              <strong>Câu ${i + 1}</strong>
              <div class="header-actions">
                ${hasWmf ? '<span class="badge badge-danger">⚠️ Thiếu/Lỗi ảnh</span>' : ''}
                ${getSlotActionBtn(q.id)}
                ${q.answer ? `<span class="badge badge-success">Đáp số: ${PTO.Math.escapeHtml(q.answer)}</span>` : '<span class="badge badge-warning">Chưa có đáp số</span>'}
              </div>
            </div>
            <div class="q-stem">${PTO.Math.sanitizeExamHtml(resolveHtml(q.text))}</div>
          </div>`;
      });
    }

    // PHẦN IV
    const p4Filtered = p.part4.map((q, i) => ({ q, i })).filter(({ q }) => matchFilter(q.id, q.text));
    if (p4Filtered.length) {
      bodyHtml += `<div class="part-banner">PHẦN IV. Tự luận (${p4Filtered.length}/${p.part4.length} câu)</div>`;
      p4Filtered.forEach(({ q, i }) => {
        const hasWarn = warnQIds.has(q.id);
        const hasWmf = wmfQIds.has(q.id);
        bodyHtml += `
          <div class="preview-item ${hasWarn ? 'has-media-warn' : ''}">
            <div class="preview-item-head">
              <strong>Câu ${i + 1} (${q.maxScore} điểm)</strong>
              <div class="header-actions">
                ${hasWmf ? '<span class="badge badge-danger">⚠️ Thiếu/Lỗi ảnh</span>' : ''}
                ${getSlotActionBtn(q.id)}
              </div>
            </div>
            <div class="q-stem">${PTO.Math.sanitizeExamHtml(resolveHtml(q.text))}</div>
          </div>`;
      });
    }

    const contentEl = $('inlinePreviewContent');
    contentEl.innerHTML = bodyHtml || '<p class="text-muted text-center" style="padding:18px;">Không có câu hỏi nào khớp bộ lọc đang chọn.</p>';

    // Cho phép click phóng to ảnh + tự động bắt lỗi ảnh đồ thị thật không render được (onerror)
    contentEl.querySelectorAll('img').forEach((img) => {
      img.addEventListener('click', () => PTO.App.openLightbox(img.src));
      img.addEventListener('error', () => {
        const key = img.getAttribute('data-media-file') || img.getAttribute('alt') || 'broken_img';
        if (!examSessionState.brokenRenderImages.has(key)) {
          examSessionState.brokenRenderImages.add(key);
          updateQuickCheckUI(false);
        }
      });
    });

    // Render toàn bộ công thức $...$ và $$...$$ bằng MathJax v3 ngay sau khi hiển thị
    PTO.Math.renderMath(contentEl);
  }

  /* ------------------------------------------------------------------------
     NHẬP NHANH ĐÁP ÁN PHẦN I, II, III (JSON / TEXT) & ĐỐI CHIẾU KHÓA TRỰC TIẾP
     ------------------------------------------------------------------------ */
  function openQuickAnswerModal() {
    if (!currentExam) return PTO.App.toast('Chưa có đề thi để nhập đáp án.', 'warning');
    // Luôn tự điền sẵn khóa vừa bóc được từ .docx / đề hiện tại để giáo viên rà soát & sửa nhanh (VD: Câu 3: A -> C)
    fillQuickAnswerTextTemplate();
    renderQuickAnswerAudit();
    PTO.App.openModal('modalQuickAnswerImport');
  }

  function fillQuickAnswerTextTemplate() {
    if (!currentExam) return;
    const p = currentExam.parts;
    const lines = [];
    if (p.part1.length) {
      const p1Pairs = p.part1.map((q, i) => `${i + 1}${q.answer || '?'}`).join(' ');
      lines.push(`PHẦN I: ${p1Pairs}`);
    }
    if (p.part2.length) {
      lines.push('PHẦN II:');
      p.part2.forEach((q, i) => {
        const vals = (q.statements || []).map((s) => (s.answer === true ? 'Đ' : (s.answer === false ? 'S' : '?'))).join('-');
        lines.push(`Câu ${i + 1}: ${vals || '?-?-?-?'}`);
      });
    }
    if (p.part3.length) {
      lines.push('PHẦN III:');
      p.part3.forEach((q, i) => {
        lines.push(`Câu ${i + 1}: ${q.answer || '?'}`);
      });
    }
    $('quickAnswerInput').value = lines.join('\n');
  }

  function fillQuickAnswerJsonTemplate() {
    if (!currentExam) return;
    const snap = PTO.Cv7991Parser.extractAnswerKeySnapshot(currentExam);
    $('quickAnswerInput').value = JSON.stringify(snap, null, 2);
  }

  function renderQuickAnswerAudit() {
    const box = $('quickAnswerAuditBox');
    if (!currentExam || !PTO.Cv7991Parser || !PTO.Cv7991Parser.auditQuickAnswerInput) {
      box.classList.add('hidden');
      return;
    }
    const audit = PTO.Cv7991Parser.auditQuickAnswerInput(currentExam, $('quickAnswerInput').value);
    box.classList.remove('hidden', 'ok', 'warn');

    if (audit.error) {
      box.classList.add('warn');
      box.innerHTML = `<strong>❌ Lỗi cú pháp JSON/Text:</strong> ${PTO.Math.escapeHtml(audit.error)}`;
      return;
    }

    const summary = `Đối chiếu khóa: Phần I <strong>${audit.counts.p1}/${audit.expected.p1}</strong> câu • Phần II <strong>${audit.counts.p2St}/${audit.expected.p2St}</strong> ý (${audit.counts.p2Q}/${audit.expected.p2Q} câu đủ 4 ý) • Phần III <strong>${audit.counts.p3}/${audit.expected.p3}</strong> câu.`;
    if (audit.ok) {
      box.classList.add('ok');
      box.innerHTML = `<strong>✅ Khớp đầy đủ 100%!</strong> ${summary}`;
    } else {
      box.classList.add('warn');
      box.innerHTML = `<strong>⚠️ Lệch / thiếu khóa đáp án:</strong> ${summary}<ul style="margin:4px 0 0;padding-left:18px;">${audit.mismatches.map((m) => `<li>${PTO.Math.escapeHtml(m)}</li>`).join('')}</ul>`;
    }
  }

  function applyQuickAnswersFromModal() {
    if (!currentExam) return;
    try {
      const audit = PTO.Cv7991Parser.auditQuickAnswerInput(currentExam, $('quickAnswerInput').value);
      if (audit.error) {
        return PTO.App.toast('Lỗi cú pháp đáp án: ' + audit.error, 'danger');
      }
      const res = PTO.Cv7991Parser.applyQuickAnswersToExam(currentExam, $('quickAnswerInput').value);
      if (res.totalApplied === 0) {
        return PTO.App.toast('Không nhận diện được đáp án nào khớp với số câu hiện tại. Hãy kiểm tra định dạng!', 'warning');
      }
      const check = updateQuickCheckUI(true);
      PTO.App.closeModal('modalQuickAnswerImport');
      if (currentRoom) {
        currentRoom.exam = currentExam;
        currentRoom.answerKey = PTO.Cv7991Parser.extractAnswerKeySnapshot(currentExam);
        PTO.Storage.saveRoom(currentRoom).catch(() => {});
      }
      PTO.App.toast(
        `Đã lưu khóa: P1 (${res.appliedP1}), P2 (${res.appliedP2} ý), P3 (${res.appliedP3}). Còn thiếu: ${check.missingAnswerCount} câu.`,
        check.missingAnswerCount === 0 ? 'success' : 'warning'
      );
    } catch (err) {
      PTO.App.toast('Lỗi nhập đáp án: ' + err.message, 'danger');
    }
  }

  async function saveAndOpenRoom() {
    const code = $('roomCode').value.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    const title = $('roomTitle').value.trim();
    const duration = Math.max(5, Math.min(240, parseInt($('roomDuration').value, 10) || 45));

    if (code.length !== 6) {
      return PTO.App.toast('Mã phòng phải gồm đúng 6 ký tự chữ/số (VD: VL12A9).', 'warning');
    }
    if (!title || isDisallowedExamTitleText(title)) {
      return PTO.App.toast('Tên kỳ thi không hợp lệ (không bắt đầu bằng "Câu "/"PHẦN ", không xuống dòng, tối đa 120 ký tự). Bấm "↺ Mặc định" để đặt lại.', 'warning');
    }
    if (!currentExam) {
      return PTO.App.toast('Chưa có đề thi! Hãy nạp file .docx/.json hoặc bấm "Nạp đề mẫu Vật lí 12".', 'warning');
    }

    // Bảo toàn ảnh gốc PNG/JPEG/SVG sắc nét; chỉ nén nếu tổng dung lượng đề vượt 4.2MB hoặc ảnh đơn lẻ quá lớn (>450KB)
    const rawSizeBeforeSave = PTO.Parser.estimateExamStorageBytes(currentExam);
    if (rawSizeBeforeSave > 4.2 * 1024 * 1024) {
      await PTO.Parser.optimizeExamImages(currentExam, {
        preserveOriginal: false,
        forceCompress: true,
        maxWidth: 1400,
        maxHeight: 1400,
        quality: 0.85,
        minBytesToCompress: 120 * 1024
      });
    } else {
      await PTO.Parser.optimizeExamImages(currentExam, {
        preserveOriginal: true,
        maxWidth: 1800,
        maxHeight: 1800,
        quality: 0.9,
        minBytesToCompress: 450 * 1024
      });
    }

    const check = updateQuickCheckUI(true);
    if (check.counts.total === 0) {
      return PTO.App.toast('🚫 Lỗi chặn mở phòng: Đề thi chưa có câu hỏi nào.', 'danger');
    }

    // Tách bạch 2 nhóm cảnh báo khi bấm "Lưu & Mở phòng thi":
    // (a) Lỗi chặn mở phòng: ảnh đồ thị thật bị 0 byte / hỏng / không render được -> chặn phát đề hỏng
    const blockingErrors = [];
    if (check.brokenRealImages && check.brokenRealImages.length > 0) {
      blockingErrors.push(`• Có ${check.brokenRealImages.length} ảnh đồ thị thật (PNG/JPG/SVG) bị 0 byte, hỏng hoặc không render được.`);
    }
    if (blockingErrors.length > 0) {
      alert(`🚫 KHÔNG THỂ MỞ PHÒNG THI — PHÁT HIỆN LỖI CHẶN:\n\n${blockingErrors.join('\n')}\n\nVui lòng kiểm tra/thay lại ảnh đồ thị gốc trước khi mở phòng cho học sinh.`);
      return;
    }

    // (b) Cảnh báo rà soát: vẫn cho phép lưu bản nháp / chạy thử nhưng cảnh báo rõ trước khi phát link học sinh
    const reviewWarnings = [];
    if (check.missingRealFigureQuestions && check.missingRealFigureQuestions.length > 0) {
      reviewWarnings.push(`• Có ${check.missingRealFigureQuestions.length} câu nhắc tới hình vẽ/đồ thị thật nhưng chưa thấy ảnh nhúng.`);
    }
    if (check.totalWmfErrors > 0) {
      const qCnt = (check.wmfGroupedByQuestion || []).length;
      reviewWarnings.push(`• Còn ${check.totalWmfErrors} slot công thức .WMF/.EMF${qCnt ? ` trên ${qCnt} câu` : ''} chưa điền LaTeX.`);
    }
    if (check.unreviewedAiSlotsCount > 0) {
      reviewWarnings.push(`• Có ${check.unreviewedAiSlotsCount} slot LaTeX do AI gợi ý [ai_assisted] chưa được giáo viên rà soát/duyệt.`);
    }
    if (check.missingAnswerCount > 0) {
      reviewWarnings.push(`• Còn ${check.missingAnswerCount} câu (Phần I / II / III) chưa có đáp án chuẩn để chấm tự động.`);
    }
    if (reviewWarnings.length > 0) {
      const ok = confirm(
        `⚠️ CẢNH BÁO RÀ SOÁT TRƯỚC KHI PHÁT LINK HỌC SINH:\n\n${reviewWarnings.join('\n')}\n\nBạn vẫn có thể lưu bản nháp / mở phòng chạy thử ngay bây giờ.\n• Chọn OK để tiếp tục Lưu & Mở phòng.\n• Chọn Cancel để quay lại rà soát công thức / bổ sung đáp án.`
      );
      if (!ok) return;
    }

    const examId = PTO.SlotOverrides ? PTO.SlotOverrides.ensureExamId(currentExam) : '';
    const wmfOverrides = examSessionState.wmfOverrides || ((examId && PTO.SlotOverrides) ? PTO.SlotOverrides.getOverrides(examId) : {});
    const room = {
      code,
      title,
      duration,
      is_open: true,
      status: 'open',
      createdAt: (currentRoom && currentRoom.code === code && currentRoom.createdAt) ? currentRoom.createdAt : Date.now(),
      updatedAt: Date.now(),
      scoring: examSessionState.scoreConfig || getScoringFromForm(),
      options: {
        shuffleQuestions: $('optShuffleQuestions').checked,
        shuffleOptions: $('optShuffleOptions').checked,
        showScoreAfterSubmit: $('optShowScoreAfterSubmit').checked,
        requireFullscreen: $('optRequireFullscreen').checked
      },
      pipelineMode: examSessionState.pipelineMode || 'latex_normalized',
      preservedImagesCount: check.preservedOriginalImages || check.imgCount,
      exam: examSessionState.examDraft || currentExam,
      examPublic: examSessionState.examPublic || PTO.Storage.stripExamForPublic(currentExam),
      answerKey: examSessionState.answerKey || ((PTO.Cv7991Parser && PTO.Cv7991Parser.extractAnswerKeySnapshot) ? PTO.Cv7991Parser.extractAnswerKeySnapshot(currentExam) : { part1: [], part2: [], part3: [] }),
      slotOverrides: wmfOverrides,
      wmfOverrides
    };

    try {
      const savedRoom = await PTO.Storage.createRoom(room);
      const finalRoom = savedRoom || room;
      examSessionState.lastPublishStatus = finalRoom._syncStatus || null;
      await refreshRoomSelector();
      loadRoomIntoUI(finalRoom);
      renderPublishStatusSummary(finalRoom, check);
      const syncInfo = finalRoom._syncStatus;
      const adaptedNote = (syncInfo && syncInfo.adaptedColumns && syncInfo.adaptedColumns.length)
        ? ` (đã tự tương thích cột: ${syncInfo.adaptedColumns.join(', ')})`
        : '';
      PTO.App.toast(
        PTO.Storage.isOnlineMode()
          ? `Đã mở phòng Online [${code}] (${check.counts.p1} TN + ${check.counts.p2} Đ/S + ${check.counts.p3} TLN, ${check.preservedOriginalImages}/${check.imgCount} ảnh gốc) — đồng bộ Supabase thành công${adaptedNote}!`
          : `Đã mở phòng thi [${code}] (${check.counts.total} câu, ${check.preservedOriginalImages}/${check.imgCount} ảnh gốc) thành công!`,
        'success'
      );
    } catch (err) {
      PTO.App.toast('Lỗi lưu phòng: ' + err.message, 'danger');
    }
  }

  async function toggleRoomStatus() {
    if (!currentRoom) return;
    const currentlyOpen = (currentRoom.is_open !== undefined && currentRoom.is_open !== null)
      ? Boolean(currentRoom.is_open)
      : (currentRoom.status !== 'closed');
    const nextOpen = !currentlyOpen;

    if (!nextOpen) {
      const ok = confirm(
        `Xác nhận đóng phòng thi [${currentRoom.code}]?\n\n• Học sinh mới sẽ KHÔNG thể vào làm bài.\n• Các học sinh đang làm dở vẫn có thể hoàn thành và nộp bài.`
      );
      if (!ok) return;
    }

    try {
      await PTO.Storage.setRoomOpenStatus(currentRoom.code, nextOpen);
      currentRoom.is_open = nextOpen;
      currentRoom.status = nextOpen ? 'open' : 'closed';
      syncRoomOpenStatusUI(nextOpen);
      await refreshRoomSelector();
      PTO.App.toast(
        nextOpen
          ? `Đã mở lại phòng thi [${currentRoom.code}]!`
          : `Đã đóng phòng thi [${currentRoom.code}] — ngừng nhận thí sinh vào mới.`,
        nextOpen ? 'success' : 'warning'
      );
    } catch (err) {
      PTO.App.toast('Lỗi cập nhật trạng thái phòng: ' + err.message, 'danger');
    }
  }

  async function deleteCurrentRoom() {
    if (!currentRoom) return;
    if (!confirm(`Xóa hoàn toàn phòng thi [${currentRoom.code}] và toàn bộ bài nộp trong phòng này?`)) return;
    const code = currentRoom.code;
    await PTO.Storage.deleteRoom(code);
    resetRoomForm();
    await refreshRoomSelector();
    PTO.App.toast('Đã xóa phòng thi ' + code, 'info');
  }

  /* ------------------------------------------------------------------------
     MODAL SỬA SLOT LỖI (.WMF / .EMF OVERRIDES) + OCR GEMINI + SCRIPT CHUYỂN ĐỔI
     ------------------------------------------------------------------------ */
  function findQuestionContextById(qid) {
    if (!currentExam || !currentExam.parts) return null;
    const p = currentExam.parts;
    const maps = [
      { key: 'part1', label: 'Phần I', list: p.part1 || [] },
      { key: 'part2', label: 'Phần II', list: p.part2 || [] },
      { key: 'part3', label: 'Phần III', list: p.part3 || [] },
      { key: 'part4', label: 'Phần IV', list: p.part4 || [] }
    ];
    for (let i = 0; i < maps.length; i++) {
      const idx = maps[i].list.findIndex((q) => q.id === qid);
      if (idx !== -1) {
        return { partKey: maps[i].key, partLabel: maps[i].label, num: idx + 1, q: maps[i].list[idx] };
      }
    }
    return null;
  }

  function updateFixSlotsProgressBadges(resolvedCnt, totalCnt) {
    const label = `Đã sửa ${resolvedCnt}/${totalCnt} slot`;
    const allDone = totalCnt > 0 && resolvedCnt >= totalCnt;
    const hdr = $('fixSlotsProgressHeader');
    const ftr = $('fixSlotsProgressFooter');
    if (hdr) {
      hdr.textContent = allDone ? `✅ ${label}` : label;
      hdr.className = 'badge ' + (allDone ? 'badge-success' : (resolvedCnt > 0 ? 'badge-warning' : 'badge-danger'));
    }
    if (ftr) {
      ftr.textContent = `Tiến độ câu này: ${label}`;
      ftr.className = 'badge ' + (allDone ? 'badge-success' : 'badge-neutral');
    }
  }

  function buildFixSlotOcrBannerInnerHtml(qid) {
    const hasGemini = PTO.Gemini && PTO.Gemini.hasApiKey();
    if (!hasGemini) {
      return `
        <div class="ocr-banner-box ocr-no-key">
          <div class="preview-item-head" style="margin-bottom:4px;">
            <strong>✨ OCR / Dịch công thức từ ảnh chụp câu hỏi (Gemini Vision)</strong>
            <button type="button" class="btn btn-xs btn-warning" onclick="PTO.Teacher.openSettingsFromFixSlots()">⚙️ Mở Cấu hình API Key</button>
          </div>
          <div class="text-xs" style="color:#92400e;">
            Chưa có Gemini API Key. Bấm <strong>"Mở Cấu hình API Key"</strong> để nhập key ngay (không đóng khung Sửa slot, giữ nguyên dữ liệu đang sửa).
          </div>
        </div>`;
    }
    return `
      <div class="ocr-banner-box">
        <div class="preview-item-head" style="margin-bottom:4px;">
          <strong>✨ OCR / Dịch công thức từ ảnh chụp câu hỏi (Gemini Vision)</strong>
          <div class="header-actions">
            <input type="file" id="fixSlotOcrInput" accept="image/png,image/jpeg,image/webp" hidden onchange="PTO.Teacher.runFixSlotOcr('${qid}', this)" />
            <button type="button" class="btn btn-xs btn-secondary" onclick="PTO.Teacher.triggerFixSlotOcr()">📷 Chọn ảnh chụp (PNG/JPG)</button>
            <button type="button" class="btn btn-xs btn-ghost" onclick="PTO.Teacher.openSettingsFromFixSlots()" title="Đổi Gemini API Key / Model">⚙️</button>
          </div>
        </div>
        <div class="ocr-paste-zone" tabindex="0"
             onpaste="PTO.Teacher.handleOcrZonePaste('${qid}', event)"
             ondragover="event.preventDefault(); this.classList.add('dragover');"
             ondragleave="this.classList.remove('dragover');"
             ondrop="PTO.Teacher.handleOcrZoneDrop('${qid}', event, this)">
          <div class="text-xs text-muted">
            📋 <strong>Click vào khung nét đứt này rồi bấm Ctrl+V</strong> để dán ảnh chụp câu hỏi (hoặc kéo-thả PNG/JPG/WebP). AI tự động trả về JSON <code>{"wmf-1": "$...$"}</code> và điền sẵn vào các ô LaTeX bên dưới.
          </div>
        </div>
        <div id="fixSlotOcrOutput" class="ocr-result-box hidden"></div>
      </div>`;
  }

  function openSettingsFromFixSlots() {
    if (PTO.App && PTO.App.openSettingsModal) {
      PTO.App.openSettingsModal();
    } else {
      $('btnOpenSettings').click();
    }
  }

  /**
   * Cập nhật lại riêng banner OCR khi vừa lưu Gemini API Key mà KHÔNG reset các ô LaTeX giáo viên đang gõ
   */
  function refreshFixSlotOcrBanner() {
    const host = $('fixSlotOcrBannerHost');
    if (host && activeFixQid) {
      host.innerHTML = buildFixSlotOcrBannerInnerHtml(activeFixQid);
    }
  }

  let activeFixSlotId = '';

  function focusSlotInModal(slotId) {
    if (!slotId) return;
    activeFixSlotId = slotId;
    const body = $('fixSlotsModalBody');
    if (!body) return;
    body.querySelectorAll('.slot-nav-pill').forEach((p) => {
      p.classList.toggle('is-active', p.dataset.slotPill === slotId);
    });
    body.querySelectorAll('.slot-editor-card').forEach((c) => {
      c.classList.toggle('slot-focused', c.id === 'slotCard_' + slotId);
    });
    const card = $('slotCard_' + slotId);
    if (card) card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    const inp = $('slotLatex_' + slotId);
    if (inp) inp.focus();
  }

  function stepSlotInModal(delta) {
    if (!currentExam || !activeFixQid || !PTO.SlotOverrides) return;
    const qSlots = PTO.SlotOverrides.extractExamErrorSlots(currentExam).filter((s) => s.qid === activeFixQid);
    if (qSlots.length === 0) return;
    const curIdx = Math.max(0, qSlots.findIndex((s) => s.slotId === activeFixSlotId));
    const nextIdx = (curIdx + delta + qSlots.length) % qSlots.length;
    focusSlotInModal(qSlots[nextIdx].slotId);
  }

  function openFixSlotsModal(qid, focusSlotId) {
    if (!currentExam || !PTO.SlotOverrides) return;
    const ctx = findQuestionContextById(qid);
    if (!ctx) return;
    activeFixQid = qid;
    lastOcrSlotMap = {};

    const examId = PTO.SlotOverrides.ensureExamId(currentExam);
    const allSlots = PTO.SlotOverrides.extractExamErrorSlots(currentExam);
    const qSlots = allSlots.filter((s) => s.qid === qid);
    const overrides = PTO.SlotOverrides.getOverrides(examId);
    const resolveHtml = (raw) => PTO.SlotOverrides.resolveExamHtml(examId, raw, overrides);

    if (focusSlotId && qSlots.some((s) => s.slotId === focusSlotId)) {
      activeFixSlotId = focusSlotId;
    } else if (!qSlots.some((s) => s.slotId === activeFixSlotId)) {
      const firstUnresolved = qSlots.find((s) => !(overrides[s.slotId] && overrides[s.slotId].value));
      activeFixSlotId = (firstUnresolved || qSlots[0] || {}).slotId || '';
    }

    const resolvedCount = qSlots.filter((s) => overrides[s.slotId] && overrides[s.slotId].value).length;
    $('fixSlotsModalTitle').textContent = `🛠️ Sửa slot lỗi — ${ctx.partLabel} • Câu ${ctx.num}`;
    updateFixSlotsProgressBadges(resolvedCount, qSlots.length);

    // Khối xem trước câu hỏi trực tiếp ở đầu phần thân (max-height riêng, padding đầy đủ, không bị header che khuất)
    let liveQHtml = `<div class="q-stem">${PTO.Math.sanitizeExamHtml(resolveHtml(ctx.q.text))}</div>`;
    if (ctx.partKey === 'part1') {
      const resolvedOpts = ctx.q.options.map((o) => ({ key: o.key, text: resolveHtml(o.text) }));
      liveQHtml += `<div class="options-grid ${PTO.Math.getPart1GridClass(resolvedOpts)}">${resolvedOpts.map((o) => `<div class="option-item"><span class="option-letter">${o.key}</span><div class="option-text">${PTO.Math.sanitizeExamHtml(o.text)}</div></div>`).join('')}</div>`;
    } else if (ctx.partKey === 'part2') {
      liveQHtml += `<div class="tf-table">${ctx.q.statements.map((st) => `<div class="tf-row"><div class="tf-statement"><strong>${st.key})</strong> ${PTO.Math.sanitizeExamHtml(resolveHtml(st.text))}</div></div>`).join('')}</div>`;
    }

    // Thanh chuyển nhanh qua lại giữa các slot [wmf-1..N] trong cùng câu
    const slotNavHtml = qSlots.length > 1 ? `
      <div class="slot-nav-bar">
        <button type="button" class="btn btn-xs btn-outline" onclick="PTO.Teacher.stepSlotInModal(-1)">◀ Trước</button>
        ${qSlots.map((s) => {
          const ov = overrides[s.slotId];
          const isRes = Boolean(ov && ov.value);
          const isAiPend = isRes && ov.source === 'ai_assisted' && ov.reviewed !== true;
          const cls = isAiPend ? 'is-ai-review' : (isRes ? 'is-resolved' : 'is-missing');
          const act = s.slotId === activeFixSlotId ? 'is-active' : '';
          return `<button type="button" class="slot-nav-pill ${cls} ${act}" data-slot-pill="${PTO.Math.escapeHtml(s.slotId)}" onclick="PTO.Teacher.focusSlotInModal('${PTO.Math.escapeHtml(s.slotId)}')">${PTO.Math.escapeHtml(s.slotId)}</button>`;
        }).join('')}
        <button type="button" class="btn btn-xs btn-outline" onclick="PTO.Teacher.stepSlotInModal(1)">Tiếp ▶</button>
      </div>` : '';

    const slotsHtml = qSlots.map((slot) => {
      const ov = overrides[slot.slotId] || null;
      const isResolved = Boolean(ov && ov.value);
      const isAiPending = isResolved && ov.source === 'ai_assisted' && ov.reviewed !== true;
      const srcMeta = isResolved && PTO.SlotOverrides.getSourceBadgeMeta
        ? PTO.SlotOverrides.getSourceBadgeMeta(ov.source, ov.reviewed)
        : null;
      const latexVal = (ov && ov.type === 'latex') ? ov.value : '';
      const imgVal = (ov && ov.type === 'image') ? ov.value : '';
      const imgSizeLabel = imgVal ? PTO.Parser.formatBytes(Math.ceil(((imgVal.split(',')[1] || '').length * 3) / 4)) : '';
      const similarIds = PTO.SlotOverrides.findSimilarSlotsInExam ? PTO.SlotOverrides.findSimilarSlotsInExam(currentExam, slot.slotId) : [];
      const similarCount = similarIds.length;
      const cardCls = [
        'slot-editor-card',
        isAiPending ? 'slot-ai-pending' : (isResolved ? 'slot-resolved' : ''),
        slot.slotId === activeFixSlotId ? 'slot-focused' : ''
      ].filter(Boolean).join(' ');

      return `
        <div class="${cardCls}" id="slotCard_${slot.slotId}">
          <div class="preview-item-head">
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
              <strong>Slot <code>${PTO.Math.escapeHtml(slot.slotId)}</code></strong>
              <span class="badge badge-neutral">${PTO.Math.escapeHtml(PTO.SlotOverrides.formatLocationLabel(slot.location))}</span>
              ${srcMeta ? `<span class="badge ${srcMeta.badgeClass}" title="${PTO.Math.escapeHtml(srcMeta.title)}">${PTO.Math.escapeHtml(srcMeta.label)}</span>` : ''}
              ${similarCount > 1 ? `<span class="badge badge-primary">${similarCount} mẫu tương tự</span>` : ''}
            </div>
            <div class="header-actions">
              ${isAiPending ? `<button type="button" class="btn btn-xs btn-success" onclick="PTO.Teacher.approveSingleSlot('${slot.slotId}')">✅ Duyệt</button>` : ''}
              ${isResolved
                ? `<span class="badge ${isAiPending ? 'badge-warning' : 'badge-success'}">${isAiPending ? '⏳ Chờ rà soát' : `✅ Đã sửa (${ov.type === 'image' ? 'Ảnh' : 'LaTeX'})`}</span>
                   <button type="button" class="btn btn-xs btn-danger-outline" onclick="PTO.Teacher.resetSlotOverride('${slot.slotId}')">🗑️ Hoàn tác</button>`
                : '<span class="badge badge-danger">Chưa sửa</span>'}
            </div>
          </div>

          <div class="form-row">
            <div class="form-group" style="margin-bottom:0">
              <label class="text-xs">(a) Nhập công thức LaTeX (<code>$...$</code> hoặc <code>$$...$$</code>)</label>
              <div class="input-group">
                <input type="text" class="input input-sm" id="slotLatex_${slot.slotId}" value="${PTO.Math.escapeHtml(latexVal)}" placeholder="VD: $T = 2\\pi\\sqrt{\\frac{l}{g}}$" oninput="PTO.Teacher.previewSlotLatex('${slot.slotId}', this.value)" onkeydown="if(event.key==='Enter'){event.preventDefault();PTO.Teacher.saveSlotLatex('${slot.slotId}');}" />
                <button type="button" class="btn btn-xs btn-primary" onclick="PTO.Teacher.saveSlotLatex('${slot.slotId}')">💾 Lưu</button>
              </div>
              <div class="slot-live-math" id="slotLiveMath_${slot.slotId}">${latexVal ? PTO.Math.escapeHtml(PTO.SlotOverrides.normalizeLatexInput(latexVal)) : '<span class="text-xs text-muted">Xem trước MathJax sẽ hiện tại đây...</span>'}</div>
            </div>

            <div class="form-group" style="margin-bottom:0">
              <label class="text-xs">(b) Hoặc tải / dán ảnh (Ctrl+V) PNG/JPG/WebP thay thế (tự nén Canvas)</label>
              <input type="file" id="slotImgInput_${slot.slotId}" accept="image/png,image/jpeg,image/webp" hidden onchange="PTO.Teacher.handleSlotImageUpload('${slot.slotId}', this)" />
              <div class="slot-paste-dropzone" tabindex="0"
                   onpaste="PTO.Teacher.handleSlotImagePaste('${slot.slotId}', event)"
                   ondragover="event.preventDefault(); this.classList.add('dragover');"
                   ondragleave="this.classList.remove('dragover');"
                   ondrop="PTO.Teacher.handleSlotImageDrop('${slot.slotId}', event, this)">
                <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
                  <span class="text-xs text-muted">📋 Click vào khung này + <strong>Ctrl+V</strong> để dán ảnh, hoặc kéo-thả PNG/JPG/WebP</span>
                  <button type="button" class="btn btn-xs btn-outline" onclick="event.stopPropagation(); document.getElementById('slotImgInput_${slot.slotId}').click()">🖼️ Chọn ảnh</button>
                </div>
              </div>
              ${imgVal ? `
                <div class="slot-thumb-row">
                  <img src="${imgVal}" class="exam-media-img" alt="Ảnh đã nén ${slot.slotId}" onclick="PTO.App.openLightbox(this.src)" />
                  <div class="text-xs text-muted">
                    <div><strong>Ảnh đã nén Canvas</strong></div>
                    <div>Dung lượng: ${imgSizeLabel} (nhấn ảnh để phóng to)</div>
                  </div>
                </div>` : ''}
              <div class="action-bar mt-12">
                <button type="button" class="btn btn-xs btn-secondary" onclick="PTO.Teacher.applySlotToWholeExam('${slot.slotId}')" title="Áp dụng LaTeX hoặc ảnh của slot này cho các slot cùng mẫu/tương tự trên toàn đề">🔁 Áp dụng cho mẫu tương tự${similarCount > 1 ? ` (${similarCount})` : ''}</button>
              </div>
            </div>
          </div>
        </div>`;
    }).join('');

    const body = $('fixSlotsModalBody');
    body.innerHTML = `
      <div class="fix-slot-question-preview">
        <div class="text-xs text-muted" style="margin-bottom:6px;"><strong>👁️ Xem trước câu hỏi trực tiếp (đã áp dụng thay thế):</strong></div>
        ${liveQHtml}
      </div>
      ${slotNavHtml}
      <div id="fixSlotOcrBannerHost">${buildFixSlotOcrBannerInnerHtml(qid)}</div>
      ${slotsHtml || '<p class="text-muted">Câu hỏi này không có slot ảnh lỗi .wmf/.emf.</p>'}
    `;

    PTO.App.openModal('modalFixSlots');
    body.scrollTop = 0;
    PTO.Math.renderMath(body);
  }

  /**
   * Đóng modal Sửa slot & đồng bộ lại toàn bộ cảnh báo, gỡ badge Thiếu/Lỗi ảnh và gọi MathJax.typesetPromise()
   */
  function finishAndCloseFixSlotsModal() {
    PTO.App.closeModal('modalFixSlots');
    activeFixQid = null;
    if (!currentExam) return;

    const examId = PTO.SlotOverrides ? PTO.SlotOverrides.ensureExamId(currentExam) : '';
    if (currentRoom && examId && PTO.SlotOverrides) {
      const ov = PTO.SlotOverrides.getOverrides(examId);
      currentRoom.slotOverrides = ov;
      currentRoom.wmfOverrides = ov;
      PTO.Storage.saveRoom(currentRoom).catch(() => {});
    }

    updateQuickCheckUI(true);

    // Gọi lại MathJax.typesetPromise() cho khung Xem trước (và modal Sửa đáp án nếu đang mở)
    const inlineEl = $('inlinePreviewContent');
    if (inlineEl) PTO.Math.renderMath(inlineEl);
    const modalPv = $('modalPreviewExam');
    if (modalPv && !modalPv.classList.contains('hidden')) {
      openPreviewModal();
    }
  }

  function previewSlotLatex(slotId, rawVal) {
    const box = $('slotLiveMath_' + slotId);
    if (!box) return;
    const tex = PTO.SlotOverrides.normalizeLatexInput(rawVal);
    box.textContent = tex || '';
    if (!tex) {
      box.innerHTML = '<span class="text-xs text-muted">Xem trước MathJax sẽ hiện tại đây...</span>';
      return;
    }
    PTO.Math.renderMath(box);
  }

  function afterSlotOverrideChanged(keepFocusSlotId) {
    persistCurrentExamDraftOverrides();
    updateQuickCheckUI(true);
    if (activeFixQid) openFixSlotsModal(activeFixQid, keepFocusSlotId || activeFixSlotId);
  }

  function saveSlotLatex(slotId) {
    if (!currentExam || !PTO.SlotOverrides) return;
    const inp = $('slotLatex_' + slotId);
    const val = inp ? inp.value.trim() : '';
    if (!val) return PTO.App.toast('Hãy nhập mã LaTeX trước khi lưu.', 'warning');
    const examId = PTO.SlotOverrides.ensureExamId(currentExam);
    const meta = (currentExam.errorSlots || []).find((s) => s.slotId === slotId) || {};
    PTO.SlotOverrides.setSlotOverride(examId, slotId, {
      type: 'latex',
      value: PTO.SlotOverrides.normalizeLatexInput(val),
      source: 'manual',
      reviewed: true,
      location: meta.location || 'stem',
      contentType: meta.contentType || 'image/x-wmf',
      qid: meta.qid || activeFixQid
    });
    afterSlotOverrideChanged(slotId);
    PTO.App.toast(`Đã lưu LaTeX [manual] cho slot [${slotId}]!`, 'success');
  }

  async function saveImageFileToSlot(slotId, file) {
    if (!file || !currentExam || !PTO.SlotOverrides) return;
    if (!/^image\/(png|jpeg|jpg|webp)$/i.test(file.type)) {
      return PTO.App.toast('Chỉ chấp nhận ảnh PNG, JPG hoặc WebP để thay thế slot!', 'warning');
    }
    try {
      const rawUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(new Error('Không đọc được ảnh.'));
        reader.readAsDataURL(file);
      });
      const opt = await PTO.Parser.optimizeImageDataUrl(rawUrl, { maxWidth: 960, maxHeight: 960, quality: 0.8 });
      const examId = PTO.SlotOverrides.ensureExamId(currentExam);
      const meta = (currentExam.errorSlots || []).find((s) => s.slotId === slotId) || {};
      PTO.SlotOverrides.setSlotOverride(examId, slotId, {
        type: 'image',
        value: opt.dataUrl,
        location: meta.location || 'stem',
        contentType: meta.contentType || 'image/x-wmf',
        qid: meta.qid || activeFixQid
      });
      afterSlotOverrideChanged();
      PTO.App.toast(`Đã thay ảnh tối ưu (${PTO.Parser.formatBytes(opt.optimizedBytes)}) cho slot [${slotId}]!`, 'success');
    } catch (err) {
      PTO.App.toast('Lỗi thay ảnh slot: ' + err.message, 'danger');
    }
  }

  async function handleSlotImageUpload(slotId, inputEl) {
    const file = inputEl.files && inputEl.files[0];
    inputEl.value = '';
    return saveImageFileToSlot(slotId, file);
  }

  function handleSlotImagePaste(slotId, ev) {
    const items = (ev && ev.clipboardData && ev.clipboardData.items) ? Array.from(ev.clipboardData.items) : [];
    const imgItem = items.find((it) => it.type && /^image\/(png|jpeg|jpg|webp)$/i.test(it.type));
    if (!imgItem) return;
    ev.preventDefault();
    const file = imgItem.getAsFile();
    if (file) saveImageFileToSlot(slotId, file);
  }

  function handleSlotImageDrop(slotId, ev, zoneEl) {
    ev.preventDefault();
    if (zoneEl) zoneEl.classList.remove('dragover');
    const file = ev.dataTransfer && ev.dataTransfer.files && ev.dataTransfer.files[0];
    if (file) saveImageFileToSlot(slotId, file);
  }

  function applySlotToWholeExam(slotId) {
    if (!currentExam || !PTO.SlotOverrides) return;
    const examId = PTO.SlotOverrides.ensureExamId(currentExam);
    const overrides = PTO.SlotOverrides.getOverrides(examId);
    const inp = $('slotLatex_' + slotId);
    const rawLatex = inp ? inp.value.trim() : '';

    let entry = null;
    if (rawLatex) {
      entry = { type: 'latex', value: PTO.SlotOverrides.normalizeLatexInput(rawLatex) };
    } else if (overrides[slotId] && overrides[slotId].value) {
      entry = { type: overrides[slotId].type, value: overrides[slotId].value };
    }
    if (!entry) {
      return PTO.App.toast('Hãy nhập LaTeX hoặc tải ảnh thay thế cho slot này trước rồi bấm Áp dụng cho toàn bộ đề.', 'warning');
    }

    const allSlots = PTO.SlotOverrides.extractExamErrorSlots(currentExam);

    // Tìm các slot cùng mẫu/tương tự (trùng mediaHash nhị phân HOẶC cùng ngữ cảnh liền kề) -> LUÔN hỏi xác nhận ngắn trước khi ghi đè
    const targetIds = PTO.SlotOverrides.findSimilarSlotsInExam
      ? PTO.SlotOverrides.findSimilarSlotsInExam(currentExam, slotId)
      : [slotId];

    if (targetIds.length > 1) {
      if (!confirm(`Phát hiện ${targetIds.length} slot có mẫu tương tự với [${slotId}] trên toàn đề (${targetIds.slice(0, 8).join(', ')}${targetIds.length > 8 ? '...' : ''}).\nBạn có chắc chắn muốn áp dụng cho cả ${targetIds.length} slot này không?`)) {
        return;
      }
      PTO.SlotOverrides.setMultipleOverrides(examId, targetIds, Object.assign({ source: 'manual', reviewed: true }, entry));
      afterSlotOverrideChanged(slotId);
      PTO.App.toast(`Đã áp dụng cho ${targetIds.length} slot mẫu tương tự trên toàn đề!`, 'success');
      return;
    }

    const unresolvedIds = allSlots
      .filter((s) => s.slotId === slotId || !overrides[s.slotId] || !overrides[s.slotId].value)
      .map((s) => s.slotId);
    if (unresolvedIds.length <= 1) {
      PTO.SlotOverrides.setSlotOverride(examId, slotId, entry);
      afterSlotOverrideChanged();
      PTO.App.toast(`Đã lưu slot [${slotId}] (không còn slot lỗi nào khác chưa sửa).`, 'info');
      return;
    }

    if (confirm(`Không phát hiện slot nào trùng nhị phân với [${slotId}].\nBạn có chắc muốn ghi đè nội dung này cho TẤT CẢ ${unresolvedIds.length} slot chưa sửa còn lại trên toàn đề không?`)) {
      PTO.SlotOverrides.setMultipleOverrides(examId, unresolvedIds, entry);
      afterSlotOverrideChanged();
      PTO.App.toast(`Đã áp dụng cho ${unresolvedIds.length} slot trên toàn đề!`, 'success');
    }
  }

  function resetSlotOverride(slotId) {
    if (!currentExam || !PTO.SlotOverrides) return;
    const examId = PTO.SlotOverrides.ensureExamId(currentExam);
    PTO.SlotOverrides.removeSlotOverride(examId, slotId);
    afterSlotOverrideChanged();
    PTO.App.toast(`Đã xóa / hoàn tác slot [${slotId}] về trạng thái gốc.`, 'info');
  }

  function triggerFixSlotOcr() {
    if (!PTO.Gemini || !PTO.Gemini.hasApiKey()) {
      openSettingsFromFixSlots();
      return;
    }
    const inp = $('fixSlotOcrInput');
    if (inp) inp.click();
  }

  function handleOcrZonePaste(qid, ev) {
    const items = (ev && ev.clipboardData && ev.clipboardData.items) ? Array.from(ev.clipboardData.items) : [];
    const imgItem = items.find((it) => it.type && /^image\/(png|jpeg|jpg|webp)$/i.test(it.type));
    if (!imgItem) return;
    ev.preventDefault();
    const file = imgItem.getAsFile();
    if (file) runFixSlotOcrFile(qid, file);
  }

  function handleOcrZoneDrop(qid, ev, zoneEl) {
    ev.preventDefault();
    if (zoneEl) zoneEl.classList.remove('dragover');
    const file = ev.dataTransfer && ev.dataTransfer.files && ev.dataTransfer.files[0];
    if (file) runFixSlotOcrFile(qid, file);
  }

  async function runFixSlotOcr(qid, inputEl) {
    const file = inputEl.files && inputEl.files[0];
    inputEl.value = '';
    if (file) return runFixSlotOcrFile(qid, file);
  }

  async function runFixSlotOcrFile(qid, file) {
    if (!file) return;
    if (!PTO.Gemini || !PTO.Gemini.hasApiKey()) {
      openSettingsFromFixSlots();
      return;
    }
    if (!/^image\/(png|jpeg|jpg|webp)$/i.test(file.type)) {
      return PTO.App.toast('Chỉ gửi ảnh chụp PNG, JPG hoặc WebP (không gửi file .wmf thô).', 'warning');
    }
    const outBox = $('fixSlotOcrOutput');
    if (!outBox) return;
    outBox.classList.remove('hidden');
    outBox.textContent = '⏳ Gemini Vision đang đọc ảnh chụp câu hỏi & tự động điền các ô LaTeX...';

    try {
      const rawUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(new Error('Không đọc được ảnh chụp.'));
        reader.readAsDataURL(file);
      });
      const opt = await PTO.Parser.optimizeImageDataUrl(rawUrl, { maxWidth: 1280, maxHeight: 1280, quality: 0.84 });
      const qSlots = (currentExam.errorSlots || []).filter((s) => s.qid === qid);
      const res = await PTO.Gemini.ocrQuestionFormulas(opt.dataUrl, qSlots);

      // Tự động điền vào các ô LaTeX bên dưới từ JSON { "wmf-1": "$...$", "wmf-2": "$...$" }
      lastOcrSlotMap = {};
      let filledCount = 0;
      const slotMap = res.slotMap || {};
      qSlots.forEach((slot, idx) => {
        const matchedTex = slotMap[slot.slotId] || (res.formulas[idx] && res.formulas[idx].latex) || '';
        if (matchedTex) {
          const normTex = PTO.SlotOverrides.normalizeLatexInput(matchedTex);
          lastOcrSlotMap[slot.slotId] = normTex;
          const inp = $('slotLatex_' + slot.slotId);
          if (inp) {
            inp.value = normTex;
            previewSlotLatex(slot.slotId, normTex);
            filledCount++;
          }
        }
      });

      const entries = Object.entries(lastOcrSlotMap);
      let html = `
        <div class="preview-item-head" style="margin-bottom:6px;">
          <strong>✨ Gemini (${PTO.Math.escapeHtml(res.modelUsed)}) đã tự động điền ${filledCount}/${qSlots.length} ô LaTeX bên dưới:</strong>
          ${entries.length ? `<button type="button" class="btn btn-xs btn-success" onclick="PTO.Teacher.applyAllOcrSlots()">✅ Áp dụng tất cả (${entries.length} slot)</button>` : ''}
        </div>`;

      if (entries.length) {
        html += `<div style="display:flex;flex-direction:column;gap:5px;">` + entries.map(([sid, tex]) => `
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;background:#fff;padding:5px 8px;border-radius:6px;border:1px solid #cbd5e1;flex-wrap:wrap;">
            <div><code>${PTO.Math.escapeHtml(sid)}</code> → <span>${PTO.Math.escapeHtml(tex)}</span></div>
            <button type="button" class="btn btn-xs btn-primary" onclick="PTO.Teacher.saveSlotLatex('${sid}')">💾 Lưu ${PTO.Math.escapeHtml(sid)}</button>
          </div>`).join('') + `</div>`;
      } else {
        html += `<div class="text-xs text-muted">Không khớp được mã slot tự động. Xem phản hồi thô bên dưới để copy thủ công.</div>`;
      }

      if (res.fullText) {
        html += `<details style="margin-top:8px;"><summary class="text-xs">Xem JSON / nội dung OCR đầy đủ</summary><pre class="code-block" style="margin-top:6px;">${PTO.Math.escapeHtml(res.fullText)}</pre></details>`;
      }

      outBox.innerHTML = html;
      PTO.Math.renderMath(outBox);
      if (filledCount > 0) {
        PTO.App.toast(`Đã tự động điền ${filledCount} công thức vào các ô LaTeX! Kiểm tra rồi bấm "Áp dụng tất cả".`, 'success');
      }
    } catch (err) {
      outBox.textContent = '❌ Lỗi OCR: ' + err.message;
      PTO.App.toast(err.message, 'danger');
    }
  }

  function applyAllOcrSlots() {
    if (!currentExam || !PTO.SlotOverrides || !activeFixQid) return;
    const examId = PTO.SlotOverrides.ensureExamId(currentExam);
    const qSlots = (currentExam.errorSlots || []).filter((s) => s.qid === activeFixQid);
    let saved = 0;

    qSlots.forEach((slot) => {
      const inp = $('slotLatex_' + slot.slotId);
      const val = (inp && inp.value.trim()) || lastOcrSlotMap[slot.slotId] || '';
      if (!val) return;
      PTO.SlotOverrides.setSlotOverride(examId, slot.slotId, {
        type: 'latex',
        value: PTO.SlotOverrides.normalizeLatexInput(val),
        location: slot.location || 'stem',
        contentType: slot.contentType || 'image/x-wmf',
        qid: slot.qid
      });
      saved++;
    });

    if (saved === 0) {
      return PTO.App.toast('Chưa có ô LaTeX nào để áp dụng.', 'warning');
    }
    afterSlotOverrideChanged();
    PTO.App.toast(`Đã lưu đồng loạt ${saved} slot công thức LaTeX!`, 'success');
  }

  function fillOcrIntoSlot(slotId, latexStr) {
    const inp = $('slotLatex_' + slotId);
    if (inp) {
      inp.value = latexStr;
      previewSlotLatex(slotId, latexStr);
      saveSlotLatex(slotId);
    }
  }

  async function handleConverterOcrFile(e) {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!file) return;
    if (!PTO.Gemini || !PTO.Gemini.hasApiKey()) {
      return PTO.App.toast('Hãy cấu hình Gemini API Key ở nút ⚙️ Cấu hình trước!', 'warning');
    }
    if (!/^image\/(png|jpeg|jpg|webp)$/i.test(file.type)) {
      return PTO.App.toast('Chỉ chấp nhận ảnh PNG, JPG hoặc WebP (không gửi file .wmf thô).', 'warning');
    }
    const out = $('converterOcrResult');
    out.classList.remove('hidden');
    out.textContent = '⏳ Gemini đang trích xuất công thức từ ảnh chụp...';
    try {
      const rawUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(new Error('Không đọc được ảnh.'));
        reader.readAsDataURL(file);
      });
      const opt = await PTO.Parser.optimizeImageDataUrl(rawUrl, { maxWidth: 1280, maxHeight: 1280, quality: 0.84 });
      const res = await PTO.Gemini.ocrQuestionFormulas(opt.dataUrl, []);
      out.innerHTML = `<strong>✨ Kết quả dịch (${PTO.Math.escapeHtml(res.modelUsed)}):</strong><pre class="code-block" style="margin-top:6px;">${PTO.Math.escapeHtml(res.fullText)}</pre>`;
    } catch (err) {
      out.textContent = '❌ ' + err.message;
      PTO.App.toast(err.message, 'danger');
    }
  }

  function downloadConvertDocxPs1() {
    const ps1 = [
      'param([Parameter(Mandatory=$true)][string]$InputPath, [string]$OutDir="")',
      'if (-not (Test-Path $InputPath -PathType Leaf)) { Write-Host "[LOI] Khong tim thay file: $InputPath" -ForegroundColor Red; exit 1 }',
      '$FullInput = (Resolve-Path $InputPath).Path',
      '$BaseName = [System.IO.Path]::GetFileNameWithoutExtension($FullInput)',
      'if (-not $OutDir) { $OutDir = Join-Path (Split-Path -Parent $FullInput) ($BaseName + "_web_png") }',
      'New-Item -ItemType Directory -Force -Path $OutDir | Out-Null',
      '$HtmlOut = Join-Path $OutDir ($BaseName + ".htm")',
      '$DocxOut = Join-Path $OutDir ($BaseName + "_png.docx")',
      'try {',
      '  $Word = New-Object -ComObject Word.Application; $Word.Visible = $false; $Word.DisplayAlerts = 0',
      '  $Doc = $Word.Documents.Open($FullInput, $false, $true); $Doc.SaveAs([ref]$HtmlOut, [ref]10); $Doc.Close($false)',
      '  $DocH = $Word.Documents.Open($HtmlOut, $false, $true); $DocH.SaveAs([ref]$DocxOut, [ref]12); $DocH.Close($false)',
      '  $Word.Quit(); [System.Runtime.Interopservices.Marshal]::ReleaseComObject($Word) | Out-Null',
      '  Write-Host "[THANH CONG] File .docx chuan PNG: $DocxOut" -ForegroundColor Green',
      '} catch {',
      '  Write-Host "Khong goi duoc Word COM. Thu LibreOffice..." -ForegroundColor Yellow',
      '  $Soffice = Get-Command soffice -ErrorAction SilentlyContinue',
      '  if ($Soffice) { & $Soffice.Source --headless --convert-to "html:XHTML Writer File:UTF8" --outdir $OutDir $FullInput }',
      '  else { Write-Host "Hay mo Word -> Save As Web Page, Filtered (.htm) -> mo .htm -> Save As .docx" -ForegroundColor Cyan }',
      '}'
    ].join('\r\n');
    const blob = new Blob([ps1], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'convert_docx.ps1';
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { document.body.removeChild(a); URL.revokeObjectURL(url); }, 400);
    PTO.App.toast('Đã tải script convert_docx.ps1!', 'success');
  }

  /* ------------------------------------------------------------------------
     MODAL XEM TRƯỚC ĐỀ & SỬA ĐÁP ÁN NHANH (NỔI BẬT MỤC THIẾU + NHẬP NHANH Đ/S)
     ------------------------------------------------------------------------ */
  function applyQuickTfToPreviewCard(qid, rawStr) {
    const tokens = (PTO.Cv7991Parser && PTO.Cv7991Parser.extractTrueFalseTokens)
      ? PTO.Cv7991Parser.extractTrueFalseTokens(rawStr)
      : [];
    if (tokens.length < 4) {
      PTO.App.toast('Nhập đủ 4 ký tự Đ/S cho 4 ý a-b-c-d (VD: SĐSS, ĐSĐĐ hoặc Ð-S-Đ-Đ).', 'warning');
      return false;
    }
    const body = $('previewExamBody');
    if (!body) return false;
    const keys = ['a', 'b', 'c', 'd'];
    keys.forEach((k, idx) => {
      const sel = body.querySelector(`[data-edit-p2="${qid}"][data-edit-st="${k}"]`);
      if (sel) sel.value = tokens[idx] ? 'true' : 'false';
    });
    // Cập nhật ngay vào currentExam & tính lại trạng thái "Đủ dữ liệu mở phòng"
    const q = currentExam && currentExam.parts && currentExam.parts.part2.find((x) => x.id === qid);
    if (q) {
      keys.forEach((k, idx) => {
        const st = (q.statements || []).find((s) => s.key === k);
        if (st) st.answer = Boolean(tokens[idx]);
      });
    }
    const card = $('pvCard_' + qid);
    if (card) {
      card.classList.remove('missing-answer-card');
      const mb = card.querySelector('.pv-missing-badge');
      if (mb) mb.remove();
    }
    updateQuickCheckUI(false);
    refreshPreviewMissingBanner();
    PTO.App.toast(`Đã điền nhanh chuỗi Đ/S (${tokens.map((b) => (b ? 'Đ' : 'S')).join('')}) cho ${qid}!`, 'success');
    return true;
  }

  function togglePreviewMissingOnly(onlyMissing) {
    const body = $('previewExamBody');
    if (!body) return;
    body.querySelectorAll('[data-pv-card]').forEach((card) => {
      const isMissing = card.classList.contains('missing-answer-card');
      card.classList.toggle('hidden', Boolean(onlyMissing) && !isMissing);
    });
  }

  function jumpToPreviewCard(qid) {
    const card = $('pvCard_' + qid);
    if (card) {
      card.classList.remove('hidden');
      card.scrollIntoView({ behavior: 'smooth', block: 'center' });
      const firstInp = card.querySelector('input, select');
      if (firstInp) firstInp.focus();
    }
  }

  function refreshPreviewMissingBanner() {
    const banner = $('previewMissingAnsBanner');
    const body = $('previewExamBody');
    if (!banner || !body || !currentExam) return;
    const p = currentExam.parts;
    const missingItems = [];

    p.part1.forEach((q, idx) => {
      const sel = body.querySelector(`[data-edit-p1="${q.id}"]`);
      const val = sel ? sel.value : q.answer;
      const card = $('pvCard_' + q.id);
      if (card) card.classList.toggle('missing-answer-card', !val);
      if (!val) missingItems.push({ qid: q.id, label: `Phần I - Câu ${idx + 1}` });
    });
    p.part2.forEach((q, idx) => {
      const sels = Array.from(body.querySelectorAll(`[data-edit-p2="${q.id}"]`));
      const missingCount = sels.length
        ? sels.filter((s) => s.value !== 'true' && s.value !== 'false').length
        : (q.statements || []).filter((st) => st.answer !== true && st.answer !== false).length;
      const card = $('pvCard_' + q.id);
      if (card) card.classList.toggle('missing-answer-card', missingCount > 0);
      if (missingCount > 0) missingItems.push({ qid: q.id, label: `Phần II - Câu ${idx + 1} (${missingCount}/4 ý)` });
    });
    p.part3.forEach((q, idx) => {
      const inp = body.querySelector(`[data-edit-p3="${q.id}"]`);
      const val = inp ? inp.value.trim() : String(q.answer || '').trim();
      const card = $('pvCard_' + q.id);
      if (card) card.classList.toggle('missing-answer-card', !val);
      if (!val) missingItems.push({ qid: q.id, label: `Phần III - Câu ${idx + 1}` });
    });

    if (missingItems.length === 0) {
      banner.className = 'check-warnings ok';
      banner.style.marginBottom = '12px';
      banner.innerHTML = '<strong>✅ Đã đủ 100% đáp án Phần I–III!</strong> Bấm <em>💾 Lưu thay đổi</em> để cập nhật trạng thái mở phòng.';
    } else {
      banner.className = 'missing-ans-banner';
      banner.innerHTML = `
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
          <strong>⚠️ Còn ${missingItems.length} mục thiếu đáp án cần hoàn thiện:</strong>
          <label class="text-xs" style="display:inline-flex;align-items:center;gap:5px;cursor:pointer;">
            <input type="checkbox" onchange="PTO.Teacher.togglePreviewMissingOnly(this.checked)" />
            Chỉ hiện ${missingItems.length} mục thiếu đáp án
          </label>
        </div>
        <div class="missing-ans-chips">
          ${missingItems.map((m) => `<button type="button" class="btn btn-xs btn-warning" onclick="PTO.Teacher.jumpToPreviewCard('${m.qid}')">🎯 ${PTO.Math.escapeHtml(m.label)}</button>`).join('')}
        </div>`;
    }
  }

  function openPreviewModal() {
    if (!currentExam) return PTO.App.toast('Chưa có đề thi để xem trước.', 'warning');
    const body = $('previewExamBody');
    const p = currentExam.parts;
    const examId = PTO.SlotOverrides ? PTO.SlotOverrides.ensureExamId(currentExam) : '';
    const overridesMap = (examId && PTO.SlotOverrides) ? PTO.SlotOverrides.getOverrides(examId) : {};
    const resolveHtml = (raw) => (PTO.SlotOverrides ? PTO.SlotOverrides.resolveExamHtml(examId, raw, overridesMap) : (raw || ''));
    let html = '<div id="previewMissingAnsBanner"></div>';

    // PHẦN I
    if (p.part1.length) {
      html += `<div class="part-banner">PHẦN I. Trắc nghiệm nhiều lựa chọn (${p.part1.length} câu)</div>`;
      p.part1.forEach((q, idx) => {
        const resolvedOpts = q.options.map((o) => ({ key: o.key, text: resolveHtml(o.text) }));
        const gridCls = PTO.Math.getPart1GridClass(resolvedOpts);
        const isMissing = !q.answer;
        html += `
          <div class="preview-item ${isMissing ? 'missing-answer-card' : ''}" id="pvCard_${q.id}" data-pv-card="1">
            <div class="preview-item-head">
              <div><strong>Câu ${idx + 1} (${q.id})</strong> ${isMissing ? '<span class="badge badge-warning pv-missing-badge">⚠️ Thiếu đáp án</span>' : ''}</div>
              <label class="text-sm">Đáp án đúng:
                <select class="input input-sm" style="width:auto;display:inline-block" data-edit-p1="${q.id}" onchange="PTO.Teacher.refreshPreviewMissingBanner()">
                  <option value="">-- Chọn --</option>
                  ${q.options.map((o) => `<option value="${o.key}" ${q.answer === o.key ? 'selected' : ''}>${o.key}</option>`).join('')}
                </select>
              </label>
            </div>
            <div class="q-stem">${PTO.Math.sanitizeExamHtml(resolveHtml(q.text))}</div>
            <div class="options-grid ${gridCls}">
              ${resolvedOpts.map((o) => `
                <div class="option-item ${q.answer === o.key ? 'selected' : ''}">
                  <span class="option-letter">${o.key}</span>
                  <div class="option-text">${PTO.Math.sanitizeExamHtml(o.text)}</div>
                </div>`).join('')}
            </div>
          </div>`;
      });
    }

    // PHẦN II
    if (p.part2.length) {
      html += `<div class="part-banner">PHẦN II. Trắc nghiệm Đúng / Sai (${p.part2.length} câu)</div>`;
      p.part2.forEach((q, idx) => {
        const missingCnt = (q.statements || []).filter((st) => st.answer !== true && st.answer !== false).length;
        const curTfStr = (q.statements || []).map((st) => (st.answer === true ? 'Đ' : (st.answer === false ? 'S' : ''))).join('');
        html += `
          <div class="preview-item ${missingCnt > 0 ? 'missing-answer-card' : ''}" id="pvCard_${q.id}" data-pv-card="1">
            <div class="preview-item-head">
              <div><strong>Câu ${idx + 1} (${q.id})</strong> ${missingCnt > 0 ? `<span class="badge badge-warning pv-missing-badge">⚠️ Thiếu ${missingCnt}/4 ý Đ/S</span>` : ''}</div>
              <div class="tf-quick-bar">
                <input type="text" class="input input-sm" style="width:125px;text-transform:uppercase;" id="quickTf_${q.id}" value="${PTO.Math.escapeHtml(curTfStr.length === 4 ? curTfStr : '')}" placeholder="VD: SĐSS" title="Nhập nhanh 4 chữ Đ/S (VD: SĐSS) rồi nhấn Enter hoặc nút Áp dụng" onkeydown="if(event.key==='Enter'){event.preventDefault();PTO.Teacher.applyQuickTfToPreviewCard('${q.id}', this.value);}" />
                <button type="button" class="btn btn-xs btn-primary" onclick="PTO.Teacher.applyQuickTfToPreviewCard('${q.id}', document.getElementById('quickTf_${q.id}').value)">⚡ Áp dụng Đ/S</button>
              </div>
            </div>
            <div class="q-stem">${PTO.Math.sanitizeExamHtml(resolveHtml(q.text))}</div>
            <div class="tf-table">
              ${q.statements.map((st) => `
                <div class="tf-row">
                  <div class="tf-statement"><strong>${st.key})</strong> ${PTO.Math.sanitizeExamHtml(resolveHtml(st.text))}</div>
                  <select class="input input-sm" style="width:110px" data-edit-p2="${q.id}" data-edit-st="${st.key}" onchange="PTO.Teacher.refreshPreviewMissingBanner()">
                    <option value="">Chưa đặt</option>
                    <option value="true" ${st.answer === true ? 'selected' : ''}>Đúng (Đ)</option>
                    <option value="false" ${st.answer === false ? 'selected' : ''}>Sai (S)</option>
                  </select>
                </div>`).join('')}
            </div>
          </div>`;
      });
    }

    // PHẦN III
    if (p.part3.length) {
      html += `<div class="part-banner">PHẦN III. Trả lời ngắn (${p.part3.length} câu)</div>`;
      p.part3.forEach((q, idx) => {
        const isMissing = !String(q.answer || '').trim();
        html += `
          <div class="preview-item ${isMissing ? 'missing-answer-card' : ''}" id="pvCard_${q.id}" data-pv-card="1">
            <div class="preview-item-head">
              <div><strong>Câu ${idx + 1} (${q.id})</strong> ${isMissing ? '<span class="badge badge-warning pv-missing-badge">⚠️ Thiếu đáp số</span>' : ''}</div>
              <label class="text-sm">Đáp án chuẩn (dùng | nếu nhiều đáp án):
                <input type="text" class="input input-sm" style="width:180px;display:inline-block" value="${PTO.Math.escapeHtml(q.answer)}" data-edit-p3="${q.id}" oninput="PTO.Teacher.refreshPreviewMissingBanner()" />
              </label>
            </div>
            <div class="q-stem">${PTO.Math.sanitizeExamHtml(resolveHtml(q.text))}</div>
          </div>`;
      });
    }

    // PHẦN IV
    if (p.part4.length) {
      html += `<div class="part-banner">PHẦN IV. Tự luận (${p.part4.length} câu)</div>`;
      p.part4.forEach((q, idx) => {
        html += `
          <div class="preview-item" id="pvCard_${q.id}" data-pv-card="1">
            <div class="preview-item-head">
              <strong>Câu ${idx + 1} (${q.id})</strong>
              <label class="text-sm">Điểm tối đa:
                <input type="number" step="0.25" min="0.25" class="input input-sm" style="width:90px;display:inline-block" value="${q.maxScore}" data-edit-p4-score="${q.id}" />
              </label>
            </div>
            <div class="q-stem">${PTO.Math.sanitizeExamHtml(resolveHtml(q.text))}</div>
            <div class="form-group" style="margin-bottom:0">
              <label class="text-xs text-muted">Hướng dẫn chấm (dùng cho giáo viên &amp; Gemini AI gợi ý chấm):</label>
              <textarea class="textarea" rows="2" data-edit-p4-rubric="${q.id}">${PTO.Math.escapeHtml(q.rubric || '')}</textarea>
            </div>
          </div>`;
      });
    }

    body.innerHTML = html || '<p class="text-muted">Đề thi chưa có câu hỏi nào.</p>';
    refreshPreviewMissingBanner();
    PTO.Math.renderMath(body);
    PTO.App.openModal('modalPreviewExam');
  }

  function savePreviewEdits() {
    if (!currentExam) return;
    const body = $('previewExamBody');

    body.querySelectorAll('[data-edit-p1]').forEach((el) => {
      const q = currentExam.parts.part1.find((x) => x.id === el.dataset.editP1);
      if (q) q.answer = el.value;
    });
    body.querySelectorAll('[data-edit-p2]').forEach((el) => {
      const q = currentExam.parts.part2.find((x) => x.id === el.dataset.editP2);
      if (q) {
        const st = q.statements.find((s) => s.key === el.dataset.editSt);
        if (st) st.answer = el.value === 'true' ? true : (el.value === 'false' ? false : null);
      }
    });
    body.querySelectorAll('[data-edit-p3]').forEach((el) => {
      const q = currentExam.parts.part3.find((x) => x.id === el.dataset.editP3);
      if (q) q.answer = el.value.trim();
    });
    body.querySelectorAll('[data-edit-p4-score]').forEach((el) => {
      const q = currentExam.parts.part4.find((x) => x.id === el.dataset.editP4Score);
      if (q) q.maxScore = Math.max(0.25, parseFloat(el.value) || 1.0);
    });
    body.querySelectorAll('[data-edit-p4-rubric]').forEach((el) => {
      const q = currentExam.parts.part4.find((x) => x.id === el.dataset.editP4Rubric);
      if (q) q.rubric = el.value.trim();
    });

    updateQuickCheckUI(true);
    PTO.App.closeModal('modalPreviewExam');
    if (currentRoom) {
      currentRoom.exam = currentExam;
      PTO.Storage.saveRoom(currentRoom).catch(() => {});
    }
    PTO.App.toast('Đã lưu thay đổi đáp án & thang điểm!', 'success');
  }

  /* ------------------------------------------------------------------------
     TAB 2: BẢNG THEO DÕI TRỰC TIẾP
     ------------------------------------------------------------------------ */
  function countAnswered(exam, answers) {
    if (!exam || !exam.parts) return { done: 0, total: 0 };
    const p = exam.parts;
    const ans = answers || { part1: {}, part2: {}, part3: {}, part4: {} };
    let done = 0;
    const total = p.part1.length + p.part2.length + p.part3.length + p.part4.length;

    p.part1.forEach((q) => { if (ans.part1 && ans.part1[q.id]) done++; });
    p.part2.forEach((q) => {
      const o = (ans.part2 && ans.part2[q.id]) || {};
      if (Object.keys(o).length > 0) done++;
    });
    p.part3.forEach((q) => { if (ans.part3 && String(ans.part3[q.id] || '').trim()) done++; });
    p.part4.forEach((q) => {
      const e = ans.part4 && ans.part4[q.id];
      if (e && ((e.text && e.text.trim()) || (Array.isArray(e.images) && e.images.length > 0))) done++;
    });
    return { done, total };
  }

  function renderMonitorTab() {
    const tbody = $('monitorTableBody');
    const subs = currentSubmissions || [];

    const total = subs.length;
    const active = subs.filter((s) => s.status === 'in_progress').length;
    const submitted = subs.filter((s) => s.status === 'submitted' || s.status === 'locked').length;
    const warned = subs.filter((s) => (s.violations || 0) > 0 || s.status === 'locked').length;

    $('kpiTotal').textContent = total;
    $('kpiActive').textContent = active;
    $('kpiSubmitted').textContent = submitted;
    $('kpiWarned').textContent = warned;

    if (!currentRoom || subs.length === 0) {
      tbody.innerHTML = '<tr><td colspan="9" class="empty-cell">Chưa có thí sinh nào tham gia phòng thi này.</td></tr>';
      return;
    }

    tbody.innerHTML = subs.map((sub, idx) => {
      const prog = countAnswered(currentRoom.exam, sub.answers);
      const pct = prog.total > 0 ? Math.round((prog.done / prog.total) * 100) : 0;
      const g = PTO.Grading.gradeSubmission(currentRoom, sub);

      let statusBadge = '<span class="badge badge-primary">⏳ Đang làm</span>';
      if (sub.status === 'submitted') statusBadge = '<span class="badge badge-success">✅ Đã nộp</span>';
      if (sub.status === 'locked') statusBadge = '<span class="badge badge-danger">🔒 Bị khóa (3/3)</span>';

      const v = sub.violations || 0;
      const vClass = v >= 3 ? 'badge-danger' : (v > 0 ? 'badge-warning' : 'badge-neutral');
      const timeStr = sub.updatedAt ? new Date(sub.updatedAt).toLocaleTimeString('vi-VN') : '-';

      return `
        <tr>
          <td>${idx + 1}</td>
          <td><strong>${PTO.Math.escapeHtml(sub.studentName)}</strong></td>
          <td>${PTO.Math.escapeHtml(sub.className)}</td>
          <td>${statusBadge}</td>
          <td>
            <div class="mini-progress">
              <div class="mini-progress-track"><div class="mini-progress-bar" style="width:${pct}%"></div></div>
              <span class="text-xs">${prog.done}/${prog.total}</span>
            </div>
          </td>
          <td><span class="badge ${vClass}">${v}/3</span></td>
          <td class="text-xs text-muted">${timeStr}</td>
          <td><strong>${g.autoTotal}</strong></td>
          <td>
            <button class="btn btn-xs btn-outline" onclick="PTO.Teacher.openGradeDetail('${sub.id}')">👁️ Chi tiết</button>
            <button class="btn btn-xs btn-danger-outline" onclick="PTO.Teacher.removeSubmission('${sub.id}')" title="Xóa bài này">✕</button>
          </td>
        </tr>`;
    }).join('');
  }

  async function handleImportSubmissions(e) {
    if (!currentRoom) return PTO.App.toast('Hãy chọn phòng thi trước khi nhập bài nộp.', 'warning');
    const files = Array.from(e.target.files || []);
    let imported = 0;
    for (let i = 0; i < files.length; i++) {
      try {
        const parsed = JSON.parse(await files[i].text());
        const list = Array.isArray(parsed.submissions) ? parsed.submissions : [parsed.submission || parsed];
        for (let j = 0; j < list.length; j++) {
          const s = list[j];
          if (s && s.studentName && s.answers) {
            if (!s.id) s.id = 'IMP_' + Date.now() + '_' + j;
            s.roomCode = currentRoom.code;
            if (!s.status) s.status = 'submitted';
            await PTO.Storage.saveSubmission(currentRoom.code, s);
            imported++;
          }
        }
      } catch (err) {
        PTO.App.toast(`File ${files[i].name} lỗi: ${err.message}`, 'danger');
      }
    }
    e.target.value = '';
    if (imported > 0) {
      await refreshSubmissions();
      PTO.App.toast(`Đã nhập thành công ${imported} bài nộp vào phòng ${currentRoom.code}!`, 'success');
    }
  }

  /* ------------------------------------------------------------------------
     TAB 3: CHẤM ĐIỂM, PHỔ ĐIỂM & GEMINI AI
     ------------------------------------------------------------------------ */
  function renderGradingTab() {
    const tbody = $('gradingTableBody');
    if (!currentRoom) {
      tbody.innerHTML = '<tr><td colspan="10" class="empty-cell">Chưa chọn phòng thi.</td></tr>';
      return;
    }

    const stats = PTO.Grading.computeRoomStats(currentRoom, currentSubmissions);
    $('statGradedCount').textContent = stats.count;
    $('statAvgScore').textContent = stats.avg.toFixed(2);
    $('statMinMax').textContent = `${stats.max} / ${stats.min}`;
    $('statPassRate').textContent = stats.passRate + '%';

    // Vẽ biểu đồ phổ điểm 10 cột
    const maxBucket = Math.max(1, ...stats.buckets);
    $('scoreChartBars').innerHTML = stats.buckets.map((cnt, i) => {
      const hPct = Math.round((cnt / maxBucket) * 100);
      return `
        <div class="chart-col" title="Mức ${stats.labels[i]}: ${cnt} học sinh">
          <div class="chart-val">${cnt > 0 ? cnt : ''}</div>
          <div class="chart-bar" style="height:${cnt > 0 ? Math.max(8, hPct) : 3}%"></div>
          <div class="chart-label">${stats.labels[i]}</div>
        </div>`;
    }).join('');

    if (currentSubmissions.length === 0) {
      tbody.innerHTML = '<tr><td colspan="10" class="empty-cell">Chưa có bài nộp nào.</td></tr>';
      return;
    }

    tbody.innerHTML = currentSubmissions.map((sub, idx) => {
      const g = PTO.Grading.gradeSubmission(currentRoom, sub);
      const hasP4 = currentRoom.exam.parts.part4.length > 0;
      const p4Ungraded = hasP4 && currentRoom.exam.parts.part4.some((q) => !g.details.part4[q.id].graded);
      return `
        <tr>
          <td>${idx + 1}</td>
          <td><strong>${PTO.Math.escapeHtml(sub.studentName)}</strong></td>
          <td>${PTO.Math.escapeHtml(sub.className)}</td>
          <td>${g.part1} <span class="text-xs text-muted">/${g.maxP1}</span></td>
          <td>${g.part2} <span class="text-xs text-muted">/${g.maxP2}</span></td>
          <td>${g.part3} <span class="text-xs text-muted">/${g.maxP3}</span></td>
          <td>${hasP4 ? `<strong>${g.part4}</strong>/${g.maxP4} ${p4Ungraded ? '<span class="badge badge-warning">Chờ chấm</span>' : ''}` : '<span class="text-muted">—</span>'}</td>
          <td><strong style="color:var(--primary);font-size:1rem">${g.total}</strong> <span class="text-xs text-muted">/${g.maxTotal}</span></td>
          <td>${sub.violations || 0}/3</td>
          <td><button class="btn btn-xs btn-primary" onclick="PTO.Teacher.openGradeDetail('${sub.id}')">✏️ Xem &amp; Chấm</button></td>
        </tr>`;
    }).join('');
  }

  function openGradeDetail(subId) {
    if (!currentRoom) return;
    const sub = currentSubmissions.find((s) => s.id === subId);
    if (!sub) return;
    editingSubmissionId = subId;

    const g = PTO.Grading.gradeSubmission(currentRoom, sub);
    const p = currentRoom.exam.parts;
    $('gradeDetailTitle').textContent = `Bài làm: ${sub.studentName} (${sub.className}) — Tổng: ${g.total}/${g.maxTotal}đ`;

    let html = `
      <div class="kpi-row">
        <div class="kpi-card"><span>Phần I (TN)</span><strong>${g.part1}/${g.maxP1}</strong></div>
        <div class="kpi-card"><span>Phần II (Đ/S)</span><strong>${g.part2}/${g.maxP2}</strong></div>
        <div class="kpi-card"><span>Phần III (TLN)</span><strong>${g.part3}/${g.maxP3}</strong></div>
        <div class="kpi-card kpi-blue"><span>Phần IV (Tự luận)</span><strong>${g.part4}/${g.maxP4}</strong></div>
      </div>`;

    // Phần IV (ưu tiên hiển thị trước để giáo viên chấm nhanh)
    if (p.part4.length > 0) {
      html += `<div class="part-banner">PHẦN IV. Tự luận (Chấm thủ công hoặc gợi ý Gemini AI)</div>`;
      p.part4.forEach((q, idx) => {
        const entry = (sub.answers && sub.answers.part4 && sub.answers.part4[q.id]) || { text: '', images: [] };
        const manualVal = (sub.manualScores && sub.manualScores[q.id] != null) ? sub.manualScores[q.id] : '';
        const manualFb = (sub.manualFeedback && sub.manualFeedback[q.id]) || '';
        html += `
          <div class="grade-essay-box">
            <div class="preview-item-head">
              <strong>Câu ${idx + 1} (Tối đa ${q.maxScore} điểm)</strong>
              <button class="btn btn-sm btn-secondary" type="button" id="btnAiGrade_${q.id}" onclick="PTO.Teacher.runAiGradeEssay('${sub.id}','${q.id}')">✨ Gợi ý chấm bằng Gemini AI</button>
            </div>
            <div class="q-stem">${PTO.Math.sanitizeExamHtml(q.text)}</div>
            ${q.rubric ? `<div class="text-xs text-muted mb-16"><strong>Hướng dẫn chấm:</strong> ${PTO.Math.escapeHtml(q.rubric)}</div>` : ''}
            <div style="background:#fff;border:1px solid var(--border);border-radius:8px;padding:10px;margin:8px 0;">
              <div class="text-xs text-muted"><strong>Bài làm gõ chữ của học sinh:</strong></div>
              <div style="white-space:pre-wrap;margin-top:4px;">${entry.text ? PTO.Math.escapeHtml(entry.text) : '<em class="text-muted">(Học sinh không gõ chữ)</em>'}</div>
              ${(entry.images && entry.images.length) ? `
                <div class="text-xs text-muted mt-12"><strong>Ảnh chụp bài làm đính kèm (${entry.images.length} ảnh — nhấn để phóng to):</strong></div>
                <div class="essay-images-preview">
                  ${entry.images.map((src) => `<div class="essay-thumb"><img src="${src}" onclick="PTO.App.openLightbox(this.src)" /></div>`).join('')}
                </div>` : ''}
            </div>
            <div class="form-row mt-12">
              <div class="form-group" style="margin-bottom:0">
                <label>Điểm Phần IV — Câu ${idx + 1} (0 – ${q.maxScore})</label>
                <input type="number" step="0.25" min="0" max="${q.maxScore}" class="input" id="inputManualScore_${q.id}" value="${manualVal}" placeholder="Nhập điểm..." />
              </div>
              <div class="form-group" style="margin-bottom:0">
                <label>Nhận xét của Giáo viên / AI</label>
                <textarea class="textarea" rows="2" id="inputManualFb_${q.id}" placeholder="Nhận xét bài làm...">${PTO.Math.escapeHtml(manualFb)}</textarea>
              </div>
            </div>
          </div>`;
      });
    }

    // Bảng tóm tắt Phần I, II, III
    html += `<div class="part-banner">Chi tiết chấm tự động Phần I – II – III</div>`;
    if (p.part1.length) {
      html += `<p><strong>Phần I:</strong> ` + p.part1.map((q, i) => {
        const d = g.details.part1[q.id];
        return `<span class="badge ${d.correct ? 'badge-success' : 'badge-danger'}" style="margin:2px">C${i + 1}: ${d.student || '-'} / ${d.key || '?'}</span>`;
      }).join('') + `</p>`;
    }
    if (p.part2.length) {
      html += `<p><strong>Phần II (CV 7991):</strong> ` + p.part2.map((q, i) => {
        const d = g.details.part2[q.id];
        return `<span class="badge ${d.hit === d.total ? 'badge-success' : 'badge-primary'}" style="margin:2px">C${i + 1}: đúng ${d.hit}/${d.total} (+${d.score}đ)</span>`;
      }).join('') + `</p>`;
    }
    if (p.part3.length) {
      html += `<p><strong>Phần III:</strong> ` + p.part3.map((q, i) => {
        const d = g.details.part3[q.id];
        return `<span class="badge ${d.correct ? 'badge-success' : 'badge-danger'}" style="margin:2px">C${i + 1}: "${PTO.Math.escapeHtml(d.student || '-')}" (ĐA: ${PTO.Math.escapeHtml(d.key || '?')})</span>`;
      }).join('') + `</p>`;
    }

    // Log vi phạm
    if (Array.isArray(sub.violationLog) && sub.violationLog.length > 0) {
      html += `<div class="check-warnings warn mt-12"><strong>Nhật ký cảnh báo giám sát (${sub.violations}/3):</strong><ul>${sub.violationLog.map((l) => `<li>${new Date(l.time).toLocaleTimeString('vi-VN')} — ${PTO.Math.escapeHtml(l.reason)}</li>`).join('')}</ul></div>`;
    }

    const body = $('gradeDetailBody');
    body.innerHTML = html;
    PTO.Math.renderMath(body);
    PTO.App.openModal('modalGradeDetail');
  }

  async function runAiGradeEssay(subId, qid) {
    if (!currentRoom) return;
    const sub = currentSubmissions.find((s) => s.id === subId);
    const q = currentRoom.exam.parts.part4.find((x) => x.id === qid);
    if (!sub || !q) return;

    const btn = $('btnAiGrade_' + qid);
    const entry = (sub.answers && sub.answers.part4 && sub.answers.part4[qid]) || { text: '', images: [] };
    if (!entry.text && (!entry.images || entry.images.length === 0)) {
      return PTO.App.toast('Học sinh chưa có nội dung hoặc ảnh bài làm ở câu này.', 'warning');
    }

    btn.disabled = true;
    btn.textContent = '⏳ Gemini đang chấm gợi ý...';
    try {
      const res = await PTO.Gemini.suggestEssayGrade(q, entry.text, entry.images);
      $('inputManualScore_' + qid).value = res.suggestedScore;
      $('inputManualFb_' + qid).value = `[AI - ${res.modelUsed}] ${res.feedback}`;
      PTO.App.toast(`Gemini (${res.modelUsed}) gợi ý: ${res.suggestedScore}/${q.maxScore}đ. Hãy kiểm tra và nhấn Lưu!`, 'success');
    } catch (err) {
      PTO.App.toast(err.message, 'danger');
    } finally {
      btn.disabled = false;
      btn.textContent = '✨ Gợi ý chấm bằng Gemini AI';
    }
  }

  async function saveManualGradeFromModal() {
    if (!currentRoom || !editingSubmissionId) return;
    const sub = currentSubmissions.find((s) => s.id === editingSubmissionId);
    if (!sub) return;

    sub.manualScores = sub.manualScores || {};
    sub.manualFeedback = sub.manualFeedback || {};

    currentRoom.exam.parts.part4.forEach((q) => {
      const scEl = $('inputManualScore_' + q.id);
      const fbEl = $('inputManualFb_' + q.id);
      if (scEl && scEl.value !== '') {
        sub.manualScores[q.id] = Math.max(0, Math.min(q.maxScore, parseFloat(scEl.value) || 0));
      }
      if (fbEl) sub.manualFeedback[q.id] = fbEl.value.trim();
    });

    await PTO.Storage.saveSubmission(currentRoom.code, sub);
    PTO.App.closeModal('modalGradeDetail');
    await refreshSubmissions();
    PTO.App.toast('Đã lưu điểm Tự luận cho ' + sub.studentName, 'success');
  }

  async function runAiSummary() {
    if (!currentRoom) return PTO.App.toast('Chưa chọn phòng thi.', 'warning');
    const stats = PTO.Grading.computeRoomStats(currentRoom, currentSubmissions);
    if (stats.count === 0) return PTO.App.toast('Cần ít nhất 1 bài đã nộp để phân tích phổ điểm.', 'warning');

    const btn = $('btnAiSummarizeStats');
    const out = $('aiSummaryOutput');
    btn.disabled = true;
    out.textContent = '⏳ Gemini đang phân tích dữ liệu phổ điểm...';
    try {
      const res = await PTO.Gemini.summarizeScoreDistribution(currentRoom, stats);
      out.textContent = res.text + `\n\n— Model: ${res.modelUsed}`;
      PTO.App.toast('Đã hoàn tất phân tích phổ điểm bằng Gemini!', 'success');
    } catch (err) {
      out.textContent = 'Lỗi gọi Gemini: ' + err.message;
      PTO.App.toast(err.message, 'danger');
    } finally {
      btn.disabled = false;
    }
  }

  async function removeSubmission(subId) {
    if (!currentRoom) return;
    if (!confirm('Xóa bài làm của thí sinh này khỏi danh sách?')) return;
    await PTO.Storage.deleteSubmission(currentRoom.code, subId);
    await refreshSubmissions();
  }

  global.PTO.Teacher = {
    init,
    onEnterView,
    isDisallowedExamTitleText,
    sanitizeRoomTitle,
    resetExamSessionState,
    getExamSessionState: () => Object.assign({}, examSessionState),
    copyStudentLinkAction,
    toggleRoomStatus,
    syncRoomOpenStatusUI,
    openFixSlotsModal,
    focusSlotInModal,
    stepSlotInModal,
    approveSingleSlot,
    approveAllAiSlotsAction,
    runAiBatchFillMissingSlots,
    applyQuickTfToPreviewCard,
    togglePreviewMissingOnly,
    jumpToPreviewCard,
    refreshPreviewMissingBanner,
    finishAndCloseFixSlotsModal,
    openSettingsFromFixSlots,
    refreshFixSlotOcrBanner,
    previewSlotLatex,
    saveSlotLatex,
    handleSlotImageUpload,
    handleSlotImagePaste,
    handleSlotImageDrop,
    applySlotToWholeExam,
    resetSlotOverride,
    triggerFixSlotOcr,
    handleOcrZonePaste,
    handleOcrZoneDrop,
    runFixSlotOcr,
    applyAllOcrSlots,
    fillOcrIntoSlot,
    openGradeDetail,
    runAiGradeEssay,
    removeSubmission
  };
})(window);
