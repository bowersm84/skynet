-- ============================================================================
-- S17 Batch D3a, part 2 — a machined lot is never held for cost
-- 2026-12-07  ·  D-ASM-66 (amends D-ASM-65)
--
-- Why: Matt, December 7, 2026: "Today, we are not entering cost into
-- Fishbowl ... I don't want this functionality to be held up because of the
-- costing." On PROD, 341 of 343 active machined parts have no cost in SkyNet
-- or a Fishbowl standard cost, so D3a's rule would have held nearly every add.
--
-- The cost a machined lot is added at:
--   1. parts.unit_cost when above zero (filled once the costing model is ready);
--   2. else Fishbowl's standard cost when above zero;
--   3. else the part's current average cost in Fishbowl, read by the bridge at
--      the moment of the add (0 when Fishbowl has none). Adding at the average
--      leaves the part's average where it was: the same as adding by hand today.
-- In case 3 the payload carries unit_cost null and cost_source 'fishbowl_avg';
-- the bridge reports the cost it used and the row keeps it.
--
-- Applied on TEST by Claude on 2026-12-07 (migration s17_d3a2_cost_fallback).
-- PROD: not yet — run after 2026-12-07_S17_D3a_machined_orders.sql. Do not run
-- on PROD until told.
-- ============================================================================

-- 1. A third cost source
ALTER TABLE public.fb_clearance_adds DROP CONSTRAINT IF EXISTS fb_clearance_adds_cost_source_check;
ALTER TABLE public.fb_clearance_adds ADD CONSTRAINT fb_clearance_adds_cost_source_check
  CHECK (cost_source IS NULL OR cost_source IN ('skynet', 'fishbowl_std', 'fishbowl_avg'));
COMMENT ON COLUMN public.fb_clearance_adds.cost_source IS
  'skynet = parts.unit_cost; fishbowl_std = Fishbowl standard cost; fishbowl_avg = the part''s average cost in Fishbowl at the moment of the add, read by the bridge (D-ASM-66). unit_cost holds the cost used once the bridge has answered.';

-- 2. No hold for cost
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
  -- D-ASM-66: SkyNet cost, else Fishbowl standard cost, else Fishbowl's average at the moment of the add (the bridge reads it).
  SELECT c.cost, c.source INTO v_cost, v_src FROM public._fb_clearance_cost(r.part_id, r.part_number) c;
  IF v_cost IS NULL THEN v_src := 'fishbowl_avg'; END IF;
  v_min := public._assembly_setting_text('fb_auto_post_min_version', '26.11');
  v_ver := (SELECT s.fishbowl_version FROM public.fb_sync_state s WHERE s.id = 1);

  IF v_lot IS NULL THEN
    v_code := 'no_lot';
    v_reason := 'No finishing lot is recorded for ' || COALESCE(r.job_number, 'this job') || '. Record it, then retry.';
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

-- 3. Keep the cost the bridge used
CREATE OR REPLACE FUNCTION public.fb_push_commands_clearance_result_trg() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE v_dry boolean; v_cost numeric;
BEGIN
  IF NEW.kind <> 'inventory_add' OR NEW.status NOT IN ('done', 'failed', 'cancelled') OR NEW.status IS NOT DISTINCT FROM OLD.status THEN
    RETURN NULL;
  END IF;
  BEGIN
    v_dry := NEW.dry_run OR COALESCE((NEW.result->>'dry_run')::boolean, false);
    IF NEW.status = 'done' AND NOT v_dry THEN
      BEGIN
        v_cost := NULLIF(NEW.result->>'unit_cost', '')::numeric;
      EXCEPTION WHEN OTHERS THEN v_cost := NULL;
      END;
      UPDATE public.fb_clearance_adds
         SET status = 'done', done_at = now(), fb_result = NEW.result, error = NULL,
             unit_cost = COALESCE(v_cost, unit_cost), updated_at = now()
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

-- 4. Check (every column should be true)
SELECT
  (SELECT pg_get_constraintdef(oid) LIKE '%fishbowl_avg%' FROM pg_constraint WHERE conname = 'fb_clearance_adds_cost_source_check') AS avg_source_allowed,
  (SELECT prosrc NOT LIKE '%no_cost%' FROM pg_proc WHERE proname = '_fb_clearance_try_queue')                                    AS no_cost_hold_removed,
  (SELECT prosrc LIKE '%unit_cost = COALESCE(v_cost, unit_cost)%' FROM pg_proc WHERE proname = 'fb_push_commands_clearance_result_trg') AS cost_kept_from_bridge;
