import { format } from 'node:util';
import type { Logger } from './log.js';

/*
 * Lo que las dependencias escriben con console.* pasa por pino, y sin objetos.
 *
 * libsignal (Baileys cifra con él) hace console.info('Closing session:', sesion)
 * al cerrar, abrir o descartar una sesión de Signal, y Node imprime la sesión
 * entera: privKey, rootKey, las chainKey… las llaves privadas en claro, en
 * `docker compose logs`. Aquí cada objeto se cambia por su tipo
 * («[SessionEntry]») y de los errores queda solo el mensaje y dónde pasó.
 *
 * console.log/info/debug van a debug (con LOG_LEVEL=info no salen); warn y
 * error se quedan en su nivel. Todo con `lib: 'console'`, en JSON como el resto.
 */

type Nivel = 'debug' | 'warn' | 'error';

const METODOS = {
  log: 'debug',
  info: 'debug',
  debug: 'debug',
  trace: 'debug',
  dir: 'debug',
  dirxml: 'debug',
  table: 'debug',
  warn: 'warn',
  error: 'error',
} as const satisfies Record<string, Nivel>;

/** Hasta aquí llega un mensaje (una pila de error cabe de sobra) */
const MAX_LARGO = 4000;

/** Un argumento de console.* como texto, sin el contenido de ningún objeto */
export function aTexto(v: unknown): string {
  if (typeof v === 'string') return v;
  if (typeof v === 'function') return '[Function]';
  if (typeof v !== 'object' || v === null) return String(v);
  // Del error, el mensaje y la pila; no sus otras propiedades (UntrustedIdentityKeyError trae la llave)
  if (v instanceof Error) return v.stack ?? `${v.name}: ${v.message}`;
  let tipo: unknown;
  try {
    tipo = (v as { constructor?: { name?: unknown } }).constructor?.name;
  } catch {
    // un Proxy u objeto raro: queda «Object»
  }
  return `[${typeof tipo === 'string' && tipo ? tipo : 'Object'}]`;
}

/** Lo que imprimiría console.*(…args), con los objetos cambiados por su tipo */
export function textoDeConsola(args: unknown[]): string {
  const texto = format(...args.map(aTexto));
  return texto.length > MAX_LARGO ? `${texto.slice(0, MAX_LARGO)}…` : texto;
}

/**
 * Cambia los console.* de este proceso (o los de `consola`) para que escriban
 * en `log`. Devuelve con qué dejarlos como estaban.
 */
export function redirigirConsola(log: Logger, consola: Console = console): () => void {
  const salida = log.child({ lib: 'console' });
  const mutable = consola as unknown as Record<string, unknown>;
  const antes = new Map<string, unknown>();
  let escribiendo = false;
  const escribir = (nivel: Nivel, args: unknown[]) => {
    // Si escribir el log usara console.*, no se entra en un ciclo
    if (escribiendo) return;
    escribiendo = true;
    try {
      const texto = textoDeConsola(args);
      if (texto) salida[nivel](texto);
    } finally {
      escribiendo = false;
    }
  };

  for (const [metodo, nivel] of Object.entries(METODOS)) {
    antes.set(metodo, mutable[metodo]);
    mutable[metodo] = (...args: unknown[]) => escribir(nivel, args);
  }
  antes.set('assert', mutable.assert);
  mutable.assert = (condicion?: unknown, ...args: unknown[]) => {
    if (!condicion) escribir('warn', ['Assertion failed', ...args]);
  };

  return () => {
    for (const [metodo, f] of antes) mutable[metodo] = f;
  };
}
