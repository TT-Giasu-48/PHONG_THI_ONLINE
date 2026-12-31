/* ==========================================================================
   app.js
   Khởi tạo ứng dụng, điều hướng Vai trò, Quản lý Cấu hình Gemini/Storage,
   Toast, Modal, Lightbox & Đề mẫu Vật lí 12 chuẩn CV 7991 (tích hợp sẵn offline)
   ========================================================================== */
(function (global) {
  'use strict';

  global.PTO = global.PTO || {};

  const $ = (id) => document.getElementById(id);

  // Đồ thị SVG nhúng trực tiếp cho Câu Phần II (quá trình biến đổi trạng thái khí lí tưởng p-V)
  const SAMPLE_PV_GRAPH_SVG = `
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 210" width="340" style="background:#ffffff;border:1px solid #cbd5e1;border-radius:8px;display:block;margin:8px 0;">
      <defs>
        <marker id="arr" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
          <path d="M 0 1 L 10 5 L 0 9 z" fill="#1e293b"/>
        </marker>
      </defs>
      <line x1="45" y1="175" x2="335" y2="175" stroke="#1e293b" stroke-width="2" marker-end="url(#arr)"/>
      <line x1="45" y1="175" x2="45" y2="18" stroke="#1e293b" stroke-width="2" marker-end="url(#arr)"/>
      <text x="322" y="195" font-size="13" font-weight="bold" fill="#0f172a">V (lít)</text>
      <text x="12" y="26" font-size="13" font-weight="bold" fill="#0f172a">p (atm)</text>
      <text x="30" y="190" font-size="12" fill="#475569">0</text>
      <!-- Đường gióng -->
      <line x1="115" y1="55" x2="115" y2="175" stroke="#94a3b8" stroke-dasharray="4,4"/>
      <line x1="255" y1="125" x2="255" y2="175" stroke="#94a3b8" stroke-dasharray="4,4"/>
      <line x1="45" y1="55" x2="115" y2="55" stroke="#94a3b8" stroke-dasharray="4,4"/>
      <line x1="45" y1="125" x2="255" y2="125" stroke="#94a3b8" stroke-dasharray="4,4"/>
      <!-- Đường đẳng nhiệt hypebol (1)->(2) -->
      <path d="M 115 55 Q 155 110 255 125" fill="none" stroke="#1a56db" stroke-width="2.6"/>
      <circle cx="115" cy="55" r="4.5" fill="#dc2626"/>
      <circle cx="255" cy="125" r="4.5" fill="#dc2626"/>
      <text x="124" y="52" font-size="12" font-weight="bold" fill="#dc2626">(1)</text>
      <text x="262" y="122" font-size="12" font-weight="bold" fill="#dc2626">(2)</text>
      <text x="110" y="192" font-size="12" fill="#0f172a">2</text>
      <text x="250" y="192" font-size="12" fill="#0f172a">6</text>
      <text x="24" y="60" font-size="12" fill="#0f172a">3</text>
      <text x="24" y="130" font-size="12" fill="#0f172a">1</text>
      <text x="155" y="80" font-size="12" font-style="italic" fill="#1a56db">T = 300 K</text>
    </svg>`;

  // Đề mẫu Vật lí 12 chuẩn CV 7991 (Tổng 10 điểm: P1 = 3.0đ [12 câu mẫu rút gọn 6 câu x 0.5 hoặc 6 câu x 0.25],
  // ở đây thiết kế sẵn 8 câu P1 [2.0đ] + 2 câu P2 [2.0đ] + 4 câu P3 [1.0đ] + 2 câu P4 [5.0đ] hoặc chuẩn 10đ)
  // Thiết kế gọn 6 câu P1 (1.5đ) + 2 câu P2 (2.0đ) + 2 câu P3 (0.5đ) + 1 câu P4 (2.0đ) để giáo viên test cực nhanh!
  const SAMPLE_EXAM_VATLI_7991 = {
    title: 'Đề kiểm tra giữa kỳ I — Môn Vật lí 12 (Chuẩn CV 7991 - THPT Phạm Văn Đồng)',
    subject: 'Vật lí',
    school: 'Trường THPT Phạm Văn Đồng',
    standard: 'CV-7991',
    parts: {
      part1: [
        {
          id: 'P1_1',
          text: 'Công thức liên hệ giữa nhiệt độ theo thang Kelvin ($T$) và thang Celsius ($t$) là:',
          options: [
            { key: 'A', text: '$T = t + 273$' },
            { key: 'B', text: '$T = t - 273$' },
            { key: 'C', text: '$T = 273 - t$' },
            { key: 'D', text: '$T = 273t$' }
          ],
          answer: 'A'
        },
        {
          id: 'P1_2',
          text: 'Đơn vị của nhiệt dung riêng $c$ trong hệ SI là:',
          options: [
            { key: 'A', text: '$\\text{J/kg}$' },
            { key: 'B', text: '$\\text{J/(kg.K)}$' },
            { key: 'C', text: '$\\text{J/K}$' },
            { key: 'D', text: '$\\text{W/(m.K)}$' }
          ],
          answer: 'B'
        },
        {
          id: 'P1_3',
          text: 'Một vật dao động điều hòa với phương trình $x = 5\\cos(4\\pi t + \\frac{\\pi}{3})\\text{ (cm)}$. Chu kỳ dao động của vật là:',
          options: [
            { key: 'A', text: '$0{,}5\\text{ s}$' },
            { key: 'B', text: '$2{,}0\\text{ s}$' },
            { key: 'C', text: '$0{,}25\\text{ s}$' },
            { key: 'D', text: '$4{,}0\\text{ s}$' }
          ],
          answer: 'A'
        },
        {
          id: 'P1_4',
          text: 'Theo mô hình động học phân tử về cấu tạo chất, phát biểu nào sau đây là <strong>đúng</strong> khi so sánh lực tương tác giữa các phân tử ở ba thể rắn, lỏng, khí?',
          options: [
            { key: 'A', text: 'Lực tương tác giữa các phân tử ở thể rắn lớn hơn rất nhiều so với ở thể khí, nên vật rắn có hình dạng và thể tích xác định.' },
            { key: 'B', text: 'Lực tương tác giữa các phân tử ở thể khí lớn hơn ở thể lỏng, nên chất khí luôn chiếm toàn bộ thể tích bình chứa.' },
            { key: 'C', text: 'Các phân tử ở thể rắn đứng yên hoàn toàn tại vị trí cân bằng, không thực hiện chuyển động nhiệt.' },
            { key: 'D', text: 'Khoảng cách giữa các phân tử ở thể lỏng lớn hơn rất nhiều so với kích thước phân tử như ở thể khí.' }
          ],
          answer: 'A'
        },
        {
          id: 'P1_5',
          text: 'Phương trình trạng thái của một lượng khí lí tưởng xác định có khối lượng mol $\\mu$ được viết là:',
          options: [
            { key: 'A', text: '$\\frac{pV}{T} = \\text{hằng số}$' },
            { key: 'B', text: '$\\frac{pT}{V} = \\text{hằng số}$' },
            { key: 'C', text: '$\\frac{VT}{p} = \\text{hằng số}$' },
            { key: 'D', text: '$pVT = \\text{hằng số}$' }
          ],
          answer: 'A'
        },
        {
          id: 'P1_6',
          text: 'Cảm ứng từ tại tâm vòng dây tròn có bán kính $R$, mang dòng điện cường độ $I$ đặt trong không khí có độ lớn:',
          options: [
            { key: 'A', text: '$B = 2\\pi \\cdot 10^{-7} \\frac{I}{R}$' },
            { key: 'B', text: '$B = 2 \\cdot 10^{-7} \\frac{I}{R}$' },
            { key: 'C', text: '$B = 4\\pi \\cdot 10^{-7} \\frac{I}{R}$' },
            { key: 'D', text: '$B = 2\\pi \\cdot 10^{-7} IR$' }
          ],
          answer: 'A'
        }
      ],
      part2: [
        {
          id: 'P2_1',
          text: 'Một khối khí lí tưởng xác định thực hiện quá trình biến đổi đẳng nhiệt từ trạng thái (1) sang trạng thái (2) như đồ thị hình bên dưới:' + SAMPLE_PV_GRAPH_SVG,
          statements: [
            { key: 'a', text: 'Trong quá trình (1) $\\to$ (2), áp suất của khối khí giảm $3$ lần.', answer: true },
            { key: 'b', text: 'Thể tích khí ở trạng thái (2) nhỏ hơn thể tích khí ở trạng thái (1).', answer: false },
            { key: 'c', text: 'Do nhiệt độ không đổi $T = 300\\text{ K}$ nên nội năng của khối khí lí tưởng không thay đổi ($\\Delta U = 0$).', answer: true },
            { key: 'd', text: 'Khối khí thực hiện công (sinh công) đẩy pít-tông giãn nở nên $A < 0$ và khí nhận nhiệt lượng $Q > 0$.', answer: true }
          ]
        },
        {
          id: 'P2_2',
          text: 'Người ta dùng bếp điện có công suất $P = 1000\\text{ W}$ (hiệu suất $80\\%$) để đun $2\\text{ kg}$ nước từ $20^\\circ\\text{C}$ đến $100^\\circ\\text{C}$. Biết nhiệt dung riêng của nước là $c = 4200\\text{ J/(kg.K)}$.',
          statements: [
            { key: 'a', text: 'Độ tăng nhiệt độ của nước là $\\Delta T = 80\\text{ K}$.', answer: true },
            { key: 'b', text: 'Nhiệt lượng có ích cần cung cấp để đun sôi lượng nước trên là $672\\text{ kJ}$.', answer: true },
            { key: 'c', text: 'Công suất tỏa nhiệt có ích mà nước nhận được mỗi giây là $1000\\text{ W}$.', answer: false },
            { key: 'd', text: 'Thời gian đun sôi lượng nước trên là $14\\text{ phút}$.', answer: true }
          ]
        }
      ],
      part3: [
        {
          id: 'P3_1',
          text: 'Truyền nhiệt lượng $Q = 150\\text{ J}$ cho một khối khí trong xilanh. Khí nở ra thực hiện công $A = 90\\text{ J}$ đẩy pít-tông đi lên. Độ biến thiên nội năng $\\Delta U$ của khối khí bằng bao nhiêu Jun (J)?',
          answer: '60'
        },
        {
          id: 'P3_2',
          text: 'Một con lắc lò xo gồm vật nặng $m = 0{,}25\\text{ kg}$ gắn vào lò xo có độ cứng $k = 100\\text{ N/m}$. Lấy $\\pi = 3{,}14$. Tần số góc $\\omega$ của con lắc bằng bao nhiêu $\\text{rad/s}$?',
          answer: '20'
        }
      ],
      part4: [
        {
          id: 'P4_1',
          text: 'Một bình kín có thể tích $V = 10\\text{ lít}$ chứa khí lí tưởng ở áp suất $p_1 = 2\\text{ atm}$ và nhiệt độ $t_1 = 27^\\circ\\text{C}$. Đun nóng đẳng tích khối khí đến nhiệt độ $t_2 = 177^\\circ\\text{C}$.<br>a) Tính áp suất $p_2$ của khối khí sau khi đun nóng.<br>b) Giải thích ngắn gọn tại sao áp suất khí lại tăng lên theo thuyết động học phân tử.',
          maxScore: 2.0,
          rubric: 'a) Đổi đúng T1 = 300 K, T2 = 450 K (0.5đ). Áp dụng định luật Charles p1/T1 = p2/T2 => p2 = 2 * 450 / 300 = 3 atm (1.0đ).\nb) Nhiệt độ tăng -> tốc độ chuyển động nhiệt trung bình của phân tử tăng -> số va chạm vào thành bình trong 1 giây tăng và lực va chạm mạnh hơn -> áp suất tăng (0.5đ).'
        }
      ]
    }
  };

  /* ------------------------------------------------------------------------
     TOAST, MODAL, LIGHTBOX & NAVIGATION
     ------------------------------------------------------------------------ */
  function toast(message, type) {
    const container = $('toastContainer');
    const div = document.createElement('div');
    div.className = 'toast' + (type ? ' toast-' + type : '');
    div.textContent = message;
    container.appendChild(div);
    setTimeout(() => {
      div.style.opacity = '0';
      div.style.transition = 'opacity 0.25s';
      setTimeout(() => div.remove(), 260);
    }, 3600);
  }

  function openModal(id) {
    const el = $(id);
    if (el) el.classList.remove('hidden');
  }

  function closeModal(id) {
    const el = $(id);
    if (el) el.classList.add('hidden');
  }

  function openLightbox(src) {
    if (!src) return;
    $('lightboxImg').src = src;
    openModal('modalLightbox');
  }

  let studentLockedMode = false;

  function isStudentLockedMode() {
    return studentLockedMode;
  }

  function navigate(viewName) {
    if (studentLockedMode && viewName !== 'student') {
      toast('Đang ở chế độ Thí sinh trực tuyến — không thể chuyển sang phân hệ Giáo viên.', 'warning');
      return;
    }
    if (PTO.Student && PTO.Student.isExamRunning() && viewName !== 'student') {
      toast('Bạn đang trong giờ làm bài thi, hãy nộp bài trước khi rời đi!', 'warning');
      return;
    }
    ['viewHome', 'viewTeacher', 'viewStudent'].forEach((id) => $(id).classList.remove('active'));
    if (viewName === 'teacher') {
      $('viewTeacher').classList.add('active');
      $('btnGoHome').classList.remove('hidden');
      PTO.Teacher.onEnterView();
    } else if (viewName === 'student') {
      $('viewStudent').classList.add('active');
      if (!studentLockedMode) $('btnGoHome').classList.remove('hidden');
      else $('btnGoHome').classList.add('hidden');
    } else {
      $('viewHome').classList.add('active');
      $('btnGoHome').classList.add('hidden');
    }
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  /**
   * Kiểm tra tham số URL ?mode=student&room=XXXXXX:
   * - Tự khóa vào Phân hệ Học sinh
   * - Ẩn nút chuyển sang Phân hệ Giáo viên, Trang chủ & Cấu hình API Key
   */
  function applyUrlLockdownIfNeeded() {
    try {
      const params = new URLSearchParams(window.location.search || '');
      const mode = (params.get('mode') || '').trim().toLowerCase();
      const roomParam = (params.get('room') || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);

      if (mode === 'student') {
        studentLockedMode = true;
        // Ẩn tuyệt đối lối sang Phân hệ Giáo viên & Cấu hình API Key
        ['btnOpenSettings', 'aiBadge', 'btnGoHome', 'btnReturnAfterSubmit'].forEach((id) => {
          const el = $(id);
          if (el) el.classList.add('hidden');
        });
        ['viewHome', 'viewTeacher'].forEach((id) => {
          const el = $(id);
          if (el) el.classList.add('hidden');
        });
        const logo = document.querySelector('.brand-logo');
        if (logo) {
          logo.removeAttribute('onclick');
          logo.style.cursor = 'default';
          logo.title = 'Phòng thi trực tuyến — Chế độ Học sinh';
        }

        if (PTO.Student && PTO.Student.enterLockedStudentMode) {
          PTO.Student.enterLockedStudentMode(roomParam);
        } else if (roomParam) {
          PTO.Student.prefillRoomCode(roomParam);
        }
        navigate('student');
      } else if (roomParam && roomParam.length === 6) {
        PTO.Student.prefillRoomCode(roomParam);
      }
    } catch (err) {
      console.warn('URL param parse warning:', err);
    }
  }

  function openStudentWithCode(code) {
    PTO.Student.prefillRoomCode(code);
    navigate('student');
    toast(`Đã điền sẵn mã phòng [${code}]. Nhập Họ tên, Lớp và bắt đầu thi thử!`, 'info');
  }

  /* ------------------------------------------------------------------------
     SETTINGS MODAL (GEMINI API KEY + STORAGE ADAPTER)
     ------------------------------------------------------------------------ */
  function updateHeaderBadges() {
    $('storageBadge').textContent = PTO.Storage.getLabel();
    const gCfg = PTO.Gemini.loadConfig();
    const aiBadge = $('aiBadge');
    if (gCfg.apiKey) {
      aiBadge.className = 'badge badge-success';
      aiBadge.textContent = `✨ AI: ${gCfg.lastWorkingModel || gCfg.preferredModel || 'Sẵn sàng'}`;
    } else {
      aiBadge.className = 'badge badge-muted';
      aiBadge.textContent = '✨ AI: Chưa có key';
    }
  }

  function openSettingsModal() {
    const gCfg = PTO.Gemini.loadConfig();
    $('cfgGeminiKey').value = gCfg.apiKey || '';
    $('cfgGeminiModel').value = gCfg.preferredModel || '';
    $('geminiTestStatus').textContent = gCfg.lastWorkingModel
      ? `✅ Model hoạt động gần nhất: ${gCfg.lastWorkingModel}`
      : (gCfg.apiKey ? 'Đã lưu key (nhấn Kiểm tra để xác nhận)' : 'Chưa có API Key');

    const sCfg = PTO.Storage.getConfig();
    $('cfgStorageMode').value = sCfg.mode || 'local';
    $('cfgSbUrl').value = sCfg.supabaseUrl || '';
    $('cfgSbKey').value = sCfg.supabaseAnonKey || '';
    $('cfgFbProjectId').value = sCfg.firebaseProjectId || '';
    $('cfgFbApiKey').value = sCfg.firebaseApiKey || '';
    toggleAdapterBoxes();

    openModal('modalSettings');
  }

  function toggleAdapterBoxes() {
    const mode = $('cfgStorageMode').value;
    $('cfgSupabaseBox').classList.toggle('hidden', mode !== 'supabase');
    $('cfgFirebaseBox').classList.toggle('hidden', mode !== 'firebase');
  }

  function initSettingsHandlers() {
    $('btnOpenSettings').addEventListener('click', openSettingsModal);
    $('btnGoHome').addEventListener('click', () => navigate('home'));
    $('cfgStorageMode').addEventListener('change', toggleAdapterBoxes);

    $('btnToggleKeyVis').addEventListener('click', () => {
      const inp = $('cfgGeminiKey');
      inp.type = inp.type === 'password' ? 'text' : 'password';
    });

    $('btnTestGemini').addEventListener('click', async () => {
      const btn = $('btnTestGemini');
      const status = $('geminiTestStatus');
      const key = $('cfgGeminiKey').value.trim();
      const model = $('cfgGeminiModel').value.trim();

      btn.disabled = true;
      status.textContent = '⏳ Đang kiểm tra key & dò model khả dụng...';
      try {
        const res = await PTO.Gemini.testConnection(key, model);
        status.textContent = `✅ Thành công! Model đang dùng: ${res.modelUsed}`;
        updateHeaderBadges();
        if (PTO.Teacher && PTO.Teacher.refreshFixSlotOcrBanner) PTO.Teacher.refreshFixSlotOcrBanner();
        toast('Kết nối Gemini thành công (' + res.modelUsed + ')', 'success');
      } catch (err) {
        status.textContent = '❌ ' + err.message;
        toast(err.message, 'danger');
      } finally {
        btn.disabled = false;
      }
    });

    $('btnTestSupabase').addEventListener('click', async () => {
      const btn = $('btnTestSupabase');
      const status = $('supabaseTestStatus');
      const url = $('cfgSbUrl').value.trim();
      const key = $('cfgSbKey').value.trim();
      btn.disabled = true;
      status.textContent = '⏳ Đang kiểm tra kết nối Supabase v2 (bảng rooms)...';
      try {
        const res = await PTO.Storage.testSupabaseConnection(url, key);
        status.textContent = '✅ ' + res.message;
        toast(res.message, 'success');
      } catch (err) {
        status.textContent = '❌ ' + err.message;
        toast(err.message, 'danger');
      } finally {
        btn.disabled = false;
      }
    });

    $('btnSaveSettings').addEventListener('click', () => {
      const storageMode = $('cfgStorageMode').value;
      const sbKey = $('cfgSbKey').value.trim();
      if (storageMode === 'supabase' && PTO.SupabaseHelper && PTO.SupabaseHelper.isServiceRoleKey(sbKey)) {
        return toast('❌ Không được lưu service_role key trên trình duyệt! Hãy dán SUPABASE_ANON_KEY (public anon key).', 'danger');
      }

      PTO.Gemini.saveConfig({
        apiKey: $('cfgGeminiKey').value.trim(),
        preferredModel: $('cfgGeminiModel').value.trim()
      });

      PTO.Storage.setConfig({
        mode: storageMode,
        supabaseUrl: $('cfgSbUrl').value.trim(),
        supabaseAnonKey: sbKey,
        firebaseProjectId: $('cfgFbProjectId').value.trim(),
        firebaseApiKey: $('cfgFbApiKey').value.trim()
      });

      updateHeaderBadges();
      closeModal('modalSettings');
      if (PTO.Teacher && PTO.Teacher.refreshFixSlotOcrBanner) PTO.Teacher.refreshFixSlotOcrBanner();
      toast('Đã lưu cấu hình Gemini AI & Lưu trữ!', 'success');
    });

    // Global modal close handlers
    document.addEventListener('click', (e) => {
      const closeTarget = e.target.closest('[data-close-modal]');
      if (closeTarget) closeModal(closeTarget.dataset.closeModal);
    });
  }

  /* ------------------------------------------------------------------------
     BOOTSTRAP
     ------------------------------------------------------------------------ */
  document.addEventListener('DOMContentLoaded', () => {
    initSettingsHandlers();
    PTO.Teacher.init();
    PTO.Student.init();
    updateHeaderBadges();
    applyUrlLockdownIfNeeded();
  });

  global.PTO.App = {
    toast,
    openModal,
    closeModal,
    openSettingsModal,
    openLightbox,
    navigate,
    isStudentLockedMode,
    applyUrlLockdownIfNeeded,
    openStudentWithCode,
    getSampleExam: () => SAMPLE_EXAM_VATLI_7991
  };
})(window);
