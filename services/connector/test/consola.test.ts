import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { Writable } from 'node:stream';
import { inspect } from 'node:util';
import pino from 'pino';
import { describe, expect, it } from 'vitest';
import { aTexto, redirigirConsola } from '../src/consola.js';

/** Un pino como el del connector, pero que escribe en memoria */
function logEnMemoria(level = 'debug') {
  const lineas: string[] = [];
  const destino = new Writable({
    write(chunk, _enc, cb) {
      lineas.push(String(chunk));
      cb();
    },
  });
  const log = pino({ level, base: { svc: 'connector' }, formatters: { level: (label) => ({ level: label }) } }, destino);
  return { log, lineas, json: () => lineas.map((l) => JSON.parse(l) as Record<string, unknown>) };
}

/** Una consola que anota lo que le llega, para ver que nada pasa de largo */
function consolaFalsa() {
  const impreso: unknown[][] = [];
  const anotar = (...args: unknown[]) => void impreso.push(args);
  const metodos = ['log', 'info', 'debug', 'trace', 'dir', 'dirxml', 'table', 'warn', 'error', 'assert'];
  return { consola: Object.fromEntries(metodos.map((m) => [m, anotar])) as unknown as Console, impreso };
}

// Llaves de mentira, fáciles de buscar en el texto
const privKey = Buffer.alloc(32, 0xab);
const rootKey = Buffer.alloc(32, 0xcd);
const chainKey = Buffer.alloc(32, 0xef);
const rastros = (b: Buffer) => [b.toString('hex'), b.toString('base64'), inspect(b).slice(8, 30), String([...b.subarray(0, 8)])];
const LLAVES = [privKey, rootKey, chainKey].flatMap(rastros);

function sinLlaves(texto: string) {
  for (const r of LLAVES) expect(texto).not.toContain(r);
  for (const campo of ['privKey', 'rootKey', 'chainKey', 'ephemeralKeyPair']) expect(texto).not.toContain(campo);
}

describe('console.* de las dependencias', () => {
  it('cambia cada objeto por su tipo y deja el texto', () => {
    class SessionEntry {
      currentRatchet = { ephemeralKeyPair: { privKey }, rootKey };
    }
    expect(aTexto(new SessionEntry())).toBe('[SessionEntry]');
    expect(aTexto(privKey)).toBe('[Buffer]');
    expect(aTexto({ privKey })).toBe('[Object]');
    expect(aTexto(Object.create(null))).toBe('[Object]');
    expect(aTexto([privKey])).toBe('[Array]');
    expect(aTexto(() => 1)).toBe('[Function]');
    expect(aTexto(3)).toBe('3');
    expect(aTexto(undefined)).toBe('undefined');
    // Del error, mensaje y pila; no la llave que trae colgada
    const err = Object.assign(new Error('Untrusted identity key'), { identityKey: privKey });
    expect(aTexto(err)).toContain('Error: Untrusted identity key');
    sinLlaves(aTexto(err));
  });

  it('va a pino en JSON, con su nivel, y no a la consola de verdad', () => {
    const { log, json } = logEnMemoria();
    const { consola, impreso } = consolaFalsa();
    const restaurar = redirigirConsola(log, consola);

    consola.info('Closing session:', { currentRatchet: { ephemeralKeyPair: { privKey }, rootKey } });
    consola.warn('Session already closed', { rootKey });
    consola.error('Session error:Error: Bad MAC', 'Error: Bad MAC\n    at verifyMAC');
    consola.log('%s de %d', 'uno', 2);
    consola.assert(false, 'no cuadra', { chainKey });
    consola.assert(true, 'esto no sale');

    expect(impreso).toEqual([]);
    expect(json().map((l) => [l.level, l.lib, l.svc, l.msg])).toEqual([
      ['debug', 'console', 'connector', 'Closing session: [Object]'],
      ['warn', 'console', 'connector', 'Session already closed [Object]'],
      ['error', 'console', 'connector', 'Session error:Error: Bad MAC Error: Bad MAC\n    at verifyMAC'],
      ['debug', 'console', 'connector', 'uno de 2'],
      ['warn', 'console', 'connector', 'Assertion failed no cuadra [Object]'],
    ]);

    // Se puede dejar como estaba
    restaurar();
    consola.info('ya no pasa por pino');
    expect(impreso).toEqual([['ya no pasa por pino']]);
  });

  it('con LOG_LEVEL=info, lo que libsignal dice con console.info no sale', () => {
    const { log, json } = logEnMemoria('info');
    const { consola } = consolaFalsa();
    redirigirConsola(log, consola);
    consola.info('Opening session:', {});
    consola.log('Removing old closed session:', {});
    consola.warn('Decrypted message with closed session.');
    expect(json().map((l) => l.msg)).toEqual(['Decrypted message with closed session.']);
  });

  it('la sesión que libsignal imprime al cerrarla o abrirla no llega con sus llaves', () => {
    // El libsignal que trae Baileys, el mismo que corre en el servidor
    const desdeBaileys = createRequire(realpathSync(new URL('../node_modules/baileys/package.json', import.meta.url)));
    const { SessionRecord } = desdeBaileys('libsignal') as {
      SessionRecord: {
        new (): { setSession(s: unknown): void; closeSession(s: unknown): void; openSession(s: unknown): void };
        createEntry(): { addChain(k: Buffer, v: unknown): void } & Record<string, unknown>;
      };
    };
    const sesion = SessionRecord.createEntry();
    Object.assign(sesion, {
      registrationId: 1234,
      currentRatchet: {
        ephemeralKeyPair: { pubKey: Buffer.alloc(33, 5), privKey },
        lastRemoteEphemeralKey: Buffer.alloc(33, 6),
        previousCounter: 0,
        rootKey,
      },
      indexInfo: { baseKey: Buffer.alloc(33, 7), baseKeyType: 1, closed: -1, used: Date.now(), created: Date.now(), remoteIdentityKey: Buffer.alloc(33, 8) },
    });
    sesion.addChain(Buffer.alloc(33, 9), { chainKey: { counter: 0, key: chainKey }, chainType: 1, messageKeys: {} });
    const registro = new SessionRecord();
    registro.setSession(sesion);

    // Sin el arreglo, Node imprime las llaves: la prueba las sabría ver
    const crudo = inspect(sesion, { depth: 10 });
    expect(crudo).toContain('privKey');
    expect(crudo).toContain(inspect(privKey).slice(8, 30));

    const { log, lineas, json } = logEnMemoria();
    const restaurar = redirigirConsola(log);
    try {
      registro.closeSession(sesion); // console.info('Closing session:', sesion)
      registro.closeSession(sesion); // console.warn('Session already closed', sesion)
      registro.openSession(sesion); // console.info('Opening session:', sesion)
    } finally {
      restaurar();
    }

    expect(json().map((l) => [l.level, l.msg])).toEqual([
      ['debug', 'Closing session: [SessionEntry]'],
      ['warn', 'Session already closed [SessionEntry]'],
      ['debug', 'Opening session: [SessionEntry]'],
    ]);
    sinLlaves(lineas.join(''));
  });
});
