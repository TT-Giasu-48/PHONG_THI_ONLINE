/* ==========================================================================
   math-renderer.js
   Render công thức Toán/Vật lí chuẩn bằng MathJax v3 ($...$, $$...$$, \(...\), \[...\])
   + xử lý hình ảnh responsive căn giữa + tự động chọn bố cục ngang/dọc Phần I (CV 7991)
   ========================================================================== */
(function (global) {
  'use strict';

  global.PTO = global.PTO || {};

  let typesetQueue = Promise.resolve();

  function escapeHtml(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  /**
   * Làm sạch HTML nhưng bảo toàn công thức, hình ảnh base64, đồ thị SVG,
   * badge cảnh báo thiếu ảnh và định dạng khoa học (sup/sub/table)
   */
  function sanitizeExamHtml(html) {
    if (!html) return '';
    let clean = String(html);
    // Loại bỏ script, iframe, object, embed và thuộc tính on*
    clean = clean.replace(/<script[\s\S]*?<\/script>/gi, '');
    clean = clean.replace(/<(iframe|object|embed|form)[\s\S]*?<\/\1>/gi, '');
    clean = clean.replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '');
    clean = clean.replace(/javascript:/gi, '');
    // Đảm bảo mọi thẻ <img> trong đề có class exam-media-img để tự căn giữa & responsive
    clean = clean.replace(/<img\b(?![^>]*\bclass=)/gi, '<img class="exam-media-img" ');
    // Nếu là text thuần có xuống dòng mà chưa có thẻ <p>/<br>, chuyển \n thành <br>
    if (!/<(p|div|br|table|ul|ol|svg|img|span)\b/i.test(clean)) {
      clean = clean.replace(/\r?\n/g, '<br>');
    }
    return clean;
  }

  /**
   * Đợi MathJax v3 sẵn sàng (tối đa 5 giây nếu CDN đang tải lần đầu)
   */
  function waitForMathJax(timeoutMs) {
    return new Promise((resolve) => {
      if (global.MathJax && typeof global.MathJax.typesetPromise === 'function') {
        return resolve(global.MathJax);
      }
      const start = Date.now();
      const timer = setInterval(() => {
        if (global.MathJax && typeof global.MathJax.typesetPromise === 'function') {
          clearInterval(timer);
          resolve(global.MathJax);
        } else if (Date.now() - start >= (timeoutMs || 5000)) {
          clearInterval(timer);
          resolve(null);
        }
      }, 120);
    });
  }

  /**
   * Render toàn bộ công thức $...$ và $$...$$ trong container bằng MathJax v3
   */
  function renderMath(container) {
    if (!container) return Promise.resolve();
    typesetQueue = typesetQueue.then(async () => {
      const mj = await waitForMathJax(5000);
      if (mj && typeof mj.typesetPromise === 'function') {
        try {
          if (typeof mj.typesetClear === 'function') {
            mj.typesetClear([container]);
          }
          await mj.typesetPromise([container]);
        } catch (err) {
          console.warn('MathJax v3 render warning:', err);
        }
      }
    });
    return typesetQueue;
  }

  /**
   * Ước lượng độ dài hiển thị của 1 phương án Phần I để tự động bố trí 4 cột / 2 cột / 1 cột
   */
  function estimateVisualLength(html) {
    if (!html) return 0;
    const str = String(html);
    if (/<(img|svg|table)\b/i.test(str) || /\$\$|\\\[/.test(str)) {
      return 999;
    }
    const plain = str
      .replace(/<[^>]+>/g, ' ')
      .replace(/\\frac\{([^}]*)\}\{([^}]*)\}/g, '$1/$2')
      .replace(/\\sqrt\{([^}]*)\}/g, '√$1')
      .replace(/\\(text|mathrm|mathbf)\{([^}]*)\}/g, '$2')
      .replace(/\\[a-zA-Z]+/g, 'x')
      .replace(/[$^{}\\]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    return plain.length;
  }

  /**
   * Quyết định class lưới cho 4 đáp án A, B, C, D:
   * - Ngắn gọn -> 4 cột ngang (options-grid-4)
   * - Trung bình -> 2 cột (options-grid-2)
   * - Dài / có hình lớn -> 1 cột dọc (options-grid-1)
   */
  function getPart1GridClass(options) {
    if (!Array.isArray(options) || options.length === 0) return 'options-grid-1';
    const lengths = options.map((opt) => estimateVisualLength(typeof opt === 'string' ? opt : (opt.text || '')));
    const maxLen = Math.max.apply(null, lengths);
    const hasMedia = options.some((opt) => /<(img|svg|table)\b/i.test(typeof opt === 'string' ? opt : (opt.text || '')));

    if (hasMedia) return 'options-grid-2';
    if (maxLen <= 22) return 'options-grid-4';
    if (maxLen <= 56) return 'options-grid-2';
    return 'options-grid-1';
  }

  /**
   * Đếm số hình ảnh/SVG hợp lệ nhúng trong một chuỗi HTML (không tính badge lỗi WMF/EMF)
   */
  function countEmbeddedMedia(html) {
    if (!html) return 0;
    const str = String(html);
    const imgs = (str.match(/<img\b/gi) || []).length;
    const svgs = (str.match(/<svg\b/gi) || []).length;
    return imgs + svgs;
  }

  /**
   * Đếm số marker thiếu ảnh / ảnh không tương thích (.wmf/.emf) trong 1 đoạn HTML
   */
  function countMissingMediaMarkers(html) {
    if (!html) return 0;
    return (String(html).match(/data-missing-media=/gi) || []).length;
  }

  /**
   * Kiểm tra xem nội dung câu hỏi có nhắc tới hình vẽ / đồ thị nhưng không có ảnh đi kèm hay không
   */
  function mentionsFigureWithoutMedia(html) {
    if (!html) return false;
    if (countEmbeddedMedia(html) > 0) return false;
    const plain = String(html).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    return /(hình\s*(bên|vẽ|dưới|sau|trên|\d+)|đồ\s*thị\s*(bên|sau|dưới|trên|như\s*hình)|như\s*hình|sơ\s*đồ\s*(mạch|bên|sau|dưới)|mạch\s*điện\s*như\s*hình)/i.test(plain);
  }

  global.PTO.Math = {
    escapeHtml,
    sanitizeExamHtml,
    renderMath,
    getPart1GridClass,
    countEmbeddedMedia,
    countMissingMediaMarkers,
    mentionsFigureWithoutMedia
  };
})(window);
