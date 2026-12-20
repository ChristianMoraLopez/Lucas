-- ============================================================================
-- Lucas · 00000000000840_lo_de_la_casa.sql
-- «Lo mío también en Casa» (la 800) solo llevaba la parte de quien lo eligió.
-- Pero si en el paseo también está alguien de la casa (Christian y Valdemor en
-- Cali-Pachangero, que en Casa son un solo hogar), a la casa le costó lo de
-- los dos: entra la suma de las partes de todos los que también son de la
-- casa. Allá alguien puede no tener usuario (solo su WhatsApp): se reconoce
-- por su usuario o por un número de WhatsApp en común.
--
--   · Lo paga, en la casa, quien lo pagó en el paseo si es de la casa (a ese
--     le costó); si no (lo pagó alguien de afuera), quien lo eligió.
--   · Con una sola persona de la casa, como antes: «Tu parte en «…»».
-- ============================================================================

-- La persona de otra cuenta que es la misma que esta (por su usuario o su WhatsApp)
create or replace function public.misma_persona_en(p_person_id uuid, p_account_id uuid)
returns uuid
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(
    (select am2.person_id
     from public.people p
     join public.account_members am2 on am2.account_id = p_account_id
       and am2.user_id = coalesce(p.claimed_by, (select am.user_id from public.account_members am where am.person_id = p.id limit 1))
     where p.id = p_person_id and am2.person_id is not null
     limit 1),
    (select w2.person_id
     from public.person_whatsapp_ids w1
     join public.person_whatsapp_ids w2 on w2.wa_id = w1.wa_id
     join public.people p2 on p2.id = w2.person_id and p2.account_id = p_account_id
     where w1.person_id = p_person_id
     order by w2.person_id
     limit 1)
  )
$$;

create or replace function public.reflejar_gasto(p_expense_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  e public.expenses%rowtype;
  r public.cuentas_reflejo%rowtype;
  m public.expenses%rowtype;
  v_cuenta text;
  v_yo uuid;
  v_parte bigint;
  v_de_la_casa int;
  v_yo_alla uuid;
  v_paga_alla uuid;
  v_gente uuid[];
  v_nuevo uuid;
begin
  select * into e from public.expenses where id = p_expense_id;
  if e.id is null or e.reflejo_de is not null then
    return;
  end if;
  select a.name into v_cuenta from public.accounts a where a.id = e.account_id;
  for r in select * from public.cuentas_reflejo x where x.account_id = e.account_id loop
    select am.person_id into v_yo from public.account_members am where am.account_id = e.account_id and am.user_id = r.user_id;
    select am.person_id into v_yo_alla
    from public.account_members am join public.accounts d on d.id = am.account_id
    where am.account_id = r.destino_account_id and am.user_id = r.user_id and d.status = 'active';
    -- Las partes de quien lo eligió y de todos los que también son de la casa
    select coalesce(sum(s.amount_cop), 0), count(distinct s.person_id) into v_parte, v_de_la_casa
    from public.expense_splits s
    where s.expense_id = e.id
      and (s.person_id = v_yo or public.misma_persona_en(s.person_id, r.destino_account_id) is not null);
    select * into m from public.expenses x where x.reflejo_de = e.id and x.account_id = r.destino_account_id;

    if e.status <> 'confirmed' or v_parte <= 0 or v_yo is null or v_yo_alla is null then
      -- Ya no toca: se quita si allá nadie lo ha revisado
      if m.id is not null and m.status = 'pending_review' then
        delete from public.expenses where id = m.id;
      end if;
      continue;
    end if;
    if m.id is not null and m.status <> 'pending_review' then
      continue; -- ya lo revisaron allá
    end if;
    -- Lo paga en la casa quien lo pagó, si es de la casa; si no, quien lo eligió
    v_paga_alla := coalesce(public.misma_persona_en(e.payer_person_id, r.destino_account_id), v_yo_alla);

    begin
    if m.id is null then
      insert into public.expenses (account_id, merchant, merchant_normalized, description, expense_date, total_cop, status,
                                   source, payer_person_id, category_id, created_by, reflejo_de, split_method)
      values (r.destino_account_id, e.merchant, e.merchant_normalized,
              case when v_de_la_casa > 1 then 'Lo de la casa en «' else 'Tu parte en «' end || v_cuenta || '»',
              e.expense_date, v_parte, 'pending_review', 'web', v_paga_alla,
              (select c2.id from public.categories c1 join public.categories c2 on c2.account_id = r.destino_account_id and c2.name = c1.name
               where c1.id = e.category_id),
              r.user_id, e.id, 'equal')
      returning id into v_nuevo;
    else
      update public.expenses
      set merchant = e.merchant, merchant_normalized = e.merchant_normalized, expense_date = e.expense_date, total_cop = v_parte,
          payer_person_id = v_paga_alla,
          description = case when v_de_la_casa > 1 then 'Lo de la casa en «' else 'Tu parte en «' end || v_cuenta || '»',
          updated_at = now()
      where id = m.id;
      v_nuevo := m.id;
    end if;
    -- Como cualquier gasto de esa cuenta: entre todos, por partes iguales (se cambia al revisarlo)
    select array_agg(p.id order by p.created_at, p.id) into v_gente from public.people p where p.account_id = r.destino_account_id;
    perform public.replace_equal_split(v_nuevo, v_gente);
    exception when others then
      raise warning 'No se pudo reflejar el gasto % en la cuenta %: %', e.id, r.destino_account_id, sqlerrm;
    end;
  end loop;
end;
$$;

revoke execute on function public.misma_persona_en(uuid, uuid) from public, anon, authenticated;
revoke execute on function public.reflejar_gasto(uuid) from public, anon, authenticated;
