-- ============================================================================
-- Lucas · 00000000000830_como_va_la_plata.sql
-- Presupuesto deja de ser el modelo del informe (gasto que decae, k, umbral) y
-- pasa a ser algo para la persona: anota lo que entra y Luks le dice cuánto le
-- queda del mes y si le alcanza hasta fin de mes. Las cuentas, sin fórmulas
-- raras, en un solo lugar (la app y Mister Luks dicen lo mismo):
--
--   entró   lo que se anotó como ingreso este mes (hasta hoy)
--   salió   los gastos de este mes (hasta hoy)
--   queda   entró − salió; si no han anotado ingresos pero hay presupuesto del
--           mes, presupuesto − salió; si no hay ninguno, no se sabe (sin_datos)
--   ritmo   lo que gastaron en los últimos 14 días ÷ 14 (o ÷ los días que
--           lleva la cuenta, si es más nueva)
--   se acaba   hoy + queda ÷ ritmo (días enteros)
--   máximo por día   queda ÷ los días que faltan para fin de mes: lo que pueden
--           gastar al día para llegar
--
-- plata_de no revisa permisos (solo la llaman las de abajo): como_va_la_plata
-- es la de la app (solo para los de la cuenta) y connector_como_va_la_plata la
-- de Mister Luks (las cuentas de la casa de quien pregunta, como la 760).
-- ============================================================================

create or replace function public.plata_de(p_account_id uuid, p_hoy date)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_mes date := date_trunc('month', p_hoy)::date;
  v_fin date := (date_trunc('month', p_hoy) + interval '1 month - 1 day')::date;
  v_entro bigint;
  v_salio bigint;
  v_presupuesto bigint;
  v_base text;
  v_queda bigint;
  v_primero date;
  v_dias_ritmo int;
  v_ritmo bigint;
  v_faltan int := v_fin - p_hoy;
  v_se_acaba date;
  v_estado text;
begin
  select coalesce(sum(i.amount_cop), 0) into v_entro
  from public.incomes i where i.account_id = p_account_id and i.income_date between v_mes and p_hoy;
  select coalesce(sum(e.total_cop), 0) into v_salio
  from public.expenses e where e.account_id = p_account_id and e.expense_date between v_mes and p_hoy;
  select b.amount_cop into v_presupuesto
  from public.budgets b where b.account_id = p_account_id and b.category_id is null and b.period = v_mes;

  if v_entro > 0 then
    v_base := 'ingresos';
    v_queda := v_entro - v_salio;
  elsif coalesce(v_presupuesto, 0) > 0 then
    v_base := 'presupuesto';
    v_queda := v_presupuesto - v_salio;
  end if;

  -- El ritmo: los últimos 14 días (o los que lleve la cuenta con gastos)
  select min(e.expense_date) into v_primero from public.expenses e where e.account_id = p_account_id and e.expense_date <= p_hoy;
  v_dias_ritmo := greatest(1, least(14, p_hoy - coalesce(v_primero, p_hoy) + 1));
  select coalesce(sum(e.total_cop), 0) / v_dias_ritmo into v_ritmo
  from public.expenses e
  where e.account_id = p_account_id and e.expense_date between p_hoy - (v_dias_ritmo - 1) and p_hoy;

  if v_base is null then
    v_estado := 'sin_datos';
  elsif v_queda <= 0 then
    v_estado := 'sin_plata';
    v_se_acaba := p_hoy;
  elsif v_ritmo = 0 then
    v_estado := 'alcanza';
  else
    v_se_acaba := p_hoy + (v_queda / v_ritmo)::int;
    v_estado := case when v_se_acaba >= v_fin then 'alcanza' else 'no_alcanza' end;
  end if;

  return jsonb_build_object(
    'hoy', p_hoy,
    'mes', v_mes,
    'fin_de_mes', v_fin,
    'dias_que_faltan', v_faltan,
    'estado', v_estado,
    'base', v_base,
    'entro', v_entro,
    'salio', v_salio,
    'presupuesto', v_presupuesto,
    'queda', v_queda,
    'ritmo', v_ritmo,
    'se_acaba', v_se_acaba,
    'maximo_por_dia', case when v_queda is null then null when v_queda <= 0 then 0 else v_queda / greatest(v_faltan, 1) end,
    'ingresos', coalesce((
      select jsonb_agg(jsonb_build_object('fecha', x.income_date, 'monto', x.amount_cop, 'descripcion', x.description) order by x.income_date desc, x.created_at desc)
      from (
        select i.income_date, i.amount_cop, i.description, i.created_at from public.incomes i
        where i.account_id = p_account_id and i.income_date between v_mes and p_hoy
        order by i.income_date desc, i.created_at desc limit 10
      ) x
    ), '[]'::jsonb)
  );
end;
$$;

-- La app: solo para los de la cuenta, con el hoy de Bogotá
create or replace function public.como_va_la_plata(p_account_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not public.is_account_member(p_account_id) then
    raise exception 'No eres de esta cuenta' using errcode = '42501';
  end if;
  return public.plata_de(p_account_id, (now() at time zone 'America/Bogota')::date);
end;
$$;

-- Mister Luks: las cuentas de la casa de quien pregunta (por privado) o la del grupo
create or replace function public.connector_como_va_la_plata(p_jid text, p_wa_id text, p_phone text, p_lid text)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(jsonb_agg(
    jsonb_build_object('cuenta', a.name, 'moneda', a.currency) || public.plata_de(a.id, (now() at time zone 'America/Bogota')::date)
    order by a.name
  ), '[]'::jsonb)
  from (select distinct c.account_id from public.cuentas_para_buscar(p_jid, p_wa_id, p_phone, p_lid) c) cu
  join public.accounts a on a.id = cu.account_id
  where a.type = 'hogar'
$$;

revoke execute on function public.plata_de(uuid, date) from public, anon, authenticated;
revoke execute on function public.como_va_la_plata(uuid) from public, anon;
grant execute on function public.como_va_la_plata(uuid) to authenticated;
revoke execute on function public.connector_como_va_la_plata(text, text, text, text) from public, anon, authenticated;
grant execute on function public.connector_como_va_la_plata(text, text, text, text) to service_role;
