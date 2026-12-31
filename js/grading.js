/* ==========================================================================
   grading.js
   Chấm điểm tự động chuẩn Công văn 7991 (Bộ GD&ĐT - Môn Vật lí):
   - Phần I: Trắc nghiệm 4 lựa chọn (mặc định 0.25đ/câu)
   - Phần II: Đúng/Sai lũy tiến (1 ý: 10% | 2 ý: 25% | 3 ý: 50% | 4 ý: 100% điểm câu)
   - Phần III: Trả lời ngắn (chuẩn hóa dấu phẩy/chấm, hỗ trợ nhiều đáp án cách nhau bởi | hoặc ;)
   - Phần IV: Tự luận (điểm giáo viên chấm / AI gợi ý)
   ========================================================================== */
(function (global) {
  'use strict';

  global.PTO = global.PTO || {};

  // Tỉ lệ điểm chuẩn CV 7991 cho Phần II (4 ý a, b, c, d)
  const PART2_RATIOS = { 0: 0, 1: 0.1, 2: 0.25, 3: 0.5, 4: 1.0 };

  function round2(n) {
    return Math.round((Number(n) || 0) * 100) / 100;
  }

  /**
   * Chuẩn hóa và so khớp đáp án Phần III (Trả lời ngắn)
   */
  function isShortAnswerCorrect(studentVal, keyVal) {
    if (studentVal == null || keyVal == null) return false;
    const rawStu = String(studentVal).trim();
    const rawKey = String(keyVal).trim();
    if (!rawStu || !rawKey) return false;

    const normalize = (s) => s
      .trim()
      .replace(/\s+/g, '')
      .replace(/,/g, '.')
      .replace(/−|–/g, '-')
      .toLowerCase();

    const normStu = normalize(rawStu);
    const stuNum = Number(normStu);
    const stuIsNum = normStu !== '' && Number.isFinite(stuNum);

    // Hỗ trợ nhiều đáp án chấp nhận cách nhau bằng | hoặc ;
    const candidates = rawKey.split(/[|;]/).map((c) => normalize(c)).filter(Boolean);
    for (let i = 0; i < candidates.length; i++) {
      const cand = candidates[i];
      if (normStu === cand) return true;
      const candNum = Number(cand);
      if (stuIsNum && cand !== '' && Number.isFinite(candNum)) {
        if (Math.abs(stuNum - candNum) <= 1e-4) return true;
      }
    }
    return false;
  }

  /**
   * Tính điểm 1 câu Phần II theo chuẩn CV 7991
   */
  function calcPart2QuestionScore(correctCount, totalStatements, maxPerQ) {
    const maxScore = Number(maxPerQ) > 0 ? Number(maxPerQ) : 1.0;
    if (totalStatements === 4) {
      return round2((PART2_RATIOS[correctCount] || 0) * maxScore);
    }
    if (totalStatements <= 0) return 0;
    // Fallback nếu câu có số ý khác 4
    const ratio = correctCount / totalStatements;
    if (correctCount === totalStatements) return round2(maxScore);
    if (ratio >= 0.75) return round2(0.5 * maxScore);
    if (ratio >= 0.5) return round2(0.25 * maxScore);
    if (correctCount >= 1) return round2(0.1 * maxScore);
    return 0;
  }

  /**
   * Chấm toàn bộ bài làm của 1 thí sinh dựa theo cấu trúc đề & thang điểm phòng thi
   */
  function gradeSubmission(room, submission) {
    const exam = (room && room.exam) || { parts: { part1: [], part2: [], part3: [], part4: [] } };
    const sc = (room && room.scoring) || { part1PerQ: 0.25, part2PerQ: 1.0, part3PerQ: 0.5 };
    const ans = (submission && submission.answers) || { part1: {}, part2: {}, part3: {}, part4: {} };
    const manual = (submission && submission.manualScores) || {};

    const p1List = exam.parts.part1 || [];
    const p2List = exam.parts.part2 || [];
    const p3List = exam.parts.part3 || [];
    const p4List = exam.parts.part4 || [];

    let scoreP1 = 0, correctP1 = 0;
    let scoreP2 = 0, fullCorrectP2 = 0;
    let scoreP3 = 0, correctP3 = 0;
    let scoreP4 = 0, maxP4 = 0;

    const details = { part1: {}, part2: {}, part3: {}, part4: {} };

    // PHẦN I
    p1List.forEach((q) => {
      const stuAns = (ans.part1 && ans.part1[q.id]) ? String(ans.part1[q.id]).toUpperCase() : '';
      const key = (q.answer || '').toUpperCase();
      const ok = Boolean(key && stuAns && stuAns === key);
      const pts = ok ? Number(sc.part1PerQ || 0.25) : 0;
      if (ok) correctP1++;
      scoreP1 += pts;
      details.part1[q.id] = { student: stuAns, key, correct: ok, score: round2(pts) };
    });

    // PHẦN II
    p2List.forEach((q) => {
      const stuObj = (ans.part2 && ans.part2[q.id]) || {};
      const stmts = q.statements || [];
      let hit = 0;
      const stDetail = {};
      stmts.forEach((st) => {
        const stuVal = typeof stuObj[st.key] === 'boolean' ? stuObj[st.key] : null;
        const ok = (st.answer === true || st.answer === false) && stuVal === st.answer;
        if (ok) hit++;
        stDetail[st.key] = { student: stuVal, key: st.answer, correct: ok };
      });
      const pts = calcPart2QuestionScore(hit, stmts.length, sc.part2PerQ || 1.0);
      if (stmts.length > 0 && hit === stmts.length) fullCorrectP2++;
      scoreP2 += pts;
      details.part2[q.id] = { hit, total: stmts.length, score: pts, statements: stDetail };
    });

    // PHẦN III
    p3List.forEach((q) => {
      const stuAns = (ans.part3 && ans.part3[q.id] != null) ? String(ans.part3[q.id]).trim() : '';
      const ok = isShortAnswerCorrect(stuAns, q.answer);
      const pts = ok ? Number(sc.part3PerQ != null ? sc.part3PerQ : 0.5) : 0;
      if (ok) correctP3++;
      scoreP3 += pts;
      details.part3[q.id] = { student: stuAns, key: q.answer || '', correct: ok, score: round2(pts) };
    });

    // PHẦN IV
    p4List.forEach((q) => {
      const qMax = Number(q.maxScore) > 0 ? Number(q.maxScore) : 1.0;
      maxP4 += qMax;
      const rawManual = manual[q.id];
      const pts = (rawManual !== undefined && rawManual !== '' && rawManual !== null)
        ? Math.max(0, Math.min(qMax, Number(rawManual) || 0))
        : 0;
      scoreP4 += pts;
      details.part4[q.id] = {
        score: round2(pts),
        maxScore: qMax,
        graded: rawManual !== undefined && rawManual !== '' && rawManual !== null
      };
    });

    scoreP1 = round2(scoreP1);
    scoreP2 = round2(scoreP2);
    scoreP3 = round2(scoreP3);
    scoreP4 = round2(scoreP4);

    const maxP1 = round2(p1List.length * (Number(sc.part1PerQ) || 0.25));
    const maxP2 = round2(p2List.length * (Number(sc.part2PerQ) || 1.0));
    const maxP3 = round2(p3List.length * (sc.part3PerQ != null ? Number(sc.part3PerQ) : 0.5));
    maxP4 = round2(maxP4);

    const autoTotal = round2(scoreP1 + scoreP2 + scoreP3);
    const total = round2(autoTotal + scoreP4);
    const maxTotal = round2(maxP1 + maxP2 + maxP3 + maxP4);

    return {
      part1: scoreP1, maxP1, correctP1, totalP1: p1List.length,
      part2: scoreP2, maxP2, fullCorrectP2, totalP2: p2List.length,
      part3: scoreP3, maxP3, correctP3, totalP3: p3List.length,
      part4: scoreP4, maxP4, totalP4: p4List.length,
      autoTotal,
      total,
      maxTotal,
      details
    };
  }

  /**
   * Thống kê phổ điểm & câu hỏi sai nhiều nhất cho cả phòng thi
   */
  function computeRoomStats(room, submissions) {
    const submitted = (submissions || []).filter((s) => s.status === 'submitted' || s.status === 'locked');
    const buckets = Array(10).fill(0); // [0-1), [1-2), ..., [9-10]
    const labels = ['0–1', '1–2', '2–3', '3–4', '4–5', '5–6', '6–7', '7–8', '8–9', '9–10'];

    if (submitted.length === 0) {
      return {
        count: 0, avg: 0, min: 0, max: 0, passRate: 0, goodRate: 0,
        avgP1: 0, avgP2: 0, avgP3: 0, avgP4: 0,
        buckets, labels, hardestQuestions: []
      };
    }

    let sum = 0, sumP1 = 0, sumP2 = 0, sumP3 = 0, sumP4 = 0;
    let min = Infinity, max = -Infinity, pass = 0, good = 0;
    const missCounter = {};

    submitted.forEach((sub) => {
      const g = gradeSubmission(room, sub);
      sum += g.total;
      sumP1 += g.part1;
      sumP2 += g.part2;
      sumP3 += g.part3;
      sumP4 += g.part4;
      if (g.total < min) min = g.total;
      if (g.total > max) max = g.total;

      const norm10 = g.maxTotal > 0 ? (g.total / g.maxTotal) * 10 : g.total;
      if (norm10 >= 5.0) pass++;
      if (norm10 >= 8.0) good++;

      let bIdx = Math.floor(norm10);
      if (bIdx < 0) bIdx = 0;
      if (bIdx > 9) bIdx = 9;
      buckets[bIdx]++;

      // Đếm câu sai nhiều
      Object.keys(g.details.part1).forEach((qid) => {
        if (!g.details.part1[qid].correct) missCounter['Phần I - ' + qid] = (missCounter['Phần I - ' + qid] || 0) + 1;
      });
      Object.keys(g.details.part2).forEach((qid) => {
        if (g.details.part2[qid].hit < g.details.part2[qid].total) missCounter['Phần II - ' + qid] = (missCounter['Phần II - ' + qid] || 0) + 1;
      });
      Object.keys(g.details.part3).forEach((qid) => {
        if (!g.details.part3[qid].correct) missCounter['Phần III - ' + qid] = (missCounter['Phần III - ' + qid] || 0) + 1;
      });
    });

    const n = submitted.length;
    const hardestQuestions = Object.entries(missCounter)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6)
      .map(([label, misses]) => ({ label, misses, rate: Math.round((misses / n) * 100) }));

    return {
      count: n,
      avg: round2(sum / n),
      min: round2(min),
      max: round2(max),
      passRate: Math.round((pass / n) * 100),
      goodRate: Math.round((good / n) * 100),
      avgP1: round2(sumP1 / n),
      avgP2: round2(sumP2 / n),
      avgP3: round2(sumP3 / n),
      avgP4: round2(sumP4 / n),
      buckets,
      labels,
      hardestQuestions
    };
  }

  global.PTO.Grading = {
    PART2_RATIOS,
    round2,
    isShortAnswerCorrect,
    calcPart2QuestionScore,
    gradeSubmission,
    computeRoomStats
  };
})(window);
