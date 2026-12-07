-- ============================================================================
-- S17 Batch D3a — machined orders end to end
-- 2026-12-07  ·  D-ASM-65
--
-- Why: a sales order that needs machining stopped at "ready for assembly".
-- Nothing added the machined lot to Fishbowl, nothing created the work order's
-- assembly build, and a build linked to a work order could not reach TCO.
--
-- Matt's rulings (2026-12-07), which replace the timing in D-ASM-13:
--   * Nothing waits for TCO. A machined lot goes to Fishbowl as soon as Roger
--     has cleared it.
--   * The lot that goes to Fishbowl is the finishing lot (FLN).
--   * TCO still closes the work order's paperwork, afterwards.
--
-- What this adds
--   1. fb_clearance_adds: one row per machined lot to add to Fishbowl.
--        - No outsourcing on the job: one row per finishing batch, when Roger
--          approves the batch. Lot = the batch's FLN. Quantity = the good
--          count he entered.
--        - Outsourcing on the job: one row for the job, when the last
--          outsourced step is back and the job moves on. Quantity = what came
--          back (job_effective_qty). Lot = the job's FLN.
--        - A job with no finishing batches: one row when the job moves on.
--      Cost: parts.unit_cost when above zero, else Fishbowl's standard cost
--      when above zero, else the row is held for a person (rule of Nov 3).
--      A row that cannot be sent is held with the reason. Nothing retries by
--      itself: a person retries, or adds the lot by hand and marks it.
--      The bridge command is inventory_add (the queue already accepts it).
--   2. A work order's assembly build is created by itself when its last
--      machined component is cleared. Quantity = the work order's assembly
--      quantity, or fewer when the cleared components cannot make that many.
--      When the build cannot be created (no approved checklist, nested work
--      order) the reason is kept on the work order's assembly row and shown
--      in v_assembly_wo_waiting; assembly_build_create_for_wo retries.
--   3. Releasing a build linked to a work order (the reviewed release, D2b):
--        - posts to Fishbowl exactly like any other build (D2a),
--        - fills the customer order line by the build's GOOD quantity,
--        - moves the component jobs to pending_tco, so TCO Review lists the
--          work order, and sets the work order's assembly row to pending_tco.
--      TCO then closes the paperwork as it always has.
--   4. While a linked build runs, its component jobs show in_assembly.
--      A cleared component job that would go to pending_tco goes to
--      ready_for_assembly instead, on the server, while the switch below is on
--      (so the order line is filled by the build, not by a component).
--   5. One live build per work order assembly: a cancelled build no longer
--      blocks a new one.
--   6. The tablet marks the lots that were made for the build's own work
--      order (lots[].this_order) and lists them first.
--   7. v_assembly_builds_board gains wo_number, wo_due_date, wo_customer.
--
-- Switches (app_settings), both seeded false:
--   fb_clearance_add_enabled      the adds in 1
--   assembly_wo_builds_enabled    the builds in 2
-- 3 to 7 act only on builds linked to a work order, which only 2 creates.
--
-- Not in this file: the "order left short" prompt (D3b), the shipped-lot
-- check, nested work orders, merged jobs.
--
-- Applied on TEST by Claude on 2026-12-07 (migrations s17_d3a_machined_orders
-- and s17_d3a_route_to_assembly; this file is the two together, section 11 is
-- the second). On TEST assembly_wo_builds_enabled was then set true;
-- fb_clearance_add_enabled stays false until bridge 1.14 (the inventory_add
-- handler) is running.
-- PROD: not yet — Batch D is not complete. Do not run on PROD until told.
-- Run after D2b.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. Settings
-- ---------------------------------------------------------------------------
INSERT INTO public.app_settings (key, value, description, category, label, unit, sort_order) VALUES
  ('fb_clearance_add_enabled', 'false'::jsonb,
   'When true, a machined lot is added to Fishbowl inventory as soon as it is cleared: when its finishing batch is approved, or, for an outsourced job, when the last outsourced step is back. Only parts inside the write fence (fb_write_part_prefix). When false nothing is recorded or sent.',
   'fishbowl', 'Add cleared machined lots to Fishbowl automatically', NULL, 70),
  ('fb_clearance_add_location_id', '3'::jsonb,
   'The Fishbowl location id a cleared machined lot is added to. 3 is Receiving in the Main location group.',
   'fishbowl', 'Fishbowl location for a cleared machined lot', NULL, 80),
  ('assembly_wo_builds_enabled', 'false'::jsonb,
   'When true, a work order''s assembly build is created on the Assembly Board as soon as its last machined component is cleared. Releasing that build posts it to Fishbowl and sends the work order on to TCO.',
   'assembly', 'Create a work order''s assembly build when its components are cleared', NULL, 90)
ON CONFLICT (key) DO NOTHING;

-- ---------------------------------------------------------------------------
-- 2. The ledger of machined lots to add to Fishbowl
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.fb_clearance_adds (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source            text NOT NULL CHECK (source IN ('batch', 'job')),
  job_id            uuid REFERENCES public.jobs(id) ON DELETE SET NULL,
  job_number        text,
  finishing_send_id uuid REFERENCES public.finishing_sends(id) ON DELETE SET NULL,
  work_order_id     uuid REFERENCES public.work_orders(id) ON DELETE SET NULL,
  wo_number         text,
  part_id           uuid REFERENCES public.parts(id),
  part_number       text NOT NULL,
  lot_number        text,
  quantity          integer NOT NULL CHECK (quantity > 0),
  unit_cost         numeric,
  cost_source       text CHECK (cost_source IS NULL OR cost_source IN ('skynet', 'fishbowl_std')),
  location_id       integer,
  status            text NOT NULL DEFAULT 'held' CHECK (status IN ('held', 'queued', 'done', 'failed', 'manual')),
  hold_code         text CHECK (hold_code IS NULL OR hold_code IN ('new', 'no_lot', 'multi_lot', 'no_cost', 'version', 'switched_off')),
  hold_reason       text,
  error             text,
  attempts          integer NOT NULL DEFAULT 0,
  command_id        bigint REFERENCES public.fb_push_commands(id) ON DELETE SET NULL,
  fb_result         jsonb,
  created_by        uuid,
  created_at        timestamptz NOT NULL DEFAULT now(),
  queued_at         timestamptz,
  done_at           timestamptz,
  resolved_by       uuid,
  resolved_at       timestamptz,
  resolved_note     text,
  updated_at        timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE public.fb_clearance_adds IS
  'S17 D3a (D-ASM-65): one row per machined lot to add to Fishbowl inventory when it is cleared. held = waiting for a person (hold_reason says why); queued = with the bridge; done = added; failed = the bridge could not (error says why); manual = a person added it by hand.';

CREATE UNIQUE INDEX IF NOT EXISTS fb_clearance_adds_send_once ON public.fb_clearance_adds (finishing_send_id) WHERE finishing_send_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS fb_clearance_adds_job_once  ON public.fb_clearance_adds (job_id) WHERE source = 'job';
CREATE INDEX IF NOT EXISTS fb_clearance_adds_job_idx     ON public.fb_clearance_adds (job_id);
CREATE INDEX IF NOT EXISTS fb_clearance_adds_status_idx  ON public.fb_clearance_adds (status);
CREATE INDEX IF NOT EXISTS fb_clearance_adds_command_idx ON public.fb_clearance_adds (command_id);
CREATE INDEX IF NOT EXISTS fb_clearance_adds_lot_idx     ON public.fb_clearance_adds (part_number, lot_number);

ALTER TABLE public.fb_clearance_adds ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS fb_clearance_adds_read ON public.fb_clearance_adds;
CREATE POLICY fb_clearance_adds_read ON public.fb_clearance_adds FOR SELECT TO authenticated USING (true);
REVOKE ALL ON public.fb_clearance_adds FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.fb_clearance_adds TO authenticated;
GRANT ALL ON public.fb_clearance_adds TO service_role;

-- ---------------------------------------------------------------------------
-- 3. Cost of a machined lot (rule of Nov 3)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._fb_clearance_cost(p_part_id uuid, p_part_number text, OUT cost numeric, OUT source text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE v numeric;
BEGIN
  v := (SELECT p.unit_cost FROM public.parts p WHERE p.id = p_part_id);
  IF v IS NOT NULL AND v > 0 THEN cost := v; source := 'skynet'; RETURN; END IF;
  v := (SELECT c.std_cost FROM public.fb_part_costs c
         WHERE c.part_num = p_part_number OR c.part_key = upper(btrim(p_part_number))
         ORDER BY (c.part_num = p_part_number) DESC LIMIT 1);
  IF v IS NOT NULL AND v > 0 THEN cost := v; source := 'fishbowl_std'; RETURN; END IF;
  cost := NULL; source := NULL;
END $$;
REVOKE ALL ON FUNCTION public._fb_clearance_cost(uuid, text) FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 4. Send one row to the bridge, or hold it with the reason
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._fb_clearance_try_queue(p_id uuid) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE
  r public.fb_clearance_adds%ROWTYPE; v_lot text; v_cost numeric; v_src text; v_ver text; v_min text;
  v_loc integer; v_attempt integer; v_cmd bigint; v_code text; v_reason text;
BEGIN
  SELECT * INTO r FROM public.fb_clearance_adds WHERE id = p_id FOR UPDATE;
  IF r.id IS NULL THEN RAISE EXCEPTION 'Unknown Fishbowl add'; END IF;
  IF r.status NOT IN ('held', 'failed') THEN RETURN r.status; END IF;
  IF r.hold_code = 'multi_lot' THEN RETURN 'held'; END IF;          -- only a person can split it

  v_lot := NULLIF(btrim(COALESCE(r.lot_number, '')), '');
  IF v_lot IS NULL AND r.finishing_send_id IS NOT NULL THEN
    v_lot := (SELECT NULLIF(btrim(fs.finishing_lot_number), '') FROM public.finishing_sends fs WHERE fs.id = r.finishing_send_id);
  END IF;
  IF v_lot IS NULL THEN
    v_lot := (SELECT NULLIF(btrim(j.finishing_lot_number), '') FROM public.jobs j WHERE j.id = r.job_id);
  END IF;
  SELECT c.cost, c.source INTO v_cost, v_src FROM public._fb_clearance_cost(r.part_id, r.part_number) c;
  v_min := public._assembly_setting_text('fb_auto_post_min_version', '26.11');
  v_ver := (SELECT s.fishbowl_version FROM public.fb_sync_state s WHERE s.id = 1);

  IF v_lot IS NULL THEN
    v_code := 'no_lot';
    v_reason := 'No finishing lot is recorded for ' || COALESCE(r.job_number, 'this job') || '. Record it, then retry.';
  ELSIF v_cost IS NULL THEN
    v_code := 'no_cost';
    v_reason := 'No cost for ' || r.part_number || ': enter its unit cost in the Armory, then retry.';
  ELSIF NOT public._fb_version_at_least(v_ver, v_min) THEN
    v_code := 'version';
    v_reason := format('Fishbowl %s is older than %s, the lowest version this add is proven on. Add the lot by hand.', COALESCE(v_ver, '(version unknown)'), v_min);
  ELSIF public._assembly_setting_text('fb_clearance_add_enabled', 'false') <> 'true' THEN
    v_code := 'switched_off';
    v_reason := 'Automatic adds are switched off. Add the lot by hand, or retry when they are on.';
  END IF;

  IF v_code IS NOT NULL THEN
    UPDATE public.fb_clearance_adds
       SET status = 'held', hold_code = v_code, hold_reason = v_reason, lot_number = COALESCE(v_lot, lot_number),
           unit_cost = v_cost, cost_source = v_src, updated_at = now()
     WHERE id = p_id;
    RETURN 'held';
  END IF;

  v_loc := NULLIF(public._assembly_setting_text('fb_clearance_add_location_id', '3'), '')::integer;
  v_attempt := r.attempts + 1;
  v_cmd := public.fb_push_enqueue_cmd(
    'inventory_add',
    jsonb_build_object(
      'add_id', r.id, 'source', r.source, 'job_number', r.job_number, 'wo_number', r.wo_number,
      'part_number', r.part_number, 'lot', v_lot, 'quantity', r.quantity,
      'unit_cost', v_cost, 'cost_source', v_src, 'location_id', v_loc,
      'note', btrim(format('SkyNet %s %s', COALESCE(r.job_number, ''), COALESCE(r.wo_number, ''))),
      'min_version', v_min, 'attempt', v_attempt,
      'write_part_prefix', btrim(public._assembly_setting_text('fb_write_part_prefix', 'SKYTEST-'))),
    'inventory_add:' || r.id::text || ':' || v_attempt::text,
    format('Add %s lot %s x %s', r.part_number, v_lot, r.quantity) || CASE WHEN v_attempt > 1 THEN ' (attempt ' || v_attempt || ')' ELSE '' END,
    NULL);
  UPDATE public.fb_clearance_adds
     SET status = 'queued', hold_code = NULL, hold_reason = NULL, error = NULL,
         lot_number = v_lot, unit_cost = v_cost, cost_source = v_src, location_id = v_loc,
         attempts = v_attempt, command_id = v_cmd, queued_at = now(), updated_at = now()
   WHERE id = p_id;
  RETURN 'queued';
END $$;
REVOKE ALL ON FUNCTION public._fb_clearance_try_queue(uuid) FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 5. Work out what a job owes Fishbowl and record what is missing. Safe to run
--    again: a batch or a job is never recorded twice.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._fb_clearance_sync_job(p_job_id uuid) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE
  j public.jobs%ROWTYPE; v_part public.parts%ROWTYPE; v_wo text; v_final boolean; v_ext_done boolean;
  v_n integer := 0; v_id uuid; v_qty integer; v_lots text[]; s record;
BEGIN
  IF public._assembly_setting_text('fb_clearance_add_enabled', 'false') <> 'true' THEN RETURN 0; END IF;
  SELECT * INTO j FROM public.jobs WHERE id = p_job_id;
  IF j.id IS NULL OR COALESCE(j.is_maintenance, false) OR COALESCE(j.is_standalone_finishing, false)
     OR j.status IN ('cancelled', 'merged', 'incomplete') THEN
    RETURN 0;
  END IF;
  SELECT * INTO v_part FROM public.parts WHERE id = COALESCE(j.component_id, j.part_id);
  IF v_part.id IS NULL OR NOT public._fb_part_in_fence(v_part.part_number) THEN RETURN 0; END IF;
  -- Giza program material posts through the program ledger, not here.
  IF EXISTS (SELECT 1 FROM public.finishing_sends fs WHERE fs.job_id = j.id AND (fs.program_id IS NOT NULL OR fs.program_lot_id IS NOT NULL)) THEN
    RETURN 0;
  END IF;
  -- Outsourcing still to do: the parts are not finished yet.
  IF EXISTS (SELECT 1 FROM public.job_routing_steps rs
              WHERE rs.job_id = j.id AND rs.step_type = 'external' AND rs.status IN ('pending', 'in_progress', 'removal_pending')) THEN
    RETURN 0;
  END IF;

  v_wo := (SELECT w.wo_number FROM public.work_orders w WHERE w.id = j.work_order_id);
  v_final := j.status IN ('ready_for_assembly', 'in_assembly', 'pending_tco', 'complete');
  v_ext_done := EXISTS (SELECT 1 FROM public.outbound_sends o
                         WHERE o.job_id = j.id AND o.returned_at IS NOT NULL AND o.quantity_returned IS NOT NULL);

  IF v_ext_done THEN
    -- Outsourced job: one add for the job, for what came back, once it has moved on.
    IF NOT v_final OR EXISTS (SELECT 1 FROM public.fb_clearance_adds a WHERE a.job_id = j.id) THEN RETURN 0; END IF;
    v_qty := public.job_effective_qty(j.id);
    IF COALESCE(v_qty, 0) <= 0 THEN RETURN 0; END IF;
    v_lots := ARRAY(SELECT DISTINCT btrim(x.lot) FROM (
                      SELECT fs.finishing_lot_number AS lot FROM public.finishing_sends fs
                       WHERE fs.job_id = j.id AND fs.compliance_status = 'approved'
                      UNION ALL SELECT j.finishing_lot_number) x
                     WHERE x.lot IS NOT NULL AND btrim(x.lot) <> '' ORDER BY 1);
    INSERT INTO public.fb_clearance_adds (source, job_id, job_number, work_order_id, wo_number, part_id, part_number,
                                          lot_number, quantity, status, hold_code, hold_reason, created_by)
    VALUES ('job', j.id, j.job_number, j.work_order_id, v_wo, v_part.id, v_part.part_number,
            CASE WHEN cardinality(v_lots) = 1 THEN v_lots[1] ELSE NULL END, v_qty, 'held',
            CASE WHEN cardinality(v_lots) > 1 THEN 'multi_lot' ELSE 'new' END,
            CASE WHEN cardinality(v_lots) > 1
                 THEN format('%s carries more than one finishing lot (%s). Add each lot by hand, then mark this done.', j.job_number, array_to_string(v_lots, ', '))
                 ELSE NULL END,
            auth.uid())
    ON CONFLICT (job_id) WHERE source = 'job' DO NOTHING
    RETURNING id INTO v_id;
    IF v_id IS NOT NULL THEN
      v_n := v_n + 1;
      PERFORM public._fb_clearance_try_queue(v_id);
    END IF;
    RETURN v_n;
  END IF;

  -- No outsourcing: one add per approved finishing batch.
  IF NOT EXISTS (SELECT 1 FROM public.fb_clearance_adds a WHERE a.job_id = j.id AND a.source = 'job') THEN
    FOR s IN
      SELECT fs.id, fs.finishing_lot_number,
             (CASE WHEN fs.compliance_good_qty IS NOT NULL THEN fs.compliance_good_qty
                   WHEN fs.compliance_bad_qty  IS NOT NULL THEN GREATEST(0, COALESCE(fs.verified_count, fs.quantity) - fs.compliance_bad_qty)
                   WHEN fs.verified_count      IS NOT NULL THEN fs.verified_count
                   ELSE fs.quantity END)::integer AS good
        FROM public.finishing_sends fs
       WHERE fs.job_id = j.id AND fs.compliance_status = 'approved' AND NOT COALESCE(fs.is_standalone, false)
         AND NOT EXISTS (SELECT 1 FROM public.fb_clearance_adds a WHERE a.finishing_send_id = fs.id)
       ORDER BY fs.compliance_approved_at NULLS LAST, fs.created_at
    LOOP
      CONTINUE WHEN COALESCE(s.good, 0) <= 0;
      v_id := NULL;
      INSERT INTO public.fb_clearance_adds (source, job_id, job_number, finishing_send_id, work_order_id, wo_number, part_id, part_number,
                                            lot_number, quantity, status, hold_code, created_by)
      VALUES ('batch', j.id, j.job_number, s.id, j.work_order_id, v_wo, v_part.id, v_part.part_number,
              NULLIF(btrim(COALESCE(s.finishing_lot_number, j.finishing_lot_number, '')), ''), s.good, 'held', 'new', auth.uid())
      ON CONFLICT (finishing_send_id) WHERE finishing_send_id IS NOT NULL DO NOTHING
      RETURNING id INTO v_id;
      IF v_id IS NOT NULL THEN
        v_n := v_n + 1;
        PERFORM public._fb_clearance_try_queue(v_id);
      END IF;
    END LOOP;
  END IF;

  -- A job that never went through a finishing batch: one add when it has moved on.
  IF v_final AND NOT EXISTS (SELECT 1 FROM public.finishing_sends fs WHERE fs.job_id = j.id)
     AND NOT EXISTS (SELECT 1 FROM public.fb_clearance_adds a WHERE a.job_id = j.id) THEN
    v_qty := COALESCE(j.post_mfg_good_qty, public.job_effective_qty(j.id));
    IF COALESCE(v_qty, 0) > 0 THEN
      v_id := NULL;
      INSERT INTO public.fb_clearance_adds (source, job_id, job_number, work_order_id, wo_number, part_id, part_number,
                                            lot_number, quantity, status, hold_code, created_by)
      VALUES ('job', j.id, j.job_number, j.work_order_id, v_wo, v_part.id, v_part.part_number,
              NULLIF(btrim(COALESCE(j.finishing_lot_number, '')), ''), v_qty, 'held', 'new', auth.uid())
      ON CONFLICT (job_id) WHERE source = 'job' DO NOTHING
      RETURNING id INTO v_id;
      IF v_id IS NOT NULL THEN
        v_n := v_n + 1;
        PERFORM public._fb_clearance_try_queue(v_id);
      END IF;
    END IF;
  END IF;
  RETURN v_n;
END $$;
REVOKE ALL ON FUNCTION public._fb_clearance_sync_job(uuid) FROM PUBLIC, anon, authenticated;

-- The same, for a person: catches up a job whose add was missed (or was cleared while the switch was off).
CREATE OR REPLACE FUNCTION public.fb_clearance_sync_job(p_job_id uuid) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
BEGIN
  PERFORM public._fb_gate(ARRAY['admin', 'compliance']);
  PERFORM public._office_account_only();
  RETURN public._fb_clearance_sync_job(p_job_id);
END $$;
REVOKE ALL ON FUNCTION public.fb_clearance_sync_job(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fb_clearance_sync_job(uuid) TO authenticated, service_role;

-- Retry a held or failed add.
CREATE OR REPLACE FUNCTION public.fb_clearance_add_retry(p_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE r public.fb_clearance_adds%ROWTYPE;
BEGIN
  PERFORM public._fb_gate(ARRAY['admin', 'compliance', 'assembly']);
  PERFORM public._office_account_only();
  SELECT * INTO r FROM public.fb_clearance_adds WHERE id = p_id;
  IF r.id IS NULL THEN RAISE EXCEPTION 'Unknown Fishbowl add'; END IF;
  IF r.status NOT IN ('held', 'failed') THEN RAISE EXCEPTION 'This add is % and cannot be retried', r.status; END IF;
  IF r.hold_code = 'multi_lot' THEN RAISE EXCEPTION 'This job carries more than one finishing lot. Add each lot by hand, then mark this done.'; END IF;
  PERFORM public._fb_clearance_try_queue(p_id);
  SELECT * INTO r FROM public.fb_clearance_adds WHERE id = p_id;
  RETURN jsonb_build_object('status', r.status, 'hold_reason', r.hold_reason);
END $$;
REVOKE ALL ON FUNCTION public.fb_clearance_add_retry(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fb_clearance_add_retry(uuid) TO authenticated, service_role;

-- A person added the lot in Fishbowl by hand.
CREATE OR REPLACE FUNCTION public.fb_clearance_add_mark_manual(p_id uuid, p_note text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE r public.fb_clearance_adds%ROWTYPE;
BEGIN
  PERFORM public._fb_gate(ARRAY['admin', 'compliance', 'assembly']);
  PERFORM public._office_account_only();
  SELECT * INTO r FROM public.fb_clearance_adds WHERE id = p_id FOR UPDATE;
  IF r.id IS NULL THEN RAISE EXCEPTION 'Unknown Fishbowl add'; END IF;
  IF r.status NOT IN ('held', 'failed') THEN RAISE EXCEPTION 'This add is % and cannot be marked', r.status; END IF;
  IF p_note IS NULL OR btrim(p_note) = '' THEN RAISE EXCEPTION 'Say what was added in Fishbowl (lot and quantity)'; END IF;
  UPDATE public.fb_clearance_adds
     SET status = 'manual', resolved_by = auth.uid(), resolved_at = now(), resolved_note = btrim(p_note), updated_at = now()
   WHERE id = p_id;
END $$;
REVOKE ALL ON FUNCTION public.fb_clearance_add_mark_manual(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fb_clearance_add_mark_manual(uuid, text) TO authenticated, service_role;

-- The bridge's answer.
CREATE OR REPLACE FUNCTION public.fb_push_commands_clearance_result_trg() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE v_dry boolean;
BEGIN
  IF NEW.kind <> 'inventory_add' OR NEW.status NOT IN ('done', 'failed', 'cancelled') OR NEW.status IS NOT DISTINCT FROM OLD.status THEN
    RETURN NULL;
  END IF;
  BEGIN
    v_dry := NEW.dry_run OR COALESCE((NEW.result->>'dry_run')::boolean, false);
    IF NEW.status = 'done' AND NOT v_dry THEN
      UPDATE public.fb_clearance_adds
         SET status = 'done', done_at = now(), fb_result = NEW.result, error = NULL, updated_at = now()
       WHERE command_id = NEW.id AND status = 'queued';
    ELSE
      UPDATE public.fb_clearance_adds
         SET status = 'failed', fb_result = NEW.result, updated_at = now(),
             error = CASE WHEN NEW.status = 'done' THEN 'Dry run: the bridge did not add the lot (its write switch is off)'
                          WHEN NEW.status = 'cancelled' THEN 'The add was cancelled in the queue'
                          ELSE left(COALESCE(NEW.error, 'The bridge could not add the lot'), 1000) END
       WHERE command_id = NEW.id AND status = 'queued';
    END IF;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'fb_push_commands_clearance_result_trg: %', SQLERRM;      -- never block the bridge's report
  END;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION public.fb_push_commands_clearance_result_trg() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS fb_push_commands_clearance_result ON public.fb_push_commands;
CREATE TRIGGER fb_push_commands_clearance_result AFTER UPDATE OF status ON public.fb_push_commands
  FOR EACH ROW EXECUTE FUNCTION public.fb_push_commands_clearance_result_trg();

CREATE OR REPLACE VIEW public.v_fb_clearance_adds WITH (security_invoker = true) AS
SELECT a.id, a.source, a.job_id, a.job_number, a.finishing_send_id, a.work_order_id, a.wo_number,
       a.part_id, a.part_number, p.description AS part_description, a.lot_number, a.quantity,
       a.unit_cost, a.cost_source, a.location_id, a.status, a.hold_code, a.hold_reason, a.error,
       a.attempts, a.command_id, a.created_at, a.queued_at, a.done_at, a.resolved_by, a.resolved_at, a.resolved_note,
       (a.status IN ('held', 'failed')) AS needs_attention,
       EXISTS (SELECT 1 FROM public.fb_tags t
                WHERE t.part_num = a.part_number AND t.lot_number = a.lot_number AND t.removed_at IS NULL AND t.qty > 0) AS in_fishbowl
  FROM public.fb_clearance_adds a
  LEFT JOIN public.parts p ON p.id = a.part_id;
REVOKE ALL ON public.v_fb_clearance_adds FROM PUBLIC, anon;
GRANT SELECT ON public.v_fb_clearance_adds TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 6. A work order's assembly build
-- ---------------------------------------------------------------------------
ALTER TABLE public.work_order_assemblies
  ADD COLUMN IF NOT EXISTS build_block_reason text,
  ADD COLUMN IF NOT EXISTS build_block_at     timestamptz;
COMMENT ON COLUMN public.work_order_assemblies.build_block_reason IS
  'S17 D3a: why this work order''s assembly build could not be created by itself (or that its build was cancelled). NULL when there is nothing to do. Shown in v_assembly_wo_waiting.';

-- One LIVE build per work order assembly: a cancelled build no longer blocks a new one.
ALTER TABLE public.assembly_builds DROP CONSTRAINT IF EXISTS assembly_builds_woa_once;
DROP INDEX IF EXISTS public.assembly_builds_woa_once;
CREATE UNIQUE INDEX assembly_builds_woa_once ON public.assembly_builds (work_order_assembly_id)
  WHERE work_order_assembly_id IS NOT NULL AND status <> 'cancelled';

-- What build this work order assembly should get. ready = its components are all cleared and it has no build;
-- reason = why the build cannot be created anyway.
CREATE OR REPLACE FUNCTION public._assembly_woa_build_plan(p_woa_id uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE
  a public.work_order_assemblies%ROWTYPE; w public.work_orders%ROWTYPE; v_part public.parts%ROWTYPE;
  v_jobs integer; v_open integer; v_tpl uuid; v_waves integer; v_buildable integer; v_qty integer; v_reason text;
BEGIN
  SELECT * INTO a FROM public.work_order_assemblies WHERE id = p_woa_id;
  IF a.id IS NULL THEN RETURN jsonb_build_object('ready', false); END IF;
  SELECT * INTO w FROM public.work_orders WHERE id = a.work_order_id;
  IF a.status = 'complete' OR w.id IS NULL OR w.order_type = 'maintenance'
     OR w.status IN ('complete', 'closed', 'cancelled', 'shipped') THEN
    RETURN jsonb_build_object('ready', false);
  END IF;
  IF EXISTS (SELECT 1 FROM public.assembly_builds b WHERE b.work_order_assembly_id = a.id AND b.status <> 'cancelled') THEN
    RETURN jsonb_build_object('ready', false);
  END IF;
  SELECT count(*), count(*) FILTER (WHERE j.status NOT IN ('ready_for_assembly', 'in_assembly', 'pending_tco'))
    INTO v_jobs, v_open
    FROM public.jobs j WHERE j.work_order_assembly_id = a.id AND j.status NOT IN ('cancelled', 'merged');
  IF v_jobs = 0 OR v_open > 0 THEN RETURN jsonb_build_object('ready', false); END IF;

  SELECT * INTO v_part FROM public.parts WHERE id = a.assembly_id;
  IF a.parent_work_order_assembly_id IS NOT NULL
     OR EXISTS (SELECT 1 FROM public.work_order_assemblies c WHERE c.parent_work_order_assembly_id = a.id) THEN
    v_reason := 'This is a nested work order. Builds for nested work orders are not created automatically yet.';
  ELSIF v_part.id IS NULL THEN
    v_reason := 'The work order''s assembly part is missing.';
  ELSIF v_part.assembly_family IS NULL THEN
    v_reason := v_part.part_number || ' has no checklist family. Assign it to one in Armory, Checklists, then create the build.';
  ELSE
    SELECT t.id INTO v_tpl FROM public.assembly_checklist_templates t
     WHERE t.family_key = v_part.assembly_family AND t.wave = 1 AND t.status = 'approved' LIMIT 1;
    IF v_tpl IS NULL THEN
      v_reason := 'The checklist for ' || v_part.part_number || ' is not approved yet. Approve it in Armory, Checklists, then create the build.';
    END IF;
  END IF;

  IF v_reason IS NULL THEN
    SELECT COALESCE(MAX(t.wave), 1) INTO v_waves FROM public.assembly_checklist_templates t
     WHERE t.family_key = v_part.assembly_family AND t.status = 'approved';
    -- how many assemblies the cleared components can make
    SELECT min(floor(c.good::numeric / GREATEST(c.per, 1)))::integer INTO v_buildable
      FROM (SELECT sum(public.job_effective_qty(j.id)) AS good,
                   COALESCE((SELECT max(ab.quantity) FROM public.assembly_bom ab
                              WHERE ab.assembly_id = a.assembly_id AND ab.component_id = j.component_id), 1) AS per
              FROM public.jobs j
             WHERE j.work_order_assembly_id = a.id AND j.status NOT IN ('cancelled', 'merged')
             GROUP BY j.component_id) c;
    v_qty := LEAST(a.quantity, COALESCE(v_buildable, a.quantity));
    IF COALESCE(v_qty, 0) <= 0 THEN v_reason := 'No good components were cleared for this work order.'; END IF;
  END IF;

  RETURN jsonb_build_object(
    'ready', true, 'reason', v_reason,
    'part_id', v_part.id, 'part_number', v_part.part_number, 'quantity', v_qty, 'wo_quantity', a.quantity,
    'kind', CASE WHEN w.order_type = 'make_to_stock' THEN 'stock' ELSE 'order' END,
    'priority', COALESCE(NULLIF(w.priority, ''), 'normal'),
    'template_id', v_tpl, 'waves', COALESCE(v_waves, 1), 'wo_number', w.wo_number);
END $$;
REVOKE ALL ON FUNCTION public._assembly_woa_build_plan(uuid) FROM PUBLIC, anon, authenticated;

-- Create the build when the plan allows; otherwise keep the reason on the work order assembly.
CREATE OR REPLACE FUNCTION public._assembly_woa_build_try(p_woa_id uuid) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE v_plan jsonb; v_id uuid;
BEGIN
  PERFORM 1 FROM public.work_order_assemblies WHERE id = p_woa_id FOR UPDATE;
  v_plan := public._assembly_woa_build_plan(p_woa_id);
  IF NOT COALESCE((v_plan->>'ready')::boolean, false) THEN RETURN NULL; END IF;
  IF v_plan->>'reason' IS NOT NULL THEN
    UPDATE public.work_order_assemblies SET build_block_reason = v_plan->>'reason', build_block_at = now() WHERE id = p_woa_id;
    RETURN NULL;
  END IF;
  INSERT INTO public.assembly_builds
    (part_id, part_number, quantity, build_kind, priority, wave_count, work_order_assembly_id,
     checklist_template_id, fb_post_status, note, created_by)
  VALUES
    ((v_plan->>'part_id')::uuid, v_plan->>'part_number', (v_plan->>'quantity')::integer, v_plan->>'kind', v_plan->>'priority',
     (v_plan->>'waves')::integer, p_woa_id, (v_plan->>'template_id')::uuid, 'not_posted',
     'Work order ' || (v_plan->>'wo_number')
       || CASE WHEN (v_plan->>'quantity')::integer < (v_plan->>'wo_quantity')::integer
               THEN format(' (ordered %s, components cleared for %s)', v_plan->>'wo_quantity', v_plan->>'quantity') ELSE '' END,
     auth.uid())
  RETURNING id INTO v_id;
  UPDATE public.work_order_assemblies SET build_block_reason = NULL, build_block_at = NULL WHERE id = p_woa_id;
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION public._assembly_woa_build_try(uuid) FROM PUBLIC, anon, authenticated;

-- For the Board: create the build of a waiting work order (after its checklist was approved, or its build was cancelled).
CREATE OR REPLACE FUNCTION public.assembly_build_create_for_wo(p_woa_id uuid) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE v_id uuid; v_plan jsonb;
BEGIN
  PERFORM public._fb_gate(ARRAY['admin', 'assembly']);
  PERFORM public._office_account_only();
  v_id := public._assembly_woa_build_try(p_woa_id);
  IF v_id IS NULL THEN
    v_plan := public._assembly_woa_build_plan(p_woa_id);
    RAISE EXCEPTION '%', COALESCE(v_plan->>'reason',
      'This work order is not ready for a build: its components are not all cleared, or it already has a build.');
  END IF;
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION public.assembly_build_create_for_wo(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.assembly_build_create_for_wo(uuid) TO authenticated, service_role;

CREATE OR REPLACE VIEW public.v_assembly_wo_waiting WITH (security_invoker = true) AS
SELECT a.id AS work_order_assembly_id, w.id AS work_order_id, w.wo_number, w.customer, w.due_date, w.priority, w.order_type,
       p.part_number, p.description AS part_description, a.quantity, a.build_block_reason, a.build_block_at
  FROM public.work_order_assemblies a
  JOIN public.work_orders w ON w.id = a.work_order_id
  LEFT JOIN public.parts p ON p.id = a.assembly_id
 WHERE a.build_block_reason IS NOT NULL AND a.status <> 'complete'
   AND w.status NOT IN ('complete', 'closed', 'cancelled', 'shipped')
   AND NOT EXISTS (SELECT 1 FROM public.assembly_builds b WHERE b.work_order_assembly_id = a.id AND b.status <> 'cancelled');
REVOKE ALL ON public.v_assembly_wo_waiting FROM PUBLIC, anon;
GRANT SELECT ON public.v_assembly_wo_waiting TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 7. The two moments everything hangs on
-- ---------------------------------------------------------------------------
-- Roger approves a finishing batch.
CREATE OR REPLACE FUNCTION public.fb_clearance_finishing_send_trg() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
BEGIN
  IF NEW.compliance_status = 'approved' AND OLD.compliance_status IS DISTINCT FROM 'approved' AND NEW.job_id IS NOT NULL THEN
    BEGIN
      PERFORM public._fb_clearance_sync_job(NEW.job_id);
    EXCEPTION WHEN OTHERS THEN
      RAISE WARNING 'fb_clearance_finishing_send_trg: %', SQLERRM;          -- never block the approval
    END;
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION public.fb_clearance_finishing_send_trg() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS fb_clearance_on_batch_approved ON public.finishing_sends;
CREATE TRIGGER fb_clearance_on_batch_approved AFTER UPDATE OF compliance_status ON public.finishing_sends
  FOR EACH ROW EXECUTE FUNCTION public.fb_clearance_finishing_send_trg();

-- A job is cleared: it reaches ready_for_assembly or pending_tco from anywhere earlier in its route.
CREATE OR REPLACE FUNCTION public.jobs_clearance_trg() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE v_cleared boolean;
BEGIN
  IF NEW.status IS NOT DISTINCT FROM OLD.status THEN RETURN NULL; END IF;
  v_cleared := NEW.status IN ('ready_for_assembly', 'pending_tco')
               AND OLD.status NOT IN ('ready_for_assembly', 'in_assembly', 'pending_tco', 'complete');
  IF v_cleared THEN
    BEGIN
      PERFORM public._fb_clearance_sync_job(NEW.id);
    EXCEPTION WHEN OTHERS THEN
      RAISE WARNING 'jobs_clearance_trg (Fishbowl add, %): %', NEW.job_number, SQLERRM;   -- never block the job
    END;
  END IF;
  IF NEW.work_order_assembly_id IS NOT NULL AND (v_cleared OR NEW.status = 'cancelled')
     AND public._assembly_setting_text('assembly_wo_builds_enabled', 'false') = 'true' THEN
    BEGIN
      PERFORM public._assembly_woa_build_try(NEW.work_order_assembly_id);
    EXCEPTION WHEN OTHERS THEN
      BEGIN
        UPDATE public.work_order_assemblies
           SET build_block_reason = 'The build could not be created: ' || SQLERRM, build_block_at = now()
         WHERE id = NEW.work_order_assembly_id;
      EXCEPTION WHEN OTHERS THEN
        RAISE WARNING 'jobs_clearance_trg (build, %): %', NEW.job_number, SQLERRM;
      END;
    END;
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION public.jobs_clearance_trg() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS jobs_clearance ON public.jobs;
CREATE TRIGGER jobs_clearance AFTER UPDATE OF status ON public.jobs
  FOR EACH ROW EXECUTE FUNCTION public.jobs_clearance_trg();

-- ---------------------------------------------------------------------------
-- 8. A linked build keeps its work order in step
--    (was: closeout -> pending_tco, released -> complete, which skipped TCO)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.assembly_build_mirror_woa() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE v_woa text;
BEGIN
  IF NEW.work_order_assembly_id IS NULL OR NEW.status IS NOT DISTINCT FROM OLD.status THEN RETURN NULL; END IF;
  v_woa := CASE NEW.status
             WHEN 'requested' THEN 'pending' WHEN 'assigned' THEN 'pending'
             WHEN 'in_progress' THEN 'in_progress' WHEN 'paused' THEN 'paused'
             WHEN 'complete' THEN 'in_progress'               -- built, waiting for the lead's release review
             WHEN 'ready_for_outsource' THEN 'ready_for_outsource' WHEN 'at_external_vendor' THEN 'at_external_vendor'
             WHEN 'pending_tco' THEN 'pending_tco'
             WHEN 'released' THEN 'pending_tco'               -- posted; TCO closes the paperwork
             WHEN 'cancelled' THEN 'pending'
             ELSE NULL END;
  IF v_woa IS NOT NULL THEN
    UPDATE public.work_order_assemblies
       SET status = v_woa,
           assembly_started_at   = COALESCE(assembly_started_at, NEW.started_at),
           assembly_completed_at = CASE WHEN NEW.status IN ('complete', 'released', 'pending_tco', 'ready_for_outsource')
                                        THEN COALESCE(assembly_completed_at, NEW.completed_at) ELSE assembly_completed_at END,
           good_quantity = COALESCE(NEW.good_quantity, good_quantity),
           bad_quantity  = COALESCE(NEW.bad_quantity, bad_quantity),
           assembly_lot_number = COALESCE(NEW.assembly_lot_number, assembly_lot_number),
           build_block_reason = CASE WHEN NEW.status = 'cancelled'
                                     THEN format('Build %s was cancelled%s. Create a new build when the work order is ready to assemble.',
                                                 NEW.build_number,
                                                 CASE WHEN NULLIF(btrim(COALESCE(NEW.cancel_reason, '')), '') IS NOT NULL
                                                      THEN ' (' || btrim(NEW.cancel_reason) || ')' ELSE '' END)
                                     ELSE build_block_reason END,
           build_block_at = CASE WHEN NEW.status = 'cancelled' THEN now() ELSE build_block_at END
     WHERE id = NEW.work_order_assembly_id;
  END IF;
  IF NEW.status = 'in_progress' THEN
    UPDATE public.jobs SET status = 'in_assembly', updated_at = now()
     WHERE work_order_assembly_id = NEW.work_order_assembly_id AND status = 'ready_for_assembly';
  ELSIF NEW.status = 'cancelled' THEN
    UPDATE public.jobs SET status = 'ready_for_assembly', updated_at = now()
     WHERE work_order_assembly_id = NEW.work_order_assembly_id AND status = 'in_assembly';
  END IF;
  RETURN NULL;
END $$;

-- Releasing a linked build: fill the customer order by the build's good quantity, send the jobs on to TCO.
CREATE OR REPLACE FUNCTION public._assembly_wo_release_handoff(p_build_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE
  b public.assembly_builds%ROWTYPE; v_wo uuid; v_single boolean; v_remaining integer;
  v_co integer; v_worem integer; v_fill integer; v_newf integer; r record;
BEGIN
  SELECT * INTO b FROM public.assembly_builds WHERE id = p_build_id;
  IF b.work_order_assembly_id IS NULL THEN RETURN; END IF;
  v_wo := (SELECT a.work_order_id FROM public.work_order_assemblies a WHERE a.id = b.work_order_assembly_id);

  -- The customer order line is filled by what was BUILT GOOD, once. When a component job already filled it
  -- (the rule before D3a: on the job's entry to pending_tco), leave it alone.
  IF NOT EXISTS (SELECT 1 FROM public.jobs j
                  WHERE j.work_order_assembly_id = b.work_order_assembly_id AND j.co_fulfillment_applied_at IS NOT NULL) THEN
    v_single := (SELECT count(*) = 1 FROM public.work_order_assemblies a WHERE a.work_order_id = v_wo);
    v_remaining := COALESCE(b.good_quantity, 0);
    FOR r IN
      SELECT a.quantity_allocated AS alloc_qty, col.id AS line_id,
             col.quantity_ordered AS ordered, col.quantity_fulfilled AS fulfilled
        FROM public.customer_order_allocations a
        JOIN public.customer_order_lines col ON col.id = a.customer_order_line_id
       WHERE a.work_order_id = v_wo AND a.is_active = true AND col.status <> 'cancelled'
         AND (col.part_id = b.part_id OR v_single)
       ORDER BY col.due_date ASC NULLS LAST,
                CASE col.priority WHEN 'high' THEN 0 WHEN 'low' THEN 2 ELSE 1 END ASC
    LOOP
      EXIT WHEN v_remaining <= 0;
      v_co    := GREATEST(0, COALESCE(r.ordered, 0)   - COALESCE(r.fulfilled, 0));
      v_worem := GREATEST(0, COALESCE(r.alloc_qty, 0) - COALESCE(r.fulfilled, 0));
      v_fill  := LEAST(v_remaining, v_co, v_worem);
      CONTINUE WHEN v_fill <= 0;
      v_newf := COALESCE(r.fulfilled, 0) + v_fill;
      IF v_newf >= COALESCE(r.ordered, 0) THEN
        UPDATE public.customer_order_lines SET quantity_fulfilled = v_newf, status = 'complete', fulfilled_at = now() WHERE id = r.line_id;
      ELSE
        UPDATE public.customer_order_lines SET quantity_fulfilled = v_newf WHERE id = r.line_id;
      END IF;
      v_remaining := v_remaining - v_fill;
    END LOOP;
  END IF;

  -- The stamp keeps trg_fulfill_co_on_tco from filling the line a second time, by component quantity.
  UPDATE public.jobs
     SET status = 'pending_tco', co_fulfillment_applied_at = COALESCE(co_fulfillment_applied_at, now()), updated_at = now()
   WHERE work_order_assembly_id = b.work_order_assembly_id AND status IN ('ready_for_assembly', 'in_assembly');
END $$;
REVOKE ALL ON FUNCTION public._assembly_wo_release_handoff(uuid) FROM PUBLIC, anon, authenticated;

-- assembly_build_release: as D2b, plus the hand-off for a build linked to a work order.
CREATE OR REPLACE FUNCTION public.assembly_build_release(p_build_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE b public.assembly_builds%ROWTYPE; v_block text;
BEGIN
  PERFORM public._fb_gate(ARRAY['admin','assembly']);
  PERFORM public._office_account_only();
  -- D2b: while the review is required, only the reviewed release may call this.
  IF public._assembly_setting_text('assembly_release_review_required', 'true') = 'true'
     AND COALESCE(current_setting('skynet.release_reviewed', true), '') <> '1' THEN
    RAISE EXCEPTION 'Review the build before releasing it: use Release on the Assembly Board';
  END IF;
  SELECT * INTO b FROM public.assembly_builds WHERE id = p_build_id FOR UPDATE;
  IF b.id IS NULL THEN RAISE EXCEPTION 'Unknown build'; END IF;
  IF b.status NOT IN ('complete', 'pending_tco') THEN RAISE EXCEPTION 'Only a completed build can be released (status %)', b.status; END IF;
  IF b.work_order_assembly_id IS NOT NULL AND b.status = 'pending_tco' THEN
    RAISE EXCEPTION 'This build closes through TCO, not release';
  END IF;
  UPDATE public.assembly_builds
     SET status = 'released', released_by = auth.uid(), released_at = now(),
         fb_post_status = CASE WHEN build_kind = 'program' THEN 'not_applicable' ELSE 'ready_to_post' END,
         fb_post_method = NULL, fb_post_error = NULL
   WHERE id = p_build_id;
  UPDATE public.assembly_requests SET status = 'built' WHERE build_id = p_build_id AND status = 'in_build';

  -- D3a: a build linked to a work order fills the customer order and sends its jobs on to TCO.
  IF b.work_order_assembly_id IS NOT NULL THEN
    PERFORM public._assembly_wo_release_handoff(p_build_id);
  END IF;

  IF b.build_kind IN ('order', 'stock', 'special')
     AND public._assembly_setting_text('fb_auto_post_enabled', 'false') = 'true' THEN
    BEGIN
      v_block := public._assembly_auto_post_block(p_build_id);
      IF v_block IS NULL THEN
        PERFORM public._assembly_post_enqueue(p_build_id);
      ELSE
        UPDATE public.assembly_builds SET fb_post_method = 'manual', fb_post_error = 'Post by hand: ' || v_block WHERE id = p_build_id;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      UPDATE public.assembly_builds
         SET fb_post_status = 'ready_to_post', fb_post_method = 'manual',
             fb_post_error = 'Post by hand: the automatic post could not be queued (' || SQLERRM || ')'
       WHERE id = p_build_id;
    END;
  END IF;
END $$;
REVOKE ALL ON FUNCTION public.assembly_build_release(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.assembly_build_release(uuid) TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 9. The tablet: lots made for this build's own work order come first
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.assembly_kiosk_components(p_build_id uuid)
 RETURNS TABLE(component_part_number text, part_description text, qty_per_unit numeric, qty_needed numeric, wave integer, lots jsonb)
 LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO 'public'
AS $$
DECLARE b public.assembly_builds%ROWTYPE;
BEGIN
  PERFORM public._fb_gate(ARRAY['admin','assembly']);
  SELECT * INTO b FROM public.assembly_builds WHERE id = p_build_id;
  IF b.id IS NULL THEN RAISE EXCEPTION 'Unknown build'; END IF;

  RETURN QUERY
  SELECT bi.part_num,
         bi.part_description,
         bi.quantity,
         (bi.quantity * b.quantity)::numeric,
         CASE WHEN b.build_kind = 'program' AND bi.part_description ILIKE '%nylon%' THEN 1
              WHEN b.build_kind = 'program' THEN 2 ELSE 1 END AS wave,
         COALESCE((SELECT jsonb_agg(jsonb_build_object('tag_id', g.tag_id, 'lot', g.lot_number, 'qty', g.qty,
                                                       'location', g.location, 'received', g.received,
                                                       'this_order', g.this_order)
                                    ORDER BY g.this_order DESC, g.received, g.lot_number)
                   FROM (SELECT min(t.fb_tag_id) AS tag_id, t.lot_number, sum(t.qty) AS qty,
                                string_agg(DISTINCT t.location, ', ' ORDER BY t.location) AS location,
                                min(t.tag_created) AS received,
                                (b.work_order_assembly_id IS NOT NULL AND EXISTS (
                                   SELECT 1 FROM public.fb_clearance_adds ca
                                   JOIN public.jobs cj ON cj.id = ca.job_id
                                   WHERE cj.work_order_assembly_id = b.work_order_assembly_id
                                     AND ca.part_number = bi.part_num AND ca.lot_number = t.lot_number)) AS this_order
                           FROM public.fb_tags t
                          WHERE t.part_num = bi.part_num AND t.removed_at IS NULL AND t.qty > 0 AND t.lot_number IS NOT NULL
                          GROUP BY t.lot_number) g), '[]'::jsonb)
  FROM public.fb_boms fb
  JOIN public.fb_bom_items bi ON bi.fb_bom_id = fb.fb_bom_id AND bi.type_id = 20 AND COALESCE(bi.uom_id, 0) <> 4
  WHERE fb.bom_num = b.part_number AND fb.active AND fb.removed_at IS NULL
    AND NOT (b.build_kind = 'program' AND EXISTS (
          SELECT 1 FROM public.program_parts pp JOIN public.parts p ON p.id = pp.part_id
          WHERE pp.program_id = b.program_id AND pp.role = 'nut' AND p.part_number = bi.part_num))
  ORDER BY bi.sort_id, bi.part_num;
END $$;

-- ---------------------------------------------------------------------------
-- 10. The Board's view: which work order a build belongs to (new columns last)
-- ---------------------------------------------------------------------------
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
    wo.customer::text AS wo_customer
   FROM public.assembly_builds b
     LEFT JOIN public.parts p ON p.id = b.part_id
     LEFT JOIN public.assembly_benches bn ON bn.id = b.bench_id
     LEFT JOIN public.profiles pa ON pa.id = b.assigned_to
     LEFT JOIN public.assembly_checklist_templates t ON t.id = b.checklist_template_id
     LEFT JOIN public.work_order_assemblies woa ON woa.id = b.work_order_assembly_id
     LEFT JOIN public.work_orders wo ON wo.id = woa.work_order_id;

-- ---------------------------------------------------------------------------
-- 11. Route a cleared component job to assembly on the server
--     While assembly_wo_builds_enabled is true, a job that feeds a live,
--     non-nested work order assembly and would go to pending_tco goes to
--     ready_for_assembly instead. Runs before trg_fulfill_co_on_tco (BEFORE
--     triggers fire in name order), so the customer order line is filled by the
--     build's release, not by a component.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.jobs_route_to_assembly_trg() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
BEGIN
  IF NEW.status = 'pending_tco' AND OLD.status IS DISTINCT FROM 'pending_tco'
     AND OLD.status NOT IN ('ready_for_assembly', 'in_assembly', 'complete')
     AND NEW.work_order_assembly_id IS NOT NULL
     AND public._assembly_setting_text('assembly_wo_builds_enabled', 'false') = 'true'
     AND EXISTS (SELECT 1 FROM public.work_order_assemblies a
                   JOIN public.work_orders w ON w.id = a.work_order_id
                  WHERE a.id = NEW.work_order_assembly_id AND a.status <> 'complete'
                    AND a.parent_work_order_assembly_id IS NULL
                    AND NOT EXISTS (SELECT 1 FROM public.work_order_assemblies c WHERE c.parent_work_order_assembly_id = a.id)
                    AND w.status NOT IN ('complete', 'closed', 'cancelled', 'shipped')
                    AND w.order_type <> 'maintenance')
     AND NOT EXISTS (SELECT 1 FROM public.assembly_builds b
                      WHERE b.work_order_assembly_id = NEW.work_order_assembly_id AND b.status IN ('released', 'pending_tco')) THEN
    NEW.status := 'ready_for_assembly';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.jobs_route_to_assembly_trg() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS jobs_route_to_assembly ON public.jobs;
CREATE TRIGGER jobs_route_to_assembly BEFORE UPDATE OF status ON public.jobs
  FOR EACH ROW EXECUTE FUNCTION public.jobs_route_to_assembly_trg();

-- ---------------------------------------------------------------------------
-- 12. Check (run after the file; every column should be true)
-- ---------------------------------------------------------------------------
SELECT
  (SELECT count(*) = 3 FROM public.app_settings
    WHERE key IN ('fb_clearance_add_enabled', 'fb_clearance_add_location_id', 'assembly_wo_builds_enabled'))                 AS settings_seeded,
  to_regclass('public.fb_clearance_adds') IS NOT NULL AND to_regclass('public.v_fb_clearance_adds') IS NOT NULL
    AND to_regclass('public.v_assembly_wo_waiting') IS NOT NULL                                                              AS objects_exist,
  (SELECT count(*) = 4 FROM pg_trigger
    WHERE NOT tgisinternal AND tgname IN ('fb_clearance_on_batch_approved', 'jobs_clearance', 'fb_push_commands_clearance_result',
                                          'jobs_route_to_assembly'))                                                       AS triggers_exist,
  (SELECT indexdef LIKE '%WHERE%cancelled%' FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'assembly_builds_woa_once') AS one_live_build_rule,
  (SELECT count(*) = 3 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'v_assembly_builds_board' AND column_name IN ('wo_number', 'wo_due_date', 'wo_customer')) AS board_columns,
  NOT has_function_privilege('anon', 'public.fb_clearance_add_retry(uuid)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'public.assembly_build_create_for_wo(uuid)', 'EXECUTE')
    AND NOT has_function_privilege('authenticated', 'public._fb_clearance_try_queue(uuid)', 'EXECUTE')
    AND NOT has_function_privilege('authenticated', 'public._assembly_woa_build_try(uuid)', 'EXECUTE')
    AND NOT has_function_privilege('authenticated', 'public._assembly_wo_release_handoff(uuid)', 'EXECUTE')                  AS grants_ok;
