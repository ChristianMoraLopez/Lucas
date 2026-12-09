import type { Logger } from './log.js';
import { INTENCIONES, type Intencion } from './text.js';

/* Qwen (el mismo Ollama del worker) solo clasifica las preguntas que las
   reglas fijas no entendieron: dice cuál de las intenciones es, nunca da
   números (esos salen de la base). Si no responde a tiempo, no hay respuesta. */

/** Clasifica lo que le dicen a Mister Luks (sin su nombre ni la mención) */
export type Clasificador = (texto: string) => Promise<Intencion | null>;

/* Qwen se queda cargado para siempre (cargar el 7B en el servidor de 2 núcleos
   toma ~100 s) y con el mismo contexto que pide el worker (OLLAMA_NUM_CTX):
   si un pedido llega con otro tamaño de contexto, Ollama vuelve a cargar el modelo. */
export const OLLAMA_SIEMPRE_CARGADO = { keep_alive: -1 } as const;
export const OLLAMA_SIEMPRE_CARGADO_OPCIONES = { num_ctx: 4096 } as const;

/** Sube Qwen a memoria al arrancar: si no, la primera pregunta después de actualizar el servidor
    espera ~100 s a que cargue y se pasa del límite. Si falla, Qwen carga con la primera pregunta. */
export async function precargarOllama(o: { baseUrl: string; model: string }, log: Logger, timeoutMs = 300_000) {
  try {
    const r = await fetch(`${o.baseUrl}/api/generate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
      body: JSON.stringify({ model: o.model, ...OLLAMA_SIEMPRE_CARGADO, options: { ...OLLAMA_SIEMPRE_CARGADO_OPCIONES } }),
    });
    if (!r.ok) throw new Error(`Ollama respondió ${r.status}`);
    log.info({ model: o.model }, 'Qwen cargado en memoria');
  } catch (e) {
    log.warn({ err: (e as Error).message }, 'No se pudo cargar Qwen al arrancar');
  }
}

export interface OllamaOptions {
  baseUrl: string;
  model: string;
  timeoutMs: number;
}

const INSTRUCCIONES = `Clasificas mensajes que la gente le escribe a Mister Luks, el que lleva las cuentas de un grupo de WhatsApp. Responde solo la intención:
- total: cuánto han gastado en total
- deudas: quién le debe a quién, cómo van las cuentas del grupo
- mi_saldo: cuánto debe o le deben a quien escribe
- mis_gastos: qué ha pagado quien escribe
- ya_pague: avisa que ya le pagó, transfirió o consignó a alguien lo que le debía de las cuentas (aunque lo diga con cariño o emojis: «ya pagué mi amor ❤️», «ahí te mandé lo tuyo»)
- privado: quiere que le respondan por privado
- aqui: quiere que le respondan en el grupo
- no_me_cuentes: no quiere que le anoten más lo que mande
- cuentame: quiere que le vuelvan a anotar lo que mande
- ninguna: cualquier otra cosa (un saludo, una broma, un gasto)
Los mensajes pueden estar en español o en inglés.`;

export function clasificadorOllama(o: OllamaOptions, log: Logger): Clasificador {
  return async (texto) => {
    const t = texto.trim().slice(0, 300);
    if (!t) return null;
    try {
      const r = await fetch(`${o.baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        signal: AbortSignal.timeout(o.timeoutMs),
        body: JSON.stringify({
          model: o.model,
          stream: false,
          ...OLLAMA_SIEMPRE_CARGADO,
          format: { type: 'object', properties: { intencion: { type: 'string', enum: [...INTENCIONES, 'ninguna'] } }, required: ['intencion'] },
          options: { ...OLLAMA_SIEMPRE_CARGADO_OPCIONES, temperature: 0, num_predict: 24 },
          messages: [
            { role: 'system', content: INSTRUCCIONES },
            { role: 'user', content: t },
          ],
        }),
      });
      if (!r.ok) throw new Error(`Ollama respondió ${r.status}`);
      const body = (await r.json()) as { message?: { content?: string } };
      const v = (JSON.parse(body.message?.content ?? '{}') as { intencion?: string }).intencion;
      return INTENCIONES.find((i) => i === v) ?? null;
    } catch (e) {
      log.warn({ err: (e as Error).message }, 'Qwen no clasificó la pregunta');
      return null;
    }
  };
}
