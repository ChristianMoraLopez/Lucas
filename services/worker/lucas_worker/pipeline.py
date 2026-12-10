"""De mensaje a gasto: el trabajo `process_message` de principio a fin.

contexto (cuenta, personas, categorías, memoria)
→ evidencia de Storage → huella de la foto → ¿duplicada?
→ extracción en cascada → ¿CUFE repetido?
→ ¿otra moneda? (un recibo de viaje: se lee en la suya)
→ Ollama (JSON validado) → validación y confianza por campo
→ a la moneda de la cuenta, con la tasa del día del recibo
→ pagador y división según el mensaje
→ categoría: memoria → Laya → palabras clave
→ worker_save_expense (vuelve a revisar duplicados con candado por cuenta)
"""

from __future__ import annotations

import logging
import re
from dataclasses import dataclass, field
from datetime import UTC, date, datetime, timedelta, timezone
from typing import Any

from rapidfuzz import fuzz

from . import __version__
from .cambio import Cambio, CambioNoDisponible, convertir
from .classify.categories import fallback_description
from .classify.classifier import Category, CategoryClassifier
from .classify.memory import MemoryEntry, match_memory
from .classify.question import ClassifyInput
from .config import Settings
from .errors import LlmUnavailable, PermanentError
from .extract.cascade import Extraction, Extractor
from .extract.envios import envio_a_persona, montos_del_comprobante, parece_comprobante
from .extract.moneda import detectar_moneda
from .extract.numbers import fijar_moneda, normalize_merchant
from .extract.tarjeta import compra_con_tarjeta
from .llm.ollama import LlmError, ReceiptLlm
from .llm.schema import ReceiptExtraction
from .luks import es_imagen_de_luks, es_mensaje_de_luks
from .observability import stage
from .payer import Person, resolve_payer, resolve_split
from .supabase import Database, SupabaseError
from .validate import AccountWindow, Draft, reconcile
from .validate import _bonito as bonito

log = logging.getLogger(__name__)

BOGOTA = timezone(timedelta(hours=-5), "America/Bogota")  # sin horario de verano desde 1993


@dataclass
class Job:
    id: str
    attempts: int = 1
    max_attempts: int = 5
    payload: dict[str, Any] = field(default_factory=dict)
    type: str = "process_message"

    @property
    def message_id(self) -> str | None:
        return self.payload.get("message_id")

    @property
    def last_attempt(self) -> bool:
        return self.attempts >= self.max_attempts

    @classmethod
    def from_row(cls, row: dict[str, Any]) -> Job:
        return cls(
            id=row["id"],
            attempts=int(row.get("attempts") or 1),
            max_attempts=int(row.get("max_attempts") or 5),
            payload=row.get("payload") or {},
            type=row.get("type") or "process_message",
        )


def _mismo_comercio(leido: str | None, del_banco: str) -> bool:
    """«Uber» y «Uber Rides» sí; «Comercio Carulla Galerias», «Comprobante de» u «Otro», no."""
    a, b = normalize_merchant(leido) or "", normalize_merchant(del_banco) or ""
    if not a or not b or re.match(r"(?:comercio|comprobante|otro|gasto sin nombre)\b", a):
        return False
    return fuzz.partial_ratio(a, b) >= 85


def _dia_bogota(ts: str | None, fallback: date) -> date:
    if not ts:
        return fallback
    try:
        dt = datetime.fromisoformat(ts.replace("Z", "+00:00"))
    except ValueError:
        return fallback
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=UTC)
    return dt.astimezone(BOGOTA).date()


class MessageProcessor:
    def __init__(
        self,
        db: Database,
        extractor: Extractor,
        classifier: CategoryClassifier,
        settings: Settings,
        llm: ReceiptLlm | None = None,
        cambio: Cambio | None = None,
    ):
        self.db = db
        self.extractor = extractor
        self.classifier = classifier
        self.settings = settings
        self.llm = llm
        self.cambio = cambio

    # -- duplicados ------------------------------------------------------------

    def _productos_conocidos(self, account_id: str) -> dict[str, tuple[str, int]]:
        """Lo que la cuenta ya confirmó de cada producto (migración 780): {normalizado: (categoría, veces)}"""
        try:
            filas = self.db.rpc("worker_product_memory", {"p_account_id": account_id}) or []
        except Exception as e:  # sin la 780 en la base se clasifica como antes
            log.warning("Sin memoria de productos: %s", type(e).__name__)
            return {}
        return {f["normalized"]: (f["category_id"], int(f.get("hits") or 0)) for f in filas if f.get("category_id")}

    def _duplicado(self, account_id: str, cufe: str | None, image_hash: str | None) -> str | None:
        return self.db.rpc(
            "worker_find_duplicate",
            {
                "p_account_id": account_id,
                "p_cufe": cufe,
                "p_image_hash": image_hash,
                "p_max_distance": self.settings.dedup_hash_max_distance,
            },
        )

    def _pago(self, job: Job, monto: int, para: list[str]) -> str | None:
        """Si el envío fue a alguien de la cuenta: qué pasó (pagada, abono…); si no, None (es un gasto)."""
        try:
            r = self.db.rpc(
                "worker_pago_con_comprobante", {"p_message_id": job.message_id, "p_monto": monto, "p_para": para}
            )
        except SupabaseError as e:
            # Sin la migración 510 todavía: sigue como un gasto (si Supabase no responde, se reintenta)
            if e.retryable:
                raise
            log.warning("No se pudo ver si el comprobante es un pago: %s", e)
            return None
        return str(r.get("tipo")) if r and r.get("handled") else None

    def _marcar(self, message_id: str, status: str, duplicate_of: str | None = None, text: str | None = None) -> None:
        self.db.rpc(
            "worker_mark_message",
            {"p_message_id": message_id, "p_status": status, "p_duplicate_of": duplicate_of, "p_extracted_text": text},
        )

    # -- LLM -------------------------------------------------------------------

    def _llm(
        self, ex: Extraction, today: date, people: list[Person], job: Job, currency: str
    ) -> ReceiptExtraction | None:
        if self.llm is None:
            return None
        try:
            with stage("llm"):
                return self.llm.extract(
                    kind={"photo": "receipt photo (OCR)", "pdf": "PDF invoice", "text": "WhatsApp message"}[ex.kind],
                    today=today,
                    document_text=ex.text if ex.kind != "text" else None,
                    message_text=ex.text if ex.kind == "text" else ex.caption,
                    qr=ex.qr,
                    total_candidates=ex.hints.total_candidates,
                    message_amount=ex.hints.amount if ex.kind == "text" else ex.caption_hints.amount,
                    people=[p.display_name for p in people],
                    currency=currency,
                )
        except LlmUnavailable:
            if not job.last_attempt:
                raise  # se reintenta más tarde, con backoff
            log.warning(
                "Ollama sigue sin responder: último intento, se guarda solo con reglas", extra={"job_id": job.id}
            )
            return None
        except LlmError as e:
            log.warning("El LLM no dio un JSON válido; se sigue con reglas: %s", e, extra={"job_id": job.id})
            return None

    # -- otra moneda -------------------------------------------------------------

    def _convertir(self, draft: Draft, moneda: str, cuenta: str, today: date, job: Job) -> dict[str, Any]:
        """
        Los montos del recibo (en `moneda`) a la moneda de la cuenta, con la tasa
        del día del recibo: total, subtotal, impuestos, propina e ítems (así se
        divide por consumo en la moneda de la cuenta). Devuelve lo que se guarda
        del recibo original.
        """
        original = draft.total_cop or None
        info: dict[str, Any] = {"original_currency": moneda, "original_total": original}
        tasa = None
        if self.cambio is not None:
            try:
                with stage("cambio"):
                    tasa = self.cambio.tasa(moneda, cuenta, draft.expense_date, today)
            except CambioNoDisponible:
                if not job.last_attempt:
                    raise  # se reintenta más tarde, con backoff
                log.warning("Sin tasa de %s a %s en el último intento: queda por revisar", moneda, cuenta)
        if tasa is None:
            # Sin tasa no hay total: queda por revisar con el monto del recibo (la app lo convierte)
            draft.total_cop = 0
            draft.subtotal_cop = draft.tax_cop = draft.tip_cop = None
            for i in draft.items:
                i.unit_price_cop = i.total_cop = None
            draft.confidence["total"] = 0.0
            draft.notes.append(f"Sin tasa de {moneda} a {cuenta}: revisa el total")
            return info

        def a_la_cuenta(v: int | None) -> int | None:
            return convertir(v, moneda, cuenta, tasa.valor) if v else v

        cuadraban = bool(draft.items) and sum(i.total_cop or 0 for i in draft.items) == draft.total_cop
        draft.total_cop = a_la_cuenta(draft.total_cop) or 0
        draft.subtotal_cop = a_la_cuenta(draft.subtotal_cop)
        draft.tax_cop = a_la_cuenta(draft.tax_cop)
        draft.tip_cop = a_la_cuenta(draft.tip_cop)
        for i in draft.items:
            i.unit_price_cop = a_la_cuenta(i.unit_price_cop)
            i.total_cop = a_la_cuenta(i.total_cop)
        # Si los ítems daban justo el total, lo siguen dando (lo que se pierde al redondear va al más caro)
        if cuadraban and (diferencia := draft.total_cop - sum(i.total_cop or 0 for i in draft.items)):
            mayor = max(draft.items, key=lambda i: i.total_cop or 0)
            mayor.total_cop = (mayor.total_cop or 0) + diferencia
        info.update(fx_rate=format(tasa.valor, "f"), fx_date=tasa.dia.isoformat(), fx_source=tasa.fuente)
        return info

    # -- el trabajo ------------------------------------------------------------

    def process(self, job: Job) -> str:
        if not job.message_id:
            raise PermanentError("El trabajo no trae message_id")
        ctx = self.db.rpc("worker_message_context", {"p_message_id": job.message_id})
        if not ctx:
            raise PermanentError("El mensaje ya no existe")
        msg = ctx["message"]
        if msg["status"] in ("done", "not_expense", "duplicate"):
            return "ya estaba procesado"

        account_id: str = msg["account_id"]
        today = date.fromisoformat(ctx["today"])
        received = _dia_bogota(msg.get("received_at"), today)
        people = [Person(p["id"], p["display_name"]) for p in ctx.get("people") or []]
        categories = [Category(c["id"], c["name"], c.get("description")) for c in ctx.get("categories") or []]
        memory = [
            MemoryEntry(m["id"], m["merchant_text"], m["normalized"], m["category_id"], int(m.get("hits") or 0))
            for m in ctx.get("memory") or []
        ]
        acc = ctx.get("account") or {}
        # Pesos enteros o, en dólares y bolivianos, centavos (para todo lo que se lea de aquí en adelante)
        fijar_moneda(acc.get("currency"))
        window = AccountWindow(
            type=acc.get("type") or "hogar",
            starts_on=date.fromisoformat(acc["starts_on"]) if acc.get("starts_on") else None,
            ends_on=date.fromisoformat(acc["ends_on"]) if acc.get("ends_on") else None,
        )
        kind = msg["kind"]
        caption = msg.get("text_body") if kind != "text" else None

        # Las cuentas o un cobro que mandaron desde Luks, o una respuesta de Luks: no es un gasto
        if es_mensaje_de_luks(msg.get("text_body")):
            self._marcar(job.message_id, "not_expense")
            return "lo hizo Luks: no es un gasto"

        # 1. Evidencia y extracción
        if kind == "photo":
            with stage("descarga"):
                data = self.db.download(self.settings.evidence_bucket, msg["media_path"])
            with stage("huella"):
                img, image_hash = self.extractor.load_photo(data)
            # La huella sola no dice que sea la misma foto: los comprobantes de un
            # mismo banco (Nu, Nequi…) son la misma pantalla con otros números.
            # Se lee y, al guardar, worker_find_duplicate compara huella, total,
            # día y los códigos del comprobante.
            with stage("ocr"):
                ex = self.extractor.photo(img, image_hash, caption, today)
        elif kind == "pdf":
            with stage("descarga"):
                data = self.db.download(self.settings.evidence_bucket, msg["media_path"])
            with stage("pdf"):
                ex = self.extractor.pdf(data, caption, today)
        elif kind == "text":
            ex = self.extractor.text(msg.get("text_body"), today)
        else:
            raise PermanentError(f"Tipo de mensaje desconocido: {kind}")

        # La imagen de las cuentas de Luks (o un pantallazo de Liquidar)
        if kind != "text" and es_imagen_de_luks(ex.text):
            self._marcar(job.message_id, "not_expense", text=ex.stored_text)
            return "lo hizo Luks: no es un gasto"

        # El pantallazo de una transferencia a alguien de la cuenta («ya pagué mi amor ❤️»):
        # es un pago entre ellos, no un gasto (migración 510)
        envio = envio_a_persona(ex.text) if kind != "text" else None
        if envio and (pago := self._pago(job, envio.monto, envio.para)):
            self._marcar(job.message_id, "not_expense", text=ex.stored_text)
            return f"pago entre ellos ({pago})"
        # Tiene cara de comprobante pero no se supo leer del todo (otro banco): sin el nombre,
        # la base lo marca pagado solo si es justo lo que quien lo mandó le debía a alguien (la 590)
        parece_pago = kind != "text" and (envio is not None or parece_comprobante(ex.text))
        if parece_pago and envio is None:
            for monto in montos_del_comprobante(ex.text):
                if pago := self._pago(job, monto, []):
                    self._marcar(job.message_id, "not_expense", text=ex.stored_text)
                    return f"pago entre ellos ({pago})"

        if ex.cufe and (dup := self._duplicado(account_id, ex.cufe, None)):
            self._marcar(job.message_id, "duplicate", dup, ex.stored_text)
            return f"duplicado (CUFE) de {dup}"

        # 2. ¿Otra moneda? Un recibo de Chile en una cuenta en pesos colombianos se
        # lee en pesos chilenos (las pistas otra vez, sin OCR) y se convierte al final
        cuenta = (acc.get("currency") or "COP").upper()
        deteccion = detectar_moneda(
            documento=ex.text if kind != "text" else None,
            mensaje=ex.text if kind == "text" else caption,
            cuenta=cuenta,
            qr_dian=ex.qr is not None,
            # Sin pistas en una foto o un PDF: la moneda de los recibos de estos días del viaje
            viaje=acc.get("moneda_del_viaje"),
        )
        moneda = deteccion.moneda if deteccion else cuenta
        if moneda != cuenta:
            fijar_moneda(moneda)
            self.extractor.releer(ex, today)

        # 3. LLM y validación
        try:
            llm = self._llm(ex, today, people, job, moneda)
            draft = reconcile(
                ex, llm, today=today, received=received, account=window, explicit=msg.get("source") == "web"
            )
        finally:
            fijar_moneda(cuenta)
        if draft.not_expense:
            self._marcar(job.message_id, "not_expense", text=ex.stored_text)
            return "no es un gasto"
        if parece_pago:
            # Un comprobante que no se pudo emparejar: quizá es un pago entre ellos. Nunca se
            # confirma solo; en un paseo liquidado se pregunta «¿pago o gasto?» (la 590)
            draft.notes.append("Parece un comprobante de transferencia: si es un pago entre ustedes, no es un gasto")
            if not draft.merchant or draft.merchant.lower().startswith("comprobante"):
                draft.merchant = "Comprobante de transferencia"
        # Una compra con la tarjeta (Nu): el comercio es el que dice el banco, sin «Comercio», y
        # ni el NIT (es el de Nu) ni las líneas del comprobante son del gasto
        tarjeta = compra_con_tarjeta(ex.text) if kind != "text" and not parece_pago else None
        if tarjeta:
            # Si Qwen dio un nombre más limpio del mismo comercio («Uber» por «Uber Rides»), se queda
            if not _mismo_comercio(draft.merchant, tarjeta.comercio):
                draft.merchant = bonito(tarjeta.comercio)
                draft.sources["merchant"] = "comprobante"
            draft.confidence["merchant"] = max(draft.confidence.get("merchant", 0), 0.9)
            if tarjeta.valor and draft.total_cop != tarjeta.valor:
                draft.total_cop = tarjeta.valor
                draft.confidence["total"] = 0.95
                draft.sources["total"] = "comprobante"
            draft.nit = None
            draft.productos = []
            draft.items = []
        conversion = self._convertir(draft, moneda, cuenta, today, job) if moneda != cuenta else {}

        # 4. Pagador y división
        texto_persona = ex.text if kind == "text" else caption
        payer = resolve_payer(texto_persona, people, ctx.get("sender_person_id"), llm.payer_name if llm else None)
        split = resolve_split(texto_persona, people)

        # 5. Categoría
        with stage("clasificacion"):
            decision = self.classifier.classify(
                ClassifyInput(
                    merchant=draft.merchant,
                    description_en=draft.description_en,
                    message_text=msg.get("text_body"),
                    items=draft.productos or [i.name for i in draft.items],
                    document_text=ex.text if kind != "text" and not tarjeta else None,
                ),
                categories,
                memory,
                keyword_text=draft.merchant if tarjeta else ex.text[:600],
                productos=self._productos_conocidos(account_id) if draft.productos else None,
                del_banco=tarjeta.categoria if tarjeta else None,
                comercio_primero=tarjeta is not None,
            )
        if decision.source == "memory" and (m := match_memory(draft.merchant, memory)) and m.exact:
            draft.confidence["merchant"] = max(draft.confidence["merchant"], 0.95)  # un comercio conocido

        confianza = {**draft.confidence, "category": round(decision.confidence, 2), "payer": round(payer.confidence, 2)}
        minima = min(confianza.values())
        confirmar = (
            not parece_pago
            and decision.source == "memory"
            and minima >= self.settings.auto_confirm_min
            and payer.person_id is not None
            and draft.total_cop > 0
        )

        items = [
            {"name": i.name, "quantity": i.quantity or 1, "unit_price_cop": i.unit_price_cop, "total_cop": i.total_cop}
            for i in draft.items
        ]
        snapshot = {
            # Lo que la bandeja compara contra lo corregido (review-screen.tsx)
            "merchant": draft.merchant,
            "expense_date": draft.expense_date.isoformat(),
            "total_cop": draft.total_cop,
            "category_id": decision.category_id,
            "payer_person_id": payer.person_id,
            # Cómo se leyó (para depurar y para mejorar el modelo)
            "description_en": draft.description_en,
            "method": ex.method,
            "steps": ex.steps,
            "ocr_quality": ex.quality if kind == "photo" or ex.method == "pdf_ocr" else None,
            "sources": {**draft.sources, "category": decision.source, "payer": payer.source},
            "category_model": decision.model,
            "category_probabilities": decision.probabilities or None,
            "memory_score": decision.memory_score,
            # Todo lo que se leyó que compró (para buscar y para aprender la categoría de cada producto, la 780)
            "productos": draft.productos or None,
            "subtotal_cop": draft.subtotal_cop,
            "tax_cop": draft.tax_cop,
            "tip_cop": draft.tip_cop,
            "nit": draft.nit,
            "qr": {
                "number": ex.qr.number,
                "total": ex.qr.total,
                "issued_on": ex.qr.issued_on.isoformat() if ex.qr.issued_on else None,
            }
            if ex.qr
            else None,
            "llm_model": getattr(self.llm, "model", None) if llm else None,
            # Un recibo en otra moneda: cuál, por qué se supo, cuánto decía y a qué tasa
            "currency": moneda if conversion else None,
            "currency_reason": deteccion.razon if deteccion else None,
            "original_total": conversion.get("original_total"),
            "fx_rate": conversion.get("fx_rate"),
            "notes": draft.notes or None,
            # Un comprobante que no se pudo emparejar con lo que alguien debía (la 590)
            "parece_pago": True if parece_pago else None,
            "worker": __version__,
        }
        data = {
            "merchant": draft.merchant,
            "description": draft.description_en or fallback_description(decision.category_name),
            "expense_date": draft.expense_date.isoformat(),
            "total_cop": draft.total_cop,
            "category_id": decision.category_id,
            "payer_person_id": payer.person_id,
            "status": "confirmed" if confirmar else "pending_review",
            "confidence": round(minima, 2),
            "field_confidence": confianza,
            "ai_snapshot": {k: v for k, v in snapshot.items() if v is not None},
            "split_note": split.note,
            "split_person_ids": split.person_ids,
            "items": items,
            "cufe": ex.cufe,
            "image_hash": ex.image_hash,
            "memory_id": decision.memory_id,
            "extracted_text": ex.stored_text,
            **conversion,
        }
        with stage("guardar"):
            res = self.db.rpc(
                "worker_save_expense",
                {
                    "p_message_id": job.message_id,
                    "p_data": data,
                    "p_max_distance": self.settings.dedup_hash_max_distance,
                },
            )
        if res.get("duplicate_of"):
            return f"duplicado de {res['duplicate_of']}"
        if res.get("skipped"):
            return f"ya estaba {res.get('status')}"
        return f"gasto {res.get('expense_id')} ({res.get('status')}, {decision.source}, confianza {minima:.2f})"
