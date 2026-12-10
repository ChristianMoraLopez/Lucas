import { describe, expect, it } from 'vitest';
import { elMes, type GastoDelMes, mesAnterior } from './mes-de-gastos';

const g = (fecha: string, total: number, categoria: string | null, comercio: string): GastoDelMes => ({ fecha, total, categoria, comercio });

const GASTOS = [
  g('2026-11-02', 100_000, 'mercado', 'Carulla'),
  g('2026-11-08', 50_000, 'ocio', 'Multiplex'),
  g('2026-11-20', 300_000, 'mercado', 'Carulla'),
  g('2026-12-01', 80_000, 'mercado', 'Carulla'),
  g('2026-12-03', 40_000, 'ocio', 'Cine Colombia'),
  g('2026-12-07', 60_000, 'mercado', 'D1'),
  g('2026-12-20', 999_000, 'mercado', 'Del futuro'),
];

describe('cómo va el mes', () => {
  it('el mes en curso contra el anterior a la misma fecha', () => {
    const m = elMes(GASTOS, '2026-12', '2026-12-09');
    expect(m.total).toBe(180_000); // lo del 20 todavía no cuenta
    expect(m.n).toBe(3);
    expect(m.anterior).toEqual({ mes: '2026-11', total: 450_000, alMismoDia: 150_000 });
    expect(m.cambio).toBeCloseTo(0.2);
    expect(m.porDia).toBe(20_000);
    expect(m.proyeccion).toBe(620_000);
  });

  it('las categorías, con lo de la misma fecha del mes anterior', () => {
    const m = elMes(GASTOS, '2026-12', '2026-12-09');
    expect(m.categorias).toEqual([
      { categoria: 'mercado', total: 140_000, anterior: 100_000 },
      { categoria: 'ocio', total: 40_000, anterior: 50_000 },
    ]);
  });

  it('dónde se fue más, juntando el mismo comercio', () => {
    expect(elMes(GASTOS, '2026-11', '2026-12-09').dondeMas).toEqual([
      { comercio: 'Carulla', total: 400_000, n: 2 },
      { comercio: 'Multiplex', total: 50_000, n: 1 },
    ]);
  });

  it('un mes que ya terminó se compara entero y no se proyecta', () => {
    const m = elMes(GASTOS, '2026-11', '2026-12-09');
    expect(m.anterior.alMismoDia).toBeNull();
    expect(m.cambio).toBeNull(); // octubre no tiene nada
    expect(m.proyeccion).toBeNull();
    expect(m.dias).toBe(30);
  });

  it('enero viene después de diciembre', () => {
    expect(mesAnterior('2027-01')).toBe('2026-12');
  });
});
