/* ==========================================================================
   docx-parser.js
   Nạp & phân tích đề thi cục bộ chuẩn CV 7991 (4 phần):
   1. Dùng mammoth.js + JSZip giải nén .docx, trích xuất ảnh/đồ thị PNG/JPG sang Base64 Data URL
      qua convertImage, tự động căn giữa & co giãn responsive (max-width: 100%).
   2. Kiểm tra image.contentType & word/media/: phát hiện .wmf / .emf (MathType cũ),
      tạo danh sách cảnh báo chi tiết để giáo viên chuyển sang LaTeX hoặc PNG.
   3. Tiền xử lý Word Equation OMML (<m:oMath>) -> LaTeX ($...$ / $$...$$) cho MathJax v3.
   4. Nén/tối ưu kích thước ảnh bằng HTML5 Canvas trước khi lưu localStorage (tránh vượt 5MB).
   5. Kiểm tra nhanh số câu, số ảnh trích xuất, câu thiếu ảnh & dung lượng lưu trữ.
   ========================================================================== */
(function (global) {
  'use strict';

  global.PTO = global.PTO || {};

  const W_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
  const LOCALSTORAGE_LIMIT_BYTES = 5 * 1024 * 1024; // 5 MB

  /* ------------------------------------------------------------------------
     TIỆN ÍCH TỐI ƯU ẢNH BẰNG CANVAS & ƯỚC LƯỢNG DUNG LƯỢNG LOCALSTORAGE
     ------------------------------------------------------------------------ */
  function estimateDataUrlBytes(dataUrl) {
    if (!dataUrl || typeof dataUrl !== 'string') return 0;
    const commaIdx = dataUrl.indexOf(',');
    if (commaIdx === -1) return dataUrl.length;
    const b64 = dataUrl.slice(commaIdx + 1);
    return Math.ceil((b64.length * 3) / 4);
  }

  function decodeBase64ToBytes(b64, maxBytes) {
    const clean = String(b64 || '').replace(/\s+/g, '');
    if (!clean) return new Uint8Array(0);
    const sliceLen = maxBytes ? Math.min(clean.length, Math.ceil((maxBytes * 4) / 3) + 8) : clean.length;
    const part = clean.slice(0, sliceLen - (sliceLen % 4 || 0) || sliceLen);
    try {
      if (typeof Buffer !== 'undefined' && typeof Buffer.from === 'function') {
        const buf = Buffer.from(part, 'base64');
        return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
      }
      if (typeof atob === 'function') {
        const bin = atob(part);
        const out = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
        return out;
      }
    } catch (_) {}
    return new Uint8Array(0);
  }

  /**
   * Đọc kích thước (width x height) trực tiếp từ header nhị phân PNG/JPEG/GIF/WebP/SVG
   * (chạy chuẩn trên cả trình duyệt lẫn Node.js mà không làm mờ hay nén lại ảnh gốc).
   */
  function extractImageDimensionsFromBase64(base64OrDataUrl, contentType) {
    let ct = String(contentType || '').toLowerCase();
    let b64 = String(base64OrDataUrl || '');
    if (b64.startsWith('data:')) {
      const m = b64.match(/^data:([^;]+);base64,(.*)$/i);
      if (m) {
        ct = m[1].toLowerCase();
        b64 = m[2];
      }
    }
    if (!b64) return { width: 0, height: 0 };

    // SVG: đọc width/height hoặc viewBox
    if (ct.includes('svg')) {
      try {
        const bytes = decodeBase64ToBytes(b64, 4096);
        const txt = Array.from(bytes).map((c) => String.fromCharCode(c)).join('');
        const wm = txt.match(/\bwidth=["']([\d.]+)/i);
        const hm = txt.match(/\bheight=["']([\d.]+)/i);
        if (wm && hm) return { width: Math.round(parseFloat(wm[1])), height: Math.round(parseFloat(hm[1])) };
        const vb = txt.match(/\bviewBox=["'][\d.\-]+\s+[\d.\-]+\s+([\d.]+)\s+([\d.]+)/i);
        if (vb) return { width: Math.round(parseFloat(vb[1])), height: Math.round(parseFloat(vb[2])) };
      } catch (_) {}
      return { width: 0, height: 0 };
    }

    const bytes = decodeBase64ToBytes(b64, 65536);
    if (bytes.length < 10) return { width: 0, height: 0 };

    // PNG signature: 89 50 4E 47 0D 0A 1A 0A -> IHDR width at [16..19], height at [20..23]
    if (bytes.length >= 24 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47) {
      const width = ((bytes[16] << 24) | (bytes[17] << 16) | (bytes[18] << 8) | bytes[19]) >>> 0;
      const height = ((bytes[20] << 24) | (bytes[21] << 16) | (bytes[22] << 8) | bytes[23]) >>> 0;
      return { width, height };
    }

    // GIF signature: GIF87a / GIF89a
    if (bytes.length >= 10 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
      const width = bytes[6] | (bytes[7] << 8);
      const height = bytes[8] | (bytes[9] << 8);
      return { width, height };
    }

    // JPEG signature: FF D8 -> quét SOF0 (C0), SOF1 (C1), SOF2 (C2)
    if (bytes[0] === 0xFF && bytes[1] === 0xD8) {
      let i = 2;
      while (i + 9 < bytes.length) {
        if (bytes[i] !== 0xFF) { i++; continue; }
        const marker = bytes[i + 1];
        if (marker === 0xD8 || marker === 0xD9 || (marker >= 0xD0 && marker <= 0xD7)) { i += 2; continue; }
        if (i + 3 >= bytes.length) break;
        const segLen = (bytes[i + 2] << 8) | bytes[i + 3];
        if (marker === 0xC0 || marker === 0xC1 || marker === 0xC2) {
          const height = (bytes[i + 5] << 8) | bytes[i + 6];
          const width = (bytes[i + 7] << 8) | bytes[i + 8];
          return { width, height };
        }
        if (segLen < 2) break;
        i += 2 + segLen;
      }
    }

    return { width: 0, height: 0 };
  }

  function formatBytes(bytes) {
    const b = Number(bytes) || 0;
    if (b < 1024) return b + ' B';
    if (b < 1024 * 1024) return (b / 1024).toFixed(1) + ' KB';
    return (b / (1024 * 1024)).toFixed(2) + ' MB';
  }

  function isUnsupportedMetafileType(contentType, fileName) {
    const ct = String(contentType || '').toLowerCase();
    const fn = String(fileName || '').toLowerCase();
    return (
      ct.includes('wmf') ||
      ct.includes('emf') ||
      ct.includes('metafile') ||
      fn.endsWith('.wmf') ||
      fn.endsWith('.emf')
    );
  }

  /**
   * Nhận diện ảnh đồ thị / hình vẽ thật trong word/media/image*.(png|jpg|jpeg|svg|webp|gif),
   * tách biệt hoàn toàn với công thức/ký hiệu nội tuyến (.wmf/.emf/OMML/m:t).
   */
  function isRealFigureMediaFile(fileName, contentType) {
    if (isUnsupportedMetafileType(contentType, fileName)) return false;
    const ct = String(contentType || '').toLowerCase();
    const fn = String(fileName || '').toLowerCase();
    if (/\.(png|jpe?g|svg|webp|gif)$/i.test(fn)) return true;
    if (/^image\/(png|jpe?g|svg\+xml|webp|gif)$/i.test(ct)) return true;
    return false;
  }

  /**
   * Nhận diện chuỗi alt/descr/title gắn trên đối tượng công thức Word có chứa công thức/ký hiệu nội tuyến hợp lệ
   * (LaTeX, nhiệt độ °C/°F, phân số, đơn vị vật lí, ký hiệu toán học) để tự động chuẩn hóa sang LaTeX.
   */
  function extractInlineFormulaLatexFromAttr(rawText) {
    const s = String(rawText || '').replace(/\u00A0/g, ' ').trim();
    if (!s || s.length > 260) return '';
    // Bỏ qua mô tả ảnh chung chung (VD: "Picture 1", "Hình 1", "image1.wmf", "Chart")
    if (/^(?:picture|image|img|hình|đồ thị|chart|object|oleobject|equation)\s*\d*(?:\.[a-z0-9]+)?$/i.test(s)) {
      return '';
    }
    // Nếu đã có delimiter LaTeX hoặc lệnh LaTeX
    if (/\$\$[\s\S]+?\$\$|\$[^$\r\n]+?\$|\\(?:frac|sqrt|text|circ|cdot|times|pm|pi|omega|Omega|Delta|alpha|beta|gamma|lambda|mu|varphi|vec|overline)\b/.test(s)) {
      return (global.PTO && global.PTO.SlotOverrides) ? global.PTO.SlotOverrides.normalizeLatexInput(s) : (s.startsWith('$') ? s : `$${s}$`);
    }
    // Nếu chứa ký hiệu nhiệt độ, phân số, mũ/chỉ số hoặc toán tử Vật lí ngắn gọn
    if (/[°℃℉½¼¾²³±×·≤≥≠≈∞→↔ΔΩΦπωαβγλμφρσθ]|[A-Za-z0-9]\s*[\/=^_]\s*[A-Za-z0-9]/.test(s)) {
      const converted = ommlTextToLatex(s).replace(/\s+/g, ' ').trim();
      return converted ? `$${converted}$` : '';
    }
    return '';
  }

  function getMetafileFormatLabel(contentType, fileName) {
    const combined = (String(contentType || '') + ' ' + String(fileName || '')).toLowerCase();
    if (combined.includes('emf')) return 'EMF';
    if (combined.includes('wmf')) return 'WMF';
    return 'WMF/EMF';
  }

  /**
   * Bảo toàn & tối ưu ảnh Data URL trước khi lưu localStorage:
   * - Mặc định GIỮ NGUYÊN ảnh gốc sắc nét (PNG/JPEG/SVG) cho đồ thị/hình vẽ Vật lí để không làm mờ nét vẽ!
   * - Chỉ resize/nén bằng Canvas khi ảnh thực sự quá lớn (> maxBytesToCompress, mặc định 450KB hoặc > 1800px),
   *   hoặc khi forceCompress = true (VD: toàn bộ đề sắp vượt ngưỡng 4.2MB của localStorage).
   */
  function optimizeImageDataUrl(dataUrl, options) {
    const opts = Object.assign({
      maxWidth: 1800,
      maxHeight: 1800,
      quality: 0.9,
      minBytesToCompress: 450 * 1024,
      preserveOriginal: true,
      forceCompress: false
    }, options || {});

    const originalBytes = estimateDataUrlBytes(dataUrl);
    const headerDims = extractImageDimensionsFromBase64(dataUrl);
    if (!dataUrl || typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) {
      return Promise.resolve({ dataUrl, originalBytes, optimizedBytes: originalBytes, compressed: false, preservedOriginal: true, width: headerDims.width, height: headerDims.height });
    }
    // Luôn giữ nguyên SVG vì vector sắc nét & gọn nhẹ
    if (/^data:image\/svg\+xml/i.test(dataUrl)) {
      return Promise.resolve({ dataUrl, originalBytes, optimizedBytes: originalBytes, compressed: false, preservedOriginal: true, width: headerDims.width, height: headerDims.height });
    }
    // Nếu preserveOriginal bật và ảnh nằm trong ngưỡng an toàn (<= 450KB và <= 1800px) -> GIỮ NGUYÊN ảnh gốc!
    const withinDimBudget = (!headerDims.width && !headerDims.height) || (headerDims.width <= opts.maxWidth && headerDims.height <= opts.maxHeight);
    if (opts.preserveOriginal && !opts.forceCompress && originalBytes <= opts.minBytesToCompress && withinDimBudget) {
      return Promise.resolve({
        dataUrl,
        originalBytes,
        optimizedBytes: originalBytes,
        compressed: false,
        preservedOriginal: true,
        width: headerDims.width,
        height: headerDims.height
      });
    }
    // Nếu chạy ngoài môi trường DOM/Canvas (VD: unit test Node)
    if (typeof document === 'undefined' || typeof Image === 'undefined') {
      return Promise.resolve({ dataUrl, originalBytes, optimizedBytes: originalBytes, compressed: false, preservedOriginal: true, width: headerDims.width, height: headerDims.height });
    }

    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        try {
          let w = img.naturalWidth || img.width || headerDims.width;
          let h = img.naturalHeight || img.height || headerDims.height;
          if (!w || !h) {
            return resolve({ dataUrl, originalBytes, optimizedBytes: originalBytes, compressed: false, preservedOriginal: true, width: w, height: h });
          }

          const needsResize = w > opts.maxWidth || h > opts.maxHeight;
          if (!needsResize && !opts.forceCompress && originalBytes <= opts.minBytesToCompress) {
            return resolve({ dataUrl, originalBytes, optimizedBytes: originalBytes, compressed: false, preservedOriginal: true, width: w, height: h });
          }

          if (needsResize) {
            const ratio = Math.min(opts.maxWidth / w, opts.maxHeight / h);
            w = Math.max(1, Math.round(w * ratio));
            h = Math.max(1, Math.round(h * ratio));
          }

          const canvas = document.createElement('canvas');
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext('2d');
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, w, h);
          ctx.imageSmoothingEnabled = true;
          ctx.imageSmoothingQuality = 'high';
          ctx.drawImage(img, 0, 0, w, h);

          // Với PNG đồ thị, ưu tiên thử PNG sau resize trước để giữ nét vẽ sắc, sau đó mới xét WebP/JPEG nếu vẫn nặng
          const isPng = /^data:image\/png/i.test(dataUrl);
          const candidates = [];
          if (isPng && needsResize) {
            try { candidates.push(canvas.toDataURL('image/png')); } catch (_) {}
          }
          try {
            const webp = canvas.toDataURL('image/webp', opts.quality);
            if (webp.startsWith('data:image/webp')) candidates.push(webp);
          } catch (_) {}
          candidates.push(canvas.toDataURL('image/jpeg', opts.quality));

          let bestUrl = dataUrl;
          let bestBytes = originalBytes;
          candidates.forEach((cand) => {
            const b = estimateDataUrlBytes(cand);
            if (b > 0 && b < bestBytes) {
              bestBytes = b;
              bestUrl = cand;
            }
          });

          resolve({
            dataUrl: bestUrl,
            originalBytes,
            optimizedBytes: bestBytes,
            compressed: bestUrl !== dataUrl,
            preservedOriginal: bestUrl === dataUrl,
            width: w,
            height: h
          });
        } catch (err) {
          console.warn('Canvas optimize skipped:', err);
          resolve({ dataUrl, originalBytes, optimizedBytes: originalBytes, compressed: false, preservedOriginal: true, width: headerDims.width, height: headerDims.height });
        }
      };
      img.onerror = () => {
        resolve({ dataUrl, originalBytes, optimizedBytes: originalBytes, compressed: false, preservedOriginal: true, width: headerDims.width, height: headerDims.height, error: 'Không giải mã được ảnh' });
      };
      img.src = dataUrl;
    });
  }

  /**
   * Quét và nén toàn bộ ảnh Data URL nằm trong đối tượng exam trước khi lưu localStorage
   */
  async function optimizeExamImages(exam, options) {
    if (!exam || !exam.parts) return { exam, originalBytes: 0, optimizedBytes: 0, count: 0 };
    let totalOrig = 0;
    let totalOpt = 0;
    let count = 0;

    const processHtml = async (html) => {
      if (!html || !html.includes('data:image/')) return html;
      const regex = /(<img\b[^>]*\bsrc=["'])(data:image\/[^"']+)(["'][^>]*>)/gi;
      const matches = [];
      let m;
      while ((m = regex.exec(html)) !== null) {
        matches.push({ full: m[0], prefix: m[1], src: m[2], suffix: m[3], index: m.index });
      }
      if (!matches.length) return html;

      let out = '';
      let cursor = 0;
      for (let i = 0; i < matches.length; i++) {
        const item = matches[i];
        out += html.slice(cursor, item.index);
        const res = await optimizeImageDataUrl(item.src, options);
        totalOrig += res.originalBytes;
        totalOpt += res.optimizedBytes;
        count++;
        out += item.prefix + res.dataUrl + item.suffix;
        cursor = item.index + item.full.length;
      }
      out += html.slice(cursor);
      return out;
    };

    const p = exam.parts;
    for (let i = 0; i < (p.part1 || []).length; i++) {
      p.part1[i].text = await processHtml(p.part1[i].text);
      for (let j = 0; j < (p.part1[i].options || []).length; j++) {
        p.part1[i].options[j].text = await processHtml(p.part1[i].options[j].text);
      }
    }
    for (let i = 0; i < (p.part2 || []).length; i++) {
      p.part2[i].text = await processHtml(p.part2[i].text);
      for (let j = 0; j < (p.part2[i].statements || []).length; j++) {
        p.part2[i].statements[j].text = await processHtml(p.part2[i].statements[j].text);
      }
    }
    for (let i = 0; i < (p.part3 || []).length; i++) {
      p.part3[i].text = await processHtml(p.part3[i].text);
    }
    for (let i = 0; i < (p.part4 || []).length; i++) {
      p.part4[i].text = await processHtml(p.part4[i].text);
    }

    return { exam, originalBytes: totalOrig, optimizedBytes: totalOpt, count };
  }

  function estimateExamStorageBytes(exam) {
    if (!exam) return 0;
    try {
      const json = JSON.stringify(exam);
      // UTF-16 trong localStorage thực tế gần 1-2 byte/ký tự; dùng Blob UTF-8 để hiển thị chuẩn
      if (typeof Blob !== 'undefined') return new Blob([json]).size;
      return json.length;
    } catch (_) {
      return 0;
    }
  }

  /* ------------------------------------------------------------------------
     BỘ CHUYỂN ĐỔI CÔNG THỨC WORD OMML (<m:oMath>) & KÝ HIỆU XML (<w:sym>) SANG LATEX
     + GIẢI NÉN KIỂM KÊ ẢNH THEO ĐÚNG THỨ TỰ NEO TRONG word/document.xml BẰNG JSZIP
     ------------------------------------------------------------------------ */
  const WORD_SYMBOL_FONT_MAP = {
    'F02B': '+', 'F02D': '-', 'F03D': '=', 'F0A3': '\\le ', 'F0B3': '\\ge ', 'F0B9': '\\ne ',
    'F0BB': '\\approx ', 'F0B1': '\\pm ', 'F0B4': '\\times ', 'F0D7': '\\times ', 'F0B7': '\\cdot ',
    'F0B8': '\\div ', 'F0B0': '^\\circ', 'F0A5': '\\infty ', 'F0AE': '\\to ', 'F0AB': '\\leftrightarrow ',
    'F0DC': '\\Leftarrow ', 'F0DE': '\\Rightarrow ', 'F0DB': '\\Leftrightarrow ',
    'F044': '\\Delta ', 'F057': '\\Omega ', 'F046': '\\Phi ', 'F053': '\\Sigma ', 'F050': '\\Pi ',
    'F061': '\\alpha ', 'F062': '\\beta ', 'F067': '\\gamma ', 'F064': '\\delta ', 'F065': '\\varepsilon ',
    'F068': '\\eta ', 'F071': '\\theta ', 'F06C': '\\lambda ', 'F06D': '\\mu ', 'F070': '\\pi ',
    'F072': '\\rho ', 'F073': '\\sigma ', 'F074': '\\tau ', 'F066': '\\varphi ', 'F077': '\\omega ', 'F06E': '\\nu ',
    // Wingdings / MT Extra mũi tên & ký hiệu phổ biến
    'F0E0': '\\to ', 'F0E8': '\\to ', 'F022': '\\forall ', 'F024': '\\exists '
  };

  function ommlTextToLatex(rawText) {
    return String(rawText || '')
      .replace(/−/g, '-')
      .replace(/℃/g, '^\\circ\\text{C}')
      .replace(/℉/g, '^\\circ\\text{F}')
      .replace(/°\s*C\b/g, '^\\circ\\text{C}')
      .replace(/°\s*F\b/g, '^\\circ\\text{F}')
      .replace(/°/g, '^\\circ ')
      .replace(/½/g, '\\frac{1}{2}')
      .replace(/¼/g, '\\frac{1}{4}')
      .replace(/¾/g, '\\frac{3}{4}')
      .replace(/⁻¹/g, '^{-1}')
      .replace(/⁻²/g, '^{-2}')
      .replace(/⁻³/g, '^{-3}')
      .replace(/²/g, '^2')
      .replace(/³/g, '^3')
      .replace(/×/g, '\\times ')
      .replace(/·/g, '\\cdot ')
      .replace(/±/g, '\\pm ')
      .replace(/≤/g, '\\le ')
      .replace(/≥/g, '\\ge ')
      .replace(/≠/g, '\\ne ')
      .replace(/≈/g, '\\approx ')
      .replace(/∞/g, '\\infty ')
      .replace(/→/g, '\\to ')
      .replace(/↔/g, '\\leftrightarrow ')
      .replace(/Δ/g, '\\Delta ')
      .replace(/Ω/g, '\\Omega ')
      .replace(/Φ/g, '\\Phi ')
      .replace(/π/g, '\\pi ')
      .replace(/ω/g, '\\omega ')
      .replace(/α/g, '\\alpha ')
      .replace(/β/g, '\\beta ')
      .replace(/γ/g, '\\gamma ')
      .replace(/λ/g, '\\lambda ')
      .replace(/μ/g, '\\mu ')
      .replace(/φ/g, '\\varphi ')
      .replace(/ρ/g, '\\rho ')
      .replace(/σ/g, '\\sigma ')
      .replace(/τ/g, '\\tau ')
      .replace(/θ/g, '\\theta ')
      .replace(/ε/g, '\\varepsilon ')
      .replace(/η/g, '\\eta ');
  }

  function ommlNodeToLatex(node) {
    if (!node) return '';
    if (node.nodeType === 3) return node.nodeValue || '';
    if (node.nodeType !== 1) return '';

    const local = node.localName || node.nodeName.split(':').pop();
    const children = Array.from(node.childNodes || []);
    const joinChildren = (el) => Array.from((el || node).childNodes || []).map(ommlNodeToLatex).join('');
    const findChild = (name) => children.find((c) => c.nodeType === 1 && (c.localName || c.nodeName.split(':').pop()) === name);
    const getAttrVal = (el) => (el ? (el.getAttribute('m:val') || el.getAttribute('val') || '') : '');

    switch (local) {
      case 't':
        return ommlTextToLatex(node.textContent || '');
      case 'f': {
        const num = joinChildren(findChild('num')).trim();
        const den = joinChildren(findChild('den')).trim();
        return `\\frac{${num}}{${den}}`;
      }
      case 'sSup': {
        const e = joinChildren(findChild('e')).trim();
        const sup = joinChildren(findChild('sup')).trim();
        return `{${e}}^{${sup}}`;
      }
      case 'sSub': {
        const e = joinChildren(findChild('e')).trim();
        const sub = joinChildren(findChild('sub')).trim();
        return `{${e}}_{${sub}}`;
      }
      case 'sSubSup': {
        const e = joinChildren(findChild('e')).trim();
        const sub = joinChildren(findChild('sub')).trim();
        const sup = joinChildren(findChild('sup')).trim();
        return `{${e}}_{${sub}}^{${sup}}`;
      }
      case 'sPre': {
        // Đồng vị hạt nhân: _{Z}^{A}X
        const sub = joinChildren(findChild('sub')).trim();
        const sup = joinChildren(findChild('sup')).trim();
        const e = joinChildren(findChild('e')).trim();
        return `{}_{${sub}}^{${sup}}${e}`;
      }
      case 'rad': {
        const deg = joinChildren(findChild('deg')).trim();
        const e = joinChildren(findChild('e')).trim();
        return deg ? `\\sqrt[${deg}]{${e}}` : `\\sqrt{${e}}`;
      }
      case 'd': {
        const dPr = findChild('dPr');
        let beg = '(';
        let end = ')';
        if (dPr) {
          const begEl = Array.from(dPr.childNodes).find((c) => (c.localName || '') === 'begChr');
          const endEl = Array.from(dPr.childNodes).find((c) => (c.localName || '') === 'endChr');
          if (begEl && getAttrVal(begEl)) beg = getAttrVal(begEl);
          if (endEl && getAttrVal(endEl)) end = getAttrVal(endEl);
        }
        const safeBeg = beg === '{' ? '\\{' : (beg === '' ? '.' : beg);
        const safeEnd = end === '}' ? '\\}' : (end === '' ? '.' : end);
        const inner = children
          .filter((c) => c.nodeType === 1 && (c.localName || '') === 'e')
          .map(joinChildren)
          .join(', ');
        return `\\left${safeBeg}${inner}\\right${safeEnd}`;
      }
      case 'nary': {
        const pr = findChild('naryPr');
        let chr = '\\sum';
        if (pr) {
          const chrEl = Array.from(pr.childNodes).find((c) => (c.localName || '') === 'chr');
          const v = getAttrVal(chrEl);
          if (v === '∫') chr = '\\int';
          else if (v === '∮') chr = '\\oint';
          else if (v === '∏') chr = '\\prod';
        }
        const sub = joinChildren(findChild('sub')).trim();
        const sup = joinChildren(findChild('sup')).trim();
        const e = joinChildren(findChild('e')).trim();
        return `${chr}${sub ? '_{' + sub + '}' : ''}${sup ? '^{' + sup + '}' : ''} ${e}`;
      }
      case 'func': {
        const fName = joinChildren(findChild('fName')).trim();
        const e = joinChildren(findChild('e')).trim();
        const known = ['sin', 'cos', 'tan', 'cot', 'ln', 'log', 'lim', 'exp', 'max', 'min'];
        const fnTex = known.includes(fName.toLowerCase()) ? `\\${fName.toLowerCase()}` : `\\text{${fName}}`;
        return `${fnTex} ${e}`;
      }
      case 'limLow': {
        const e = joinChildren(findChild('e')).trim();
        const lim = joinChildren(findChild('lim')).trim();
        return `${e}_{${lim}}`;
      }
      case 'limUpp': {
        const e = joinChildren(findChild('e')).trim();
        const lim = joinChildren(findChild('lim')).trim();
        return `${e}^{${lim}}`;
      }
      case 'acc': {
        const pr = findChild('accPr');
        const e = joinChildren(findChild('e')).trim();
        let sym = '\\vec';
        if (pr) {
          const chrEl = Array.from(pr.childNodes).find((c) => (c.localName || '') === 'chr');
          const v = getAttrVal(chrEl);
          if (v === '¯' || v === '̄') sym = '\\overline';
          else if (v === '^' || v === '̂') sym = '\\hat';
          else if (v === '˙' || v === '̇') sym = '\\dot';
          else if (v === '¨' || v === '̈') sym = '\\ddot';
        }
        return `${sym}{${e}}`;
      }
      case 'bar': {
        const pr = findChild('barPr');
        const e = joinChildren(findChild('e')).trim();
        const posEl = pr ? Array.from(pr.childNodes).find((c) => (c.localName || '') === 'pos') : null;
        const pos = getAttrVal(posEl);
        return pos === 'bot' ? `\\underline{${e}}` : `\\overline{${e}}`;
      }
      case 'm': {
        const mrs = children.filter((c) => c.nodeType === 1 && (c.localName || c.nodeName.split(':').pop()) === 'mr');
        const rowsTex = mrs.map((mr) =>
          Array.from(mr.childNodes || [])
            .filter((c) => c.nodeType === 1 && (c.localName || c.nodeName.split(':').pop()) === 'e')
            .map((e) => joinChildren(e).trim())
            .join(' & ')
        ).join(' \\\\ ');
        return `\\begin{matrix} ${rowsTex} \\end{matrix}`;
      }
      case 'eqArr': {
        const lines = children
          .filter((c) => c.nodeType === 1 && (c.localName || c.nodeName.split(':').pop()) === 'e')
          .map((e) => joinChildren(e).trim());
        return lines.join(' \\\\ ');
      }
      case 'rPr':
      case 'ctrlPr':
      case 'fPr':
      case 'radPr':
      case 'dPr':
      case 'naryPr':
      case 'accPr':
      case 'barPr':
      case 'funcPr':
      case 'mPr':
      case 'boxPr':
      case 'borderBoxPr':
      case 'oMathParaPr':
        return '';
      default:
        return joinChildren(node);
    }
  }

  /**
   * Trích xuất ánh xạ rId -> đường dẫn word/media/* từ word/_rels/document.xml.rels
   * và liệt kê ảnh nhúng theo ĐÚNG THỨ TỰ NEO trong word/document.xml, tách rõ:
   * - realFigureMedia: ảnh đồ thị thật (word/media/image*.png|jpg|jpeg|svg|webp|gif)
   * - anchoredMetafiles: slot .wmf/.emf thật sự được neo (bỏ qua fallback .wmf của OMML đã chuyển sang LaTeX)
   */
  async function extractAnchoredMediaOrder(zip, docXmlText, ignoredRids) {
    const relsMap = {};
    const skipSet = ignoredRids instanceof Set ? ignoredRids : new Set();
    const relsFile = zip.file('word/_rels/document.xml.rels');
    if (relsFile) {
      const relsXml = await relsFile.async('string');
      const relRegex = /<Relationship\b[^>]*>/gi;
      let rm;
      while ((rm = relRegex.exec(relsXml)) !== null) {
        const tag = rm[0];
        const idM = tag.match(/\bId=["']([^"']+)["']/i);
        const tgtM = tag.match(/\bTarget=["']([^"']+)["']/i);
        if (idM && tgtM) {
          let tgt = tgtM[1].replace(/\\/g, '/').replace(/^\/+/, '');
          if (!tgt.startsWith('word/') && !tgt.startsWith('http')) {
            tgt = tgt.startsWith('../') ? tgt.replace(/^\.\.\//, '') : ('word/' + tgt);
          }
          relsMap[idM[1]] = tgt;
        }
      }
    }

    const anchoredMedia = [];
    if (!docXmlText) return { relsMap, anchoredMedia };

    // Quét theo đúng thứ tự xuất hiện trong word/document.xml: <a:blip r:embed="..."/> hoặc <v:imagedata r:id="..."/>
    const anchorRegex = /<(?:a:blip|v:imagedata)\b[^>]*\b(?:r:embed|r:id)=["']([^"']+)["'][^>]*>/gi;
    let am;
    let order = 0;
    while ((am = anchorRegex.exec(docXmlText)) !== null) {
      const rId = am[1];
      if (skipSet.has(rId)) continue;
      const mediaPath = relsMap[rId] || '';
      if (!mediaPath || !/^word\/media\//i.test(mediaPath)) continue;
      order++;
      const fileName = mediaPath.split('/').pop();
      const ext = (fileName.split('.').pop() || '').toLowerCase();
      const isMetafile = ext === 'wmf' || ext === 'emf';
      const isRealFigure = isRealFigureMediaFile(fileName, '');
      let originalBytes = 0;
      const entry = zip.file(mediaPath);
      if (entry && entry._data && typeof entry._data.uncompressedSize === 'number') {
        originalBytes = entry._data.uncompressedSize;
      }
      anchoredMedia.push({
        anchorOrder: order,
        rId,
        path: mediaPath,
        fileName,
        ext,
        isMetafile,
        isRealFigure,
        originalBytes
      });
    }
    return { relsMap, anchoredMedia };
  }

  /**
   * Thu thập toàn bộ rId của ảnh (a:blip / v:imagedata) bên trong 1 nhánh XML (VD: mc:Fallback)
   */
  function collectRidsInSubtree(node, outSet) {
    if (!node || node.nodeType !== 1) return;
    const ln = node.localName || node.nodeName.split(':').pop();
    if (ln === 'blip' || ln === 'imagedata') {
      const rid = node.getAttribute('r:embed') || node.getAttribute('r:id') || node.getAttribute('embed') || node.getAttribute('id');
      if (rid) outSet.add(rid);
    }
    Array.from(node.childNodes || []).forEach((ch) => collectRidsInSubtree(ch, outSet));
  }

  /**
   * Trích xuất công thức ẩn từ file nhị phân MathType MTEF / OLE (word/embeddings/oleObject*.bin)
   * Ưu tiên tuyệt đối dữ liệu thực có trong stream (TeX / MathML / chuỗi biểu thức sạch), KHÔNG đoán bừa!
   */
  function extractFormulaFromOleBinary(rawBytesOrStr) {
    if (!rawBytesOrStr) return '';
    let latin = '';
    if (typeof rawBytesOrStr === 'string') {
      latin = rawBytesOrStr;
    } else {
      const u8 = rawBytesOrStr instanceof Uint8Array ? rawBytesOrStr : new Uint8Array(rawBytesOrStr);
      // Quét tối đa 64KB đầu (stream Equation Native thường rất nhỏ < 8KB)
      const lim = Math.min(u8.length, 65536);
      const chars = [];
      for (let i = 0; i < lim; i++) chars.push(String.fromCharCode(u8[i]));
      latin = chars.join('');
    }

    // 1. Dạng MathType nhúng comment LaTeX/TeX hoặc MathML trực tiếp trong stream OLE
    const texComment = latin.match(/(?:%\s*!MathType![\s\S]{0,60}?|TeX\s*[:=]\s*)(\$[^$\x00-\x08\x0B\x0C\x0E-\x1F]{1,180}\$|\$\$[^$\x00-\x08\x0B\x0C\x0E-\x1F]{1,220}\$\$)/i);
    if (texComment && texComment[1]) {
      return texComment[1].trim();
    }

    // 2. Dạng lệnh LaTeX tường minh (\frac{...}{...}, \sqrt{...}, ^\circ\text{C}, ...)
    const explicitLatex = latin.match(/(\$\$[^$\x00-\x1F]{2,180}\$\$|\$[^$\x00-\x1F]{1,160}\$|\\(?:frac|sqrt|Delta|Omega|omega|pi|cdot|times|vec|overline|text)\b[A-Za-z0-9_{}\\\s+\-*/=^.,()<>|]{1,120})/);
    if (explicitLatex && explicitLatex[1]) {
      const cand = explicitLatex[1].trim();
      if (!/[\x00-\x1F]/.test(cand) && cand.length <= 180) {
        return cand.startsWith('$') ? cand : `$${cand}$`;
      }
    }

    // 3. Dạng MathML nhúng (<math>...</math>) -> chuyển các thẻ cơ bản sang LaTeX sạch
    const mml = latin.match(/<math\b[^>]*>([\s\S]{1,1200}?)<\/math>/i);
    if (mml && mml[1]) {
      const inner = mml[1]
        .replace(/<mfrac>\s*<[^>]+>([\s\S]*?)<\/[^>]+>\s*<[^>]+>([\s\S]*?)<\/[^>]+>\s*<\/mfrac>/gi, '\\frac{$1}{$2}')
        .replace(/<msup>\s*<[^>]+>([\s\S]*?)<\/[^>]+>\s*<[^>]+>([\s\S]*?)<\/[^>]+>\s*<\/msup>/gi, '{$1}^{$2}')
        .replace(/<msub>\s*<[^>]+>([\s\S]*?)<\/[^>]+>\s*<[^>]+>([\s\S]*?)<\/[^>]+>\s*<\/msub>/gi, '{$1}_{$2}')
        .replace(/<msqrt>([\s\S]*?)<\/msqrt>/gi, '\\sqrt{$1}')
        .replace(/<[^>]+>/g, '')
        .replace(/\s+/g, ' ')
        .trim();
      if (inner && inner.length <= 180) return `$${ommlTextToLatex(inner)}$`;
    }

    // 4. Dạng chuỗi công thức có đánh dấu chuẩn trong OLE (VD: MTEF_TEX:... hoặc EquationText=...)
    const tagged = latin.match(/(?:MTEF_TEX|LATEX_SRC|FORMULA_TEX)\s*[:=]\s*([^\x00-\x1F\r\n]{1,180})/i);
    if (tagged && tagged[1]) {
      const val = tagged[1].trim();
      return val.startsWith('$') ? val : `$${val}$`;
    }

    return '';
  }

  /**
   * Chuyển đổi trường Word EQ cổ điển trong <w:instrText> sang LaTeX:
   * - EQ \f(a,b) -> \frac{a}{b}
   * - EQ \r(n,x) / EQ \r(x) -> \sqrt[n]{x} / \sqrt{x}
   * - EQ \s\up(k) / EQ \s\do(k) -> ^{k} / _{k}
   */
  function extractFormulaFromWordEqInstr(instrText) {
    const raw = String(instrText || '').trim();
    if (!/^EQ\b/i.test(raw)) return '';
    let body = raw.replace(/^EQ\s+/i, '').trim();
    if (!body) return '';
    let changed = false;
    // \f(num,den)
    body = body.replace(/\\f\s*\(\s*([^,;]+?)\s*[,;]\s*([^)]+?)\s*\)/gi, (_, a, b) => {
      changed = true;
      return `\\frac{${a.trim()}}{${b.trim()}}`;
    });
    // \r(deg,rad) hoặc \r(rad)
    body = body.replace(/\\r\s*\(\s*([^,;]+?)\s*[,;]\s*([^)]+?)\s*\)/gi, (_, d, x) => {
      changed = true;
      return `\\sqrt[${d.trim()}]{${x.trim()}}`;
    });
    body = body.replace(/\\r\s*\(\s*([^)]+?)\s*\)/gi, (_, x) => {
      changed = true;
      return `\\sqrt{${x.trim()}}`;
    });
    // \s\up\d*(...) và \s\do\d*(...)
    body = body.replace(/\\s\\up\d*\s*\(([^)]+?)\)/gi, (_, s) => { changed = true; return `^{${s.trim()}}`; });
    body = body.replace(/\\s\\do\d*\s*\(([^)]+?)\)/gi, (_, s) => { changed = true; return `_{${s.trim()}}`; });
    if (!changed) return '';
    const cleaned = ommlTextToLatex(body).replace(/\s+/g, ' ').trim();
    return cleaned ? `$${cleaned}$` : '';
  }

  /**
   * Quét các thẻ container (<w:drawing>, <w:pict>, <w:object>) để trích công thức ẩn từ:
   * - descr / alt / o:title
   * - <v:textbox> / <w:txbxContent> (OMML hoặc ký hiệu/đơn vị kề cận)
   * - <o:OLEObject r:id="..."/> trỏ tới word/embeddings/oleObject*.bin (MathType MTEF/OLE)
   */
  async function extractHiddenFormulasFromDocxXml(xmlDoc, relsMap, zip) {
    const mapByRid = {};
    const stats = { fromAttr: 0, fromTextbox: 0, fromOleMtef: 0 };
    if (!xmlDoc || !xmlDoc.documentElement) return { mapByRid, stats };

    const findDescAttr = (el) => {
      if (!el || el.nodeType !== 1) return '';
      const candidates = [
        el.getAttribute('descr'),
        el.getAttribute('alt'),
        el.getAttribute('o:title'),
        el.getAttribute('title')
      ].filter(Boolean);
      for (let i = 0; i < candidates.length; i++) {
        const tex = extractInlineFormulaLatexFromAttr(candidates[i]);
        if (tex) return tex;
      }
      const kids = Array.from(el.childNodes || []);
      for (let i = 0; i < kids.length; i++) {
        const hit = findDescAttr(kids[i]);
        if (hit) return hit;
      }
      return '';
    };

    const findTextboxFormula = (el) => {
      if (!el || el.nodeType !== 1) return '';
      const ln = el.localName || el.nodeName.split(':').pop();
      if (ln === 'textbox' || ln === 'txbxContent') {
        // Ưu tiên OMML nằm trong textbox
        const maths = el.getElementsByTagName ? el.getElementsByTagName('oMath') : [];
        if (maths && maths.length > 0) {
          const tex = Array.from(maths).map((m) => ommlNodeToLatex(m).trim()).filter(Boolean).join(' ');
          if (tex) return `$${tex}$`;
        }
        const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
        const attrTex = extractInlineFormulaLatexFromAttr(txt);
        if (attrTex) return attrTex;
      }
      const kids = Array.from(el.childNodes || []);
      for (let i = 0; i < kids.length; i++) {
        const hit = findTextboxFormula(kids[i]);
        if (hit) return hit;
      }
      return '';
    };

    const findOleRids = (el, out) => {
      if (!el || el.nodeType !== 1) return;
      const ln = el.localName || el.nodeName.split(':').pop();
      if (ln === 'OLEObject') {
        const rid = el.getAttribute('r:id') || el.getAttribute('id');
        if (rid) out.push(rid);
      }
      Array.from(el.childNodes || []).forEach((ch) => findOleRids(ch, out));
    };

    const containers = [];
    const walk = (el) => {
      if (!el || el.nodeType !== 1) return;
      const ln = el.localName || el.nodeName.split(':').pop();
      if (ln === 'drawing' || ln === 'pict' || ln === 'object') {
        containers.push(el);
        return;
      }
      Array.from(el.childNodes || []).forEach(walk);
    };
    walk(xmlDoc.documentElement);

    for (let i = 0; i < containers.length; i++) {
      const el = containers[i];
      const rids = new Set();
      collectRidsInSubtree(el, rids);
      if (rids.size === 0) continue;

      // 1. Kiểm tra descr / alt / o:title
      let tex = findDescAttr(el);
      let hitType = tex ? 'fromAttr' : '';

      // 2. Kiểm tra <v:textbox> / <w:txbxContent>
      if (!tex) {
        tex = findTextboxFormula(el);
        if (tex) hitType = 'fromTextbox';
      }

      // 3. Kiểm tra MathType MTEF / <o:OLEObject> -> word/embeddings/oleObject*.bin
      if (!tex && zip && relsMap) {
        const oleRids = [];
        findOleRids(el, oleRids);
        for (let j = 0; j < oleRids.length && !tex; j++) {
          const olePath = relsMap[oleRids[j]];
          if (!olePath) continue;
          const oleEntry = zip.file(olePath);
          if (!oleEntry) continue;
          try {
            let rawData = null;
            try { rawData = await oleEntry.async('uint8array'); } catch (_) { rawData = await oleEntry.async('string'); }
            const oleTex = extractFormulaFromOleBinary(rawData);
            if (oleTex) {
              tex = oleTex;
              hitType = 'fromOleMtef';
            }
          } catch (_) {}
        }
      }

      if (tex) {
        rids.forEach((rid) => { mapByRid[rid] = tex; });
        if (hitType) stats[hitType]++;
      }
    }

    return { mapByRid, stats };
  }

  /**
   * Dùng JSZip giải nén .docx để:
   * - Tách hẳn công thức/ký hiệu nội tuyến (OMML <m:oMath>, <m:t>, <w:sym>, fallback .wmf của OMML, alt-text công thức)
   *   khỏi ảnh đồ thị thật (word/media/image*.png|jpg|jpeg|svg|webp|gif)
   * - Đọc bản đồ công thức nhúng (word/formula-map.json / word/latex-map.json nếu có)
   * - Phân luồng A (giữ nguyên/chuẩn hóa LaTeX) vs Luồng B (khôi phục DOCX XML -> LaTeX, KHÔNG gọi AI)
   */
  async function inspectAndPreprocessDocxWithJSZip(arrayBuffer) {
    const zipReport = {
      mediaFiles: [],
      realFigureFiles: [],
      anchoredMedia: [],
      anchoredRealFigureCount: 0,
      anchoredNonMetafileCount: 0,
      zipUnsupportedFiles: [],
      ommlFallbackRids: [],
      inlineFormulaMapByRid: {},
      embeddedFormulaMap: null,
      ommlConvertedCount: 0,
      symRecoveredCount: 0,
      eqFieldRecoveredCount: 0,
      oleMtefRecoveredCount: 0,
      textboxRecoveredCount: 0,
      inlineLatexCount: 0,
      hasInlineLatex: false,
      pipelineMode: 'latex_normalized',
      pipelineLabel: 'Luồng A: Giữ nguyên & chuẩn hóa LaTeX'
    };

    if (typeof global.JSZip === 'undefined') {
      return { buffer: arrayBuffer, zipReport };
    }

    try {
      const zip = await global.JSZip.loadAsync(arrayBuffer);

      // 0. Kiểm tra xem trong gói .docx có nhúng sẵn bản đồ công thức JSON hay không
      const mapCandidates = ['word/formula-map.json', 'word/latex-map.json', 'formula-map.json', 'latex-map.json'];
      for (let i = 0; i < mapCandidates.length; i++) {
        const mf = zip.file(mapCandidates[i]);
        if (mf) {
          try {
            zipReport.embeddedFormulaMap = JSON.parse(await mf.async('string'));
            break;
          } catch (_) {}
        }
      }

      // 1. Kiểm kê thư mục word/media/ tách rõ ảnh đồ thị thật vs tệp .wmf/.emf
      zip.forEach((relPath, zipEntry) => {
        if (!zipEntry.dir && /^word\/media\//i.test(relPath)) {
          const name = relPath.split('/').pop();
          const ext = (name.split('.').pop() || '').toLowerCase();
          const isRealFig = isRealFigureMediaFile(name, '');
          zipReport.mediaFiles.push({ path: relPath, name, ext, isRealFigure: isRealFig });
          if (isRealFig) {
            zipReport.realFigureFiles.push({ path: relPath, name, ext });
          }
        }
      });

      // 2. Đọc word/document.xml
      const docFile = zip.file('word/document.xml');
      if (!docFile) return { buffer: arrayBuffer, zipReport };

      let xmlText = await docFile.async('string');
      const plainXmlText = xmlText.replace(/<[^>]+>/g, '');
      const hasLatexHelper = global.PTO && global.PTO.Cv7991Parser && global.PTO.Cv7991Parser.hasValidLatexMarkup;
      zipReport.hasInlineLatex = hasLatexHelper
        ? hasLatexHelper(plainXmlText)
        : (/\$\$[\s\S]+?\$\$|\$[^$\r\n]+?\$|\\(?:frac|text|circ|cdot)\b/.test(plainXmlText));
      if (global.PTO && global.PTO.SlotOverrides && global.PTO.SlotOverrides.extractOrderedLatexExpressions) {
        zipReport.inlineLatexCount = global.PTO.SlotOverrides.extractOrderedLatexExpressions(plainXmlText).length;
      }

      const hasOmml = /<m:oMath(?:Para)?\b/.test(xmlText);
      const hasWordSym = /<w:sym\b/i.test(xmlText);
      const hasAltContent = /<mc:AlternateContent\b/i.test(xmlText);
      const ommlFallbackRidSet = new Set();
      let xmlModified = false;

      // 2a. Xử lý XML (DOMParser): gỡ mc:Fallback .wmf trùng của OMML, trích MTEF/OLE + textbox + alt-text, chuyển OMML + <w:sym> + Word EQ -> LaTeX
      if (typeof DOMParser !== 'undefined' && typeof XMLSerializer !== 'undefined') {
        const parser = new DOMParser();
        const xmlDoc = parser.parseFromString(xmlText, 'application/xml');
        if (xmlDoc.getElementsByTagName('parsererror').length === 0) {
          // Đọc trước relsMap để tra cứu được word/embeddings/oleObject*.bin
          const { relsMap: preRelsMap } = await extractAnchoredMediaOrder(zip, '', null);
          // Trích map công thức ẩn từ descr/alt, <v:textbox>/<w:txbxContent>, và MathType MTEF/OLE
          const hiddenRes = await extractHiddenFormulasFromDocxXml(xmlDoc, preRelsMap, zip);
          zipReport.inlineFormulaMapByRid = hiddenRes.mapByRid;
          zipReport.oleMtefRecoveredCount = hiddenRes.stats.fromOleMtef || 0;
          zipReport.textboxRecoveredCount = hiddenRes.stats.fromTextbox || 0;

          // Chuyển trường Word EQ ẩn trong <w:instrText> (VD: EQ \f(1,2), EQ \r(x)) -> LaTeX
          const instrNodes = xmlDoc.getElementsByTagName ? Array.from(xmlDoc.getElementsByTagName('instrText')) : [];
          instrNodes.forEach((instrEl) => {
            const eqTex = extractFormulaFromWordEqInstr(instrEl.textContent || '');
            if (eqTex && instrEl.parentNode) {
              const txt = xmlDoc.createElementNS(W_NS, 'w:t');
              txt.setAttribute('xml:space', 'preserve');
              txt.textContent = ` ${eqTex} `;
              instrEl.parentNode.replaceChild(txt, instrEl);
              zipReport.eqFieldRecoveredCount++;
              xmlModified = true;
            }
          });

          // Nếu có <mc:AlternateContent> chứa <m:oMath> trong <mc:Choice> + ảnh .wmf dự phòng trong <mc:Fallback>:
          // thay toàn bộ <mc:AlternateContent> bằng LaTeX để KHÔNG sinh slot .wmf giả!
          if (hasAltContent && hasOmml) {
            const altNodes = [];
            const walkAlt = (el) => {
              if (!el || el.nodeType !== 1) return;
              const ln = el.localName || el.nodeName.split(':').pop();
              if (ln === 'AlternateContent') { altNodes.push(el); return; }
              Array.from(el.childNodes || []).forEach(walkAlt);
            };
            walkAlt(xmlDoc.documentElement);

            altNodes.forEach((altEl) => {
              const kids = Array.from(altEl.childNodes || []);
              const choiceEl = kids.find((c) => c.nodeType === 1 && (c.localName || c.nodeName.split(':').pop()) === 'Choice');
              const fallbackEl = kids.find((c) => c.nodeType === 1 && (c.localName || c.nodeName.split(':').pop()) === 'Fallback');
              if (!choiceEl) return;

              const mathInside = [];
              const findMathInChoice = (el) => {
                if (!el || el.nodeType !== 1) return;
                const ln = el.localName || el.nodeName.split(':').pop();
                if (ln === 'oMathPara' || ln === 'oMath') {
                  mathInside.push({ node: el, isBlock: ln === 'oMathPara' });
                  return;
                }
                Array.from(el.childNodes || []).forEach(findMathInChoice);
              };
              findMathInChoice(choiceEl);
              if (mathInside.length === 0) return;

              // Ghi nhận các rId .wmf/.emf nằm trong mc:Fallback để loại bỏ hoàn toàn khỏi danh sách lỗi
              if (fallbackEl) collectRidsInSubtree(fallbackEl, ommlFallbackRidSet);

              const latexParts = mathInside
                .map(({ node, isBlock }) => {
                  const tex = ommlNodeToLatex(node).replace(/\s+/g, ' ').trim();
                  return tex ? (isBlock ? ` $$${tex}$$ ` : ` $${tex}$ `) : '';
                })
                .filter(Boolean);

              if (latexParts.length > 0 && altEl.parentNode) {
                const run = xmlDoc.createElementNS(W_NS, 'w:r');
                const txt = xmlDoc.createElementNS(W_NS, 'w:t');
                txt.setAttribute('xml:space', 'preserve');
                txt.textContent = latexParts.join('');
                run.appendChild(txt);
                altEl.parentNode.replaceChild(run, altEl);
                zipReport.ommlConvertedCount += latexParts.length;
                xmlModified = true;
              }
            });
          }

          // Khôi phục ký hiệu <w:sym w:font="Symbol" w:char="..."/>
          if (hasWordSym) {
            const symNodes = [];
            const walkSym = (el) => {
              if (!el || el.nodeType !== 1) return;
              const ln = el.localName || el.nodeName.split(':').pop();
              if (ln === 'sym') { symNodes.push(el); return; }
              Array.from(el.childNodes).forEach(walkSym);
            };
            walkSym(xmlDoc.documentElement);
            symNodes.forEach((symEl) => {
              const font = (symEl.getAttribute('w:font') || symEl.getAttribute('font') || '').toLowerCase();
              const charHex = (symEl.getAttribute('w:char') || symEl.getAttribute('char') || '').toUpperCase();
              const isKnownMathFont = font.includes('symbol') || font.includes('wingdings') || font.includes('mt extra') || font.includes('cambria');
              if (isKnownMathFont && WORD_SYMBOL_FONT_MAP[charHex]) {
                const mapped = WORD_SYMBOL_FONT_MAP[charHex];
                const txt = xmlDoc.createElementNS(W_NS, 'w:t');
                txt.setAttribute('xml:space', 'preserve');
                txt.textContent = mapped.startsWith('\\') || mapped.startsWith('^') ? ` $${mapped.trim()}$ ` : mapped;
                if (symEl.parentNode) {
                  symEl.parentNode.replaceChild(txt, symEl);
                  zipReport.symRecoveredCount++;
                  xmlModified = true;
                }
              }
            });
          }

          // Chuyển toàn bộ Word OMML (<m:oMath> / <m:oMathPara>) còn lại -> LaTeX ($...$ / $$...$$)
          if (hasOmml) {
            const allMath = [];
            const walkMath = (el) => {
              if (!el || el.nodeType !== 1) return;
              const ln = el.localName || el.nodeName.split(':').pop();
              if (ln === 'oMathPara' || ln === 'oMath') {
                allMath.push({ node: el, isBlock: ln === 'oMathPara' });
                return;
              }
              Array.from(el.childNodes).forEach(walkMath);
            };
            walkMath(xmlDoc.documentElement);

            allMath.forEach(({ node, isBlock }) => {
              const latex = ommlNodeToLatex(node).replace(/\s+/g, ' ').trim();
              if (!latex) return;
              const run = xmlDoc.createElementNS(W_NS, 'w:r');
              const txt = xmlDoc.createElementNS(W_NS, 'w:t');
              txt.setAttribute('xml:space', 'preserve');
              txt.textContent = isBlock ? ` $$${latex}$$ ` : ` $${latex}$ `;
              run.appendChild(txt);
              if (node.parentNode) {
                node.parentNode.replaceChild(run, node);
                zipReport.ommlConvertedCount++;
                xmlModified = true;
              }
            });
          }

          if (xmlModified) {
            const serializer = new XMLSerializer();
            xmlText = serializer.serializeToString(xmlDoc);
            zip.file('word/document.xml', xmlText);
          }
        }
      }

      zipReport.ommlFallbackRids = Array.from(ommlFallbackRidSet);

      // 3. Lập danh sách ảnh theo đúng thứ tự neo sau khi đã loại trừ các fallback .wmf của OMML
      const { anchoredMedia } = await extractAnchoredMediaOrder(zip, xmlText, ommlFallbackRidSet);
      zipReport.anchoredMedia = anchoredMedia;
      zipReport.anchoredRealFigureCount = anchoredMedia.filter((m) => m.isRealFigure).length;
      zipReport.anchoredNonMetafileCount = zipReport.anchoredRealFigureCount;

      // Chỉ đưa vào zipUnsupportedFiles các tệp .wmf/.emf THẬT SỰ được neo trong document.xml
      // và CHƯA có công thức LaTeX nội tuyến tương ứng
      anchoredMedia.forEach((m) => {
        if (m.isMetafile && !zipReport.inlineFormulaMapByRid[m.rId]) {
          zipReport.zipUnsupportedFiles.push({
            name: m.fileName,
            path: m.path,
            rId: m.rId,
            format: m.ext.toUpperCase(),
            contentType: m.ext === 'emf' ? 'image/x-emf' : 'image/x-wmf'
          });
        }
      });

      const totalXmlRecovered =
        zipReport.ommlConvertedCount +
        zipReport.symRecoveredCount +
        zipReport.eqFieldRecoveredCount +
        zipReport.oleMtefRecoveredCount +
        zipReport.textboxRecoveredCount;
      const hasUnresolvedMetafile = zipReport.zipUnsupportedFiles.length > 0;
      if (totalXmlRecovered > 0 || hasUnresolvedMetafile) {
        zipReport.pipelineMode = 'docx_xml_recovery';
        const partsLbl = [];
        if (zipReport.ommlConvertedCount > 0) partsLbl.push(`${zipReport.ommlConvertedCount} OMML`);
        if (zipReport.symRecoveredCount > 0) partsLbl.push(`${zipReport.symRecoveredCount} ký hiệu`);
        if (zipReport.oleMtefRecoveredCount > 0) partsLbl.push(`${zipReport.oleMtefRecoveredCount} MTEF/OLE`);
        if (zipReport.textboxRecoveredCount > 0) partsLbl.push(`${zipReport.textboxRecoveredCount} textbox`);
        if (zipReport.eqFieldRecoveredCount > 0) partsLbl.push(`${zipReport.eqFieldRecoveredCount} EQ`);
        zipReport.pipelineLabel = partsLbl.length > 0
          ? `Luồng B: Khôi phục DOCX XML (${partsLbl.join(' + ')})`
          : 'Luồng B: Khôi phục công thức từ DOCX XML / Slot WMF-EMF';
      } else {
        zipReport.pipelineMode = 'latex_normalized';
        zipReport.pipelineLabel = zipReport.hasInlineLatex
          ? 'Luồng A: Giữ nguyên & chuẩn hóa LaTeX'
          : 'Luồng A: Chuẩn hóa văn bản & LaTeX';
      }

      if (!xmlModified) {
        return { buffer: arrayBuffer, zipReport };
      }

      const patchedBuf = await zip.generateAsync({ type: 'arraybuffer' });
      return { buffer: patchedBuf, zipReport };
    } catch (err) {
      console.warn('JSZip inspect/preprocess skipped:', err);
      return { buffer: arrayBuffer, zipReport };
    }
  }

  /* ------------------------------------------------------------------------
     CHUẨN HÓA CẤU TRÚC ĐỀ THI CV 7991
     ------------------------------------------------------------------------ */
  function createEmptyExam(title) {
    return {
      title: title || 'Đề kiểm tra Vật lí (Chuẩn CV 7991)',
      subject: 'Vật lí',
      school: 'Trường THPT Phạm Văn Đồng',
      standard: 'CV-7991',
      parts: {
        part1: [],
        part2: [],
        part3: [],
        part4: []
      }
    };
  }

  function normalizeExamObject(raw) {
    const src = raw && raw.exam ? raw.exam : raw;
    const exam = createEmptyExam(src && src.title ? src.title : undefined);
    if (!src) return exam;

    if (src.examId) exam.examId = src.examId;
    if (src.subject) exam.subject = src.subject;
    if (src.school) exam.school = src.school;
    if (src._importReport) exam._importReport = src._importReport;
    if (src._pipelineMode) exam._pipelineMode = src._pipelineMode;
    if (src._pipelineLabel) exam._pipelineLabel = src._pipelineLabel;
    if (Array.isArray(src.mediaInventory)) exam.mediaInventory = src.mediaInventory;
    if (src.answerKeySection) exam.answerKeySection = src.answerKeySection;
    if (Array.isArray(src._parserWarnings)) exam._parserWarnings = src._parserWarnings;
    if (Array.isArray(src.errorSlots)) exam.errorSlots = src.errorSlots;

    const p = src.parts || src;

    if (Array.isArray(p.part1)) {
      exam.parts.part1 = p.part1.map((q, idx) => {
        const opts = (q.options || []).map((opt, oi) => {
          const defaultKey = ['A', 'B', 'C', 'D'][oi] || String.fromCharCode(65 + oi);
          if (typeof opt === 'string') return { key: defaultKey, text: opt };
          return { key: String(opt.key || defaultKey).toUpperCase(), text: String(opt.text || '') };
        });
        return {
          id: q.id || 'P1_' + (idx + 1),
          text: String(q.text || ''),
          options: opts,
          answer: q.answer ? String(q.answer).trim().toUpperCase() : ''
        };
      });
    }

    if (Array.isArray(p.part2)) {
      exam.parts.part2 = p.part2.map((q, idx) => {
        const stmts = (q.statements || []).map((st, si) => {
          const defaultKey = ['a', 'b', 'c', 'd'][si] || String.fromCharCode(97 + si);
          let ans = null;
          if (typeof st.answer === 'boolean') ans = st.answer;
          else if (typeof st.answer === 'string') {
            const v = st.answer.trim().toUpperCase();
            if (v === 'Đ' || v === 'D' || v === 'TRUE' || v === 'T') ans = true;
            else if (v === 'S' || v === 'FALSE' || v === 'F') ans = false;
          }
          return {
            key: String(st.key || defaultKey).toLowerCase(),
            text: String(st.text || ''),
            answer: ans
          };
        });
        return {
          id: q.id || 'P2_' + (idx + 1),
          text: String(q.text || ''),
          statements: stmts
        };
      });
    }

    if (Array.isArray(p.part3)) {
      exam.parts.part3 = p.part3.map((q, idx) => ({
        id: q.id || 'P3_' + (idx + 1),
        text: String(q.text || ''),
        answer: q.answer != null ? String(q.answer).trim() : ''
      }));
    }

    if (Array.isArray(p.part4)) {
      exam.parts.part4 = p.part4.map((q, idx) => ({
        id: q.id || 'P4_' + (idx + 1),
        text: String(q.text || ''),
        maxScore: Number(q.maxScore) > 0 ? Number(q.maxScore) : 1.0,
        rubric: String(q.rubric || '')
      }));
    }

    return exam;
  }

  /* ------------------------------------------------------------------------
     GỌI BỘ TÁCH ĐỀ CHUẨN CV 7991 TỪ src/cv7991Parser.js
     ------------------------------------------------------------------------ */
  function runCv7991HtmlParser(rawHtml, fallbackTitle) {
    if (global.PTO && global.PTO.Cv7991Parser && typeof global.PTO.Cv7991Parser.parseCv7991FromMammothHtml === 'function') {
      return global.PTO.Cv7991Parser.parseCv7991FromMammothHtml(rawHtml, { fallbackTitle });
    }
    if (typeof global.parseCv7991FromMammothHtml === 'function') {
      return global.parseCv7991FromMammothHtml(rawHtml, { fallbackTitle });
    }
    throw new Error('Không tìm thấy module src/cv7991Parser.js (parseCv7991FromMammothHtml).');
  }

  /**
   * Kiểm kê toàn bộ ảnh nhúng (PNG/JPEG/SVG) theo đúng thứ tự câu hỏi (questionId, part, kích thước, dung lượng)
   * để xác nhận không sót hình vẽ gốc và không bị ảnh rỗng/lỗi trước khi bật cờ "Đủ dữ liệu mở phòng".
   */
  function buildExamMediaInventory(exam) {
    const inventory = [];
    if (!exam || !exam.parts) return inventory;

    let seq = 0;
    const scanHtml = (html, part, questionId, questionNum, location) => {
      if (!html || typeof html !== 'string') return;
      const imgRegex = /<img\b[^>]*>/gi;
      let m;
      while ((m = imgRegex.exec(html)) !== null) {
        const tag = m[0];
        if (/__PTO_UNSUPPORTED_MEDIA__/i.test(tag)) continue;
        const srcM = tag.match(/\bsrc=["']([^"']+)["']/i);
        if (!srcM) continue;
        const src = srcM[1];
        seq++;
        const ctM = src.match(/^data:([^;]+);base64,/i);
        const contentType = ctM ? ctM[1].toLowerCase() : 'image/unknown';
        const bytes = estimateDataUrlBytes(src);
        const dims = extractImageDimensionsFromBase64(src, contentType);
        const orderM = tag.match(/\bdata-media-order=["'](\d+)["']/i);
        const fileM = tag.match(/\bdata-media-file=["']([^"']+)["']/i);
        const presM = tag.match(/\bdata-preserved-original=["'](true|false)["']/i);
        const isSvg = contentType.includes('svg');
        const sizeOk = bytes > 0 && (isSvg || (dims.width > 0 && dims.height > 0) || !src.startsWith('data:'));

        inventory.push({
          index: seq,
          anchorOrder: orderM ? parseInt(orderM[1], 10) : seq,
          fileName: fileM ? fileM[1] : `image_${seq}`,
          part,
          questionId,
          questionNum,
          location,
          contentType,
          bytes,
          width: dims.width,
          height: dims.height,
          preservedOriginal: presM ? presM[1] === 'true' : true,
          sizeOk
        });
      }

      const svgRegex = /<svg\b[^>]*>[\s\S]*?<\/svg>/gi;
      let sm;
      while ((sm = svgRegex.exec(html)) !== null) {
        seq++;
        const rawSvg = sm[0];
        inventory.push({
          index: seq,
          anchorOrder: seq,
          fileName: `inline_svg_${seq}.svg`,
          part,
          questionId,
          questionNum,
          location,
          contentType: 'image/svg+xml',
          bytes: rawSvg.length,
          width: 0,
          height: 0,
          preservedOriginal: true,
          sizeOk: rawSvg.length > 10
        });
      }
    };

    const p = exam.parts;
    (p.part1 || []).forEach((q, idx) => {
      scanHtml(q.text, 'part1', q.id, idx + 1, 'stem');
      (q.options || []).forEach((o) => scanHtml(o.text, 'part1', q.id, idx + 1, 'option:' + o.key));
    });
    (p.part2 || []).forEach((q, idx) => {
      scanHtml(q.text, 'part2', q.id, idx + 1, 'stem');
      (q.statements || []).forEach((s) => scanHtml(s.text, 'part2', q.id, idx + 1, 'statement:' + s.key));
    });
    (p.part3 || []).forEach((q, idx) => {
      scanHtml(q.text, 'part3', q.id, idx + 1, 'stem');
    });
    (p.part4 || []).forEach((q, idx) => {
      scanHtml(q.text, 'part4', q.id, idx + 1, 'stem');
    });

    exam.mediaInventory = inventory;
    return inventory;
  }

  /**
   * Đọc & trích xuất đề thi từ file .docx bằng JSZip + mammoth.js (convertImage):
   * - Tách hẳn công thức/ký hiệu nội tuyến (OMML, m:t, <w:sym>, LaTeX, alt-text công thức) khỏi ảnh đồ thị thật (png/jpg/jpeg/svg)
   * - Khi nạp .docx có bản chuẩn hóa LaTeX hoặc map công thức tương ứng (nhúng trong .docx hoặc truyền qua options),
   *   tự động điền LaTeX vào các slot .wmf/.emf khớp vị trí và xóa khỏi danh sách "slot .wmf/.emf chưa thay thế".
   * - Giữ nguyên ảnh đồ thị gốc sắc nét (không nén làm mờ đồ thị), gắn questionId/part trong mediaInventory.
   */
  async function parseDocxFile(file, options) {
    if (typeof global.mammoth === 'undefined') {
      throw new Error('Thư viện mammoth.js chưa tải được (kiểm tra kết nối mạng lần đầu hoặc dùng định dạng .json).');
    }

    const opts = options || {};
    const rawBuf = await file.arrayBuffer();
    const { buffer: patchedBuf, zipReport } = await inspectAndPreprocessDocxWithJSZip(rawBuf);

    const importReport = {
      sourceType: 'docx',
      fileName: file.name,
      importedAt: Date.now(),
      pipelineMode: zipReport.pipelineMode,
      pipelineLabel: zipReport.pipelineLabel,
      hasInlineLatex: zipReport.hasInlineLatex,
      inlineLatexCount: zipReport.inlineLatexCount || 0,
      extractedImages: 0,
      preservedOriginalImages: 0,
      compressedImages: 0,
      originalImageBytes: 0,
      optimizedImageBytes: 0,
      ommlConvertedCount: zipReport.ommlConvertedCount,
      symRecoveredCount: zipReport.symRecoveredCount,
      autoResolvedFormulaSlots: [], // Danh sách slot .wmf/.emf đã tự động điền LaTeX và xóa khỏi danh sách lỗi
      unsupportedImages: [],        // CHỈ giữ slot .wmf/.emf thật sự chưa có LaTeX
      zipMediaCount: zipReport.mediaFiles.length,
      zipRealFigureCount: zipReport.realFigureFiles.length,
      anchoredMediaCount: zipReport.anchoredMedia.length,
      anchoredRealFigureCount: zipReport.anchoredRealFigureCount,
      anchoredNonMetafileCount: zipReport.anchoredNonMetafileCount
    };

    const directMapSource = opts.formulaMap || zipReport.embeddedFormulaMap || null;
    const directSlotLookup = (directMapSource && typeof directMapSource === 'object' && !directMapSource.parts)
      ? (directMapSource.formulaMap || directMapSource.latexMap || directMapSource.slots || directMapSource)
      : {};

    let imageOrder = 0;
    let unresolvedMetafileSeq = 0;
    let autoFormulaSeq = 0;

    const result = await global.mammoth.convertToHtml(
      { arrayBuffer: patchedBuf },
      {
        convertImage: global.mammoth.images.imgElement(async function (image) {
          imageOrder++;
          const anchoredInfo = zipReport.anchoredMedia[imageOrder - 1] || null;
          const ct = String(image.contentType || 'application/octet-stream').toLowerCase();

          // 1. Tách riêng slot công thức/đối tượng .wmf / .emf khỏi ảnh đồ thị thật
          if (isUnsupportedMetafileType(ct, anchoredInfo && anchoredInfo.fileName)) {
            const fmt = getMetafileFormatLabel(ct, anchoredInfo && anchoredInfo.fileName);
            const candidateUnresolvedId = `${fmt.toLowerCase()}-${unresolvedMetafileSeq + 1}`;

            // Kiểm tra xem slot này đã có LaTeX nội tuyến (từ XML/MTEF/Textbox hoặc map công thức trực tiếp) chưa
            const autoTexFromRid = anchoredInfo && zipReport.inlineFormulaMapByRid[anchoredInfo.rId];
            const autoTexFromDirectMap = directSlotLookup[candidateUnresolvedId] || (anchoredInfo && directSlotLookup[anchoredInfo.fileName]);
            const resolvedAutoRaw = autoTexFromRid || (typeof autoTexFromDirectMap === 'string' ? autoTexFromDirectMap : (autoTexFromDirectMap && autoTexFromDirectMap.value));

            if (resolvedAutoRaw) {
              autoFormulaSeq++;
              const autoSlotId = `auto-${fmt.toLowerCase()}-${autoFormulaSeq}`;
              const normTex = (PTO.SlotOverrides && PTO.SlotOverrides.normalizeLatexInput)
                ? PTO.SlotOverrides.normalizeLatexInput(resolvedAutoRaw)
                : String(resolvedAutoRaw);
              importReport.autoResolvedFormulaSlots.push({
                slotId: autoSlotId,
                orderInDoc: imageOrder,
                fileName: anchoredInfo ? anchoredInfo.fileName : '',
                latex: normTex,
                source: autoTexFromRid ? 'xml_recovered' : 'matched_file'
              });
              const srcTag = autoTexFromRid ? 'xml_recovered' : 'matched_file';
              // Trả về sentinel tự động điền LaTeX -> sẽ chuyển thẳng thành công thức LaTeX có gắn nhãn nguồn, KHÔNG tạo cảnh báo .wmf!
              return {
                src: 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7',
                alt: `__PTO_AUTO_LATEX__|${autoSlotId}|${srcTag}|${encodeURIComponent(normTex)}`
              };
            }

            unresolvedMetafileSeq++;
            const slotId = `${fmt.toLowerCase()}-${unresolvedMetafileSeq}`;

            let mediaHash = '';
            try {
              const rawB64 = await image.read('base64');
              if (PTO.SlotOverrides && rawB64) mediaHash = PTO.SlotOverrides.fastHash(rawB64);
            } catch (_) {}

            importReport.unsupportedImages.push({
              index: importReport.unsupportedImages.length + 1,
              slotId,
              orderInDoc: imageOrder,
              fileName: anchoredInfo ? anchoredInfo.fileName : '',
              format: fmt,
              contentType: ct,
              mediaHash,
              slotKind: 'inline_formula',
              advice: `Slot [${slotId}] có định dạng .${fmt.toLowerCase()} (${ct}) — thường do MathType cũ. Bấm "Sửa slot lỗi" hoặc nạp bản chuẩn hóa LaTeX để tự điền.`
            });
            return {
              src: 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7',
              alt: `__PTO_UNSUPPORTED_MEDIA__|${slotId}|${fmt}|${ct}|${mediaHash}`
            };
          }

          // 2. Ảnh đồ thị / hình vẽ thật (PNG/JPG/JPEG/SVG/WEBP/GIF) -> giữ nguyên ảnh gốc sắc nét
          const base64 = await image.read('base64');
          const safeType = ct.startsWith('image/') ? ct : 'image/png';
          const rawDataUrl = `data:${safeType};base64,${base64}`;
          const opt = await optimizeImageDataUrl(rawDataUrl, {
            preserveOriginal: true,
            maxWidth: 1800,
            maxHeight: 1800,
            quality: 0.9,
            minBytesToCompress: 450 * 1024
          });

          importReport.extractedImages++;
          importReport.originalImageBytes += opt.originalBytes;
          importReport.optimizedImageBytes += opt.optimizedBytes;
          if (opt.compressed) importReport.compressedImages++;
          else importReport.preservedOriginalImages++;

          const mediaFileName = anchoredInfo ? anchoredInfo.fileName : `media_${importReport.extractedImages}`;

          return {
            src: opt.dataUrl,
            class: 'exam-media-img',
            alt: `Hình minh họa #${importReport.extractedImages} (${mediaFileName})`,
            'data-real-figure': 'true',
            'data-media-order': String(imageOrder),
            'data-media-file': mediaFileName,
            'data-original-bytes': String(opt.originalBytes),
            'data-orig-width': String(opt.width || 0),
            'data-orig-height': String(opt.height || 0),
            'data-preserved-original': opt.compressed ? 'false' : 'true',
            style: 'display:block;margin:10px auto;max-width:100%;height:auto;'
          };
        })
      }
    );

    // Thay sentinel tự động điền LaTeX trực tiếp thành span công thức sạch có gắn nhãn nguồn (KHÔNG mang data-missing-media)
    let htmlOutput = result.value || '';
    htmlOutput = htmlOutput.replace(
      /<img\b[^>]*alt=["']__PTO_AUTO_LATEX__\|([^|"']+)\|([^|"']+)\|([^"']+)["'][^>]*\/?>/gi,
      (_, slotId, srcTag, encodedTex) => {
        let tex = '';
        try { tex = decodeURIComponent(encodedTex); } catch (_) { tex = encodedTex; }
        return `<span class="resolved-latex-slot auto-latex-slot" data-resolved-slot="${PTO.Math.escapeHtml(slotId)}" data-slot-source="${PTO.Math.escapeHtml(srcTag || 'xml_recovered')}">${tex}</span>`;
      }
    );

    // Thay các thẻ sentinel .wmf/.emf chưa có LaTeX bằng badge 1 dòng gọn mang đủ metadata
    htmlOutput = htmlOutput.replace(
      /<img\b[^>]*alt=["']__PTO_UNSUPPORTED_MEDIA__\|([^|"']+)\|([^|"']+)\|([^|"']*)\|?([^"']*)["'][^>]*\/?>/gi,
      (_, slotId, fmt, ct, hash) => {
        const cleanSlot = slotId.includes('-') ? slotId : `${fmt.toLowerCase()}-${slotId}`;
        return `<span class="missing-media-badge" data-missing-media="${fmt}" data-slot-id="${PTO.Math.escapeHtml(cleanSlot)}" data-content-type="${PTO.Math.escapeHtml(ct)}" data-media-hash="${PTO.Math.escapeHtml(hash || '')}" data-slot-kind="inline_formula" title="Slot công thức .${fmt.toLowerCase()} (${PTO.Math.escapeHtml(ct)}) — bấm Sửa slot lỗi hoặc nạp Map LaTeX để tự điền">⚠️ [${PTO.Math.escapeHtml(cleanSlot)}]</span>`;
      }
    );

    // Chuẩn hóa nhẹ các thẻ <sup>o</sup>C hoặc <sup>0</sup>C từ Word -> $^\circ\text{C}$ (không tự bịa số liệu)
    htmlOutput = htmlOutput.replace(/(\d)\s*<sup>\s*[o0°]\s*<\/sup>\s*C\b/gi, '$1$^\\circ\\text{C}$');
    htmlOutput = htmlOutput.replace(/(\d)\s*<sup>\s*[o0°]\s*<\/sup>\s*F\b/gi, '$1$^\\circ\\text{F}$');

    const titleFallback = file.name.replace(/\.docx$/i, '');
    const parsedResult = runCv7991HtmlParser(htmlOutput, titleFallback);
    const exam = parsedResult.exam;
    exam._importReport = importReport;
    exam._pipelineMode = importReport.pipelineMode;
    exam._pipelineLabel = importReport.pipelineLabel;
    exam._parserWarnings = parsedResult.warnings || [];
    buildExamMediaInventory(exam);

    if (PTO.SlotOverrides) {
      PTO.SlotOverrides.ensureExamId(exam);
      PTO.SlotOverrides.extractExamErrorSlots(exam);

      // Nếu có bản chuẩn hóa LaTeX hoặc map công thức (nhúng trong .docx hoặc truyền qua options):
      // tự động điền LaTeX vào các slot .wmf/.emf khớp vị trí và xóa chúng khỏi danh sách chưa thay thế!
      const autoSources = [zipReport.embeddedFormulaMap, opts.formulaMap, opts.normalizedLatexExam].filter(Boolean);
      autoSources.forEach((src) => {
        const fillRes = applyLatexFormulaMap(exam, src, { sourceTag: 'matched_file' });
        if (fillRes.filledCount > 0) {
          fillRes.filledSlotIds.forEach((sid) => {
            if (!importReport.autoResolvedFormulaSlots.some((x) => x.slotId === sid)) {
              importReport.autoResolvedFormulaSlots.push({ slotId: sid, source: 'matched_file' });
            }
          });
        }
      });
    }

    return exam;
  }

  /**
   * Tự động điền LaTeX vào các slot .wmf/.emf khớp vị trí từ bản chuẩn hóa LaTeX (đề .docx/.json)
   * hoặc bản đồ công thức ({ "wmf-1": "$...$" } / { "P1_1": ["$...$"] }),
   * sau đó xóa ngay các slot đã điền khỏi danh sách "slot .wmf/.emf chưa thay thế".
   */
  function applyLatexFormulaMap(exam, source, opts) {
    if (!exam || !source || !PTO.SlotOverrides || !PTO.SlotOverrides.autoFillLatexSlots) {
      return { filledCount: 0, filledSlotIds: [], totalSlots: 0 };
    }
    const res = PTO.SlotOverrides.autoFillLatexSlots(exam, source, opts);
    if (res.filledCount > 0 && exam._importReport && Array.isArray(exam._importReport.unsupportedImages)) {
      const filledSet = new Set(res.filledSlotIds);
      exam._importReport.unsupportedImages = exam._importReport.unsupportedImages.filter((u) => !filledSet.has(u.slotId));
    }
    return res;
  }

  /**
   * Phân tích văn bản hoặc JSON dán trực tiếp (dùng lại parseCv7991FromMammothHtml)
   */
  function parseTextOrJson(rawText) {
    const trimmed = String(rawText || '').trim();
    if (!trimmed) throw new Error('Nội dung đang trống.');

    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      const parsed = JSON.parse(trimmed);
      const exam = normalizeExamObject(parsed);
      exam._pipelineMode = exam._pipelineMode || 'latex_normalized';
      exam._pipelineLabel = exam._pipelineLabel || 'Luồng A: Nạp JSON chuẩn hóa (Giữ nguyên LaTeX)';
      buildExamMediaInventory(exam);
      return exam;
    }

    const htmlFromLines = trimmed
      .split(/\r?\n/)
      .map((line) => `<p>${line.trim()}</p>`)
      .join('\n');
    const parsedResult = runCv7991HtmlParser(htmlFromLines, 'Đề thi nhập từ văn bản');
    const exam = parsedResult.exam;
    exam._pipelineMode = 'latex_normalized';
    exam._pipelineLabel = 'Luồng A: Giữ nguyên & chuẩn hóa LaTeX';
    buildExamMediaInventory(exam);
    return exam;
  }

  /**
   * Kiểm tra nhanh toàn diện đề thi trước khi mở phòng:
   * - Số câu 4 phần, tổng điểm
   * - Số ảnh trích xuất thành công
   * - Gom nhóm ảnh lỗi .wmf / .emf theo từng câu (tổng số ảnh lỗi/câu thay vì liệt kê rời #1..#N)
   * - Khử trùng lặp warnings cho cùng một câu/phần
   * - Đếm số câu thiếu đáp án (Phần I, II, III) & dung lượng localStorage so với 5MB
   */
  function quickValidateExam(exam, scoring, rawDocxMeta, runtimeBrokenImgs) {
    const sc = scoring || { part1PerQ: 0.25, part2PerQ: 1.0, part3PerQ: 0.5 };
    const p1 = (exam && exam.parts && exam.parts.part1) || [];
    const p2 = (exam && exam.parts && exam.parts.part2) || [];
    const p3 = (exam && exam.parts && exam.parts.part3) || [];
    const p4 = (exam && exam.parts && exam.parts.part4) || [];
    const totalQuestions = p1.length + p2.length + p3.length + p4.length;

    const effectiveDocxMeta = rawDocxMeta || (exam && exam._importReport && exam._importReport.sourceType === 'docx' ? exam._importReport : null);
    const hasValidDocxSession = Boolean(effectiveDocxMeta && effectiveDocxMeta.fileName);

    // Nếu đề rỗng (totalQuestions === 0): ưu tiên trạng thái trống rõ ràng và xóa/ẩn hoàn toàn bộ đếm .wmf mồ côi
    if (totalQuestions === 0) {
      const emptyWarnings = ['Đề thi chưa có câu hỏi nào! Hãy tải file .docx/.json hoặc bấm "⚡ Nạp đề mẫu Vật lí 12".'];
      if (hasValidDocxSession) {
        emptyWarnings.push(`Tệp "${effectiveDocxMeta.fileName}" chưa tách được câu hỏi chuẩn CV 7991 (kiểm tra tiêu đề PHẦN I/II/III/IV và nhãn Câu 1:, Câu 2:).`);
      }
      return {
        examId: '',
        counts: { p1: 0, p2: 0, p3: 0, p4: 0, total: 0 },
        imgCount: 0,
        totalScore: 0,
        warnings: emptyWarnings,
        nonWmfWarnings: emptyWarnings,
        missingAnswerCount: 0,
        missingMediaQuestions: [],
        missingRealFigureQuestions: [],
        brokenRealImages: [],
        realMediaErrorsCount: 0,
        unsupportedImages: [],
        wmfGroupedByQuestion: [],
        totalWmfErrors: 0,
        resolvedSlotCount: 0,
        autoResolvedFormulaCount: 0,
        inlineFormulaStats: { ommlCount: 0, symCount: 0, inlineLatexCount: 0, autoResolvedWmfCount: 0, manualResolvedWmfCount: 0, totalFormulaCount: 0 },
        totalErrorSlots: 0,
        errorSlots: [],
        orphanWmfCount: 0,
        unattributedWmfCount: 0,
        payloadBytes: 0,
        quotaPercent: 0,
        importReport: hasValidDocxSession ? effectiveDocxMeta : null,
        answerKeySection: null,
        mediaInventory: [],
        preservedOriginalImages: 0,
        invalidMediaItems: [],
        droppedMediaCount: 0,
        pipelineMode: 'latex_normalized',
        pipelineLabel: '',
        isReadyToOpenRoom: false
      };
    }

    const examId = (exam && PTO.SlotOverrides) ? PTO.SlotOverrides.ensureExamId(exam) : '';
    const allSlotsMeta = (exam && PTO.SlotOverrides) ? PTO.SlotOverrides.extractExamErrorSlots(exam) : [];
    const overridesMap = (examId && PTO.SlotOverrides) ? PTO.SlotOverrides.getOverrides(examId) : {};
    const resolveHtml = (html) => (PTO.SlotOverrides ? PTO.SlotOverrides.resolveExamHtml(examId, html, overridesMap) : (html || ''));
    const brokenRuntimeSet = (runtimeBrokenImgs && typeof runtimeBrokenImgs.has === 'function')
      ? runtimeBrokenImgs
      : new Set(Array.isArray(runtimeBrokenImgs) ? runtimeBrokenImgs : []);

    let imgCount = 0;
    let missingAnswerCount = 0;
    let rawWmfInQuestions = 0;
    let inlineLatexCountInQuestions = 0;
    const missingMediaQuestions = [];
    const missingRealFigureQuestions = [];
    const wmfGroupedByQuestion = []; // [{ partLabel, num, qid, count, label }]

    // Gom nhóm & khử trùng lặp warnings theo khóa `${partLabel} - Câu ${num}`
    const questionIssuesMap = new Map();
    const nonWmfIssuesMap = new Map();
    const globalWarningsSet = new Set();

    const addQuestionIssue = (partLabel, num, issueText, isWmfOnly) => {
      const key = `${partLabel} - Câu ${num}`;
      if (!questionIssuesMap.has(key)) questionIssuesMap.set(key, new Set());
      questionIssuesMap.get(key).add(issueText);
      if (!isWmfOnly) {
        if (!nonWmfIssuesMap.has(key)) nonWmfIssuesMap.set(key, new Set());
        nonWmfIssuesMap.get(key).add(issueText);
      }
    };

    const inspectQuestionMedia = (partLabel, num, qid, rawCombinedHtml) => {
      rawWmfInQuestions += PTO.Math.countMissingMediaMarkers(rawCombinedHtml);
      // Giải mã overrides trước khi kiểm tra cảnh báo -> slot đã điền LaTeX (tự động hoặc thủ công) sẽ tự xóa khỏi danh sách lỗi!
      const resolvedHtml = resolveHtml(rawCombinedHtml);
      const validImgs = PTO.Math.countEmbeddedMedia(resolvedHtml);
      const unresolvedWmfCount = PTO.Math.countMissingMediaMarkers(resolvedHtml);
      imgCount += validImgs;

      if (PTO.SlotOverrides && PTO.SlotOverrides.extractOrderedLatexExpressions) {
        inlineLatexCountInQuestions += PTO.SlotOverrides.extractOrderedLatexExpressions(resolvedHtml).length;
      }

      if (unresolvedWmfCount > 0) {
        const label = `${partLabel} - Câu ${num}`;
        wmfGroupedByQuestion.push({ partLabel, num, qid, count: unresolvedWmfCount, label });
        const issue = `còn ${unresolvedWmfCount} slot công thức .wmf/.emf chưa điền LaTeX`;
        addQuestionIssue(partLabel, num, issue, true);
        missingMediaQuestions.push({
          partLabel, num, qid, type: 'wmf_emf', count: unresolvedWmfCount,
          reason: `${label}: ${issue} — bấm "Sửa slot lỗi" hoặc "Tự điền LaTeX" để chuẩn hóa.`
        });
      }
      // Kiểm tra riêng ảnh đồ thị thật bị thiếu (không nhầm với công thức LaTeX nội tuyến!)
      if (PTO.Math.mentionsFigureWithoutMedia(resolvedHtml)) {
        const issue = 'nhắc tới hình vẽ/đồ thị thật nhưng chưa thấy ảnh nhúng (PNG/JPG/SVG)';
        addQuestionIssue(partLabel, num, issue, false);
        const item = {
          partLabel, num, qid, type: 'missing_figure', count: 1,
          reason: `${partLabel} - Câu ${num}: ${issue}.`
        };
        missingMediaQuestions.push(item);
        missingRealFigureQuestions.push(item);
      }
    };

    p1.forEach((q, i) => {
      const combined = [q.text].concat((q.options || []).map((o) => o.text)).join(' ');
      inspectQuestionMedia('Phần I', i + 1, q.id, combined);
      if (!q.options || q.options.length < 4) {
        addQuestionIssue('Phần I', i + 1, `thiếu phương án (${(q.options || []).length}/4)`, false);
      }
      if (!q.answer) {
        missingAnswerCount++;
        addQuestionIssue('Phần I', i + 1, 'chưa có đáp án đúng', false);
      }
    });

    p2.forEach((q, i) => {
      const combined = [q.text].concat((q.statements || []).map((s) => s.text)).join(' ');
      inspectQuestionMedia('Phần II', i + 1, q.id, combined);
      if (!q.statements || q.statements.length !== 4) {
        addQuestionIssue('Phần II', i + 1, `thiếu ý Đúng/Sai (${(q.statements || []).length}/4 ý)`, false);
      }
      const missingKey = (q.statements || []).filter((s) => s.answer !== true && s.answer !== false).length;
      if (missingKey > 0) {
        missingAnswerCount++;
        addQuestionIssue('Phần II', i + 1, `còn ${missingKey} ý chưa có đáp án Đ/S`, false);
      }
    });

    p3.forEach((q, i) => {
      inspectQuestionMedia('Phần III', i + 1, q.id, q.text);
      if (!q.answer) {
        missingAnswerCount++;
        addQuestionIssue('Phần III', i + 1, 'chưa có đáp số trả lời ngắn', false);
      }
    });

    let p4Score = 0;
    p4.forEach((q, i) => {
      inspectQuestionMedia('Phần IV', i + 1, q.id, q.text);
      p4Score += Number(q.maxScore) || 0;
    });

    const importReport = (exam && exam._importReport) || null;
    const rawUnsupported = (hasValidDocxSession && importReport && Array.isArray(importReport.unsupportedImages))
      ? importReport.unsupportedImages
      : [];

    // Xóa các slot đã có LaTeX / override hợp lệ khỏi danh sách "slot .wmf/.emf chưa thay thế"
    const unresolvedSlotIds = new Set(
      allSlotsMeta
        .filter((s) => !(overridesMap[s.slotId] && overridesMap[s.slotId].value))
        .map((s) => s.slotId)
    );
    const unsupportedImages = rawUnsupported.filter((u) => {
      if (!u.slotId) return false;
      if (overridesMap[u.slotId] && overridesMap[u.slotId].value) return false;
      return unresolvedSlotIds.size === 0 ? false : unresolvedSlotIds.has(u.slotId);
    });

    const totalUnresolvedInQuestions = wmfGroupedByQuestion.reduce((s, item) => s + item.count, 0);
    const resolvedSlotCount = Math.max(0, rawWmfInQuestions - totalUnresolvedInQuestions);
    const autoFromImport = (importReport && Array.isArray(importReport.autoResolvedFormulaSlots))
      ? importReport.autoResolvedFormulaSlots.length
      : 0;
    const autoFromOverrides = allSlotsMeta.filter((s) => {
      const ov = overridesMap[s.slotId];
      return ov && ov.value && (ov.source === 'matched_file' || ov.source === 'xml_recovered' || ov.source === 'auto_latex_map' || ov.source === 'docx_inline_latex');
    }).length;
    const autoResolvedFormulaCount = Math.max(autoFromImport, autoFromOverrides);
    const manualResolvedWmfCount = allSlotsMeta.filter((s) => {
      const ov = overridesMap[s.slotId];
      return ov && ov.value && (ov.source === 'manual' || !ov.source);
    }).length;

    // Theo dõi các slot điền bằng AI (ai_assisted) chưa được giáo viên rà soát/duyệt
    const unreviewedAiSlots = allSlotsMeta.filter((s) => {
      const ov = overridesMap[s.slotId];
      return ov && ov.value && ov.source === 'ai_assisted' && ov.reviewed !== true;
    });
    const unreviewedAiSlotsCount = unreviewedAiSlots.length;
    const slotSourceBreakdown = {
      xml_recovered: autoFromImport + allSlotsMeta.filter((s) => overridesMap[s.slotId] && overridesMap[s.slotId].source === 'xml_recovered').length,
      matched_file: allSlotsMeta.filter((s) => overridesMap[s.slotId] && (overridesMap[s.slotId].source === 'matched_file' || overridesMap[s.slotId].source === 'auto_latex_map')).length,
      ai_assisted: allSlotsMeta.filter((s) => overridesMap[s.slotId] && overridesMap[s.slotId].source === 'ai_assisted').length,
      manual: manualResolvedWmfCount
    };

    // Tệp .wmf/.emf nằm ngoài câu hỏi (hoặc fallback OMML) KHÔNG bị tính vào lỗi chặn mở phòng!
    const orphanWmfCount = 0;
    const unattributedWmfCount = 0;
    const totalWmfErrors = totalUnresolvedInQuestions;

    const inlineFormulaStats = {
      ommlCount: (importReport && importReport.ommlConvertedCount) || 0,
      symCount: (importReport && importReport.symRecoveredCount) || 0,
      inlineLatexCount: inlineLatexCountInQuestions,
      autoResolvedWmfCount: autoResolvedFormulaCount,
      manualResolvedWmfCount,
      totalFormulaCount:
        ((importReport && importReport.ommlConvertedCount) || 0) +
        ((importReport && importReport.symRecoveredCount) || 0) +
        inlineLatexCountInQuestions +
        autoFromImport
    };

    const payloadBytes = estimateExamStorageBytes(exam);
    const quotaPercent = Math.round((payloadBytes / LOCALSTORAGE_LIMIT_BYTES) * 100);
    if (quotaPercent >= 80) {
      globalWarningsSet.add(`Dung lượng đề thi (${formatBytes(payloadBytes)}) chiếm ${quotaPercent}% giới hạn 5MB của localStorage — nên giảm độ phân giải đồ thị.`);
    }

    // Kiểm tra riêng ẢNH ĐỒ THỊ THẬT (png/jpg/jpeg/svg/webp/gif): chỉ báo lỗi đỏ/cam khi thật sự 0 byte, hỏng header hoặc không render được!
    const mediaInventory = buildExamMediaInventory(exam).map((item) => {
      const runtimeFailed = brokenRuntimeSet.has(item.fileName) || brokenRuntimeSet.has(`${item.questionId}:${item.index}`);
      const isZeroByte = item.bytes <= 0;
      const isCorrupt = !item.sizeOk || runtimeFailed;
      return Object.assign({}, item, {
        isZeroByte,
        runtimeFailed,
        broken: isZeroByte || isCorrupt
      });
    });
    const preservedOriginalImages = mediaInventory.filter((m) => m.preservedOriginal && !m.broken).length;
    const brokenRealImages = mediaInventory.filter((m) => m.broken);
    const invalidMediaItems = brokenRealImages;
    const expectedAnchoredRealFigures = (hasValidDocxSession && importReport && importReport.anchoredRealFigureCount > 0)
      ? importReport.anchoredRealFigureCount
      : 0;
    const droppedMediaCount = expectedAnchoredRealFigures > 0
      ? Math.max(0, expectedAnchoredRealFigures - mediaInventory.length)
      : 0;

    if (brokenRealImages.length > 0) {
      const detail = brokenRealImages.map((b) => `${b.questionId} (${b.fileName}: ${b.isZeroByte ? '0 byte' : 'không render được'})`).slice(0, 4).join(', ');
      globalWarningsSet.add(`Phát hiện ${brokenRealImages.length} ảnh đồ thị thật bị hỏng hoặc 0 byte: ${detail}.`);
    }
    if (droppedMediaCount > 0 && hasValidDocxSession) {
      globalWarningsSet.add(`Thiếu ${droppedMediaCount} ảnh đồ thị thật (PNG/JPG/SVG) đã neo trong document.xml nhưng chưa gắn vào câu hỏi.`);
    }

    const realMediaErrorsCount = brokenRealImages.length + missingRealFigureQuestions.length + droppedMediaCount;

    const pipelineMode = (exam && exam._pipelineMode) || (importReport && importReport.pipelineMode) || 'latex_normalized';
    const pipelineLabel = (exam && exam._pipelineLabel) || (importReport && importReport.pipelineLabel) || 'Luồng A: Giữ nguyên & chuẩn hóa LaTeX';
    // Chỉ chặn "Đủ dữ liệu mở phòng" khi thiếu/hỏng ảnh đồ thị thật hoặc còn slot .wmf/.emf CHƯA có LaTeX
    const isReadyToOpenRoom = totalQuestions > 0 && realMediaErrorsCount === 0 && totalWmfErrors === 0;

    const totalScore = Number((p1.length * sc.part1PerQ + p2.length * sc.part2PerQ + p3.length * sc.part3PerQ + p4Score).toFixed(2));

    // Tổng hợp danh sách warnings đã khử trùng lặp (mỗi câu tối đa 1 dòng gộp gọn)
    const warnings = Array.from(globalWarningsSet);
    questionIssuesMap.forEach((issueSet, qLabel) => {
      warnings.push(`${qLabel}: ${Array.from(issueSet).join('; ')}.`);
    });

    const nonWmfWarnings = Array.from(globalWarningsSet);
    nonWmfIssuesMap.forEach((issueSet, qLabel) => {
      nonWmfWarnings.push(`${qLabel}: ${Array.from(issueSet).join('; ')}.`);
    });

    return {
      examId,
      counts: { p1: p1.length, p2: p2.length, p3: p3.length, p4: p4.length, total: totalQuestions },
      imgCount,
      preservedOriginalImages,
      mediaInventory,
      brokenRealImages,
      invalidMediaItems,
      missingRealFigureQuestions,
      realMediaErrorsCount,
      droppedMediaCount,
      inlineFormulaStats,
      autoResolvedFormulaCount,
      unreviewedAiSlots,
      unreviewedAiSlotsCount,
      slotSourceBreakdown,
      structureRecovery: (exam && exam._structureRecovery) || { unprefixedQuestionsRecovered: 0, inlineAnswerTagsExtracted: 0, implicitPartSwitches: 0 },
      pipelineMode,
      pipelineLabel,
      isReadyToOpenRoom,
      totalScore,
      warnings,
      nonWmfWarnings,
      missingAnswerCount,
      missingMediaQuestions,
      unsupportedImages,
      wmfGroupedByQuestion,
      totalWmfErrors,
      resolvedSlotCount,
      totalErrorSlots: allSlotsMeta.length,
      errorSlots: allSlotsMeta,
      orphanWmfCount,
      unattributedWmfCount,
      payloadBytes,
      quotaPercent,
      importReport,
      answerKeySection: (exam && exam.answerKeySection) || null
    };
  }

  /**
   * AUTO-NORMALIZE PIPELINE THỐNG NHẤT (4 BƯỚC) CHO MỌI NGUỒN ĐỀ (.docx / .json / dán văn bản):
   * - Bước 1 (Đọc & tách media): giải nén .docx theo thứ tự neo document.xml, trích ảnh gốc kèm questionId/part
   * - Bước 2 (Phân luồng LaTeX): giữ nguyên LaTeX hợp lệ hoặc khôi phục OMML/Symbol từ XML (không bịa số/đáp án)
   * - Bước 3 (Tự phục hồi cấu trúc CV 7991): nhận diện Phần I–IV kể cả thiếu tiền tố "Câu X.", gom (ĐS: ...) & bảng đáp án
   * - Bước 4 (Bảo toàn đồ thị & slot .wmf/.emf): tách công thức nội tuyến khỏi ảnh đồ thị thật, chỉ báo lỗi thiếu/0 byte/hỏng
   * Trả về trọn bộ dữ liệu đồng bộ: exam, examPublic, answerKey, roomKeys, scoreConfig, wmfOverrides, validation, normalizationReport.
   */
  async function autoNormalizeExamInput(input, options) {
    const opts = options || {};
    const scoreConfig = opts.scoreConfig || { part1PerQ: 0.25, part2PerQ: 1.0, part3PerQ: 0.5 };
    const roomCode = String(opts.roomCode || '').trim().toUpperCase();
    let exam = null;
    let restoredOverrides = 0;
    let sourceKind = 'text';
    let sourceName = '';

    if (input && typeof input === 'object' && input.kind === 'docx' && input.file) {
      sourceKind = 'docx';
      sourceName = input.file.name || 'de_thi.docx';
      exam = await parseDocxFile(input.file, opts);
    } else if (input && typeof input === 'object' && input.kind === 'json') {
      sourceKind = 'json';
      sourceName = (input.file && input.file.name) || input.fileName || 'de_thi.json';
      const rawText = input.file ? await input.file.text() : (typeof input.text === 'string' ? input.text : JSON.stringify(input.data || {}));
      const parsed = JSON.parse(rawText);
      if (parsed.room && parsed.room.exam) {
        exam = normalizeExamObject(parsed.room.exam);
        if (parsed.room.title && !exam.title) exam.title = parsed.room.title;
      } else {
        exam = normalizeExamObject(parsed);
      }
      exam._pipelineMode = exam._pipelineMode || 'latex_normalized';
      exam._pipelineLabel = exam._pipelineLabel || 'Luồng A: Nạp JSON chuẩn hóa (Giữ nguyên LaTeX)';
      if (parsed.examId && !exam.examId) exam.examId = parsed.examId;

      const savedOverrides = parsed.wmfOverrides || (parsed.room && (parsed.room.wmfOverrides || parsed.room.slotOverrides)) || null;
      if (savedOverrides && typeof savedOverrides === 'object' && PTO.SlotOverrides) {
        const targetId = PTO.SlotOverrides.ensureExamId(exam);
        Object.keys(savedOverrides).forEach((sid) => {
          if (savedOverrides[sid] && savedOverrides[sid].value) {
            PTO.SlotOverrides.setSlotOverride(targetId, sid, savedOverrides[sid]);
            restoredOverrides++;
          }
        });
      }
      const savedKey = parsed.answerKey || (parsed.room && parsed.room.answerKey) || null;
      if (savedKey && PTO.Cv7991Parser && PTO.Cv7991Parser.applyQuickAnswersToExam) {
        try { PTO.Cv7991Parser.applyQuickAnswersToExam(exam, JSON.stringify(savedKey)); } catch (_) {}
      }
      const optRes = await optimizeExamImages(exam, {
        preserveOriginal: true,
        maxWidth: 1800,
        maxHeight: 1800,
        minBytesToCompress: 450 * 1024
      });
      buildExamMediaInventory(exam);
      exam._importReport = Object.assign(exam._importReport || {}, {
        sourceType: 'json',
        fileName: sourceName,
        pipelineMode: exam._pipelineMode,
        pipelineLabel: exam._pipelineLabel,
        extractedImages: optRes.count,
        originalImageBytes: optRes.originalBytes,
        optimizedImageBytes: optRes.optimizedBytes,
        unsupportedImages: []
      });
    } else {
      sourceKind = 'text';
      sourceName = 'Nội dung dán trực tiếp';
      const rawText = typeof input === 'string' ? input : (input && input.text ? input.text : '');
      exam = parseTextOrJson(rawText);
      exam._importReport = Object.assign(exam._importReport || {}, {
        sourceType: 'text',
        fileName: sourceName,
        pipelineMode: exam._pipelineMode || 'latex_normalized',
        pipelineLabel: exam._pipelineLabel || 'Luồng A: Giữ nguyên & chuẩn hóa LaTeX',
        unsupportedImages: []
      });
    }

    const examId = PTO.SlotOverrides ? PTO.SlotOverrides.ensureExamId(exam) : '';
    const wmfOverrides = (examId && PTO.SlotOverrides) ? PTO.SlotOverrides.getOverrides(examId) : {};
    const answerKey = (PTO.Cv7991Parser && PTO.Cv7991Parser.extractAnswerKeySnapshot)
      ? PTO.Cv7991Parser.extractAnswerKeySnapshot(exam)
      : { part1: [], part2: [], part3: [] };
    const examPublic = (PTO.Storage && PTO.Storage.stripExamForPublic)
      ? PTO.Storage.stripExamForPublic(exam)
      : null;
    const roomKeys = (PTO.Storage && PTO.Storage.extractTeacherPrivateKey)
      ? PTO.Storage.extractTeacherPrivateKey({ code: roomCode, scoring: scoreConfig, exam })
      : null;

    const validation = quickValidateExam(exam, scoreConfig, exam._importReport, opts.runtimeBrokenImgs);
    const sr = validation.structureRecovery || { unprefixedQuestionsRecovered: 0, inlineAnswerTagsExtracted: 0, implicitPartSwitches: 0 };
    const normalizationReport = {
      sourceKind,
      sourceName,
      normalizedAt: Date.now(),
      restoredOverrides,
      pipelineMode: validation.pipelineMode,
      pipelineLabel: validation.pipelineLabel,
      counts: validation.counts,
      preservedOriginalImages: validation.preservedOriginalImages,
      totalRealImages: validation.imgCount,
      realMediaErrorsCount: validation.realMediaErrorsCount,
      unresolvedWmfCount: validation.totalWmfErrors,
      autoResolvedFormulaCount: validation.autoResolvedFormulaCount,
      ommlConvertedCount: (exam._importReport && exam._importReport.ommlConvertedCount) || 0,
      symRecoveredCount: (exam._importReport && exam._importReport.symRecoveredCount) || 0,
      unprefixedQuestionsRecovered: sr.unprefixedQuestionsRecovered || 0,
      inlineAnswerTagsExtracted: sr.inlineAnswerTagsExtracted || 0,
      missingAnswerCount: validation.missingAnswerCount,
      isReadyToOpenRoom: validation.isReadyToOpenRoom
    };
    exam._normalizationReport = normalizationReport;

    return {
      exam,
      examDraft: exam,
      examPublic,
      answerKey,
      roomKeys,
      scoreConfig,
      wmfOverrides,
      validation,
      normalizationReport
    };
  }

  global.PTO.Parser = {
    LOCALSTORAGE_LIMIT_BYTES,
    formatBytes,
    isUnsupportedMetafileType,
    isRealFigureMediaFile,
    extractImageDimensionsFromBase64,
    buildExamMediaInventory,
    applyLatexFormulaMap,
    autoNormalizeExamInput,
    optimizeImageDataUrl,
    optimizeExamImages,
    estimateExamStorageBytes,
    createEmptyExam,
    normalizeExamObject,
    parseCv7991FromMammothHtml: runCv7991HtmlParser,
    parseDocxFile,
    parseTextOrJson,
    quickValidateExam
  };
})(window);
