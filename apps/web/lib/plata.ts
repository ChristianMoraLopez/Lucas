/** Lo que devuelve como_va_la_plata (migración 830): cuánto queda del mes y si alcanza */
export interface Plata {
  hoy: string;
  mes: string;
  fin_de_mes: string;
  dias_que_faltan: number;
  /** sin_datos: no hay ingresos ni presupuesto del mes; sin_plata: salió más de lo que entró */
  estado: 'sin_datos' | 'sin_plata' | 'alcanza' | 'no_alcanza';
  base: 'ingresos' | 'presupuesto' | null;
  entro: number;
  salio: number;
  presupuesto: number | null;
  queda: number | null;
  /** Lo que vienen gastando al día (los últimos 14 días) */
  ritmo: number;
  se_acaba: string | null;
  /** Lo que pueden gastar al día para llegar a fin de mes */
  maximo_por_dia: number | null;
  ingresos: { fecha: string; monto: number; descripcion: string | null }[];
}
