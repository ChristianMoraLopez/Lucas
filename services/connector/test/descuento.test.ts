import { describe, expect, it } from 'vitest';
import { descuentoDe, type GastoDeAlguien } from '../src/cobros.js';

// Lo que le baja a lo que debe, gasto por gasto (JuanCho en Cali-Pachangero)

const gasto = (merchant: string, payer: string, shares: [string, number][]): GastoDeAlguien =>
  ({
    merchant,
    payer_person_id: payer,
    payer_name: payer,
    split_method: 'equal',
    items: null,
    shares: shares.map(([person_id, amount_cop]) => ({ person_id, amount_cop })),
  }) as unknown as GastoDeAlguien;

describe('el descuento en el cobro', () => {
  it('dice qué pagó por los demás', () => {
    const gastos = [
      gasto('Regalo Para Gio', 'vale', [
        ['juan', 70_000],
        ['vale', 70_000],
      ]),
      gasto('Almuerzo', 'juan', [['vale', 17_000]]),
    ];
    expect(descuentoDe(gastos, 'juan', 17_000, 'COP', 'es')).toEqual([
      '➖ *Te descuenta $17.000* de lo que tú pagaste por los demás:',
      '• *Almuerzo*: $17.000',
    ]);
  });

  it('si además ya pagó algo, lo dice aparte', () => {
    const gastos = [gasto('Almuerzo', 'juan', [['vale', 17_000]])];
    expect(descuentoDe(gastos, 'juan', 27_000, 'COP', 'es').at(-1)).toBe('• Lo que ya pagaste: $10.000');
  });

  it('sin nada pagado por otros, es lo que ya pagó; sin descuento, nada', () => {
    expect(descuentoDe([], 'juan', 5_000, 'COP', 'es')).toEqual(['➖ $5.000 que ya pagaste']);
    expect(descuentoDe([], 'juan', 0, 'COP', 'es')).toEqual([]);
  });
});
