"""Reglas: lo que se puede sacar con certeza sin IA.

Para mensajes («taxis al aeropuerto 100 lucas, la pagó Santi») y para el texto
de recibos (OCR o PDF): montos, líneas de TOTAL, fechas colombianas, NIT, CUFE
y un primer intento de comercio. El LLM recibe esto como pistas y la
validación lo usa para medir la confianza de lo que el LLM respondió.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from datetime import date, timedelta

from .numbers import MontoEscrito, find_amounts, monto_del_mensaje, normalize_merchant, strip_accents

MESES = {
    "ene": 1, "enero": 1, "feb": 2, "febrero": 2, "mar": 3, "marzo": 3, "abr": 4, "abril": 4,
    "may": 5, "mayo": 5, "jun": 6, "junio": 6, "jul": 7, "julio": 7, "ago": 8, "agosto": 8,
    "sep": 9, "sept": 9, "set": 9, "septiembre": 9, "setiembre": 9, "oct": 10, "octubre": 10,
    "nov": 11, "noviembre": 11, "dic": 12, "diciembre": 12,
}  # fmt: skip
DIAS = {"lunes": 0, "martes": 1, "miercoles": 2, "jueves": 3, "viernes": 4, "sabado": 5, "domingo": 6}

# El año de 4 cifras puede venir pegado a la hora («26/09/202608:14», el OCR se come el espacio)
_FECHA_NUM = re.compile(r"(?<!\d)(\d{1,2})[/.-](\d{1,2})[/.-](\d{4}|\d{2}(?!\d))")
_FECHA_ISO = re.compile(r"(?<!\d)(\d{4})[/.-](\d{1,2})[/.-](\d{1,2})(?!\d)")
_FECHA_CORTA = re.compile(r"(?<![\d/.-])(\d{1,2})/(\d{1,2})(?![\d/.-])")
_FECHA_TEXTO = re.compile(r"(?<!\d)(\d{1,2})\s*(?:de\s+)?([a-z]{3,10})\.?(?:\s*(?:de|del)?\s*(\d{4}))?(?!\d)")

_CUFE = re.compile(r"\b(?:CUFE|CUDE|CUDS)\s*[:=]?\s*([0-9a-fA-F]{96})\b")
_HEX96 = re.compile(r"\b([0-9a-f]{96})\b")
_NIT = re.compile(r"\bN\.?\s?I\.?\s?T\.?\s*[:.]?\s*(\d{1,3}(?:[.\s]?\d{3}){2,3})(?:\s*-\s*(\d))?", re.IGNORECASE)

# Líneas que dicen el total a pagar (y las que se parecen pero no lo son)
_TOTAL = re.compile(
    r"\b(total\s+a\s+pagar|valor\s+a\s+pagar|neto\s+a\s+pagar|total\s+factura|valor\s+total|gran\s+total|total\s+neto|total)\b"
)
_NO_TOTAL = re.compile(
    r"\b(subtotal|sub\s+total|base\s+gravable|total\s+(iva|impuestos?|items?|articulos?|unidades|descuentos?|base"
    r"|bruto|propina|pagado|recibido|efectivo|cambio))\b"
)
_SUBTOTAL = re.compile(r"\b(subtotal|sub\s+total|total\s+bruto)\b")
_IMPUESTO = re.compile(r"\b(iva|impoconsumo|inc|impuesto)\b")
_PROPINA = re.compile(r"\b(propina|servicio voluntario)\b")
_PAGO = re.compile(r"\b(efectivo|cambio|vueltas|recibido|tarjeta|datafono)\b")

_RUIDO_COMERCIO = re.compile(
    r"\b(nit|fecha|hora|factura|tel|telefono|cel|direccion|cra|carrera|calle|cl|av|avenida|regimen|resolucion|"
    r"autoriza|caja|cajero|mesa|pos|www|http|documento|cliente|cc|pedido|orden|ticket)\b"
)


@dataclass
class DateHit:
    value: date
    source: str  # "texto", "relativa", "semana"


@dataclass
class ItemMensaje:
    """Una de las cosas de un mensaje con varias: «4.5 k de cerveza» → Cerveza, 4.500."""

    name: str
    total_cop: int
    # «4 pony malta 12 mil»: cuántas (el precio es de todas)
    quantity: int = 1


@dataclass
class Hints:
    """Pistas de las reglas para el LLM y la validación."""

    amount: int | None = None  # el monto del mensaje (reglas de lucas, palos, mil; si trae varios, la suma)
    sumados: int = 0  # cuántos montos del mensaje se sumaron (0: uno solo)
    items: list[ItemMensaje] = field(default_factory=list)  # las cosas de un mensaje con varias
    total_candidates: list[int] = field(default_factory=list)  # montos en líneas de TOTAL
    subtotal: int | None = None
    tax: int | None = None
    tip: int | None = None
    all_amounts: list[int] = field(default_factory=list)
    dates: list[DateHit] = field(default_factory=list)
    nit: str | None = None
    cufe: str | None = None
    merchant_guess: str | None = None
    category_guess: str | None = None


# ---------------------------------------------------------------------------
# Fechas
# ---------------------------------------------------------------------------


def _fecha(y: int, m: int, d: int) -> date | None:
    try:
        return date(y, m, d)
    except ValueError:
        return None


def _anio(y: int) -> int:
    return y + 2000 if y < 100 else y


def _sin_anio(d: int, m: int, today: date) -> date | None:
    f = _fecha(today.year, m, d)
    if f and f > today + timedelta(days=1):
        f = _fecha(today.year - 1, m, d)
    return f


def find_dates(text: str, today: date) -> list[DateHit]:
    """Fechas escritas: 26/09/2026, 26-09-26, 2026-09-26, 26 de septiembre, 26 sep 2026, 26/09."""
    t = strip_accents(text).lower()
    hits: list[DateHit] = []
    usados: list[tuple[int, int]] = []

    def agregar(f: date | None, span: tuple[int, int]) -> None:
        if f and not any(a <= span[0] < b for a, b in usados):
            hits.append(DateHit(f, "texto"))
            usados.append(span)

    for m in _FECHA_ISO.finditer(t):
        agregar(_fecha(int(m.group(1)), int(m.group(2)), int(m.group(3))), m.span())
    for m in _FECHA_NUM.finditer(t):
        d, mo, y = int(m.group(1)), int(m.group(2)), _anio(int(m.group(3)))
        # En Colombia es día/mes; si el mes no puede ser, era mes/día (datáfonos gringos)
        f = _fecha(y, mo, d) if mo <= 12 else _fecha(y, d, mo)
        agregar(f, m.span())
    for m in _FECHA_TEXTO.finditer(t):
        mes = MESES.get(m.group(2))
        if not mes:
            continue
        d = int(m.group(1))
        f = _fecha(int(m.group(3)), mes, d) if m.group(3) else _sin_anio(d, mes, today)
        agregar(f, m.span())
    for m in _FECHA_CORTA.finditer(t):
        d, mo = int(m.group(1)), int(m.group(2))
        if 1 <= mo <= 12:
            agregar(_sin_anio(d, mo, today), m.span())
    return hits


def relative_date(text: str, today: date) -> DateHit | None:
    """«ayer», «antier», «anoche», «el sábado»: lo que se dice en un chat."""
    t = normalize_merchant(text) or ""
    if re.search(r"\b(antier|anteayer|antenoche)\b", t):
        return DateHit(today - timedelta(days=2), "relativa")
    if re.search(r"\b(ayer|anoche)\b", t):
        return DateHit(today - timedelta(days=1), "relativa")
    if re.search(r"\bhoy\b", t):
        return DateHit(today, "relativa")
    if m := re.search(r"\b(?:el|este|del)\s+(lunes|martes|miercoles|jueves|viernes|sabado|domingo)\b", t):
        dia = DIAS[m.group(1)]
        atras = (today.weekday() - dia) % 7 or 7
        return DateHit(today - timedelta(days=atras), "semana")
    return None


# ---------------------------------------------------------------------------
# Mensajes de chat
# ---------------------------------------------------------------------------

_MONTO_EN_TEXTO = re.compile(
    r"\$?\s*\d[\d.,]*\s*(lucas?|luquitas?|mil|palos?|palitos?|millones|millon|k)?\b", re.IGNORECASE
)


# Lo que no es el «en qué» de un mensaje escrito: fechas, verbos de pagar y relleno
_MESES_TXT = "enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|setiembre|octubre|noviembre|diciembre"
_FECHA_TXT = re.compile(
    r"(?<!\w)(?:el\s+)?(?:d[ií]a\s+de\s+)?(?:hoy|ayer|anoche|antier|anteayer|antenoche)(?!\w)"
    r"|(?<!\w)(?:el\s+)?\d{1,2}\s+de\s+(?:" + _MESES_TXT + r")(?:\s+de\s+\d{4})?(?!\w)",
    re.IGNORECASE,
)
_RELLENO = re.compile(r"(?<!\w)(?:otr[oa]s?\s+vez|otr[oa]s?|tambi[eé]n|nuevamente|de\s+nuevo)(?!\w)", re.IGNORECASE)
# «para Valentina»: a quién beneficia, no en qué (con mayúscula: es un nombre)
_PARA_ALGUIEN = re.compile(r"(?<!\w)para\s+[A-ZÁÉÍÓÚÑ][\wáéíóúñ]*(?:\s+y\s+[A-ZÁÉÍÓÚÑ][\wáéíóúñ]*)?")
# «Hola papi, fueron…», «Gente, …», «Amor:»: el saludo y a quién le habla no son el comercio
_SALUDO = re.compile(
    r"^\s*(?:hola|holi|buenas(?:\s+(?:noches|tardes|d[ií]as))?|buen\s+d[ií]a|hey|oye|ey)(?!\w)[\s,!.:;]*",
    re.IGNORECASE,
)
_VOCATIVO = re.compile(
    r"^\s*(?:mi\s+)?(?:papi|mami|amor|amorcito|parce|parcero|parcera|bro|hermano|herma|mano|gente|chicos|chicas|muchachos"
    r"|socio|socia|mijo|mija|reina|cielo|coraz[oó]n|beb[eé]|linda|lindo|team|equipo)(?!\w)[\s,!.:;]*",
    re.IGNORECASE,
)
# «Christian pagó 95k de salchipapas»: quién pagó tampoco es el comercio
_QUIEN_PAGO = re.compile(r"^\s*[A-ZÁÉÍÓÚÑ][\wáéíóúñ]*\s+(?=(?:pag[oó]|puso|invit[oó])(?!\w))")
_INICIO = re.compile(
    r"^[\s,.;:-]*(?:(?:yo|nosotros|hoy|ayer|de|del|el|la|los|las|en|un|una|unos|unas|para|por|que|se|nos|me|le|les|y|a|al"
    # Lo que le piden a Mister Luks antes del gasto: «Agrega que metí 1000000 a la deuda de jfk»
    r"|agreg\w*|anot\w*|apunt\w*|registr\w*|pon|ponle|pone|puse|pusimos|pusieron"
    r"|met[ií]|metimos|metieron"
    r"|todo|toda|todos|esto|eso|es|fue|era|son|fueron"
    r"|gast\w*|pagu[eé]|pag[oó]|pagamos|pagaron|puso|invit[oó]|compr\w*|ped[ií]\w*|cost\w*|sali[oó]|valieron|vali[oó]|cobr\w*|invert\w*)"
    r"[\s,.;:]+)+",
    re.IGNORECASE,
)


def merchant_from_text(text: str | None) -> str:
    """El «en qué» de un mensaje: «Ayer gastamos 47,500 en un vale de salud para
    Valentina» → «Vale de salud». (Más completo que public.merchant_from_text.)"""
    t = text or ""
    t = _SALUDO.sub("", t, count=1)
    while (sin := _VOCATIVO.sub("", t, count=1)) != t:
        t = sin
    t = _QUIEN_PAGO.sub("", t, count=1)
    t = _FECHA_TXT.sub(" ", t)  # antes que los montos: el «1» de «1 de octubre» no es plata
    t = _MONTO_EN_TEXTO.sub(" ", t)
    t = re.sub(r"\s*(la|lo|los|las)?\s*pag[oó]\s+[^\W\d_]+", " ", t, flags=re.IGNORECASE)
    t = _RELLENO.sub(" ", t)
    t = _PARA_ALGUIEN.sub(" ", t)
    t = _INICIO.sub("", t)
    # Lo que no es el comercio: «entre Vale y Santi», «pagado por Laura», «ayer»
    t = re.sub(r"\b(entre|pagad[oa]s?\s+por)\b.*$", " ", t, flags=re.IGNORECASE)
    t = re.sub(r"\b(ayer|hoy|anoche|antier|anteayer|antenoche)\b", " ", t, flags=re.IGNORECASE)
    t = re.sub(r"\b(?:cop|usd|clp|bob|pesos)\b", " ", t, flags=re.IGNORECASE)
    t = re.sub(r"\s+([,.;:])", r"\1", re.sub(r"\s+", " ", t))
    t = _INICIO.sub("", t).strip(" :;,.-·")
    # «Pagué Éxito en $86.000» (un atajo del celular): el «en» se queda colgando al quitar el monto
    t = re.sub(r"\s+(?:en|de|del|por|a|al|y|con)$", "", t, flags=re.IGNORECASE).strip(" :;,.-·")
    if not t:
        return "Gasto sin nombre"
    if len(t) > 40:  # se corta en una palabra completa
        t = t[:41].rsplit(" ", 1)[0].rstrip(" ,.;:-")
    return t[0].upper() + t[1:]


def guess_category(text: str | None) -> str | None:
    from ..classify.categories import keyword_category

    return keyword_category(text)


def _juntar(nombres: list[str]) -> str:
    """«Bloqueador», «Cerveza», «Tours» → «Bloqueador, cerveza y tours» (máximo 40 letras)"""
    resto = [n[0].lower() + n[1:] if len(n) > 1 and not n[1].isupper() else n for n in nombres[1:]]
    todos = [nombres[0], *resto]
    t = todos[0] if len(todos) == 1 else f"{', '.join(todos[:-1])} y {todos[-1]}"
    if len(t) > 40:
        t = t[:41].rsplit(" ", 1)[0].rstrip(" ,.;:-y")
    return t


def items_del_mensaje(text: str, montos: list[MontoEscrito]) -> tuple[list[ItemMensaje], str | None]:
    """
    Las cosas de un mensaje con varios montos y el nombre del gasto:
    «5 k bloqueador · 4.5 k de cerveza · 980 de tours · Todo es viaje de amazonas»
    → Bloqueador 5.000, Cerveza 4.500, Tours 980.000 y «Viaje de amazonas».
    Si alguno no tiene nombre, no hay ítems; el nombre del gasto es la línea sin
    montos o, si no hay, las cosas juntas («Pan y leche»).
    """

    def linea(i: int) -> tuple[int, int]:
        b = text.find("\n", i)
        return text.rfind("\n", 0, i) + 1, len(text) if b == -1 else b

    # ¿El «en qué» va después del monto («5 k bloqueador») o antes («pan 5k, leche 10k»)?
    a0, _ = linea(montos[0].inicio)
    despues = not re.search(r"[^\W\d_]", text[a0 : montos[0].inicio])
    nombres: list[str | None] = []
    cantidades: list[int] = []
    for k, m in enumerate(montos):
        a, b = linea(m.inicio)
        if despues:
            hasta = montos[k + 1].inicio if k + 1 < len(montos) else len(text)
            trozo = text[m.fin : min(hasta, b)]
        else:
            desde = montos[k - 1].fin if k else 0
            trozo = text[max(desde, a) : m.inicio]
        nombre = re.sub(r"\s+(?:por|de|del|a|en|y|e|con|x)$", "", merchant_from_text(trozo), flags=re.IGNORECASE)
        nombres.append(None if nombre in ("Gasto sin nombre", "") else nombre)
        # «8 pizzas»: la cantidad, si va pegada al nombre
        cant = re.search(r"(?:^|\s)(\d{1,3})\s+(?=[^\W\d_])", trozo)
        cantidades.append(int(cant.group(1)) if cant and 1 < int(cant.group(1)) <= 200 else 1)
    items = (
        [ItemMensaje(n, m.valor, c) for n, m, c in zip(nombres, montos, cantidades, strict=True) if n]
        if all(nombres)
        else []
    )

    # Las líneas sin montos son el nombre de todo («Todo es viaje de amazonas»)
    con_montos = {linea(m.inicio) for m in montos}
    sueltas, i = [], 0
    for ln in text.split("\n"):
        if (i, i + len(ln)) not in con_montos and ln.strip():
            sueltas.append(ln)
        i += len(ln) + 1
    resumen = merchant_from_text(" ".join(sueltas)) if sueltas else None
    if resumen == "Gasto sin nombre":
        resumen = None
    return items, resumen or (_juntar([i.name for i in items]) if items else None)


def analyze_message(text: str | None, today: date) -> Hints:
    h = Hints()
    if not text:
        return h
    h.amount, sumados = monto_del_mensaje(text)
    rel = relative_date(text, today)
    h.dates = find_dates(text, today) + ([rel] if rel else [])
    h.merchant_guess = merchant_from_text(text)
    if len(sumados) > 1:
        h.sumados = len(sumados)
        h.items, resumen = items_del_mensaje(text, sumados)
        h.merchant_guess = resumen or h.merchant_guess
    h.category_guess = guess_category(text)
    return h


# ---------------------------------------------------------------------------
# Recibos (texto de OCR o del PDF)
# ---------------------------------------------------------------------------


def _linea_norm(line: str) -> str:
    return re.sub(r"\s+", " ", strip_accents(line).lower()).strip()


def _montos_de_linea(lines: list[str], i: int) -> list[int]:
    """Montos de la línea i; si no tiene, los de la siguiente (el OCR a veces parte la línea)."""
    montos = [v for v in find_amounts(lines[i]) if v > 0]
    if not montos and i + 1 < len(lines):
        montos = [v for v in find_amounts(lines[i + 1]) if v > 0]
    return montos


def find_cufe(text: str) -> str | None:
    if m := _CUFE.search(text):
        return m.group(1).lower()
    if m := _HEX96.search(text.lower()):
        return m.group(1)
    return None


def analyze_document(text: str | None, today: date) -> Hints:
    h = Hints()
    if not text:
        return h
    lines = [ln for ln in (x.strip() for x in text.splitlines()) if ln]
    normas = [_linea_norm(ln) for ln in lines]

    for i, n in enumerate(normas):
        if _SUBTOTAL.search(n):
            if montos := _montos_de_linea(lines, i):
                h.subtotal = montos[-1]
            continue
        if _TOTAL.search(n) and not _NO_TOTAL.search(n):
            # «TOTAL 4» es cuántos ítems, no plata; el valor puede haber quedado en la línea de arriba
            montos = [v for v in _montos_de_linea(lines, i) if v >= 50]
            if not montos and i > 0 and not re.search(r"[^\W\d_]", lines[i - 1]):
                montos = [v for v in find_amounts(lines[i - 1]) if v >= 50]
            for v in montos[-1:]:
                if v not in h.total_candidates:
                    h.total_candidates.append(v)
            continue
        if _PROPINA.search(n):
            if montos := _montos_de_linea(lines, i):
                h.tip = montos[-1]
        elif _IMPUESTO.search(n) and not _PAGO.search(n) and (montos := _montos_de_linea(lines, i)):
            h.tax = (h.tax or 0) + montos[-1]

    for ln in lines:
        h.all_amounts.extend(v for v in find_amounts(ln) if v >= 50)
    h.dates = find_dates(text, today)
    h.cufe = find_cufe(text)
    if m := _NIT.search(text):
        h.nit = re.sub(r"\D", "", m.group(1)) + (f"-{m.group(2)}" if m.group(2) else "")
    h.merchant_guess = _comercio_de_recibo(lines)
    h.category_guess = guess_category(text[:600])
    return h


def _comercio_de_recibo(lines: list[str]) -> str | None:
    """La primera línea con letras que no sea NIT, dirección, fecha ni «factura»."""
    for ln in lines[:8]:
        n = _linea_norm(ln)
        letras = sum(c.isalpha() for c in n)
        if letras < 4 or _RUIDO_COMERCIO.search(n) or _TOTAL.search(n) or _SUBTOTAL.search(n) or _PAGO.search(n):
            continue
        if find_amounts(ln) and letras < 8:
            continue
        limpio = re.sub(r"\s+", " ", ln).strip(" *-=#·:")
        if limpio:
            return limpio[:60]
    return None


def best_date(hits: list[DateHit], today: date, *, earliest: date | None = None) -> date | None:
    """La fecha más probable del gasto: la primera razonable (no futura, no muy vieja)."""
    piso = earliest or today - timedelta(days=400)
    for hit in hits:
        if piso <= hit.value <= today + timedelta(days=1):
            return hit.value
    return None
