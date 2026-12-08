-- ============================================================================
-- S17 Batch D4b — the assembly queue, coming from production, component stock
-- 2026-12-08  ·  D-ASM-68 (amends D-ASM-65)
--
-- Why: Matt's notes from the December 8 test round.
--   1. A production work order's build went straight to "Unassigned" on the
--      Assembly Board. It should wait in the queue (the Requests section,
--      renamed "Assembly queue") for Jody to create the build.
--   2. The queue shows where each item came from: Ashley's pick line to the
--      Assembly location in Fishbowl (components on hand), or SkyNet
--      production (a work order whose machined components are cleared).
--   3. A "Coming from production" section: work orders whose components are
--      still in production, where each component is, and an estimate of when
--      parts will show up.
--   4. In the queue, each part opens to the stock of every component.
--
-- What this changes
--   1. A cleared work order no longer creates its build by itself (D-ASM-65).
--      assembly_queue_production() lists the work orders whose machined
--      components are all ready for assembly and that have no build: quantity
--      the cleared components can make, any reason the build cannot be made
--      (no approved checklist, nested work order), and the note left by a
--      cancelled build. Jody's Create build is assembly_build_create_for_wo
--      (D3a, unchanged).
--   2. assembly_production_pipeline(): every open work order assembly with a
--      component still in production — per component its stage (scheduled,
--      on machine, finishing / compliance, outsourcing, cleared), machine and
--      schedule, and two estimates:
--        first parts  scheduled start (or now, once batches are moving) plus
--                     the finishing allowance;
--        all parts    scheduled end plus the finishing allowance;
--      outsourcing uses the vendor's expected return (no estimate before the
--      parts are sent with a return date). The work order's
--      "assembly can start" is the latest first-parts estimate of its
--      components; "all components" is the latest all-parts estimate. No
--      estimate while a component is not scheduled.
--      app_settings.assembly_pipeline_finishing_hours (seeded 24): the
--      allowance for finishing and Roger's review after machining.
--   3. assembly_component_stock(part_numbers[]): for each assembly, its
--      Fishbowl BOM components with on hand, committed, available (from the
--      tag mirror), the quantity still in SkyNet production, and the reorder
--      minimum when one is set.
--
-- Applied on TEST by Claude on 2026-12-08 (migrations s17_d4b_queue_pipeline and
-- s17_d4b_pipeline_outsourcing_estimate; this file is the two together) and tested
-- with a rolled-back run (WO-2609-0021 cleared: in the queue for 500, no build).
-- PROD: not yet — run after the D3a files and D4a. Do not run on PROD until told.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. Settings
-- ---------------------------------------------------------------------------
INSERT INTO public.app_settings (key, value, description, category, label, unit, sort_order) VALUES
  ('assembly_pipeline_finishing_hours', '24'::jsonb,
   'Hours allowed after machining for finishing and the post-manufacturing review, used in the Assembly Board''s "Coming from production" estimates.',
   'assembly', 'Finishing allowance in production estimates', 'hours', 110)
ON CONFLICT (key) DO NOTHING;

UPDATE public.app_settings
   SET description = 'When true, a machined component that feeds a live work order assembly goes to Ready for assembly when it is cleared, and the work order waits in the Assembly Board''s queue for its build once all its components are cleared (D-ASM-65, D-ASM-68).'
 WHERE key = 'assembly_wo_builds_enabled';

-- ---------------------------------------------------------------------------
-- 2. A cleared work order waits in the queue; no build is created by itself
-- ---------------------------------------------------------------------------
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
  -- D-ASM-68: the work order's build is no longer created here; the work order waits in the assembly queue
  -- (assembly_queue_production) for Jody's Create build.
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION public.jobs_clearance_trg() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.assembly_queue_production()
RETURNS TABLE(work_order_assembly_id uuid, work_order_id uuid, wo_number text, customer text, due_date date, priority text,
              order_type text, part_id uuid, part_number text, part_description text, wo_quantity integer,
              build_quantity integer, blocked_reason text, note text, cleared_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public' AS $$
  SELECT a.id, w.id, w.wo_number::text, w.customer::text, w.due_date, COALESCE(NULLIF(w.priority::text, ''), 'normal'),
         w.order_type::text, p.id, p.part_number, p.description, a.quantity,
         NULLIF(pl.plan->>'quantity', '')::integer, pl.plan->>'reason',
         CASE WHEN a.build_block_reason LIKE 'Build % was cancelled%' THEN a.build_block_reason END,
         (SELECT max(j.updated_at) FROM public.jobs j WHERE j.work_order_assembly_id = a.id AND j.status NOT IN ('cancelled', 'merged'))
    FROM public.work_order_assemblies a
    JOIN public.work_orders w ON w.id = a.work_order_id
    LEFT JOIN public.parts p ON p.id = a.assembly_id
    CROSS JOIN LATERAL (SELECT public._assembly_woa_build_plan(a.id) AS plan) pl
   WHERE a.status <> 'complete'
     AND w.status NOT IN ('complete', 'closed', 'cancelled', 'shipped') AND w.order_type <> 'maintenance'
     AND EXISTS (SELECT 1 FROM public.jobs j WHERE j.work_order_assembly_id = a.id AND j.status NOT IN ('cancelled', 'merged'))
     AND NOT EXISTS (SELECT 1 FROM public.jobs j WHERE j.work_order_assembly_id = a.id
                      AND j.status NOT IN ('cancelled', 'merged', 'ready_for_assembly', 'in_assembly'))
     AND NOT EXISTS (SELECT 1 FROM public.assembly_builds b WHERE b.work_order_assembly_id = a.id AND b.status <> 'cancelled')
     AND COALESCE((pl.plan->>'ready')::boolean, false)
   ORDER BY w.due_date NULLS LAST, w.wo_number;
$$;
REVOKE ALL ON FUNCTION public.assembly_queue_production() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.assembly_queue_production() TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 3. Coming from production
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
   WHERE a.status <> 'complete'
     AND w.status NOT IN ('complete', 'closed', 'cancelled', 'shipped') AND w.order_type <> 'maintenance'
     AND EXISTS (SELECT 1 FROM public.jobs j WHERE j.work_order_assembly_id = a.id
                  AND j.status NOT IN ('cancelled', 'merged', 'incomplete', 'ready_for_assembly', 'in_assembly', 'pending_tco', 'complete'))
     AND NOT EXISTS (SELECT 1 FROM public.assembly_builds b WHERE b.work_order_assembly_id = a.id AND b.status <> 'cancelled')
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
                  WHERE rs.job_id = j.id AND rs.step_type = 'external' AND rs.status IN ('pending', 'in_progress')) AS outsourcing_ahead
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
           OR (jj.stage = 'outsourcing' AND jj.vendor_due IS NOT NULL AND jj.vendor_due < current_date) AS behind,
         CASE WHEN jj.stage = 'cleared' THEN public.job_effective_qty(jj.id) END AS cleared_qty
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
-- 4. Component stock for planning
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.assembly_component_stock(p_part_numbers text[])
RETURNS TABLE(part_number text, component_part_number text, component_description text, qty_per numeric,
              on_hand numeric, committed numeric, available numeric, in_production numeric, reorder_min numeric, sort_id integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public' AS $$
  SELECT fb.bom_num, bi.part_num, bi.part_description, bi.quantity,
         COALESCE(t.on_hand, 0), COALESCE(t.committed, 0), GREATEST(COALESCE(t.on_hand, 0) - COALESCE(t.committed, 0), 0),
         COALESCE((SELECT sum(j.quantity) FROM public.jobs j
                    JOIN public.parts jp ON jp.id = COALESCE(j.component_id, j.part_id)
                   WHERE jp.part_number = bi.part_num
                     AND j.status NOT IN ('cancelled', 'merged', 'incomplete', 'complete', 'ready_for_assembly', 'in_assembly', 'pending_tco')), 0),
         (SELECT min(r.min_qty) FROM public.fb_reorder_points r WHERE r.part_num = bi.part_num AND r.is_active),
         bi.sort_id
    FROM public.fb_boms fb
    JOIN public.fb_bom_items bi ON bi.fb_bom_id = fb.fb_bom_id AND bi.type_id = 20 AND COALESCE(bi.uom_id, 0) <> 4
    LEFT JOIN LATERAL (SELECT sum(tg.qty) AS on_hand, sum(tg.qty_committed) AS committed
                         FROM public.fb_tags tg WHERE tg.part_num = bi.part_num AND tg.removed_at IS NULL AND tg.qty > 0) t ON true
   WHERE fb.bom_num = ANY(p_part_numbers) AND fb.active AND fb.removed_at IS NULL
   ORDER BY fb.bom_num, bi.sort_id, bi.part_num;
$$;
REVOKE ALL ON FUNCTION public.assembly_component_stock(text[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.assembly_component_stock(text[]) TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 5. Check (run after the file; every column should be true)
-- ---------------------------------------------------------------------------
SELECT
  (SELECT count(*) = 1 FROM public.app_settings WHERE key = 'assembly_pipeline_finishing_hours')                    AS setting_seeded,
  (SELECT prosrc NOT LIKE '%_assembly_woa_build_try%' FROM pg_proc WHERE proname = 'jobs_clearance_trg')            AS no_auto_build,
  to_regprocedure('public.assembly_queue_production()') IS NOT NULL
    AND to_regprocedure('public.assembly_production_pipeline()') IS NOT NULL
    AND to_regprocedure('public.assembly_component_stock(text[])') IS NOT NULL                                      AS functions_exist,
  has_function_privilege('authenticated', 'public.assembly_production_pipeline()', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'public.assembly_production_pipeline()', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'public.assembly_component_stock(text[])', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'public.assembly_queue_production()', 'EXECUTE')                          AS grants_ok;
