-- ============================================================================
-- Lucas · 00000000000850_deshacer_un_pago.sql
-- «Lo marqué pagado por error y ahora no puedo deshacerlo». Con el paseo
-- liquidado, una transferencia se desmarca (mark_transfer); pero al reabrir
-- queda como pago hecho (settlement_payments, la 390) y no había cómo quitarlo.
--
--   · Lo quita quien puede marcarlo: quien paga, quien recibe o quien administra.
--   · Con la cuenta liquidada no: sus transferencias ya descontaron ese pago.
--     Se reabre primero.
-- ============================================================================

create or replace function public.deshacer_pago(p_payment_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  x public.settlement_payments%rowtype;
begin
  if v_uid is null then
    raise exception 'Debes iniciar sesión';
  end if;
  select * into x from public.settlement_payments where id = p_payment_id for update;
  if not found or not public.is_account_member(x.account_id) then
    raise exception 'El pago no existe';
  end if;
  if not (
    public.has_account_role(x.account_id, array['owner', 'admin']::public.member_role[])
    or exists (select 1 from public.people p where p.id in (x.from_person_id, x.to_person_id) and p.claimed_by = v_uid)
  ) then
    raise exception 'Solo quien paga, quien recibe o quienes administran lo quitan';
  end if;
  if exists (select 1 from public.accounts a where a.id = x.account_id and a.status = 'closed')
     or exists (select 1 from public.settlements s where s.account_id = x.account_id and s.period is not distinct from x.period) then
    raise exception 'Ya está liquidado con ese pago: reabran primero la liquidación';
  end if;
  delete from public.settlement_payments where id = x.id;
end;
$$;

revoke execute on function public.deshacer_pago(uuid) from public, anon;
grant execute on function public.deshacer_pago(uuid) to authenticated;
