import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { IncomingMessage } from '../src/connector.js';
import { type Conversador, conversadorOllama, type Herramientas, montosVerificados, periodoDe, pideDetalle } from '../src/conversa.js';
import { Ingestor } from '../src/ingest.js';
import { clasificadorOllama, precargarOllama } from '../src/qwen.js';
import { RateLimiter } from '../src/replies.js';
import type { BusquedaGastos } from '../src/store.js';
import { contador, FakeConnector, FakeStore, GRUPO, grupo, silentLog } from './fakes.js';

// Mister Luks conversa con Qwen cuando las reglas no entienden (src/conversa.ts)

describe('los montos de la respuesta', () => {
  it('solo los que trajo una herramienta', () => {
    const datos = '{"suman":"$77.900","mas_recientes":["2026-11-07: Homecenter $32.900"]}';
    expect(montosVerificados('La última fue *$32.900* en Homecenter, en total $77.900 🐶', datos)).toBe(true);
    expect(montosVerificados('Llevas como $120.000 este mes', datos)).toBe(false);
    expect(montosVerificados('Hola, ¿en qué te ayudo con las cuentas?', '')).toBe(true);
    expect(montosVerificados('Gastaste $45.000', '')).toBe(false);
  });
});

/** Un Ollama de mentiras: responde lo que le diga cada prueba, en orden */
let server: Server;
let respuestas: object[];
let pedidos: { messages: { role: string; content: string }[]; tools?: unknown[]; keep_alive?: unknown; options?: Record<string, unknown> }[];
let rutas: string[];
let url: string;

beforeEach(async () => {
  respuestas = [];
  pedidos = [];
  rutas = [];
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => {
      body += c;
    });
    req.on('end', () => {
      rutas.push(req.url ?? '');
      pedidos.push(JSON.parse(body));
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ message: respuestas.shift() ?? { content: '' } }));
    });
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(() => new Promise<void>((ok) => server.close(() => ok())));

const BUSQUEDA: BusquedaGastos = {
  ok: true,
  seguros: {
    n: 1,
    total: 32_900,
    gastos: [{ fecha: '2026-11-07', comercio: 'Homecenter', total: 32_900, moneda: 'COP', categoria: 'Mascotas', cuenta: 'Casa', pago: 'Christian' }],
  },
  quizas: { n: 0, gastos: [] },
};

const herramientas = (buscadas: string[][]): Herramientas => ({
  buscarGastos: async (palabras) => {
    buscadas.push(palabras);
    return BUSQUEDA;
  },
  cuentas: async () => [],
  gastosDelPeriodo: async () => null,
  productos: async () => null,
  presupuesto: async () => null,
});

describe('conversar con herramientas', () => {
  it('Qwen pide buscar, recibe los datos y responde con ellos (con la firma)', async () => {
    respuestas = [
      { content: '', tool_calls: [{ function: { name: 'buscar_gastos', arguments: { palabras: ['comida', 'perro'] } } }] },
      { content: 'Tu última compra de comida para el perro fue el 7 nov en Homecenter: *$32.900* 🐶' },
    ];
    const buscadas: string[][] = [];
    const r = await conversadorOllama({ baseUrl: url, model: 'qwen2.5:7b', timeoutMs: 5000 }, silentLog)(
      'oye y lo del perro cuándo fue',
      'Christian',
      'es',
      herramientas(buscadas),
    );
    expect(buscadas).toEqual([['comida', 'perro']]);
    expect(r).toBe('Tu última compra de comida para el perro fue el 7 nov en Homecenter: *$32.900* 🐶\n\n📊 Más detalle en mrluks.com');
    // Lo que le llegó a Qwen la segunda vez: lo que trajo la herramienta, con el monto ya escrito
    expect(pedidos[1].messages.at(-1)).toMatchObject({ role: 'tool' });
    expect(pedidos[1].messages.at(-1)?.content).toContain('$32.900');
    expect(pedidos[0].tools).toHaveLength(5);
  });

  it('si inventa un monto, no se manda nada', async () => {
    respuestas = [{ content: 'Este mes llevas como $250.000 en comida 🍔' }];
    const r = await conversadorOllama({ baseUrl: url, model: 'qwen2.5:7b', timeoutMs: 5000 }, silentLog)(
      'cuánto llevo en comida',
      'Christian',
      'es',
      herramientas([]),
    );
    expect(r).toBeNull();
  });

  it('pide a Ollama que Qwen se quede cargado, con el mismo contexto que el worker', async () => {
    respuestas = [{ content: 'Hola 👋 ¿en qué te ayudo con las cuentas?' }];
    await conversadorOllama({ baseUrl: url, model: 'qwen2.5:7b', timeoutMs: 5000 }, silentLog)('hola', 'Christian', 'es', herramientas([]));
    expect(pedidos[0].keep_alive).toBe(-1);
    expect(pedidos[0].options).toMatchObject({ num_ctx: 4096 });
  });

  it('al arrancar, sube Qwen a memoria; si Ollama no está, solo lo deja en el registro', async () => {
    await precargarOllama({ baseUrl: url, model: 'qwen2.5:7b' }, silentLog);
    expect(rutas).toEqual(['/api/generate']);
    expect(pedidos[0]).toMatchObject({ model: 'qwen2.5:7b', keep_alive: -1, options: { num_ctx: 4096 } });
    await expect(precargarOllama({ baseUrl: 'http://127.0.0.1:9', model: 'qwen2.5:7b' }, silentLog, 2000)).resolves.toBeUndefined();
  });

  it('«cuéntame cómo…» no es pedir que lo vuelvan a anotar, aunque Qwen diga cuentame', async () => {
    const clasificar = clasificadorOllama({ baseUrl: url, model: 'qwen2.5:7b', timeoutMs: 5000 }, silentLog);
    respuestas = [{ content: '{"intencion":"cuentame"}' }, { content: '{"intencion":"cuentame"}' }];
    expect(await clasificar('cuéntame cómo anoto lo del mercado')).toBeNull();
    expect(await clasificar('vuelve a anotarme porfa')).toBe('cuentame');
    expect(pedidos[0]).toMatchObject({ keep_alive: -1, options: { num_ctx: 4096 } });
  });

  it('si Ollama no está, nada (sigue el «no te entendí»)', async () => {
    const r = await conversadorOllama({ baseUrl: 'http://127.0.0.1:9', model: 'qwen2.5:7b', timeoutMs: 2000 }, silentLog)(
      'hola',
      'Christian',
      'es',
      herramientas([]),
    );
    expect(r).toBeNull();
  });
});

describe('en el chat', () => {
  let store: FakeStore;
  let wa: FakeConnector;
  const PRIVADO = '573016667788@s.whatsapp.net';
  const m = (over: Partial<IncomingMessage> = {}): IncomingMessage => ({
    sessionId: 'contador',
    chatId: PRIVADO,
    chatKind: 'privado',
    chatName: null,
    messageId: `W${Math.random().toString(36).slice(2, 8)}`,
    sender: { id: '573016667788', phone: '573016667788', name: 'Christian' },
    sentAt: new Date('2026-12-09T15:00:00Z'),
    text: 'Hola',
    media: null,
    fromMe: false,
    ...over,
  });
  const ingestor = (conversar: Conversador | null) =>
    new Ingestor(
      store,
      { maxDownloadBytes: 1, maxChatBytes: 1, maxUploadBytes: 1, maxSide: 1600, jpegQuality: 80 },
      { guiaUrl: 'https://mrluks.com/guia', joins: new RateLimiter({ minIntervalMs: 0, maxPerHourPerGroup: 2, maxPerHourTotal: 4 }, () => 0), conversar },
      silentLog,
    );

  beforeEach(() => {
    store = new FakeStore();
    wa = new FakeConnector(contador);
  });

  it('por privado, lo que las reglas no entienden lo responde la conversación', async () => {
    const ing = ingestor(async (texto, nombre) => `Hola ${nombre}, sobre «${texto}»: con gusto te ayudo con las cuentas 🙌`);
    await ing.onMessage(contador, wa, m({ text: 'gracias' }));
    expect(await ing.onMessage(contador, wa, m({ text: '¿me explicas cómo funciona esto de dividir?' }))).toBe('conversa:privado');
    expect(store.outbox.at(-1)?.body).toBe('Hola Christian, sobre «¿me explicas cómo funciona esto de dividir?»: con gusto te ayudo con las cuentas 🙌');
  });

  it('«¿cuánto me gasté en ocio el mes pasado?» va a la conversación, no a «mis gastos» de este mes', async () => {
    const ing = ingestor(async () => 'En noviembre, en ocio: *$367.900* 🎬');
    await ing.onMessage(contador, wa, m({ text: 'gracias' }));
    expect(await ing.onMessage(contador, wa, m({ text: 'Y cuánto me gasté en ocio el mes pasado?' }))).toBe('conversa:privado');
    expect(store.outbox.at(-1)?.body).toBe('En noviembre, en ocio: *$367.900* 🎬');
  });

  it('si Qwen se demora, primero un «déjame revisar» y después la respuesta', async () => {
    const lento: Conversador = async () => {
      await new Promise((ok) => setTimeout(ok, 60));
      return 'En noviembre, en ocio: *$367.900* 🎬';
    };
    const ing = new Ingestor(
      store,
      { maxDownloadBytes: 1, maxChatBytes: 1, maxUploadBytes: 1, maxSide: 1600, jpegQuality: 80 },
      {
        guiaUrl: 'https://mrluks.com/guia',
        joins: new RateLimiter({ minIntervalMs: 0, maxPerHourPerGroup: 2, maxPerHourTotal: 4 }, () => 0),
        conversar: lento,
        pensandoMs: 10,
      },
      silentLog,
    );
    await ing.onMessage(contador, wa, m({ text: 'gracias' }));
    const antes = store.outbox.length;
    expect(await ing.onMessage(contador, wa, m({ text: '¿cuánto me gasté en ocio el mes pasado?' }))).toBe('conversa:privado');
    const nuevos = store.outbox.slice(antes).map((o) => o.body);
    expect(nuevos).toHaveLength(2);
    expect(nuevos[0]).toMatch(/revisar|momento|momentico/);
    expect(nuevos[1]).toBe('En noviembre, en ocio: *$367.900* 🎬');
  });

  it('si responde rápido, no hay «déjame revisar»', async () => {
    const ing = ingestor(async () => 'Listo 🙌');
    await ing.onMessage(contador, wa, m({ text: 'gracias' }));
    const antes = store.outbox.length;
    await ing.onMessage(contador, wa, m({ text: '¿cuánto me gasté en ocio el mes pasado?' }));
    expect(store.outbox.slice(antes).map((o) => o.body)).toEqual(['Listo 🙌']);
  });

  it('si la conversación no responde, el «no te entendí» de siempre', async () => {
    const ing = ingestor(async () => null);
    await ing.onMessage(contador, wa, m({ text: 'gracias' }));
    expect(await ing.onMessage(contador, wa, m({ text: '¿me explicas cómo funciona esto de dividir?' }))).toBe('suyo:no_entendi');
  });

  it('en el grupo, si lo mencionan y no se entiende, conversa ahí (a un «Luks…» suelto no: puede ser charla)', async () => {
    const ing = ingestor(async () => 'Claro, les ayudo con las cuentas del grupo 🙌');
    ing.setMisterLuks(['573337627471']);
    await ing.onGroupJoined(contador, wa, grupo());
    const enGrupo = (text: string, mentions?: string[]) => m({ chatId: GRUPO, chatKind: 'grupo', chatName: 'Paseo', text, mentions });
    expect(await ing.onMessage(contador, wa, enGrupo('@573337627471 explícanos cómo funciona esto porfa', ['573337627471']))).toBe('conversa:grupo');
    expect(store.outbox.at(-1)).toMatchObject({ chat_jid: GRUPO, body: 'Claro, les ayudo con las cuentas del grupo 🙌' });
    expect(await ing.onMessage(contador, wa, enGrupo('Luks es lo máximo jaja'))).not.toBe('conversa:grupo');
  });
});

describe('el mes y lo que va directo a la conversación', () => {
  const hoy = new Date('2026-12-10T03:00:00Z'); // 9 dic en Bogotá

  it('«pasado», «noviembre», «este», «2026-01», «año»', () => {
    expect(periodoDe('pasado', hoy)).toEqual(['2026-11-01', '2026-11-30']);
    expect(periodoDe('noviembre', hoy)).toEqual(['2026-11-01', '2026-11-30']);
    expect(periodoDe('este', hoy)).toEqual(['2026-12-01', '2026-12-09']);
    expect(periodoDe('2026-02', hoy)).toEqual(['2026-02-01', '2026-02-28']);
    expect(periodoDe('este año', hoy)).toEqual(['2026-01-01', '2026-12-09']);
    expect(periodoDe('cualquier cosa', hoy)).toBeNull();
  });

  it('un mes que no ha llegado es el del año pasado', () => {
    expect(periodoDe('marzo', new Date('2026-02-10T15:00:00Z'))).toEqual(['2025-03-01', '2025-03-31']);
  });

  it('lo que pide un mes, una categoría o los productos', () => {
    expect(pideDetalle('Y cuánto me gasté en ocio el mes pasado?')).toBe(true);
    expect(pideDetalle('Cuánto me gasté en ocio el mes de noviembre?')).toBe(true);
    expect(pideDetalle('Cual es el producto que más compro en casa')).toBe(true);
    expect(pideDetalle('¿en qué se nos fue la plata?')).toBe(true);
    expect(pideDetalle('cuánto debo')).toBe(false);
    expect(pideDetalle('mis gastos')).toBe(false);
    expect(pideDetalle('¿cuándo compré comida para el perro?')).toBe(false);
  });

  it('gastos_del_mes: el período lo pone el conector, no Qwen', async () => {
    respuestas = [
      { content: '', tool_calls: [{ function: { name: 'gastos_del_mes', arguments: { mes: 'pasado', categoria: 'Ocio' } } }] },
      { content: 'En noviembre en ocio se fueron *$367.900* en 12 gastos 🎬' },
    ];
    const pedidos: [string, string, string | null][] = [];
    const h: Herramientas = {
      ...herramientas([]),
      gastosDelPeriodo: async (desde, hasta, categoria) => {
        pedidos.push([desde, hasta, categoria]);
        return {
          ok: true,
          categoria,
          cuentas: [{ cuenta: 'Casa', moneda: 'COP', total: 367_900, n: 12, tu_pusiste: 143_700, por_categoria: [], comercios: [], gastos: [] }],
        };
      },
    };
    const r = await conversadorOllama({ baseUrl: url, model: 'qwen', timeoutMs: 5000, ahora: () => hoy }, silentLog)(
      '¿cuánto en ocio el mes pasado?',
      'Christian',
      'es',
      h,
    );
    expect(pedidos).toEqual([['2026-11-01', '2026-11-30', 'Ocio']]);
    expect(r).toContain('$367.900');
  });
});

describe('el presupuesto en la conversación', () => {
  it('«¿me alcanza hasta fin de mes?» va directo a la conversación', () => {
    expect(pideDetalle('¿me alcanza hasta fin de mes?')).toBe(true);
    expect(pideDetalle('cuánto me queda?')).toBe(true);
    expect(pideDetalle('¿cuándo me quedo sin plata?')).toBe(true);
  });

  it('Qwen lee el presupuesto y responde con sus montos y su fecha', async () => {
    respuestas = [
      { content: '', tool_calls: [{ function: { name: 'presupuesto', arguments: {} } }] },
      { content: 'En Casa te quedan *$100.000*; gastando $28.571 al día se acaba el 13 de mayo. Para llegar a fin de mes: máximo $4.761 al día ⚠️' },
    ];
    const h: Herramientas = {
      ...herramientas([]),
      presupuesto: async () => [
        {
          cuenta: 'Casa',
          moneda: 'COP',
          hoy: '2031-05-10',
          fin_de_mes: '2031-05-31',
          dias_que_faltan: 21,
          estado: 'no_alcanza',
          base: 'ingresos',
          entro: 500_000,
          salio: 400_000,
          presupuesto: null,
          queda: 100_000,
          ritmo: 28_571,
          se_acaba: '2031-05-13',
          maximo_por_dia: 4_761,
          ingresos: [{ fecha: '2031-05-01', monto: 500_000, descripcion: 'quincena' }],
        },
      ],
    };
    const r = await conversadorOllama({ baseUrl: url, model: 'qwen', timeoutMs: 5000 }, silentLog)('¿me alcanza?', 'Christian', 'es', h);
    expect(r).toContain('$4.761');
    const datos = pedidos[1].messages.at(-1)?.content ?? '';
    expect(datos).toContain('no alcanza hasta fin de mes');
    expect(datos).toContain('$100.000');
  });

  it('un monto que no está en el presupuesto no se manda', async () => {
    respuestas = [{ content: '', tool_calls: [{ function: { name: 'presupuesto', arguments: {} } }] }, { content: 'Te quedan como $2.000.000, tranqui 😎' }];
    const h: Herramientas = { ...herramientas([]), presupuesto: async () => [] };
    expect(await conversadorOllama({ baseUrl: url, model: 'qwen', timeoutMs: 5000 }, silentLog)('¿me alcanza?', 'Christian', 'es', h)).toBeNull();
  });
});
