import { notFound } from 'next/navigation';
import { esMoneda } from '@/lib/moneda';
import type { Plata } from '@/lib/plata';
import type { Dashboard } from '@/lib/types';
import { requireUser } from '@/utils/supabase/server';
import type { Entrada } from './entradas';
import { PresupuestoScreen } from './presupuesto-screen';

export default async function PresupuestosPage({ params }: PageProps<'/c/[accountId]/presupuestos'>) {
  const { accountId } = await params;
  const { supabase, userId } = await requireUser(`/c/${accountId}/presupuestos`);

  const [{ data, error }, { data: me }, { data: cuenta }, { data: plata, error: errorPlata }] = await Promise.all([
    supabase.rpc('account_dashboard', { p_account_id: accountId, p_month: null }),
    supabase.from('account_members').select('role').eq('account_id', accountId).eq('user_id', userId).maybeSingle(),
    supabase.from('accounts').select('currency').eq('id', accountId).maybeSingle(),
    // Cuánto queda y si alcanza (migración 830): lo mismo que responde Mister Luks
    supabase.rpc('como_va_la_plata', { p_account_id: accountId }),
  ]);
  if (error) throw error;
  if (!data) notFound();
  if (errorPlata) throw errorPlata;
  const d = data as Dashboard;

  // Lo que entró este mes (migración 810)
  const { data: ingresos, error: errorIngresos } = await supabase
    .from('incomes')
    .select('id, amount_cop, income_date, description, source, created_by, person:people(display_name)')
    .eq('account_id', accountId)
    .gte('income_date', d.month)
    .order('income_date', { ascending: false })
    .order('created_at', { ascending: false });
  if (errorIngresos) throw errorIngresos;
  const entradas: Entrada[] = (ingresos ?? []).map(({ person, ...e }) => ({
    ...e,
    amount_cop: Number(e.amount_cop),
    source: e.source as Entrada['source'],
    person: (Array.isArray(person) ? person[0] : person)?.display_name ?? null,
  }));

  return (
    <PresupuestoScreen
      accountId={accountId}
      today={d.today}
      month={d.month}
      spent={d.total}
      budget={d.budget}
      categories={d.categories.filter((c) => c.budget)}
      puedeEditar={me?.role === 'owner' || me?.role === 'admin'}
      plata={plata as Plata}
      entradas={entradas}
      usuario={userId}
      moneda={esMoneda(cuenta?.currency) ? cuenta.currency : 'COP'}
    />
  );
}
