# Decisiones y gotchas — ecosistema de bots

> Documento de rescate. Consolida las decisiones de diseño, incidentes y trampas
> que estaban dispersas en planes ya archivados o superados. Cuando un plan se
> archiva, lo único que debe seguir vivo en la documentación vigente llega acá.
>
> Origen de cada bloque: el plan que lo documentó por primera vez (hoy en
> `archive/` o `plans/`). Estado: **vigente** salvo que se indique lo contrario.

## 1. Backend e integración (FacBal API / `backend_gal`)

- **`asistencias` (asistencia):** una fila por **empleado + día** y **un solo
  `status`**. `POST /attendance` es **upsert**: si la fila existe y llega
  `exit_time`, se setea sin pisar `status`. `exit_time` es una columna nullable.
  No pensar en múltiples eventos por día. *(origen: `archive/plan-mejora-gastos-asistencia.md`)*
- **`verify_api_key` es no-op si `FACBAL_API_KEY` no está seteada** → hoy casi
  todos los endpoints del backend están **sin auth efectiva**. `verify_station_key`
  sí exige `X-Api-Key`. Cualquier endpoint nuevo (p. ej. `/assistant/run`) necesita
  auth propia; no confiar en `verify_api_key`. *(origen: `plans/plan-automatizacion-chat-y-asistente-desktop.md` Anexo A)*
- **CORS:** `allow_origins=["*"]` + `allow_credentials=True` (combinación inválida
  en navegadores con credenciales).
- **Migraciones:** no usa Alembic; `Base.metadata.create_all` + `run_db_migrations()`
  con `ALTER ... IF NOT EXISTS` dentro de un `try/except` que **traga errores**
  (solo imprime "Migration Warning"). No depender de ese camino para cambios reales.
- **LLM/HTTP en endpoints `def`:** `requests` bloquea el worker → usar
  `run_in_threadpool` o `httpx.AsyncClient`.
- **Domicilios de cliente:** el padrón tiene múltiples direcciones + una
  predeterminada (`GET /clients/{cid}/addresses`, `set_default_address`). galv2
  guarda `ultimo_tipo_entrega` por cliente → mejor default que `'Retira'` fijo.

## 2. Precios (motor local vs backend)

- **NUNCA encadenar `suggest-price` (backend) con `bulk-price`.** El backend
  aplicaría dos veces la `pricing_rule` → **doble conteo** (p. ej. el +10% de
  pintura). El bot usa **un único motor**.
- galv2-tauri **no** llama a `bulk-price`/`suggest-price`: hace el pricing
  **client-side** en `precios.ts`. El `bulk-price` del backend es un **espejo
  imperfecto**; ante discrepancia, manda el motor local.
- **Redondeo de medidas** (`roundDim`): múltiplo de 10; unidad 0–3 baja, 4–9 sube.
  Si no hay medida exacta → se resuelve por **perímetro más cercano**
  (`nearestStandard`, `calcPriceByPerimeter`).
- **`satori` (`@vercel/og`) no soporta `<table>`** → la tarjeta de recibo se
  construye con flexbox.
- *(origen: `archive/plan-presupuestos-por-bot.md`)*

## 3. Extracción unificada y routing de intents

- Contrato de `extractBotMessage` (`src/lib/bot-llm/`): devuelve intent +
  campos estructurados + `faltan_campos` (lo que el mensaje NO aporta) +
  `dudoso` (monto ambiguo, dos montos candidatos, categoría dudosa…). `dudoso`
  activa confirmación interactiva en vez de auto-guardar.
- **Grietas conocidas del fallback regex** (ya mitigadas, pero conviene no
  reintroducirlas):
  - `looksLikeExpense("transferí para la factura 001")` = `true` → el gasto se
    come un voucher.
  - `looksLikeExpense("compré 3 bastidores 60x40")` = `true` → un pedido se
    interpreta como gasto.
  - `looksLikeAttendance("se fue la luz")` = `true` (keyword `se fue`) → un
    problema del local se interpreta como salida de empleado.
- **HECHOS DEL DOMINIO de pagos** (definen la lectura; el prompt y `payment-intent.ts` deben aplicarlos **sin contradecirse** — el bug original del 16/10 fue justamente que se contradecían):
  1. **Quien escribe es SIEMPRE el taller** (número del negocio; no hay clientes escribiendo) → 1ª persona ("pagué/transferí") = el taller movió plata = **gasto**; 3ª persona ("pagó/transfirió") = reporta el pago de un tercero = **cobro**.
  2. **"Factura" es la factura de VENTA** (el saldo por cobrar), nunca una compra → `transferí/pagué para la factura de <cliente>` (o `F-10960`, `factura 001`) = **cobro**, y **precede** al hecho 1. Un comentario sin factura nombrada ("también pago la otra factura") no dispara. **Excepción:** la factura de un SERVICIO (`factura de luz/gas/agua/internet/alquiler`) es un **gasto de servicio** (fix 2026-10-21: antes se clasificaba como cobro y buscaba un cliente al que cobrarle).
  3. **El comprobante manda; el caption es preferencia** → imagen/PDF de comprobante = **cobro**; el caption solo ayuda con el nombre y se ignora si no aporta (`voucher-pipeline.ts`: *"el caption es una preferencia, no un veto"*).
  4. **Forma pelada con nombre** (`"Jo pagó 2000"`) → **ambiguo → preguntar** (nunca auto-decidir una escritura de plata).
  *(decisión 2026-10-18)*
- *(origen: `archive/plan-bot-llm-unificado.md`)*

## 4. Pedidos e ítems fuera de catálogo

- **`DEFAULT_CATEGORIA = 'BASTIDOR'` es la causa raíz de la alucinación de
  ítems.** Un nombre de producto sin medida y sin categoría conocida **NO es un
  bastidor**. *(origen: `archive/plan-items-libres-y-creacion-corta.md`)*
- **Ítem libre = línea manual:** se cotiza con el nombre que dio el usuario y **su
  precio** (puede ser `0`). Sin precio → se pregunta ese precio una vez; si no
  contesta, queda "a cotizar a mano" (excluido del total).
- **Nunca** convertir un ítem libre en bastidor por la aparición posterior de una
  medida.
- **Heurística producto vs modificador:** 2+ palabras no reconocidas y **ninguna
  medida** → ítem libre; **1 palabra** junto a un producto reconocido → término de
  glosario.
- **Creación corta:** un solo mensaje pide cliente + envío/retiro (fecha, domicilio,
  descuento son opcionales y se **asumen**: sin fecha, sin descuento, domicilio del
  padrón si es envío). Obligatorio: **cliente + tipo de entrega**.
- **Ítems con precio propio** viajan en `ParsedOrderItem.precio` y `PedidoItem.libre`.

## 5. Asimetría confirmar / cancelar (detección sí/no)

- Cancelar usa `some` (una palabra basta si no hay resto); confirmar usa `every`
  (una palabra de más lo invalida) → `"si + [verbo]"` moría.
- **Enclíticos** rompen los verbos: `convertila / conviertela / hacelo / armalo /
  crealo / cotizalo`. Ya cubiertos en `RESTATE_VERBS`
  (`src/lib/bot-llm/reply-intent.ts`).
- **Regla correcta:** confirmar si hay palabra de confirmación **y** el resto es
  solo relleno o verbo que **repite la oferta** ("si conviertela", "dale hacelo");
  si hay contenido nuevo (números, "pero", cambios) → corrección.
- **Ojo:** el test `pending-confirm.test.ts` fija que
  `"sí pero cambiá el monto a 20"` **NO** es confirmación. La regla debe respetarlo.
- *(origen: `archive/notas-fallos-reales.md`)*

## 6. Orquestador LLM + bots rígidos — guards (incidente 15/10/2026)

Conversación real `05fe8f78…`: el asistente **inventó** un presupuesto (copió el
formato del flujo y metió "Pachecho" del pedido anterior) y `"no"` **borró** el
`order_context`. Dos fallas, misma raíz: cuando el mensaje se sale del camino
programado, o se descarta en silencio o lo agarra el asistente y lo inventa.

**Principios:** el LLM orquesta, los bots ejecutan; estado **fresco** (nunca del
historial); re-llamar al bot del dominio en vez de improvisar; **nunca afirmar lo
que no se hizo** sin `handled:true` / escritura confirmada.

**Guards vigentes:**

| Guard | Regla |
|---|---|
| **G1 sticky** | Con `order_context` presente (abierto **o** cancelado-reanudable) el dispatch va a `pedido`. Cancelar **no borra**: marca `quoteCancelled` y conserva ítems/`quoteText`. |
| **G2 delegación** | El orquestador no ejecuta escrituras: propone y el runtime delega en el bot. Sin `handled:true`, no hay afirmación. |
| **G3 no-formato** | Prohibido emitir literales del flujo (`"Voy a armar este presupuesto:"`, `"Cliente nuevo:"`, `"Cotización estimada:"`, `"¿Confirmás?"`, `"Presupuesto P-…"`). Guard de salida + test. |
| **G4 cliente** | El cliente sale **solo** de `searchCandidates(nombreDelMensaje)`, nunca del historial ni del LLM. |
| **G5 anti-repetición** | Si el mensaje no cambia el estado, **no** re-mostrar el mismo bloque: responder "no pude aplicar X". |
| **G6 idempotencia** | La delegación registra en `bot_write_log`; doble ejecución del mismo mensaje no duplica. |
| **G7 fallback** | Si el handler determinístico no respondió (`handled:false`/error/`replied:false`), el agente con tools toma el turno con `retryContext`. Si el turno anterior quedó en callejón sin salida (`replied_dead_end`) y el usuario reintenta dentro de 10 min, el agente toma el mensaje siguiente. Nunca hay doble mensaje ni doble escritura; vouchers y pendientes quedan fuera. |

*(origen: `plans/plan-orquestador-llm-bots-rigidos.md`; Fase 8 —planner `on` por
dominio— sigue como rollout)*

**Fallback (2026-10-29):** el determinístico conserva la prioridad; el agente
entra sólo cuando no hubo respuesta o cuando el usuario reintenta. El desenlace
se persiste en `conversations.bot_last_turn` (`processing`/`replied`/
`replied_dead_end`/`declined`/`no_reply`/`error`/`blocked`/`fallback_replied`).
El reintento no secuestra pendientes ni intents fuertes nuevos. Implementación:
`src/lib/bot/turn-outcome.ts`, `webhook/route.ts`, `bot-assistant/{production,agent}.ts`.

## 7. Asistente productivo — límites de escritura

- **`readonlyExpensePreview`** en producción: el preview de gasto **no crea
  categorías** en FacBal (`resolveExpenseCategory` → `categoryId:null, created:false`).
  Evita categorías fantasma desde el asistente. *(origen: `archive/plan-bot-beta-a-produccion-asistente.md`)*
- **Guard `hasPendingVoice`:** si hay un pedido/presupuesto pendiente, el dispatch
  va al bot de pedidos **antes** que a cualquier rama del asistente, para que el
  `"si"`/`"dale"` posterior a una propuesta siga confirmando el presupuesto y no lo
  robe el asistente.
- **Escrituras del agente:** pasan por los handlers que confirman; la barrera de
  escritura del **planner** vive en `src/lib/bot/policy.ts` (máx. 1 escritura/turno,
  texto del usuario obligatorio, dedupe) y `reconcilePlans`.
- **Escrituras del fallback:** el agente de fallback usa las mismas tools y el
  mismo gate; `ASSISTANT_FALLBACK_WRITES=false` lo deja en lectura. Si el handler
  determinístico ya escribió (`wrote`/`replied:true`), el fallback no corre.

## 8. Jev — DESCARTADO (decisión 2026-10-17)

Se evaluó usar Jev (TypeSafe System One) como clasificador auxiliar de intent y de
pendientes. **Decisión: descartado** — la mejora de clasificación se resuelve por
datos, no por un modelo extra. El spike validó el endpoint y la mecánica; se conserva
el aprendizaje por si se retoma:

- Endpoint **`POST https://openrouter.ai/api/alpha/decisions`** (no
  `/chat/completions`), con `{ model, state, questions }`.
- **Gate de confianza `JEV_OVERRIDE_MIN_CONFIDENCE = 0.6`:** con un gasto pendiente,
  `"quiero 4 bastidores 60x40"` Jev devolvió `gasto` con **0.47** → **no** se
  sobrescribe el intent. Ese caso es la justificación del gate.
- Costo ~$0.00002/llamada; `JEV_ENABLED=false` por defecto (cero cambio de conducta).
- Código existente sin usar: `src/lib/ai/jev.ts` + `src/lib/bot-llm/classify-jev.ts`.

## 9. Deuda de código conocida (no cubierta por estos docs)

- **`src/lib/bot-beta/voucher-dryrun.ts` es una copia manual de
  `src/lib/ai/voucher-pipeline.ts`** ("mantener sync manual si prod cambia").
  Pendiente: parametrizar el pipeline con `mode: 'commit' | 'dryRun'` y eliminarla.
- **Migrar Bot Beta al motor de turno**: `src/lib/bot-beta/unified-handler.ts` sigue
  con orquestación propia; debería pasar a adapter del motor (gana clarify gratis).
- **Idempotencia durable por `metaMessageId`**: hoy la dedupe de escrituras es por
  turno. Ojo: `bot_write_log` solo registra las escrituras de las **tools del
  asistente** (ver §11.4), no las de voucher/pedidos.
- **`pedidos/interpret-modification.ts`** se conserva por compatibilidad (y sus
  tests) hasta que `interpret-changes.ts` cubra sus 3 operaciones con paridad.
- **"Bloque pegado" de WhatsApp** (`voice-orders/pasted-conversation.ts`): quedó
  **especificado pero no implementado** (el módulo `src/lib/voice-orders/` fue
  retirado). Decisión de producto pendiente: implementar o descartar.
- **Cuarto detector sí/no** (`classifyYesNo`): **resuelto** (A4, 2026-10-18). Vive en
  `bot-llm/reply-intent.ts` y `pedidos/summary.ts` solo lo re-exporta.
- *(origen: `archive/notas-fallos-reales.md`,
  `archive/plan-bot-beta-a-produccion-asistente.md`,
  `archive/plan-implementacion-urgente.md`, `archive/resumen-bot-beta.md`)*

## 10. Trabajo pendiente heredado

- **Piloto de modelo por OpenRouter**: probar DeepSeek en `ASSISTANT_MODEL` y
  `EXTRACTOR_MODEL` (mantener `VOUCHER_AI_MODEL` en Gemini). Harness listo:
  `agente-eval.live` + `respuesta-eval.live`. Sin aplicar/validar en producción.
- **Política runtime de escrituras del agente:** añadir política + pruebas para
  herramientas de escritura **antes** de ampliar su autonomía.
- **Glosario y memoria** → **promovido a `plan-02-glosario-knowledge.md`** (alias
  tipado, producto custom + precio, columna `domain`, vocabulario en el contexto del
  agente).
- **Métricas actuales:** re-correr el análisis de `router_logs` (silencios `none`,
  `no_match`/`ambiguous` de voucher) — los números de los planes archivados son
  históricos.
- **Higiene de CI:** fallas preexistentes en `main` — 2 tests de timezone en
  `dashboard/date-utils.test.ts` y 1 timeout de render en `pedidos/receipt-image.test.ts`.
- **Loop semanal:** `scripts/failure-report.mjs` → fixtures de regresión / prompt /
  vocabulario / umbrales.
- *(origen: `plan-mejora-asistente-whatsapp.md` (eliminado),
  `archive/plan-implementacion-urgente.md`)*

## 11. Incidentes del 16/10/2026 y fixes aplicados

Diagnóstico hecho sobre `router_logs` / `voucher_extractions` en vivo.

### 11.1 Doble procesamiento de un voucher con caption (imagen + texto)

Un mensaje **imagen con caption** se procesaba por **dos caminos**: el pipeline de
media (`processVoucherMessage`, gate pre-turno del webhook) y el motor de turnos
(`run_voucher_text` sobre el caption). Resultado real (conv. Kari, F-10960): **dos
filas de `voucher_extractions` con el mismo `message_id`** (una con la visión del
banco/ref, otra sólo con el caption), una **registró** el pago y la otra **pidió
confirmación** ("Voy a registrar un pago de $35.000,00… ¿Confirmás?").

- La confirmación previa para transferencias por texto la introdujo el commit
  **`49fadcb` (2026-09-08, "transferecnia sin voucher")** —
  `voucher-pipeline.ts` § `askTransferConfirm` (`processVoucherText`).
- **Riesgo real:** si el usuario tocaba "Confirmar", el pending del camino texto
  llamaba `registrarPago` sobre una factura ya pagada → **pago duplicado**.
- **Fix:** el bloque "VOUCHER POR TEXTO / PENDING" del motor
  (`src/lib/bot/engine.ts` `planTurn`) ahora exige `!mediaConsumedByVoucher`: si el
  media lo tomó el pipeline de voucher, el caption es contexto de ESA pieza y no un
  voucher de texto aparte. Test en `engine.test.ts`.

### 11.2 Reglas de precio no aplicables como corrección

El motor **sí** lee las reglas: `getPricingRules()` → `GET /pricing-rules` y
`getPreciosReferencia()` → `GET /precios-referencia`, ambas en `loadCatalog()`
(`pedidos/index.ts`). El fixture de `precios/__fixtures__` es **solo de tests**.

El problema era el **intérprete de cambios**: `interpretQuoteChanges`
(`pedidos/interpret-changes.ts`) sólo conoce las líneas ya cotizadas → cualquier
mención de una regla como corrección ("es Cambio de tela", "Poner tela", "cuanto
está caja fibro 78x56") devolvía `unsupported` con el literal *"no encuentro ese
ítem"* y no re-cotizaba.

- **Fix:** en `handleQuoteApproval` (`pedidos/index.ts`), ante `unsupported` con un
  texto que **nombra una regla del catálogo** (`mentionsKnownRule`: frase completa
  del nombre o un `matchToken` de 4+ letras), se **re-cotiza** con el flujo normal.
  El matcher estricto evita falsos positivos por raíz común ("cambiale" ⇔ "cambio").
- **Pendiente de datos (backend):** `"entelar"` no matchea la regla *Poner tela*
  (su único token es `poner`) → agregar `entelar`/`entelado` a sus `match_tokens`.

### 11.3 Descripción con ruido en la escritura

La descripción **mostrada** y la **persistida** son el mismo campo
(`PedidoItem.descripcion`): `summary.ts` la muestra y `execute.ts` la manda a
`createInvoice`. `buildSuggestionDesc` (`precios/engine.ts`) anteponía el texto
crudo del usuario cuando no lo reconocía → *"Cm con los esquineros atrás 200x140
Sin Tela"*.

- **Fix:** `buildSuggestionDesc` acepta `knownWords` y descarta el prefijo cuando el
  resto contiene una palabra de **encabezado** (`esquineros`, `atrás`, …) y ninguna
  del catálogo. Se sigue emitiendo **regla/categoría + medida**
  (`"Pintura 200 x 140"`, `"Bastidor 200 x 140 Sin Tela"`), que es lo que necesita el
  re-parseo y el intérprete de cambios.
- **Corrección 2026-10-21:** descartar *todo* prefijo que no esté en el catálogo
  borraba descriptores legítimos (color: "marco dorado" → "Tapacanto 45x32"). Ahora
  solo se descarta si el resto delata un encabezado; un descriptor fuera de catálogo
  se conserva (`"Dorado 45x32 Tapacanto"`).
- **Por qué NO se recorta a "solo la regla":** `descripcion` se reinyecta como texto
  del ítem (`index.ts` contexto/reproceso/`quoteLines`); sin la **medida** las líneas
  son indistinguibles y el LLM corrige/borra la equivocada
  (`interpret-modification.test.ts`).

### 11.4 `bot_write_log` vacío

El ledger se escribe **solo** desde `bot-assistant/undo-log.ts` (`recordWrite`),
usado por las tools del asistente. Los caminos de **voucher** (`registrarPago`) y
**pedidos** (`executePedido`) **no** registran → no hay undo ni auditoría de esas
escrituras (aunque ya existan 27 pagos por voucher en 14 días). Pendiente de diseño.

## 12. Vocabulario data-driven (2026-10-21)

Fuente única: `src/lib/catalog/vocabulary.ts` (más `catalog/defaults.ts`). Derivado
de `precios_referencia` + `pricing_rules` + `order_glossary`; el prompt del LLM y
los gates de clasificación **no** llevan listas de producto hardcodeadas.

**Invariantes:**

1. **`getVocabulary(accountId, db)` exige `db`.** El vocabulario SIEMPRE incluye el
   glosario aprendido. Cachear una versión "sin glosario" dejaba al Plan B sin
   efecto durante el TTL (5 min): los sinónimos/productos nuevos no entraban ni al
   prompt ni a los gates.
2. **Invalidación explícita:** cualquier alta/baja en `order_glossary` debe llamar
   `invalidateVocabulary(accountId)` — la API y los dos caminos de aprendizaje del
   bot (`handleGlossaryAnswer`, `tryGlossaryAction`, vía `learnGlossary`).
3. **La cache no se pisa a sí misma:** una carga en vuelo que arrancó antes de un
   `invalidateVocabulary` no vuelve a escribir la entrada vieja (generation counter).
4. **Reglas en los gates:** el **nombre** de la regla se matchea tolerante
   (plural/prefijo); los `matchTokens` se matchean **exactos y con 4+ letras**. Son
   palabras del matcher de precios: tokens como `Sin`, `imp` o `impre` abrían gates
   con cualquier texto ("sin problema", "impresora"). El mismo criterio lo usa
   `mentionsRuleName` para re-cotizar correcciones.
5. **Sinónimos vs productos aprendidos:** los alias se **sustituyen** antes de
   clasificar (no van al prompt); los productos fuera de catálogo se reconocen como
   ítem, van al prompt y se marcan `libre` con su precio.
6. **`libre` manda sobre la medida:** un ítem marcado libre es línea manual aunque
   el texto arrastre una medida ("palos de metal 60x40" no es un bastidor).
7. **La descripción de la factura** (`buildSuggestionDesc`) conserva descriptores
   del usuario (color) y solo descarta ruido de encabezado. Ver §11.3.

**Fallback sin vocabulario:** el parser regex sigue siendo la red de seguridad
cuando FacBal falla (`vocab = null`), con las listas históricas de código. No
agregar productos nuevos ahí: se agregan al panel de precios/reglas.


## 13. Incidente 2026-10-29: nombre corto ("Ale"), monto y follow-up perdido

Conversación real `05fe8f78-ecc9-490e-aee8-e9613e9ec60b`:

1. "Ale pago en efectivo" -> el extractor entendió voucher/cobro/efectivo/Ale,
   pero `classifyPaymentIntent` lo marcó ambiguo (forma pelada) y preguntó A/B.
2. Tap "Me pagó (cobro)" -> `processVoucherSinMonto` buscó "Ale". FacBal
   devolvió F-11006 "Ale Casagrande" $200.000 con **score 0.35**; el filtro
   `score >= 0.5` tiró la única factura -> "No encontramos facturas para Ale".
3. "Ale Casagrande" -> no había estado pendiente (el mensaje pedía el nombre,
   pero nadie lo escuchaba) -> assistant sin contexto -> "No te entendí".

**Decisiones (vigentes):**

- **El monto es el ancla más fuerte.** Si el mensaje trae monto + método, el
  pipeline busca por monto exacto aunque no haya nombre ("me pagaron 422000 en
  efectivo"). Si hay una sola factura, confirma el cliente; si hay varias, A/B/C.
- **Nombre fuerte vs débil.** `score >= 0.5` = fuerte (paga en efectivo).
  `score < 0.5` pero prefijo/tokens ("Ale" -> "Ale Casagrande") = débil:
  muestra cliente/factura y pide **Confirmar/Cancelar**. Nunca paga a ciegas.
  Helpers: `isStrongNameMatch` / `isNameMatch` / `selectNameCandidates` en
  `voucher-matching.ts`.
- **La compuerta A/B sigue vigente.** "Ale pago en efectivo" (forma pelada)
  sigue preguntando A/B; no se relajó. Después del tap, el nombre débil se
  confirma. Para eliminarla habría que cambiar
  `classifyPaymentIntent`/`detectAmbiguity` y sus tests (decisión de producto).
- **Fuzzy solo sugiere.** "Martu" puntúa más alto para Marta (0.92) que para
  Martina (0.874); el backend devuelve 0 para "Martu"/"Marti"/"Mart". Se
  calcula Jaro-Winkler local sobre los clientes, se cruza con facturas
  pendientes y se confirma. Si no queda nada, se pide el monto.
- **Follow-up persistido.** `conversations.voucher_awaiting_match` (columna
  separada, TTL 5 min) guarda método/fecha/destino/nombre intentado. El próximo
  mensaje puede ser un monto puro o un nombre; un intent fuerte o "cancelar" lo
  limpia. No se usa `voucher_context` para no pisar `pending`.
- **Alias (Martu -> Martina) queda para fase 2.** El monto + fuzzy + confirmación
  cubre el caso sin tabla de alias. Si se repite, agregar `client_aliases`.

Origen: incidente 2026-10-29 (logs `router_logs` / `voucher_extractions`).

## 14. Regresión 2026-11-03: gate de nombre en la decisión de imagen

`17ea74c` (29/10) agregó una compuerta en la decisión final del pipeline de
imagen/PDF: con **UNA** sola factura `single` de saldo exacto, si el nombre
extraído no llegaba a `score >= 0.5`, quedaba en `ambiguous` y preguntaba
*"El nombre ... no coincide exactamente..."*.

**Casos reales (WhatsApp):**

| Comprobante | Factura | Saldo | Score nombre | Resultado |
|---|---|---|---|---|
| MARCELO EDUARDO LOPEZ ROGER (Galicia) | F-11043 · Marcelo | $158.000 | 0.475 | preguntaba |
| Cesar Adolfo Gutierrez Vasquez (MP) → Estacion De Servicio O3 Srl | F-11029 · Cesar Detalles | $581.000 | < 0.5 | preguntaba |

Ambos eran pagos válidos (el destino es un proveedor del taller y el pago
directo cancela la factura del cliente). Antes de `17ea74c` el pipeline los
pagaba directo.

**Fix (2026-11-03):** se revirtió la compuerta. En imagen/PDF,
`pool == 1` + `entry.type == 'single'` → `matched` directo; el nombre es
pista, no veto. El score queda en `debugInfo.decision.nameScore` para auditar.

**Qué sigue preguntando:** 2+ opciones (A/B/C), suma de facturas
(`multi_invoice`), sin candidatos (`no_match`) y monto no exacto (Fase 5).

**Tradeoff asumido:** un comprobante de terceros con el mismo monto exacto que
la única factura pendiente se paga sin confirmar (comportamiento previo a
`17ea74c`). Si aparecen pagos ajenos, revisar `debugInfo.decision.nameScore`
en `/voucher-debug`.

**No se tocó:** el path de **texto** (`processVoucherText`) mantiene la
confirmación para nombre débil y para transferencia; el voucher sigue fuera
del agente.

Origen: casos Marcelo/Cesar (WhatsApp, 2026-11-03) + regresión `17ea74c`.

## 15. Incidente 2026-11-03: "sí" tardío, pending vencido y el LLM mintiendo

Conversación real: el bot pregunta *"¿Es esa? Respondé 'sí' para confirmar"* a
las 11:23 (Marcelo) y a las 14:23 (Cesar). El usuario contesta **"sí" a las
14:57** — 3 h 34 min y 34 min después. El bot respondió *"Entendido. Tomo el
pago de $158.000,00 para Marcelo"* y **no registró nada**.

**Causa:** `VOUCHER_PENDING_TTL_MS` era de **30 minutos**. `loadVoucherContext`
descarta los pendientes vencidos, así que al llegar el "sí" ya no había
`pending`: el motor no mandó el mensaje a `processVoucherMessage` y el texto
cayó al **agente LLM**. El modelo vio en el historial "Respondé sí" y
improvisó *"Tomo el pago…"*; pero **los vouchers están fuera del agente** (no
tiene `registrar_pago_factura`), así que no escribió nada.

No era el "fallback determinístico → agente" (ese sólo corre si un handler no
respondió): era la rama normal del asistente, con un mensaje huérfano.

**Fix (2026-11-03), tres patas:**

1. **TTL 24 h + revalidación** (`voucher-context.ts`,
   `voucher-pipeline.ts`): el pending vive un día. Hasta 30 min
   (`VOUCHER_CONFIRM_FRESH_MS`) se aplica igual que siempre; de 30 min a 24 h
   `revalidateStaleInvoice()` relee la factura en FacBal antes de pagar — si
   ya no está pendiente o el saldo cambió, no paga y explica. Si FacBal falla,
   tampoco paga (mejor pedir el comprobante que arriesgar un pago duplicado).
2. **Marca de confirmación** (`conversations.voucher_confirm_marker`,
   migración 057): si el pending venció y llega un sí/letra, el **motor**
   responde en texto *"Esa confirmación ya no está activa…"* y limpia la
   marca. Nunca va al LLM. Vale también para el tap de [Confirmar]/[Cancelar].
3. **Guard de salida del agente** (`reply-guard.ts` + `prompts.ts`): bloquea
   *"Tomo el pago" / "registré el pago"* sin tool de escritura y lo reemplaza
   por *"No registré ningún pago…"*.
4. **Pending viejo no secuestra textos** (`voucherPendingStale`): con el TTL
   en 24 h, un "gracias" a las 20 h no se le manda al pipeline (si no le
   respondería *"No entendimos tu respuesta"*); sólo va lo que parece una
   respuesta real (letra/sí/nombre) y en ese caso el asistente calla.

**Tradeoff asumido:** un "sí" entre 30 min y 24 h paga si la factura sigue
igual (revalidada). Más allá de 24 h no se paga: se pide reenviar el
comprobante.

**Tests:** `engine.test.ts` (sí/letra huérfano → respuesta determinística;
marca vencida o pending vivo → no intercepta), `voucher-context.test.ts` (TTLs
y clasificación de la respuesta), `reply-guard.test.ts` (bloqueo del "Tomo el
pago").

Origen: WhatsApp 2026-11-03 (pagos de Marcelo $158.000 y Cesar $581.000
confirmados tarde) + TTL de 30 min introducido en `bacc20e` (2026-09-28).

## 16. Incidente 2026-12-08: baja de `gemini-2.5-flash` (404 OpenRouter)

Todos los comprobantes (imagen y PDF) fallaban con el mensaje genérico
*"Gracias por tu comprobante. No pudimos leerlo automáticamente."* y en
`/voucher-debug` / `voucher_extractions.error_message`:

`Extraction: OpenRouter respondió con error 404: google/gemini-2.5-flash
is no longer available on OpenRouter: no provider serves this model anymore.`

**Causa:** Google dio de baja `gemini-2.5-flash` el 01/12/2026. El default de
`VOUCHER_AI_MODEL` (`voucher-extraction.ts`, `extract-expense.ts`,
`voucher-pipeline.ts`, `ORDER_MODEL` en `parse-order.ts` /
`interpret-changes.ts`) seguía apuntando ahí. El `catch` de extracción lo
convierte en `no_match` genérico, por eso parecía "no lee comprobantes".

**Fix (2026-12-08):** default migrado a `google/gemini-3.5-flash-lite`
(reemplazo oficial Google/OpenRouter, verificado disponible). Mismo cambio en
`ORDER_MODEL` (pedidos) que usaba el mismo modelo dado de baja. `.env.local.example`
y docs (`architecture.md`, `vouchers.md`, `assistant-agent.md`) actualizados en el
mismo commit.

Origen: reporte WhatsApp 2026-12-08 (Mercado Pago N° 191825690143 + `attachment.pdf`
2 páginas) + fila `voucher_extractions` 02/12/2026 con error 404.
