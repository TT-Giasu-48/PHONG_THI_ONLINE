/* ==========================================================================
   gemini-service.js
   Quản lý Gemini API Key (localStorage) + tự động fallback & tự phát hiện model mới
   Hỗ trợ:
   - Gợi ý chấm Phần IV (Tự luận: văn bản + ảnh chụp bài làm base64)
   - Tóm tắt & phân tích phổ điểm toàn phòng thi
   ========================================================================== */
(function (global) {
  'use strict';

  global.PTO = global.PTO || {};

  const GEMINI_CFG_KEY = 'pto_gemini_config_v1';
  const API_BASE = 'https://generativelanguage.googleapis.com/v1beta';

  // Chuỗi ưu tiên fallback mặc định (tự cập nhật từ API /models khi cần)
  const DEFAULT_MODELS = [
    'gemini-2.5-flash',
    'gemini-2.5-flash-lite',
    'gemini-2.0-flash',
    'gemini-2.0-flash-lite',
    'gemini-1.5-flash'
  ];

  function loadConfig() {
    try {
      const raw = localStorage.getItem(GEMINI_CFG_KEY);
      if (raw) return JSON.parse(raw);
    } catch (_) {}
    return { apiKey: '', preferredModel: '', lastWorkingModel: '', discoveredModels: [] };
  }

  function saveConfig(partial) {
    const next = Object.assign(loadConfig(), partial);
    localStorage.setItem(GEMINI_CFG_KEY, JSON.stringify(next));
    return next;
  }

  /**
   * Tự động truy vấn danh sách model hỗ trợ generateContent từ Google AI API
   * để không bị hỏng khi model cũ bị ngừng hỗ trợ (deprecated).
   */
  async function discoverAvailableModels(apiKey) {
    const url = `${API_BASE}/models?key=${encodeURIComponent(apiKey)}`;
    const res = await fetch(url);
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Không thể truy vấn danh sách model (${res.status}): ${errText.slice(0, 140)}`);
    }
    const data = await res.json();
    const models = (data.models || [])
      .filter((m) => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
      .map((m) => String(m.name || '').replace(/^models\//, ''))
      .filter((name) => name.includes('gemini') && !name.includes('embedding') && !name.includes('tts') && !name.includes('imagen'));

    // Ưu tiên flash mới nhất -> pro -> các bản khác
    models.sort((a, b) => {
      const score = (n) => {
        let s = 0;
        if (n.includes('2.5')) s += 50;
        else if (n.includes('2.0')) s += 30;
        else if (n.includes('1.5')) s += 10;
        if (n.includes('flash') && !n.includes('lite')) s += 20;
        else if (n.includes('flash')) s += 15;
        else if (n.includes('pro')) s += 12;
        if (n.includes('exp') || n.includes('preview')) s -= 5;
        return s;
      };
      return score(b) - score(a);
    });

    if (models.length > 0) {
      saveConfig({ discoveredModels: models.slice(0, 8) });
    }
    return models;
  }

  function buildCandidateList(cfg) {
    const list = [];
    const pushUnique = (m) => {
      const clean = String(m || '').trim().replace(/^models\//, '');
      if (clean && !list.includes(clean)) list.push(clean);
    };
    pushUnique(cfg.preferredModel);
    pushUnique(cfg.lastWorkingModel);
    (cfg.discoveredModels || []).forEach(pushUnique);
    DEFAULT_MODELS.forEach(pushUnique);
    return list;
  }

  /**
   * Gọi generateContent với cơ chế tự động fallback qua các model khả dụng
   */
  async function generateContent(parts, options) {
    const cfg = loadConfig();
    const apiKey = (cfg.apiKey || '').trim();
    if (!apiKey) {
      throw new Error('Chưa nhập Gemini API Key! Hãy nhấn "⚙️ Cấu hình" ở góc trên để dán API Key.');
    }

    let candidates = buildCandidateList(cfg);
    let lastError = null;
    let triedDiscovery = false;

    const timeoutMs = (options && Number(options.timeoutMs)) || 25000;

    const callModel = async (modelName) => {
      const url = `${API_BASE}/models/${encodeURIComponent(modelName)}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const body = {
        contents: [{ role: 'user', parts }],
        generationConfig: Object.assign({ temperature: 0.3 }, (options && options.generationConfig) || {})
      };
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
      let res;
      try {
        res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: controller ? controller.signal : undefined
        });
      } catch (fetchErr) {
        if (fetchErr && fetchErr.name === 'AbortError') {
          const toErr = new Error(`[${modelName}] Quá thời gian chờ (${Math.round(timeoutMs / 1000)}s).`);
          toErr.status = 408;
          throw toErr;
        }
        throw fetchErr;
      } finally {
        if (timer) clearTimeout(timer);
      }
      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        const msg = (errJson.error && errJson.error.message) || `HTTP ${res.status}`;
        const err = new Error(`[${modelName}] ${msg}`);
        err.status = res.status;
        throw err;
      }
      const json = await res.json();
      const text = (((json.candidates || [])[0] || {}).content || {}).parts
        ? json.candidates[0].content.parts.map((p) => p.text || '').join('\n').trim()
        : '';
      if (!text) throw new Error(`[${modelName}] Phản hồi rỗng từ Gemini.`);
      return { text, modelUsed: modelName };
    };

    for (let i = 0; i < candidates.length; i++) {
      const model = candidates[i];
      try {
        const out = await callModel(model);
        saveConfig({ lastWorkingModel: model });
        return out;
      } catch (err) {
        lastError = err;
        // Nếu key sai hoàn toàn (401/403 API key invalid) thì dừng ngay
        if (err.status === 401 || (err.status === 403 && /API key/i.test(err.message))) {
          throw new Error('Gemini API Key không hợp lệ hoặc bị từ chối quyền truy cập: ' + err.message);
        }
        // Tiếp tục fallback nếu model 404/400/429/503
        if (i === candidates.length - 1 && !triedDiscovery) {
          triedDiscovery = true;
          try {
            const fresh = await discoverAvailableModels(apiKey);
            fresh.forEach((m) => { if (!candidates.includes(m)) candidates.push(m); });
          } catch (_) {}
        }
      }
    }

    throw lastError || new Error('Không thể gọi Gemini API. Hãy kiểm tra kết nối mạng và API Key.');
  }

  /**
   * Kiểm tra API Key & cập nhật danh sách model khả dụng mới nhất
   */
  async function testConnection(customKey, customModel) {
    const prev = loadConfig();
    if (customKey !== undefined) {
      saveConfig({ apiKey: customKey.trim(), preferredModel: (customModel || '').trim() });
    }
    const cfg = loadConfig();
    if (!cfg.apiKey) throw new Error('Vui lòng nhập Gemini API Key.');

    try {
      await discoverAvailableModels(cfg.apiKey);
    } catch (e) {
      console.warn('Discovery warning:', e.message);
    }

    const res = await generateContent([{ text: 'Trả lời ngắn gọn 3 từ: Kết nối OK.' }], {
      generationConfig: { maxOutputTokens: 32 }
    });
    return { ok: true, modelUsed: res.modelUsed, reply: res.text, prevKeyExisted: Boolean(prev.apiKey) };
  }

  function stripHtml(html) {
    const d = document.createElement('div');
    d.innerHTML = html || '';
    return (d.textContent || d.innerText || '').trim();
  }

  /**
   * Gợi ý chấm điểm Phần IV (Tự luận) — hỗ trợ đồng thời bài gõ chữ + ảnh chụp bài làm
   */
  async function suggestEssayGrade(question, studentText, studentImages) {
    const maxScore = Number(question.maxScore) || 1.0;
    const prompt = [
      'Bạn là giáo viên Vật lí THPT tại Việt Nam (chấm theo chuẩn Công văn 7991).',
      'Hãy đọc đề bài, hướng dẫn chấm và bài làm của học sinh (gồm cả chữ viết và ảnh bài làm nếu có).',
      'Trả về kết quả CHỈ dưới dạng JSON hợp lệ (không bọc markdown ```json) với cấu trúc:',
      `{"suggestedScore": <số từ 0 đến ${maxScore}, làm tròn đến 0.25>, "feedback": "<nhận xét ngắn gọn bằng tiếng Việt nêu rõ bước đúng, lỗi sai vật lí/toán học, đơn vị và lý do cho điểm>"}`,
      '',
      `ĐỀ BÀI (tối đa ${maxScore} điểm): ${stripHtml(question.text)}`,
      `HƯỚNG DẪN CHẤM: ${question.rubric || 'Chấm theo kiến thức chuẩn SGK Vật lí THPT hiện hành.'}`,
      `BÀI LÀM DẠNG CHỮ CỦA HỌC SINH: ${studentText || '(Không gõ chữ, xem ảnh đính kèm nếu có)'}`
    ].join('\n');

    const parts = [{ text: prompt }];

    // Gửi tối đa 3 ảnh bài làm (data URL -> inline_data)
    (studentImages || []).slice(0, 3).forEach((dataUrl) => {
      const m = String(dataUrl).match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
      if (m) {
        parts.push({ inline_data: { mime_type: m[1], data: m[2] } });
      }
    });

    const res = await generateContent(parts, { generationConfig: { temperature: 0.2 } });
    let parsed = null;
    try {
      const jsonMatch = res.text.match(/\{[\s\S]*\}/);
      parsed = JSON.parse(jsonMatch ? jsonMatch[0] : res.text);
    } catch (_) {
      parsed = { suggestedScore: 0, feedback: res.text };
    }

    const clamped = Math.max(0, Math.min(maxScore, Number(parsed.suggestedScore) || 0));
    return {
      suggestedScore: Math.round(clamped * 100) / 100,
      feedback: String(parsed.feedback || res.text),
      modelUsed: res.modelUsed
    };
  }

  /**
   * Tóm tắt & phân tích phổ điểm toàn phòng thi bằng Gemini
   */
  async function summarizeScoreDistribution(room, stats) {
    const prompt = [
      'Bạn là chuyên gia khảo thí môn Vật lí THPT (Trường THPT Phạm Văn Đồng, chuẩn CV 7991).',
      'Hãy viết một bản tóm tắt ngắn gọn (khoảng 180–250 từ, chia gạch đầu dòng rõ ràng bằng tiếng Việt) về kết quả kiểm tra sau:',
      `- Tên kỳ thi: ${room.title}`,
      `- Số bài đã nộp: ${stats.count}`,
      `- Điểm trung bình: ${stats.avg} | Cao nhất: ${stats.max} | Thấp nhất: ${stats.min}`,
      `- Tỉ lệ đạt >= 5.0: ${stats.passRate}% | Tỉ lệ Khá-Giỏi >= 8.0: ${stats.goodRate}%`,
      `- Điểm TB từng phần: Phần I = ${stats.avgP1}, Phần II = ${stats.avgP2}, Phần III = ${stats.avgP3}, Phần IV = ${stats.avgP4}`,
      `- Phổ điểm 10 mức (0-1 đến 9-10): ${stats.buckets.join(', ')}`,
      `- Các câu sai nhiều nhất: ${stats.hardestQuestions.map((h) => `${h.label} (${h.rate}% sai)`).join('; ') || 'Chưa có'}`,
      'Yêu cầu: 1) Đánh giá chung mức độ nắm kiến thức; 2) Nhận xét chênh lệch giữa 4 phần (I, II, III, IV); 3) Đề xuất 2-3 trọng tâm ôn tập cụ thể cho tiết sửa bài.'
    ].join('\n');

    return generateContent([{ text: prompt }], { generationConfig: { temperature: 0.4 } });
  }

  /**
   * Chuẩn hóa phản hồi JSON của Gemini OCR về dạng thống nhất:
   * - slotMap: { "wmf-1": "$...$", "wmf-2": "$...$" }
   * - formulas: [{ slotId, latex }]
   * - fullText: "..."
   */
  function parseOcrJsonResponse(rawText, slotHints) {
    const slotMap = {};
    const formulas = [];
    let fullText = '';

    let parsed = null;
    try {
      const jsonMatch = String(rawText || '').match(/\{[\s\S]*\}/);
      parsed = JSON.parse(jsonMatch ? jsonMatch[0] : rawText);
    } catch (_) {
      parsed = null;
    }

    const hintIds = Array.isArray(slotHints) ? slotHints.map((s) => s.slotId).filter(Boolean) : [];

    if (parsed && typeof parsed === 'object') {
      fullText = typeof parsed.fullText === 'string' ? parsed.fullText : '';

      // 1. Dạng trực tiếp {"wmf-1": "$...$", "wmf-2": "$...$"} hoặc {"slots": {"wmf-1": "$...$"}}
      const candidateObj = (parsed.slots && typeof parsed.slots === 'object' && !Array.isArray(parsed.slots))
        ? parsed.slots
        : parsed;

      Object.keys(candidateObj).forEach((k) => {
        if (k === 'fullText' || k === 'formulas' || k === 'slots') return;
        const v = candidateObj[k];
        if (typeof v === 'string' && v.trim()) {
          slotMap[k] = v.trim();
        }
      });

      // 2. Dạng mảng formulas: [{ slotId, latex }]
      if (Array.isArray(parsed.formulas)) {
        parsed.formulas.forEach((item, idx) => {
          const latex = typeof item === 'string' ? item.trim() : String((item && item.latex) || '').trim();
          if (!latex) return;
          const sid = (item && item.slotId && String(item.slotId).trim()) || hintIds[idx] || '';
          if (sid && !slotMap[sid]) slotMap[sid] = latex;
          formulas.push({ slotId: sid, latex });
        });
      }
    }

    // Đồng bộ lại danh sách formulas từ slotMap theo đúng thứ tự slotHints
    if (Object.keys(slotMap).length > 0 && formulas.length === 0) {
      const orderedKeys = hintIds.filter((id) => slotMap[id]);
      Object.keys(slotMap).forEach((k) => { if (!orderedKeys.includes(k)) orderedKeys.push(k); });
      orderedKeys.forEach((k) => formulas.push({ slotId: k, latex: slotMap[k] }));
    }

    if (!fullText) {
      fullText = Object.keys(slotMap).length
        ? JSON.stringify(slotMap, null, 2)
        : String(rawText || '');
    }

    return { slotMap, formulas, fullText };
  }

  /**
   * OCR / Dịch công thức Toán-Lý từ ảnh chụp câu hỏi (CHỈ nhận PNG/JPG/WebP, KHÔNG gửi .wmf/.emf thô)
   * Trả về JSON map chuẩn {"wmf-1": "$...$", "wmf-2": "$...$"} kèm modelUsed (tự động fallback model)
   */
  async function ocrQuestionFormulas(imageDataUrl, slotHints) {
    const m = String(imageDataUrl || '').match(/^data:(image\/(?:png|jpeg|jpg|webp));base64,(.+)$/i);
    if (!m) {
      throw new Error('Chỉ hỗ trợ ảnh chụp định dạng PNG, JPG hoặc WebP (không gửi file .wmf/.emf thô).');
    }
    const mimeType = m[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : m[1].toLowerCase();
    const base64Data = m[2];
    const hasSlots = Array.isArray(slotHints) && slotHints.length > 0;
    const exampleObj = hasSlots
      ? '{' + slotHints.map((s) => `"${s.slotId}": "$...$"`).join(', ') + '}'
      : '{"formulas": [{"slotId": "wmf-1", "latex": "$...$"}], "fullText": "..."}';

    const prompt = hasSlots
      ? [
          'Bạn là chuyên gia OCR đề thi Vật lí THPT Việt Nam chuẩn Công văn 7991.',
          'Hãy đọc ảnh chụp câu hỏi bên dưới và dịch CHÍNH XÁC từng công thức Toán/Vật lí tương ứng với các slot sau theo đúng thứ tự xuất hiện:',
          slotHints.map((s, i) => `${i + 1}. ${s.slotId} (vị trí: ${s.location})`).join('\n'),
          'Mỗi công thức bọc bằng $...$ (LaTeX chuẩn cho MathJax v3).',
          `CHỈ trả về 1 đối tượng JSON hợp lệ (không bọc \`\`\`json, không giải thích thêm) đúng dạng: ${exampleObj}`
        ].join('\n')
      : [
          'Bạn là chuyên gia OCR đề thi Vật lí THPT Việt Nam chuẩn Công văn 7991.',
          'Hãy đọc ảnh chụp câu hỏi bên dưới và trích xuất toàn bộ nội dung cùng các công thức Toán/Vật lí sang mã LaTeX ($...$).',
          `CHỈ trả về JSON hợp lệ dạng: ${exampleObj}`
        ].join('\n');

    const res = await generateContent([
      { text: prompt },
      { inline_data: { mime_type: mimeType, data: base64Data } }
    ], { generationConfig: { temperature: 0.1 } });

    const normalized = parseOcrJsonResponse(res.text, slotHints);
    return Object.assign(normalized, { modelUsed: res.modelUsed });
  }

  /**
   * Điền LaTeX còn thiếu theo từng lô nhỏ (batch) có retry + timeout CHỈ cho các slot [wmf-k] trống
   * sau khi đã chạy khôi phục XML và khớp chéo file.
   * TUYỆT ĐỐI không tự bịa đáp án Đ/S hay TLN; nếu không đủ ngữ cảnh trả về chuỗi rỗng "".
   */
  async function fillMissingLatexSlotsBatch(slotContexts, options) {
    const opts = Object.assign({
      batchSize: 6,
      maxRetries: 2,
      timeoutMs: 22000,
      onProgress: null
    }, options || {});

    const items = Array.isArray(slotContexts) ? slotContexts.filter((x) => x && x.slotId) : [];
    const filledMap = {};
    const skippedSlots = [];
    let modelUsed = '';

    if (items.length === 0) {
      return { filledMap, filledCount: 0, skippedSlots, modelUsed };
    }

    const totalBatches = Math.ceil(items.length / opts.batchSize);

    for (let b = 0; b < totalBatches; b++) {
      const batch = items.slice(b * opts.batchSize, (b + 1) * opts.batchSize);
      if (typeof opts.onProgress === 'function') {
        opts.onProgress({ batchIndex: b + 1, totalBatches, doneSlots: Object.keys(filledMap).length, totalSlots: items.length });
      }

      const exampleJson = '{' + batch.map((it) => `"${it.slotId}": "$...$"`).join(', ') + '}';
      const prompt = [
        'Bạn là chuyên gia biên tập đề thi Vật lí THPT Việt Nam (chuẩn CV 7991).',
        'Nhiệm vụ: CHỈ khôi phục công thức/ký hiệu Toán-Lý dạng LaTeX ($...$) cho các vị trí slot bị thiếu [wmf-k] dựa trên ngữ cảnh câu hỏi dưới đây.',
        'QUY TẮC BẮT BUỘC:',
        '1. CHỈ trả về công thức LaTeX cho các slot [wmf-k]. TUYỆT ĐỐI KHÔNG tự bịa đáp án đúng (A/B/C/D, Đ/S hay đáp số trả lời ngắn).',
        '2. Nếu một slot thiếu ngữ cảnh không thể xác định chắc chắn (VD: số liệu riêng không có trong câu), hãy trả về chuỗi rỗng "" cho slot đó, KHÔNG đoán bừa.',
        '3. Mỗi công thức hợp lệ phải bọc bằng $...$ chuẩn MathJax v3 (VD: "$27^\\circ\\text{C}$", "$\\frac{1}{2}$", "$pV = nRT$").',
        `4. CHỈ trả về 1 đối tượng JSON hợp lệ (không bọc markdown \`\`\`json) đúng dạng: ${exampleJson}`,
        '',
        'DANH SÁCH SLOT CẦN ĐIỀN:',
        batch.map((it, idx) =>
          `${idx + 1}. slotId="${it.slotId}" | Câu: ${it.questionLabel} | Vị trí: ${it.location}\n   Ngữ cảnh: ${it.contextText}`
        ).join('\n')
      ].join('\n');

      let batchDone = false;
      let lastErr = null;
      for (let attempt = 0; attempt <= opts.maxRetries && !batchDone; attempt++) {
        try {
          const res = await generateContent([{ text: prompt }], {
            timeoutMs: opts.timeoutMs,
            generationConfig: { temperature: 0.1 }
          });
          modelUsed = res.modelUsed || modelUsed;
          const parsed = parseOcrJsonResponse(res.text, batch);
          batch.forEach((it) => {
            const val = String((parsed.slotMap && parsed.slotMap[it.slotId]) || '').trim();
            if (val && val !== '""' && val !== "''" && !/^(?:unknown|n\/a|\?)$/i.test(val)) {
              filledMap[it.slotId] = val;
            } else {
              skippedSlots.push(it.slotId);
            }
          });
          batchDone = true;
        } catch (err) {
          lastErr = err;
          // Dừng ngay nếu lỗi key không hợp lệ
          if (/API Key không hợp lệ|Chưa nhập Gemini API Key/i.test(err.message)) {
            throw err;
          }
          if (attempt < opts.maxRetries) {
            await new Promise((r) => setTimeout(r, 700 * (attempt + 1)));
          }
        }
      }

      if (!batchDone && lastErr) {
        batch.forEach((it) => skippedSlots.push(it.slotId));
        console.warn(`Batch ${b + 1}/${totalBatches} AI LaTeX fill skipped:`, lastErr.message);
      }
    }

    return {
      filledMap,
      filledCount: Object.keys(filledMap).length,
      skippedSlots,
      modelUsed
    };
  }

  global.PTO.Gemini = {
    loadConfig,
    saveConfig,
    hasApiKey() { return Boolean((loadConfig().apiKey || '').trim()); },
    testConnection,
    suggestEssayGrade,
    summarizeScoreDistribution,
    parseOcrJsonResponse,
    ocrQuestionFormulas,
    fillMissingLatexSlotsBatch
  };
})(window);
