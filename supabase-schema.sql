-- ============================================================================
-- SUPABASE SCHEMA + RLS + REALTIME — PHÒNG THI ONLINE ĐỘC LẬP (THPT PHẠM VĂN ĐỒNG)
-- Khớp 100% với src/supabaseAdapter.js (@supabase/supabase-js v2):
--   1. public.rooms       : Đề công khai (exam_public — KHÔNG chứa đáp án)
--   2. public.room_keys   : Khóa đáp án riêng của Giáo viên (RLS chỉ cho authenticated)
--   3. public.submissions : Nháp 10s, cảnh báo chuyển tab & bài nộp (UNIQUE room_code, student_code)
-- ============================================================================

-- 1. Bảng phòng thi công khai (KHÔNG chứa answerKey)
CREATE TABLE IF NOT EXISTS public.rooms (
  room_code TEXT PRIMARY KEY CHECK (char_length(room_code) = 6),
  title TEXT NOT NULL DEFAULT '',
  duration_minutes INTEGER NOT NULL DEFAULT 45,
  is_open BOOLEAN NOT NULL DEFAULT true,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  score_config JSONB NOT NULL DEFAULT '{"part1PerQ": 0.25, "part2PerQ": 1.0, "part3PerQ": 0.5}'::jsonb,
  options JSONB NOT NULL DEFAULT '{}'::jsonb,
  exam_public JSONB NOT NULL,
  wmf_overrides JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Bổ sung các cột an toàn nếu bảng public.rooms đã tạo từ phiên bản cũ hơn
ALTER TABLE public.rooms ADD COLUMN IF NOT EXISTS duration_minutes INTEGER NOT NULL DEFAULT 45;
ALTER TABLE public.rooms ADD COLUMN IF NOT EXISTS is_open BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE public.rooms ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'open';
ALTER TABLE public.rooms ADD COLUMN IF NOT EXISTS score_config JSONB NOT NULL DEFAULT '{"part1PerQ": 0.25, "part2PerQ": 1.0, "part3PerQ": 0.5}'::jsonb;
ALTER TABLE public.rooms ADD COLUMN IF NOT EXISTS options JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE public.rooms ADD COLUMN IF NOT EXISTS wmf_overrides JSONB NOT NULL DEFAULT '{}'::jsonb;

-- 2. Bảng khóa đáp án riêng của Giáo viên (chặn tuyệt đối role anon đọc)
CREATE TABLE IF NOT EXISTS public.room_keys (
  room_code TEXT PRIMARY KEY REFERENCES public.rooms(room_code) ON DELETE CASCADE,
  answer_key JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 3. Bảng bài làm, lưu nháp 10 giây & cảnh báo chuyển tab (upsert theo room_code + student_code)
CREATE TABLE IF NOT EXISTS public.submissions (
  id BIGSERIAL PRIMARY KEY,
  room_code TEXT NOT NULL REFERENCES public.rooms(room_code) ON DELETE CASCADE,
  student_code TEXT NOT NULL,
  student_name TEXT NOT NULL DEFAULT '',
  class_name TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'in_progress' CHECK (status IN ('in_progress', 'submitted', 'locked')),
  violations INTEGER NOT NULL DEFAULT 0 CHECK (violations >= 0),
  violation_log JSONB NOT NULL DEFAULT '[]'::jsonb,
  answers JSONB NOT NULL DEFAULT '{}'::jsonb,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  submitted_at TIMESTAMPTZ NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT submissions_room_student_unique UNIQUE (room_code, student_code)
);

CREATE INDEX IF NOT EXISTS idx_submissions_room_code ON public.submissions(room_code);

-- ============================================================================
-- BẬT ROW LEVEL SECURITY (RLS)
-- ============================================================================
ALTER TABLE public.rooms ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.room_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.submissions ENABLE ROW LEVEL SECURITY;

-- Policy cho `rooms`:
-- Học sinh (anon) được đọc đề công khai (exam_public đã cắt sạch đáp án)
DROP POLICY IF EXISTS "rooms_select_public" ON public.rooms;
CREATE POLICY "rooms_select_public"
  ON public.rooms FOR SELECT
  TO anon, authenticated
  USING (true);

-- Cho phép quản trị phòng nhanh (nếu triển khai có đăng nhập Supabase Auth cho GV, đổi thành TO authenticated)
DROP POLICY IF EXISTS "rooms_manage_teacher" ON public.rooms;
CREATE POLICY "rooms_manage_teacher"
  ON public.rooms FOR ALL
  TO anon, authenticated
  USING (true)
  WITH CHECK (true);

-- Policy cho `room_keys`:
-- CHỈ Giáo viên đã đăng nhập Auth (authenticated) mới được đọc/ghi khóa đáp án trên Cloud;
-- khi không đăng nhập Auth, khóa đáp án chỉ lưu cục bộ an toàn trên máy Giáo viên.
DROP POLICY IF EXISTS "room_keys_teacher_only" ON public.room_keys;
CREATE POLICY "room_keys_teacher_only"
  ON public.room_keys FOR ALL
  TO authenticated
  USING (true)
  WITH CHECK (true);

-- Policy cho `submissions`:
-- Học sinh được upsert nháp mỗi 10s và nộp bài theo (room_code, student_code)
DROP POLICY IF EXISTS "submissions_insert_student" ON public.submissions;
CREATE POLICY "submissions_insert_student"
  ON public.submissions FOR INSERT
  TO anon, authenticated
  WITH CHECK (true);

DROP POLICY IF EXISTS "submissions_update_student" ON public.submissions;
CREATE POLICY "submissions_update_student"
  ON public.submissions FOR UPDATE
  TO anon, authenticated
  USING (true)
  WITH CHECK (true);

DROP POLICY IF EXISTS "submissions_select_monitor" ON public.submissions;
CREATE POLICY "submissions_select_monitor"
  ON public.submissions FOR SELECT
  TO anon, authenticated
  USING (true);

DROP POLICY IF EXISTS "submissions_delete_teacher" ON public.submissions;
CREATE POLICY "submissions_delete_teacher"
  ON public.submissions FOR DELETE
  TO anon, authenticated
  USING (true);

-- ============================================================================
-- BẬT REALTIME (postgres_changes) CHO BẢNG `submissions`
-- ============================================================================
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime'
      AND schemaname = 'public'
      AND tablename = 'submissions'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.submissions;
  END IF;
END $$;
