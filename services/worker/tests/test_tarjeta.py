"""El comprobante de una compra con la tarjeta de Nu (extract/tarjeta.py)."""

from lucas_worker.extract.tarjeta import compra_con_tarjeta

CARULLA = """NU
Comprobante de
transacción
19:32, Lunes, 7 de Diciembre de 2026
Valor $79.053,00
Tipo de
Compra con datáfono
transacción
Código de autorización 914762
Pagaste en
Comercio Carulla Galerias
Origen
Titular Christian Rey Mora
Producto de origen 9687
Nu Financiera
NIT 901.658.107-2"""

# El nombre partido en dos líneas y cortado por la red
SURTICARNES = """nU
Comprobante de
transacción
Valor $34.900,00
Pagaste en
Comercio Surticarnes de la
Origen
Titular Nicol Gomez
Nu Financiera
NIT 901.658.107-2"""

ANTHROPIC = """nU
Comprobante de
transacción
Valor $72.617,80
Tipo de transacción Compra en internet
Pagaste en
Comercio Anthropic*Claude Sub
Origen
Nu Financiera"""

OXXO = """Oxxo Arrayanes
$78.400,00
20:13, Miércoles, 28 de Octubre de 2026
Comprobante Reportar
problema
Establecimiento
Oxxo Arrayanes
Categoría
Supermercado
Tarjeta virtual
.…. 9687"""

TRANSFERENCIA = """nU
Comprobante de
transferencia
Monto total $231.700,00
Para
Nombre MARIA NANCY BARON GIL
Nu C.F.
NIT:901.658.107-2"""


def test_el_comercio_sin_la_palabra_comercio():
    c = compra_con_tarjeta(CARULLA)
    assert c is not None and c.comercio == "Carulla Galerias" and c.categoria is None and c.valor == 79_053


def test_el_nombre_cortado_no_termina_en_de_la():
    c = compra_con_tarjeta(SURTICARNES)
    assert c is not None and c.comercio == "Surticarnes"


def test_el_asterisco_de_la_red():
    c = compra_con_tarjeta(ANTHROPIC)
    assert c is not None and c.comercio == "Anthropic Claude Sub"


def test_la_categoria_que_puso_el_banco():
    c = compra_con_tarjeta(OXXO)
    assert c is not None and c.comercio == "Oxxo Arrayanes" and c.categoria == "Mercado" and c.valor == 78_400


def test_una_transferencia_o_un_recibo_cualquiera_no():
    assert compra_con_tarjeta(TRANSFERENCIA) is None
    assert compra_con_tarjeta("PANADERIA LA ESPIGA\nNIT 900.123.456\nTOTAL 11.300") is None


def test_sin_la_pasarela_ni_el_centro_comercial():
    def comercio(nombre: str) -> str | None:
        c = compra_con_tarjeta(
            f"nU\nComprobante de\ntransacción\nValor $9.900,00\nPagaste en\nComercio {nombre}\nOrigen\nNu Financiera"
        )
        return c.comercio if c else None

    assert comercio("Dl Uber Rides") == "Uber Rides"
    assert comercio("Merpago*Meikrem") == "Meikrem"
    assert comercio("Bold Sa El Cafet") == "El Cafet"
    assert comercio("Multiplex Nuestro Bogo") == "Multiplex"
    assert comercio("Bold") == "Bold"
