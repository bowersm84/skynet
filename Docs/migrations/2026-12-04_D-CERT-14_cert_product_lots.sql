/* =====================================================================
   2026-12-04_D-CERT-14_cert_product_lots.sql

   Cert Repository: product-lot cert records (S15 Batch C, manual certs).
   Decisions: D-CERT-14, D-CERT-15, D-CERT-16, D-CERTPKG-14, D-CERTPKG-15.

   WHAT
     1. cert_product_lots                  one cert record per product + lot,
                                           with no work order and no job
     2. cert_product_lot_component_lots    component lots linked to a record
     3. cert_product_lot_jobs              SkyNet jobs linked to a record
     4. cert_product_lot_documents         documents on a component line of a
                                           record (part_id set) or on the
                                           product itself (part_id null)
     5. cert_packages                      gains cert_product_lot_id; a package
                                           now belongs EITHER to a work order
                                           job OR to a product lot

   SAFE TO RUN AHEAD OF THE FRONTEND
     Additive. Existing cert packages keep work_order_id and job_id; the
     current frontend never sends a row without them. No data is changed.

   HOW TO RUN (Supabase SQL Editor, RLS toggle OFF)
     Run BLOCK 0, read it, then BLOCK 1 to BLOCK 5 one at a time, in order.
     Then run the DIAG file 2026-12-04_DIAG_cert_product_lots_READONLY.sql.
     Every block is safe to run again.

   ORDER
     TEST (ylzmyjjqibpbqbwjsnqj) first: applied by Claude.
     PROD (luzungoqfuplspzbqctb) after the TEST review: run by Matt, before
     main is pushed (migration before frontend).
   ===================================================================== */


/* ===== BLOCK 0 - PREFLIGHT (read-only) ================================
   Expect: new_tables_present = 0 on a first run (4 on a re-run),
           packages_missing_wo_or_job = 0. */
select jsonb_build_object(
  'new_tables_present', (
     select count(*) from information_schema.tables
     where table_schema = 'public'
       and table_name in ('cert_product_lots', 'cert_product_lot_component_lots',
                          'cert_product_lot_jobs', 'cert_product_lot_documents')),
  'cert_packages_rows', (select count(*) from public.cert_packages),
  'cert_packages_approved', (select count(*) from public.cert_packages where status = 'approved'),
  'packages_missing_wo_or_job', (
     select count(*) from public.cert_packages
     where work_order_id is null or job_id is null)
) as preflight;


/* ===== BLOCK 1 - TABLES =============================================== */
create table if not exists public.cert_product_lots (
  id                  uuid primary key default gen_random_uuid(),
  part_id             uuid not null,
  lot_number          text not null,
  customer            text,
  po_number           text,
  sales_order_number  text,
  part_number_ordered text,
  quantity            integer,
  notes               text,
  created_by          uuid,
  created_at          timestamptz not null default now(),
  updated_by          uuid,
  updated_at          timestamptz not null default now(),
  voided_at           timestamptz,
  voided_by           uuid,
  void_reason         text,
  constraint cpl_part_fkey        foreign key (part_id)    references public.parts(id),
  constraint cpl_created_by_fkey  foreign key (created_by) references public.profiles(id),
  constraint cpl_updated_by_fkey  foreign key (updated_by) references public.profiles(id),
  constraint cpl_voided_by_fkey   foreign key (voided_by)  references public.profiles(id),
  constraint cpl_lot_number_check check (btrim(lot_number) <> ''),
  constraint cpl_quantity_check   check (quantity is null or quantity >= 0),
  constraint cpl_void_check       check (
        (voided_at is null and void_reason is null)
     or (voided_at is not null and btrim(coalesce(void_reason, '')) <> ''))
);

/* One live record per product + lot. Voided records do not count. */
create unique index if not exists cpl_part_lot_uidx
  on public.cert_product_lots (part_id, upper(btrim(lot_number)))
  where voided_at is null;
create index if not exists idx_cpl_part on public.cert_product_lots (part_id);
create index if not exists idx_cpl_lot_number on public.cert_product_lots (lot_number);

create table if not exists public.cert_product_lot_component_lots (
  id                  uuid primary key default gen_random_uuid(),
  cert_product_lot_id uuid not null,
  component_lot_id    uuid not null,
  linked_by           uuid,
  linked_at           timestamptz not null default now(),
  notes               text,
  constraint cplcl_record_fkey    foreign key (cert_product_lot_id) references public.cert_product_lots(id),
  constraint cplcl_lot_fkey       foreign key (component_lot_id)    references public.component_lots(id),
  constraint cplcl_linked_by_fkey foreign key (linked_by)           references public.profiles(id),
  constraint cplcl_unique         unique (cert_product_lot_id, component_lot_id)
);
create index if not exists idx_cplcl_lot on public.cert_product_lot_component_lots (component_lot_id);

create table if not exists public.cert_product_lot_jobs (
  id                  uuid primary key default gen_random_uuid(),
  cert_product_lot_id uuid not null,
  job_id              uuid not null,
  linked_by           uuid,
  linked_at           timestamptz not null default now(),
  notes               text,
  constraint cplj_record_fkey    foreign key (cert_product_lot_id) references public.cert_product_lots(id),
  constraint cplj_job_fkey       foreign key (job_id)              references public.jobs(id),
  constraint cplj_linked_by_fkey foreign key (linked_by)           references public.profiles(id),
  constraint cplj_unique         unique (cert_product_lot_id, job_id)
);
create index if not exists idx_cplj_job on public.cert_product_lot_jobs (job_id);

create table if not exists public.cert_product_lot_documents (
  id                  uuid primary key default gen_random_uuid(),
  cert_product_lot_id uuid not null,
  part_id             uuid,
  document_type       text not null default 'other',
  file_name           text not null,
  file_path           text not null,
  file_size           bigint,
  mime_type           text,
  notes               text,
  uploaded_by         uuid,
  uploaded_at         timestamptz not null default now(),
  constraint cpld_record_fkey      foreign key (cert_product_lot_id) references public.cert_product_lots(id),
  constraint cpld_part_fkey        foreign key (part_id)             references public.parts(id),
  constraint cpld_uploaded_by_fkey foreign key (uploaded_by)         references public.profiles(id),
  constraint cpld_document_type_check check (document_type = any (array[
     'packing_slip'::text, 'coc'::text, 'material_cert'::text,
     'test_report'::text, 'invoice'::text, 'other'::text]))
);
create index if not exists idx_cpld_record_part
  on public.cert_product_lot_documents (cert_product_lot_id, part_id);


/* ===== BLOCK 2 - CERT_PACKAGES: A PACKAGE BELONGS TO A JOB OR A PRODUCT LOT
   Existing rows all carry work_order_id and job_id, so they satisfy the
   new check unchanged. Approved rows stay immutable: none is updated. */
alter table public.cert_packages add column if not exists cert_product_lot_id uuid;

do $$
begin
  if exists (select 1 from public.cert_packages
             where cert_product_lot_id is null
               and (work_order_id is null or job_id is null)) then
    raise exception 'GUARD cert_packages: a row has no work order or job and no product lot - stop and report';
  end if;

  if not exists (select 1 from pg_constraint
                 where conname = 'cp_product_lot_fkey'
                   and conrelid = 'public.cert_packages'::regclass) then
    alter table public.cert_packages
      add constraint cp_product_lot_fkey
      foreign key (cert_product_lot_id) references public.cert_product_lots(id);
  end if;
end
$$;

alter table public.cert_packages alter column work_order_id drop not null;
alter table public.cert_packages alter column job_id drop not null;

do $$
begin
  if not exists (select 1 from pg_constraint
                 where conname = 'cert_packages_scope_check'
                   and conrelid = 'public.cert_packages'::regclass) then
    alter table public.cert_packages
      add constraint cert_packages_scope_check check (
           (cert_product_lot_id is null     and work_order_id is not null and job_id is not null)
        or (cert_product_lot_id is not null and work_order_id is null     and job_id is null));
  end if;
end
$$;

create index if not exists idx_cert_packages_product_lot
  on public.cert_packages (cert_product_lot_id)
  where cert_product_lot_id is not null;


/* ===== BLOCK 3 - GUARD TRIGGER ON CERT_PRODUCT_LOTS ====================
   - the product of a record never changes
   - once a package is approved for the record: the lot number is frozen
     and the record cannot be voided
   - a voided record cannot be brought back (create a new one instead)
   Not an RPC: it returns trigger and has no EXECUTE grant for API roles. */
create or replace function public.cert_product_lots_guard()
returns trigger
language plpgsql
set search_path = public
as $fn$
declare
  v_approved integer;
begin
  new.lot_number := btrim(new.lot_number);

  if tg_op = 'UPDATE' then
    if new.part_id is distinct from old.part_id then
      raise exception 'GUARD cert_product_lots: the product of a cert record cannot be changed';
    end if;

    if old.voided_at is not null and new.voided_at is null then
      raise exception 'GUARD cert_product_lots: a voided cert record cannot be restored - create a new record';
    end if;

    v_approved := (select count(*) from public.cert_packages cp
                   where cp.cert_product_lot_id = old.id and cp.status = 'approved');

    if v_approved > 0 then
      if upper(new.lot_number) is distinct from upper(btrim(old.lot_number)) then
        raise exception 'GUARD cert_product_lots: the lot number is frozen once a cert package is approved for it';
      end if;
      if new.voided_at is not null and old.voided_at is null then
        raise exception 'GUARD cert_product_lots: a cert record with an approved package cannot be voided';
      end if;
    end if;

    new.updated_at := now();
  end if;

  return new;
end
$fn$;

revoke all on function public.cert_product_lots_guard() from public;
revoke all on function public.cert_product_lots_guard() from anon;
revoke all on function public.cert_product_lots_guard() from authenticated;

drop trigger if exists trg_cert_product_lots_guard on public.cert_product_lots;
create trigger trg_cert_product_lots_guard
  before insert or update on public.cert_product_lots
  for each row execute function public.cert_product_lots_guard();


/* ===== BLOCK 4 - ROW LEVEL SECURITY ====================================
   Read: every signed-in user (D-CERT-04). Write: admin and compliance,
   the same rule as the other Cert Repository tables.
   cert_product_lots has no DELETE policy: records are voided, not deleted. */
alter table public.cert_product_lots                 enable row level security;
alter table public.cert_product_lot_component_lots   enable row level security;
alter table public.cert_product_lot_jobs             enable row level security;
alter table public.cert_product_lot_documents        enable row level security;

drop policy if exists cpl_select on public.cert_product_lots;
create policy cpl_select on public.cert_product_lots
  for select to authenticated using (true);

drop policy if exists cpl_insert on public.cert_product_lots;
create policy cpl_insert on public.cert_product_lots
  for insert to authenticated
  with check (exists (select 1 from public.profiles p
                      where p.id = auth.uid()
                        and ((p.role)::text = any (array['admin'::text, 'compliance'::text])
                             or p.roles && array['admin'::text, 'compliance'::text])));

drop policy if exists cpl_update on public.cert_product_lots;
create policy cpl_update on public.cert_product_lots
  for update to authenticated
  using (exists (select 1 from public.profiles p
                 where p.id = auth.uid()
                   and ((p.role)::text = any (array['admin'::text, 'compliance'::text])
                        or p.roles && array['admin'::text, 'compliance'::text])))
  with check (exists (select 1 from public.profiles p
                      where p.id = auth.uid()
                        and ((p.role)::text = any (array['admin'::text, 'compliance'::text])
                             or p.roles && array['admin'::text, 'compliance'::text])));

drop policy if exists cplcl_select on public.cert_product_lot_component_lots;
create policy cplcl_select on public.cert_product_lot_component_lots
  for select to authenticated using (true);

drop policy if exists cplcl_write on public.cert_product_lot_component_lots;
create policy cplcl_write on public.cert_product_lot_component_lots
  for all to authenticated
  using (exists (select 1 from public.profiles p
                 where p.id = auth.uid()
                   and ((p.role)::text = any (array['admin'::text, 'compliance'::text])
                        or p.roles && array['admin'::text, 'compliance'::text])))
  with check (exists (select 1 from public.profiles p
                      where p.id = auth.uid()
                        and ((p.role)::text = any (array['admin'::text, 'compliance'::text])
                             or p.roles && array['admin'::text, 'compliance'::text])));

drop policy if exists cplj_select on public.cert_product_lot_jobs;
create policy cplj_select on public.cert_product_lot_jobs
  for select to authenticated using (true);

drop policy if exists cplj_write on public.cert_product_lot_jobs;
create policy cplj_write on public.cert_product_lot_jobs
  for all to authenticated
  using (exists (select 1 from public.profiles p
                 where p.id = auth.uid()
                   and ((p.role)::text = any (array['admin'::text, 'compliance'::text])
                        or p.roles && array['admin'::text, 'compliance'::text])))
  with check (exists (select 1 from public.profiles p
                      where p.id = auth.uid()
                        and ((p.role)::text = any (array['admin'::text, 'compliance'::text])
                             or p.roles && array['admin'::text, 'compliance'::text])));

drop policy if exists cpld_select on public.cert_product_lot_documents;
create policy cpld_select on public.cert_product_lot_documents
  for select to authenticated using (true);

drop policy if exists cpld_write on public.cert_product_lot_documents;
create policy cpld_write on public.cert_product_lot_documents
  for all to authenticated
  using (exists (select 1 from public.profiles p
                 where p.id = auth.uid()
                   and ((p.role)::text = any (array['admin'::text, 'compliance'::text])
                        or p.roles && array['admin'::text, 'compliance'::text])))
  with check (exists (select 1 from public.profiles p
                      where p.id = auth.uid()
                        and ((p.role)::text = any (array['admin'::text, 'compliance'::text])
                             or p.roles && array['admin'::text, 'compliance'::text])));


/* ===== BLOCK 5 - GRANTS =================================================
   New tables inherit ALL for anon and authenticated from the default
   privileges. Take everything back, then grant what the page uses. */
revoke all on table public.cert_product_lots               from public, anon, authenticated;
revoke all on table public.cert_product_lot_component_lots from public, anon, authenticated;
revoke all on table public.cert_product_lot_jobs           from public, anon, authenticated;
revoke all on table public.cert_product_lot_documents      from public, anon, authenticated;

grant select, insert, update on table public.cert_product_lots to authenticated;
grant select, insert, update, delete on table public.cert_product_lot_component_lots to authenticated;
grant select, insert, update, delete on table public.cert_product_lot_jobs           to authenticated;
grant select, insert, update, delete on table public.cert_product_lot_documents      to authenticated;

grant all on table public.cert_product_lots               to service_role;
grant all on table public.cert_product_lot_component_lots to service_role;
grant all on table public.cert_product_lot_jobs           to service_role;
grant all on table public.cert_product_lot_documents      to service_role;

/* END. Now run 2026-12-04_DIAG_cert_product_lots_READONLY.sql on its own. */
