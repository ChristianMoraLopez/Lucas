-- ============================================================================
-- Lucas · 00000000000820_gastos_del_mes.sql
-- Lo que Mister Luks consulta cuando conversa (services/connector/src/conversa.ts):
--
--   · connector_gastos_del_periodo: «¿cuánto me gasté en ocio el mes pasado?»,
--     «¿en qué se nos fue noviembre?». Por cuenta: cuánto, cuántos gastos, por
--     categoría, los comercios donde más se fue y, si preguntan por una
--     categoría, sus gastos. También cuánto puso quien pregunta.
--   · connector_productos_mas_comprados: «¿cuál es el producto que más compro
--     en la casa?». Los ítems de los recibos, por las veces que se compraron.
--
-- En las mismas cuentas que la búsqueda (cuentas_para_buscar, la 760): por
-- privado las de quien escribe; en un grupo, la del grupo y sus anteriores.
-- Solo lee.
-- ============================================================================

create or replace function public.connector_gastos_del_periodo(
  p_jid text,
  p_wa_id text,
  p_phone text,
  p_lid text,
  p_desde date,
  p_hasta date,
  p_categoria text default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_cat text := nullif(public.normalize_merchant(p_categoria), '');
begin
  if p_desde is null or p_hasta is null or p_hasta < p_desde or p_hasta - p_desde > 400 then
    return jsonb_build_object('ok', false, 'reason', 'periodo');
  end if;
  return jsonb_build_object(
    'ok', true,
    'desde', p_desde,
    'hasta', p_hasta,
    'categoria', p_categoria,
    'cuentas', coalesce((
      with cuentas as (
        select distinct c.account_id from public.cuentas_para_buscar(p_jid, p_wa_id, p_phone, p_lid) c
      ),
      yo as (
        select y.person_id from public.personas_de_wa(p_jid, p_wa_id, p_phone, p_lid) y
      ),
      gastos as (
        select e.account_id, e.expense_date, e.created_at, e.merchant, e.total_cop, e.payer_person_id,
          coalesce(cat.name, 'Sin categoría') as categoria
        from public.expenses e
        join cuentas cu on cu.account_id = e.account_id
        left join public.categories cat on cat.id = e.category_id
        where e.expense_date between p_desde and p_hasta
          and (v_cat is null or public.normalize_merchant(cat.name) = v_cat)
      )
      select jsonb_agg(jsonb_build_object(
          'cuenta', a.name,
          'moneda', a.currency,
          'total', (select coalesce(sum(g.total_cop), 0) from gastos g where g.account_id = a.id),
          'n', (select count(*) from gastos g where g.account_id = a.id),
          'tu_pusiste', (select coalesce(sum(g.total_cop), 0) from gastos g join yo on yo.person_id = g.payer_person_id where g.account_id = a.id),
          'por_categoria', coalesce((
            select jsonb_agg(jsonb_build_object('categoria', x.categoria, 'total', x.total, 'n', x.n) order by x.total desc)
            from (select g.categoria, sum(g.total_cop) as total, count(*) as n from gastos g where g.account_id = a.id group by g.categoria) x
          ), '[]'::jsonb),
          'comercios', coalesce((
            select jsonb_agg(jsonb_build_object('comercio', x.merchant, 'total', x.total, 'n', x.n) order by x.total desc)
            from (
              select min(g.merchant) as merchant, sum(g.total_cop) as total, count(*) as n
              from gastos g where g.account_id = a.id
              group by public.normalize_merchant(g.merchant)
              order by sum(g.total_cop) desc limit 5
            ) x
          ), '[]'::jsonb),
          'gastos', case when v_cat is null then '[]'::jsonb else coalesce((
            select jsonb_agg(jsonb_build_object('fecha', x.expense_date, 'comercio', x.merchant, 'total', x.total_cop) order by x.expense_date desc, x.created_at desc)
            from (select * from gastos g where g.account_id = a.id order by g.expense_date desc, g.created_at desc limit 8) x
          ), '[]'::jsonb) end
        ) order by a.name)
      from public.accounts a
      join cuentas cu on cu.account_id = a.id
      where exists (select 1 from gastos g where g.account_id = a.id)
    ), '[]'::jsonb)
  );
end;
$$;

create or replace function public.connector_productos_mas_comprados(
  p_jid text,
  p_wa_id text,
  p_phone text,
  p_lid text,
  p_desde date default null,
  p_hasta date default null
)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  with cuentas as (
    select distinct c.account_id from public.cuentas_para_buscar(p_jid, p_wa_id, p_phone, p_lid) c
  ),
  items as (
    select e.account_id, e.id as expense_id, e.expense_date, i.name, coalesce(i.quantity, 1) as cantidad, i.total_cop,
      public.normalize_merchant(i.name) as clave
    from public.expense_items i
    join public.expenses e on e.id = i.expense_id
    join cuentas cu on cu.account_id = e.account_id
    where not coalesce(i.extra, false)
      and (p_desde is null or e.expense_date >= p_desde)
      and (p_hasta is null or e.expense_date <= p_hasta)
  ),
  productos as (
    select x.account_id, x.clave, min(x.name) as nombre, count(distinct x.expense_id) as veces,
      sum(x.cantidad) as cantidad, sum(coalesce(x.total_cop, 0)) as total, max(x.expense_date) as ultima
    from items x
    where length(x.clave) >= 3
    group by x.account_id, x.clave
  )
  select jsonb_build_object(
    'ok', true,
    'recibos_con_items', (select count(distinct expense_id) from items),
    'cuentas', coalesce((
      select jsonb_agg(jsonb_build_object(
          'cuenta', a.name,
          'moneda', a.currency,
          'productos', (
            select jsonb_agg(jsonb_build_object('producto', p.nombre, 'veces', p.veces, 'cantidad', p.cantidad, 'total', p.total, 'ultima', p.ultima)
                             order by p.veces desc, p.total desc)
            from (select * from productos p where p.account_id = a.id order by p.veces desc, p.total desc limit 8) p
          )
        ) order by a.name)
      from public.accounts a
      where exists (select 1 from productos p where p.account_id = a.id)
    ), '[]'::jsonb)
  )
$$;

revoke execute on function public.connector_gastos_del_periodo(text, text, text, text, date, date, text) from public, anon, authenticated;
revoke execute on function public.connector_productos_mas_comprados(text, text, text, text, date, date) from public, anon, authenticated;
grant execute on function public.connector_gastos_del_periodo(text, text, text, text, date, date, text) to service_role;
grant execute on function public.connector_productos_mas_comprados(text, text, text, text, date, date) to service_role;
