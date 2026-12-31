/* ==========================================================================
   student.js
   Phân hệ Học sinh (Làm bài thi Online chuẩn CV 7991):
   - Vào phòng bằng Mã phòng 6 ký tự, Họ tên, Lớp (+ hỗ trợ nạp gói đề .json offline)
   - Đảo câu hỏi/đáp án cố định theo thí sinh (seeded shuffle)
   - Đồng hồ đếm ngược, bảng điều hướng câu hỏi (Desktop & Mobile drawer)
   - Tự động lưu nháp localStorage mỗi 10 giây + đồng bộ tiến độ về Giáo viên
   - Đính kèm ảnh bài làm Phần IV (nén ảnh bằng Canvas chống tràn localStorage)
   - Giám sát cơ bản: visibilitychange / blur / thoát fullscreen -> cảnh báo 3 lần rồi tự khóa & nộp bài
   ========================================================================== */
(function (global) {
  'use strict';

  global.PTO = global.PTO || {};

  const DRAFT_PREFIX = 'pto_student_draft_v1_';
  const MAX_VIOLATIONS = 3;

  const $ = (id) => document.getElementById(id);

  let activeRoom = null;
  let renderedParts = null; // Sau khi áp dụng đảo câu/đáp án cho học sinh hiện tại
  let submission = null;
  let flaggedQuestions = new Set();

  let timerInterval = null;
  let autosaveInterval = null;
  let isExamActive = false;
  let isPickingFile = false;
  let lastViolationTs = 0;

  /* ------------------------------------------------------------------------
     SEEDED SHUFFLE (Giúp đảo câu/đáp án ổn định nếu học sinh F5 khôi phục nháp)
     ------------------------------------------------------------------------ */
  function hashSeed(str) {
    let h = 2166136261 >>> 0;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }

  function seededShuffle(arr, seedStr) {
    const copy = arr.slice();
    let s = hashSeed(seedStr);
    const rand = () => {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      return s / 4294967296;
    };
    for (let i = copy.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      const tmp = copy[i];
      copy[i] = copy[j];
      copy[j] = tmp;
    }
    return copy;
  }

  function makeStudentKey(roomCode, fullName, className) {
    const slug = (fullName + '_' + className)
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-zA-Z0-9]+/g, '_')
      .toLowerCase()
      .slice(0, 48);
    return `${roomCode}_${slug}`;
  }

  function init() {
    $('btnStartExam').addEventListener('click', handleJoinAndStart);
    $('btnStuImportPackage').addEventListener('click', () => $('stuRoomPackageInput').click());
    $('stuRoomPackageInput').addEventListener('change', handleStudentImportPackage);

    $('btnSubmitExam').addEventListener('click', () => confirmAndSubmit(false));
    $('btnSubmitExamSide').addEventListener('click', () => confirmAndSubmit(false));

    $('btnToggleNavDrawer').addEventListener('click', () => $('studentNavDrawer').classList.toggle('open'));
    $('btnCloseNavDrawer').addEventListener('click', () => $('studentNavDrawer').classList.remove('open'));
    $('studentNavDrawer').addEventListener('click', (e) => {
      if (e.target === $('studentNavDrawer')) $('studentNavDrawer').classList.remove('open');
    });

    $('btnAcknowledgeViolation').addEventListener('click', () => {
      PTO.App.closeModal('modalViolation');
      requestExamFullscreen();
    });

    $('btnDownloadSubmissionJson').addEventListener('click', () => {
      if (!submission) return;
      const fname = `BaiLam_${submission.roomCode}_${PTO.Export.safeFilename(submission.className + '_' + submission.studentName)}.json`;
      PTO.Export.exportJson(fname, { format: 'PTO_SUBMISSION_V1', submission });
      PTO.App.toast('Đã tải xuống file bài nộp (.json)!', 'success');
    });

    $('btnReturnAfterSubmit').addEventListener('click', () => {
      resetStudentUI();
      PTO.App.navigate('home');
    });

    // Gắn bộ lắng nghe chống gian lận toàn cục (chỉ kích hoạt khi isExamActive = true)
    document.addEventListener('visibilitychange', () => {
      if (!isExamActive) return;
      if (document.hidden) recordViolation('Chuyển sang tab khác hoặc ẩn trình duyệt');
    });

    window.addEventListener('blur', () => {
      if (!isExamActive || isPickingFile) return;
      // Delay ngắn tránh trùng với sự kiện visibilitychange hoặc dialog hệ thống
      setTimeout(() => {
        if (isExamActive && !isPickingFile && !document.hasFocus()) {
          recordViolation('Rời khỏi cửa sổ trình duyệt làm bài');
        }
      }, 250);
    });

    document.addEventListener('fullscreenchange', () => {
      if (!isExamActive || isPickingFile) return;
      if (activeRoom && activeRoom.options && activeRoom.options.requireFullscreen && !document.fullscreenElement) {
        recordViolation('Thoát chế độ toàn màn hình (Fullscreen)');
      }
    });
  }

  function prefillRoomCode(code) {
    $('stuRoomCode').value = String(code || '').toUpperCase();
  }

  function setJoinRoomClosedState(roomCode, isClosed) {
    const closed = Boolean(isClosed);
    if ($('stuFullName')) $('stuFullName').disabled = closed;
    if ($('stuClassName')) $('stuClassName').disabled = closed;
    if ($('btnStartExam')) {
      $('btnStartExam').disabled = closed;
      $('btnStartExam').textContent = closed ? '🔒 Phòng thi đã đóng' : '🚀 Bắt đầu làm bài';
    }
    const banner = $('studentLockedBanner');
    if (banner && closed) {
      banner.classList.remove('hidden', 'ok');
      banner.classList.add('warn');
      banner.style.background = '#fee2e2';
      banner.style.borderColor = '#fca5a5';
      banner.style.color = '#991b1b';
      banner.innerHTML = `<strong>🔒 Phòng thi đã đóng — không thể vào làm bài mới</strong><br><span class="text-xs">Phòng [${PTO.Math.escapeHtml(roomCode)}] hiện không tiếp nhận thí sinh mới. Nếu bạn đang làm dở trên thiết bị này, hãy mở lại tab bài làm cũ để nộp bài.</span>`;
    }
  }

  async function enterLockedStudentMode(roomCode) {
    const clean = String(roomCode || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
    if (clean) {
      $('stuRoomCode').value = clean;
      if (clean.length === 6) $('stuRoomCode').readOnly = true;
    }
    const banner = $('studentLockedBanner');
    if (banner) {
      banner.classList.remove('hidden');
      banner.innerHTML = clean
        ? `<strong>🔒 Chế độ Thí sinh trực tuyến — Phòng ${PTO.Math.escapeHtml(clean)}</strong><br><span class="text-xs">Nhập Họ và tên, Lớp rồi nhấn Bắt đầu làm bài. Bài làm tự động lưu mỗi 10 giây.</span>`
        : `<strong>🔒 Chế độ Thí sinh trực tuyến</strong><br><span class="text-xs">Nhập Mã phòng 6 ký tự, Họ và tên, Lớp để vào làm bài.</span>`;
    }
    // Ở chế độ Online link, ẩn phần nạp file gói đề offline cho gọn giao diện thí sinh
    if (PTO.Storage && PTO.Storage.isOnlineMode && PTO.Storage.isOnlineMode()) {
      const offBox = document.querySelector('.student-offline-import');
      if (offBox) offBox.classList.add('hidden');
    }

    // Kiểm tra ngay trạng thái is_open của phòng khi mở link ?mode=student&room=XXXXXX
    if (clean.length === 6 && PTO.Storage && PTO.Storage.getPublicRoom) {
      try {
        const room = await PTO.Storage.getPublicRoom(clean);
        if (room && (room.is_open === false || room.status === 'closed')) {
          setJoinRoomClosedState(clean, true);
        }
      } catch (_) {}
    }
  }

  async function handleStudentImportPackage(e) {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      const room = parsed.room || parsed;
      if (!room || !room.code || !room.exam) {
        throw new Error('File không đúng định dạng gói đề phòng thi (.json).');
      }
      // Khôi phục wmfOverrides & answerKey đi kèm gói đề (.json)
      const savedOverrides = parsed.wmfOverrides || room.wmfOverrides || room.slotOverrides || null;
      if (savedOverrides && typeof savedOverrides === 'object' && PTO.SlotOverrides) {
        const examId = PTO.SlotOverrides.ensureExamId(room.exam);
        room.slotOverrides = savedOverrides;
        room.wmfOverrides = savedOverrides;
        Object.keys(savedOverrides).forEach((sid) => {
          if (savedOverrides[sid] && savedOverrides[sid].value) {
            PTO.SlotOverrides.setSlotOverride(examId, sid, savedOverrides[sid]);
          }
        });
      }
      room.status = room.status || 'open';
      await PTO.Storage.saveRoom(room);
      $('stuRoomCode').value = room.code;
      PTO.App.toast(`Đã nạp gói đề phòng [${room.code}] — ${room.title}!`, 'success');
    } catch (err) {
      PTO.App.toast('Lỗi nạp gói đề: ' + err.message, 'danger');
    }
    e.target.value = '';
  }

  async function handleJoinAndStart() {
    const code = $('stuRoomCode').value.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    const fullName = $('stuFullName').value.trim();
    const className = $('stuClassName').value.trim().toUpperCase();

    if (code.length !== 6) return PTO.App.toast('Vui lòng nhập đúng Mã phòng gồm 6 ký tự.', 'warning');
    if (!fullName) return PTO.App.toast('Vui lòng nhập Họ và tên học sinh.', 'warning');
    if (!className) return PTO.App.toast('Vui lòng nhập Lớp.', 'warning');

    // Đọc đề công khai (examPublic — không chứa answerKey)
    const room = await PTO.Storage.getPublicRoom(code);
    if (!room) {
      return PTO.App.toast(`Không tìm thấy phòng thi [${code}]. Nếu thi offline máy riêng, hãy bấm "Nạp gói đề (.json)" từ giáo viên.`, 'danger');
    }

    const stuKey = makeStudentKey(code, fullName, className);
    const draftKey = DRAFT_PREFIX + stuKey;
    let existingDraft = null;
    try {
      const raw = localStorage.getItem(draftKey);
      if (raw) existingDraft = JSON.parse(raw);
    } catch (_) {}

    const isRoomClosed = (room.is_open === false || room.status === 'closed');
    if (isRoomClosed && !existingDraft) {
      setJoinRoomClosedState(code, true);
      return PTO.App.toast('Phòng thi đã đóng — không thể vào làm bài mới!', 'danger');
    }

    activeRoom = room;
    flaggedQuestions = new Set((existingDraft && existingDraft.flagged) || []);

    if (existingDraft && existingDraft.submission) {
      submission = existingDraft.submission;
      if (submission.status === 'submitted' || submission.status === 'locked') {
        showResultScreen(submission.status === 'locked' ? 'Bài thi của bạn trước đó đã bị khóa & tự động nộp.' : 'Bạn đã hoàn thành và nộp bài thi này.');
        return;
      }
      PTO.App.toast('Đã khôi phục bài làm nháp trước đó của bạn!', 'info');
    } else {
      const now = Date.now();
      submission = {
        id: stuKey,
        roomCode: code,
        studentName: fullName,
        className: className,
        status: 'in_progress',
        startedAt: now,
        endTime: now + (Number(room.duration) || 45) * 60 * 1000,
        submittedAt: null,
        updatedAt: now,
        violations: 0,
        violationLog: [],
        answers: { part1: {}, part2: {}, part3: {}, part4: {} },
        manualScores: {},
        manualFeedback: {}
      };
    }

    prepareShuffledExam();
    renderExamWorkspace();

    $('studentJoinScreen').classList.add('hidden');
    $('studentResultScreen').classList.add('hidden');
    $('studentExamScreen').classList.remove('hidden');

    isExamActive = true;
    startCountdownTimer();
    startAutosaveLoop();
    saveDraftAndSync(true);

    if (activeRoom.options && activeRoom.options.requireFullscreen) {
      requestExamFullscreen();
    }
  }

  function requestExamFullscreen() {
    try {
      const el = document.documentElement;
      if (!document.fullscreenElement && el.requestFullscreen) {
        el.requestFullscreen().catch(() => {});
      }
    } catch (_) {}
  }

  function prepareShuffledExam() {
    const src = activeRoom.exam.parts;
    const opts = activeRoom.options || {};
    const seed = submission.id + '_' + activeRoom.code;

    const p1 = (opts.shuffleQuestions ? seededShuffle(src.part1, seed + '_p1') : src.part1.slice()).map((q) => {
      const qOpts = opts.shuffleOptions ? seededShuffle(q.options, seed + '_' + q.id) : q.options.slice();
      return Object.assign({}, q, { displayOptions: qOpts });
    });
    const p2 = opts.shuffleQuestions ? seededShuffle(src.part2, seed + '_p2') : src.part2.slice();
    const p3 = opts.shuffleQuestions ? seededShuffle(src.part3, seed + '_p3') : src.part3.slice();
    const p4 = opts.shuffleQuestions ? seededShuffle(src.part4, seed + '_p4') : src.part4.slice();

    renderedParts = { part1: p1, part2: p2, part3: p3, part4: p4 };
  }

  function renderExamWorkspace() {
    $('examDisplayTitle').textContent = activeRoom.title;
    $('examStudentMeta').textContent = `${submission.studentName} • Lớp ${submission.className} • Mã phòng: ${activeRoom.code}`;
    updateViolationBadge();

    const examId = (activeRoom.exam && PTO.SlotOverrides) ? PTO.SlotOverrides.ensureExamId(activeRoom.exam) : '';
    const roomOverrides = activeRoom.slotOverrides || {};
    const resolveHtml = (raw) => (PTO.SlotOverrides ? PTO.SlotOverrides.resolveExamHtml(examId, raw, roomOverrides) : (raw || ''));

    const container = $('studentQuestionsContainer');
    let html = '';

    // PHẦN I
    if (renderedParts.part1.length) {
      html += `<div class="part-banner"><span>PHẦN I. Câu trắc nghiệm nhiều phương án lựa chọn</span><small>${renderedParts.part1.length} câu • Mỗi câu chọn 1 đáp án</small></div>`;
      renderedParts.part1.forEach((q, idx) => {
        const chosen = submission.answers.part1[q.id] || '';
        const resolvedOpts = q.displayOptions.map((op) => ({ key: op.key, text: resolveHtml(op.text) }));
        const gridCls = PTO.Math.getPart1GridClass(resolvedOpts);
        const labels = ['A', 'B', 'C', 'D', 'E', 'F'];
        html += `
          <div class="question-card ${chosen ? 'answered' : ''} ${flaggedQuestions.has(q.id) ? 'flagged' : ''}" id="qcard_${q.id}">
            <div class="q-header">
              <span class="q-number">Câu ${idx + 1}</span>
              <button type="button" class="btn-flag ${flaggedQuestions.has(q.id) ? 'active' : ''}" onclick="PTO.Student.toggleFlag('${q.id}')">🚩 Xem lại</button>
            </div>
            <div class="q-stem">${PTO.Math.sanitizeExamHtml(resolveHtml(q.text))}</div>
            <div class="options-grid ${gridCls}">
              ${resolvedOpts.map((op, oi) => `
                <div class="option-item ${chosen === op.key ? 'selected' : ''}" data-p1-q="${q.id}" data-p1-key="${op.key}" onclick="PTO.Student.selectPart1('${q.id}','${op.key}')">
                  <span class="option-letter">${labels[oi] || op.key}</span>
                  <div class="option-text">${PTO.Math.sanitizeExamHtml(op.text)}</div>
                </div>`).join('')}
            </div>
          </div>`;
      });
    }

    // PHẦN II
    if (renderedParts.part2.length) {
      html += `<div class="part-banner"><span>PHẦN II. Câu trắc nghiệm Đúng / Sai</span><small>${renderedParts.part2.length} câu • Chọn Đúng hoặc Sai cho từng ý a, b, c, d</small></div>`;
      renderedParts.part2.forEach((q, idx) => {
        const stuObj = submission.answers.part2[q.id] || {};
        const hasAny = Object.keys(stuObj).length > 0;
        html += `
          <div class="question-card ${hasAny ? 'answered' : ''} ${flaggedQuestions.has(q.id) ? 'flagged' : ''}" id="qcard_${q.id}">
            <div class="q-header">
              <span class="q-number">Câu ${idx + 1}</span>
              <button type="button" class="btn-flag ${flaggedQuestions.has(q.id) ? 'active' : ''}" onclick="PTO.Student.toggleFlag('${q.id}')">🚩 Xem lại</button>
            </div>
            <div class="q-stem">${PTO.Math.sanitizeExamHtml(resolveHtml(q.text))}</div>
            <div class="tf-table">
              ${q.statements.map((st) => {
                const val = stuObj[st.key];
                return `
                  <div class="tf-row">
                    <div class="tf-statement"><strong>${st.key})</strong> ${PTO.Math.sanitizeExamHtml(resolveHtml(st.text))}</div>
                    <div class="tf-choices">
                      <button type="button" class="tf-btn ${val === true ? 'active-true' : ''}" data-p2="${q.id}_${st.key}_true" onclick="PTO.Student.selectPart2('${q.id}','${st.key}',true)">Đúng</button>
                      <button type="button" class="tf-btn ${val === false ? 'active-false' : ''}" data-p2="${q.id}_${st.key}_false" onclick="PTO.Student.selectPart2('${q.id}','${st.key}',false)">Sai</button>
                    </div>
                  </div>`;
              }).join('')}
            </div>
          </div>`;
      });
    }

    // PHẦN III
    if (renderedParts.part3.length) {
      html += `<div class="part-banner"><span>PHẦN III. Câu trắc nghiệm Trả lời ngắn</span><small>${renderedParts.part3.length} câu • Điền kết quả số (dùng dấu phẩy hoặc chấm)</small></div>`;
      renderedParts.part3.forEach((q, idx) => {
        const val = submission.answers.part3[q.id] || '';
        html += `
          <div class="question-card ${val.trim() ? 'answered' : ''} ${flaggedQuestions.has(q.id) ? 'flagged' : ''}" id="qcard_${q.id}">
            <div class="q-header">
              <span class="q-number">Câu ${idx + 1}</span>
              <button type="button" class="btn-flag ${flaggedQuestions.has(q.id) ? 'active' : ''}" onclick="PTO.Student.toggleFlag('${q.id}')">🚩 Xem lại</button>
            </div>
            <div class="q-stem">${PTO.Math.sanitizeExamHtml(resolveHtml(q.text))}</div>
            <div class="short-answer-wrap">
              <label class="text-sm"><strong>Đáp số:</strong></label>
              <input type="text" class="input short-answer-input" value="${PTO.Math.escapeHtml(val)}" placeholder="Nhập đáp số (VD: 1,25)..." oninput="PTO.Student.updatePart3('${q.id}', this.value)" />
            </div>
          </div>`;
      });
    }

    // PHẦN IV
    if (renderedParts.part4.length) {
      html += `<div class="part-banner"><span>PHẦN IV. Tự luận</span><small>${renderedParts.part4.length} câu • Gõ lời giải hoặc đính kèm ảnh chụp bài viết</small></div>`;
      renderedParts.part4.forEach((q, idx) => {
        const entry = submission.answers.part4[q.id] || { text: '', images: [] };
        const hasContent = Boolean((entry.text && entry.text.trim()) || (entry.images && entry.images.length));
        html += `
          <div class="question-card ${hasContent ? 'answered' : ''} ${flaggedQuestions.has(q.id) ? 'flagged' : ''}" id="qcard_${q.id}">
            <div class="q-header">
              <span class="q-number">Câu ${idx + 1} <span class="badge badge-primary">${q.maxScore} điểm</span></span>
              <button type="button" class="btn-flag ${flaggedQuestions.has(q.id) ? 'active' : ''}" onclick="PTO.Student.toggleFlag('${q.id}')">🚩 Xem lại</button>
            </div>
            <div class="q-stem">${PTO.Math.sanitizeExamHtml(resolveHtml(q.text))}</div>
            <textarea class="textarea" rows="5" placeholder="Gõ lời giải Tự luận tại đây (có thể viết công thức hoặc chụp ảnh bài làm giấy bên dưới)..." oninput="PTO.Student.updatePart4Text('${q.id}', this.value)">${PTO.Math.escapeHtml(entry.text || '')}</textarea>
            <div class="essay-tools">
              <input type="file" id="essayFile_${q.id}" accept="image/*" multiple hidden onchange="PTO.Student.handlePart4Images('${q.id}', this)" />
              <button type="button" class="btn btn-sm btn-outline" onclick="PTO.Student.triggerPickImage('${q.id}')">📷 Chụp / Đính kèm ảnh bài làm</button>
              <span class="text-xs text-muted">Tối đa 3 ảnh/câu • Tự động nén nhẹ để chống mất bài</span>
            </div>
            <div class="essay-images-preview" id="essayPreview_${q.id}"></div>
          </div>`;
      });
    }

    container.innerHTML = html;
    PTO.Math.renderMath(container);

    // Gắn lightbox cho ảnh trong đề thi
    container.querySelectorAll('.q-stem img, .option-text img').forEach((img) => {
      img.addEventListener('click', (e) => {
        e.stopPropagation();
        PTO.App.openLightbox(img.src);
      });
    });

    // Render lại thumbnail ảnh Phần IV đã có trong nháp
    renderedParts.part4.forEach((q) => renderPart4Thumbnails(q.id));
    renderNavigator();
  }

  function renderNavigator() {
    const navGrid = $('questionNavGrid');
    const sections = [
      { key: 'part1', label: 'Phần I — Trắc nghiệm', list: renderedParts.part1 },
      { key: 'part2', label: 'Phần II — Đúng / Sai', list: renderedParts.part2 },
      { key: 'part3', label: 'Phần III — Trả lời ngắn', list: renderedParts.part3 },
      { key: 'part4', label: 'Phần IV — Tự luận', list: renderedParts.part4 }
    ];

    let total = 0, done = 0;
    let html = '';

    sections.forEach((sec) => {
      if (!sec.list.length) return;
      html += `<div class="nav-part-label">${sec.label}</div><div class="nav-grid">`;
      sec.list.forEach((q, i) => {
        total++;
        const isDone = isQuestionAnswered(sec.key, q.id);
        if (isDone) done++;
        const isFlag = flaggedQuestions.has(q.id);
        const cls = isFlag ? 'flag' : (isDone ? 'done' : '');
        html += `<button type="button" class="nav-btn ${cls}" onclick="PTO.Student.scrollToQuestion('${q.id}')">${i + 1}</button>`;
      });
      html += `</div>`;
    });

    navGrid.innerHTML = html;
    $('navProgressText').textContent = `Đã làm: ${done} / ${total} câu`;
    $('navProgressFill').style.width = (total > 0 ? Math.round((done / total) * 100) : 0) + '%';
  }

  function isQuestionAnswered(partKey, qid) {
    const ans = submission.answers;
    if (partKey === 'part1') return Boolean(ans.part1[qid]);
    if (partKey === 'part2') return Object.keys(ans.part2[qid] || {}).length > 0;
    if (partKey === 'part3') return Boolean(String(ans.part3[qid] || '').trim());
    if (partKey === 'part4') {
      const e = ans.part4[qid];
      return Boolean(e && ((e.text && e.text.trim()) || (e.images && e.images.length > 0)));
    }
    return false;
  }

  function updateCardVisual(partKey, qid) {
    const card = $('qcard_' + qid);
    if (!card) return;
    card.classList.toggle('answered', isQuestionAnswered(partKey, qid));
    card.classList.toggle('flagged', flaggedQuestions.has(qid));
    renderNavigator();
  }

  /* ------------------------------------------------------------------------
     XỬ LÝ TƯƠNG TÁC TRẢ LỜI 4 PHẦN
     ------------------------------------------------------------------------ */
  function selectPart1(qid, originalKey) {
    if (!isExamActive) return;
    submission.answers.part1[qid] = originalKey;
    document.querySelectorAll(`[data-p1-q="${qid}"]`).forEach((el) => {
      el.classList.toggle('selected', el.dataset.p1Key === originalKey);
    });
    updateCardVisual('part1', qid);
    saveDraftLocal();
  }

  function selectPart2(qid, stKey, boolVal) {
    if (!isExamActive) return;
    submission.answers.part2[qid] = submission.answers.part2[qid] || {};
    submission.answers.part2[qid][stKey] = boolVal;

    const btnT = document.querySelector(`[data-p2="${qid}_${stKey}_true"]`);
    const btnF = document.querySelector(`[data-p2="${qid}_${stKey}_false"]`);
    if (btnT) btnT.classList.toggle('active-true', boolVal === true);
    if (btnF) btnF.classList.toggle('active-false', boolVal === false);

    updateCardVisual('part2', qid);
    saveDraftLocal();
  }

  function updatePart3(qid, val) {
    if (!isExamActive) return;
    submission.answers.part3[qid] = val;
    updateCardVisual('part3', qid);
    saveDraftLocal();
  }

  function updatePart4Text(qid, val) {
    if (!isExamActive) return;
    submission.answers.part4[qid] = submission.answers.part4[qid] || { text: '', images: [] };
    submission.answers.part4[qid].text = val;
    updateCardVisual('part4', qid);
    saveDraftLocal();
  }

  /**
   * Tạm treo giám sát blur/fullscreen khi mở hộp thoại chọn ảnh hệ điều hành
   */
  function triggerPickImage(qid) {
    if (!isExamActive) return;
    isPickingFile = true;
    const input = $('essayFile_' + qid);
    if (input) input.click();
    // Khôi phục giám sát khi cửa sổ focus lại (kể cả trường hợp học sinh bấm Cancel)
    const restore = () => {
      setTimeout(() => { isPickingFile = false; }, 1200);
      window.removeEventListener('focus', restore);
    };
    window.addEventListener('focus', restore);
    setTimeout(() => { isPickingFile = false; }, 25000);
  }

  function compressImageToDataUrl(file, maxDim, quality) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('Không đọc được ảnh.'));
      reader.onload = () => {
        const img = new Image();
        img.onerror = () => reject(new Error('Định dạng ảnh không hợp lệ.'));
        img.onload = () => {
          let w = img.width, h = img.height;
          if (w > maxDim || h > maxDim) {
            if (w >= h) { h = Math.round((h * maxDim) / w); w = maxDim; }
            else { w = Math.round((w * maxDim) / h); h = maxDim; }
          }
          const canvas = document.createElement('canvas');
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext('2d');
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, w, h);
          ctx.drawImage(img, 0, 0, w, h);
          resolve(canvas.toDataURL('image/jpeg', quality));
        };
        img.src = reader.result;
      };
      reader.readAsDataURL(file);
    });
  }

  async function handlePart4Images(qid, inputEl) {
    isPickingFile = false;
    const files = Array.from(inputEl.files || []);
    if (!files.length) return;

    submission.answers.part4[qid] = submission.answers.part4[qid] || { text: '', images: [] };
    const existing = submission.answers.part4[qid].images;

    for (let i = 0; i < files.length; i++) {
      if (existing.length >= 3) {
        PTO.App.toast('Mỗi câu Tự luận tối đa 3 ảnh bài làm.', 'warning');
        break;
      }
      try {
        const compressed = await compressImageToDataUrl(files[i], 1280, 0.72);
        existing.push(compressed);
      } catch (err) {
        PTO.App.toast('Lỗi xử lý ảnh: ' + err.message, 'danger');
      }
    }

    inputEl.value = '';
    renderPart4Thumbnails(qid);
    updateCardVisual('part4', qid);
    saveDraftAndSync(false);
    PTO.App.toast('Đã đính kèm ảnh bài làm!', 'success');
  }

  function renderPart4Thumbnails(qid) {
    const box = $('essayPreview_' + qid);
    if (!box) return;
    const entry = (submission.answers.part4 && submission.answers.part4[qid]) || { images: [] };
    box.innerHTML = (entry.images || []).map((src, idx) => `
      <div class="essay-thumb">
        <img src="${src}" alt="Ảnh bài làm ${idx + 1}" onclick="PTO.App.openLightbox(this.src)" />
        <button type="button" class="essay-thumb-del" onclick="PTO.Student.removePart4Image('${qid}', ${idx})" title="Xóa ảnh">✕</button>
      </div>`).join('');
  }

  function removePart4Image(qid, idx) {
    if (!isExamActive) return;
    const entry = submission.answers.part4[qid];
    if (!entry || !Array.isArray(entry.images)) return;
    entry.images.splice(idx, 1);
    renderPart4Thumbnails(qid);
    updateCardVisual('part4', qid);
    saveDraftAndSync(false);
  }

  function toggleFlag(qid) {
    if (flaggedQuestions.has(qid)) flaggedQuestions.delete(qid);
    else flaggedQuestions.add(qid);
    const card = $('qcard_' + qid);
    if (card) {
      card.classList.toggle('flagged', flaggedQuestions.has(qid));
      const btn = card.querySelector('.btn-flag');
      if (btn) btn.classList.toggle('active', flaggedQuestions.has(qid));
    }
    renderNavigator();
    saveDraftLocal();
  }

  function scrollToQuestion(qid) {
    const card = $('qcard_' + qid);
    if (card) {
      card.scrollIntoView({ behavior: 'smooth', block: 'start' });
      // Đảm bảo MathJax render lại công thức khi học sinh chuyển sang câu hỏi này
      if (!card.querySelector('mjx-container') && /(\$|\\\(|\\\[)/.test(card.textContent || '')) {
        PTO.Math.renderMath(card);
      }
    }
    $('studentNavDrawer').classList.remove('open');
  }

  /* ------------------------------------------------------------------------
     ĐỒNG HỒ ĐẾM NGƯỢC, AUTO-SAVE 10 GIÂY & GIÁM SÁT 3 CẢNH BÁO
     ------------------------------------------------------------------------ */
  function startCountdownTimer() {
    clearInterval(timerInterval);
    const tick = () => {
      if (!isExamActive || !submission) return;
      const remainMs = submission.endTime - Date.now();
      const box = $('examTimer');
      if (remainMs <= 0) {
        box.textContent = '00:00';
        finalizeSubmission(false, 'Hết thời gian làm bài — hệ thống tự động nộp bài.');
        return;
      }
      const totalSec = Math.ceil(remainMs / 1000);
      const mins = Math.floor(totalSec / 60);
      const secs = totalSec % 60;
      box.textContent = `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
      box.classList.toggle('timer-warn', totalSec <= 300 && totalSec > 60);
      box.classList.toggle('timer-danger', totalSec <= 60);
    };
    tick();
    timerInterval = setInterval(tick, 1000);
  }

  function saveDraftLocal() {
    if (!submission) return;
    const key = DRAFT_PREFIX + submission.id;
    try {
      localStorage.setItem(key, JSON.stringify({
        savedAt: Date.now(),
        flagged: Array.from(flaggedQuestions),
        submission
      }));
      const t = new Date().toLocaleTimeString('vi-VN');
      $('autosaveIndicator').textContent = `💾 Đã lưu nháp (${t})`;
    } catch (err) {
      $('autosaveIndicator').textContent = '⚠️ Bộ nhớ đầy (giảm bớt ảnh)';
    }
  }

  async function saveDraftAndSync(silent) {
    if (!submission || !activeRoom) return;
    saveDraftLocal();
    try {
      await PTO.Storage.saveDraft(activeRoom.code, submission);
    } catch (err) {
      if (!silent) PTO.App.toast(err.message, 'warning');
    }
  }

  function startAutosaveLoop() {
    clearInterval(autosaveInterval);
    autosaveInterval = setInterval(() => {
      if (isExamActive) saveDraftAndSync(true);
    }, 10000); // Tự động lưu nháp mỗi 10 giây
  }

  function updateViolationBadge() {
    const v = (submission && submission.violations) || 0;
    const b = $('violationBadge');
    b.textContent = `🛡️ Cảnh báo: ${v}/${MAX_VIOLATIONS}`;
    b.className = 'badge ' + (v >= 2 ? 'badge-danger' : (v === 1 ? 'badge-warning' : 'badge-neutral'));
  }

  function recordViolation(reason) {
    if (!isExamActive || !activeRoom || !submission) return;
    if (activeRoom.options && activeRoom.options.requireFullscreen === false) return;

    // Cooldown 1.5s chống đếm đúp sự kiện blur + visibilitychange cùng lúc
    const now = Date.now();
    if (now - lastViolationTs < 1500) return;
    lastViolationTs = now;

    submission.violations = (submission.violations || 0) + 1;
    submission.violationLog = submission.violationLog || [];
    submission.violationLog.push({ time: now, reason });
    updateViolationBadge();
    saveDraftAndSync(true);

    if (submission.violations >= MAX_VIOLATIONS) {
      PTO.App.closeModal('modalViolation');
      finalizeSubmission(true, `Bạn đã vi phạm quy chế giám sát ${MAX_VIOLATIONS}/${MAX_VIOLATIONS} lần (${reason}). Bài thi đã bị tự động khóa và nộp!`);
    } else {
      $('violationModalCount').textContent = `${submission.violations} / ${MAX_VIOLATIONS}`;
      $('violationModalReason').textContent = `Phát hiện: ${reason}. Vui lòng giữ nguyên màn hình làm bài!`;
      PTO.App.openModal('modalViolation');
    }
  }

  function confirmAndSubmit() {
    if (!isExamActive) return;
    const sections = ['part1', 'part2', 'part3', 'part4'];
    let unanswered = 0;
    sections.forEach((k) => {
      (renderedParts[k] || []).forEach((q) => {
        if (!isQuestionAnswered(k, q.id)) unanswered++;
      });
    });

    const msg = unanswered > 0
      ? `Bạn còn ${unanswered} câu chưa trả lời. Bạn có chắc chắn muốn nộp bài ngay bây giờ?`
      : 'Bạn đã trả lời tất cả các câu. Xác nhận nộp bài thi?';
    if (!confirm(msg)) return;
    finalizeSubmission(false, 'Bài làm của bạn đã được ghi nhận thành công.');
  }

  async function finalizeSubmission(isLocked, message) {
    isExamActive = false;
    clearInterval(timerInterval);
    clearInterval(autosaveInterval);

    submission.status = isLocked ? 'locked' : 'submitted';
    submission.submittedAt = Date.now();
    saveDraftLocal();
    try {
      await PTO.Storage.submitExam(activeRoom.code, submission);
    } catch (err) {
      PTO.App.toast('Lỗi đồng bộ bài nộp lên máy chủ (đã lưu bản dự phòng cục bộ): ' + err.message, 'warning');
    }

    if (document.fullscreenElement && document.exitFullscreen) {
      document.exitFullscreen().catch(() => {});
    }
    showResultScreen(message);
  }

  function showResultScreen(message) {
    $('studentJoinScreen').classList.add('hidden');
    $('studentExamScreen').classList.add('hidden');
    $('studentResultScreen').classList.remove('hidden');

    $('resultHeadline').textContent = submission.status === 'locked'
      ? '🔒 Bài thi đã bị khóa & tự động nộp'
      : '✅ Đã nộp bài thành công!';
    $('resultSubtext').textContent = `${submission.studentName} (${submission.className}) — Phòng ${activeRoom.code}. ${message || ''}`;

    const scoreBox = $('resultScoreSummary');
    const examParts = (activeRoom.exam && activeRoom.exam.parts) || {};
    const hasEmbeddedKey =
      (examParts.part1 || []).some((q) => Boolean(q.answer)) ||
      (examParts.part2 || []).some((q) => (q.statements || []).some((s) => s.answer === true || s.answer === false)) ||
      (examParts.part3 || []).some((q) => Boolean(q.answer));

    if (activeRoom.options && activeRoom.options.showScoreAfterSubmit !== false && hasEmbeddedKey) {
      const g = PTO.Grading.gradeSubmission(activeRoom, submission);
      scoreBox.classList.remove('hidden');
      scoreBox.innerHTML = `
        <div style="font-size:1.1rem;font-weight:800;color:var(--primary);margin-bottom:8px;">
          Điểm tự động (Phần I – II – III): ${g.autoTotal} / ${PTO.Grading.round2(g.maxP1 + g.maxP2 + g.maxP3)} điểm
        </div>
        <div class="text-sm">• Phần I (Trắc nghiệm): <strong>${g.part1} / ${g.maxP1}</strong> (${g.correctP1}/${g.totalP1} câu đúng)</div>
        <div class="text-sm">• Phần II (Đúng/Sai - CV 7991): <strong>${g.part2} / ${g.maxP2}</strong></div>
        <div class="text-sm">• Phần III (Trả lời ngắn): <strong>${g.part3} / ${g.maxP3}</strong> (${g.correctP3}/${g.totalP3} câu đúng)</div>
        ${g.totalP4 > 0 ? `<div class="text-sm text-muted mt-12">• Phần IV (Tự luận - tối đa ${g.maxP4}đ): Giáo viên sẽ chấm và cộng vào tổng điểm cuối cùng.</div>` : ''}
      `;
    } else {
      scoreBox.classList.remove('hidden');
      scoreBox.innerHTML = `
        <div class="text-sm" style="color:var(--primary);font-weight:600;">
          🔒 Bài làm của bạn đã được ghi nhận thành công (đáp án được bảo mật phía Giáo viên). Giáo viên sẽ tự động chấm và công bố kết quả sau khi kết thúc giờ thi.
        </div>`;
    }
  }

  function resetStudentUI() {
    isExamActive = false;
    clearInterval(timerInterval);
    clearInterval(autosaveInterval);
    $('studentExamScreen').classList.add('hidden');
    $('studentResultScreen').classList.add('hidden');
    $('studentJoinScreen').classList.remove('hidden');
  }

  global.PTO.Student = {
    init,
    prefillRoomCode,
    enterLockedStudentMode,
    isExamRunning: () => isExamActive,
    selectPart1,
    selectPart2,
    updatePart3,
    updatePart4Text,
    triggerPickImage,
    handlePart4Images,
    removePart4Image,
    toggleFlag,
    scrollToQuestion
  };
})(window);
