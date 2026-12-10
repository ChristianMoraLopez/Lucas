import type { PGlite, Transaction } from '@electric-sql/pglite';
import { beforeAll, describe, expect, it } from 'vitest';
import { as, CASA, createDb, one, P } from './harness';

// «¿Cuánto me gasté en ocio el mes pasado?», «¿qué producto compro más?» (00000000000820_gastos_del_mes.sql)

let db: PGlite;
beforeAll(async () => {
  db = await createDb();
});

const VALERIA_WA = '573001112233';
const PRIVADO = `${VALERIA_WA}@s.whatsapp.net`;

async function gasto(tx: Transaction, comercio: string, fecha: string, total: number, categoria: string, items: [string, number][] = []) {
  const { id } = await one<{ id: string }>(
    tx,
    `insert into public.expenses (account_id, merchant, expense_date, total_cop, status, source, payer_person_id, category_id)
     values ($1, $2, $3, $4, 'confirmed', 'web', $5, (select id from public.categories where account_id = $1 and name = $6))
     returning id`,
    [CASA, comercio, fecha, total, P.casaValeria, categoria],
  );
  for (const [nombre, valor] of items) {
    await tx.query('insert into public.expense_items (expense_id, name, quantity, total_cop) values ($1, $2, 1, $3)', [id, nombre, valor]);
  }
}

async function datos(tx: Transaction) {
  await tx.exec('reset role');
  await tx.query(
    `insert into public.categories (account_id, name, letter, tone, is_default)
     select $1, x, left(x, 1), 'naranja', true from unnest(array['Ocio', 'Mercado']) x
     where not exists (select 1 from public.categories where account_id = $1 and name = x)`,
    [CASA],
  );
  await gasto(tx, 'Multiplex', '2026-11-24', 102_000, 'Ocio');
  await gasto(tx, 'TuBoleta', '2026-11-10', 22_000, 'Ocio');
  await gasto(tx, 'Carulla', '2026-11-30', 84_160, 'Mercado', [
    ['Leche Alquería', 4_500],
    ['Pan tajado', 6_900],
  ]);
  await gasto(tx, 'D1', '2026-12-07', 21_000, 'Mercado', [['Leche Alquería', 4_400]]);
  await gasto(tx, 'Cine Colombia', '2026-12-05', 30_000, 'Ocio');
}

async function llamar<T>(tx: Transaction, sql: string, args: unknown[]) {
  await tx.exec('set local role service_role');
  const { r } = await one<{ r: T }>(tx, sql, args);
  await tx.exec('reset role');
  return r;
}

type Periodo = {
  ok: boolean;
  cuentas: {
    cuenta: string;
    total: number;
    n: number;
    tu_pusiste: number;
    por_categoria: { categoria: string; total: number }[];
    gastos: { comercio: string }[];
  }[];
};

describe('gastos del período', () => {
  it('ocio en noviembre: solo ese mes y esa categoría, con sus gastos', async () => {
    await as(db, null, async (tx) => {
      await datos(tx);
      const r = await llamar<Periodo>(tx, 'select public.connector_gastos_del_periodo($1, $2, $2, null, $3, $4, $5) as r', [
        PRIVADO,
        VALERIA_WA,
        '2026-11-01',
        '2026-11-30',
        'ocio',
      ]);
      expect(r.ok).toBe(true);
      const casa = r.cuentas.find((c) => c.total === 124_000);
      expect(casa).toMatchObject({ n: 2, tu_pusiste: 124_000 });
      expect(casa?.gastos.map((g) => g.comercio)).toEqual(['Multiplex', 'TuBoleta']);
    });
  });

  it('todo noviembre: por categoría, la más grande primero', async () => {
    await as(db, null, async (tx) => {
      await datos(tx);
      const r = await llamar<Periodo>(tx, 'select public.connector_gastos_del_periodo($1, $2, $2, null, $3, $4) as r', [
        PRIVADO,
        VALERIA_WA,
        '2026-11-01',
        '2026-11-30',
      ]);
      const casa = r.cuentas.find((c) => c.por_categoria.some((x) => x.categoria === 'Ocio'));
      expect(casa?.por_categoria).toContainEqual({ categoria: 'Ocio', total: 124_000, n: 2 });
      expect(casa?.por_categoria).toContainEqual(expect.objectContaining({ categoria: 'Mercado' }));
      const totales = casa?.por_categoria.map((x) => x.total) ?? [];
      expect(totales).toEqual([...totales].sort((a, b) => b - a));
      expect(casa?.gastos).toEqual([]);
    });
  });

  it('a alguien que no está en ninguna cuenta no le muestra nada', async () => {
    await as(db, null, async (tx) => {
      await datos(tx);
      const r = await llamar<Periodo>(tx, 'select public.connector_gastos_del_periodo($1, $2, $2, null, $3, $4) as r', [
        '573009999999@s.whatsapp.net',
        '573009999999',
        '2026-11-01',
        '2026-11-30',
      ]);
      expect(r).toMatchObject({ ok: true, cuentas: [] });
    });
  });
});

describe('productos más comprados', () => {
  it('por las veces que se compró', async () => {
    await as(db, null, async (tx) => {
      await datos(tx);
      const r = await llamar<{ cuentas: { productos: { producto: string; veces: number; total: number }[] }[] }>(
        tx,
        'select public.connector_productos_mas_comprados($1, $2, $2, null) as r',
        [PRIVADO, VALERIA_WA],
      );
      const productos = r.cuentas.flatMap((c) => c.productos);
      expect(productos[0]).toMatchObject({ producto: 'Leche Alquería', veces: 2, total: 8_900 });
    });
  });
});
