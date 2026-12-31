/* ==========================================================================
   export-service.js
   Xuất báo cáo & lưu trữ cục bộ:
   - Xuất bảng điểm ra Excel .xlsx (SheetJS) gồm 3 sheet: Tổng hợp, Chi tiết câu, Phổ điểm
   - Xuất/Lưu dữ liệu JSON (gói đề phòng thi, bài làm học sinh, sao lưu toàn phòng)
   - Xuất gói lưu trữ ZIP (JSZip) gồm JSON, CSV UTF-8 và toàn bộ ảnh bài làm Phần IV
   ========================================================================== */
(function (global) {
  'use strict';

  global.PTO = global.PTO || {};

  function safeFilename(str) {
    return String(str || 'export')
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .replace(/đ/g, 'd').replace(/Đ/g, 'D')
      .replace(/[^a-zA-Z0-9_-]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 60) || 'file';
  }

  function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    }, 500);
  }

  function exportJson(filename, obj) {
    const blob = new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json;charset=utf-8' });
    downloadBlob(blob, filename);
  }

  function formatTime(ts) {
    if (!ts) return '';
    try { return new Date(ts).toLocaleString('vi-VN'); } catch (_) { return ''; }
  }

  /**
   * Xuất gói đề thi (.json) kèm answerKey và wmfOverrides để khôi phục nguyên trạng khi nạp lại
   */
  function exportRoomPackage(room) {
    const exam = room && room.exam;
    const examId = (exam && PTO.SlotOverrides) ? PTO.SlotOverrides.ensureExamId(exam) : '';
    const wmfOverrides = (room && room.wmfOverrides) || (room && room.slotOverrides) || (examId && PTO.SlotOverrides ? PTO.SlotOverrides.getOverrides(examId) : {});
    const answerKey = (exam && PTO.Cv7991Parser && PTO.Cv7991Parser.extractAnswerKeySnapshot)
      ? PTO.Cv7991Parser.extractAnswerKeySnapshot(exam)
      : { part1: [], part2: [], part3: [] };

    const pkg = {
      format: 'PTO_ROOM_PACKAGE_V2',
      exportedAt: new Date().toISOString(),
      examId,
      answerKey,
      wmfOverrides,
      room: Object.assign({}, room, { slotOverrides: wmfOverrides, wmfOverrides, answerKey })
    };
    exportJson(`GoiDe_${room.code}_${safeFilename(room.title)}.json`, pkg);
  }

  /**
   * Xuất bảng điểm Excel .xlsx bằng SheetJS
   */
  function exportExcel(room, submissions) {
    if (typeof global.XLSX === 'undefined') {
      throw new Error('Thư viện SheetJS (XLSX) chưa sẵn sàng. Hãy dùng nút "Lưu JSON" hoặc kiểm tra kết nối mạng.');
    }

    const sorted = (submissions || []).slice().sort((a, b) => {
      const c = String(a.className || '').localeCompare(String(b.className || ''), 'vi');
      if (c !== 0) return c;
      return String(a.studentName || '').localeCompare(String(b.studentName || ''), 'vi');
    });

    // SHEET 1: TỔNG HỢP ĐIỂM
    const summaryRows = sorted.map((sub, idx) => {
      const g = PTO.Grading.gradeSubmission(room, sub);
      const statusText = sub.status === 'locked' ? 'Bị khóa tự nộp' : (sub.status === 'submitted' ? 'Đã nộp' : 'Đang làm');
      return {
        'STT': idx + 1,
        'Họ và tên': sub.studentName || '',
        'Lớp': sub.className || '',
        'Trạng thái': statusText,
        'Số lần vi phạm': sub.violations || 0,
        'Điểm Phần I': g.part1,
        'Điểm Phần II': g.part2,
        'Điểm Phần III': g.part3,
        'Điểm Phần IV (TL)': g.part4,
        'Tổng điểm': g.total,
        'Điểm tối đa': g.maxTotal,
        'Nhận xét Phần IV': Object.values(sub.manualFeedback || {}).filter(Boolean).join(' | '),
        'Thời điểm nộp': formatTime(sub.submittedAt || sub.updatedAt)
      };
    });

    // SHEET 2: CHI TIẾT TỪNG CÂU (Phần I, II, III)
    const p1 = (room.exam && room.exam.parts && room.exam.parts.part1) || [];
    const p2 = (room.exam && room.exam.parts && room.exam.parts.part2) || [];
    const p3 = (room.exam && room.exam.parts && room.exam.parts.part3) || [];

    const detailRows = sorted.map((sub, idx) => {
      const g = PTO.Grading.gradeSubmission(room, sub);
      const row = {
        'STT': idx + 1,
        'Họ và tên': sub.studentName || '',
        'Lớp': sub.className || ''
      };
      p1.forEach((q, i) => {
        const d = g.details.part1[q.id];
        row[`I.C${i + 1}`] = d ? `${d.student || '-'} (${d.correct ? 'Đ' : 'S'})` : '-';
      });
      p2.forEach((q, i) => {
        const d = g.details.part2[q.id];
        row[`II.C${i + 1}`] = d ? `${d.hit}/${d.total} (${d.score}đ)` : '-';
      });
      p3.forEach((q, i) => {
        const d = g.details.part3[q.id];
        row[`III.C${i + 1}`] = d ? `${d.student || '-'} (${d.correct ? 'Đ' : 'S'})` : '-';
      });
      row['Tổng điểm'] = g.total;
      return row;
    });

    // SHEET 3: THỐNG KÊ PHỔ ĐIỂM
    const stats = PTO.Grading.computeRoomStats(room, sorted);
    const statsRows = [
      { 'Chỉ số': 'Tên kỳ thi', 'Giá trị': room.title },
      { 'Chỉ số': 'Mã phòng', 'Giá trị': room.code },
      { 'Chỉ số': 'Số bài đã nộp', 'Giá trị': stats.count },
      { 'Chỉ số': 'Điểm trung bình', 'Giá trị': stats.avg },
      { 'Chỉ số': 'Điểm cao nhất', 'Giá trị': stats.max },
      { 'Chỉ số': 'Điểm thấp nhất', 'Giá trị': stats.min },
      { 'Chỉ số': 'Tỉ lệ đạt >= 5.0 (%)', 'Giá trị': stats.passRate + '%' },
      { 'Chỉ số': 'Tỉ lệ Khá-Giỏi >= 8.0 (%)', 'Giá trị': stats.goodRate + '%' },
      { 'Chỉ số': '--- PHỔ ĐIỂM (Thang 10) ---', 'Giá trị': '' }
    ];
    stats.labels.forEach((lbl, i) => {
      statsRows.push({ 'Chỉ số': `Mức ${lbl}`, 'Giá trị': stats.buckets[i] });
    });

    const wb = global.XLSX.utils.book_new();
    const ws1 = global.XLSX.utils.json_to_sheet(summaryRows.length ? summaryRows : [{ 'Thông báo': 'Chưa có bài nộp' }]);
    const ws2 = global.XLSX.utils.json_to_sheet(detailRows.length ? detailRows : [{ 'Thông báo': 'Chưa có bài nộp' }]);
    const ws3 = global.XLSX.utils.json_to_sheet(statsRows);

    ws1['!cols'] = [{ wch: 5 }, { wch: 24 }, { wch: 10 }, { wch: 16 }, { wch: 12 }, { wch: 12 }, { wch: 12 }, { wch: 13 }, { wch: 15 }, { wch: 11 }, { wch: 11 }, { wch: 30 }, { wch: 20 }];
    ws3['!cols'] = [{ wch: 28 }, { wch: 36 }];

    global.XLSX.utils.book_append_sheet(wb, ws1, 'Bang_Diem');
    global.XLSX.utils.book_append_sheet(wb, ws2, 'Chi_Tiet_Cau');
    global.XLSX.utils.book_append_sheet(wb, ws3, 'Pho_Diem');

    global.XLSX.writeFile(wb, `BangDiem_${room.code}_${safeFilename(room.title)}.xlsx`);
  }

  /**
   * Xuất gói lưu trữ ZIP (JSZip): dữ liệu JSON + bảng điểm CSV UTF-8 + toàn bộ ảnh Tự luận
   */
  async function exportZipArchive(room, submissions) {
    if (typeof global.JSZip === 'undefined') {
      throw new Error('Thư viện JSZip chưa sẵn sàng. Hãy dùng nút "Lưu JSON".');
    }
    const zip = new global.JSZip();
    const archivePayload = {
      format: 'PTO_ARCHIVE_V1',
      exportedAt: new Date().toISOString(),
      room,
      submissions
    };
    zip.file('du_lieu_phong_thi.json', JSON.stringify(archivePayload, null, 2));

    // Tạo file CSV có UTF-8 BOM
    const csvLines = ['STT,Ho va ten,Lop,Trang thai,Vi pham,Phan I,Phan II,Phan III,Phan IV,Tong diem,Thoi diem nop'];
    (submissions || []).forEach((sub, idx) => {
      const g = PTO.Grading.gradeSubmission(room, sub);
      const esc = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
      csvLines.push([
        idx + 1,
        esc(sub.studentName),
        esc(sub.className),
        esc(sub.status),
        sub.violations || 0,
        g.part1,
        g.part2,
        g.part3,
        g.part4,
        g.total,
        esc(formatTime(sub.submittedAt || sub.updatedAt))
      ].join(','));
    });
    zip.file('bang_diem.csv', '\uFEFF' + csvLines.join('\r\n'));

    // Đóng gói toàn bộ ảnh bài làm Phần IV vào thư mục riêng
    const imgFolder = zip.folder('anh_bai_lam_phan_IV');
    (submissions || []).forEach((sub) => {
      const p4Ans = (sub.answers && sub.answers.part4) || {};
      const stuFolderName = safeFilename(`${sub.className || 'Lop'}_${sub.studentName || sub.id}`);
      Object.keys(p4Ans).forEach((qid) => {
        const entry = p4Ans[qid];
        const imgs = (entry && Array.isArray(entry.images)) ? entry.images : [];
        imgs.forEach((dataUrl, i) => {
          const m = String(dataUrl).match(/^data:image\/([a-zA-Z0-9+]+);base64,(.+)$/);
          if (m) {
            const ext = m[1].replace('jpeg', 'jpg');
            imgFolder.file(`${stuFolderName}/${qid}_anh_${i + 1}.${ext}`, m[2], { base64: true });
          }
        });
      });
    });

    const blob = await zip.generateAsync({ type: 'blob' });
    downloadBlob(blob, `LuuTru_${room.code}_${safeFilename(room.title)}.zip`);
  }

  global.PTO.Export = {
    safeFilename,
    exportJson,
    exportRoomPackage,
    exportExcel,
    exportZipArchive
  };
})(window);
