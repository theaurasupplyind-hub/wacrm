# Arquitectura de Bots — wacrm

> Documento de arquitectura del ecosistema de bots del fork. Estado: **actual**.
> Documentos relacionados:
> - Voucher: [`vouchers.md`](./vouchers.md) · Voice Orders: [`voice-orders.md`](./archive/voice-orders.md)
> - Históricos: [`archive/README.md`](./archive/README.md)
>
> ⚠️ **Nota de estado (2026-10):** el pipeline de **Voice Orders / pedidos**
> (`src/lib/voice-orders/*`, `handleVoiceText`, `processTextOrder`,
> `createPresupuesto`, `/api/budget-image`, `hasPendingVoice`) **ya no existe en
> el código**. Esto se refiere al módulo `src/lib/voice-orders/*` y sus rutas
> antiguas, no al handler actual de `src/lib/pedidos/`: `BotIntent` sí contempla
> `pedido` y esa ruta sigue documentada en §6. La sección 2 y `voice-orders.md`
> quedan como referencia histórica; la sección 6 describe el dispatch vigente.
> Lo que sí está vivo: Flows, Voucher
> (imagen/texto), Gastos, Asistencia y el asistente conversacional.

## Visión General del Ecosistema

```
┌─────────────────────────────────────────────────────────────┐
│                     wacrm (Next.js 16)                      │
 │  ┌──────────────────────────────────────────────────────┐   │
 │  │                 WhatsApp Webhook                      │   │
 │  │   POST /api/whatsapp/webhook ← Meta Cloud API        │   │
 │  └──────────┬───────────────────────────────────────────┘   │
 │             │                                               │
 │    ┌────────┴────────┐                                      │
 │    │ Motor de turno  │  src/lib/bot/engine.ts → planTurn   │
 │    │ (puro) + router │  clarify → decideDispatch → acciones│
 │    └──┬──┬──┬──┬──┬──┘                                      │
 │       │  │  │  │  │                                         │
 │  ┌────┘  │  │  │  └──────────┐                              │
 │  │   ┌───┘  │  └──────┐      │                              │
 │  ▼   ▼      ▼         ▼      ▼                              │
 │ ┌──┐ ┌──┐ ┌──────┐ ┌────┐ ┌──────┐ ┌────────┐              │
 │ │Pe│ │As│ │Vou-  │ │Pe- │ │Flows │ │Gastos  │              │
 │ │di│ │is│ │cher  │ │di- │ │Engine│ │/Expense│              │
 │ │do│ │te│ │      │ │do* │ │      │ │        │              │
 │ └──┘ └──┘ └──┬───┘ └┬───┘ └──────┘ └────┬───┘              │
│              │       │                    │                  │
│              ▼       ▼                    ▼                  │
│     ┌──────────────────────────────────────┐                 │
│     │        facbal/client.ts            │ ← API Key auth   │
│     └──────────────┬───────────────────────┘                 │
└────────────────────┼─────────────────────────────────────────┘
                     │
                     ▼
┌──────────────────────────────────────────────────────────────┐
│          backend_gal (FastAPI — Render.com)                  │
│  https://api-bastidores.onrender.com                        │
│  Endpoints: /invoices, /clients, /products, /payments,      │
│  /expenses, /expense-categories...                          │
└──────────┬───────────────────────────────────────────────────┘
           │
           ▼
┌──────────────────────────────────────────────────────────────┐
│          galv2-tauri (Tauri + Svelte 5 Desktop App)         │
│  Consume la misma API backend_gal                           │
└──────────────────────────────────────────────────────────────┘
```

---

## 1. Chatbot Bastidores GAL (DESHABILITADO)

**Estado:** ❌ `CHATBOT_ENABLED = false` en `src/lib/ai/chatbot.ts:20`

**Propósito:** Bot de pedidos por WhatsApp para Bastidores GAL. Entiende solicitudes de productos, calcula precios, arma carrito y confirma pedidos.

### Archivos clave

| Archivo | Rol |
|---------|-----|
| `src/lib/ai/chatbot.ts` | Orchestrador principal (~1190 líneas, verificado 2026-10) |
| `src/lib/ai/chatbot-logger.ts` | Logger de auditoría |
| `src/lib/ai/cart-state.ts` | Estado del carrito (interfaces, CRUD) |
| `src/lib/ai/conversation-flow.ts` | Máquina de estados (confirmar/derivar/continuar) |
| `src/lib/ai/handoff-rules.ts` | Reglas de derivación a humano (regex + LLM) |
| `src/lib/ai/build-invoice-payload.ts` | Construye payload para crear factura |
| `src/lib/facbal/client.ts` | Cliente API para backend_gal |

### Por qué está deshabilitado

El refactor planificado en `archive/refactor-chatbot.md` quedó incompleto. Esta
implementación monolítica/reglas+LLM es legado y permanece deshabilitada. El
asistente conversacional y el handler actual de pedidos están separados; no
reactivar `chatbot.ts` como atajo para modificar esos flujos.

### Base de datos (Supabase migrations)

| Migration | Tabla/Columna | Propósito |
|-----------|---------------|-----------|
| `032_chatbot_logs.sql` | `chatbot_logs` | Traza de auditoría |
| `033_order_context.sql` | `conversations.order_context` (JSONB) | Estado del carrito |
| `034_chatbot_pending_batches.sql` | `chatbot_pending_batches` | Debounce de 8s para mensajes fragmentados |

---

## 2. Voice Orders / Bot de pedidos (RETIRADO)

**Estado:** ⚠️ Retirado del código vigente (nota 2026-10). El documento
[`voice-orders.md`](./archive/voice-orders.md) queda como referencia histórica; no
asumir que sus rutas o capacidades siguen desplegadas.

**Propósito histórico:** tomar pedidos por voz o texto vía WhatsApp, resolver
precios y crear presupuestos/facturas. Esa descripción ya no representa el
pipeline activo.

> El documento [`voice-orders.md`](./archive/voice-orders.md) describe el módulo
> anterior y se conserva solo como referencia histórica.

### Base de datos

| Migration | Tabla/Columna | Propósito |
|-----------|---------------|-----------|
| `035_voice_context.sql` | `conversations.voice_context` (JSONB) | Estado entre mensajes (variantes pendientes, client name, invoice) |

---

## 3. Voucher Processing (ACTIVO)

**Estado:** ✅ Activo

**Propósito:** Cuando un cliente envía imagen/PDF de un comprobante de pago por WhatsApp, extrae los datos vía IA (visión), los empareja con facturas pendientes en FacBal/backend_gal mediante un pipeline de fases con pool de candidatos, y registra el pago automáticamente cuando hay match confiable. También acepta pagos reportados **por texto** (sin imagen), usando el monto o el nombre como ancla y confirmando cuando el match es débil.

> Documento dedicado con la spec de matching + pipeline actual:
> **[`vouchers.md`](./vouchers.md)** — también existe una descripción en inglés
> de la implementación en [`docs/voucher-flow.md`](../voucher-flow.md).

### Archivos clave

| Archivo | Rol |
|---------|-----|
| `src/lib/ai/voucher-pipeline.ts` | Orquestador: descarga media → extracción → fases → decisión → staging → pago |
| `src/lib/ai/voucher-extraction.ts` | OpenRouter multimodal (`google/gemini-3.5-flash-lite`) → JSON estructurado |
| `src/lib/ai/voucher-matching.ts` | Helpers: `montoDistance`, `findExactClientSumMatches`, thresholds, `isNameMatch` / `isStrongNameMatch` / `selectNameCandidates` |
| `src/lib/text/similarity.ts` | Jaro-Winkler para sugerencias fuzzy de clientes |
| `src/lib/ai/voucher-context.ts` | Estado multi-turn en `conversations.voucher_context` + `voucher_awaiting_match` |
| `src/lib/facbal/client.ts` | `matchVoucherByName`, `findClientMatchesFuzzy`, `createVoucherReview`, `registrarPago` |
| `src/app/(dashboard)/voucher-debug/page.tsx` | Dashboard de debug con timeline por fase |

### Variables de entorno

| Variable | Requerida | Default | Uso |
|----------|-----------|---------|-----|
| `OPENROUTER_API_KEY` | Sí | — | Extracción IA |
| `VOUCHER_AI_MODEL` | No | `google/gemini-3.5-flash-lite` | Override del modelo |
| `FACBAL_API_URL` | Sí | — | backend_gal |
| `FACBAL_API_KEY` | Sí | — | Header `X-API-Key` |

### Base de datos

| Migration | Tabla / columna | Propósito |
|-----------|-----------------|-----------|
| `031_voucher_extractions.sql` | `voucher_extractions` | Auditoría de cada extracción |
| `040_voucher_context.sql` | `conversations.voucher_context` | Estado multi-turn (pending + buffer de texto) |
| `041_voucher_debug_info.sql` | `voucher_extractions.debug_info` | Timeline de fases para debug UI |
| `042_voucher_match_status_multi_invoice.sql` | CHECK + `multi_invoice` | Distinguir multi_invoice de ambiguous en DB |
| `043_voucher_atomic_pending.sql` | RPCs `voucher_append_pending` / `voucher_remove_pending` | Fix de race condition en pendientes simultáneos |
| `055_voucher_awaiting_match.sql` | `conversations.voucher_awaiting_match` | Follow-up "¿monto o nombre?" del voucher por texto |

### Voucher por texto (sin imagen)

`processVoucherText` maneja los pagos reportados por texto. Dos caminos:

- **Con monto** (`"me pagaron 422000 en efectivo"`): `engine.ts` acepta
  `monto + método` sin nombre (`hasVoucherAnchor`); el monto es el ancla
  (Fase 1). Si hay una sola factura, confirma el cliente; si hay varias, A/B/C.
- **Sin monto** (`"Martu pagó en efectivo"`): busca por nombre
  (`selectNameCandidates`: score o prefijo/tokens). Nombre fuerte + efectivo
  paga directo; nombre débil o transferencia confirma. Sin match exacto,
  `findClientMatchesFuzzy` (Jaro-Winkler) sugiere clientes, los cruza con sus
  facturas pendientes y confirma; si no queda nada, guarda
  `voucher_awaiting_match` y pide el monto o el nombre completo.

**Confirmación:** los matches débiles/sin nombre/transfer/fuzzy guardan un
pending (`text/efectivo` o `text/transferencia`) y envían Confirmar/Cancelar;
nunca se paga a ciegas. **Confirmación tardía:** el pending vive **24 h**;
hasta 30 min se aplica sin revalidar, de 30 min a 24 h se revalida la factura
en FacBal antes de pagar, y si venció el "sí" se responde en texto con
`voucher_confirm_marker` (migración 057) — nunca se manda al agente LLM.
**Follow-up:** `voucher_awaiting_match` (TTL 5 min,
columna separada) acepta un monto puro o un nombre; un intent fuerte o
"cancelar" lo limpia. Spec completa en [`vouchers.md`](./vouchers.md#voucher-por-texto-sin-imagen)
y [`decisiones-y-gotchas.md`](./decisiones-y-gotchas.md) §15.

---

## 4. Flows Engine (ACTIVO)

**Estado:** ✅ Activo — feature nativa de wacrm

**Propósito:** Bot builder visual sin código.

### Archivos clave

| Archivo | Rol |
|---------|-----|
| `src/lib/flows/engine.ts` | Motor de ejecución de flujos |
| `src/lib/flows/meta-send.ts` | Funciones de envío (text, buttons, list, media) |
| `src/lib/flows/types.ts` | Tipos de nodos y flujos |

### Prioridad en webhook

**#1** — Se ejecuta antes que cualquier otro sistema. Si un flujo consume el mensaje, suprime AI Auto-Reply y el dispatch del motor de turno (gastos/asistencia/voucher/pedido/asistente).

---

## 5. AI Auto-Reply (ACTIVO)

**Estado:** ✅ Activo — configurable por cuenta (bring-your-own-key)

**Propósito:** Respuestas automáticas por IA a mensajes de clientes usando OpenAI o Anthropic.

### Archivos clave

| Archivo | Rol |
|---------|-----|
| `src/lib/ai/auto-reply.ts` | Dispatch |
| `src/lib/ai/generate.ts` | Generador de respuestas |
| `src/lib/ai/context.ts` | Builder de contexto de conversación |
| `src/lib/ai/knowledge.ts` | Búsqueda en base de conocimiento |
| `src/lib/ai/providers/` | Implementaciones de proveedores (OpenAI, Anthropic) |

**Nota:** Sistema **completamente separado** del chatbot de Bastidores. Usa su propia config de IA por cuenta, no OpenRouter.

---

## 6. Webhook y asistente conversacional (actual)

```text
POST /api/whatsapp/webhook
  ├─ Lifecycle/status de Meta; persistir mensaje y resolver remitente/cuenta
  ├─ Gate bot_allowed_numbers para las funciones internas
  ├─ Confirmaciones interactivas y pendientes (gastos/asistencia/voucher/pedido)
  ├─ Imágenes/PDF de remitentes autorizados → pipeline de voucher
  ├─ Audio → transcripción; luego comparte el flujo de texto
  ├─ Comandos cancelar/reiniciar
  ├─ extractBotMessage() → UnifiedExtraction + contexto pendiente
  └─ MOTOR DE TURNO (src/lib/bot/engine.ts → planTurn, función pura)
       ├─ clarify (expired/resolve/cancel/supersede/reask/ask)
       ├─ decideDispatch() → dominio
       ├─ Planner LLM (opcional; ver Fases 3-5 abajo)
       │    ├─ shadow: sólo registra en router_logs/bot_traces (no cambia nada)
       │    └─ on + ASSISTANT_PLANNER_DOMAINS: conduce el turno; `reconcilePlans`
       │         aplica guardrails (vouchers congelados, pendientes, policy)
       └─ acciones por dominio → el adapter las materializa en bgTasks:
            ├─ gasto/multi_expense → handler de gastos
            ├─ asistencia_*       → handler de asistencia
            ├─ voucher            → flujo de voucher (pass-through, congelado)
            ├─ pedido             → cotización preview o creación explícita
            └─ factura/consulta/conversación → asistente
  ├─ Fallback determinístico → agente con tools (ver abajo)
  │    ├─ handler sin respuesta / error → agente con retryContext
  │    └─ reintento tras callejón sin salida → agente directo (retryContext)
  ├─ Assistant branch → runAssistantForWebhook() (fire-and-forget)
  │    └─ historial + KB + estado/extracción → loop de tool-calling
  │         si no genera texto o falla → fallback a AI Auto-Reply
  ├─ Fallback de respuesta / Flows fallback (si FLOWS_ENABLED=true)
  ├─ Automations
  └─ dispatchWebhookEvent()
```

**La orquestación de texto está centralizada en el motor de turno** (`src/lib/bot/engine.ts`): contextos → extracción → clarify → router → acciones. `route.ts` quedó como **adapter delgado** que hace el I/O (aplica `clear_context`/`save_clarify`, envía y dispara los handlers dentro de los `bgTasks` que ve `after()`).

El **planner LLM es opt-in** y default `off`: no reemplaza al router determinístico salvo que se habilite por dominio. Los handlers siguen siendo la autoridad de negocio (validaciones, confirmaciones y efectos de gastos, asistencia, vouchers y pedidos).

### Fallback determinístico → agente con tools

El determinístico sigue siendo la primera y única autoridad del happy path. El
agente entra **sólo** cuando el determinístico no resolvió, o cuando el usuario
reintenta tras un callejón sin salida:

| Disparador | Cuándo | Qué recibe el agente |
|---|---|---|
| **Sin respuesta** | El handler devuelve `handled:false`, falla o no envía mensaje (`replied:false`) | `retryContext` con el dominio intentado + estado fresco |
| **Reintento** | `bot_last_turn` quedó en `declined` / `no_reply` / `error` / `replied_dead_end` y el mensaje siguiente llega dentro del TTL | Contexto del mensaje anterior fallido + el actual |

Guardrails:
- **No hay takeover** si hay un pendiente activo (order/clarify/voucher/gasto/asistencia) o si el mensaje nuevo trae un intent fuerte (`alta`/`media`) de un dominio: el determinístico conserva la prioridad.
- **No hay doble mensaje**: el fallback solo corre si `replied:false`.
- **Vouchers congelados**: nunca entran al fallback ni al retry.
- **Escrituras**: el agente de fallback usa las mismas tools → gate de efectos, `pending-confirm`, `bot_write_log` y máximo 1 escritura/turno. `ASSISTANT_FALLBACK_WRITES=false` lo deja en lectura (no expone tools de escritura ni ejecuta pendientes).
- **Humano asignado**: `runAssistantForWebhook` bloquea el turno; el fallback no responde por encima de una persona.
- **Observabilidad**: `dispatchReason=assistant_retry` / `assistant_fallback`, `conversations.bot_last_turn` (último desenlace) y la misma traza `bot_traces`/`router_logs` por `message_id`.

##### Rollout del fallback

| Env | Uso | Default |
|---|---|---|
| `ASSISTANT_FALLBACK_DOMAINS` | Dominios habilitados (csv: `expense,attendance,pedido`) | `expense,attendance`; `off`/vacío lo apaga |
| `ASSISTANT_FALLBACK_RETRY_TTL_MS` | Ventana para considerar reintento | `600000` (10 min) |
| `ASSISTANT_FALLBACK_WRITES` | `false` = fallback sólo lectura | `true` |



### Motor de turno y planner (Fases 1-5)

- **Motor puro** (`src/lib/bot/engine.ts`): `planTurn(state) → TurnPlan { dispatchedTo, dispatchReason, extraction, actions }`. Sin I/O ni Supabase.
- **Policy** (`src/lib/bot/policy.ts`): tope de escrituras por turno (`maxWritesPerTurn = 1`), el texto de toda escritura es el del usuario (nunca el del modelo) y dedupe dentro del turno.
- **Planner** (`src/lib/bot/planner.ts`): reusa `buildAgentMessages` + `agentToolDefinitions`; propone `TurnAction`s y **nunca ejecuta**.
- **Reconciliación** (`reconcilePlans`): decide determinístico vs planner con guardrails — planner caído, clarify pendiente o **vouchers** → gana el determinístico; dominio no habilitado → determinístico; pendiente multi-turno con otro dominio → determinístico; escrituras del planner requieren `ASSISTANT_PLANNER_WRITES=true`.
- **Vouchers congelados**: nunca entran al planner.

##### Rollout por env

| Env | Uso | Default |
|---|---|---|
| `ASSISTANT_AGENT_PLANNER` | `off` \| `shadow` \| `on` | `off` |
| `ASSISTANT_PLANNER_DOMAINS` | Dominios que el planner conduce (csv: `assistant,pedido,expense,attendance`) | vacío |
| `ASSISTANT_PLANNER_WRITES` | Habilita escrituras del planner (`true`/`false`) | `false` |
| `PLANNER_MODEL` | Modelo del planner | cae a `ASSISTANT_MODEL` |

Sugerido: `shadow` (mide) → `on` + `assistant` (lectura) → `+pedido` → `+expense` → `+attendance` → `ASSISTANT_PLANNER_WRITES=true`. Ver `planner_shadow` en `router_logs.debug_info` para coincidencia y falsos positivos.


El flujo de pedido trata una pregunta de disponibilidad/precio como cotización
de solo lectura y ofrece convertirla en presupuesto. Una orden explícita de
creación inicia el flujo formal, con confirmación antes de escribir. Usa los
defaults existentes (`Retira`, sin fecha, sin descuento) y no usa ni guarda el
teléfono interno del remitente como teléfono/nombre del cliente. `cancelar` y
`reiniciar` limpian también `order_context`.

##### Vocabulario del catálogo (fuente única)

```
src/lib/catalog/
├── vocabulary.ts   # getVocabulary(accountId, db): refs + rules + glosario, cache 5 min
│                   # mentionsProduct / mentionsCatalogTerm / mentionsRuleName
│                   # buildVocabularyPromptBlock (prompt del LLM)
└── defaults.ts     # DEFAULT_CATEGORIA (fuente única del default de categoría)
```

- Alimenta **gates de clasificación** (`bot/router`, `bot-llm/fallback`,
  `pedidos/intent`, `expenses/parse-expense`) y **prompts** (`parseOrder`,
  `interpretQuoteChanges`, `extractBotMessage`): agregar un producto, variante o
  regla en el panel cambia el comportamiento **sin tocar código**.
- **Siempre se carga con `db`** (incluye `order_glossary`); cualquier edición del
  glosario invalida la cache de la cuenta. Invariantes en
  [`decisiones-y-gotchas.md`](./decisiones-y-gotchas.md) §12.
- Si FacBal falla, los gates caen a las listas históricas de código (fail-open).

##### Base de datos del motor y observabilidad

| Migración | Objeto | Propósito |
|---|---|---|
| `045_bot_debug_logs.sql` | `router_logs` (+ `attendance_extractions`) | Traza de ruteo/extractor |
| `046_ai_config_assistant_enabled.sql` | `ai_config.assistant_enabled` | Kill switch del asistente |
| `047_clarify_context.sql` | `conversations.clarify_context` (JSONB) | Estado multi-turn del clarify |
| `048_bot_traces.sql` | `bot_traces` | Traza de flujo por productor |
| `049_drop_voice_context.sql` | drop `conversations.voice_context` | Retiro de Voice Orders |
| `050_bot_allowed_numbers.sql` | `bot_allowed_numbers` | Whitelist de números del bot |
| `051_order_glossary.sql` | `order_glossary` | Glosario de términos de pedido |
| `052_bot_write_log.sql` | `bot_write_log` | Ledger de escrituras (undo 24 h) |
| `053_bot_failure_traces.sql` | `bot_failure_traces` | Fallos para el loop semanal |
| `054_bot_pending_confirms.sql` | `bot_pending_confirms` | Confirmaciones pendientes |
| `055_voucher_awaiting_match.sql` | `conversations.voucher_awaiting_match` | Follow-up "monto o nombre" del voucher por texto |
| `056_conversation_bot_last_turn.sql` | `conversations.bot_last_turn` (JSONB) | Desenlace del último turno (fallback/reintento) |
| `057_voucher_confirm_marker.sql` | `conversations.voucher_confirm_marker` (JSONB) | Marca de "confirmación de voucher pedida" (¿Es esa? / ¿Confirmás?) para responder en texto un "sí" huérfano en vez de mandarlo al agente |

### Contexto del agente

- `buildConversationContext()` carga mensajes de texto recientes desde
  `messages` (20 por defecto; configurable con `AI_CONTEXT_MESSAGE_LIMIT`).
- `buildAgentMessages()` conserva los roles `user`/`assistant`, limita el
  historial a 20 mensajes incluido el actual y evita duplicar el mensaje
  entrante.
- El webhook pasa `UnifiedExtraction` y `buildBotContextText()` como pistas; el
  texto original y las respuestas de las herramientas son la fuente de verdad.
- Los estados pendientes de gastos, asistencia, vouchers, pedidos y clarify
  siguen en contextos separados. Aún no existe una memoria resumida/unificada
  entre conversaciones.

### Herramientas y modelo

El **registro único** de herramientas vive en
`src/lib/bot-assistant/tool-registry.ts` (`agentToolDefinitions()`); cualquier
otra lista es orientativa. Hoy expone **18 tools**:

- **Lectura:** `consultar_facturas`, `listar_gastos`, `buscar_proveedores`,
  `buscar_empleados`, `listar_categorias`, `buscar_productos`,
  `consultar_asistencia`, `consultar_estado_pedido`,
  `consultar_confirmaciones_pendientes`, `consultar_ultima_escritura`.
- **Cotización:** `cotizar_pedido` (preview; no crea).
- **Escritura** (delegada a los handlers que confirman): `registrar_gasto`,
  `registrar_asistencia`, `editar_gasto`, `eliminar_gasto`,
  `eliminar_asistencia`, `deshacer_ultima_operacion` (undo 24 h).
- **Ayuda:** `pedir_ayuda`.
- **Vouchers:** siguen en su pipeline separado y **no** se exponen como tool.

El agente selecciona herramientas por OpenRouter; los handlers ejecutan la
operación. El fallback puede correr en **sólo lectura**
(`ASSISTANT_FALLBACK_WRITES=false`): `agentToolDefinitions({ includeWrites:false })`
no expone las tools de escritura y el runtime igual bloquea cualquier llamada a
una `write`.

| Env | Uso | Default actual |
|---|---|---|
| `OPENROUTER_API_KEY` | API del extractor y agente | — |
| `EXTRACTOR_MODEL` | Extracción/ruteo | `google/gemini-2.5-flash-lite` |
| `ASSISTANT_MODEL` | Agente y redacción | default de `openrouter.ts`: `google/gemini-2.5-flash-lite` |
| `ASSISTANT_TOOLS_ENABLED` | Desactiva el loop si vale `false` | Habilitado si no vale `false` |
| `VOUCHER_AI_MODEL` | Extracción multimodal de vouchers/gastos | `google/gemini-3.5-flash-lite` |

**Piloto pendiente:** probar `deepseek/deepseek-v4.1-flash` por OpenRouter en
`ASSISTANT_MODEL` y `EXTRACTOR_MODEL`; mantener `VOUCHER_AI_MODEL` en Gemini
hasta evaluar el conjunto de comprobantes. No consta aplicado en Vercel ni
validado en producción.


---

## 7. Conexión con backend_gal (FacBal API)

**URL:** `https://api-bastidores.onrender.com`
**Auth:** `X-API-Key` header (desde `FACBAL_API_KEY` env var)
**Cliente:** `src/lib/facbal/client.ts`

### Endpoints del backend

La tabla conserva integraciones históricas de pedidos; para las herramientas
que el agente ofrece hoy, la fuente de verdad es `src/lib/bot-assistant/tool-registry.ts`
y el cliente `src/lib/facbal/client.ts`.

| Endpoint | Usado por (vigente) |
|----------|---------------------|
| `GET /invoices/pending-by-phone?telefono=` | Voucher (`matchVoucherByName`) |
| `POST /payments` | Voucher |
| `GET /clients` | Pedidos (`src/lib/pedidos/`) |
| `POST /clients` | Pedidos (`src/lib/pedidos/`) |
| `GET /products/search?q=` | Pedidos (catálogo) |
| `GET /products/suggest-price?q=` | Pedidos (cotización) |
| `POST /products/bulk-price` | Cliente FacBal conservado; el motor nuevo de pedidos no lo usa |
| `GET /price-list-images` | Legado (`chatbot.ts` deshabilitado) |
| `GET /price-list-images/{id}/view` | Legado (`chatbot.ts` deshabilitado) |
| `POST /invoices` | Pedidos (`src/lib/pedidos/`, creación con confirmación) |
| `GET /expense-categories` | Expense Bot |
| `POST /expense-categories` | Expense Bot / FacGal |
| `POST /expenses` | Expense Bot / FacGal |
| `GET /expenses` | Expense Bot / FacGal |
| `GET /expenses/summary` | Expense Bot / FacGal |
| `POST /attendance` | Asistencia Bot (upsert por empleado + día; acepta `exit_time`) |
| `GET /attendance` | Asistencia Bot (filtros `employee_id`, `month`, `date`; devuelve `exit_time`) |

### Endpoints adicionales del ecosistema

- `GET /providers` / `POST /providers` / `POST /providers/movements` — proveedores y movimientos
- `GET /employees` / `POST /employees/payments` — empleados y pagos

---

## 8. Conexión con galv2-tauri

**Relación:** `galv2-tauri` es una **aplicación de escritorio Tauri** (Svelte 5 + Rust) independiente que **comparte el mismo `backend_gal`** (FacBal API). No se conecta directamente a `wacrm`.

### Puntos de integración

- Misma base de datos PostgreSQL (NeonDB) compartida vía `backend_gal`
- `build-invoice-payload.ts:30` — comentario referencia que `buildItemDescription` genera descripciones "like galv2-tauri uses"
- Ambos sistemas comparten el mismo API key para `backend_gal`
- Voice Orders (retirado en 2026-10) proponía una pantalla de confirmación en `galv2-tauri`; el flujo vigente de pedidos (`src/lib/pedidos/`) confirma por WhatsApp antes de escribir (ver §6).

### Print Agent en galv2-tauri

`galv2-tauri` tiene su propio sistema autónomo: un **Print Agent** (`src-tauri/src/print_agent.rs`) que:

- Polling cada 10s a `GET /print-jobs/pending?station_id={id}`
- Descarga e imprime PDFs automáticamente
- Envía heartbeats cada 5min
- **No tiene relación con wacrm** — es un sistema separado

---

## 9. Resumen de IA (estado actual)

| Sistema | Proveedor | Modelo | Propósito |
|---------|-----------|--------|-----------|
| Extractor/ruteo del bot interno | OpenRouter (`EXTRACTOR_MODEL`) | `google/gemini-2.5-flash-lite` por defecto | Intent + campos estructurados |
| Agente conversacional | OpenRouter (`ASSISTANT_MODEL`) | `google/gemini-2.5-flash-lite` por defecto | Selección de herramientas + respuesta |
| Voucher / extracción multimodal de gasto | OpenRouter (`VOUCHER_AI_MODEL`) | `google/gemini-3.5-flash-lite` | Imagen/PDF |
| Transcripción de audio | OpenRouter | `openai/whisper-1` | Transcripción cuando aplica |
| AI Auto-Reply | OpenAI/Anthropic | Configurable por cuenta | Respuestas automáticas |

> DeepSeek V4.1 Flash es un piloto propuesto para agente y extractor, no un
> modelo confirmado como desplegado. El chatbot legado de `chatbot.ts` sigue
> deshabilitado y no representa al asistente productivo. Tabla canónica de
> modelos/envs: [`assistant-agent.md`](./assistant-agent.md) § Modelos y configuración.

---

## 10. Expense Bot / Gastos (ACTIVO)

**Estado:** ✅ Activo — registro de egresos multimodal desde WhatsApp.

**Propósito:** Permitir registrar cualquier egreso de la fábrica/negocio directamente desde WhatsApp (texto, audio, imagen o PDF) y mantener los datos sincronizados entre wacrm, backend_gal y galv2-tauri (FacGal).

### Principios de diseño

1. **No se borran datos existentes.** Se usan tablas nuevas (`expense_categories`, `expenses` en backend_gal) y se migró el histórico desde `movimientos_proveedor` y `pagos_empleados` sin eliminarlos.
2. **Tablas de proveedores y empleados se mantienen.** `proveedores` y `empleados` siguen siendo la fuente de verdad de esas entidades. `movimientos_proveedor` y `pagos_empleados` se vinculan con `expenses` mediante `expense_id`.
3. **Categorías dinámicas.** El bot puede crear categorías automáticamente si no existen y avisar al usuario.
4. **Acceso por número autorizado.** El bot interno se limita a números activos
   en `bot_allowed_numbers`; los demás contactos siguen por Flows/AI Auto-Reply.
5. **Reutiliza infraestructura existente.** Transcribe audio con Whisper (`src/lib/audio/transcribe.ts`, `openai/whisper-1` vía OpenRouter) y lee comprobantes con Gemini Vision (mismo modelo de Voucher).

### Parser de montos

- Anclaje a palabras de dinero (`pagué $X`, `costo X`, `gasté X`, `transferí X`, ...) con ventana de oración que corta solo en puntos no numéricos; dentro de la ventana se elige el número más grande (excluye días/cantidades chicas de la descripción).
- Sufijos `mil` / `k` / `m` → ×1000 ("18 mil" → 18000).
- Formatos AR (`$18.000,00`) y US (`18,000.00`), decimales con coma o punto según contexto.
- Si el monto no queda anclado a una keyword, el parser marca `amountAmbiguous: true` (monto dudoso).

### Confirmación por ambigüedad

El bot **auto-guarda cuando todo está claro** (como antes) y solo pide confirmación interactiva cuando hay **ambigüedad**:

- el monto del parser es dudoso (`amountAmbiguous`);
- la categoría fue creada automáticamente (nueva);
- el proveedor/empleado no matcheó con ninguna entidad conocida.

En esos casos envía un preview (`buildExpensePreview`) con botones **[✅ Confirmar] [✏️ Corregir] [❌ Cancelar]** y guarda `expense_context.stage = 'confirming'`. El tap se intercepta en el webhook **antes** de Flows:

- ✅ Confirmar → ejecuta + audita (`expense_extractions`) + confirmación final.
- ✏️ Corregir → vuelve a `collecting` y pregunta qué campo (monto o categoría).
- ❌ Cancelar → limpia el contexto.

### Archivos clave en wacrm

```
src/lib/expenses/
├── index.ts              # Entry point: processExpenseMessage()
├── types.ts              # Expense, ExpenseCategory, ParsedExpense
├── parse-expense.ts      # Parser de texto a gasto estructurado
├── transcribe-expense.ts # Reutiliza Whisper para audio
├── extract-expense.ts    # Reutiliza Gemini para imagen/PDF
├── execute-expense.ts    # Pipeline FacBal: categoría/proveedor/empleado
├── confirm-expense.ts    # Envía resumen y botones por WhatsApp
├── fuzzy-match.ts        # Match categorías/proveedores/empleados
└── context.ts            # Estado multi-turno
```

### Base de datos (Supabase migrations)

| Migration | Tabla/Columna | Propósito |
|-----------|---------------|-----------|
| `036_expense_context.sql` | `conversations.expense_context` (JSONB) | Estado multi-turn (gasto pendiente de confirmación/corrección) |
| `037_expense_extractions.sql` | `expense_extractions` | Auditoría de cada extracción del bot |

> Las tablas `expense_categories` y `expenses` viven en **backend_gal**, no en wacrm.

---

## 11. Asistencia Bot / Llegada y salida (ACTIVO)

**Estado:** ✅ Activo — registro de llegadas, salidas y estados desde WhatsApp.

**Propósito:** Registrar la asistencia diaria de empleados directamente desde WhatsApp contra `backend_gal` (tabla `asistencias`, una fila por empleado + día).

### Mensajes soportados

- **Llegada** — keywords `llegó/llego/llegue/llegada` + hora ("llegó juan a las 8:30", "juan llegó a las 8:30"). Marca `TARDE-HH:MM` contra `entry_time` + `late_threshold` del empleado.
- **Salida** — keywords `salgo/sale/salí/salida/me voy/me fui/terminé/me retiro/chau/se fue` + hora ("me voy a las 17:00", "juan se fue a las 17:00"). Guarda `exit_time` sin pisar el `status` de llegada y avisa si difiere del horario esperado del empleado.
- **Estados** — `vacaciones`, `licencia`, `ausente` (guarda el status directamente).

### Reglas de secuencia y dedupe

1. **Salida sin llegada previa ese día** → se rechaza ("Primero registrá su llegada").
2. **Segunda llegada el mismo día** → NO se sobrescribe a ciegas: pregunta con botones **[✅ Corregir hora] [❌ No tocar]** (✅ sobrescribe recomputando `TARDE-`; ❌ no toca).
3. **Empleado no encontrado o sin nombre** → multi-turno: guarda contexto (`attendance_context`) y pregunta "¿De quién es?"; el próximo texto reintenta `searchEmployees`.

### Archivos clave en wacrm

```
src/lib/attendance/
├── index.ts              # Entry point: processAttendanceMessage()
├── parse-attendance.ts   # Parser texto → llegada/salida/estado + nombre
├── context.ts            # Estado multi-turno (attendance_context)
└── parse-attendance.test.ts
```

### Base de datos

| Migration | Tabla/Columna | Propósito |
|-----------|---------------|-----------|
| `044_attendance_context.sql` | `conversations.attendance_context` (JSONB) | Estado multi-turn (empleado pendiente, corrección de hora) |

> El campo `asistencias.exit_time` se agrega en **backend_gal** (`main.py`, modelo `Attendance` + ALTER de startup). `GET /attendance` acepta filtro `date` y devuelve `exit_time`.

### Routing en el webhook

- Las respuestas a los botones de corrección se interceptan **antes** de `dispatchInboundToFlows` y se marcan como consumidas.
- Un texto mientras hay asistencia pendiente (empleado a resolver o botón esperando) se rutea al bot de asistencia con prioridad sobre el intent del mensaje (pendiente multi-turno en `decideDispatch`).

---

## 12. Mejoras Propuestas / Roadmap (actualizado 2026-10, post-motor)

> El roadmap anterior (router regex 3 niveles, mejoras Voice Orders) quedó
> superado por el motor de turno puro (`src/lib/bot/engine.ts`) + planner LLM
> opt-in (ver §6 y [`decisiones-y-gotchas.md`](./decisiones-y-gotchas.md) §9).

### Corto plazo
1. **Planner LLM:** medir `shadow` en `router_logs.debug_info.planner_shadow` → `on` + `assistant` → `+pedido` → `+expense` → `+attendance` → `ASSISTANT_PLANNER_WRITES=true`. Vouchers siempre congelados.
2. **Filtrado del disparo del pipeline de vouchers** — no procesar cualquier imagen; solo comprobantes probables (gate por caption/keywords/contexto).
3. **Pedidos:** el motor de precios de galv2 ya está portado ([`plan-presupuestos-por-bot.md`](./archive/plan-presupuestos-por-bot.md), implementado): vive en `src/lib/precios/` + `src/lib/pedidos/`. No reintroducir `voice-orders`.
4. **Piloto DeepSeek** (`ASSISTANT_MODEL`/`EXTRACTOR_MODEL`) en Preview con comparativa rioplatense/clasificación/latencia/coste; mantener `VOUCHER_AI_MODEL` en Gemini.

### Mediano plazo
5. **Webhook de FacBal hacia wacrm** — en lugar de polling, que FacBal notifique cambios.
6. **Sincronización bidireccional** entre wacrm y galv2-tauri para evitar conflictos.
7. **Dashboard en galv2-tauri** para monitorear pedidos entrantes desde wacrm.

### Largo plazo
8. **Manejo de cola de impresión** desde wacrm (actualmente solo en galv2-tauri Print Agent).
9. **Notificaciones push** desde wacrm a galv2-tauri para nuevos pedidos.
