/**
 * «¿Cómo va el mes?» en Gastos de la casa: lo de este mes contra el anterior
 * (a la misma fecha si el mes no ha terminado), a dónde va a llegar, qué
 * categorías subieron o bajaron y dónde se fue más plata.
 */

export interface GastoDelMes {
  fecha: string; // YYYY-MM-DD
  total: number;
  categoria: string | null; // category_id
  comercio: string;
}

export interface CategoriaDelMes {
  categoria: string; // category_id o 'sin'
  total: number;
  anterior: number;
}

export interface ComercioDelMes {
  comercio: string;
  total: number;
  n: number;
}

export interface ElMes {
  mes: string; // YYYY-MM
  total: number;
  n: number;
  /** El mes anterior: hasta el mismo día si este no ha terminado */
  anterior: { mes: string; total: number; alMismoDia: number | null };
  /** (total − anterior) / anterior, o null si el anterior fue 0 */
  cambio: number | null;
  /** Días que van (o todos, si ya terminó) */
  dias: number;
  diasDelMes: number;
  porDia: number;
  /** Si sigue al mismo ritmo (solo el mes en curso, desde el día 5) */
  proyeccion: number | null;
  categorias: CategoriaDelMes[];
  dondeMas: ComercioDelMes[];
}

export function mesAnterior(mes: string) {
  const [y, m] = mes.split('-').map(Number);
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
}

export function diasDe(mes: string) {
  const [y, m] = mes.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

const clave = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

/** `hoy` en Bogotá (YYYY-MM-DD) */
export function elMes(gastos: GastoDelMes[], mes: string, hoy: string): ElMes {
  const antes = mesAnterior(mes);
  const enCurso = hoy.slice(0, 7) === mes;
  const diasDelMes = diasDe(mes);
  const dias = enCurso ? Number(hoy.slice(8, 10)) : diasDelMes;
  // El mes anterior hasta el mismo día (si este va por el 9, el otro hasta el 9; si tenía menos días, todo)
  const tope = Math.min(dias, diasDe(antes));

  const delMes = gastos.filter((g) => g.fecha.startsWith(mes) && (!enCurso || g.fecha <= hoy));
  const delAnterior = gastos.filter((g) => g.fecha.startsWith(antes));
  const anteriorAlDia = delAnterior.filter((g) => Number(g.fecha.slice(8, 10)) <= tope);
  const suma = (xs: GastoDelMes[]) => xs.reduce((s, g) => s + g.total, 0);

  const total = suma(delMes);
  const anteriorTotal = suma(delAnterior);
  const comparable = enCurso ? suma(anteriorAlDia) : anteriorTotal;
  const base = enCurso ? anteriorAlDia : delAnterior;

  const cats = new Map<string, CategoriaDelMes>();
  for (const g of delMes) {
    const k = g.categoria ?? 'sin';
    const c = cats.get(k) ?? { categoria: k, total: 0, anterior: 0 };
    cats.set(k, { ...c, total: c.total + g.total });
  }
  for (const g of base) {
    const k = g.categoria ?? 'sin';
    const c = cats.get(k) ?? { categoria: k, total: 0, anterior: 0 };
    cats.set(k, { ...c, anterior: c.anterior + g.total });
  }

  const comercios = new Map<string, ComercioDelMes>();
  for (const g of delMes) {
    const k = clave(g.comercio) || g.comercio;
    const c = comercios.get(k) ?? { comercio: g.comercio, total: 0, n: 0 };
    comercios.set(k, { ...c, total: c.total + g.total, n: c.n + 1 });
  }

  const porDia = dias ? Math.round(total / dias) : 0;
  return {
    mes,
    total,
    n: delMes.length,
    anterior: { mes: antes, total: anteriorTotal, alMismoDia: enCurso ? comparable : null },
    cambio: comparable > 0 ? (total - comparable) / comparable : null,
    dias,
    diasDelMes,
    porDia,
    proyeccion: enCurso && dias >= 5 && dias < diasDelMes ? porDia * diasDelMes : null,
    categorias: [...cats.values()].filter((c) => c.total > 0 || c.anterior > 0).sort((a, b) => b.total - a.total || b.anterior - a.anterior),
    dondeMas: [...comercios.values()].sort((a, b) => b.total - a.total).slice(0, 5),
  };
}
