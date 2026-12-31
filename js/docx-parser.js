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

  function getMetafileFormatLabel(contentType, fileName) {
    const combined = (String(contentType || '') + ' ' + String(fileName || '')).toLowerCase();
    if (combined.includes('emf')) return 'EMF';
    if (combined.includes('wmf')) return 'WMF';
    return 'WMF/EMF';
  }

  /**
   * Nén & tối ưu kích thước ảnh Data URL bằng Canvas trước khi lưu vào localStorage.
   * - Giữ nguyên ảnh SVG (vốn rất nhẹ và sắc nét).
   * - Tự co kích thước nếu ảnh vượt quá maxWidth / maxHeight (mặc định 1100px).
   * - Với ảnh PNG/JPG nặng (> 35KB), thử nén JPEG (nền trắng cho đồ thị/ảnh chụp)
   *   và chỉ thay thế nếu dung lượng sau nén thực sự nhỏ hơn ảnh gốc.
   */
  function optimizeImageDataUrl(dataUrl, options) {
    const opts = Object.assign({
      maxWidth: 1100,
      maxHeight: 1100,
      quality: 0.78,
      minBytesToCompress: 30 * 1024
    }, options || {});

    const originalBytes = estimateDataUrlBytes(dataUrl);
    if (!dataUrl || typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) {
      return Promise.resolve({ dataUrl, originalBytes, optimizedBytes: originalBytes, compressed: false });
    }
    // Bỏ qua SVG vì vector gọn nhẹ
    if (/^data:image\/svg\+xml/i.test(dataUrl)) {
      return Promise.resolve({ dataUrl, originalBytes, optimizedBytes: originalBytes, compressed: false });
    }
    // Nếu chạy ngoài môi trường DOM/Canvas (VD: unit test Node)
    if (typeof document === 'undefined' || typeof Image === 'undefined') {
      return Promise.resolve({ dataUrl, originalBytes, optimizedBytes: originalBytes, compressed: false });
    }

    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        try {
          let w = img.naturalWidth || img.width;
          let h = img.naturalHeight || img.height;
          if (!w || !h) {
            return resolve({ dataUrl, originalBytes, optimizedBytes: originalBytes, compressed: false });
          }

          const needsResize = w > opts.maxWidth || h > opts.maxHeight;
          if (!needsResize && originalBytes < opts.minBytesToCompress) {
            return resolve({ dataUrl, originalBytes, optimizedBytes: originalBytes, compressed: false, width: w, height: h });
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
          // Tô nền trắng để ảnh đồ thị PNG trong suốt không bị nền đen khi chuyển JPEG
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, w, h);
          ctx.imageSmoothingEnabled = true;
          ctx.imageSmoothingQuality = 'high';
          ctx.drawImage(img, 0, 0, w, h);

          // So sánh dung lượng JPEG và WebP (nếu trình duyệt hỗ trợ) rồi chọn bản nhỏ nhất
          const candidates = [canvas.toDataURL('image/jpeg', opts.quality)];
          try {
            const webp = canvas.toDataURL('image/webp', opts.quality);
            if (webp.startsWith('data:image/webp')) candidates.push(webp);
          } catch (_) {}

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
            width: w,
            height: h
          });
        } catch (err) {
          console.warn('Canvas optimize skipped:', err);
          resolve({ dataUrl, originalBytes, optimizedBytes: originalBytes, compressed: false });
        }
      };
      img.onerror = () => {
        resolve({ dataUrl, originalBytes, optimizedBytes: originalBytes, compressed: false, error: 'Không giải mã được ảnh' });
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
     BỘ CHUYỂN ĐỔI CÔNG THỨC WORD OMML (<m:oMath>) SANG LATEX ($...$ / $$...$$)
     + GIẢI NÉN KIỂM KÊ ẢNH TRONG word/media/ BẰNG JSZIP
     ------------------------------------------------------------------------ */
  function ommlNodeToLatex(node) {
    if (!node) return '';
    if (node.nodeType === 3) return node.nodeValue || '';
    if (node.nodeType !== 1) return '';

    const local = node.localName || node.nodeName.split(':').pop();
    const children = Array.from(node.childNodes || []);
    const joinChildren = (el) => Array.from((el || node).childNodes || []).map(ommlNodeToLatex).join('');
    const findChild = (name) => children.find((c) => c.nodeType === 1 && (c.localName || c.nodeName.split(':').pop()) === name);

    switch (local) {
      case 't':
        return (node.textContent || '')
          .replace(/×/g, '\\times ')
          .replace(/·/g, '\\cdot ')
          .replace(/±/g, '\\pm ')
          .replace(/≤/g, '\\le ')
          .replace(/≥/g, '\\ge ')
          .replace(/≠/g, '\\ne ')
          .replace(/∞/g, '\\infty ')
          .replace(/→/g, '\\to ');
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
          if (begEl && begEl.getAttribute('m:val')) beg = begEl.getAttribute('m:val');
          if (endEl && endEl.getAttribute('m:val')) end = endEl.getAttribute('m:val');
        }
        const inner = children
          .filter((c) => c.nodeType === 1 && (c.localName || '') === 'e')
          .map(joinChildren)
          .join(', ');
        return `\\left${beg}${inner}\\right${end}`;
      }
      case 'nary': {
        const pr = findChild('naryPr');
        let chr = '\\sum';
        if (pr) {
          const chrEl = Array.from(pr.childNodes).find((c) => (c.localName || '') === 'chr');
          const v = chrEl ? (chrEl.getAttribute('m:val') || '') : '';
          if (v === '∫') chr = '\\int';
          else if (v === '∏') chr = '\\prod';
        }
        const sub = joinChildren(findChild('sub')).trim();
        const sup = joinChildren(findChild('sup')).trim();
        const e = joinChildren(findChild('e')).trim();
        return `${chr}${sub ? '_{' + sub + '}' : ''}${sup ? '^{' + sup + '}' : ''} ${e}`;
      }
      case 'acc': {
        const pr = findChild('accPr');
        const e = joinChildren(findChild('e')).trim();
        let sym = '\\vec';
        if (pr) {
          const chrEl = Array.from(pr.childNodes).find((c) => (c.localName || '') === 'chr');
          const v = chrEl ? (chrEl.getAttribute('m:val') || '') : '';
          if (v === '¯' || v === '̄') sym = '\\overline';
          else if (v === '^' || v === '̂') sym = '\\hat';
        }
        return `${sym}{${e}}`;
      }
      case 'rPr':
      case 'ctrlPr':
      case 'fPr':
      case 'radPr':
      case 'dPr':
      case 'naryPr':
      case 'accPr':
      case 'oMathParaPr':
        return '';
      default:
        return joinChildren(node);
    }
  }

  /**
   * Dùng JSZip giải nén .docx để:
   * - Kiểm kê toàn bộ ảnh trong word/media/ (đặc biệt phát hiện .wmf / .emf của MathType cũ)
   * - Chuyển công thức Word OMML (<m:oMath>) sang LaTeX ($...$ / $$...$$) trước khi mammoth chuyển HTML
   */
  async function inspectAndPreprocessDocxWithJSZip(arrayBuffer) {
    const zipReport = {
      mediaFiles: [],
      zipUnsupportedFiles: [],
      ommlConvertedCount: 0
    };

    if (typeof global.JSZip === 'undefined') {
      return { buffer: arrayBuffer, zipReport };
    }

    try {
      const zip = await global.JSZip.loadAsync(arrayBuffer);

      // 1. Kiểm kê thư mục word/media/
      zip.forEach((relPath, zipEntry) => {
        if (!zipEntry.dir && /^word\/media\//i.test(relPath)) {
          const name = relPath.split('/').pop();
          const ext = (name.split('.').pop() || '').toLowerCase();
          zipReport.mediaFiles.push({ path: relPath, name, ext });
          if (ext === 'wmf' || ext === 'emf') {
            zipReport.zipUnsupportedFiles.push({
              name,
              path: relPath,
              format: ext.toUpperCase(),
              contentType: ext === 'emf' ? 'image/x-emf' : 'image/x-wmf'
            });
          }
        }
      });

      // 2. Chuyển Word OMML -> LaTeX
      const docFile = zip.file('word/document.xml');
      if (!docFile) return { buffer: arrayBuffer, zipReport };

      const xmlText = await docFile.async('string');
      if (!xmlText.includes('oMath')) return { buffer: arrayBuffer, zipReport };

      const parser = new DOMParser();
      const xmlDoc = parser.parseFromString(xmlText, 'application/xml');
      if (xmlDoc.getElementsByTagName('parsererror').length > 0) {
        return { buffer: arrayBuffer, zipReport };
      }

      const allMath = [];
      const walk = (el) => {
        if (!el || el.nodeType !== 1) return;
        const ln = el.localName || el.nodeName.split(':').pop();
        if (ln === 'oMathPara' || ln === 'oMath') {
          allMath.push({ node: el, isBlock: ln === 'oMathPara' });
          return;
        }
        Array.from(el.childNodes).forEach(walk);
      };
      walk(xmlDoc.documentElement);

      if (allMath.length === 0) return { buffer: arrayBuffer, zipReport };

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
        }
      });

      const serializer = new XMLSerializer();
      zip.file('word/document.xml', serializer.serializeToString(xmlDoc));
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
   * Đọc & trích xuất đề thi từ file .docx bằng JSZip + mammoth.js (convertImage) + nén ảnh Canvas
   */
  async function parseDocxFile(file) {
    if (typeof global.mammoth === 'undefined') {
      throw new Error('Thư viện mammoth.js chưa tải được (kiểm tra kết nối mạng lần đầu hoặc dùng định dạng .json).');
    }

    const rawBuf = await file.arrayBuffer();
    const { buffer: patchedBuf, zipReport } = await inspectAndPreprocessDocxWithJSZip(rawBuf);

    const importReport = {
      sourceType: 'docx',
      fileName: file.name,
      importedAt: Date.now(),
      extractedImages: 0,
      compressedImages: 0,
      originalImageBytes: 0,
      optimizedImageBytes: 0,
      ommlConvertedCount: zipReport.ommlConvertedCount,
      unsupportedImages: [], // Danh sách ảnh .wmf / .emf phát hiện qua image.contentType & JSZip
      zipMediaCount: zipReport.mediaFiles.length
    };

    let imageOrder = 0;

    const result = await global.mammoth.convertToHtml(
      { arrayBuffer: patchedBuf },
      {
        convertImage: global.mammoth.images.imgElement(async function (image) {
          imageOrder++;
          const ct = String(image.contentType || 'application/octet-stream').toLowerCase();

          // 1. Kiểm tra định dạng .wmf / .emf (thường do MathType cũ tạo ra) -> gắn slotId ổn định + mediaHash
          if (isUnsupportedMetafileType(ct)) {
            const fmt = getMetafileFormatLabel(ct);
            const idx = importReport.unsupportedImages.length + 1;
            const slotId = `${fmt.toLowerCase()}-${idx}`;
            let mediaHash = '';
            try {
              const rawB64 = await image.read('base64');
              if (PTO.SlotOverrides && rawB64) mediaHash = PTO.SlotOverrides.fastHash(rawB64);
            } catch (_) {}

            importReport.unsupportedImages.push({
              index: idx,
              slotId,
              orderInDoc: imageOrder,
              format: fmt,
              contentType: ct,
              mediaHash,
              advice: `Slot [${slotId}] có định dạng .${fmt.toLowerCase()} (${ct}) — thường do MathType cũ. Bấm "Sửa slot lỗi" để thay bằng LaTeX hoặc ảnh PNG.`
            });
            // Trả về thẻ sentinel để thay bằng badge 1 dòng gọn gàng mang đủ metadata
            return {
              src: 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7',
              alt: `__PTO_UNSUPPORTED_MEDIA__|${slotId}|${fmt}|${ct}|${mediaHash}`
            };
          }

          // 2. Chuyển PNG/JPG/GIF/WEBP sang Base64 Data URL & nén tối ưu bằng Canvas
          const base64 = await image.read('base64');
          const safeType = ct.startsWith('image/') ? ct : 'image/png';
          const rawDataUrl = `data:${safeType};base64,${base64}`;
          const opt = await optimizeImageDataUrl(rawDataUrl, {
            maxWidth: 1100,
            maxHeight: 1100,
            quality: 0.78
          });

          importReport.extractedImages++;
          importReport.originalImageBytes += opt.originalBytes;
          importReport.optimizedImageBytes += opt.optimizedBytes;
          if (opt.compressed) importReport.compressedImages++;

          return {
            src: opt.dataUrl,
            class: 'exam-media-img',
            alt: `Hình minh họa #${importReport.extractedImages}`,
            style: 'display:block;margin:10px auto;max-width:100%;height:auto;'
          };
        })
      }
    );

    // Bổ sung các file .wmf/.emf nằm trong word/media/ nếu mammoth bỏ qua không gọi convertImage
    if (zipReport.zipUnsupportedFiles.length > importReport.unsupportedImages.length) {
      const existingCount = importReport.unsupportedImages.length;
      zipReport.zipUnsupportedFiles.slice(existingCount).forEach((zf) => {
        const idx = importReport.unsupportedImages.length + 1;
        importReport.unsupportedImages.push({
          index: idx,
          fileName: zf.name,
          format: zf.format,
          contentType: zf.contentType,
          advice: `Tệp nhúng "${zf.name}" (${zf.format}) trong word/media/ không hiển thị được trên trình duyệt. Hãy chuyển MathType sang LaTeX hoặc xuất hình sang PNG.`
        });
      });
    }

    // Thay các thẻ sentinel bằng badge 1 dòng gọn (không làm vỡ layout A/B/C/D) mang đủ slotId, contentType, mediaHash
    let htmlOutput = result.value || '';
    htmlOutput = htmlOutput.replace(
      /<img\b[^>]*alt=["']__PTO_UNSUPPORTED_MEDIA__\|([^|"']+)\|([^|"']+)\|([^|"']*)\|?([^"']*)["'][^>]*\/?>/gi,
      (_, slotId, fmt, ct, hash) => {
        const cleanSlot = slotId.includes('-') ? slotId : `${fmt.toLowerCase()}-${slotId}`;
        return `<span class="missing-media-badge" data-missing-media="${fmt}" data-slot-id="${PTO.Math.escapeHtml(cleanSlot)}" data-content-type="${PTO.Math.escapeHtml(ct)}" data-media-hash="${PTO.Math.escapeHtml(hash || '')}" title="Lỗi .${fmt.toLowerCase()} (${PTO.Math.escapeHtml(ct)}) — bấm Sửa slot lỗi để thay bằng LaTeX hoặc PNG">⚠️ [${PTO.Math.escapeHtml(cleanSlot)}]</span>`;
      }
    );

    const titleFallback = file.name.replace(/\.docx$/i, '');
    const parsedResult = runCv7991HtmlParser(htmlOutput, titleFallback);
    const exam = parsedResult.exam;
    exam._importReport = importReport;
    exam._parserWarnings = parsedResult.warnings || [];
    if (PTO.SlotOverrides) {
      PTO.SlotOverrides.ensureExamId(exam);
      PTO.SlotOverrides.extractExamErrorSlots(exam);
    }
    return exam;
  }

  /**
   * Phân tích văn bản hoặc JSON dán trực tiếp (dùng lại parseCv7991FromMammothHtml)
   */
  function parseTextOrJson(rawText) {
    const trimmed = String(rawText || '').trim();
    if (!trimmed) throw new Error('Nội dung đang trống.');

    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      const parsed = JSON.parse(trimmed);
      return normalizeExamObject(parsed);
    }

    const htmlFromLines = trimmed
      .split(/\r?\n/)
      .map((line) => `<p>${line.trim()}</p>`)
      .join('\n');
    const parsedResult = runCv7991HtmlParser(htmlFromLines, 'Đề thi nhập từ văn bản');
    return parsedResult.exam;
  }

  /**
   * Kiểm tra nhanh toàn diện đề thi trước khi mở phòng:
   * - Số câu 4 phần, tổng điểm
   * - Số ảnh trích xuất thành công
   * - Gom nhóm ảnh lỗi .wmf / .emf theo từng câu (tổng số ảnh lỗi/câu thay vì liệt kê rời #1..#N)
   * - Khử trùng lặp warnings cho cùng một câu/phần
   * - Đếm số câu thiếu đáp án (Phần I, II, III) & dung lượng localStorage so với 5MB
   */
  function quickValidateExam(exam, scoring, rawDocxMeta) {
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
        unsupportedImages: [],
        wmfGroupedByQuestion: [],
        totalWmfErrors: 0,
        resolvedSlotCount: 0,
        totalErrorSlots: 0,
        errorSlots: [],
        orphanWmfCount: 0,
        unattributedWmfCount: 0,
        payloadBytes: 0,
        quotaPercent: 0,
        importReport: hasValidDocxSession ? effectiveDocxMeta : null,
        answerKeySection: null
      };
    }

    const examId = (exam && PTO.SlotOverrides) ? PTO.SlotOverrides.ensureExamId(exam) : '';
    const allSlotsMeta = (exam && PTO.SlotOverrides) ? PTO.SlotOverrides.extractExamErrorSlots(exam) : [];
    const overridesMap = (examId && PTO.SlotOverrides) ? PTO.SlotOverrides.getOverrides(examId) : {};
    const resolveHtml = (html) => (PTO.SlotOverrides ? PTO.SlotOverrides.resolveExamHtml(examId, html, overridesMap) : (html || ''));

    let imgCount = 0;
    let missingAnswerCount = 0;
    let rawWmfInQuestions = 0;
    const missingMediaQuestions = [];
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
      // Giải mã overrides trước khi kiểm tra cảnh báo -> slot đã thay hợp lệ sẽ tự hết cảnh báo!
      const resolvedHtml = resolveHtml(rawCombinedHtml);
      const validImgs = PTO.Math.countEmbeddedMedia(resolvedHtml);
      const unresolvedWmfCount = PTO.Math.countMissingMediaMarkers(resolvedHtml);
      imgCount += validImgs;

      if (unresolvedWmfCount > 0) {
        const label = `${partLabel} - Câu ${num}`;
        wmfGroupedByQuestion.push({ partLabel, num, qid, count: unresolvedWmfCount, label });
        const issue = `chứa ${unresolvedWmfCount} ảnh/công thức lỗi .wmf/.emf`;
        addQuestionIssue(partLabel, num, issue, true);
        missingMediaQuestions.push({
          partLabel, num, qid, type: 'wmf_emf', count: unresolvedWmfCount,
          reason: `${label}: ${issue} — bấm "Sửa slot lỗi" để thay bằng LaTeX hoặc PNG.`
        });
      } else if (PTO.Math.mentionsFigureWithoutMedia(resolvedHtml)) {
        const issue = 'nhắc tới hình vẽ/đồ thị nhưng chưa thấy ảnh nhúng';
        addQuestionIssue(partLabel, num, issue, false);
        missingMediaQuestions.push({
          partLabel, num, qid, type: 'missing_figure', count: 1,
          reason: `${partLabel} - Câu ${num}: ${issue}.`
        });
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
    const unsupportedImages = (hasValidDocxSession && importReport && Array.isArray(importReport.unsupportedImages))
      ? importReport.unsupportedImages
      : [];

    const totalUnresolvedInQuestions = wmfGroupedByQuestion.reduce((s, item) => s + item.count, 0);
    const resolvedSlotCount = Math.max(0, rawWmfInQuestions - totalUnresolvedInQuestions);
    // Chỉ tính orphanWmfCount khi đang có phiên parse .docx hợp lệ (rawDocxMeta.fileName tồn tại)
    const orphanWmfCount = hasValidDocxSession ? Math.max(0, unsupportedImages.length - rawWmfInQuestions) : 0;
    const unattributedWmfCount = orphanWmfCount;
    const totalWmfErrors = totalUnresolvedInQuestions + orphanWmfCount;

    if (orphanWmfCount > 0 && hasValidDocxSession && wmfGroupedByQuestion.length === 0) {
      globalWarningsSet.add(`Phát hiện ${orphanWmfCount} tệp ảnh .wmf/.emf (MathType cũ) nằm ngoài câu hỏi trong "${effectiveDocxMeta.fileName}".`);
    }

    const payloadBytes = estimateExamStorageBytes(exam);
    const quotaPercent = Math.round((payloadBytes / LOCALSTORAGE_LIMIT_BYTES) * 100);
    if (quotaPercent >= 80) {
      globalWarningsSet.add(`Dung lượng đề thi (${formatBytes(payloadBytes)}) chiếm ${quotaPercent}% giới hạn 5MB của localStorage — nên giảm độ phân giải đồ thị.`);
    }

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

  global.PTO.Parser = {
    LOCALSTORAGE_LIMIT_BYTES,
    formatBytes,
    isUnsupportedMetafileType,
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
