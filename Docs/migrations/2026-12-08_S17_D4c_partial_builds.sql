-- ============================================================================
-- S17 Batch D4c — partial builds from production; "Coming from production" trimmed
-- 2026-12-08  ·  D-ASM-70 (amends D-ASM-65 and D-ASM-68)
--
-- Why: Matt's test of WO-2612-0003 on December 8 (150 SKYTEST-STUD-ASSEMBLY;
-- 50 studs and 50 cups through Roger's batch approval, both jobs still on the
-- machine). The lots went to Fishbowl, but nothing reached the assembly queue:
-- the queue waited for every component job to finish, and a work order could
-- have only one build. "If there are pieces to be assembled, the job should
-- appear in the requests section to get started as a partial."
-- And "Coming from production" listed every open work order — single-part
-- finished goods too, and jobs only scheduled: "only items that are currently
-- on a machine or in finishing should appear here."
--
-- What this changes
--   1. Only work orders for an ASSEMBLY part (parts.part_type = 'assembly')
--      take part in the assembly flow: the routing of cleared jobs to Ready for
--      assembly, the queue, the build, and the list. A finished-good work order
--      goes to TCO as before.
--   2. A component's cleared quantity counts as it clears: approved finishing
--      batches while the job is still running (the same batches that go to
--      Fishbowl), what came back once outsourcing is done, the job's effective
--      quantity once the job has moved on. _assembly_job_cleared_qty(job).
--   3. A work order may have several builds. What can be built now =
--      min over components of floor(cleared / per assembly), less what earlier
--      builds used (good + bad once complete, the build quantity while open),
--      and never more than the work order still needs. _assembly_woa_capacity.
--   4. The queue (assembly_queue_production) lists every assembly work order
--      with at least one piece buildable now; new columns: partial (components
--      still in production), already_built, components_cleared.
--      assembly_build_create_for_wo(p_woa_id, p_quantity DEFAULT NULL) builds
--      what is buildable now, or fewer when Jody enters a quantity.
--   5. Releasing a work-order build fills the customer order line by its good
--      count (as D3a) and hands the work order to TCO only when it is finished:
--      every component job cleared, no other open build, nothing left to build.
--      A partial release leaves the work order open for the next build.
--   6. "Coming from production" (assembly_production_pipeline) lists only
--      assembly work orders with a component on a machine or in finishing; the
--      card still shows every component. Each component carries its cleared
--      quantity so far.
--
-- Applied on TEST by Claude on 2026-12-08 (migration s17_d4c_partial_builds) and tested
-- with a rolled-back run on WO-2612-0003: partial build of 50, release fills the
-- order by 47 and leaves the WO open; 50 more approved -> 50 more buildable; the
-- last build is released -> the work order goes to TCO.
-- PROD: not yet — run after D4a and D4b. Do not run on PROD until told.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. Several builds per work order assembly
-- ---------------------------------------------------------------------------
DROP INDEX IF EXISTS public.assembly_builds_woa_once;
CREATE INDEX IF NOT EXISTS assembly_builds_woa_idx ON public.assembly_builds (work_order_assembly_id)
  WHERE work_order_assembly_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 2. Cleared quantity of a component job, as it clears
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._assembly_job_cleared_qty(p_job_id uuid) RETURNS integer
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE j public.jobs%ROWTYPE; v integer;
BEGIN
  SELECT * INTO j FROM public.jobs WHERE id = p_job_id;
  IF j.id IS NULL OR j.status IN ('cancelled', 'merged', 'incomplete') THEN RETURN 0; END IF;
  IF j.status IN ('ready_for_assembly', 'in_assembly', 'pending_tco', 'complete') THEN
    RETURN GREATEST(COALESCE(public.job_effective_qty(p_job_id), 0), 0);
  END IF;
  -- outsourcing still to do: nothing is finished yet
  IF EXISTS (SELECT 1 FROM public.job_routing_steps rs
              WHERE rs.job_id = p_job_id AND rs.step_type = 'external' AND rs.status IN ('pending', 'in_progress', 'removal_pending')) THEN
    RETURN 0;
  END IF;
  -- the job is still running: the finishing batches Roger has approved (the same ones added to Fishbowl)
  SELECT COALESCE(SUM(CASE WHEN fs.compliance_good_qty IS NOT NULL THEN fs.compliance_good_qty
                           WHEN fs.compliance_bad_qty  IS NOT NULL THEN GREATEST(0, COALESCE(fs.verified_count, fs.quantity) - fs.compliance_bad_qty)
                           WHEN fs.verified_count      IS NOT NULL THEN fs.verified_count
                           ELSE fs.quantity END), 0)::integer
    INTO v
    FROM public.finishing_sends fs
   WHERE fs.job_id = p_job_id AND fs.compliance_status = 'approved' AND NOT COALESCE(fs.is_standalone, false);
  RETURN GREATEST(v, 0);
END $$;
REVOKE ALL ON FUNCTION public._assembly_job_cleared_qty(uuid) FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 3. What a work order assembly can build now
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._assembly_woa_capacity(p_woa_id uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE
  a public.work_order_assemblies%ROWTYPE; v_can integer; v_built integer; v_partial boolean; v_comp jsonb; v_jobs integer;
BEGIN
  SELECT * INTO a FROM public.work_order_assemblies WHERE id = p_woa_id;
  IF a.id IS NULL THEN RETURN jsonb_build_object('available', 0); END IF;

  SELECT count(*) INTO v_jobs FROM public.jobs j WHERE j.work_order_assembly_id = a.id AND j.status NOT IN ('cancelled', 'merged');
  IF v_jobs = 0 THEN RETURN jsonb_build_object('available', 0); END IF;

  WITH per_job AS (
    SELECT j.component_id, public._assembly_job_cleared_qty(j.id) AS cleared,
           j.status NOT IN ('ready_for_assembly', 'in_assembly', 'pending_tco', 'complete') AS open_job
      FROM public.jobs j
     WHERE j.work_order_assembly_id = a.id AND j.status NOT IN ('cancelled', 'merged')
  ), per_comp AS (
    SELECT pj.component_id, sum(pj.cleared)::integer AS cleared, bool_or(pj.open_job) AS open_job,
           GREATEST(COALESCE((SELECT max(ab.quantity) FROM public.assembly_bom ab
                               WHERE ab.assembly_id = a.assembly_id AND ab.component_id = pj.component_id), 1), 1) AS per
      FROM per_job pj GROUP BY pj.component_id
  )
  SELECT min(floor(pc.cleared::numeric / pc.per))::integer, bool_or(pc.open_job),
         jsonb_agg(jsonb_build_object('component', (SELECT part_number FROM public.parts WHERE id = pc.component_id),
                                      'cleared', pc.cleared, 'per', pc.per, 'still_in_production', pc.open_job))
    INTO v_can, v_partial, v_comp
    FROM per_comp pc;

  SELECT COALESCE(sum(CASE WHEN b.status IN ('complete', 'released', 'pending_tco', 'ready_for_outsource', 'at_external_vendor')
                           THEN COALESCE(b.good_quantity, 0) + COALESCE(b.bad_quantity, 0)
                           ELSE b.quantity END), 0)::integer
    INTO v_built
    FROM public.assembly_builds b WHERE b.work_order_assembly_id = a.id AND b.status <> 'cancelled';

  RETURN jsonb_build_object(
    'can_make', COALESCE(v_can, 0),
    'built', v_built,
    'available', GREATEST(0, LEAST(COALESCE(v_can, 0) - v_built, a.quantity - v_built)),
    'partial', COALESCE(v_partial, false),
    'components', COALESCE(v_comp, '[]'::jsonb));
END $$;
REVOKE ALL ON FUNCTION public._assembly_woa_capacity(uuid) FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 4. The build plan: what can be built now, assembly parts only
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._assembly_woa_build_plan(p_woa_id uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE
  a public.work_order_assemblies%ROWTYPE; w public.work_orders%ROWTYPE; v_part public.parts%ROWTYPE;
  v_cap jsonb; v_tpl uuid; v_waves integer; v_qty integer; v_reason text;
BEGIN
  SELECT * INTO a FROM public.work_order_assemblies WHERE id = p_woa_id;
  IF a.id IS NULL OR a.status IN ('complete', 'pending_tco') THEN RETURN jsonb_build_object('ready', false); END IF;
  SELECT * INTO w FROM public.work_orders WHERE id = a.work_order_id;
  IF w.id IS NULL OR w.order_type = 'maintenance' OR w.status IN ('complete', 'closed', 'cancelled', 'shipped') THEN
    RETURN jsonb_build_object('ready', false);
  END IF;
  SELECT * INTO v_part FROM public.parts WHERE id = a.assembly_id;
  IF v_part.id IS NULL OR v_part.part_type IS DISTINCT FROM 'assembly' THEN RETURN jsonb_build_object('ready', false); END IF;
  -- a work order that went to TCO the old way (before D3a) is not an assembly-queue item
  IF EXISTS (SELECT 1 FROM public.jobs j WHERE j.work_order_assembly_id = a.id AND j.status IN ('pending_tco', 'complete')) THEN
    RETURN jsonb_build_object('ready', false);
  END IF;

  v_cap := public._assembly_woa_capacity(a.id);
  v_qty := (v_cap->>'available')::integer;
  IF COALESCE(v_qty, 0) <= 0 THEN RETURN jsonb_build_object('ready', false) || jsonb_build_object('capacity', v_cap); END IF;

  IF a.parent_work_order_assembly_id IS NOT NULL
     OR EXISTS (SELECT 1 FROM public.work_order_assemblies c WHERE c.parent_work_order_assembly_id = a.id) THEN
    v_reason := 'This is a nested work order. Builds for nested work orders are not created from the queue yet.';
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
  END IF;

  RETURN jsonb_build_object(
    'ready', true, 'reason', v_reason,
    'part_id', v_part.id, 'part_number', v_part.part_number, 'quantity', v_qty, 'wo_quantity', a.quantity,
    'built', (v_cap->>'built')::integer, 'partial', (v_cap->>'partial')::boolean, 'capacity', v_cap,
    'kind', CASE WHEN w.order_type = 'make_to_stock' THEN 'stock' ELSE 'order' END,
    'priority', COALESCE(NULLIF(w.priority, ''), 'normal'),
    'template_id', v_tpl, 'waves', COALESCE(v_waves, 1), 'wo_number', w.wo_number);
END $$;
REVOKE ALL ON FUNCTION public._assembly_woa_build_plan(uuid) FROM PUBLIC, anon, authenticated;

DROP FUNCTION IF EXISTS public._assembly_woa_build_try(uuid);
CREATE OR REPLACE FUNCTION public._assembly_woa_build_try(p_woa_id uuid, p_quantity integer DEFAULT NULL) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE v_plan jsonb; v_id uuid; v_qty integer; v_note text;
BEGIN
  PERFORM 1 FROM public.work_order_assemblies WHERE id = p_woa_id FOR UPDATE;
  v_plan := public._assembly_woa_build_plan(p_woa_id);
  IF NOT COALESCE((v_plan->>'ready')::boolean, false) THEN RETURN NULL; END IF;
  IF v_plan->>'reason' IS NOT NULL THEN RAISE EXCEPTION '%', v_plan->>'reason'; END IF;
  v_qty := (v_plan->>'quantity')::integer;
  IF p_quantity IS NOT NULL THEN
    IF p_quantity < 1 OR p_quantity > v_qty THEN
      RAISE EXCEPTION 'Build between 1 and % now: that is what the cleared components can make', v_qty;
    END IF;
    v_qty := p_quantity;
  END IF;
  v_note := 'Work order ' || (v_plan->>'wo_number')
            || CASE WHEN (v_plan->>'partial')::boolean
                    THEN format(' — partial: %s now, %s ordered, %s built before; components still in production',
                                v_qty, v_plan->>'wo_quantity', v_plan->>'built')
                    WHEN v_qty + (v_plan->>'built')::integer < (v_plan->>'wo_quantity')::integer
                    THEN format(' — %s now, %s ordered, %s built before', v_qty, v_plan->>'wo_quantity', v_plan->>'built')
                    ELSE '' END;
  INSERT INTO public.assembly_builds
    (part_id, part_number, quantity, build_kind, priority, wave_count, work_order_assembly_id,
     checklist_template_id, fb_post_status, note, created_by)
  VALUES
    ((v_plan->>'part_id')::uuid, v_plan->>'part_number', v_qty, v_plan->>'kind', v_plan->>'priority',
     (v_plan->>'waves')::integer, p_woa_id, (v_plan->>'template_id')::uuid, 'not_posted', v_note, auth.uid())
  RETURNING id INTO v_id;
  UPDATE public.work_order_assemblies SET build_block_reason = NULL, build_block_at = NULL WHERE id = p_woa_id;
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION public._assembly_woa_build_try(uuid, integer) FROM PUBLIC, anon, authenticated;

DROP FUNCTION IF EXISTS public.assembly_build_create_for_wo(uuid);
CREATE OR REPLACE FUNCTION public.assembly_build_create_for_wo(p_woa_id uuid, p_quantity integer DEFAULT NULL) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE v_id uuid;
BEGIN
  PERFORM public._fb_gate(ARRAY['admin', 'assembly']);
  PERFORM public._office_account_only();
  v_id := public._assembly_woa_build_try(p_woa_id, p_quantity);
  IF v_id IS NULL THEN
    RAISE EXCEPTION 'Nothing on this work order can be built now: no cleared components are left over from earlier builds.';
  END IF;
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION public.assembly_build_create_for_wo(uuid, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.assembly_build_create_for_wo(uuid, integer) TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 5. Routing: only work orders for an assembly part; partial builds do not stop it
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
                   JOIN public.parts p ON p.id = a.assembly_id AND p.part_type = 'assembly'
                  WHERE a.id = NEW.work_order_assembly_id AND a.status NOT IN ('complete', 'pending_tco')
                    AND a.parent_work_order_assembly_id IS NULL
                    AND NOT EXISTS (SELECT 1 FROM public.work_order_assemblies c WHERE c.parent_work_order_assembly_id = a.id)
                    AND w.status NOT IN ('complete', 'closed', 'cancelled', 'shipped')
                    AND w.order_type <> 'maintenance') THEN
    NEW.status := 'ready_for_assembly';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.jobs_route_to_assembly_trg() FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 6. A build keeps its work order in step (several builds per work order)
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
             WHEN 'released' THEN 'in_progress'               -- posted; the release hands the work order to TCO when it is finished
             WHEN 'cancelled' THEN 'pending'
             ELSE NULL END;
  IF v_woa IS NOT NULL THEN
    UPDATE public.work_order_assemblies a
       SET status = CASE WHEN a.status IN ('pending_tco', 'complete') THEN a.status ELSE v_woa END,
           assembly_started_at   = COALESCE(a.assembly_started_at, NEW.started_at),
           assembly_completed_at = CASE WHEN NEW.status IN ('complete', 'released', 'pending_tco', 'ready_for_outsource')
                                        THEN COALESCE(NEW.completed_at, a.assembly_completed_at) ELSE a.assembly_completed_at END,
           good_quantity = (SELECT COALESCE(sum(b.good_quantity), 0)::integer FROM public.assembly_builds b
                             WHERE b.work_order_assembly_id = a.id AND b.status IN ('complete', 'released', 'pending_tco', 'ready_for_outsource', 'at_external_vendor')),
           bad_quantity  = (SELECT COALESCE(sum(b.bad_quantity), 0)::integer FROM public.assembly_builds b
                             WHERE b.work_order_assembly_id = a.id AND b.status IN ('complete', 'released', 'pending_tco', 'ready_for_outsource', 'at_external_vendor')),
           assembly_lot_number = COALESCE(NEW.assembly_lot_number, a.assembly_lot_number),
           build_block_reason = CASE WHEN NEW.status = 'cancelled'
                                     THEN format('Build %s was cancelled%s.', NEW.build_number,
                                                 CASE WHEN NULLIF(btrim(COALESCE(NEW.cancel_reason, '')), '') IS NOT NULL
                                                      THEN ' (' || btrim(NEW.cancel_reason) || ')' ELSE '' END)
                                     ELSE a.build_block_reason END,
           build_block_at = CASE WHEN NEW.status = 'cancelled' THEN now() ELSE a.build_block_at END
     WHERE a.id = NEW.work_order_assembly_id;
  END IF;
  IF NEW.status = 'in_progress' THEN
    UPDATE public.jobs SET status = 'in_assembly', updated_at = now()
     WHERE work_order_assembly_id = NEW.work_order_assembly_id AND status = 'ready_for_assembly';
  ELSIF NEW.status IN ('cancelled', 'complete') THEN
    UPDATE public.jobs SET status = 'ready_for_assembly', updated_at = now()
     WHERE work_order_assembly_id = NEW.work_order_assembly_id AND status = 'in_assembly'
       AND NOT EXISTS (SELECT 1 FROM public.assembly_builds b
                        WHERE b.work_order_assembly_id = NEW.work_order_assembly_id AND b.id <> NEW.id
                          AND b.status IN ('in_progress', 'paused'));
  END IF;
  RETURN NULL;
END $$;

-- ---------------------------------------------------------------------------
-- 7. Release: fill the order by the good count; TCO only when the work order is finished
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._assembly_wo_release_handoff(p_build_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE
  b public.assembly_builds%ROWTYPE; v_wo uuid; v_single boolean; v_remaining integer;
  v_co integer; v_worem integer; v_fill integer; v_newf integer; r record; v_finished boolean;
BEGIN
  SELECT * INTO b FROM public.assembly_builds WHERE id = p_build_id;
  IF b.work_order_assembly_id IS NULL THEN RETURN; END IF;
  v_wo := (SELECT a.work_order_id FROM public.work_order_assemblies a WHERE a.id = b.work_order_assembly_id);

  -- The customer order line is filled by what was BUILT GOOD, build by build. When a component job already filled
  -- it the old way (on its entry to pending_tco, before D3a), leave it alone.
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

  -- D-ASM-70: the work order goes to TCO only when it is finished — every component job cleared, no other build
  -- open, nothing left to build. A partial release leaves it open for the next build.
  v_finished := NOT EXISTS (SELECT 1 FROM public.jobs j
                             WHERE j.work_order_assembly_id = b.work_order_assembly_id
                               AND j.status NOT IN ('cancelled', 'merged', 'ready_for_assembly', 'in_assembly'))
            AND NOT EXISTS (SELECT 1 FROM public.assembly_builds o
                             WHERE o.work_order_assembly_id = b.work_order_assembly_id AND o.id <> b.id
                               AND o.status IN ('requested', 'assigned', 'in_progress', 'paused', 'complete'))
            AND COALESCE((public._assembly_woa_capacity(b.work_order_assembly_id)->>'available')::integer, 0) = 0;

  IF v_finished THEN
    -- The stamp keeps trg_fulfill_co_on_tco from filling the line a second time, by component quantity.
    UPDATE public.jobs
       SET status = 'pending_tco', co_fulfillment_applied_at = COALESCE(co_fulfillment_applied_at, now()), updated_at = now()
     WHERE work_order_assembly_id = b.work_order_assembly_id AND status IN ('ready_for_assembly', 'in_assembly');
    UPDATE public.work_order_assemblies SET status = 'pending_tco' WHERE id = b.work_order_assembly_id;
  END IF;
END $$;
REVOKE ALL ON FUNCTION public._assembly_wo_release_handoff(uuid) FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 8. The queue: anything buildable now, assembly work orders only
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.assembly_queue_production();
CREATE OR REPLACE FUNCTION public.assembly_queue_production()
RETURNS TABLE(work_order_assembly_id uuid, work_order_id uuid, wo_number text, customer text, due_date date, priority text,
              order_type text, part_id uuid, part_number text, part_description text, wo_quantity integer,
              build_quantity integer, blocked_reason text, note text, cleared_at timestamptz,
              partial boolean, already_built integer, components_cleared jsonb)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public' AS $$
  SELECT a.id, w.id, w.wo_number::text, w.customer::text, w.due_date, COALESCE(NULLIF(w.priority::text, ''), 'normal'),
         w.order_type::text, p.id, p.part_number, p.description, a.quantity,
         NULLIF(pl.plan->>'quantity', '')::integer, pl.plan->>'reason',
         CASE WHEN a.build_block_reason LIKE 'Build % was cancelled%' THEN a.build_block_reason END,
         (SELECT max(fs.compliance_approved_at) FROM public.finishing_sends fs
            JOIN public.jobs j ON j.id = fs.job_id WHERE j.work_order_assembly_id = a.id AND fs.compliance_status = 'approved'),
         COALESCE((pl.plan->>'partial')::boolean, false),
         COALESCE((pl.plan->>'built')::integer, 0),
         pl.plan->'capacity'->'components'
    FROM public.work_order_assemblies a
    JOIN public.work_orders w ON w.id = a.work_order_id
    JOIN public.parts p ON p.id = a.assembly_id AND p.part_type = 'assembly'
    CROSS JOIN LATERAL (SELECT public._assembly_woa_build_plan(a.id) AS plan) pl
   WHERE a.status NOT IN ('complete', 'pending_tco')
     AND w.status NOT IN ('complete', 'closed', 'cancelled', 'shipped') AND w.order_type <> 'maintenance'
     AND COALESCE((pl.plan->>'ready')::boolean, false)
   ORDER BY w.due_date NULLS LAST, w.wo_number;
$$;
REVOKE ALL ON FUNCTION public.assembly_queue_production() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.assembly_queue_production() TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 9. Coming from production: assembly work orders with a component on a machine or in finishing
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.assembly_production_pipeline()
RETURNS TABLE(work_order_assembly_id uuid, work_order_id uuid, wo_number text, customer text, due_date date, priority text,
              part_number text, part_description text, quantity integer, nested boolean,
              components_total integer, components_cleared integer,
              est_start timestamptz, est_ready timestamptz, behind_schedule boolean, components jsonb)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public' AS $$
WITH prm AS (
  SELECT make_interval(hours => COALESCE(NULLIF(public._assembly_setting_text('assembly_pipeline_finishing_hours', '24'), '')::numeric, 24)::integer) AS buf
), woas AS (
  SELECT a.id, a.work_order_id, a.assembly_id, a.quantity, a.parent_work_order_assembly_id,
         w.wo_number::text AS wo_number, w.customer::text AS customer, w.due_date, COALESCE(NULLIF(w.priority::text, ''), 'normal') AS priority
    FROM public.work_order_assemblies a
    JOIN public.work_orders w ON w.id = a.work_order_id
    JOIN public.parts ap ON ap.id = a.assembly_id AND ap.part_type = 'assembly'
   WHERE a.status NOT IN ('complete', 'pending_tco')
     AND w.status NOT IN ('complete', 'closed', 'cancelled', 'shipped') AND w.order_type <> 'maintenance'
     -- D-ASM-70: only while a component is on a machine or in finishing
     AND EXISTS (SELECT 1 FROM public.jobs j WHERE j.work_order_assembly_id = a.id
                  AND j.status IN ('in_setup', 'in_progress', 'manufacturing_complete', 'pending_passivation',
                                   'in_passivation', 'pending_post_manufacturing'))
), jj AS (
  SELECT j.work_order_assembly_id AS woa_id, j.id, j.job_number::text AS job_number, j.status::text AS status, j.quantity,
         j.scheduled_start, j.scheduled_end, COALESCE(cp.part_number, pp.part_number) AS component, m.name AS machine,
         CASE
           WHEN j.status IN ('ready_for_assembly', 'in_assembly', 'pending_tco', 'complete') THEN 'cleared'
           WHEN j.status IN ('ready_for_outsourcing', 'at_external_vendor') THEN 'outsourcing'
           WHEN j.status IN ('manufacturing_complete', 'pending_passivation', 'in_passivation', 'pending_post_manufacturing') THEN 'finishing'
           WHEN j.status IN ('in_setup', 'in_progress') THEN 'machining'
           WHEN j.status IN ('ready', 'assigned') AND j.scheduled_start IS NOT NULL THEN 'scheduled'
           WHEN j.status = 'pending_compliance' THEN 'pre_compliance'
           ELSE 'not_scheduled' END AS stage,
         (SELECT max(o.expected_return_at) FROM public.outbound_sends o
           WHERE o.job_id = j.id AND o.returned_at IS NULL AND o.cancelled_at IS NULL) AS vendor_due,
         EXISTS (SELECT 1 FROM public.finishing_sends fs WHERE fs.job_id = j.id) AS batches_sent,
         EXISTS (SELECT 1 FROM public.job_routing_steps rs
                  WHERE rs.job_id = j.id AND rs.step_type = 'external' AND rs.status IN ('pending', 'in_progress')) AS outsourcing_ahead,
         public._assembly_job_cleared_qty(j.id) AS cleared_qty
    FROM public.jobs j
    LEFT JOIN public.parts cp ON cp.id = j.component_id
    LEFT JOIN public.parts pp ON pp.id = j.part_id
    LEFT JOIN public.machines m ON m.id = j.assigned_machine_id
   WHERE j.work_order_assembly_id IN (SELECT id FROM woas) AND j.status NOT IN ('cancelled', 'merged', 'incomplete')
), je AS (
  SELECT jj.*,
         CASE jj.stage
           WHEN 'cleared' THEN NULL
           WHEN 'outsourcing' THEN jj.vendor_due::timestamptz          -- unknown until it is sent with a return date
           WHEN 'finishing' THEN now() + prm.buf
           WHEN 'machining' THEN CASE WHEN jj.batches_sent THEN now() + prm.buf
                                      ELSE GREATEST(COALESCE(jj.scheduled_start, now()), now()) + prm.buf END
           WHEN 'scheduled' THEN GREATEST(jj.scheduled_start, now()) + prm.buf
           ELSE NULL END AS est_first,
         CASE jj.stage
           WHEN 'cleared' THEN NULL
           WHEN 'outsourcing' THEN jj.vendor_due::timestamptz
           WHEN 'finishing' THEN now() + prm.buf
           WHEN 'machining' THEN GREATEST(COALESCE(jj.scheduled_end, now()), now()) + prm.buf
           WHEN 'scheduled' THEN GREATEST(COALESCE(jj.scheduled_end, jj.scheduled_start), now()) + prm.buf
           ELSE NULL END AS est_ready,
         (jj.stage IN ('machining', 'scheduled') AND jj.scheduled_end IS NOT NULL AND jj.scheduled_end < now())
           OR (jj.stage = 'outsourcing' AND jj.vendor_due IS NOT NULL AND jj.vendor_due < current_date) AS behind
    FROM jj CROSS JOIN prm
)
SELECT w.id, w.work_order_id, w.wo_number, w.customer, w.due_date, w.priority,
       p.part_number, p.description, w.quantity,
       (w.parent_work_order_assembly_id IS NOT NULL
        OR EXISTS (SELECT 1 FROM public.work_order_assemblies c WHERE c.parent_work_order_assembly_id = w.id)),
       count(e.id)::integer,
       count(e.id) FILTER (WHERE e.stage = 'cleared')::integer,
       CASE WHEN bool_and(e.stage = 'cleared' OR e.est_first IS NOT NULL) THEN max(e.est_first) END,
       CASE WHEN bool_and(e.stage = 'cleared' OR e.est_ready IS NOT NULL) THEN max(e.est_ready) END,
       COALESCE(bool_or(e.behind), false),
       jsonb_agg(jsonb_build_object(
         'job_number', e.job_number, 'component', e.component, 'quantity', e.quantity, 'status', e.status, 'stage', e.stage,
         'stage_label', CASE e.stage
                          WHEN 'cleared' THEN 'Cleared — ready for assembly'
                          WHEN 'outsourcing' THEN CASE WHEN e.status = 'at_external_vendor' THEN 'At the vendor' || COALESCE(' — due back ' || to_char(e.vendor_due, 'Mon DD'), '')
                                                       ELSE 'Waiting to go out for outsourcing' END
                          WHEN 'finishing' THEN 'Finishing / post-manufacturing review'
                          WHEN 'machining' THEN 'On machine' || COALESCE(' — ' || e.machine, '')
                          WHEN 'scheduled' THEN 'Scheduled' || COALESCE(' on ' || e.machine, '')
                          WHEN 'pre_compliance' THEN 'Waiting for pre-manufacturing compliance'
                          ELSE 'Not scheduled yet' END,
         'machine', e.machine, 'scheduled_start', e.scheduled_start, 'scheduled_end', e.scheduled_end,
         'vendor_due', e.vendor_due, 'est_first', e.est_first, 'est_ready', e.est_ready,
         'behind_schedule', e.behind, 'outsourcing_ahead', e.outsourcing_ahead AND e.stage <> 'outsourcing',
         'cleared_qty', e.cleared_qty) ORDER BY e.stage = 'cleared', e.est_ready NULLS LAST, e.job_number)
  FROM woas w
  JOIN je e ON e.woa_id = w.id
  LEFT JOIN public.parts p ON p.id = w.assembly_id
 GROUP BY w.id, w.work_order_id, w.wo_number, w.customer, w.due_date, w.priority, p.part_number, p.description, w.quantity,
          w.parent_work_order_assembly_id
 ORDER BY 13 NULLS LAST, w.due_date NULLS LAST, w.wo_number;
$$;
REVOKE ALL ON FUNCTION public.assembly_production_pipeline() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.assembly_production_pipeline() TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 10. Check (run after the file; every column should be true)
-- ---------------------------------------------------------------------------
SELECT
  to_regclass('public.assembly_builds_woa_once') IS NULL                                                      AS several_builds_allowed,
  to_regprocedure('public.assembly_build_create_for_wo(uuid,integer)') IS NOT NULL
    AND to_regprocedure('public.assembly_build_create_for_wo(uuid)') IS NULL                                 AS create_for_wo_takes_quantity,
  has_function_privilege('authenticated', 'public.assembly_build_create_for_wo(uuid,integer)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'public.assembly_queue_production()', 'EXECUTE')
    AND NOT has_function_privilege('authenticated', 'public._assembly_woa_capacity(uuid)', 'EXECUTE')         AS grants_ok,
  NOT EXISTS (SELECT 1 FROM public.assembly_production_pipeline() x JOIN public.parts p ON p.part_number = x.part_number
               WHERE p.part_type <> 'assembly')                                                               AS list_assemblies_only;
