/* ==========================================================================
   src/cv7991Parser.js
   Bộ tách đề thi chuẩn Công văn 7991 (Môn Vật lí - THPT) từ HTML của mammoth.js:
   - Sử dụng DOMParser + Regex để phân tách chính xác 4 phần:
     * part1: Trắc nghiệm 4 lựa chọn (A., B., C., D.)
     * part2: Đúng/Sai (a), b), c), d))
     * part3: Trả lời ngắn
     * part4: Tự luận
   - Giữ nguyên thẻ <img> Base64 / đồ thị SVG và công thức $...$ / $$...$$
   - Tự động tách riêng phần ĐÁP ÁN / HƯỚNG DẪN CHẤM ở cuối file (nếu có) và tự khớp đáp án vào từng câu
   - Trả về danh sách warnings chi tiết (thiếu phương án, thiếu ý Đ/S, ảnh WMF/EMF, nghi thiếu hình...)
   ========================================================================== */
(function (global) {
  'use strict';

  global.PTO = global.PTO || {};

  function getPlainText(html) {
    if (!html) return '';
    // Chèn khoảng trắng giữa các ô bảng / đoạn / dòng để tránh dính chữ (VD: "ĐỀ THAM KHẢOĐỀ SỐ 101")
    const spacedHtml = String(html)
      .replace(/<br\s*\/?>/gi, ' ')
      .replace(/<\/(p|div|td|th|tr|li|h[1-6])>/gi, '</$1> ');
    if (typeof DOMParser !== 'undefined') {
      try {
        const doc = new DOMParser().parseFromString('<div>' + spacedHtml + '</div>', 'text/html');
        return (doc.body.textContent || '').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim();
      } catch (_) {}
    }
    return spacedHtml.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/gi, ' ').replace(/\s+/g, ' ').trim();
  }

  /**
   * Trích xuất tiêu đề/mô tả từ bảng hoặc đoạn đầu file .docx,
   * tách rõ các dòng/ô bảng bằng " • " để không bị dính chữ (VD: "ĐỀ THAM KHẢO • ĐỀ SỐ 101").
   */
  function formatHeaderBlockText(html) {
    if (!html) return '';
    const marked = String(html)
      .replace(/<br\s*\/?>/gi, ' ||| ')
      .replace(/<\/(p|div|td|th|tr|li|h[1-6])>/gi, ' ||| </$1>');
    let raw = '';
    if (typeof DOMParser !== 'undefined') {
      try {
        const doc = new DOMParser().parseFromString('<div>' + marked + '</div>', 'text/html');
        raw = doc.body.textContent || '';
      } catch (_) {
        raw = marked.replace(/<[^>]+>/g, ' ');
      }
    } else {
      raw = marked.replace(/<[^>]+>/g, ' ');
    }
    const segments = raw
      .replace(/\u00A0/g, ' ')
      .split('|||')
      .map((s) => s.replace(/\s+/g, ' ').trim())
      .filter(Boolean);
    // Loại bỏ các đoạn trùng liên tiếp
    const dedup = [];
    segments.forEach((seg) => {
      if (dedup[dedup.length - 1] !== seg) dedup.push(seg);
    });
    return dedup.join(' • ');
  }

  function detectPartHeading(plain) {
    const t = plain.toUpperCase().replace(/\s+/g, ' ').trim();
    if (!t || t.length > 160) return null;

    // Phần IV: hỗ trợ "Phần IV", "Phần 4", "IV.", "IV:", "IV)", "IV -", "Tự luận", "B. Tự luận", "4. Tự luận"
    if (
      /^PH[ẦA]N\s*(IV|4)\b/.test(t) ||
      /^IV\s*[.):\-–—]\s*/.test(t) ||
      /^IV$/.test(t) ||
      /^(?:PH[ẦA]N\s*[A-D]\s*[.):\-–—]?\s*|[A-D]\s*[.)]\s*|\d+\s*[.)]\s*)?TỰ\s*LUẬN\b/.test(t)
    ) {
      return 'part4';
    }

    // Phần III: "Phần III", "Phần 3", "III.", "Trả lời ngắn"
    if (
      /^PH[ẦA]N\s*(III|3)\b/.test(t) ||
      /^III\s*[.):\-–—]\s*/.test(t) ||
      /^III$/.test(t) ||
      /^(?:CÂU\s*TRẮC\s*NGHIỆM\s*)?TRẢ\s*LỜI\s*NGẮN\b/.test(t)
    ) {
      return 'part3';
    }

    // Phần II: "Phần II", "Phần 2", "II.", "Đúng/Sai"
    if (
      /^PH[ẦA]N\s*(II|2)\b/.test(t) ||
      /^II\s*[.):\-–—]\s*/.test(t) ||
      /^II$/.test(t) ||
      /^(?:CÂU\s*TRẮC\s*NGHIỆM\s*)?ĐÚNG\s*[/\-\s]*SAI\b/.test(t)
    ) {
      return 'part2';
    }

    // Phần I: "Phần I", "Phần 1", "I. Trắc nghiệm..."
    if (
      /^PH[ẦA]N\s*(I|1)\b/.test(t) ||
      /^I\s*[.):\-–—]\s*(?:TRẮC\s*NGHIỆM|CÂU\s*TRẮC\s*NGHIỆM|NHIỀU\s*PHƯƠNG\s*ÁN)/.test(t)
    ) {
      return 'part1';
    }

    return null;
  }

  /**
   * Nhận diện tiêu đề tách riêng phần ĐÁP ÁN / HƯỚNG DẪN CHẤM ở cuối file .docx
   */
  function isTrailingAnswerSectionHeading(plain) {
    const t = plain.toUpperCase().replace(/\s+/g, ' ').trim();
    if (!t || t.length > 90) return false;
    return (
      /^(BẢNG\s*)?ĐÁP\s*ÁN(\s*(VÀ|&|\-|–)\s*(HƯỚNG\s*DẪN\s*CHẤM|THANG\s*ĐIỂM|LỜI\s*GIẢI))?\s*:?$/.test(t) ||
      /^HƯỚNG\s*DẪN\s*CHẤM(\s*(VÀ|&|\-|–)\s*(ĐÁP\s*ÁN|BIỂU\s*ĐIỂM|THANG\s*ĐIỂM))?\s*:?$/.test(t) ||
      /^ĐÁP\s*ÁN\s*CHI\s*TIẾT\s*:?$/.test(t) ||
      /^ĐÁP\s*ÁN\s*ĐỀ\s*/.test(t)
    );
  }

  function isSectionInstructionLine(plain) {
    const t = String(plain || '').replace(/\s+/g, ' ').trim();
    if (!t) return true;
    return (
      /^(?:Thí\s*sinh|Học\s*sinh)\s*(?:trả\s*lời|làm\s*bài|chọn)/i.test(t) ||
      /^Mỗi\s*câu\s*(?:hỏi\s*)?(?:thí\s*sinh|học\s*sinh)?/i.test(t) ||
      /^Trong\s*mỗi\s*ý\s*a\)/i.test(t) ||
      /^(?:Ghi\s*chú|Lưu\s*ý|Hướng\s*dẫn)\s*[:\-]/i.test(t) ||
      /^(?:Thời\s*gian\s*làm\s*bài|Mã\s*đề|Họ\s*(?:và\s*)?tên|Sở\s*GD|Trường\s*THPT|Đề\s*thi\s*gồm)/i.test(t)
    );
  }

  /**
   * Bóc tách thẻ đáp án nội tuyến kiểu (ĐS: 60), [ĐS: 1,25], (Đáp số: -0,5), (ĐA: C), (ĐS: Đ-S-Đ-Đ)
   * ra khỏi HTML câu hỏi để học sinh không thấy đáp án, đồng thời trả về giá trị đáp án sạch.
   */
  function extractInlineAnswerTagFromHtml(html) {
    if (!html || typeof html !== 'string') return { cleanedHtml: html || '', answerRaw: '' };
    const tagRegex = /\s*(?:<(?:strong|b|em|i|span)[^>]*>\s*)*[\[(]\s*(?:ĐS|Đáp\s*số|ĐA|Đáp\s*án|Answer|Key)\s*[:=\-]\s*([^\]\)]+?)\s*[\])](?:\s*<\/(?:strong|b|em|i|span)>)*\s*\.?\s*$/i;
    const m = html.match(tagRegex);
    if (!m) return { cleanedHtml: html, answerRaw: '' };
    const answerRaw = getPlainText(m[1]).trim();
    const cleanedHtml = html.slice(0, m.index).trim();
    return { cleanedHtml, answerRaw };
  }

  function applyAnswerValueToQuestion(qObj, rawVal) {
    if (!qObj || !rawVal) return false;
    const val = String(rawVal).trim();
    if (!val) return false;
    if (qObj.part === 'part1') {
      const letter = val.match(/[A-D]/i);
      if (letter) { qObj.answer = letter[0].toUpperCase(); return true; }
    } else if (qObj.part === 'part2') {
      const vals = extractTrueFalseTokens(val);
      if (vals.length > 0) {
        vals.slice(0, 4).forEach((boolVal, idx) => {
          if (qObj.statements[idx]) qObj.statements[idx].answer = boolVal;
        });
        if (!qObj.statements.length) qObj.pendingPart2Answers = vals.slice(0, 4);
        return true;
      }
    } else if (qObj.part === 'part3') {
      const clean = normalizeShortAnswerKey(val);
      if (clean) { qObj.answer = clean; return true; }
    } else if (qObj.part === 'part4') {
      qObj.rubric += (qObj.rubric ? '\n' : '') + val;
      qObj.inRubric = true;
      return true;
    }
    return false;
  }

  function lookaheadBlocks(blocks, startIdx, maxLook, predicate) {
    let checked = 0;
    for (let k = startIdx; k < blocks.length && checked < maxLook; k++) {
      const p = getPlainText(blocks[k].html);
      if (!p) continue;
      if (detectPartHeading(p) || isTrailingAnswerSectionHeading(p) || isEndOfExamMarker(p)) return false;
      if (predicate(p, blocks[k])) return true;
      checked++;
    }
    return false;
  }

  function isEndOfExamMarker(plain) {
    const t = plain.toUpperCase().replace(/\s+/g, ' ').trim();
    return /^[-–—*\s]*HẾT[-–—*\s]*$/.test(t) || /^[-–—*\s]*HẾT\s*ĐỀ[-–—*\s]*$/.test(t);
  }

  /**
   * Chuyển rawHtml từ mammoth.js thành danh sách các khối (blocks) nhờ DOMParser
   */
  function extractBlocksWithDomParser(rawHtml) {
    const htmlStr = String(rawHtml || '');
    const blocks = [];

    if (typeof DOMParser !== 'undefined') {
      try {
        const parser = new DOMParser();
        const doc = parser.parseFromString(htmlStr, 'text/html');
        const body = doc && doc.body;
        if (body) {
          Array.from(body.childNodes).forEach((node) => {
            if (node.nodeType === 1) {
              const tag = node.tagName.toLowerCase();
              if (tag === 'ol' || tag === 'ul') {
                Array.from(node.children).forEach((li) => {
                  blocks.push({ tag: 'li', html: li.innerHTML, outerHtml: li.outerHTML });
                });
              } else if (tag === 'table') {
                blocks.push({ tag: 'table', html: node.outerHTML, outerHtml: node.outerHTML, element: node });
              } else if (tag === 'div' && node.children.length > 0 && !node.querySelector('img, svg') && node.children.length > 1) {
                Array.from(node.children).forEach((ch) => {
                  blocks.push({ tag: ch.tagName.toLowerCase(), html: ch.innerHTML, outerHtml: ch.outerHTML });
                });
              } else {
                blocks.push({ tag, html: node.innerHTML, outerHtml: node.outerHTML });
              }
            } else if (node.nodeType === 3 && node.nodeValue && node.nodeValue.trim()) {
              const txt = node.nodeValue.trim();
              blocks.push({ tag: 'p', html: txt, outerHtml: '<p>' + txt + '</p>' });
            }
          });
          return blocks;
        }
      } catch (_) {}
    }

    // Fallback khi chạy ngoài trình duyệt (VD: kiểm thử Node không có DOMParser)
    const stripped = htmlStr.replace(/\r/g, '');
    if (/<(p|li|div|h[1-6]|tr|table)\b/i.test(stripped)) {
      const regex = /<(p|li|h[1-6]|table)\b[^>]*>([\s\S]*?)<\/\1>/gi;
      let m;
      while ((m = regex.exec(stripped)) !== null) {
        const tag = m[1].toLowerCase();
        blocks.push({
          tag,
          html: tag === 'table' ? m[0] : m[2],
          outerHtml: m[0]
        });
      }
      if (blocks.length > 0) return blocks;
    }

    stripped.split('\n').forEach((line) => {
      const t = line.trim();
      if (t) blocks.push({ tag: 'p', html: t, outerHtml: '<p>' + t + '</p>' });
    });
    return blocks;
  }

  /**
   * Tách nhiều đáp án A. ... B. ... C. ... D. ... nằm trên cùng 1 dòng hoặc từng dòng riêng
   */
  function extractPart1OptionsFromHtml(html, plain) {
    if (!/(^|\s)\*?[A-D]\s*[.)]\s*/.test(plain)) return null;
    const regex = /(?:^|\s|<br\s*\/?>|<\/?(?:strong|b|u|em|span)[^>]*>)(\*?\s*([A-D])\s*[.)])(?=\s|&nbsp;|<|\$|$)/g;
    const matches = [];
    let m;
    while ((m = regex.exec(html)) !== null) {
      matches.push({
        index: m.index,
        fullLen: m[0].length,
        marker: m[1],
        key: m[2].toUpperCase(),
        isMarked: m[1].includes('*') || /<(?:strong|b|u)\b/i.test(m[0])
      });
    }
    if (matches.length === 0) return null;
    if (matches.length === 1 && !/^\s*\*?[A-D]\s*[.)]/i.test(plain)) return null;

    const results = [];
    for (let i = 0; i < matches.length; i++) {
      const start = matches[i].index + matches[i].fullLen;
      let end = i + 1 < matches.length ? matches[i + 1].index : html.length;
      if (i + 1 < matches.length) {
        // Nếu match kế tiếp bắt đầu bằng thẻ đóng (VD: </span> trước "B."), giữ nguyên thẻ đóng thuộc về phương án trước!
        const nextPrefix = html.slice(matches[i + 1].index, matches[i + 1].index + matches[i + 1].fullLen);
        const closingLead = nextPrefix.match(/^(<\/(?:strong|b|u|em|span)>)/i);
        if (closingLead) end += closingLead[1].length;
      }
      const content = html
        .slice(start, end)
        // Chỉ bỏ khoảng trắng & thẻ ĐÓNG thừa sau nhãn "A." (tuyệt đối KHÔNG xóa thẻ mở <span data-missing-media...>)
        .replace(/^(?:&nbsp;|\s|<\/(?:strong|b|u|em|span)>)+/i, '')
        .trim();
      results.push({ key: matches[i].key, text: content, isMarked: matches[i].isMarked });
    }
    return results;
  }

  /**
   * Chuẩn hóa ký tự Ð (U+00D0 - Latin Capital Eth hay gặp trong font cũ/Word) -> Đ (U+0110)
   */
  function normalizeVietnameseD(str) {
    return String(str || '').replace(/[\u00D0\u00F0\u0111]/g, 'Đ');
  }

  /**
   * Kiểm tra xem chuỗi HTML/text có chứa công thức LaTeX hợp lệ hay không
   * ($...$, $$...$$, \circ, \text{}, \frac{}{}, \cdot)
   */
  function hasValidLatexMarkup(raw) {
    const s = String(raw || '');
    if (!s) return false;
    return (
      /\$\$[\s\S]+?\$\$/.test(s) ||
      /(?<!\\)\$(?!\s)([^$\r\n]+?)(?<!\s)\$/.test(s) ||
      /\\(?:frac\s*\{|text\s*\{|circ\b|cdot\b|sqrt\s*[\[{]|pi\b|omega\b|Omega\b|Delta\b|times\b|pm\b|le\b|ge\b|approx\b)/.test(s)
    );
  }

  /**
   * Chuẩn hóa nhẹ phần chữ ngoài thẻ HTML và ngoài công thức LaTeX ($...$, $$...$$):
   * - Tuyệt đối GIỮ NGUYÊN toàn bộ công thức LaTeX ($...$, $$...$$, \circ, \text{}, \frac{}{}, \cdot)
   * - Tuyệt đối GIỮ NGUYÊN toàn bộ thẻ HTML (<img>, <span data-missing-media>, ...)
   * - Chuẩn hóa dấu phẩy thập phân ("1 , 5" -> "1,5"), khoảng trắng đơn vị ("20  °C" -> "20 °C", "100  cm" -> "100 cm"),
   *   ký tự Ð/ð -> Đ (tránh lỗi font cũ) và bỏ khoảng trắng thừa liên tiếp.
   */
  function normalizePlainOutsideLatex(textSegment) {
    if (!textSegment) return '';
    // Tách theo khối công thức $$...$$ hoặc $...$ để không bao giờ sửa bên trong LaTeX
    const parts = String(textSegment).split(/(\$\$[\s\S]*?\$\$|\$[^$\r\n]+?\$)/g);
    for (let i = 0; i < parts.length; i++) {
      const seg = parts[i];
      if (!seg) continue;
      if (seg.startsWith('$') && seg.endsWith('$')) {
        // Giữ nguyên công thức LaTeX, chỉ chuẩn hóa ký tự dấu trừ unicode nếu lọt vào
        continue;
      }
      parts[i] = seg
        .replace(/\u00A0/g, ' ')
        .replace(/[\u00D0]/g, 'Đ')
        .replace(/(\d)\s*,\s*(\d)/g, '$1,$2')
        .replace(/(\d)\s{2,}(°C|°F|K|m\/s²|m\/s|km\/h|cm|mm|dm|km|m|kg|g|mg|N|J|kJ|W|kW|V|kV|mV|A|mA|Ω|kΩ|Hz|kHz|MHz|Pa|kPa|atm|mol|rad|s|phút|giờ|lít|m³|cm³|dm³)\b/g, '$1 $2')
        .replace(/[ \t]{2,}/g, ' ');
    }
    return parts.join('');
  }

  function normalizeHtmlPreservingLatexAndTags(html) {
    if (!html || typeof html !== 'string') return html || '';
    // Tách thẻ HTML (<...>) khỏi phần text để không bao giờ chạm tới thuộc tính src Base64 hoặc data-*
    const tokens = html.split(/(<[^>]+>)/g);
    for (let i = 0; i < tokens.length; i++) {
      const tk = tokens[i];
      if (!tk || tk.startsWith('<')) continue;
      tokens[i] = normalizePlainOutsideLatex(tk);
    }
    return tokens.join('');
  }

  /**
   * Chuẩn hóa đáp số Phần III (trim khoảng trắng, chuẩn dấu trừ & dấu thập phân)
   */
  function normalizeShortAnswerKey(val) {
    return String(val == null ? '' : val)
      .replace(/\u00A0/g, ' ')
      .replace(/[−–—]/g, '-')
      .replace(/\s*,\s*/g, ',')
      .replace(/(\d)\s*\.\s*(\d)/g, '$1.$2')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/\.$/, '');
  }

  /**
   * Trích xuất danh sách giá trị Đúng/Sai từ chuỗi đáp án Phần II
   * Chuẩn hóa ký tự Ð (U+00D0) / Đ (U+0110) / D / T -> true và S / F -> false
   * Hỗ trợ cả dạng rời ("a-Ð, b-S, c-Ð, d-Ð", "Đ - S - Đ - Đ") lẫn dạng liền 4 ký tự ("ÐSÐÐ", "ĐSĐĐ")
   */
  function extractTrueFalseTokens(rawStr) {
    if (!rawStr) return [];
    const normalized = normalizeVietnameseD(rawStr);
    // Bỏ nhãn ý "a)", "b-", "c:", "d." trước khi tách token
    const cleaned = normalized
      .replace(/(?:^|[\s,;|])([a-d])\s*[.):\-–—]\s*/gi, ' ')
      .toUpperCase();
    const parts = cleaned.split(/[\s,;|\-–—/]+/).filter(Boolean);
    const out = [];
    for (let i = 0; i < parts.length; i++) {
      const tk = parts[i].replace(/^[(\[]|[)\]]$/g, '');
      if (tk === 'Đ' || tk === 'D' || tk === 'ĐÚNG' || tk === 'DUNG' || tk === 'T' || tk === 'TRUE') {
        out.push(true);
      } else if (tk === 'S' || tk === 'SAI' || tk === 'F' || tk === 'FALSE') {
        out.push(false);
      } else if (/^[ĐDSFT]{4}$/.test(tk)) {
        // Dạng viết liền 4 ý như "ĐSĐĐ" hoặc "ÐSÐÐ"
        for (let k = 0; k < 4; k++) {
          const ch = tk[k];
          out.push(ch === 'Đ' || ch === 'D' || ch === 'T');
        }
      }
    }
    return out;
  }

  function extractTableRows(tableHtml) {
    const rows = [];
    if (typeof DOMParser !== 'undefined') {
      try {
        const doc = new DOMParser().parseFromString(tableHtml, 'text/html');
        if (doc && typeof doc.querySelectorAll === 'function') {
          doc.querySelectorAll('tr').forEach((tr) => {
            const cells = Array.from(tr.querySelectorAll('th, td')).map((c) => (c.textContent || '').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim());
            if (cells.some(Boolean)) rows.push(cells);
          });
          if (rows.length > 0) return rows;
        }
      } catch (_) {}
    }
    const trMatches = tableHtml.match(/<tr[\s\S]*?<\/tr>/gi) || [];
    trMatches.forEach((tr) => {
      const tdMatches = tr.match(/<(?:td|th)[^>]*>([\s\S]*?)<\/(?:td|th)>/gi) || [];
      const cells = tdMatches.map((td) => getPlainText(td));
      if (cells.some(Boolean)) rows.push(cells);
    });
    return rows;
  }

  /**
   * Nhận diện bảng <table> có phải là bảng đáp án (1..18, 1..28, Đ/S a-d, Trả lời ngắn) hay không
   * để tự động tách khỏi thân câu hỏi và không tạo câu hỏi rác.
   */
  function looksLikeAnswerKeyTable(tableHtml) {
    const rows = extractTableRows(tableHtml);
    if (rows.length < 2) return false;
    const flat = rows.reduce((acc, r) => acc.concat(r), []);
    const joined = normalizeVietnameseD(flat.join(' ')).toUpperCase();

    const hasAnswerHeader = /(ĐÁP\s*ÁN|CÂU\s*HỎI|MÃ\s*ĐỀ|PHẦN\s*I|PHẦN\s*II|PHẦN\s*III)/.test(joined);
    const numCells = flat.filter((c) => /^(?:câu\s*)?\d{1,2}$/i.test(c)).length;
    const mcqCells = flat.filter((c) => /^[A-D]$/i.test(c)).length;
    const tfCells = flat.filter((c) => /^[ĐDS]$|^[ĐDS]{4}$/i.test(normalizeVietnameseD(c).toUpperCase())).length;

    if (numCells >= 3 && (mcqCells >= 3 || tfCells >= 3 || hasAnswerHeader)) return true;
    // Bảng ma trận Phần II: hàng đầu có a, b, c, d hoặc cột đầu là a), b), c), d)
    const row0 = rows[0].map((c) => c.toLowerCase());
    const hasAbcdCols = ['a', 'b', 'c', 'd'].every((k) => row0.some((c) => c === k || c === k + ')' || c === 'ý ' + k));
    if (hasAbcdCols && tfCells >= 4) return true;
    const col0 = rows.map((r) => (r[0] || '').toLowerCase());
    const hasAbcdRows = ['a', 'b', 'c', 'd'].every((k) => col0.some((c) => c === k || c === k + ')' || c === k + '.'));
    if (hasAbcdRows && tfCells >= 4) return true;
    return false;
  }

  /**
   * Tự động phân tích phần ĐÁP ÁN / HƯỚNG DẪN CHẤM đã tách ở cuối file
   * Hỗ trợ:
   * - Bảng ngang/dọc riêng theo PHẦN I (1..18), PHẦN II (1..4, cả Ð/Đ/S), PHẦN III (1..6)
   * - Bảng tổng hợp liên tiếp 1..28 (tự định tuyến 1..N1 -> P1, N1+1..N1+N2 -> P2, phần còn lại -> P3)
   * - Bảng ma trận Phần II (hàng = Câu 1..4 / cột = a..d HOẶC hàng = a..d / cột = Câu 1..4)
   */
  function applyTrailingAnswerKeySection(exam, answerBlocks) {
    let appliedCount = 0;
    let activePart = 'part1';
    let activeP4Index = -1;

    const p1Seen = new Set();
    const p2QSeen = new Set();
    const p2StSeen = new Set();
    const p3Seen = new Set();
    const overflowNotes = [];

    const n1 = exam.parts.part1.length;
    const n2 = exam.parts.part2.length;
    const n3 = exam.parts.part3.length;

    const setPart1Ans = (idx, letter) => {
      if (!/^[A-D]$/i.test(letter)) return false;
      if (exam.parts.part1[idx]) {
        exam.parts.part1[idx].answer = letter.toUpperCase();
        p1Seen.add(idx);
        appliedCount++;
        return true;
      }
      overflowNotes.push(`Phần I: bảng đáp án có Câu ${idx + 1} nhưng đề chỉ có ${n1} câu.`);
      return false;
    };

    const setPart2AnsList = (idx, bools) => {
      if (!bools || bools.length === 0) return false;
      const q = exam.parts.part2[idx];
      if (!q) {
        overflowNotes.push(`Phần II: bảng đáp án có Câu ${idx + 1} nhưng đề chỉ có ${n2} câu.`);
        return false;
      }
      let hit = false;
      bools.slice(0, 4).forEach((b, si) => {
        if (q.statements[si] && (b === true || b === false)) {
          q.statements[si].answer = b;
          p2QSeen.add(idx);
          p2StSeen.add(`${idx}_${si}`);
          appliedCount++;
          hit = true;
        }
      });
      return hit;
    };

    const setPart3Ans = (idx, rawVal) => {
      const clean = normalizeShortAnswerKey(rawVal);
      if (!clean) return false;
      if (exam.parts.part3[idx]) {
        exam.parts.part3[idx].answer = clean;
        p3Seen.add(idx);
        appliedCount++;
        return true;
      }
      overflowNotes.push(`Phần III: bảng đáp án có Câu ${idx + 1} nhưng đề chỉ có ${n3} câu.`);
      return false;
    };

    // Định tuyến thông minh cho bảng tổng hợp 1..28 (hoặc 1..(n1+n2+n3))
    const applyByQuestionNumber = (qNum, rawVal, partHint) => {
      const val = String(rawVal || '').trim();
      if (!val || qNum <= 0) return;

      // Nếu qNum vượt quá số câu Phần I -> kiểm tra xem có phải bảng tổng hợp 1..28 không
      if (partHint === 'part1' && qNum > n1 && qNum <= n1 + n2 + n3) {
        if (qNum <= n1 + n2) {
          const p2Idx = qNum - n1 - 1;
          const bools = extractTrueFalseTokens(val);
          if (bools.length > 0) { setPart2AnsList(p2Idx, bools); return; }
        } else {
          const p3Idx = qNum - n1 - n2 - 1;
          setPart3Ans(p3Idx, val);
          return;
        }
      }

      const idx = qNum - 1;
      if (partHint === 'part1') {
        const lm = val.match(/^([A-D])(?:\b|\s|$)/i);
        if (lm) setPart1Ans(idx, lm[1]);
      } else if (partHint === 'part2') {
        const bools = extractTrueFalseTokens(val);
        if (bools.length > 0) setPart2AnsList(idx, bools);
      } else if (partHint === 'part3') {
        setPart3Ans(idx, val);
      } else if (partHint === 'part4') {
        if (exam.parts.part4[idx]) {
          exam.parts.part4[idx].rubric = (exam.parts.part4[idx].rubric ? exam.parts.part4[idx].rubric + '\n' : '') + val;
          appliedCount++;
        }
      }
    };

    const parseTableForAnswers = (tableHtml) => {
      const rows = extractTableRows(tableHtml);
      if (rows.length === 0) return;

      // Kiểm tra nhanh tiêu đề bên trong bảng (nếu có dòng gộp "PHẦN I / II / III")
      let tablePart = activePart;

      // Trường hợp đặc biệt 1: Bảng ma trận Phần II chuyển vị (Hàng đầu: Câu | 1 | 2 | 3 | 4; Các hàng sau: a | Ð | S | ...)
      const firstRowNums = rows[0].map((c) => {
        const m = c.match(/^(?:câu\s*)?(\d+)$/i);
        return m ? parseInt(m[1], 10) : null;
      });
      const col0Labels = rows.slice(1).map((r) => (r[0] || '').toLowerCase().replace(/[.):\s]/g, ''));
      if (firstRowNums.filter(Boolean).length >= 1 && ['a', 'b', 'c', 'd'].every((k) => col0Labels.includes(k))) {
        const stRowIdx = {};
        rows.forEach((r, ri) => {
          if (ri === 0) return;
          const lbl = (r[0] || '').toLowerCase().replace(/^(?:ý\s*)?([a-d]).*$/, '$1');
          if (['a', 'b', 'c', 'd'].includes(lbl)) stRowIdx[lbl] = ri;
        });
        for (let c = 1; c < rows[0].length; c++) {
          const qNum = firstRowNums[c];
          if (!qNum) continue;
          const p2Idx = (qNum > n1 && qNum <= n1 + n2) ? (qNum - n1 - 1) : (qNum - 1);
          const q = exam.parts.part2[p2Idx];
          if (!q) continue;
          ['a', 'b', 'c', 'd'].forEach((k, si) => {
            const ri = stRowIdx[k];
            if (ri != null && rows[ri] && rows[ri][c] != null) {
              const toks = extractTrueFalseTokens(rows[ri][c]);
              if (toks.length && q.statements[si]) {
                q.statements[si].answer = toks[0];
                p2QSeen.add(p2Idx);
                p2StSeen.add(`${p2Idx}_${si}`);
                appliedCount++;
              }
            }
          });
        }
        return;
      }

      // Trường hợp đặc biệt 2: Bảng ma trận Phần II (Hàng đầu có cột a, b, c, d; mỗi hàng sau là Câu 1..4)
      const abcdColIdx = {};
      rows[0].forEach((c, ci) => {
        const norm = c.toLowerCase().replace(/^(?:ý\s*)?([a-d])[.):\s]*$/i, '$1');
        if (['a', 'b', 'c', 'd'].includes(norm)) abcdColIdx[norm] = ci;
      });
      if (['a', 'b', 'c', 'd'].every((k) => abcdColIdx[k] !== undefined)) {
        for (let r = 1; r < rows.length; r++) {
          const cells = rows[r];
          const nm = (cells[0] || '').match(/^(?:câu|bài)?\s*(\d+)/i);
          if (!nm) continue;
          const qNum = parseInt(nm[1], 10);
          const p2Idx = (qNum > n1 && qNum <= n1 + n2) ? (qNum - n1 - 1) : (qNum - 1);
          const q = exam.parts.part2[p2Idx];
          if (!q) continue;
          ['a', 'b', 'c', 'd'].forEach((k, si) => {
            const ci = abcdColIdx[k];
            if (cells[ci] != null) {
              const toks = extractTrueFalseTokens(cells[ci]);
              if (toks.length && q.statements[si]) {
                q.statements[si].answer = toks[0];
                p2QSeen.add(p2Idx);
                p2StSeen.add(`${p2Idx}_${si}`);
                appliedCount++;
              }
            }
          });
        }
        return;
      }

      // Trường hợp 3: Bảng ngang theo từng cặp hàng (Hàng chẵn: Câu | 1 | 2 | ..., Hàng kế tiếp: Đáp án | A | B | ... hoặc 1..28)
      const handledRows = new Set();
      for (let r = 0; r < rows.length; r++) {
        const rowText = rows[r].join(' ').trim();
        const partInside = detectPartHeading(rowText);
        if (partInside && rows[r].length <= 2) {
          tablePart = partInside;
          activePart = partInside;
          handledRows.add(r);
          continue;
        }
        if (r < rows.length - 1) {
          const cur = rows[r];
          const nxt = rows[r + 1];
          const numHits = cur.filter((c) => /^(?:câu\s*)?\d{1,2}$/i.test(c)).length;
          if (numHits >= 2) {
            for (let c = 0; c < Math.min(cur.length, nxt.length); c++) {
              const nm = cur[c].match(/^(?:câu\s*)?(\d{1,2})$/i);
              if (!nm) continue;
              const qNum = parseInt(nm[1], 10);
              applyByQuestionNumber(qNum, nxt[c], tablePart);
            }
            handledRows.add(r);
            handledRows.add(r + 1);
            r++;
          }
        }
      }

      // Trường hợp 4: Bảng dọc (2 cột hoặc nhiều cặp cột song song: | 1 | A | 10 | D | hoặc | Câu 1 | a-Ð, b-S, c-Ð, d-Ð |)
      for (let r = 0; r < rows.length; r++) {
        if (handledRows.has(r)) continue;
        const cells = rows[r];
        if (cells.length < 2) continue;

        // Kiểm tra nhiều cặp cột (câu, đáp án) trên cùng 1 hàng (VD: 4 cột: 1 | A | 10 | B)
        let pairMatches = 0;
        for (let c = 0; c < cells.length - 1; c += 2) {
          if (/^(?:câu|bài)?\s*\d{1,2}\s*[:.]?$/i.test(cells[c])) pairMatches++;
        }
        if (pairMatches >= 2 && cells.length >= 4 && cells.length % 2 === 0) {
          for (let c = 0; c < cells.length - 1; c += 2) {
            const m = cells[c].match(/^(?:câu|bài)?\s*(\d{1,2})\s*[:.]?$/i);
            if (m) applyByQuestionNumber(parseInt(m[1], 10), cells[c + 1], tablePart);
          }
          continue;
        }

        const m = cells[0].match(/^(?:câu|bài)?\s*(\d{1,2})\s*[:.]?$/i);
        if (!m) continue;
        const qNum = parseInt(m[1], 10);
        const rest = cells.slice(1).join(' ').trim();
        applyByQuestionNumber(qNum, rest, tablePart);
      }
    };

    answerBlocks.forEach((blk) => {
      const plain = getPlainText(blk.html);
      if (!plain) return;

      const partHit = detectPartHeading(plain);
      if (partHit) {
        activePart = partHit;
        activeP4Index = -1;
        return;
      }

      if (blk.tag === 'table') {
        parseTableForAnswers(blk.html);
        return;
      }

      // Phần I dạng liệt kê nhanh: "1A 2B 3C 4D" hoặc "1.A  2.B  3.C"
      if (activePart === 'part1') {
        const pairRegex = /(?:^|[\s,;|-])(?:Câu\s*)?(\d+)\s*[.:\-\s]?\s*([A-D])(?=$|[\s,;|-])/gi;
        const hits = [];
        let pm;
        while ((pm = pairRegex.exec(plain)) !== null) {
          hits.push({ qNum: parseInt(pm[1], 10), ans: pm[2].toUpperCase() });
        }
        if (hits.length > 0) {
          hits.forEach((h) => applyByQuestionNumber(h.qNum, h.ans, 'part1'));
          return;
        }
      }

      // Phần II dạng "Câu 1: a-Ð, b-S, c-Ð, d-Ð" hoặc "Câu 1: Đ - S - Đ - Đ"
      if (activePart === 'part2') {
        const m2 = plain.match(/^(?:Câu|Bài)\s*(\d+)\s*[:.)\-]\s*(.+)$/i);
        if (m2) {
          applyByQuestionNumber(parseInt(m2[1], 10), m2[2], 'part2');
          return;
        }
      }

      // Phần III dạng "Câu 1: 60" hoặc "1: 1,25"
      if (activePart === 'part3') {
        const m3 = plain.match(/^(?:Câu|Bài)?\s*(\d+)\s*[:.)\-]\s*(.+)$/i);
        if (m3) {
          applyByQuestionNumber(parseInt(m3[1], 10), m3[2], 'part3');
          return;
        }
      }

      // Phần IV: Hướng dẫn chấm Tự luận
      if (activePart === 'part4') {
        const m4 = plain.match(/^(?:Câu|Bài)\s*(\d+)\s*[:.)\-]\s*(.*)$/i);
        if (m4) {
          activeP4Index = parseInt(m4[1], 10) - 1;
          if (exam.parts.part4[activeP4Index] && m4[2].trim()) {
            exam.parts.part4[activeP4Index].rubric = (exam.parts.part4[activeP4Index].rubric ? exam.parts.part4[activeP4Index].rubric + '\n' : '') + m4[2].trim();
            appliedCount++;
          }
        } else if (activeP4Index >= 0 && exam.parts.part4[activeP4Index]) {
          exam.parts.part4[activeP4Index].rubric = (exam.parts.part4[activeP4Index].rubric ? exam.parts.part4[activeP4Index].rubric + '\n' : '') + plain;
        } else if (exam.parts.part4.length === 1) {
          exam.parts.part4[0].rubric = (exam.parts.part4[0].rubric ? exam.parts.part4[0].rubric + '\n' : '') + plain;
          appliedCount++;
        }
      }
    });

    // Đối chiếu số lượng đáp án bóc được so với số câu từng phần
    const mismatches = Array.from(new Set(overflowNotes));
    if (n1 > 0 && p1Seen.size > 0 && p1Seen.size !== n1) {
      mismatches.push(`Phần I: bảng đáp án bóc được ${p1Seen.size}/${n1} câu (lệch ${Math.abs(n1 - p1Seen.size)} câu).`);
    }
    if (n2 > 0 && p2StSeen.size > 0 && p2StSeen.size !== n2 * 4) {
      mismatches.push(`Phần II: bảng đáp án bóc được ${p2StSeen.size}/${n2 * 4} ý Đúng/Sai.`);
    }
    if (n3 > 0 && p3Seen.size > 0 && p3Seen.size !== n3) {
      mismatches.push(`Phần III: bảng đáp án bóc được ${p3Seen.size}/${n3} câu (lệch ${Math.abs(n3 - p3Seen.size)} câu).`);
    }

    return {
      appliedCount,
      extractedCounts: {
        part1: p1Seen.size,
        part2Questions: p2QSeen.size,
        part2Statements: p2StSeen.size,
        part3: p3Seen.size
      },
      mismatches
    };
  }

  /**
   * HÀM CHÍNH: parseCv7991FromMammothHtml(rawHtml, options)
   * Tách đề thi chuẩn CV 7991 gồm 4 phần từ HTML xuất ra bởi mammoth.js,
   * giữ nguyên ảnh Base64/SVG & công thức $...$/$$...$$, tách riêng phần ĐÁP ÁN / HƯỚNG DẪN CHẤM cuối file,
   * và trả về kết quả kèm mảng warnings.
   */
  function parseCv7991FromMammothHtml(rawHtml, options) {
    const opts = options || {};
    const blocks = extractBlocksWithDomParser(rawHtml);

    const exam = {
      title: opts.fallbackTitle || 'Đề kiểm tra Vật lí (Chuẩn CV 7991)',
      subject: 'Vật lí',
      school: 'Trường THPT Phạm Văn Đồng',
      standard: 'CV-7991',
      parts: {
        part1: [],
        part2: [],
        part3: [],
        part4: []
      },
      answerKeySection: {
        found: false,
        heading: '',
        rawHtml: '',
        plainText: '',
        appliedCount: 0,
        inlineTagCount: 0
      },
      _structureRecovery: {
        unprefixedQuestionsRecovered: 0,
        inlineAnswerTagsExtracted: 0,
        implicitPartSwitches: 0
      }
    };

    const warnings = [];
    let currentPart = 'part1';
    let currentQ = null;
    let titleCaptured = false;
    let inTrailingAnswerSection = false;
    let seenEndOfExam = false;
    const seenPartHeading = { part1: false, part2: false, part3: false, part4: false };
    const trailingAnswerBlocks = [];

    const flushQuestion = () => {
      if (!currentQ) return;
      const norm = normalizeHtmlPreservingLatexAndTags;
      // Kiểm tra lần cuối xem cuối stem có thẻ (ĐS: ...) nội tuyến chưa được bóc không
      const stemInline = extractInlineAnswerTagFromHtml(currentQ.textHtml);
      if (stemInline.answerRaw) {
        currentQ.textHtml = stemInline.cleanedHtml;
        if (applyAnswerValueToQuestion(currentQ, stemInline.answerRaw)) {
          exam.answerKeySection.inlineTagCount++;
          exam._structureRecovery.inlineAnswerTagsExtracted++;
        }
      }
      if (currentQ.part === 'part1') {
        exam.parts.part1.push({
          id: 'P1_' + (exam.parts.part1.length + 1),
          text: norm(currentQ.textHtml).trim(),
          options: currentQ.options.map((op) => ({
            key: op.key,
            text: norm(op.text).trim()
          })),
          answer: currentQ.answer || ''
        });
      } else if (currentQ.part === 'part2') {
        if (Array.isArray(currentQ.pendingPart2Answers) && currentQ.statements.length > 0) {
          currentQ.pendingPart2Answers.slice(0, 4).forEach((b, si) => {
            if (currentQ.statements[si] && currentQ.statements[si].answer !== true && currentQ.statements[si].answer !== false) {
              currentQ.statements[si].answer = b;
            }
          });
        }
        exam.parts.part2.push({
          id: 'P2_' + (exam.parts.part2.length + 1),
          text: norm(currentQ.textHtml).trim(),
          statements: currentQ.statements.map((st) => ({
            key: st.key,
            text: norm(st.text).trim(),
            answer: st.answer
          }))
        });
      } else if (currentQ.part === 'part3') {
        exam.parts.part3.push({
          id: 'P3_' + (exam.parts.part3.length + 1),
          text: norm(currentQ.textHtml).trim(),
          answer: normalizeShortAnswerKey(currentQ.answer || '')
        });
      } else if (currentQ.part === 'part4') {
        exam.parts.part4.push({
          id: 'P4_' + (exam.parts.part4.length + 1),
          text: norm(currentQ.textHtml).trim(),
          maxScore: currentQ.maxScore || 1.0,
          rubric: currentQ.rubric.trim()
        });
      }
      currentQ = null;
    };

    const startNewQuestion = (partKey, initialHtml, scoreVal, wasUnprefixed) => {
      flushQuestion();
      if (wasUnprefixed) exam._structureRecovery.unprefixedQuestionsRecovered++;
      const inlineHit = extractInlineAnswerTagFromHtml(initialHtml);
      currentQ = {
        part: partKey,
        textHtml: inlineHit.cleanedHtml,
        options: [],
        statements: [],
        answer: '',
        maxScore: scoreVal || 1.0,
        rubric: '',
        inRubric: false,
        hasCapturedAnswer: false
      };
      if (inlineHit.answerRaw && applyAnswerValueToQuestion(currentQ, inlineHit.answerRaw)) {
        currentQ.hasCapturedAnswer = true;
        exam.answerKeySection.inlineTagCount++;
        exam._structureRecovery.inlineAnswerTagsExtracted++;
      }
    };

    const appendToCurrent = (html) => {
      if (!currentQ) return;
      if (currentQ.part === 'part1' && currentQ.options.length > 0) {
        currentQ.options[currentQ.options.length - 1].text += '<br>' + html;
      } else if (currentQ.part === 'part2' && currentQ.statements.length > 0) {
        currentQ.statements[currentQ.statements.length - 1].text += '<br>' + html;
      } else if (currentQ.part === 'part4' && currentQ.inRubric) {
        currentQ.rubric += '\n' + getPlainText(html);
      } else {
        currentQ.textHtml += (currentQ.textHtml ? '<br>' : '') + html;
      }
    };

    const totalQuestionsSoFar = () =>
      exam.parts.part1.length + exam.parts.part2.length + exam.parts.part3.length + exam.parts.part4.length + (currentQ ? 1 : 0);

    for (let i = 0; i < blocks.length; i++) {
      const blk = blocks[i];
      const html = blk.html;
      const plain = getPlainText(html);
      const hasMedia = /<img\b|<svg\b|data-missing-media=/i.test(html);
      if (!plain && !hasMedia) continue;

      // Nếu đã vào phần ĐÁP ÁN / HƯỚNG DẪN CHẤM ở cuối file -> thu gom riêng
      if (inTrailingAnswerSection) {
        trailingAnswerBlocks.push(blk);
        continue;
      }

      // Kiểm tra mốc "--- HẾT ---"
      if (isEndOfExamMarker(plain) && totalQuestionsSoFar() > 0) {
        flushQuestion();
        seenEndOfExam = true;
        continue;
      }

      // Kiểm tra tiêu đề tách riêng phần ĐÁP ÁN / HƯỚNG DẪN CHẤM ở cuối file
      if (totalQuestionsSoFar() > 0 && isTrailingAnswerSectionHeading(plain)) {
        flushQuestion();
        inTrailingAnswerSection = true;
        exam.answerKeySection.found = true;
        exam.answerKeySection.heading = plain;
        continue;
      }

      // Nếu đã qua "--- HẾT ---" và gặp bảng hoặc tiêu đề PHẦN tiếp theo -> coi là phần ĐÁP ÁN
      if (seenEndOfExam && (blk.tag === 'table' || detectPartHeading(plain))) {
        inTrailingAnswerSection = true;
        exam.answerKeySection.found = true;
        exam.answerKeySection.heading = 'ĐÁP ÁN / HƯỚNG DẪN CHẤM (sau mục HẾT)';
        trailingAnswerBlocks.push(blk);
        continue;
      }

      // Tự động phát hiện bảng đáp án ở cuối file ngay cả khi không có tiêu đề "ĐÁP ÁN" hay "--- HẾT ---"
      if (blk.tag === 'table' && totalQuestionsSoFar() >= 4 && looksLikeAnswerKeyTable(blk.html)) {
        flushQuestion();
        inTrailingAnswerSection = true;
        exam.answerKeySection.found = true;
        exam.answerKeySection.heading = 'Bảng đáp án tự động tách cuối file';
        trailingAnswerBlocks.push(blk);
        continue;
      }

      // 1. Tiêu đề 4 phần chuẩn CV 7991
      const partHit = detectPartHeading(plain);
      if (partHit) {
        // Nếu gặp LẠI tiêu đề "PHẦN I: Trắc nghiệm nhiều lựa chọn" (hoặc phần đã có câu hỏi trước đó)
        // sau khi đã đi qua các phần sau -> đây là phần ĐÁP ÁN lặp lại ở cuối file .docx!
        const nextBlk = blocks.slice(i + 1).find((b) => getPlainText(b.html) || b.tag === 'table');
        const nextLooksLikeAnswer = nextBlk && (
          nextBlk.tag === 'table' ||
          /^(?:Câu\s*)?\d+\s*[.:\-]?\s*[A-D]\b/i.test(getPlainText(nextBlk.html))
        );
        if (exam.parts[partHit].length > 0 && (currentPart !== partHit || nextLooksLikeAnswer)) {
          flushQuestion();
          inTrailingAnswerSection = true;
          exam.answerKeySection.found = true;
          exam.answerKeySection.heading = 'Bảng đáp án cuối file (' + plain + ')';
          trailingAnswerBlocks.push(blk);
          continue;
        }
        flushQuestion();
        currentPart = partHit;
        seenPartHeading[partHit] = true;
        continue;
      }

      // 2. Bắt đầu câu hỏi mới:
      //    (a) Có tiền tố rõ ràng: "Câu 1:" / "Câu 1." / "Bài 1 (2.0 điểm):" / "1. ..." / "2) ..."
      const qMatch = plain.match(/^(?:C[âa]u|B[àa]i)\s*(\d+)\s*(?:\(([\d.,]+)\s*(?:đ|điểm)\))?\s*[:.)]\s*/i);
      const isInlineAnswerLine = /^(?:[\[(]?\s*(?:Đáp\s*án|Đáp\s*số|ĐA|ĐS|Answer|Key)\s*[:=\-]|Hướng\s*dẫn\s*chấm|Lời\s*giải|Gợi\s*ý|Biểu\s*điểm)/i.test(plain);
      const numericLeadMatch = (!qMatch && !isInlineAnswerLine && (plain.length >= 6 || hasMedia))
        ? plain.match(/^(\d{1,2})\s*[.)]\s*(?:\(([\d.,]+)\s*(?:đ|điểm)\))?\s*(?!\s*[A-D]\s*$)/)
        : null;

      if (qMatch || numericLeadMatch) {
        const cleanedHtml = qMatch
          ? html.replace(/^\s*(?:<[^>]+>\s*)*(?:C[âa]u|B[àa]i)\s*\d+\s*(?:\([\d.,]+\s*(?:đ|điểm)\))?\s*[:.)]\s*(?:<\/[^>]+>\s*)*/i, '')
          : html.replace(/^\s*(?:<[^>]+>\s*)*\d{1,2}\s*[.)]\s*(?:\([\d.,]+\s*(?:đ|điểm)\))?\s*(?:<\/[^>]+>\s*)*/i, '');
        const scoreStr = qMatch ? qMatch[2] : numericLeadMatch[2];
        const scoreMatch = scoreStr ? parseFloat(scoreStr.replace(',', '.')) : null;
        startNewQuestion(currentPart, cleanedHtml, scoreMatch || 1.0, !qMatch);
        continue;
      }

      //    (b) Tự phục hồi ranh giới câu khi file THIẾU tiền tố "Câu X." ở đầu dòng
      //        (VD: danh sách đánh số tự động <ol><li> của Word hoặc câu nối tiếp sau khi đã đủ A..D / a..d / (ĐS: ...))
      const looksLikeP1Opt = currentPart === 'part1' && Boolean(extractPart1OptionsFromHtml(html, plain));
      const looksLikeP2Stmt = currentPart === 'part2' && /^(\*?)([a-d])\s*[.)]\s*(.+)$/i.test(plain);
      const isImageOnlyBlock = hasMedia && plain.replace(/⚠️\s*\[[^\]]+\]/g, '').trim().length < 4;

      if (!isInlineAnswerLine && !looksLikeP1Opt && !looksLikeP2Stmt && !isSectionInstructionLine(plain)) {
        // Trường hợp danh sách đánh số Word (<ol><li>) -> mỗi <li> là 1 câu mới
        if (blk.tag === 'li' && !isImageOnlyBlock && (plain.length >= 6 || hasMedia)) {
          startNewQuestion(currentPart, html, 1.0, true);
          continue;
        }

        // Phần I: câu hiện tại đã đủ 4 phương án A..D -> đoạn tiếp theo là câu mới không cần tiền tố "Câu X."
        if (currentPart === 'part1' && currentQ && currentQ.options.length >= 4 && !isImageOnlyBlock) {
          startNewQuestion('part1', html, 1.0, true);
          continue;
        }

        // Phần I: ngay sau tiêu đề PHẦN I (chưa có currentQ) và phía sau có phương án A./B./C./D.
        if (currentPart === 'part1' && !currentQ && !isImageOnlyBlock && (seenPartHeading.part1 || lookaheadBlocks(blocks, i + 1, 5, (p, b) => Boolean(extractPart1OptionsFromHtml(b.html, p))))) {
          if (lookaheadBlocks(blocks, i + 1, 5, (p, b) => Boolean(extractPart1OptionsFromHtml(b.html, p)))) {
            startNewQuestion('part1', html, 1.0, true);
            continue;
          }
        }

        // Phần II: câu hiện tại đã đủ 4 ý a/b/c/d -> đoạn tiếp theo là câu Phần II mới
        if (currentPart === 'part2' && currentQ && currentQ.statements.length >= 4 && !isImageOnlyBlock) {
          startNewQuestion('part2', html, 1.0, true);
          continue;
        }

        // Phần II: ngay sau tiêu đề PHẦN II và phía sau có ý a)/b)
        if (currentPart === 'part2' && !currentQ && !isImageOnlyBlock && (seenPartHeading.part2 || lookaheadBlocks(blocks, i + 1, 5, (p) => /^[a-d]\s*[.)]\s+/i.test(p)))) {
          if (lookaheadBlocks(blocks, i + 1, 5, (p) => /^[a-d]\s*[.)]\s+/i.test(p))) {
            startNewQuestion('part2', html, 1.0, true);
            continue;
          }
        }

        // Phần III: sau tiêu đề PHẦN III không có "Câu X." -> tự mở câu mới khi chưa có currentQ,
        // hoặc khi câu trước đã có đáp số (ĐS: ...), hoặc cả 2 đoạn đều là câu hỏi độc lập kết thúc bằng '?'
        if (currentPart === 'part3' && seenPartHeading.part3 && !isImageOnlyBlock) {
          if (!currentQ && plain.length >= 12) {
            startNewQuestion('part3', html, 1.0, true);
            continue;
          }
          if (currentQ && currentQ.hasCapturedAnswer && plain.length >= 10) {
            startNewQuestion('part3', html, 1.0, true);
            continue;
          }
          if (currentQ && !currentQ.hasCapturedAnswer && plain.length >= 25) {
            const prevPlain = getPlainText(currentQ.textHtml);
            const prevEndedQ = /[?？]\s*$/.test(prevPlain) || /(?:làm\s*tròn|bao\s*nhiêu|tính\s*bằng)\b[^.]*[.?]?\s*$/i.test(prevPlain);
            const curHasInlineAns = Boolean(extractInlineAnswerTagFromHtml(html).answerRaw);
            if (prevEndedQ && (/[?？]\s*$/.test(plain) || curHasInlineAns)) {
              startNewQuestion('part3', html, 1.0, true);
              continue;
            }
          }
        }
      }

      if (!currentQ) {
        // Nếu đang ở Phần IV (Tự luận) mà giáo viên viết đề bài trực tiếp không đánh số "Câu 1:", tự mở Câu 1
        if (currentPart === 'part4' && (plain.length >= 10 || hasMedia) && !isSectionInstructionLine(plain)) {
          const inlineScore = plain.match(/\(([\d.,]+)\s*(?:đ|điểm)\)/i);
          startNewQuestion('part4', html, inlineScore ? (parseFloat(inlineScore[1].replace(',', '.')) || 1.0) : 1.0, true);
          continue;
        }
        const formattedHeader = formatHeaderBlockText(html);
        if (!titleCaptured && formattedHeader.length > 6 && formattedHeader.length < 180 && !/^(TRƯỜNG|SỞ|MÔN|THỜI GIAN|HỌ VÀ TÊN|MÃ ĐỀ)/i.test(formattedHeader)) {
          exam.title = formattedHeader;
          titleCaptured = true;
        }
        continue;
      }

      // 3. Dòng Đáp án / (ĐS: ...) / Hướng dẫn chấm đi kèm ngay dưới từng câu
      const ansMatch = plain.match(/^[\[(]?\s*(?:Đáp\s*án|Đáp\s*số|ĐA|ĐS|Answer|Key)\s*[:=\-]\s*(.+?)\s*[\])]?\.?$/i);
      if (ansMatch) {
        if (applyAnswerValueToQuestion(currentQ, ansMatch[1])) {
          currentQ.hasCapturedAnswer = true;
          exam.answerKeySection.inlineTagCount++;
          exam._structureRecovery.inlineAnswerTagsExtracted++;
        }
        continue;
      }

      const rubricMatch = plain.match(/^(?:Hướng\s*dẫn\s*chấm|Lời\s*giải|Gợi\s*ý|Biểu\s*điểm)\s*[:\-]\s*(.*)$/i);
      if (rubricMatch && currentQ.part === 'part4') {
        currentQ.inRubric = true;
        if (rubricMatch[1]) currentQ.rubric += (currentQ.rubric ? '\n' : '') + rubricMatch[1];
        continue;
      }

      // 4. Phân tách phương án Phần I (A., B., C., D.)
      if (currentQ.part === 'part1') {
        const optsExtracted = extractPart1OptionsFromHtml(html, plain);
        if (optsExtracted && optsExtracted.length > 0) {
          optsExtracted.forEach((op) => {
            const optInline = extractInlineAnswerTagFromHtml(op.text);
            currentQ.options.push({ key: op.key, text: optInline.cleanedHtml });
            if (op.isMarked && !currentQ.answer) { currentQ.answer = op.key; currentQ.hasCapturedAnswer = true; }
            if (optInline.answerRaw && applyAnswerValueToQuestion(currentQ, optInline.answerRaw)) {
              currentQ.hasCapturedAnswer = true;
              exam.answerKeySection.inlineTagCount++;
              exam._structureRecovery.inlineAnswerTagsExtracted++;
            }
          });
          continue;
        }
        // Tự phục hồi ranh giới sang Phần II nếu đang ở Phần I (câu chưa có A..D) mà xuất hiện ý a)
        if (currentQ.options.length === 0 && exam.parts.part1.length > 0 && /^(\*?)a\s*[.)]\s+/i.test(plain) && lookaheadBlocks(blocks, i + 1, 3, (p) => /^(\*?)b\s*[.)]\s+/i.test(p))) {
          currentQ.part = 'part2';
          currentPart = 'part2';
          exam._structureRecovery.implicitPartSwitches++;
        }
      }

      // 5. Phân tách các ý Đúng/Sai Phần II (a), b), c), d))
      if (currentQ.part === 'part2') {
        const stMatch = plain.match(/^(\*?)([a-d])\s*[.)]\s*(.+)$/i);
        if (stMatch) {
          const isStar = stMatch[1] === '*';
          const key = stMatch[2].toLowerCase();
          let stHtml = html.replace(/^\s*(?:<[^>]+>\s*)*\*?[a-d]\s*[.)]\s*(?:<\/[^>]+>\s*)*/i, '');
          let ans = isStar ? true : null;

          const tagMatch = stHtml.match(/\s*[\[(]\s*([\u00D0\u00F0ĐđDS]|Đúng|Sai|True|False)\s*[\])]\s*$/i);
          if (tagMatch) {
            const tv = normalizeVietnameseD(tagMatch[1]).toUpperCase();
            ans = (tv === 'Đ' || tv === 'D' || tv === 'ĐÚNG' || tv === 'TRUE');
            stHtml = stHtml.replace(/\s*[\[(]\s*([\u00D0\u00F0ĐđDS]|Đúng|Sai|True|False)\s*[\])]\s*$/i, '').trim();
          }

          currentQ.statements.push({ key, text: stHtml, answer: ans });
          continue;
        }
      }

      // Kiểm tra thẻ (ĐS: ...) nội tuyến nằm ở cuối đoạn tiếp nối (VD: câu Phần III có 2 đoạn)
      const contInline = extractInlineAnswerTagFromHtml(html);
      if (contInline.answerRaw) {
        if (contInline.cleanedHtml) appendToCurrent(contInline.cleanedHtml);
        if (applyAnswerValueToQuestion(currentQ, contInline.answerRaw)) {
          currentQ.hasCapturedAnswer = true;
          exam.answerKeySection.inlineTagCount++;
          exam._structureRecovery.inlineAnswerTagsExtracted++;
        }
        continue;
      }

      // Nội dung tiếp nối (đồ thị, hình ảnh, công thức nằm ở đoạn kế tiếp của câu hỏi)
      appendToCurrent(html);
    }

    flushQuestion();

    // Xử lý phần ĐÁP ÁN / HƯỚNG DẪN CHẤM đã tách riêng ở cuối file (nếu có)
    if (exam.answerKeySection.found && trailingAnswerBlocks.length > 0) {
      exam.answerKeySection.rawHtml = trailingAnswerBlocks.map((b) => b.outerHtml || b.html).join('\n');
      exam.answerKeySection.plainText = trailingAnswerBlocks.map((b) => getPlainText(b.html)).filter(Boolean).join('\n');
      const akRes = applyTrailingAnswerKeySection(exam, trailingAnswerBlocks);
      exam.answerKeySection.appliedCount = akRes.appliedCount;
      exam.answerKeySection.extractedCounts = akRes.extractedCounts;
      exam.answerKeySection.mismatches = akRes.mismatches;
      (akRes.mismatches || []).forEach((mm) => warnings.push(mm));
    }

    // Tạo danh sách warnings chuẩn cho bộ đọc CV 7991
    exam.parts.part1.forEach((q, idx) => {
      if (!q.options || q.options.length < 4) {
        warnings.push(`Phần I - Câu ${idx + 1}: Thiếu phương án lựa chọn (chỉ tách được ${(q.options || []).length}/4 phương án A, B, C, D).`);
      }
      if (!q.answer) {
        warnings.push(`Phần I - Câu ${idx + 1}: Chưa xác định được đáp án đúng.`);
      }
    });

    exam.parts.part2.forEach((q, idx) => {
      if (!q.statements || q.statements.length < 4) {
        warnings.push(`Phần II - Câu ${idx + 1}: Thiếu ý Đúng/Sai chuẩn CV 7991 (hiện có ${(q.statements || []).length}/4 ý a, b, c, d).`);
      }
      const unset = (q.statements || []).filter((s) => s.answer !== true && s.answer !== false).length;
      if (unset > 0) {
        warnings.push(`Phần II - Câu ${idx + 1}: Còn ${unset} ý chưa có đáp án Đúng/Sai.`);
      }
    });

    exam.parts.part3.forEach((q, idx) => {
      if (!q.answer) {
        warnings.push(`Phần III - Câu ${idx + 1}: Chưa có đáp số trả lời ngắn.`);
      }
    });

    const totalQ = exam.parts.part1.length + exam.parts.part2.length + exam.parts.part3.length + exam.parts.part4.length;
    if (totalQ === 0) {
      warnings.unshift('Không tách được câu hỏi nào! Hãy kiểm tra tiêu đề "PHẦN I / II / III / IV" và đánh số "Câu 1:", "Câu 2:" trong file.');
    }

    // Khử trùng lặp warnings
    const uniqueWarnings = Array.from(new Set(warnings));
    exam._parserWarnings = uniqueWarnings.slice();

    return {
      exam,
      parts: exam.parts,
      answerKeySection: exam.answerKeySection,
      warnings: uniqueWarnings,
      stats: {
        part1: exam.parts.part1.length,
        part2: exam.parts.part2.length,
        part3: exam.parts.part3.length,
        part4: exam.parts.part4.length,
        total: totalQ
      }
    };
  }

  /**
   * Nhập nhanh đáp án cho Phần I, II, III từ JSON hoặc Text dán trực tiếp.
   * Hỗ trợ:
   * - JSON: { "part1": ["A","B"...] hoặc {"1":"A"}, "part2": [["Đ","S","Đ","Đ"], ...], "part3": ["60", "20"] }
   * - Text:
   *     PHẦN I: 1A 2B 3C 4D (hoặc ABCD)
   *     PHẦN II: Câu 1: Đ-S-Đ-Đ / 1: a-Đ, b-S, c-Đ, d-Đ
   *     PHẦN III: Câu 1: 60 / 1: 1,25
   */
  function applyQuickAnswersToExam(exam, rawInput) {
    if (!exam || !exam.parts) throw new Error('Chưa có đề thi để gắn đáp án.');
    const trimmed = String(rawInput || '').trim();
    if (!trimmed) throw new Error('Vui lòng dán nội dung đáp án (JSON hoặc Text).');

    let appliedP1 = 0;
    let appliedP2 = 0;
    let appliedP3 = 0;

    // 1. Trường hợp nhập JSON
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      const data = JSON.parse(trimmed);
      const src = Array.isArray(data) ? { part1: data } : data;

      // Part 1
      if (Array.isArray(src.part1)) {
        src.part1.forEach((ans, idx) => {
          const letter = String(ans || '').trim().toUpperCase().match(/[A-D]/);
          if (letter && exam.parts.part1[idx]) {
            exam.parts.part1[idx].answer = letter[0];
            appliedP1++;
          }
        });
      } else if (src.part1 && typeof src.part1 === 'object') {
        Object.keys(src.part1).forEach((k) => {
          const letter = String(src.part1[k] || '').trim().toUpperCase().match(/[A-D]/);
          if (!letter) return;
          const byId = exam.parts.part1.find((q) => q.id === k);
          const idx = parseInt(String(k).replace(/\D+/g, ''), 10) - 1;
          const target = byId || exam.parts.part1[idx];
          if (target) { target.answer = letter[0]; appliedP1++; }
        });
      }

      // Part 2
      const setP2ForQ = (q, val) => {
        if (!q || !Array.isArray(q.statements)) return;
        let bools = [];
        if (Array.isArray(val)) {
          bools = val.map((v) => {
            if (typeof v === 'boolean') return v;
            const t = extractTrueFalseTokens(String(v));
            return t.length ? t[0] : null;
          });
        } else if (typeof val === 'string') {
          bools = extractTrueFalseTokens(val);
        } else if (val && typeof val === 'object') {
          q.statements.forEach((st) => {
            if (val[st.key] !== undefined) {
              const v = val[st.key];
              const parsed = typeof v === 'boolean' ? v : (extractTrueFalseTokens(String(v))[0] ?? null);
              if (parsed === true || parsed === false) { st.answer = parsed; appliedP2++; }
            }
          });
          return;
        }
        bools.slice(0, 4).forEach((b, si) => {
          if (q.statements[si] && (b === true || b === false)) {
            q.statements[si].answer = b;
            appliedP2++;
          }
        });
      };

      if (Array.isArray(src.part2)) {
        src.part2.forEach((val, idx) => setP2ForQ(exam.parts.part2[idx], val));
      } else if (src.part2 && typeof src.part2 === 'object') {
        Object.keys(src.part2).forEach((k) => {
          const byId = exam.parts.part2.find((q) => q.id === k);
          const idx = parseInt(String(k).replace(/\D+/g, ''), 10) - 1;
          setP2ForQ(byId || exam.parts.part2[idx], src.part2[k]);
        });
      }

      // Part 3
      if (Array.isArray(src.part3)) {
        src.part3.forEach((val, idx) => {
          if (exam.parts.part3[idx] && val != null && String(val).trim() !== '') {
            exam.parts.part3[idx].answer = String(val).trim();
            appliedP3++;
          }
        });
      } else if (src.part3 && typeof src.part3 === 'object') {
        Object.keys(src.part3).forEach((k) => {
          const byId = exam.parts.part3.find((q) => q.id === k);
          const idx = parseInt(String(k).replace(/\D+/g, ''), 10) - 1;
          const target = byId || exam.parts.part3[idx];
          if (target && src.part3[k] != null && normalizeShortAnswerKey(src.part3[k]) !== '') {
            target.answer = normalizeShortAnswerKey(src.part3[k]);
            appliedP3++;
          }
        });
      }

      return { appliedP1, appliedP2, appliedP3, totalApplied: appliedP1 + appliedP2 + appliedP3 };
    }

    // 2. Trường hợp nhập Text tự do theo Phần I / II / III
    const lines = trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    let activePart = 'part1';
    let p2SeqIdx = 0;
    let p3SeqIdx = 0;

    lines.forEach((line) => {
      // Hỗ trợ dòng kiểu "PHẦN I: 1A 2B 3C" (có cả tiêu đề lẫn dữ liệu trên cùng 1 dòng)
      const inlinePartMatch = line.match(/^(PH[ẦA]N\s*(?:IV|III|II|I|4|3|2|1)|(?:IV|III|II|I)\s*[.):\-])\s*[:\-]?\s*(.*)$/i);
      let payload = line;
      if (inlinePartMatch) {
        const hit = detectPartHeading(inlinePartMatch[1]);
        if (hit) {
          activePart = hit;
          payload = (inlinePartMatch[2] || '').trim();
          if (!payload || /^(TRẮC\s*NGHIỆM|ĐÚNG|TRẢ\s*LỜI|TỰ\s*LUẬN)/i.test(payload)) return;
        }
      } else {
        const hitOnly = detectPartHeading(line);
        if (hitOnly) {
          activePart = hitOnly;
          return;
        }
      }

      if (activePart === 'part1') {
        // Dạng "1A 2B 3C" / "1.A 2.B" / "Câu 1: A"
        const pairRegex = /(?:^|[\s,;|-])(?:Câu\s*)?(\d+)\s*[.:\-\s]?\s*([A-D])(?=$|[\s,;|-])/gi;
        const hits = [];
        let m;
        while ((m = pairRegex.exec(payload)) !== null) {
          hits.push({ idx: parseInt(m[1], 10) - 1, ans: m[2].toUpperCase() });
        }
        if (hits.length > 0) {
          hits.forEach((h) => {
            if (exam.parts.part1[h.idx]) { exam.parts.part1[h.idx].answer = h.ans; appliedP1++; }
          });
        } else {
          // Dạng chuỗi liền: "ABCA BDCA" hoặc "A, B, C, D"
          const letters = payload.toUpperCase().replace(/[^A-D]/g, '').split('');
          if (letters.length > 0) {
            letters.forEach((ch, idx) => {
              if (exam.parts.part1[idx]) { exam.parts.part1[idx].answer = ch; appliedP1++; }
            });
          }
        }
      } else if (activePart === 'part2') {
        const m2 = payload.match(/^(?:Câu|Bài)?\s*(\d+)\s*[:.)\-]\s*(.+)$/i);
        const qIdx = m2 ? (parseInt(m2[1], 10) - 1) : p2SeqIdx++;
        const rawVals = m2 ? m2[2] : payload;
        const vals = extractTrueFalseTokens(rawVals);
        const q = exam.parts.part2[qIdx];
        if (q && vals.length > 0) {
          vals.slice(0, 4).forEach((b, si) => {
            if (q.statements[si]) { q.statements[si].answer = b; appliedP2++; }
          });
        }
      } else if (activePart === 'part3') {
        const m3 = payload.match(/^(?:Câu|Bài)?\s*(\d+)\s*[:.)\-]\s*(.+)$/i);
        if (m3) {
          const qIdx = parseInt(m3[1], 10) - 1;
          const cleaned = normalizeShortAnswerKey(m3[2]);
          if (exam.parts.part3[qIdx] && cleaned && cleaned !== '?') {
            exam.parts.part3[qIdx].answer = cleaned;
            appliedP3++;
          }
        } else {
          // Nếu dán nhiều đáp số trên 1 dòng cách nhau bằng ; hoặc |
          const vals = payload.split(/[;|]/).map((s) => normalizeShortAnswerKey(s)).filter((v) => v && v !== '?');
          vals.forEach((v) => {
            if (exam.parts.part3[p3SeqIdx]) {
              exam.parts.part3[p3SeqIdx].answer = v;
              appliedP3++;
              p3SeqIdx++;
            }
          });
        }
      }
    });

    return { appliedP1, appliedP2, appliedP3, totalApplied: appliedP1 + appliedP2 + appliedP3 };
  }

  /**
   * Trích xuất bản chụp answerKey chuẩn (dùng để xuất JSON gói đề & tự điền vào modal Nhập nhanh đáp án)
   */
  function extractAnswerKeySnapshot(exam) {
    const p = (exam && exam.parts) || {};
    return {
      part1: (p.part1 || []).map((q) => q.answer || ''),
      part2: (p.part2 || []).map((q) => (q.statements || []).map((s) => (s.answer === true ? 'Đ' : (s.answer === false ? 'S' : '')))),
      part3: (p.part3 || []).map((q) => q.answer || '')
    };
  }

  /**
   * Đối chiếu nhanh (dry-run, không sửa đề gốc) xem chuỗi đáp án JSON/Text đang nhập
   * có khớp số lượng với từng phần của đề hay bị lệch/thiếu.
   */
  function auditQuickAnswerInput(exam, rawInput) {
    const p = (exam && exam.parts) || {};
    const expected = {
      p1: (p.part1 || []).length,
      p2Q: (p.part2 || []).length,
      p2St: (p.part2 || []).reduce((acc, q) => acc + ((q.statements || []).length || 4), 0),
      p3: (p.part3 || []).length
    };
    const emptyRes = {
      ok: false,
      counts: { p1: 0, p2Q: 0, p2St: 0, p3: 0 },
      expected,
      mismatches: [],
      error: null
    };
    if (!String(rawInput || '').trim()) return emptyRes;

    try {
      // Tạo bản sao nhẹ chỉ giữ cấu trúc câu để dry-run applyQuickAnswersToExam
      const clone = {
        parts: {
          part1: (p.part1 || []).map((q) => ({ id: q.id, answer: '' })),
          part2: (p.part2 || []).map((q) => ({ id: q.id, statements: (q.statements || []).map((s) => ({ key: s.key, answer: null })) })),
          part3: (p.part3 || []).map((q) => ({ id: q.id, answer: '' })),
          part4: []
        }
      };
      applyQuickAnswersToExam(clone, rawInput);
      const gotP1 = clone.parts.part1.filter((q) => Boolean(q.answer)).length;
      const gotP2St = clone.parts.part2.reduce((acc, q) => acc + q.statements.filter((s) => s.answer === true || s.answer === false).length, 0);
      const gotP2Q = clone.parts.part2.filter((q) => q.statements.length > 0 && q.statements.every((s) => s.answer === true || s.answer === false)).length;
      const gotP3 = clone.parts.part3.filter((q) => Boolean(q.answer)).length;

      const mismatches = [];
      if (expected.p1 > 0 && gotP1 !== expected.p1) {
        mismatches.push(`Phần I: bóc được ${gotP1}/${expected.p1} đáp án (thiếu ${Math.max(0, expected.p1 - gotP1)} câu).`);
      }
      if (expected.p2Q > 0 && gotP2St !== expected.p2St) {
        mismatches.push(`Phần II: bóc được ${gotP2St}/${expected.p2St} ý (${gotP2Q}/${expected.p2Q} câu đủ 4 ý).`);
      }
      if (expected.p3 > 0 && gotP3 !== expected.p3) {
        mismatches.push(`Phần III: bóc được ${gotP3}/${expected.p3} đáp số (thiếu ${Math.max(0, expected.p3 - gotP3)} câu).`);
      }

      return {
        ok: mismatches.length === 0,
        counts: { p1: gotP1, p2Q: gotP2Q, p2St: gotP2St, p3: gotP3 },
        expected,
        mismatches,
        error: null
      };
    } catch (err) {
      return Object.assign(emptyRes, { error: err.message });
    }
  }

  global.parseCv7991FromMammothHtml = parseCv7991FromMammothHtml;
  global.PTO.Cv7991Parser = {
    parseCv7991FromMammothHtml,
    applyQuickAnswersToExam,
    extractAnswerKeySnapshot,
    auditQuickAnswerInput,
    extractTrueFalseTokens,
    normalizeVietnameseD,
    normalizeShortAnswerKey,
    hasValidLatexMarkup,
    normalizeHtmlPreservingLatexAndTags,
    extractInlineAnswerTagFromHtml,
    isSectionInstructionLine,
    formatHeaderBlockText,
    looksLikeAnswerKeyTable,
    detectPartHeading,
    isTrailingAnswerSectionHeading,
    extractBlocksWithDomParser
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { parseCv7991FromMammothHtml, applyQuickAnswersToExam, extractAnswerKeySnapshot, auditQuickAnswerInput, detectPartHeading, hasValidLatexMarkup, normalizeHtmlPreservingLatexAndTags };
  }
})(typeof window !== 'undefined' ? window : globalThis);
