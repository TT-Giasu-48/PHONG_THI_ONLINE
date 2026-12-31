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
      rawDocxMeta: null, // Chỉ tồn tại khi có phiên parse .docx hợp lệ (rawDocxMeta.fileName)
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
    if ($('inlineAnswerKeyBox')) { $('inlineAnswerKeyBox').innerHTML = ''; $('inlineAnswerKeyBox').classList.add('hidden'); }
    if ($('inlinePreviewContent')) $('inlinePreviewContent').innerHTML = '';
    if ($('inlinePreviewCard')) $('inlinePreviewCard').classList.add('hidden');
    if ($('examCheckWarnings')) { $('examCheckWarnings').innerHTML = ''; $('examCheckWarnings').classList.add('hidden'); }
    if ($('roomReadinessBanner')) { $('roomReadinessBanner').innerHTML = ''; $('roomReadinessBanner').classList.add('hidden'); }
    if ($('inlineReadinessBadge')) $('inlineReadinessBadge').classList.add('hidden');
    if ($('inlineScoreScaleBadge')) $('inlineScoreScaleBadge').classList.add('hidden');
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

    // Dán nội dung đề thi (tách biệt hoàn toàn, KHÔNG bao giờ ghi đè vào ô Tên kỳ thi)
    $('btnParsePastedText').addEventListener('click', () => {
      try {
        const text = $('pasteExamText').value;
        resetExamSessionState($('roomCode').value.trim().toUpperCase(), { keepPasteBox: true });
        currentExam = PTO.Parser.parseTextOrJson(text);
        if (PTO.SlotOverrides) PTO.SlotOverrides.ensureExamId(currentExam);
        const check = updateQuickCheckUI(true);
        PTO.App.toast(`Đã phân tích nội dung dán trực tiếp (${check.counts.total} câu)!`, 'success');
      } catch (err) {
        updateQuickCheckUI(true);
        PTO.App.toast('Lỗi phân tích nội dung: ' + err.message, 'danger');
      }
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
    updateQuickCheckUI(false);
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

  async function handleExamFile(file) {
    const ext = (file.name.split('.').pop() || '').toLowerCase();
    // Reset sạch trạng thái đề/cảnh báo/wmf của phòng hoặc file cũ TRƯỚC khi parse file mới
    resetExamSessionState($('roomCode').value.trim().toUpperCase());
    try {
      if (ext === 'docx') {
        PTO.App.toast('Đang giải nén .docx (JSZip + mammoth), nén ảnh Canvas & render MathJax v3...', 'info');
        currentExam = await PTO.Parser.parseDocxFile(file);
        examSessionState.rawDocxMeta = (currentExam && currentExam._importReport) ? currentExam._importReport : { sourceType: 'docx', fileName: file.name };
        const curTitle = $('roomTitle').value.trim();
        if (currentExam.title && !isDisallowedExamTitleText(currentExam.title) && (!curTitle || curTitle === DEFAULT_ROOM_TITLE || curTitle.includes('Kiểm tra định kỳ'))) {
          $('roomTitle').value = sanitizeRoomTitle(currentExam.title);
        }
        const check = updateQuickCheckUI(true);
        if (check.counts.total === 0) {
          PTO.App.toast(`Không tách được câu hỏi chuẩn CV 7991 từ "${file.name}". Kiểm tra tiêu đề PHẦN I/II/III/IV và nhãn Câu 1:.`, 'warning');
        } else if (check.totalWmfErrors > 0) {
          PTO.App.toast(`Đã nạp ${check.counts.total} câu — phát hiện ${check.totalWmfErrors} slot .WMF/.EMF cần thay thế!`, 'warning');
        } else if (check.missingMediaQuestions.length > 0) {
          PTO.App.toast(`Đã nạp ${check.counts.total} câu & ${check.imgCount} ảnh, nhưng có ${check.missingMediaQuestions.length} câu nghi thiếu ảnh!`, 'warning');
        } else {
          PTO.App.toast(`Đã nạp ${file.name}: ${check.counts.total} câu, ${check.imgCount} ảnh tối ưu (${PTO.Parser.formatBytes(check.payloadBytes)})!`, 'success');
        }
      } else if (ext === 'json') {
        const text = await file.text();
        const parsed = JSON.parse(text);
        if (parsed.room && parsed.room.exam) {
          currentExam = PTO.Parser.normalizeExamObject(parsed.room.exam);
          if (parsed.room.title && !isDisallowedExamTitleText(parsed.room.title)) $('roomTitle').value = sanitizeRoomTitle(parsed.room.title);
        } else {
          currentExam = PTO.Parser.normalizeExamObject(parsed);
          if (currentExam.title && !isDisallowedExamTitleText(currentExam.title)) $('roomTitle').value = sanitizeRoomTitle(currentExam.title);
        }

        // Khôi phục nguyên trạng answerKey & wmfOverrides nếu file JSON gói đề có đi kèm
        let restoredOverrides = 0;
        if (parsed.examId && !currentExam.examId) currentExam.examId = parsed.examId;
        const savedOverrides = parsed.wmfOverrides || (parsed.room && (parsed.room.wmfOverrides || parsed.room.slotOverrides)) || null;
        if (savedOverrides && typeof savedOverrides === 'object' && PTO.SlotOverrides) {
          const targetId = PTO.SlotOverrides.ensureExamId(currentExam);
          Object.keys(savedOverrides).forEach((sid) => {
            if (savedOverrides[sid] && savedOverrides[sid].value) {
              PTO.SlotOverrides.setSlotOverride(targetId, sid, savedOverrides[sid]);
              restoredOverrides++;
            }
          });
        }
        const savedKey = parsed.answerKey || (parsed.room && parsed.room.answerKey) || null;
        if (savedKey && PTO.Cv7991Parser && PTO.Cv7991Parser.applyQuickAnswersToExam) {
          try { PTO.Cv7991Parser.applyQuickAnswersToExam(currentExam, JSON.stringify(savedKey)); } catch (_) {}
        }

        // Tự động nén ảnh nặng (nếu có) bằng Canvas trước khi lưu localStorage
        const optRes = await PTO.Parser.optimizeExamImages(currentExam);
        if (optRes.count > 0) {
          currentExam._importReport = Object.assign(currentExam._importReport || {}, {
            sourceType: 'json',
            fileName: file.name,
            extractedImages: optRes.count,
            originalImageBytes: optRes.originalBytes,
            optimizedImageBytes: optRes.optimizedBytes,
            unsupportedImages: []
          });
        }
        updateQuickCheckUI(true);
        PTO.App.toast(
          restoredOverrides > 0
            ? `Đã nạp ${file.name} và khôi phục ${restoredOverrides} wmfOverrides + answerKey!`
            : `Đã nạp đề từ ${file.name}!`,
          'success'
        );
      } else {
        updateQuickCheckUI(false);
        PTO.App.toast('Chỉ hỗ trợ file .docx hoặc .json.', 'warning');
      }
    } catch (err) {
      updateQuickCheckUI(true);
      PTO.App.toast('Lỗi nạp file: ' + err.message, 'danger');
    }
  }

  function updateQuickCheckUI(showMessages) {
    const res = PTO.Parser.quickValidateExam(currentExam, getScoringFromForm(), examSessionState.rawDocxMeta);

    // Đồng bộ examSessionState theo đúng roomId / examId hiện tại
    const parts = (currentExam && currentExam.parts) || { part1: [], part2: [], part3: [], part4: [] };
    examSessionState.roomId = $('roomCode').value.trim().toUpperCase();
    examSessionState.examId = res.examId || '';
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

    if (!currentExam || res.counts.total === 0) {
      readyBanner.classList.add('hidden');
      readyBadge.classList.add('hidden');
    } else if (res.totalWmfErrors > 0) {
      readyBanner.className = 'check-warnings warn mt-12';
      readyBanner.innerHTML = `<strong>⛔ Chưa đủ dữ liệu mở phòng:</strong> Còn <strong>${res.totalWmfErrors} slot .wmf/.emf</strong> chưa thay thế${res.missingAnswerCount > 0 ? ` và <strong>${res.missingAnswerCount} câu</strong> thiếu đáp án` : ''}. (Vẫn có thể bấm Lưu &amp; Mở phòng để chạy thử).${scoreScaleNoteHtml}`;
      readyBadge.className = 'badge badge-danger';
      readyBadge.textContent = `⛔ Chưa đủ dữ liệu mở phòng (${res.totalWmfErrors} slot .wmf)`;
    } else if (res.missingAnswerCount > 0) {
      readyBanner.className = 'check-warnings warn mt-12';
      readyBanner.innerHTML = `<strong>⚠️ Còn ${res.missingAnswerCount} câu thiếu đáp án (Phần I–III):</strong> Dùng nút <em>⚡ Nhập nhanh đáp án</em> để bổ sung trước khi mở phòng chính thức.${scoreScaleNoteHtml}`;
      readyBadge.className = 'badge badge-warning';
      readyBadge.textContent = `⚠️ Thiếu đáp án (${res.missingAnswerCount} câu)`;
    } else {
      readyBanner.className = 'check-warnings ok mt-12';
      readyBanner.innerHTML = `<strong>✅ Đủ dữ liệu mở phòng:</strong> Đủ đáp án Phần I–III và không còn slot .wmf/.emf lỗi.${scoreScaleNoteHtml}`;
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
      rep && rep.fileName ? `Nguồn: ${rep.fileName}` : '',
      rep && rep.ommlConvertedCount ? `Đã chuyển ${rep.ommlConvertedCount} công thức Word OMML → LaTeX` : ''
    ].filter(Boolean);
    $('inlinePreviewMeta').textContent = metaParts.join(' • ');
    $('pvTotalQ').textContent = c.total;
    $('pvBreakdownQ').textContent = `${c.p1} TN • ${c.p2} Đ/S • ${c.p3} TLN • ${c.p4} TL`;

    $('pvExtractedImg').textContent = checkRes.imgCount;
    if (rep && rep.originalImageBytes > 0) {
      const savedPct = Math.max(0, Math.round((1 - rep.optimizedImageBytes / rep.originalImageBytes) * 100));
      $('pvImgOptInfo').textContent = `Canvas tối ưu: ${PTO.Parser.formatBytes(rep.originalImageBytes)} → ${PTO.Parser.formatBytes(rep.optimizedImageBytes)} (-${savedPct}%)`;
    } else {
      $('pvImgOptInfo').textContent = checkRes.imgCount > 0 ? 'Ảnh Base64 / Đồ thị SVG căn giữa responsive' : 'Không có ảnh nhúng';
    }

    const totalWarnings = checkRes.warnings.length;
    $('pvMissingImg').textContent = totalWarnings;
    const missBox = $('pvMissingMetricBox');
    missBox.classList.toggle('p-metric-danger', checkRes.unsupportedImages.length > 0 || missingTotal > 0);
    missBox.classList.toggle('p-metric-amber', checkRes.unsupportedImages.length === 0 && missingTotal === 0);
    $('pvMissingSub').textContent = totalWarnings > 0
      ? `${checkRes.unsupportedImages.length} WMF/EMF • ${checkRes.missingMediaQuestions.length} thiếu ảnh • ${totalWarnings} warnings`
      : 'Không phát hiện lỗi';

    $('pvPayloadSize').textContent = PTO.Parser.formatBytes(checkRes.payloadBytes);
    $('pvQuotaPercent').textContent = `${checkRes.quotaPercent}% / 5 MB giới hạn localStorage`;

    // Hộp cảnh báo gom nhóm .wmf/.emf theo từng câu + danh sách warnings đã khử trùng lặp
    const alertsEl = $('inlineMediaAlerts');
    let alertHtml = '';
    if (checkRes.totalWmfErrors > 0) {
      const grouped = checkRes.wmfGroupedByQuestion || [];
      alertHtml += `
        <div class="media-alert-box media-alert-danger">
          <strong>🚨 Phát hiện tổng ${checkRes.totalWmfErrors} ảnh/công thức lỗi .WMF / .EMF (MathType cũ)${grouped.length ? ` phân bố trên ${grouped.length} câu` : ''}:</strong>
          <p style="margin:4px 0;">Trình duyệt không hiển thị được .wmf/.emf. Hãy chuyển MathType sang LaTeX (<code>Toggle TeX</code> trong Word) hoặc xuất hình sang <code>.PNG</code>. Bấm <strong>"Chỉ câu lỗi .wmf/.emf"</strong> để lọc nhanh các câu này:</p>
          ${grouped.length ? `
            <div class="wmf-group-chips">
              ${grouped.map((g) => `<span class="wmf-chip">${PTO.Math.escapeHtml(g.label)}: <span>${g.count} ảnh lỗi</span></span>`).join('')}
              ${checkRes.unattributedWmfCount > 0 ? `<span class="wmf-chip">Ngoài câu hỏi / word/media: ${checkRes.unattributedWmfCount} ảnh</span>` : ''}
            </div>` : `
            <ul><li>Phát hiện ${checkRes.totalWmfErrors} tệp .wmf/.emf trong gói .docx (nằm ngoài nội dung câu hỏi hoặc ở phần tiêu đề/đáp án).</li></ul>`}
        </div>`;
    }
    const otherWarnings = checkRes.nonWmfWarnings || [];
    if (otherWarnings.length > 0) {
      alertHtml += `
        <div class="media-alert-box media-alert-warn">
          <strong>⚠️ Danh sách cảnh báo khác đã khử trùng lặp (${otherWarnings.length} câu/mục — thiếu lựa chọn / thiếu đáp án / thiếu ảnh):</strong>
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

    // Cho phép click phóng to ảnh trong khung xem trước
    contentEl.querySelectorAll('img').forEach((img) => {
      img.addEventListener('click', () => PTO.App.openLightbox(img.src));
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

    // Tối ưu/nén ảnh bằng Canvas trước khi lưu localStorage để tránh vượt giới hạn 5MB
    await PTO.Parser.optimizeExamImages(currentExam, { maxWidth: 1100, maxHeight: 1100, quality: 0.78 });

    const check = updateQuickCheckUI(true);
    if (check.counts.total === 0) {
      return PTO.App.toast('Đề thi chưa có câu hỏi nào.', 'danger');
    }

    // Hộp thoại xác nhận (không khóa cứng) nếu còn ảnh .wmf/.emf hoặc thiếu đáp án để giáo viên vẫn có thể test thử
    const confirmNotes = [];
    if (check.totalWmfErrors > 0) {
      const qCnt = (check.wmfGroupedByQuestion || []).length;
      confirmNotes.push(`• Còn ${check.totalWmfErrors} ảnh/công thức .WMF/.EMF (MathType cũ)${qCnt ? ` trên ${qCnt} câu` : ''} chưa chuyển sang LaTeX/PNG.`);
    }
    if (check.missingAnswerCount > 0) {
      confirmNotes.push(`• Còn ${check.missingAnswerCount} câu (Phần I / II / III) chưa có đáp án chuẩn để chấm tự động.`);
    }
    if (confirmNotes.length > 0) {
      const ok = confirm(
        `Đề thi hiện còn một số lưu ý trước khi mở phòng:\n\n${confirmNotes.join('\n')}\n\nBạn vẫn muốn Lưu & Mở phòng thi (chế độ chạy thử) chứ?\n• Chọn OK để tiếp tục mở phòng.\n• Chọn Cancel để quay lại chỉnh sửa / nhập nhanh đáp án.`
      );
      if (!ok) return;
    }

    const examId = PTO.SlotOverrides ? PTO.SlotOverrides.ensureExamId(currentExam) : '';
    const room = {
      code,
      title,
      duration,
      is_open: true,
      status: 'open',
      createdAt: (currentRoom && currentRoom.code === code && currentRoom.createdAt) ? currentRoom.createdAt : Date.now(),
      updatedAt: Date.now(),
      scoring: getScoringFromForm(),
      options: {
        shuffleQuestions: $('optShuffleQuestions').checked,
        shuffleOptions: $('optShuffleOptions').checked,
        showScoreAfterSubmit: $('optShowScoreAfterSubmit').checked,
        requireFullscreen: $('optRequireFullscreen').checked
      },
      exam: currentExam,
      answerKey: (PTO.Cv7991Parser && PTO.Cv7991Parser.extractAnswerKeySnapshot) ? PTO.Cv7991Parser.extractAnswerKeySnapshot(currentExam) : { part1: [], part2: [], part3: [] },
      slotOverrides: (examId && PTO.SlotOverrides) ? PTO.SlotOverrides.getOverrides(examId) : {},
      wmfOverrides: (examId && PTO.SlotOverrides) ? PTO.SlotOverrides.getOverrides(examId) : {}
    };

    try {
      const savedRoom = await PTO.Storage.createRoom(room);
      await refreshRoomSelector();
      loadRoomIntoUI(savedRoom || room);
      PTO.App.toast(
        PTO.Storage.isOnlineMode()
          ? `Đã mở phòng Online [${code}] (examPublic không kèm đáp án; answerKey lưu riêng phía GV)!`
          : `Đã mở phòng thi [${code}] thành công!`,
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

  function openFixSlotsModal(qid) {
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

    const slotsHtml = qSlots.map((slot) => {
      const ov = overrides[slot.slotId] || null;
      const isResolved = Boolean(ov && ov.value);
      const latexVal = (ov && ov.type === 'latex') ? ov.value : '';
      const imgVal = (ov && ov.type === 'image') ? ov.value : '';
      const imgSizeLabel = imgVal ? PTO.Parser.formatBytes(Math.ceil(((imgVal.split(',')[1] || '').length * 3) / 4)) : '';
      const sameHashCount = slot.mediaHash ? allSlots.filter((s) => s.mediaHash && s.mediaHash === slot.mediaHash).length : 0;

      return `
        <div class="slot-editor-card ${isResolved ? 'slot-resolved' : ''}" id="slotCard_${slot.slotId}">
          <div class="preview-item-head">
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
              <strong>Slot <code>${PTO.Math.escapeHtml(slot.slotId)}</code></strong>
              <span class="badge badge-neutral">${PTO.Math.escapeHtml(PTO.SlotOverrides.formatLocationLabel(slot.location))}</span>
              <span class="text-xs text-muted">${PTO.Math.escapeHtml(slot.contentType)}</span>
              ${sameHashCount > 1 ? `<span class="badge badge-primary">Lặp ${sameHashCount} lần trong đề</span>` : ''}
            </div>
            <div class="header-actions">
              ${isResolved
                ? `<span class="badge badge-success">✅ Đã sửa (${ov.type === 'image' ? 'Ảnh PNG/JPG' : 'LaTeX'})</span>
                   <button type="button" class="btn btn-xs btn-danger-outline" onclick="PTO.Teacher.resetSlotOverride('${slot.slotId}')">🗑️ Xóa / Hoàn tác</button>`
                : '<span class="badge badge-danger">Chưa sửa</span>'}
            </div>
          </div>

          <div class="form-row">
            <div class="form-group" style="margin-bottom:0">
              <label class="text-xs">(a) Nhập công thức LaTeX (<code>$...$</code> hoặc <code>$$...$$</code>)</label>
              <div class="input-group">
                <input type="text" class="input input-sm" id="slotLatex_${slot.slotId}" value="${PTO.Math.escapeHtml(latexVal)}" placeholder="VD: $T = 2\\pi\\sqrt{\\frac{l}{g}}$" oninput="PTO.Teacher.previewSlotLatex('${slot.slotId}', this.value)" />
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
                <button type="button" class="btn btn-xs btn-secondary" onclick="PTO.Teacher.applySlotToWholeExam('${slot.slotId}')" title="Áp dụng LaTeX hoặc ảnh của slot này cho các slot trùng lặp trên toàn đề">🔁 Áp dụng cho toàn bộ đề</button>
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

  function afterSlotOverrideChanged() {
    const examId = PTO.SlotOverrides.ensureExamId(currentExam);
    const ov = PTO.SlotOverrides.getOverrides(examId);
    if (currentRoom) {
      currentRoom.slotOverrides = ov;
      currentRoom.wmfOverrides = ov;
      PTO.Storage.saveRoom(currentRoom).catch(() => {});
    }
    updateQuickCheckUI(true);
    if (activeFixQid) openFixSlotsModal(activeFixQid);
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
      location: meta.location || 'stem',
      contentType: meta.contentType || 'image/x-wmf',
      qid: meta.qid || activeFixQid
    });
    afterSlotOverrideChanged();
    PTO.App.toast(`Đã lưu LaTeX thay thế cho slot [${slotId}]!`, 'success');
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
    const currentMeta = allSlots.find((s) => s.slotId === slotId);

    // Tìm các slot có cùng mediaHash (công thức .wmf lặp lại giống hệt nhau) -> LUÔN hỏi xác nhận ngắn trước khi ghi đè
    let targetIds = [];
    if (currentMeta && currentMeta.mediaHash) {
      targetIds = allSlots.filter((s) => s.mediaHash === currentMeta.mediaHash).map((s) => s.slotId);
    }

    if (targetIds.length > 1) {
      if (!confirm(`Phát hiện ${targetIds.length} slot có cùng công thức với [${slotId}] trên toàn đề (${targetIds.slice(0, 6).join(', ')}${targetIds.length > 6 ? '...' : ''}).\nBạn có chắc chắn muốn ghi đè cả ${targetIds.length} slot này không?`)) {
        return;
      }
      PTO.SlotOverrides.setMultipleOverrides(examId, targetIds, entry);
      afterSlotOverrideChanged();
      PTO.App.toast(`Đã áp dụng cho ${targetIds.length} slot giống hệt nhau trên toàn đề!`, 'success');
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
     MODAL XEM TRƯỚC ĐỀ & SỬA ĐÁP ÁN NHANH
     ------------------------------------------------------------------------ */
  function openPreviewModal() {
    if (!currentExam) return PTO.App.toast('Chưa có đề thi để xem trước.', 'warning');
    const body = $('previewExamBody');
    const p = currentExam.parts;
    const examId = PTO.SlotOverrides ? PTO.SlotOverrides.ensureExamId(currentExam) : '';
    const overridesMap = (examId && PTO.SlotOverrides) ? PTO.SlotOverrides.getOverrides(examId) : {};
    const resolveHtml = (raw) => (PTO.SlotOverrides ? PTO.SlotOverrides.resolveExamHtml(examId, raw, overridesMap) : (raw || ''));
    let html = '';

    // PHẦN I
    if (p.part1.length) {
      html += `<div class="part-banner">PHẦN I. Trắc nghiệm nhiều lựa chọn (${p.part1.length} câu)</div>`;
      p.part1.forEach((q, idx) => {
        const resolvedOpts = q.options.map((o) => ({ key: o.key, text: resolveHtml(o.text) }));
        const gridCls = PTO.Math.getPart1GridClass(resolvedOpts);
        html += `
          <div class="preview-item">
            <div class="preview-item-head">
              <strong>Câu ${idx + 1} (${q.id})</strong>
              <label class="text-sm">Đáp án đúng:
                <select class="input input-sm" style="width:auto;display:inline-block" data-edit-p1="${q.id}">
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
        html += `
          <div class="preview-item">
            <div class="preview-item-head"><strong>Câu ${idx + 1} (${q.id})</strong></div>
            <div class="q-stem">${PTO.Math.sanitizeExamHtml(resolveHtml(q.text))}</div>
            <div class="tf-table">
              ${q.statements.map((st) => `
                <div class="tf-row">
                  <div class="tf-statement"><strong>${st.key})</strong> ${PTO.Math.sanitizeExamHtml(resolveHtml(st.text))}</div>
                  <select class="input input-sm" style="width:110px" data-edit-p2="${q.id}" data-edit-st="${st.key}">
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
        html += `
          <div class="preview-item">
            <div class="preview-item-head">
              <strong>Câu ${idx + 1} (${q.id})</strong>
              <label class="text-sm">Đáp án chuẩn (dùng | nếu nhiều đáp án):
                <input type="text" class="input input-sm" style="width:180px;display:inline-block" value="${PTO.Math.escapeHtml(q.answer)}" data-edit-p3="${q.id}" />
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
          <div class="preview-item">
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
