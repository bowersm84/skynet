/* =====================================================================
   2026-12-04_DIAG_cert_product_lots_READONLY.sql

   Pass / fail check for 2026-12-04_D-CERT-14_cert_product_lots.sql.
   READ-ONLY. One statement, one row. Run it on its own in the SQL Editor
   (RLS toggle OFF) after the migration, and paste the result back.

   ACCEPTANCE (every value must match)
     tables_present                 4
     rls_enabled                    4
     policies                       cert_product_lot_component_lots 2,
                                    cert_product_lot_documents 2,
                                    cert_product_lot_jobs 2,
                                    cert_product_lots 3
     anon_privileges                0
     authenticated_privileges       cert_product_lot_component_lots DELETE,INSERT,SELECT,UPDATE
                                    cert_product_lot_documents      DELETE,INSERT,SELECT,UPDATE
                                    cert_product_lot_jobs           DELETE,INSERT,SELECT,UPDATE
                                    cert_product_lots               INSERT,SELECT,UPDATE
     guard_trigger                  1
     guard_fn_api_execute           false   (anon and authenticated cannot call it)
     unique_part_lot_index          1
     pkg_wo_nullable                YES
     pkg_job_nullable               YES
     pkg_scope_check                1
     pkg_product_lot_fk             1
     pkg_rows_outside_scope         0
     pkg_immutable_trigger          1       (unchanged from before)

   INFORMATION ONLY (differs per environment)
     pkg_rows, pkg_rows_product_lot, records, records_voided,
     linked_lots, linked_jobs, documents
   ===================================================================== */
select jsonb_build_object(
  'tables_present', (
     select count(*) from information_schema.tables
     where table_schema = 'public'
       and table_name in ('cert_product_lots', 'cert_product_lot_component_lots',
                          'cert_product_lot_jobs', 'cert_product_lot_documents')),
  'rls_enabled', (
     select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public' and c.relrowsecurity
       and c.relname in ('cert_product_lots', 'cert_product_lot_component_lots',
                         'cert_product_lot_jobs', 'cert_product_lot_documents')),
  'policies', (
     select jsonb_object_agg(tablename, n order by tablename)
     from (select tablename, count(*) as n from pg_policies
           where schemaname = 'public' and tablename like 'cert_product_lot%'
           group by tablename) s),
  'anon_privileges', (
     select count(*) from information_schema.role_table_grants
     where table_schema = 'public' and table_name like 'cert_product_lot%' and grantee = 'anon'),
  'authenticated_privileges', (
     select jsonb_object_agg(table_name, privs order by table_name)
     from (select table_name, string_agg(privilege_type, ',' order by privilege_type) as privs
           from information_schema.role_table_grants
           where table_schema = 'public' and table_name like 'cert_product_lot%'
             and grantee = 'authenticated'
           group by table_name) s),
  'guard_trigger', (
     select count(*) from pg_trigger t
     where t.tgrelid = 'public.cert_product_lots'::regclass
       and t.tgname = 'trg_cert_product_lots_guard' and not t.tgisinternal),
  'guard_fn_api_execute', (
     select bool_or(has_function_privilege('anon', p.oid, 'EXECUTE')
                 or has_function_privilege('authenticated', p.oid, 'EXECUTE'))
     from pg_proc p
     where p.pronamespace = 'public'::regnamespace and p.proname = 'cert_product_lots_guard'),
  'unique_part_lot_index', (
     select count(*) from pg_indexes
     where schemaname = 'public' and indexname = 'cpl_part_lot_uidx'),
  'pkg_wo_nullable', (
     select is_nullable from information_schema.columns
     where table_schema = 'public' and table_name = 'cert_packages' and column_name = 'work_order_id'),
  'pkg_job_nullable', (
     select is_nullable from information_schema.columns
     where table_schema = 'public' and table_name = 'cert_packages' and column_name = 'job_id'),
  'pkg_scope_check', (
     select count(*) from pg_constraint
     where conrelid = 'public.cert_packages'::regclass and conname = 'cert_packages_scope_check'),
  'pkg_product_lot_fk', (
     select count(*) from pg_constraint
     where conrelid = 'public.cert_packages'::regclass and conname = 'cp_product_lot_fkey'),
  'pkg_rows_outside_scope', (
     select count(*) from public.cert_packages
     where not ((cert_product_lot_id is null and work_order_id is not null and job_id is not null)
             or (cert_product_lot_id is not null and work_order_id is null and job_id is null))),
  'pkg_immutable_trigger', (
     select count(*) from pg_trigger t
     where t.tgrelid = 'public.cert_packages'::regclass
       and t.tgname = 'trg_cert_packages_immutable' and not t.tgisinternal),
  'pkg_rows', (select count(*) from public.cert_packages),
  'pkg_rows_product_lot', (select count(*) from public.cert_packages where cert_product_lot_id is not null),
  'records', (select count(*) from public.cert_product_lots),
  'records_voided', (select count(*) from public.cert_product_lots where voided_at is not null),
  'linked_lots', (select count(*) from public.cert_product_lot_component_lots),
  'linked_jobs', (select count(*) from public.cert_product_lot_jobs),
  'documents', (select count(*) from public.cert_product_lot_documents)
) as diag;
