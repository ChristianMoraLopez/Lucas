import type { PGlite, Transaction } from '@electric-sql/pglite';
import { beforeAll, describe, expect, it } from 'vitest';
import { as, CASA, createDb, one, P, U } from './harness';

// Presupuesto para la persona: lo que entra, lo que sale y cuándo se acaba la plata (00000000000830_como_va_la_plata.sql)

let db: PGlite;
beforeAll(async () => {
  db = await createDb();
});

// Un mes donde el seed no tiene nada: así las cuentas son exactas
const HOY = '2031-05-10';

interface Plata {
  estado: 'sin_datos' | 'sin_plata' | 'alcanza' | 'no_alcanza';
  base: 'ingresos' | 'presupuesto' | null;
  entro: number;
  salio: number;
  queda: number | null;
  ritmo: number;
  se_acaba: string | null;
  fin_de_mes: string;
  dias_que_faltan: number;
  maximo_por_dia: number | null;
  ingresos: { fecha: string; monto: number; descripcion: string | null }[];
}

async function gasto(tx: Transaction, fecha: string, total: number) {
  await tx.exec('reset role');
  await tx.query(
    `insert into public.expenses (account_id, merchant, expense_date, total_cop, status, source, payer_person_id)
     values ($1, 'Tienda', $2, $3, 'confirmed', 'web', $4)`,
    [CASA, fecha, total, P.casaValeria],
  );
}
async function ingreso(tx: Transaction, fecha: string, monto: number, descripcion: string | null = null) {
  await tx.exec('reset role');
  await tx.query('insert into public.incomes (account_id, amount_cop, income_date, description) values ($1, $2, $3, $4)', [CASA, monto, fecha, descripcion]);
}
async function plata(tx: Transaction, hoy = HOY) {
  await tx.exec('reset role');
  const { r } = await one<{ r: Plata }>(tx, 'select public.plata_de($1, $2) as r', [CASA, hoy]);
  return r;
}

describe('cómo va la plata', () => {
  it('sin ingresos ni presupuesto no inventa nada', async () => {
    await as(db, null, async (tx) => {
      await gasto(tx, '2031-05-02', 50_000);
      const r = await plata(tx);
      expect(r).toMatchObject({ estado: 'sin_datos', base: null, queda: null, se_acaba: null, salio: 50_000 });
    });
  });

  it('con lo que entró: lo que queda y el día en que se acaba al ritmo de los últimos días', async () => {
    await as(db, null, async (tx) => {
      await ingreso(tx, '2031-05-01', 1_000_000, 'quincena');
      // 14 días de 20.000 (desde el 27 de abril): ritmo 20.000 al día
      for (let d = 27; d <= 30; d++) await gasto(tx, `2031-04-${d}`, 20_000);
      for (let d = 1; d <= 10; d++) await gasto(tx, `2031-05-${String(d).padStart(2, '0')}`, 20_000);
      const r = await plata(tx);
      expect(r).toMatchObject({ base: 'ingresos', entro: 1_000_000, salio: 200_000, queda: 800_000, ritmo: 20_000 });
      // 800.000 / 20.000 = 40 días: pasa fin de mes
      expect(r).toMatchObject({ estado: 'alcanza', se_acaba: '2031-06-19', fin_de_mes: '2031-05-31', dias_que_faltan: 21 });
      expect(r.ingresos).toEqual([{ fecha: '2031-05-01', monto: 1_000_000, descripcion: 'quincena' }]);
    });
  });

  it('si no alcanza: el día en que se acaba y cuánto gastar al día para llegar a fin de mes', async () => {
    await as(db, null, async (tx) => {
      await ingreso(tx, '2031-05-01', 500_000);
      for (let d = 1; d <= 10; d++) await gasto(tx, `2031-05-${String(d).padStart(2, '0')}`, 40_000);
      const r = await plata(tx);
      // Entró 500.000, salieron 400.000: quedan 100.000. Ritmo: 400.000 en los últimos 14 días = 28.571 al día,
      // así que alcanza 3 días más (hasta el 13)
      expect(r).toMatchObject({ estado: 'no_alcanza', queda: 100_000, ritmo: 28_571, se_acaba: '2031-05-13' });
      // 100.000 para 21 días
      expect(r.maximo_por_dia).toBe(4_761);
    });
  });

  it('ya se gastó más de lo que entró', async () => {
    await as(db, null, async (tx) => {
      await ingreso(tx, '2031-05-01', 100_000);
      await gasto(tx, '2031-05-05', 150_000);
      const r = await plata(tx);
      expect(r).toMatchObject({ estado: 'sin_plata', queda: -50_000, se_acaba: HOY, maximo_por_dia: 0 });
    });
  });

  it('sin ingresos anotados, con el presupuesto del mes', async () => {
    await as(db, null, async (tx) => {
      await tx.exec('reset role');
      await tx.query("insert into public.budgets (account_id, period, amount_cop) values ($1, '2031-05-01', 600000)", [CASA]);
      await gasto(tx, '2031-05-03', 100_000);
      const r = await plata(tx);
      expect(r).toMatchObject({ base: 'presupuesto', queda: 500_000 });
    });
  });

  it('en la app solo la ve quien es de la cuenta', async () => {
    await as(db, U.valeria, async (tx) => {
      const { r } = await one<{ r: Plata | null }>(tx, 'select public.como_va_la_plata($1) as r', [CASA]);
      expect(r?.fin_de_mes).toBeTruthy();
    });
    await as(db, U.nuevo, async (tx) => {
      await expect(tx.query('select public.como_va_la_plata($1)', [CASA])).rejects.toThrow();
    });
  });

  it('por WhatsApp: las cuentas de la casa de quien pregunta', async () => {
    await as(db, null, async (tx) => {
      await tx.exec('set local role service_role');
      const { r } = await one<{ r: { cuenta: string; estado: string }[] }>(
        tx,
        "select public.connector_como_va_la_plata('573001112233@s.whatsapp.net', '573001112233', '573001112233', null) as r",
      );
      expect(r.map((c) => c.cuenta)).toContain('Casa');
      const { r: nadie } = await one<{ r: unknown[] }>(
        tx,
        "select public.connector_como_va_la_plata('573009999999@s.whatsapp.net', '573009999999', '573009999999', null) as r",
      );
      expect(nadie).toEqual([]);
    });
  });
});
