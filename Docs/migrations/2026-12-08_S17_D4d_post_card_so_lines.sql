/* =====================================================================================================================
   S17 D4d — Post cards name the sales order line a work-order build serves (D-ASM-71)
   ---------------------------------------------------------------------------------------------------------------------
   TEST (ylzmyjjqibpbqbwjsnqj): applied Dec 8, 2026 by Claude as migration s17_d4d_post_card_so_lines.
     Verified: AB-00032 → "20308 #1", AB-00033 → "20309 #1", AB-00036 / AB-00038 / AB-00039 → "20310 #1",
     stock build AB-00040 → null (the card says "none (not built for an order)"); security_invoker kept.
   PROD (luzungoqfuplspzbqctb): NOT applied. Run with the S17 cutover, after D3a … D4c, in the SQL Editor.

   v_assembly_post_cards.so_lines read only assembly_requests, so a build made from a work order (D-ASM-65) showed
   "Sales order lines: —". It now falls back to the work order's active customer order allocations, matched to the
   Fishbowl sales order line through fb_sales_order_lines.customer_order_line_id. The view's one so_lines expression
   is patched in place; every other column is unchanged. Safe to run twice (the second run does nothing).
   ===================================================================================================================== */
DO $patch$
DECLARE
  v_def text := pg_get_viewdef('public.v_assembly_post_cards'::regclass);
  v_start integer;
  v_end integer;
  v_old text;
  v_new text;
BEGIN
  IF position('customer_order_allocations' in v_def) > 0 THEN
    RAISE NOTICE 'v_assembly_post_cards already reads work order allocations; nothing to do';
    RETURN;
  END IF;
  IF (SELECT count(*) FROM regexp_matches(v_def, 'AS so_lines', 'g')) <> 1
     OR (SELECT count(*) FROM regexp_matches(v_def, '\( SELECT string_agg\(\(\(r\.so_number', 'g')) <> 1 THEN
    RAISE EXCEPTION 'v_assembly_post_cards: so_lines expression not found exactly once; view not changed';
  END IF;
  v_start := position('( SELECT string_agg(((r.so_number' in v_def);
  v_end := position('AS so_lines' in v_def);
  IF v_end <= v_start THEN RAISE EXCEPTION 'v_assembly_post_cards: unexpected so_lines layout; view not changed'; END IF;
  v_old := rtrim(substring(v_def from v_start for v_end - v_start));
  v_new := 'COALESCE(' || v_old || ', ( SELECT string_agg(((so.so_number || '' #''::text) || l.line_number), '', ''::text ORDER BY so.so_number, l.line_number)'
        || ' FROM ((((work_order_assemblies woa'
        || ' JOIN customer_order_allocations a ON (((a.work_order_id = woa.work_order_id) AND a.is_active)))'
        || ' JOIN fb_sales_order_lines l ON (((l.customer_order_line_id = a.customer_order_line_id) AND (l.removed_at IS NULL))))'
        || ' JOIN fb_sales_orders so ON ((so.fb_so_id = l.fb_so_id))))'
        || ' WHERE (woa.id = b.work_order_assembly_id))) ';
  v_def := overlay(v_def placing v_new from v_start for v_end - v_start);
  EXECUTE 'CREATE OR REPLACE VIEW public.v_assembly_post_cards WITH (security_invoker = true) AS ' || v_def;
END $patch$;

/* Verify (one row): reads_allocations = true, security_invoker = true. */
SELECT position('customer_order_allocations' in pg_get_viewdef('public.v_assembly_post_cards'::regclass)) > 0 AS reads_allocations,
       'security_invoker=true' = ANY (c.reloptions) AS security_invoker
  FROM pg_class c WHERE c.oid = 'public.v_assembly_post_cards'::regclass;
