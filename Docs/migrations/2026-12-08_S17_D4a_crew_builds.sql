-- ============================================================================
-- S17 Batch D4a — crew builds: several people on one assembly build
-- 2026-12-08  ·  D-ASM-67
--
-- Why: the Nov 12 demo with Jody and Ashley. Up to four people work one build:
-- an assembly line by operation (inserts / cap and clip / test), a handoff when
-- someone is pulled onto a hot job, and swarming an urgent job.
--
-- Matt's rulings (December 8, 2026):
--   1. No roles. People on a build are Operator 1, 2, 3 … in the order they
--      first joined it. Each person says what they are doing, in free text,
--      when they join (required once the tablet asks for it).
--   2. People join at the tablet; Jody naming the crew in advance is optional.
--   3. Every check is signed with two PINs from two different people. The
--      "not the assembler / not the crimper / not the puller" rules go.
--   4. A person is on one build at a time (a crimper logs into each build he
--      moves to). Joining a build pauses the person's session on any other.
--   5. Builds others are running are listed on the tablet to join.
--
-- What this changes
--   1. assembly_sessions.operator_no (fixed per person per build) and
--      .task_note (what the person is doing in that session).
--   2. assembly_session_clock_in(build, task_note) and
--      assembly_build_start(build, lots, second_pin, task_note): the note is
--      saved; it is required while app_settings.assembly_task_note_required is
--      true (seeded false, switched on when the tablet asks for it).
--      assembly_session_set_note(build, note) changes it mid-session.
--   3. Every check step takes two PINs: steps with 1 become 2 (release steps
--      excepted), a trigger keeps it so, and assembly_step_signoff drops the
--      "not the assembler" rule (two different people is still enforced).
--      assembly_build_closeout takes a second inspector PIN.
--   4. The crew (operator number, name, avatar, on now, what they are doing,
--      minutes, own count) on v_assembly_kiosk_builds, v_assembly_builds_board
--      and v_assembly_tv (column crew), and on the release review (people).
--
-- Unchanged: one person, one build at a time; time and counts per session;
-- labor minutes add up every person's time; leaving a build with others still
-- on it keeps it running; the last person out pauses it.
--
-- Applied on TEST by Claude on 2026-12-08 (migration s17_d4a_crew_builds) and
-- tested with a rolled-back run on AB-00023 with three TEST assembly accounts.
-- assembly_task_note_required stays false on TEST until the D4a tablet is on
-- test-skynet.
-- PROD: not yet — run after the D3a files. Do not run on PROD until told.
-- Sections 5 to 7 patch the live function bodies and stop the whole migration
-- if a body is not the one expected.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. Setting
-- ---------------------------------------------------------------------------
INSERT INTO public.app_settings (key, value, description, category, label, unit, sort_order) VALUES
  ('assembly_task_note_required', 'false'::jsonb,
   'When true, a person must say what they are doing (free text) to start or join an assembly build. Switch on once the tablet asks for it.',
   'assembly', 'Ask what each person is doing on a build', NULL, 100)
ON CONFLICT (key) DO NOTHING;

-- ---------------------------------------------------------------------------
-- 2. Operator numbers and what each person is doing
-- ---------------------------------------------------------------------------
ALTER TABLE public.assembly_sessions
  ADD COLUMN IF NOT EXISTS operator_no integer,
  ADD COLUMN IF NOT EXISTS task_note   text;
COMMENT ON COLUMN public.assembly_sessions.operator_no IS
  'D-ASM-67: the person''s number on this build (Operator 1, 2, 3 …), in the order people first joined it. The same in every session of that person on that build.';
COMMENT ON COLUMN public.assembly_sessions.task_note IS
  'D-ASM-67: what the person said they were doing in this session (free text, at most 200 characters).';

WITH firsts AS (
  SELECT build_id, profile_id, min(clock_in) AS first_in FROM public.assembly_sessions GROUP BY build_id, profile_id
), ranked AS (
  SELECT build_id, profile_id, row_number() OVER (PARTITION BY build_id ORDER BY first_in, profile_id) AS n FROM firsts
)
UPDATE public.assembly_sessions s SET operator_no = r.n
  FROM ranked r
 WHERE s.build_id = r.build_id AND s.profile_id = r.profile_id AND s.operator_no IS NULL;

CREATE INDEX IF NOT EXISTS assembly_sessions_build_profile_idx ON public.assembly_sessions (build_id, profile_id);

CREATE OR REPLACE FUNCTION public.assembly_sessions_operator_no_trg() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
BEGIN
  IF NEW.operator_no IS NULL THEN
    NEW.operator_no := (SELECT min(s.operator_no) FROM public.assembly_sessions s
                         WHERE s.build_id = NEW.build_id AND s.profile_id = NEW.profile_id);
  END IF;
  IF NEW.operator_no IS NULL THEN
    NEW.operator_no := (SELECT COALESCE(max(s.operator_no), 0) + 1 FROM public.assembly_sessions s WHERE s.build_id = NEW.build_id);
  END IF;
  NEW.task_note := NULLIF(left(btrim(COALESCE(NEW.task_note, '')), 200), '');
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.assembly_sessions_operator_no_trg() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS assembly_sessions_operator_no ON public.assembly_sessions;
CREATE TRIGGER assembly_sessions_operator_no BEFORE INSERT ON public.assembly_sessions
  FOR EACH ROW EXECUTE FUNCTION public.assembly_sessions_operator_no_trg();

-- ---------------------------------------------------------------------------
-- 3. Every check takes two PINs
-- ---------------------------------------------------------------------------
UPDATE public.assembly_checklist_steps SET pins_required = 2 WHERE pins_required = 1 AND step_type <> 'release';
UPDATE public.assembly_checklist_templates t SET updated_at = now()
 WHERE EXISTS (SELECT 1 FROM public.assembly_checklist_steps s WHERE s.template_id = t.id AND s.pins_required = 2);

CREATE OR REPLACE FUNCTION public.assembly_checklist_steps_two_pins_trg() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
BEGIN
  IF NEW.pins_required = 1 AND NEW.step_type <> 'release' THEN NEW.pins_required := 2; END IF;   -- D-ASM-67
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.assembly_checklist_steps_two_pins_trg() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS assembly_checklist_steps_two_pins ON public.assembly_checklist_steps;
CREATE TRIGGER assembly_checklist_steps_two_pins BEFORE INSERT OR UPDATE OF pins_required, step_type ON public.assembly_checklist_steps
  FOR EACH ROW EXECUTE FUNCTION public.assembly_checklist_steps_two_pins_trg();

-- ---------------------------------------------------------------------------
-- 4. Clock in with what you are doing; change it mid-session
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.assembly_session_clock_in(uuid);
CREATE OR REPLACE FUNCTION public.assembly_session_clock_in(p_build_id uuid, p_task_note text DEFAULT NULL) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE
  v_uid uuid := auth.uid(); b public.assembly_builds%ROWTYPE; v_id uuid;
  v_note text := NULLIF(left(btrim(COALESCE(p_task_note, '')), 200), '');
BEGIN
  PERFORM public._fb_gate(ARRAY['admin','assembly']);
  IF v_uid IS NULL THEN RAISE EXCEPTION 'Sign in first'; END IF;
  SELECT * INTO b FROM public.assembly_builds WHERE id = p_build_id FOR UPDATE;
  IF b.id IS NULL THEN RAISE EXCEPTION 'Unknown build'; END IF;
  IF b.status NOT IN ('in_progress', 'paused') THEN RAISE EXCEPTION 'Start this build first (status %)', b.status; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.assembly_component_lots WHERE build_id = p_build_id AND wave = b.wave_current) THEN
    RAISE EXCEPTION 'Pull the component lots before clocking in';
  END IF;
  SELECT id INTO v_id FROM public.assembly_sessions WHERE build_id = p_build_id AND profile_id = v_uid AND clock_out IS NULL;
  -- D-ASM-67: say what you are doing (once the tablet asks for it)
  IF v_id IS NULL AND v_note IS NULL AND public._assembly_setting_text('assembly_task_note_required', 'false') = 'true' THEN
    RAISE EXCEPTION 'Say what you are doing on this build';
  END IF;
  PERFORM public._assembly_pause_others(v_uid, p_build_id);
  IF v_id IS NULL THEN
    INSERT INTO public.assembly_sessions (build_id, wave, profile_id, task_note)
    VALUES (p_build_id, b.wave_current, v_uid, v_note) RETURNING id INTO v_id;
  ELSIF v_note IS NOT NULL THEN
    UPDATE public.assembly_sessions SET task_note = v_note WHERE id = v_id;
  END IF;
  UPDATE public.assembly_builds SET status = 'in_progress', assigned_to = COALESCE(assigned_to, v_uid) WHERE id = p_build_id;
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION public.assembly_session_clock_in(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.assembly_session_clock_in(uuid, text) TO authenticated, service_role, kiosk_assembler;

CREATE OR REPLACE FUNCTION public.assembly_session_set_note(p_build_id uuid, p_task_note text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE v_uid uuid := auth.uid(); v_note text := NULLIF(left(btrim(COALESCE(p_task_note, '')), 200), '');
BEGIN
  PERFORM public._fb_gate(ARRAY['admin','assembly']);
  IF v_uid IS NULL THEN RAISE EXCEPTION 'Sign in first'; END IF;
  IF v_note IS NULL THEN RAISE EXCEPTION 'Say what you are doing on this build'; END IF;
  UPDATE public.assembly_sessions SET task_note = v_note
   WHERE build_id = p_build_id AND profile_id = v_uid AND clock_out IS NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'You are not clocked in to this build'; END IF;
END $$;
REVOKE ALL ON FUNCTION public.assembly_session_set_note(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.assembly_session_set_note(uuid, text) TO authenticated, service_role, kiosk_assembler;

-- ---------------------------------------------------------------------------
-- 5. assembly_build_start: the starter's note (patched in place)
-- ---------------------------------------------------------------------------
DO $patch$
DECLARE d text; r record;
BEGIN
  d := pg_get_functiondef('public.assembly_build_start(uuid,jsonb,text)'::regprocedure);
  FOR r IN SELECT * FROM (VALUES
    ($o$p_second_pin text DEFAULT NULL::text)$o$,
     $n$p_second_pin text DEFAULT NULL::text, p_task_note text DEFAULT NULL::text)$n$),
    ($o$  IF v_uid IS NULL THEN RAISE EXCEPTION 'Sign in first'; END IF;
$o$,
     $n$  IF v_uid IS NULL THEN RAISE EXCEPTION 'Sign in first'; END IF;
  -- D-ASM-67: say what you are doing (once the tablet asks for it)
  IF public._assembly_setting_text('assembly_task_note_required', 'false') = 'true'
     AND NULLIF(btrim(COALESCE(p_task_note, '')), '') IS NULL
     AND NOT EXISTS (SELECT 1 FROM public.assembly_sessions WHERE build_id = p_build_id AND profile_id = v_uid AND clock_out IS NULL) THEN
    RAISE EXCEPTION 'Say what you are doing on this build';
  END IF;
$n$),
    ($o$v_session := public.assembly_session_clock_in(p_build_id);$o$,
     $n$v_session := public.assembly_session_clock_in(p_build_id, p_task_note);$n$),
    ($o$INSERT INTO public.assembly_sessions (build_id, wave, profile_id) VALUES (p_build_id, b.wave_current, v_uid) RETURNING id INTO v_session;$o$,
     $n$INSERT INTO public.assembly_sessions (build_id, wave, profile_id, task_note) VALUES (p_build_id, b.wave_current, v_uid, p_task_note) RETURNING id INTO v_session;$n$)
  ) v(o, n) LOOP
    IF (length(d) - length(replace(d, r.o, ''))) / length(r.o) <> 1 THEN
      RAISE EXCEPTION 'assembly_build_start is not the expected body: "%" must occur exactly once', left(r.o, 80);
    END IF;
    d := replace(d, r.o, r.n);
  END LOOP;
  DROP FUNCTION public.assembly_build_start(uuid, jsonb, text);
  EXECUTE d;
END $patch$;
REVOKE ALL ON FUNCTION public.assembly_build_start(uuid, jsonb, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.assembly_build_start(uuid, jsonb, text, text) TO authenticated, service_role, kiosk_assembler;

-- ---------------------------------------------------------------------------
-- 6. assembly_step_signoff: two PINs, two different people, no "not the assembler"
-- ---------------------------------------------------------------------------
DO $patch$
DECLARE d text; r record; v_sig regprocedure := 'public.assembly_step_signoff(uuid,uuid,text[],jsonb,text)'::regprocedure;
BEGIN
  d := pg_get_functiondef(v_sig);
  FOR r IN SELECT * FROM (VALUES
    ($o$IF COALESCE(array_length(p_pins, 1), 0) < s.pins_required THEN RAISE EXCEPTION 'This step needs % PIN(s)', s.pins_required; END IF;$o$,
     $n$IF COALESCE(array_length(p_pins, 1), 0) < 2 THEN RAISE EXCEPTION 'This check needs two PINs from two different people'; END IF;  -- D-ASM-67$n$),
    ($o$IF s.distinct_from IS NOT NULL AND b.assigned_to IS NOT NULL AND v_pin1 = b.assigned_to THEN$o$,
     $n$IF false THEN  -- D-ASM-67: the "not the assembler" rule is gone; two different people sign every check$n$),
    ($o$IF s.pins_required = 2 THEN$o$,
     $n$IF s.pins_required > 0 THEN  -- D-ASM-67: always a second PIN$n$)
  ) v(o, n) LOOP
    IF (length(d) - length(replace(d, r.o, ''))) / length(r.o) <> 1 THEN
      RAISE EXCEPTION 'assembly_step_signoff is not the expected body: "%" must occur exactly once', left(r.o, 80);
    END IF;
    d := replace(d, r.o, r.n);
  END LOOP;
  EXECUTE d;
END $patch$;

-- ---------------------------------------------------------------------------
-- 7. assembly_build_closeout: a second inspector PIN; the release review lists operators
-- ---------------------------------------------------------------------------
DO $patch$
DECLARE d text; r record;
BEGIN
  d := pg_get_functiondef('public.assembly_build_closeout(uuid,integer,integer,text)'::regprocedure);
  FOR r IN SELECT * FROM (VALUES
    ($o$p_inspector_pin text DEFAULT NULL::text)$o$,
     $n$p_inspector_pin text DEFAULT NULL::text, p_inspector_pin_2 text DEFAULT NULL::text)$n$),
    ($o$AND s.step_type = 'inspect' AND s.pins_required = 1$o$,
     $n$AND s.step_type = 'inspect' AND s.pins_required > 0$n$),
    ($o$ARRAY[p_inspector_pin]$o$,
     $n$ARRAY[p_inspector_pin, p_inspector_pin_2]$n$)
  ) v(o, n) LOOP
    IF (length(d) - length(replace(d, r.o, ''))) / length(r.o) <> 1 THEN
      RAISE EXCEPTION 'assembly_build_closeout is not the expected body: "%" must occur exactly once', left(r.o, 80);
    END IF;
    d := replace(d, r.o, r.n);
  END LOOP;
  DROP FUNCTION public.assembly_build_closeout(uuid, integer, integer, text);
  EXECUTE d;

  d := pg_get_functiondef('public.assembly_build_review(uuid)'::regprocedure);
  FOR r IN SELECT * FROM (VALUES
    ($o$jsonb_build_object('name', x.name, 'minutes', x.minutes) ORDER BY x.name)$o$,
     $n$jsonb_build_object('name', x.name, 'minutes', x.minutes, 'operator_no', x.operator_no, 'notes', x.notes, 'qty_done', x.qty_done) ORDER BY x.operator_no NULLS LAST, x.name)$n$),
    ($o$SELECT COALESCE(pr.full_name, pr.username) AS name,$o$,
     $n$SELECT COALESCE(pr.full_name, pr.username) AS name, min(s.operator_no) AS operator_no,
                     string_agg(DISTINCT s.task_note, '; ') AS notes, sum(s.qty_done)::integer AS qty_done,$n$)
  ) v(o, n) LOOP
    IF (length(d) - length(replace(d, r.o, ''))) / length(r.o) <> 1 THEN
      RAISE EXCEPTION 'assembly_build_review is not the expected body: "%" must occur exactly once', left(r.o, 80);
    END IF;
    d := replace(d, r.o, r.n);
  END LOOP;
  EXECUTE d;
END $patch$;
REVOKE ALL ON FUNCTION public.assembly_build_closeout(uuid, integer, integer, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.assembly_build_closeout(uuid, integer, integer, text, text) TO authenticated, service_role, kiosk_assembler;

-- ---------------------------------------------------------------------------
-- 8. The crew on the tablet, the Board and the TV (new column last)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE VIEW public.v_assembly_kiosk_builds WITH (security_invoker = true) AS
 SELECT b.id, b.build_number, b.part_number, p.description AS part_description, b.quantity, b.build_kind, b.status, b.priority,
    b.wave_count, b.wave_current, b.assigned_to,
    pa.full_name AS assigned_name, pa.avatar_icon AS assigned_avatar_icon, pa.avatar_color AS assigned_avatar_color,
    b.checklist_template_id, t.name AS template_name, t.status AS template_status,
    b.assembly_lot_number, b.rework_source_lot, b.program_id, b.note, b.created_at, b.started_at,
    ( SELECT min(r.due_date) FROM public.assembly_requests r WHERE r.build_id = b.id) AS earliest_due,
    (EXISTS ( SELECT 1 FROM public.assembly_component_lots cl WHERE cl.build_id = b.id AND cl.wave = b.wave_current)) AS lots_pulled,
    ( SELECT count(*)::integer FROM public.assembly_sessions s WHERE s.build_id = b.id AND s.clock_out IS NULL) AS open_sessions,
    ( SELECT COALESCE(sum(EXTRACT(epoch FROM COALESCE(s.clock_out, now()) - s.clock_in) / 60::numeric), 0::numeric)::numeric(10,1)
        FROM public.assembly_sessions s WHERE s.build_id = b.id) AS minutes_total,
    ( SELECT jsonb_agg(jsonb_build_object('step_id', s.id, 'order', s.step_order, 'type', s.step_type, 'label', s.label,
                                          'pins', s.pins_required, 'readings', s.readings_count, 'unit', s.reading_unit,
                                          'threshold', s.threshold_min, 'sample', s.sample_qty, 'text', s.instruction_text,
                                          'signed', so.id IS NOT NULL, 'result', so.result, 'signed_at', so.signed_at) ORDER BY s.step_order)
        FROM public.assembly_checklist_steps s
        LEFT JOIN public.assembly_step_signoffs so ON so.step_id = s.id AND so.build_id = b.id AND so.wave = b.wave_current
       WHERE s.template_id = public._assembly_template_for_wave(b.id)) AS steps,
    ( SELECT COALESCE(jsonb_agg(jsonb_build_object(
               'profile_id', c.profile_id, 'operator_no', c.operator_no, 'name', COALESCE(pr.full_name, pr.username),
               'avatar_icon', pr.avatar_icon, 'avatar_color', pr.avatar_color, 'on_now', c.on_now,
               'task_note', c.task_note, 'minutes', c.minutes, 'qty_done', c.qty_done) ORDER BY c.operator_no NULLS LAST), '[]'::jsonb)
        FROM (SELECT s.profile_id, min(s.operator_no) AS operator_no, bool_or(s.clock_out IS NULL) AS on_now,
                     (array_agg(s.task_note ORDER BY s.clock_in DESC) FILTER (WHERE s.task_note IS NOT NULL))[1] AS task_note,
                     round(sum(EXTRACT(epoch FROM COALESCE(s.clock_out, now()) - s.clock_in)) / 60, 1) AS minutes,
                     sum(s.qty_done)::integer AS qty_done
                FROM public.assembly_sessions s WHERE s.build_id = b.id GROUP BY s.profile_id) c
        LEFT JOIN public.profiles pr ON pr.id = c.profile_id) AS crew
   FROM public.assembly_builds b
     LEFT JOIN public.parts p ON p.id = b.part_id
     LEFT JOIN public.profiles pa ON pa.id = b.assigned_to
     LEFT JOIN public.assembly_checklist_templates t ON t.id = b.checklist_template_id
  WHERE b.status = ANY (ARRAY['requested'::text, 'assigned'::text, 'in_progress'::text, 'paused'::text]);

CREATE OR REPLACE VIEW public.v_assembly_tv WITH (security_invoker = true) AS
 SELECT b.id, b.build_number, b.part_number, b.quantity, b.status, b.priority, b.build_kind, b.wave_current, b.wave_count,
    pa.full_name AS assigned_name, pa.avatar_icon, pa.avatar_color,
    ( SELECT min(r.due_date) FROM public.assembly_requests r WHERE r.build_id = b.id) AS earliest_due,
    (( SELECT min(r.due_date) FROM public.assembly_requests r WHERE r.build_id = b.id)) < CURRENT_DATE AS late,
    ( SELECT count(*)::integer FROM public.assembly_sessions s WHERE s.build_id = b.id AND s.clock_out IS NULL) AS open_sessions,
    b.started_at, b.completed_at, b.assembly_lot_number,
    ( SELECT COALESCE(jsonb_agg(jsonb_build_object(
               'profile_id', c.profile_id, 'operator_no', c.operator_no, 'name', COALESCE(pr.full_name, pr.username),
               'avatar_icon', pr.avatar_icon, 'avatar_color', pr.avatar_color, 'on_now', c.on_now,
               'task_note', c.task_note, 'minutes', c.minutes, 'qty_done', c.qty_done) ORDER BY c.operator_no NULLS LAST), '[]'::jsonb)
        FROM (SELECT s.profile_id, min(s.operator_no) AS operator_no, bool_or(s.clock_out IS NULL) AS on_now,
                     (array_agg(s.task_note ORDER BY s.clock_in DESC) FILTER (WHERE s.task_note IS NOT NULL))[1] AS task_note,
                     round(sum(EXTRACT(epoch FROM COALESCE(s.clock_out, now()) - s.clock_in)) / 60, 1) AS minutes,
                     sum(s.qty_done)::integer AS qty_done
                FROM public.assembly_sessions s WHERE s.build_id = b.id GROUP BY s.profile_id) c
        LEFT JOIN public.profiles pr ON pr.id = c.profile_id) AS crew
   FROM public.assembly_builds b
     LEFT JOIN public.profiles pa ON pa.id = b.assigned_to
  WHERE (b.status = ANY (ARRAY['requested'::text, 'assigned'::text, 'in_progress'::text, 'paused'::text, 'complete'::text]))
     OR b.status = 'released'::text AND b.released_at > (now() - '24:00:00'::interval);

CREATE OR REPLACE VIEW public.v_assembly_builds_board WITH (security_invoker = true) AS
 SELECT b.id, b.build_number, b.part_id, b.part_number, b.quantity, b.build_kind, b.status, b.priority,
    b.wave_count, b.wave_current, b.work_order_assembly_id, b.program_id, b.program_final_lot_id,
    b.checklist_template_id, b.assembly_lot_number, b.rework_source_lot, b.fb_mo_id, b.fb_mo_num, b.fb_post_status,
    b.bench_id, b.assigned_to, b.assigned_at, b.good_quantity, b.bad_quantity, b.started_at, b.completed_at,
    b.released_by, b.released_at, b.cancelled_by, b.cancelled_at, b.cancel_reason, b.note, b.created_by,
    b.created_at, b.updated_at, b.fb_mo_state, b.fb_mo_error, b.fb_post_diff, b.fb_posted_qty, b.fb_posted_at,
    b.fb_verified_at,
    p.description AS part_description,
    p.assembly_family,
    bn.name AS bench_name,
    pa.full_name AS assigned_name,
    pa.avatar_icon AS assigned_avatar_icon,
    pa.avatar_color AS assigned_avatar_color,
    t.name AS template_name,
    t.status AS template_status,
    ( SELECT count(*)::integer FROM public.assembly_requests r WHERE r.build_id = b.id) AS request_count,
    ( SELECT count(*)::integer FROM public.assembly_sessions s WHERE s.build_id = b.id AND s.clock_out IS NULL) AS open_sessions,
    ( SELECT COALESCE(sum(EXTRACT(epoch FROM COALESCE(s.clock_out, now()) - s.clock_in) / 60::numeric), 0::numeric)::numeric(10,1)
        FROM public.assembly_sessions s WHERE s.build_id = b.id) AS minutes_total,
    ( SELECT count(*)::integer FROM public.assembly_component_lots cl WHERE cl.build_id = b.id) AS lots_recorded,
    wo.wo_number,
    wo.due_date AS wo_due_date,
    wo.customer::text AS wo_customer,
    ( SELECT COALESCE(jsonb_agg(jsonb_build_object(
               'profile_id', c.profile_id, 'operator_no', c.operator_no, 'name', COALESCE(pr.full_name, pr.username),
               'avatar_icon', pr.avatar_icon, 'avatar_color', pr.avatar_color, 'on_now', c.on_now,
               'task_note', c.task_note, 'minutes', c.minutes, 'qty_done', c.qty_done) ORDER BY c.operator_no NULLS LAST), '[]'::jsonb)
        FROM (SELECT s.profile_id, min(s.operator_no) AS operator_no, bool_or(s.clock_out IS NULL) AS on_now,
                     (array_agg(s.task_note ORDER BY s.clock_in DESC) FILTER (WHERE s.task_note IS NOT NULL))[1] AS task_note,
                     round(sum(EXTRACT(epoch FROM COALESCE(s.clock_out, now()) - s.clock_in)) / 60, 1) AS minutes,
                     sum(s.qty_done)::integer AS qty_done
                FROM public.assembly_sessions s WHERE s.build_id = b.id GROUP BY s.profile_id) c
        LEFT JOIN public.profiles pr ON pr.id = c.profile_id) AS crew
   FROM public.assembly_builds b
     LEFT JOIN public.parts p ON p.id = b.part_id
     LEFT JOIN public.assembly_benches bn ON bn.id = b.bench_id
     LEFT JOIN public.profiles pa ON pa.id = b.assigned_to
     LEFT JOIN public.assembly_checklist_templates t ON t.id = b.checklist_template_id
     LEFT JOIN public.work_order_assemblies woa ON woa.id = b.work_order_assembly_id
     LEFT JOIN public.work_orders wo ON wo.id = woa.work_order_id;

-- ---------------------------------------------------------------------------
-- 9. Check (run after the file; every column should be true)
-- ---------------------------------------------------------------------------
SELECT
  (SELECT count(*) = 1 FROM public.app_settings WHERE key = 'assembly_task_note_required')                                   AS setting_seeded,
  (SELECT count(*) = 2 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'assembly_sessions'
     AND column_name IN ('operator_no', 'task_note'))                                                                         AS session_columns,
  NOT EXISTS (SELECT 1 FROM public.assembly_sessions WHERE operator_no IS NULL)                                               AS operators_numbered,
  NOT EXISTS (SELECT 1 FROM public.assembly_checklist_steps WHERE pins_required = 1 AND step_type <> 'release')               AS two_pins_everywhere,
  to_regprocedure('public.assembly_session_clock_in(uuid,text)') IS NOT NULL AND to_regprocedure('public.assembly_session_clock_in(uuid)') IS NULL
    AND to_regprocedure('public.assembly_build_start(uuid,jsonb,text,text)') IS NOT NULL AND to_regprocedure('public.assembly_build_start(uuid,jsonb,text)') IS NULL
    AND to_regprocedure('public.assembly_build_closeout(uuid,integer,integer,text,text)') IS NOT NULL
    AND to_regprocedure('public.assembly_build_closeout(uuid,integer,integer,text)') IS NULL                                AS signatures_ok,
  (SELECT count(*) = 3 FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'crew'
     AND table_name IN ('v_assembly_kiosk_builds', 'v_assembly_builds_board', 'v_assembly_tv'))                               AS crew_columns,
  has_function_privilege('kiosk_assembler', 'public.assembly_build_start(uuid,jsonb,text,text)', 'EXECUTE')
    AND has_function_privilege('kiosk_assembler', 'public.assembly_session_clock_in(uuid,text)', 'EXECUTE')
    AND has_function_privilege('kiosk_assembler', 'public.assembly_build_closeout(uuid,integer,integer,text,text)', 'EXECUTE')
    AND has_function_privilege('kiosk_assembler', 'public.assembly_session_set_note(uuid,text)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'public.assembly_session_set_note(uuid,text)', 'EXECUTE')                       AS grants_ok;
