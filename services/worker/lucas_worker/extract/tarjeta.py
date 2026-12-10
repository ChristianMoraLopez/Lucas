"""El comprobante de una compra con tarjeta (Nu): de ahí sale el comercio, y a
veces la categoría que le puso el banco.

    nU
    Comprobante de
    transacción
    19:32, Lunes, 7 de Diciembre de 2026
    Valor $79.053,00
    Tipo de
    Compra con datáfono
    transacción
    Pagaste en
    Comercio Carulla Galerias
    Origen
    Titular Christian Rey Mora
    Nu Financiera
    NIT 901.658.107-2

    Oxxo Arrayanes            (el detalle dentro de la app)
    $78.400,00
    Establecimiento
    Oxxo Arrayanes
    Categoría
    Supermercado
    Tarjeta virtual

Sin esto, el comercio quedaba «Comercio Carulla Galerias» (o «Comprobante de»),
el NIT era el de Nu (no el del comercio, y la memoria juntaba todas las compras
con la tarjeta) y la categoría la adivinaba el texto del banco («tarjeta»,
«financiera» → Deuda o Regalos) en vez del nombre del comercio.
"""

from __future__ import annotations

import re
from dataclasses import dataclass

from .numbers import find_amounts, strip_accents

# Es de Nu: su NIT, «Nu Financiera», o el logo («nU», «NU») arriba de «Comprobante de transacción»
_ES_NU = re.compile(
    r"901\.?658\.?107|\bnu\s+(?:financiera|c\.?\s?f\b)|\A\s*nu\s*\n|\btarjeta\s+virtual\b", re.IGNORECASE
)
# Es una compra (no una transferencia a una persona)
_COMPRA = re.compile(r"\bpagaste\s+en\b|\bcompra\s+(?:con|en)\b|\bestablecimiento\b", re.IGNORECASE)
# Dónde dice el comercio: en la misma línea o en la siguiente
_DONDE = re.compile(r"^\s*(?:pagaste\s+en|establecimiento|comercio)\s*:?\s*(.*)$", re.IGNORECASE)
# Lo que ya no es el nombre del comercio (lo que viene después en el comprobante)
_DESPUES = re.compile(
    r"^\s*(?:origen|titular|producto|categor[ií]a|tarjeta|tipo|c[oó]digo|valor|fecha|id\b|nu\b|nit\b|estado|referencia)",
    re.IGNORECASE,
)
# Las categorías del banco → las de Luks
_CATEGORIAS = {
    "supermercado": "Mercado",
    "mercado": "Mercado",
    "restaurantes": "Restaurante",
    "restaurante": "Restaurante",
    "comida": "Restaurante",
    "transporte": "Transporte",
    "entretenimiento": "Ocio",
    "ocio": "Ocio",
    "salud": "Salud",
    "farmacia": "Salud",
    "ropa": "Ropa",
    "viajes": "Vacaciones",
    "educacion": "Educación",
    "servicios": "Servicios",
    "hogar": "Hogar",
    "mascotas": "Mascotas",
    "belleza": "Belleza",
    "deporte": "Deporte",
}


@dataclass
class CompraConTarjeta:
    comercio: str
    # La categoría de Luks que corresponde a la del banco, si la dijo
    categoria: str | None = None
    # «Valor $79.053,00» (o la línea con solo el monto, en el detalle de la app)
    valor: int | None = None


# Quien cobra por el comercio (la pasarela o el datáfono), antes del nombre de verdad:
# «Dl Uber Rides», «Merpago*Meikrem», «Bold Sa El Cafet», «Cac*Farmas Sos»
_PASARELA = re.compile(r"^(?:(?:dlo?|merpago|mercpago|bold\s+sa|cac|payu|epayco|wompi|sumup)\b[\s.*]*)+", re.IGNORECASE)
# El centro comercial al final: «Multiplex Nuestro Bogo»
_LUGAR = re.compile(r"\s+nuestro(?:\s+bog\w*)?\s*$", re.IGNORECASE)


def _limpio(nombre: str) -> str:
    nombre = re.sub(r"^\s*comercio\s*:?\s*", "", nombre, flags=re.IGNORECASE)
    nombre = re.sub(r"[*#_]+", " ", nombre).strip()
    sin_pasarela = _PASARELA.sub("", nombre).strip()
    nombre = sin_pasarela if len(sin_pasarela) >= 3 else nombre
    nombre = _LUGAR.sub("", nombre)
    palabras = nombre.split()
    # La red corta el nombre: «Cardpay Psp Colombia S», «Surticarnes de la»
    while palabras and (
        len(palabras[-1]) == 1 or strip_accents(palabras[-1].lower()) in {"de", "del", "la", "las", "los", "y", "en"}
    ):
        palabras.pop()
    return " ".join(palabras)


def compra_con_tarjeta(texto: str | None) -> CompraConTarjeta | None:
    if not texto or not _ES_NU.search(texto) or not _COMPRA.search(texto):
        return None
    lineas = [x.strip() for x in texto.splitlines()]
    comercio: str | None = None
    for i, linea in enumerate(lineas):
        m = _DONDE.match(linea)
        if not m:
            continue
        resto = m.group(1).strip()
        partes = [resto] if resto else []
        # En la línea siguiente (y la que sigue, si el nombre se partió en dos)
        for siguiente in lineas[i + 1 : i + 3]:
            if not siguiente or _DESPUES.match(siguiente):
                break
            partes.append(siguiente)
            if not resto and len(partes) == 1 and not re.match(r"^\s*comercio\b", siguiente, re.IGNORECASE):
                break  # «Establecimiento / Oxxo Arrayanes»: una línea
            resto = resto or siguiente
        nombre = _limpio(" ".join(partes))
        if len(nombre) >= 2:
            comercio = nombre
            break
    if not comercio:
        return None
    categoria = None
    for i, linea in enumerate(lineas):
        if re.match(r"^\s*categor[ií]a\s*:?\s*$", linea, re.IGNORECASE) and i + 1 < len(lineas):
            categoria = _CATEGORIAS.get(strip_accents(lineas[i + 1].lower()).strip())
            break
    valor = None
    for linea in lineas:
        if re.match(r"^\s*(?:valor|monto\s+total|total)\b|^\s*\$\s*\d", linea, re.IGNORECASE):
            montos = [x for x in find_amounts(linea) if x > 0]
            if montos:
                valor = montos[0]
                break
    return CompraConTarjeta(comercio, categoria, valor)
