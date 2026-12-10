'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { useT } from '@/components/idioma';
import { BillCard, BudgetBar, Sticker } from '@/components/lucas-ui';
import { MonedaProvider } from '@/components/moneda';
import { monthName } from '@/lib/dates';
import { humanError } from '@/lib/errors';
import { LOCALE } from '@/lib/i18n';
import { deCampo, dinero, type Moneda } from '@/lib/moneda';
import type { Plata } from '@/lib/plata';
import { createClient } from '@/utils/supabase/client';
import { type Entrada, Entradas } from './entradas';

/*
 * Presupuesto, para la persona: anota lo que entra (aquí o por WhatsApp:
 * «entraron 2 millones») y Luks le dice cuánto le queda del mes y si le
 * alcanza hasta fin de mes. Las cuentas las hace la base (como_va_la_plata,
 * migración 830): lo mismo que responde Mister Luks.
 */

interface Props {
  accountId: string;
  month: string;
  spent: number;
  budget: number | null;
  categories: { id: string; name: string; total: number; budget: number | null }[];
  puedeEditar: boolean;
  moneda: Moneda;
  plata: Plata;
  /** Lo que entró este mes (migración 810) */
  entradas: Entrada[];
  usuario: string;
  today: string;
}

export function PresupuestoScreen(props: Props) {
  return (
    <MonedaProvider moneda={props.moneda}>
      <Pantalla {...props} />
    </MonedaProvider>
  );
}

function Pantalla(p: Props) {
  const t = useT();
  const fmt = (n: number) => dinero(n, p.moneda, t.idioma);
  const x = p.plata;
  const fecha = (iso: string) => new Date(`${iso}T12:00:00`).toLocaleDateString(LOCALE[t.idioma], { weekday: 'long', day: 'numeric', month: 'long' });
  const antesDelFin = x.se_acaba ? Math.round((new Date(`${x.fin_de_mes}T12:00:00`).getTime() - new Date(`${x.se_acaba}T12:00:00`).getTime()) / 86_400_000) : 0;

  return (
    <div className="hd pr">
      <div className="hd-main">
        <header className="pr-head">
          <h1 className="lu-display">{t('Presupuesto')}</h1>
          <span className="lu-small lu-muted">{t('Lo que entra, lo que sale y si les alcanza el mes')}</span>
        </header>

        <BillCard label={x.queda !== null ? t('Les queda este mes') : t('Salió este mes')} amount={x.queda ?? x.salio} moneda={p.moneda} roll>
          <span>{t('Entró {entro} y salió {salio}', { entro: fmt(x.entro), salio: fmt(x.salio) })}</span>
          {x.ritmo > 0 && <span>{t('Vienen gastando {monto} al día', { monto: fmt(x.ritmo) })}</span>}
        </BillCard>

        <section className="pr-card pr-result" aria-labelledby="pr-res" aria-live="polite">
          {x.estado === 'alcanza' ? (
            <Sticker tone="confirmado" className="pr-sticker" rotate={5}>
              {t('Alcanza')}
            </Sticker>
          ) : x.estado === 'no_alcanza' || x.estado === 'sin_plata' ? (
            <Sticker tone="alerta" className="pr-sticker" rotate={5} />
          ) : null}
          <h2 className="lu-title" id="pr-res">
            {t('¿Les alcanza el mes?')}
          </h2>
          {x.estado === 'sin_datos' ? (
            <p className="lu-small" style={{ margin: 0 }}>
              {t(
                'Anoten lo que entra este mes (el sueldo, la quincena, una prima) y Luks les dice hasta cuándo les alcanza. También por WhatsApp: «entraron 2 millones».',
              )}
            </p>
          ) : x.estado === 'sin_plata' ? (
            <div className="pr-alerta">
              <strong className="lu-title">{t('Ya salió más de lo que entró')}</strong>
              <span className="lu-small">{t('Van {monto} por encima este mes.', { monto: fmt(-(x.queda ?? 0)) })}</span>
            </div>
          ) : x.estado === 'no_alcanza' && x.se_acaba ? (
            <div className="pr-alerta">
              <strong className="lu-title">{t('Se acabaría el {fecha}', { fecha: fecha(x.se_acaba) })}</strong>
              <span className="lu-small">{t('Gastando {monto} al día, {n} días antes de fin de mes.', { monto: fmt(x.ritmo), n: antesDelFin })}</span>
              {x.maximo_por_dia !== null && (
                <span className="lu-small">
                  <b>{t('Para llegar a fin de mes: máximo {monto} al día.', { monto: fmt(x.maximo_por_dia) })}</b>
                </span>
              )}
            </div>
          ) : (
            <div className="pr-alerta is-bien">
              <strong className="lu-title">{t('Les alcanza hasta fin de mes')}</strong>
              {x.se_acaba && x.ritmo > 0 && (
                <span className="lu-small">
                  {t('Gastando {monto} al día, la plata da hasta el {fecha}.', { monto: fmt(x.ritmo), fecha: fecha(x.se_acaba) })}
                </span>
              )}
              {x.maximo_por_dia !== null && (
                <span className="lu-small">{t('Pueden gastar hasta {monto} al día y llegan.', { monto: fmt(x.maximo_por_dia) })}</span>
              )}
            </div>
          )}
          {x.base === 'presupuesto' && (
            <p className="lu-small lu-muted" style={{ margin: 0 }}>
              {t('Como no han anotado lo que entra, Luks usa el presupuesto del mes.')}
            </p>
          )}
          {x.estado !== 'sin_datos' && (
            <p className="lu-small lu-muted" style={{ margin: 0 }}>
              {t('Lo que queda es lo que entró menos lo que salió este mes; el gasto al día es el promedio de los últimos 14 días.')}
            </p>
          )}
        </section>
      </div>

      <aside className="hd-aside">
        <Entradas accountId={p.accountId} today={p.today} entradas={p.entradas} usuario={p.usuario} administra={p.puedeEditar} moneda={p.moneda} />
        <PresupuestoMes {...p} />
      </aside>
    </div>
  );
}

/** El presupuesto total del mes: verlo y, si administra, ponerlo o cambiarlo */
function PresupuestoMes({ accountId, month, spent, budget, categories, puedeEditar, moneda }: Props) {
  const t = useT();
  const router = useRouter();
  const [editando, setEditando] = useState(false);
  const [monto, setMonto] = useState(budget ?? 0);
  const [error, setError] = useState<string | null>(null);
  const [guardando, setGuardando] = useState(false);
  const mes = monthName(month, t.idioma);

  async function guardar() {
    if (monto <= 0) return;
    setGuardando(true);
    setError(null);
    const supabase = createClient();
    const { data: existe, error: e1 } = await supabase
      .from('budgets')
      .select('id')
      .eq('account_id', accountId)
      .is('category_id', null)
      .eq('period', month)
      .maybeSingle();
    const { error: e2 } = e1
      ? { error: e1 }
      : existe
        ? await supabase.from('budgets').update({ amount_cop: monto, updated_at: new Date().toISOString() }).eq('id', existe.id)
        : await supabase.from('budgets').insert({ account_id: accountId, period: month, amount_cop: monto });
    setGuardando(false);
    if (e2) return setError(humanError(e2, t.idioma));
    setEditando(false);
    router.refresh();
  }

  return (
    <section className="pr-card" aria-labelledby="pr-mes">
      <div className="hd-sec">
        <h2 className="lu-title" id="pr-mes">
          {t('Presupuesto de {mes}', { mes: t.idioma === 'en' ? mes : mes.toLowerCase() })}
        </h2>
        {puedeEditar && !editando && (
          <button type="button" className="lu-btn lu-btn--ghost lu-btn--sm" onClick={() => setEditando(true)}>
            {budget ? t('Cambiar') : t('Ponerlo')}
          </button>
        )}
      </div>
      {editando ? (
        <div className="pr-edit">
          <div className="lu-field lu-field--num">
            <label className="lu-label" htmlFor="pr-presupuesto">
              {t('¿Cuánto quieren gastar este mes?')}
            </label>
            <input id="pr-presupuesto" inputMode="numeric" value={dinero(monto, moneda, t.idioma)} onChange={(e) => setMonto(deCampo(e.target.value))} />
          </div>
          <div className="pr-edit__acciones">
            <button type="button" className="lu-btn lu-btn--primary lu-btn--sm" disabled={guardando || monto <= 0} onClick={guardar}>
              {t('Guardar')}
            </button>
            <button type="button" className="lu-btn lu-btn--ghost lu-btn--sm" onClick={() => setEditando(false)}>
              {t('Cancelar')}
            </button>
          </div>
          {error && (
            <p className="lu-small pr-error" role="alert">
              {error}
            </p>
          )}
        </div>
      ) : budget ? (
        <div className="hd-blist">
          <BudgetBar name={t('Total del mes')} spent={spent} budget={budget} category={false} />
          {categories.map((c) => (
            <BudgetBar key={c.id} name={c.name} spent={c.total} budget={c.budget as number} />
          ))}
        </div>
      ) : (
        <p className="lu-small lu-muted" style={{ margin: 0 }}>
          {puedeEditar
            ? t('Pongan cuánto quieren gastar este mes y Luks calcula hasta cuándo les alcanza.')
            : t('Quien administra la cuenta todavía no ha puesto el presupuesto del mes.')}
        </p>
      )}
    </section>
  );
}
