import type { VoucherData } from './voucher-extraction'
import type { MatchVoucherCandidate, DestinationCandidate } from '../facbal/client'

export interface PendingVoucherItem {
  sourceMessageId: string
  extraction: VoucherData
  candidates: MatchVoucherCandidate[]
  bestDestination: DestinationCandidate | null
  mediaBase64: string
  mediaMimeType: string
  multiInvoice?: boolean
  /** Timestamp (ms) de creación; usado para expirar pendientes abandonados. */
  createdAt?: number
}

export interface PendingTextItem {
  text: string
  timestamp: number
}

/**
 * "No encontré facturas para Martu": se guarda el pago original (método,
 * fecha, destino) para que el próximo mensaje pueda ser el monto o el nombre
 * completo del cliente. TTL corto: una respuesta tardía no debe secuestrar
 * mensajes nuevos.
 */
export interface AwaitingClientMatch {
  metodoPago: 'Efectivo' | 'Transferencia'
  monto: number | null
  fecha: string | null
  destName: string | null
  /** Nombre que se intentó y no matcheó (ej. "Martu"). */
  attemptedName: string | null
  createdAt?: number | null
}

export interface VoucherContextState {
  pending: PendingVoucherItem[]
  pendingTexts: PendingTextItem[]
}

const PENDING_TEXT_TTL_MS = 60_000

/**
 * Un comprobante pendiente sin resolver por más de este tiempo se considera
 * abandonado y se descarta (evita que un pending viejo "secuestre" textos).
 *
 * 24 h (antes 30 min): la confirmación "¿Es esa? Respondé sí" no puede vencer
 * a los 30 minutos — el usuario responde tarde y, sin pending, el turno caía
 * al agente LLM, que contestaba "Tomo el pago…" sin registrar nada
 * (incidente 2026-11-03, `decisiones-y-gotchas.md` §15). Para que un pending
 * viejo no pague a ciegas, por encima de `VOUCHER_CONFIRM_FRESH_MS` se
 * **revalida** la factura antes de registrar (ver `voucher-pipeline.ts`).
 */
export const VOUCHER_PENDING_TTL_MS = 24 * 60 * 60 * 1000

/**
 * Ventana en la que una confirmación se honra sin revalidar (camino rápido,
 * igual que siempre). Más allá de esto el pipeline relee la factura en FacBal
 * antes de pagar.
 */
export const VOUCHER_CONFIRM_FRESH_MS = 30 * 60 * 1000

/**
 * "¿Es esa? Respondé sí": se pidió una confirmación de voucher y todavía no
 * llegó. Vive en `conversations.voucher_confirm_marker` (migración 057).
 *
 * Sirve para detectar un "sí" huérfano: si el pending ya venció, el webhook
 * responde en texto ("esa confirmación venció") en vez de mandar el mensaje al
 * agente LLM, que no tiene tool de voucher y termina mintiendo.
 */
export interface VoucherConfirmMarker {
  invoiceId: number | null
  numero: string | null
  cliente: string | null
  monto: number | null
  /** Timestamp (ms) en que se envió la pregunta de confirmación. */
  askedAt: number
}

/** TTL de la marca: igual al del pending. */
export const VOUCHER_CONFIRM_MARKER_TTL_MS = VOUCHER_PENDING_TTL_MS

/**
 * Respuestas determinísticas cuando llega un sí/no a una confirmación que ya
 * venció. Vive acá (y no en `engine.ts`) porque las usa el motor y también el
 * tap de los botones [Confirmar]/[Cancelar] en el webhook.
 */
export const VOUCHER_CONFIRM_EXPIRED_MSG =
  'Esa confirmación ya no está activa (venció). Reenviá el comprobante y lo registro de nuevo.'
export const VOUCHER_CONFIRM_EXPIRED_CANCEL_MSG =
  'Listo, no registré ningún pago. Si querés retomar, mandame de nuevo el comprobante.'

export function isConfirmMarkerFresh(
  marker: VoucherConfirmMarker | null | undefined,
  now = Date.now(),
  ttlMs = VOUCHER_CONFIRM_MARKER_TTL_MS,
): boolean {
  if (!marker || typeof marker.askedAt !== 'number') return false
  const delta = now - marker.askedAt
  // delta < 0 = reloj adelantado: no la tratamos como fresca.
  return delta >= 0 && delta <= ttlMs
}

/** ¿El usuario contestó con un sí pelado (no una letra ni un nombre)? */
const BARE_YES_RE =
  /^(si|sii|sip|dale|ok|okey|listo|confirmo|adelante|perfecto|bueno|eso|eso es|es esa|la misma|por supuesto|de una)$/
const BARE_NO_RE = /^(no|nop|cancelar|cancelo|mejor no|olvidalo|dejalo|ninguna|ninguno)$/

function bareReplyMatches(text: string, re: RegExp): boolean {
  const raw = (text || '').trim()
  if (!raw || /[?¿]/.test(raw)) return false
  const t = raw.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  return re.test(t)
}

/** ¿Contestó "sí" (o su equivalente) a una confirmación? */
export function isBareConfirmReply(text: string): boolean {
  return bareReplyMatches(text, BARE_YES_RE)
}

/** ¿Contestó "no"/"cancelar" a una confirmación? */
export function isBareCancelReply(text: string): boolean {
  return bareReplyMatches(text, BARE_NO_RE)
}

/** ¿Contestó con un sí/no pelado (no una letra ni un nombre)? */
export function isBareConfirmationReply(text: string): boolean {
  return isBareConfirmReply(text) || isBareCancelReply(text)
}

/**
 * ¿Es una respuesta corta típica de una confirmación? Sí/no pelado o una
 * sola letra (A, B, C…) de una lista de opciones.
 */
export function isConfirmationStyleReply(text: string): boolean {
  const t = (text || '').trim()
  if (isBareConfirmationReply(t)) return true
  return /^[a-z]$/i.test(t)
}

/** TTL del follow-up "¿me pasás el monto o el nombre completo?". */
export const VOUCHER_AWAITING_MATCH_TTL_MS = 5 * 60 * 1000

export function isAwaitingMatchFresh(
  state: AwaitingClientMatch | null | undefined,
  now = Date.now(),
): boolean {
  if (!state || typeof state.createdAt !== 'number') return false
  return now - state.createdAt <= VOUCHER_AWAITING_MATCH_TTL_MS
}


function emptyCtx(): VoucherContextState {
  return { pending: [], pendingTexts: [] }
}

/** Try to migrate an old single-item context to the new array format */
function tryMigrateOldContext(raw: unknown): VoucherContextState {
  if (!raw || typeof raw !== 'object') return emptyCtx()
  const obj = raw as Record<string, unknown>
  if (Array.isArray(obj.pending)) {
    const migrated = obj as unknown as VoucherContextState
    if (!Array.isArray(migrated.pendingTexts)) migrated.pendingTexts = []
    return migrated
  }
  // Detect old format: has pendingCandidates array
  if (Array.isArray(obj.pendingCandidates) && obj.pendingCandidates.length > 0) {
    const item: PendingVoucherItem = {
      sourceMessageId: (obj.sourceMessageId as string) || 'unknown',
      extraction: (obj.pendingExtraction as unknown as VoucherData) || {
        monto: null, fecha: null, referencia: null, banco: null,
        nombre_cliente: null, nombre_origen: null, nombre_destino: null,
        cbu_destino: null, cuit_destino: null,
      },
      candidates: obj.pendingCandidates as MatchVoucherCandidate[],
      bestDestination: null,
      mediaBase64: (obj.mediaBase64 as string) || '',
      mediaMimeType: (obj.mediaMimeType as string) || '',
    }
    return { pending: [item], pendingTexts: [] }
  }
  return emptyCtx()
}

export async function loadVoucherContext(
  db: import('@supabase/supabase-js').SupabaseClient,
  conversationId: string,
): Promise<VoucherContextState> {
  try {
    const { data } = await db
      .from('conversations')
      .select('voucher_context')
      .eq('id', conversationId)
      .maybeSingle()
    const raw = data?.voucher_context
    const ctx = tryMigrateOldContext(raw)
    // Expira pendientes abandonados (los creados antes de esta migración no
    // tienen createdAt: se conservan para no perder nada).
    const now = Date.now()
    const fresh = ctx.pending.filter(
      (p) => p.createdAt == null || now - p.createdAt <= VOUCHER_PENDING_TTL_MS,
    )
    if (fresh.length !== ctx.pending.length) {
      console.log('[voucher] pruning %d expired pending(s)', ctx.pending.length - fresh.length)
      ctx.pending = fresh
    }
    return ctx
  } catch {
    return emptyCtx()
  }
}

export async function saveVoucherContext(
  db: import('@supabase/supabase-js').SupabaseClient,
  conversationId: string,
  state: VoucherContextState,
): Promise<void> {
  try {
    // Sólo pending/pendingTexts: `voucher_awaiting_match` vive en su propia
    // columna y no debe pisarse con un read-modify-write del contexto.
    await db
      .from('conversations')
      .update({
        voucher_context: {
          pending: state.pending,
          pendingTexts: state.pendingTexts,
        },
      })
      .eq('id', conversationId)
  } catch (err) {
    console.error('[voucher] save context error:', err)
  }
}

export async function addPendingVoucher(
  db: import('@supabase/supabase-js').SupabaseClient,
  conversationId: string,
  item: PendingVoucherItem,
): Promise<void> {
  try {
    item.createdAt = item.createdAt ?? Date.now()
    await db.rpc('voucher_append_pending', {
      conv_id: conversationId,
      new_item: item as unknown as Record<string, unknown>,
    })
    // Marca de "confirmación pedida": si el pending vence y llega un "sí"
    // huérfano, el webhook responde en texto en vez de mandarlo al agente LLM
    // (que no tiene tool de voucher y terminaría mintiendo).
    const first = item.candidates?.[0] ?? null
    await saveConfirmMarker(db, conversationId, {
      invoiceId: first?.invoice_id ?? null,
      numero: first?.numero_factura ?? null,
      cliente: first?.cliente_nombre ?? null,
      monto: item.extraction?.monto ?? first?.saldo_pendiente ?? null,
      askedAt: item.createdAt,
    })
  } catch (err) {
    console.error('[voucher] add pending error:', err)
  }
}

export async function removePendingVoucher(
  db: import('@supabase/supabase-js').SupabaseClient,
  conversationId: string,
  sourceMessageId: string,
): Promise<void> {
  try {
    await db.rpc('voucher_remove_pending', {
      conv_id: conversationId,
      msg_id: sourceMessageId,
    })
    // La marca sigue a la cola: si queda otro pending, apunta a ese; si no
    // queda ninguno, se limpia para no responder "venció" sin motivo.
    const ctx = await loadVoucherContext(db, conversationId)
    const next = ctx.pending[0]
    await saveConfirmMarker(
      db,
      conversationId,
      next
        ? {
            invoiceId: next.candidates?.[0]?.invoice_id ?? null,
            numero: next.candidates?.[0]?.numero_factura ?? null,
            cliente: next.candidates?.[0]?.cliente_nombre ?? null,
            monto: next.extraction?.monto ?? next.candidates?.[0]?.saldo_pendiente ?? null,
            askedAt: next.createdAt ?? Date.now(),
          }
        : null,
    )
  } catch (err) {
    console.error('[voucher] remove pending error:', err)
  }
}

export async function pushPendingText(
  db: import('@supabase/supabase-js').SupabaseClient,
  conversationId: string,
  text: string,
): Promise<void> {
  const ctx = await loadVoucherContext(db, conversationId)
  ctx.pendingTexts.push({ text, timestamp: Date.now() })
  // Keep only last 5 and prune expired
  const cutoff = Date.now() - PENDING_TEXT_TTL_MS
  ctx.pendingTexts = ctx.pendingTexts.filter((t) => t.timestamp > cutoff).slice(-5)
  await saveVoucherContext(db, conversationId, ctx)
}

export async function consumePendingText(
  db: import('@supabase/supabase-js').SupabaseClient,
  conversationId: string,
): Promise<string | null> {
  const ctx = await loadVoucherContext(db, conversationId)
  const cutoff = Date.now() - PENDING_TEXT_TTL_MS
  const valid = ctx.pendingTexts.filter((t) => t.timestamp > cutoff)
  if (valid.length === 0) return null
  const first = valid[0]
  ctx.pendingTexts = ctx.pendingTexts.filter((t) => t !== first)
  await saveVoucherContext(db, conversationId, ctx)
  return first.text
}

export async function clearVoucherContext(
  db: import('@supabase/supabase-js').SupabaseClient,
  conversationId: string,
): Promise<void> {
  await saveConfirmMarker(db, conversationId, null)
  return saveVoucherContext(db, conversationId, { pending: [], pendingTexts: [] })
}

/**
 * Carga el follow-up "¿me pasás el monto o el nombre completo?" de la columna
 * `voucher_awaiting_match`. Si la migración 055 no corrió (o el estado venció)
 * devuelve null sin romper el webhook.
 */
export async function loadAwaitingMatch(
  db: import('@supabase/supabase-js').SupabaseClient,
  conversationId: string,
): Promise<AwaitingClientMatch | null> {
  try {
    const { data } = await db
      .from('conversations')
      .select('voucher_awaiting_match')
      .eq('id', conversationId)
      .maybeSingle()
    const raw = data?.voucher_awaiting_match as AwaitingClientMatch | null
    if (!isAwaitingMatchFresh(raw)) return null
    return raw
  } catch {
    return null
  }
}

export async function saveAwaitingMatch(
  db: import('@supabase/supabase-js').SupabaseClient,
  conversationId: string,
  state: Omit<AwaitingClientMatch, 'createdAt'>,
): Promise<void> {
  try {
    await db
      .from('conversations')
      .update({
        voucher_awaiting_match: {
          ...state,
          createdAt: Date.now(),
        },
      })
      .eq('id', conversationId)
  } catch (err) {
    console.error('[voucher] save awaiting match error:', err)
  }
}

export async function clearAwaitingMatch(
  db: import('@supabase/supabase-js').SupabaseClient,
  conversationId: string,
): Promise<void> {
  try {
    await db
      .from('conversations')
      .update({ voucher_awaiting_match: null })
      .eq('id', conversationId)
  } catch (err) {
    console.error('[voucher] clear awaiting match error:', err)
  }
}

/** Lee la marca de "confirmación pedida" (columna propia, migración 057). */
export async function loadConfirmMarker(
  db: import('@supabase/supabase-js').SupabaseClient,
  conversationId: string,
): Promise<VoucherConfirmMarker | null> {
  try {
    const { data } = await db
      .from('conversations')
      .select('voucher_confirm_marker')
      .eq('id', conversationId)
      .maybeSingle()
    const raw = data?.voucher_confirm_marker as VoucherConfirmMarker | null
    if (!raw || typeof raw.askedAt !== 'number') return null
    return raw
  } catch {
    return null
  }
}

/**
 * Guarda (o limpia con `null`) la marca. Columna aparte a propósito: no se
 * toca `voucher_context`, cuyos pendientes se manejan con RPCs atómicas.
 */
export async function saveConfirmMarker(
  db: import('@supabase/supabase-js').SupabaseClient,
  conversationId: string,
  marker: VoucherConfirmMarker | null,
): Promise<void> {
  try {
    await db
      .from('conversations')
      .update({ voucher_confirm_marker: marker })
      .eq('id', conversationId)
  } catch (err) {
    console.error('[voucher] save confirm marker error:', err)
  }
}
