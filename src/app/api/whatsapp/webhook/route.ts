import { NextResponse, after } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { decrypt, encrypt, isLegacyFormat } from '@/lib/whatsapp/encryption'
import { getMediaUrl, downloadMedia } from '@/lib/whatsapp/meta-api'
import { normalizePhone } from '@/lib/whatsapp/phone-utils'
import { findExistingContact, isUniqueViolation } from '@/lib/contacts/dedupe'
import { verifyMetaWebhookSignature } from '@/lib/whatsapp/webhook-signature'
import { runAutomationsForTrigger } from '@/lib/automations/engine'
import { dispatchInboundToFlows } from '@/lib/flows/engine'
import { dispatchInboundToAiReply } from '@/lib/ai/auto-reply'
import { processVoucherMessage, processVoucherText, VOUCHER_CONFIRM_ID, VOUCHER_CANCEL_ID } from '@/lib/ai/voucher-pipeline'
import { dispatchWebhookEvent } from '@/lib/webhooks/deliver'
import { extractBotMessage } from '@/lib/bot-llm/extract-bot-message'
import { transcribeAudio, type TranscribeLog } from '@/lib/audio/transcribe'
import { buildBotContextText } from '@/lib/bot-llm/context'
import type { UnifiedExtraction } from '@/lib/bot-llm/types'
import { processExpenseMessage, processExpenseConfirmReply, looksLikeExpense, loadExpenseContext, clearExpenseContext } from '@/lib/expenses'
import { getVocabulary, type BotVocabulary } from '@/lib/catalog/vocabulary'
import {
  processAttendanceMessage,
  processAttendanceConfirmReply,
  looksLikeAttendance,
  loadAttendanceContext,
  clearAttendanceContext,
} from '@/lib/attendance'
import { loadVoucherContext, pushPendingText, clearVoucherContext, loadAwaitingMatch, clearAwaitingMatch, loadConfirmMarker, saveConfirmMarker, isConfirmationStyleReply, isConfirmMarkerFresh, VOUCHER_CONFIRM_EXPIRED_MSG, VOUCHER_CONFIRM_EXPIRED_CANCEL_MSG, VOUCHER_CONFIRM_FRESH_MS } from '@/lib/ai/voucher-context'
import { engineSendText, engineSendInteractiveButtons } from '@/lib/flows/meta-send'
import { PENDING_CONTEXT_TTL_MS } from '@/lib/bot/router'
import { planTurn, reconcilePlans } from '@/lib/bot/engine'
import { getPlannerDomains, plannerWritesEnabled } from '@/lib/bot/policy'
import { getPlannerMode, runPlanner, runPlannerShadow, compareShadow, recordPlannerShadow } from '@/lib/bot/planner'
import type { TurnAction } from '@/lib/bot/actions'
import { isPhoneAllowed } from '@/lib/bot/whitelist'
import { classifyContextCommand, handleContextCommand } from '@/lib/bot/context-command'
import { loadClarifyContext, saveClarifyContext, clearClarifyContext } from '@/lib/bot-llm/clarify-context'
import { runAssistantForWebhook } from '@/lib/bot-assistant/production'
import {
  assistantOutcomeToStatus,
  buildFallbackContext,
  buildRetryContext,
  isDeadEndReply,
  isRetryWorthy,
  isStrongIntentForRetry,
  parseLastTurn,
  saveLastTurn,
  shouldFallback,
  shouldTakeoverRetry,
  type HandlerOutcome,
  type LastTurn,
} from '@/lib/bot/turn-outcome'
import { detectFailureSignal } from '@/lib/bot-assistant/failure-detect'
import { logFailureSignal } from '@/lib/bot-assistant/failure-trace'
import { processPedidoMessage } from '@/lib/pedidos'
import { loadOrderContext, isOrderContextActive, isResumableQuote, clearOrderContext, getStaleQuote } from '@/lib/pedidos/context'
import { buildBotTrace } from '@/lib/bot-trace/build-trace'
import { recordBotTrace } from '@/lib/bot-trace/record'
import {
  handleTemplateWebhookChange,
  isTemplateWebhookField,
} from '@/lib/whatsapp/template-webhook'

// The `after()` callback in POST runs within this route's max duration.
// Inbound processing can fan out to per-media Meta verification calls, so
// give it headroom beyond the platform default (Vercel clamps this to the
// plan's ceiling). Tune as needed.
export const maxDuration = 60

// Lazy-initialized to avoid build-time crash when env vars are missing
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let _adminClient: any = null
function supabaseAdmin() {
  if (!_adminClient) {
    _adminClient = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!
    )
  }
  return _adminClient
}

interface WhatsAppMessage {
  id: string
  from: string
  timestamp: string
  type: string
  text?: { body: string }
  image?: { id: string; mime_type: string; caption?: string }
  video?: { id: string; mime_type: string; caption?: string }
  document?: { id: string; mime_type: string; filename?: string; caption?: string }
  audio?: { id: string; mime_type: string }
  sticker?: { id: string; mime_type: string }
  location?: { latitude: number; longitude: number; name?: string; address?: string }
  reaction?: { message_id: string; emoji: string }
  /**
   * Set when the customer taps a button or list row on an interactive
   * message we sent. `button_reply.id` / `list_reply.id` is whatever id
   * we put on the button/row when sending — the Flows engine uses this
   * to advance the per-contact run.
   */
  interactive?: {
    type: 'button_reply' | 'list_reply'
    button_reply?: { id: string; title: string }
    list_reply?: { id: string; title: string; description?: string }
  }
  /** Present when the customer swipe-replies to one of our messages. */
  context?: { id: string }
}

interface WhatsAppWebhookEntry {
  id: string
  changes: Array<{
    value: {
      messaging_product: string
      metadata: {
        display_phone_number: string
        phone_number_id: string
      }
      contacts?: Array<{
        profile: { name: string }
        wa_id: string
      }>
      messages?: WhatsAppMessage[]
      statuses?: Array<{
        id: string
        status: string
        timestamp: string
        recipient_id: string
      }>
    }
    field: string
  }>
}

// GET - Webhook verification
export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url)
    const mode = searchParams.get('hub.mode')
    const challenge = searchParams.get('hub.challenge')
    const verifyToken = searchParams.get('hub.verify_token')

    if (mode !== 'subscribe' || !challenge || !verifyToken) {
      return NextResponse.json(
        { error: 'Missing verification parameters' },
        { status: 400 }
      )
    }

    // Fetch all whatsapp configs to check verify tokens
    const { data: configs, error: configError } = await supabaseAdmin()
      .from('whatsapp_config')
      .select('id, verify_token')

    if (configError || !configs) {
      console.error('Error fetching configs for verification:', configError)
      return NextResponse.json(
        { error: 'Verification failed' },
        { status: 403 }
      )
    }

    // Check if any config's verify_token matches. Also collect the
    // matching row so we can opportunistically upgrade its token to
    // GCM if it was still in the legacy CBC format.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let matchedConfig: any = null
    for (const config of configs) {
      if (!config.verify_token) continue
      try {
        if (decrypt(config.verify_token) === verifyToken) {
          matchedConfig = config
          break
        }
      } catch {
        // Malformed / wrong-key token row — skip it and keep checking.
      }
    }

    if (matchedConfig) {
      // Fire-and-forget GCM upgrade. Safe to run on every subscribe
      // since it's a no-op once the column is already GCM.
      if (isLegacyFormat(matchedConfig.verify_token)) {
        void supabaseAdmin()
          .from('whatsapp_config')
          .update({ verify_token: encrypt(verifyToken) })
          .eq('id', matchedConfig.id)
          .then(({ error }: { error: unknown }) => {
            if (error) {
              console.warn(
                '[webhook] verify_token GCM upgrade failed:',
                (error as { message?: string })?.message ?? error,
              )
            }
          })
      }
      // Return challenge as plain text
      return new Response(challenge, {
        status: 200,
        headers: { 'Content-Type': 'text/plain' },
      })
    }

    return NextResponse.json(
      { error: 'Verification token mismatch' },
      { status: 403 }
    )
  } catch (error) {
    console.error('Error in webhook GET verification:', error)
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    )
  }
}

// POST - Receive messages
export async function POST(request: Request) {
  // Read raw body first so we can HMAC-verify the exact bytes Meta
  // signed. request.json() would re-encode and break the signature.
  const rawBody = await request.text()
  const signature = request.headers.get('x-hub-signature-256')

  if (!verifyMetaWebhookSignature(rawBody, signature)) {
    // 401 (not 200) — we want Meta's delivery dashboard to show failures
    // loudly if a misconfiguration causes signatures to stop matching,
    // rather than silently eating events.
    console.warn('[webhook] rejected request with invalid signature')
    return NextResponse.json({ error: 'Invalid signature' }, { status: 401 })
  }

  let body: { entry?: WhatsAppWebhookEntry[] }
  try {
    body = JSON.parse(rawBody)
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
  }

  // Process AFTER the response so we ack Meta within their ~20s timeout
  // (a slow ack triggers Meta retries + duplicate inserts), while still
  // guaranteeing the work runs to completion.
  //
  // This MUST use `after()` rather than a detached `processWebhook(body)`
  // promise: on serverless platforms (we run on Vercel) the function can
  // be frozen or terminated the moment the response is sent, so a floating
  // promise's DB writes are not guaranteed to finish. That dropped a
  // non-deterministic *subset* of inbound messages — contacts/conversations
  // were created but the message insert never landed, leaving conversations
  // that show in the inbox with an empty thread, and no logs to explain it
  // (see issue #301). `after()` hands the callback to the runtime, which
  // keeps the function alive until it resolves (within the route's
  // maxDuration).
  after(async () => {
    try {
      await processWebhook(body)
    } catch (error) {
      console.error('Error processing webhook:', error)
    }
  })

  return NextResponse.json({ status: 'received' }, { status: 200 })
}

async function processWebhook(body: { entry?: WhatsAppWebhookEntry[] }) {
  if (!body.entry) return

  for (const entry of body.entry) {
    for (const change of entry.changes) {
      // Template-lifecycle events (status / quality / components
      // updates from Meta) come in on a different change.field and
      // have a different value shape — route them through the
      // dedicated handler. Skip the messaging branches below so we
      // don't try to read message-shaped fields off a template event.
      if (isTemplateWebhookField(change.field)) {
        await handleTemplateWebhookChange(
          { field: change.field, value: change.value as unknown },
          supabaseAdmin(),
        )
        continue
      }

      const value = change.value

      // Handle status updates
      if (value.statuses) {
        for (const status of value.statuses) {
          await handleStatusUpdate(status)
        }
      }

      // Handle incoming messages
      if (!value.messages || !value.contacts) continue

      const phoneNumberId = value.metadata.phone_number_id

      // Find user's config by phone_number_id. `.single()` returns
      // PGRST116 for both 0 rows AND ≥2 rows — distinguish them so
      // operators see the real cause in logs. ≥2 rows shouldn't happen
      // post-migration 013 (UNIQUE constraint), but a row created
      // before the constraint, or a race, would still surface here.
      const { data: configRows, error: configError } = await supabaseAdmin()
        .from('whatsapp_config')
        .select('*')
        .eq('phone_number_id', phoneNumberId)

      if (configError) {
        console.error(
          'Error fetching whatsapp_config for phone_number_id:',
          phoneNumberId,
          configError
        )
        continue
      }

      if (!configRows || configRows.length === 0) {
        console.error('No config found for phone_number_id:', phoneNumberId)
        continue
      }

      if (configRows.length > 1) {
        console.error(
          `Multiple configs (${configRows.length}) found for phone_number_id:`,
          phoneNumberId,
          '— inbound message dropped. Resolve duplicates so each number maps to a single account.',
          'Account owners:',
          configRows.map((r: { account_id: string; user_id: string }) => `${r.account_id} (admin ${r.user_id})`)
        )
        continue
      }

      const config = configRows[0]

      const decryptedAccessToken = decrypt(config.access_token)

      const bgTasks: Promise<void>[] = []

      for (let i = 0; i < value.messages.length; i++) {
        const message = value.messages[i]
        const contact = value.contacts?.[i] || value.contacts?.[0]
        if (!contact) {
          console.error('[webhook] inbound message without contact payload, skipped:', message?.id)
          continue
        }

        await processMessage(
          message,
          contact,
          // Tenancy — drives every contact / conversation lookup
          // and the engines' active-row dispatch.
          config.account_id,
          // Audit / sender-of-record — used as the user_id on row
          // inserts that need it for NOT NULL FK compliance. Always
          // the admin who saved the WhatsApp config.
          config.user_id,
          decryptedAccessToken,
          bgTasks
        )
      }

      await Promise.allSettled(bgTasks)
    }
  }
}

// The happy-path status ladder — pending → sent → delivered → read →
// replied. Webhook replays must never regress a recipient back down
// this ladder.
//
// `failed` is NOT on this ladder. It's a terminal side branch that is
// only valid from the early states (pending / sent) — once Meta has
// delivered or the user has read or replied, a later "failed" status
// event is a bug in Meta's pipeline or a spoof attempt and must be
// ignored.
const RECIPIENT_STATUS_LADDER = [
  'pending',
  'sent',
  'delivered',
  'read',
  'replied',
] as const

function ladderLevel(s: string): number {
  const idx = (RECIPIENT_STATUS_LADDER as readonly string[]).indexOf(s)
  return idx < 0 ? -1 : idx
}

/**
 * Can a recipient transition from `current` to `incoming`?
 *   - Along the ladder, only forward moves are allowed.
 *   - `failed` is accepted only from `pending` or `sent`; it's refused
 *     once the recipient has reached any of the success states.
 */
function isValidStatusTransition(current: string, incoming: string): boolean {
  if (incoming === 'failed') {
    return current === 'pending' || current === 'sent'
  }
  if (current === 'failed') {
    return false // failed is terminal
  }
  const ci = ladderLevel(current)
  const ii = ladderLevel(incoming)
  if (ii < 0) return false // unknown incoming status
  if (ci < 0) return true // unknown current — accept anything on the ladder
  return ii > ci
}

async function handleStatusUpdate(status: {
  id: string
  status: string
  timestamp: string
  recipient_id: string
}) {
  // 1) Mirror onto messages (legacy behavior) — Meta's status values
  //    already match the CHECK constraint on messages.status. No
  //    `.select()`: message_id is NOT unique (migration 009 — Meta ids
  //    repeat across numbers), so this updates 0..N rows and must not
  //    assume a single row.
  const { error: msgErr } = await supabaseAdmin()
    .from('messages')
    .update({ status: status.status })
    .eq('message_id', status.id)

  if (msgErr) {
    console.error('Error updating message status:', msgErr)
  }

  // Webhook fan-out for this status change happens at the END of this
  // handler (after the broadcast mirror below), so a slow subscriber
  // endpoint can't delay the broadcast_recipients update.

  // 2) Mirror onto broadcast_recipients via whatsapp_message_id
  //    (added in migration 003). The aggregate trigger on
  //    broadcast_recipients re-derives the parent broadcast's
  //    sent/delivered/read/failed counts automatically.
  const tsIso = new Date(parseInt(status.timestamp) * 1000).toISOString()

  const { data: recipient, error: recFetchErr } = await supabaseAdmin()
    .from('broadcast_recipients')
    .select('id, status')
    .eq('whatsapp_message_id', status.id)
    .maybeSingle()

  if (recFetchErr) {
    console.error('Error fetching broadcast recipient:', recFetchErr)
  } else if (
    recipient &&
    // Guard transitions — forward-only on the success ladder, and
    // `failed` only from pre-delivered states.
    isValidStatusTransition(recipient.status, status.status)
  ) {
    const update: Record<string, unknown> = { status: status.status }
    if (status.status === 'sent' && !('sent_at' in update)) update.sent_at = tsIso
    if (status.status === 'delivered') update.delivered_at = tsIso
    if (status.status === 'read') update.read_at = tsIso

    const { error: recUpdateErr } = await supabaseAdmin()
      .from('broadcast_recipients')
      .update(update)
      .eq('id', recipient.id)

    if (recUpdateErr) {
      console.error('Error updating broadcast recipient status:', recUpdateErr)
    }
  }

  // 3) Webhook fan-out for messages we store (inbox / API sends).
  //    Runs last so a slow subscriber can't delay the mirrors above.
  //    Bounded to one row (message_id isn't unique) purely to resolve
  //    the owning account for delivery.
  const { data: msgRow } = await supabaseAdmin()
    .from('messages')
    .select('conversation_id, conversations(account_id)')
    .eq('message_id', status.id)
    .limit(1)
    .maybeSingle()

  if (msgRow) {
    const conv = msgRow.conversations as { account_id: string } | null
    const accountId = conv?.account_id
    if (accountId) {
      await dispatchWebhookEvent(
        supabaseAdmin(),
        accountId,
        'message.status_updated',
        {
          whatsapp_message_id: status.id,
          conversation_id: msgRow.conversation_id,
          status: status.status,
        }
      )
    }
  }
}

/**
 * If an inbound message's sender is on a still-unreplied
 * broadcast_recipients row, flip it to `replied` so the reply count
 * advances on the parent broadcast.
 *
 * Runs on a best-effort basis — failures here must not break the
 * main inbound-message flow, so errors are swallowed with a log.
 */
async function flagBroadcastReplyIfAny(accountId: string, contactId: string) {
  try {
    // Most recent outbound broadcast in this account that hasn't
    // been replied to yet. Account-scoped so a shared inbox reply
    // marks the broadcast as replied regardless of which teammate
    // sent it.
    const { data: recs, error } = await supabaseAdmin()
      .from('broadcast_recipients')
      .select('id, status, broadcast_id, broadcasts!inner(account_id)')
      .eq('contact_id', contactId)
      .eq('broadcasts.account_id', accountId)
      .in('status', ['sent', 'delivered', 'read'])
      .order('created_at', { ascending: false })
      .limit(1)

    if (error || !recs || recs.length === 0) return

    const row = recs[0]
    const { error: updErr } = await supabaseAdmin()
      .from('broadcast_recipients')
      .update({ status: 'replied', replied_at: new Date().toISOString() })
      .eq('id', row.id)

    if (updErr) {
      console.error('Error marking broadcast recipient replied:', updErr)
    }
  } catch (err) {
    console.error('flagBroadcastReplyIfAny failed:', err)
  }
}

/**
 * Resolve a Meta-side message_id into the matching internal UUID, scoped
 * to one conversation. Returns null when we never received the parent
 * (e.g. a swipe-reply to a message older than this CRM install).
 */
async function lookupInternalIdByMetaId(
  metaId: string,
  conversationId: string
): Promise<string | null> {
  const { data, error } = await supabaseAdmin()
    .from('messages')
    .select('id')
    .eq('message_id', metaId)
    .eq('conversation_id', conversationId)
    .maybeSingle()
  if (error) {
    console.error('[webhook] lookupInternalIdByMetaId failed:', error.message)
    return null
  }
  return data?.id ?? null
}

/**
 * Persist an inbound reaction. WhatsApp reactions are not new messages —
 * they're per-(target, actor) state. We upsert / delete on
 * `message_reactions`, never write a row into `messages`.
 *
 * Best-effort: a missing parent (we never received it) is logged and
 * skipped so the webhook still acks 200 to Meta.
 */
async function handleReaction(
  message: WhatsAppMessage,
  conversationId: string,
  contactId: string
) {
  const reaction = message.reaction
  if (!reaction?.message_id) return

  const targetInternalId = await lookupInternalIdByMetaId(
    reaction.message_id,
    conversationId
  )
  if (!targetInternalId) {
    console.warn(
      '[webhook] reaction target message not found; skipping',
      reaction.message_id
    )
    return
  }

  // Empty emoji = removal (per Meta's Cloud API spec).
  if (!reaction.emoji) {
    const { error: delError } = await supabaseAdmin()
      .from('message_reactions')
      .delete()
      .eq('message_id', targetInternalId)
      .eq('actor_type', 'customer')
      .eq('actor_id', contactId)
    if (delError) {
      console.error('[webhook] reaction delete failed:', delError.message)
    }
    return
  }

  const { error: upsertError } = await supabaseAdmin()
    .from('message_reactions')
    .upsert(
      {
        message_id: targetInternalId,
        conversation_id: conversationId,
        actor_type: 'customer',
        actor_id: contactId,
        emoji: reaction.emoji,
      },
      { onConflict: 'message_id,actor_type,actor_id' }
    )
  if (upsertError) {
    console.error('[webhook] reaction upsert failed:', upsertError.message)
  }
}

// ─── Attendance helpers ───

async function handleAttendanceMessage(args: {
  text: string
  accountId: string
  userId: string
  conversationId: string
  contactId: string
  messageId?: string | null
  extraction?: UnifiedExtraction
}): Promise<HandlerOutcome> {
  try {
    const result = await processAttendanceMessage({
      db: supabaseAdmin(),
      text: args.text,
      accountId: args.accountId,
      userId: args.userId,
      conversationId: args.conversationId,
      contactId: args.contactId,
      messageId: args.messageId,
    }, args.extraction)
    if (result.handled) {
      console.log('[attendance] handled conversation=%s employee=%s', args.conversationId, result.employeeName)
      // El handler envía su propia respuesta (texto/botones) o resuelve el
      // turno; no hay flag `replied`, así que `handled` es la mejor señal.
      return { handled: true, replied: true, text: null }
    }
    return { handled: false, replied: false }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.error('[attendance] handler error:', msg)
    return { handled: false, replied: false, error: msg }
  }
}

async function handleAttendanceConfirmReply(args: {
  replyId: string
  accountId: string
  userId: string
  conversationId: string
  contactId: string
  messageId?: string | null
}): Promise<boolean> {
  try {
    const result = await processAttendanceConfirmReply(
      {
        db: supabaseAdmin(),
        text: '',
        accountId: args.accountId,
        userId: args.userId,
        conversationId: args.conversationId,
        contactId: args.contactId,
        messageId: args.messageId,
      },
      args.replyId,
    )
    if (result.handled) {
      console.log('[attendance] confirm reply handled conversation=%s reply=%s', args.conversationId, args.replyId)
      return true
    }
    return false
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.error('[attendance] confirm reply handler error:', msg)
    return false
  }
}

// ─── Expense helpers ───

async function handleExpenseMessage(args: {
  messageType: 'text' | 'audio' | 'image' | 'document'
  text?: string | null
  mediaId?: string | null
  mimeType?: string | null
  messageId?: string | null
  accessToken: string
  senderPhone: string
  senderName: string
  accountId: string
  userId: string
  conversationId: string
  contactId: string
  extraction?: UnifiedExtraction
}): Promise<HandlerOutcome> {
  try {
    const result = await processExpenseMessage({
      db: supabaseAdmin(),
      messageType: args.messageType,
      text: args.text,
      mediaId: args.mediaId,
      mimeType: args.mimeType,
      messageId: args.messageId,
      accessToken: args.accessToken,
      senderPhone: args.senderPhone,
      senderName: args.senderName,
      accountId: args.accountId,
      userId: args.userId,
      conversationId: args.conversationId,
      contactId: args.contactId,
    }, args.extraction)
    if (result.handled) {
      console.log('[expense] handled conversation=%s expenseId=%s', args.conversationId, result.expenseId)
      const guarded = await garantirRespuestaGasto(args, result)
      // Traza veraz: el terminal depende del resultado REAL del handler
      // (respondido / sin respuesta / error), no del dispatch optimista.
      await recordExpenseOutcome(
        args,
        result.error ? 'error' : result.replied || guarded ? 'replied' : 'no_reply',
        result.error ?? null,
      )
      return {
        handled: true,
        replied: !!(result.replied || guarded),
        text: result.text ?? null,
        error: result.error ?? null,
        wrote: result.expenseId != null,
      }
    }
    // El router despachó a gastos pero el handler declinó: la traza debe
    // decirlo (antes quedaba sin terminal y parecía atendido).
    await recordExpenseOutcome(args, 'no_reply')
    return { handled: false, replied: false }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.error('[expense] handler error:', msg)
    await recordExpenseOutcome(args, 'error', msg)
    return { handled: false, replied: false, error: msg }
  }
}

/**
 * Registra el terminal real del turno de gastos en la traza. El webhook ya
 * grabó el path/extracción con `includeTerminal:false`; esto es lo que
 * enciende "Respondido" sólo cuando de verdad hubo respuesta, y expone
 * "Sin respuesta"/"Error" en `/bot-flow` cuando falló.
 */
async function recordExpenseOutcome(
  args: {
    messageId?: string | null
    messageType: string
    text?: string | null
    accountId: string
    userId: string
    conversationId: string
    contactId: string
  },
  finalStatus: 'replied' | 'no_reply' | 'error',
  errorMessage: string | null = null,
): Promise<void> {
  try {
    await recordBotTrace(
      buildBotTrace({
        messageId: args.messageId ?? `expense-${args.conversationId}-${Date.now()}`,
        producer: 'expense',
        conversationId: args.conversationId,
        contactId: args.contactId,
        accountId: args.accountId,
        source: args.messageType,
        rawText: args.text ?? null,
        messageType: args.messageType,
        dispatchedTo: 'expense',
        finalStatus,
        errorMessage,
      }),
    )
  } catch (err) {
    console.error('[expense] trace record error:', err)
  }
}

async function handleExpenseConfirmReply(args: {
  replyId: string
  accessToken: string
  senderPhone: string
  senderName: string
  accountId: string
  userId: string
  conversationId: string
  contactId: string
}): Promise<boolean> {
  try {
    const result = await processExpenseConfirmReply(
      {
        db: supabaseAdmin(),
        messageType: 'text',
        text: '',
        accessToken: args.accessToken,
        senderPhone: args.senderPhone,
        senderName: args.senderName,
        accountId: args.accountId,
        userId: args.userId,
        conversationId: args.conversationId,
        contactId: args.contactId,
      },
      args.replyId,
    )
    if (result.handled) {
      console.log('[expense] confirm reply handled conversation=%s reply=%s', args.conversationId, args.replyId)
      await garantirRespuestaGasto(args, result)
      return true
    }
    return false
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.error('[expense] confirm reply handler error:', msg)
    return false
  }
}

/**
 * Garantía anti-silencio: si el handler de gastos marcó el turno como
 * atendido pero nunca envió un mensaje (ramas que devolvían `text` sin
 * `sendTextResponse`, o fallo silencioso del backend), enviamos aquí el texto
 * para que el usuario nunca quede sin respuesta. Deja traza en consola para
 * diagnóstico.
 */
async function garantirRespuestaGasto(
  args: {
    accessToken: string
    senderPhone: string
    senderName: string
    accountId: string
    userId: string
    conversationId: string
    contactId: string
  },
  result: { replied?: boolean; text?: string },
): Promise<boolean> {
  if (result.replied || !result.text) return false
  console.warn(
    '[expense] NO-REPLY GUARD: handler no envió nada, enviando "%s" conversation=%s',
    result.text.slice(0, 60),
    args.conversationId,
  )
  try {
    await engineSendText({
      accountId: args.accountId,
      userId: args.userId,
      conversationId: args.conversationId,
      contactId: args.contactId,
      text: result.text,
    })
    return true
  } catch (sendErr) {
    console.error('[expense] NO-REPLY GUARD send error:', sendErr)
    return false
  }
}

// ─── Router log (auditoría de la decisión de dispatch por mensaje) ───

async function logRouterDecision(args: {
  messageId: string
  contactId: string
  conversationId: string
  accountId: string
  rawText: string
  source: string
  flowConsumed: boolean
  interactive: boolean
  hadContext: boolean
  extraction: UnifiedExtraction | null
  dispatchedTo: string
  dispatchReason: string
  contextText?: string
  /** Flags de contexto para que el log sea 100% replayable. */
  contextFlags?: { expense: boolean; attendance: boolean; voucher: boolean; clarify: boolean; order?: boolean }
  interactiveReplyId?: string | null
  mediaConsumedByVoucher?: boolean
  whitelistAllowed?: boolean
}): Promise<void> {
  try {
    await supabaseAdmin().from('router_logs').insert({
      message_id: args.messageId,
      contact_id: args.contactId,
      conversation_id: args.conversationId,
      account_id: args.accountId,
      raw_text: args.rawText,
      source: args.source,
      flow_consumed: args.flowConsumed,
      interactive: args.interactive,
      had_context: args.hadContext,
      extractor_source: args.extraction?.extractor_source ?? null,
      intent: args.extraction?.intent ?? null,
      confianza: args.extraction?.confianza ?? null,
      dudoso: args.extraction?.dudoso ?? false,
      faltan_campos: args.extraction?.faltan_campos ?? null,
      dispatched_to: args.dispatchedTo,
      dispatch_reason: args.dispatchReason,
      debug_info: {
        context_text: args.contextText || null,
        extraction: args.extraction,
        // Replay: estos flags permiten reconstruir el RouterState exacto.
        context_flags: args.contextFlags ?? null,
        interactive_reply_id: args.interactiveReplyId ?? null,
        media_consumed_by_voucher: args.mediaConsumedByVoucher ?? null,
        whitelist_allowed: args.whitelistAllowed ?? null,
      },
    })
    // Fase 3 (sombra): si el mensaje es una corrección ("te equivocaste"),
    // se tracea sin cambiar el dispatch. La resolución la completan las tools
    // de corrección o la revisión semanal.
    const signal = detectFailureSignal(args.rawText)
    if (signal) {
      await logFailureSignal(supabaseAdmin(), {
        account_id: args.accountId,
        conversation_id: args.conversationId,
        contact_id: args.contactId,
        message_id: args.messageId,
        signal_text: args.rawText,
        reporter: signal.reporter,
        intent: args.extraction?.intent ?? null,
        confianza: args.extraction?.confianza ?? null,
      })
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (msg.includes('relation') && msg.includes('does not exist')) {
      console.error('[router-log] TABLE MISSING — run migration 045_bot_debug_logs.sql in Supabase')
    } else {
      console.error('[router-log] Failed to save router log:', msg)
    }
  }
}

async function processMessage(
  message: WhatsAppMessage,
  contact: { profile?: { name?: string }; wa_id: string },
  // Tenancy. Resolved from the matched whatsapp_config row; every
  // contact / conversation / message row created downstream is
  // stamped with this so any member of the account can see it.
  accountId: string,
  // Sender-of-record for inserts that need a NOT NULL user_id FK
  // (contacts, conversations). Always the admin who saved the
  // WhatsApp config; the choice is arbitrary post-017 but stable.
  configOwnerUserId: string,
  accessToken: string,
  bgTasks: Promise<void>[]
) {
  const senderPhone = normalizePhone(message.from)
  // Meta a veces omite contacts[].profile (privacidad, dispositivos
  // vinculados). Sin este fallback el webhook tira 500 y el mensaje no
  // llega ni al CRM ni a bot-debug. Se usa el teléfono como nombre.
  const contactName = contact?.profile?.name?.trim() || senderPhone

  // Find or create contact
  const contactOutcome = await findOrCreateContact(
    accountId,
    configOwnerUserId,
    senderPhone,
    contactName
  )
  if (!contactOutcome) return
  const contactRecord = contactOutcome.contact

  // Find or create conversation
  const convResult = await findOrCreateConversation(
    accountId,
    configOwnerUserId,
    contactRecord.id
  )
  if (!convResult) return
  const conversation = convResult.conversation

  // Emit conversation.created as soon as the thread is opened — BEFORE
  // the reaction short-circuit below — so a conversation first opened by
  // a reaction still fires the event, and a subscriber always sees the
  // thread open before its first message.received.
  if (convResult.created) {
    await dispatchWebhookEvent(supabaseAdmin(), accountId, 'conversation.created', {
      conversation_id: conversation.id,
      contact_id: contactRecord.id,
    })
  }

  // Whitelist: solo números autorizados disparan el bot determinístico
  // (gastos/asistencia/voucher/asistente). Los no autorizados (clientes) siguen
  // por Flows / AI auto-reply. Fail-open si falta la tabla (ver whitelist.ts).
  const botAllowed = await isPhoneAllowed(supabaseAdmin(), accountId, senderPhone)
  if (!botAllowed) {
    console.log('[whitelist] number NOT allowed -> bot skipped conv=%s', conversation.id)
  }

  // Reactions short-circuit here — they aren't messages. We never insert
  // into `messages`, never bump unread_count, never update last_message_text.
  // Done before parseMessageContent so the media-URL fetch is skipped.
  if (message.type === 'reaction') {
    await handleReaction(message, conversation.id, contactRecord.id)
    return
  }

  // Cargar estado multi-turn de gastos (si hay un pendingExpense incompleto)
  const expenseCtx = await loadExpenseContext(supabaseAdmin(), conversation.id)
  const expenseStale =
    typeof expenseCtx.updatedAt === 'number' &&
    Date.now() - expenseCtx.updatedAt > PENDING_CONTEXT_TTL_MS
  if (expenseStale) {
    console.log('[expense] pending expired (>24h), clearing -> conversation=%s', conversation.id)
    await clearExpenseContext(supabaseAdmin(), conversation.id)
  }
  const hasPendingExpense = !expenseStale && (
    ((!!expenseCtx.pendingExpense || !!expenseCtx.pendingMultiple) &&
      (expenseCtx.stage === 'collecting' || expenseCtx.stage === 'confirming')) ||
    expenseCtx.correctingCategory === true
  )

  // Cargar estado multi-turn de asistencia (empleado pendiente / corrección de hora)
  const attendanceCtx = await loadAttendanceContext(supabaseAdmin(), conversation.id)
  const attendanceStale =
    typeof attendanceCtx.updatedAt === 'number' &&
    Date.now() - attendanceCtx.updatedAt > PENDING_CONTEXT_TTL_MS
  if (attendanceStale) {
    console.log('[attendance] pending expired (>24h), clearing -> conversation=%s', conversation.id)
    await clearAttendanceContext(supabaseAdmin(), conversation.id)
  }
  const hasPendingAttendance = !attendanceStale && (
    !!attendanceCtx.pendingType || attendanceCtx.awaitingCorrection === true
  )

  // Cargar estado multi-turn de voucher (si hay candidatas pendientes por confirmar)
  const voucherCtx = await loadVoucherContext(supabaseAdmin(), conversation.id)
  const hasPendingVoucher = voucherCtx.pending.length > 0
  // Follow-up "no encontré facturas para X": el próximo mensaje puede ser el
  // monto o el nombre completo (columna voucher_awaiting_match).
  const voucherAwaitingMatch = await loadAwaitingMatch(supabaseAdmin(), conversation.id)

  // Cargar estado de pedido (order_context) para el flujo de presupuestos.
  const orderCtx = await loadOrderContext(supabaseAdmin(), conversation.id)
  const hasPendingOrder = isOrderContextActive(orderCtx)
  // Cotización descartada (soft-cancel): recordable para retomarla.
  const hasResumableQuote = isResumableQuote(orderCtx)
  // El pedido está esperando un dato puntual (cliente/entrega/fecha/descuento):
  // la respuesta corta debe ir al pedido y no a otro dominio.
  const orderAwaiting =
    hasPendingOrder &&
    !!orderCtx &&
    (!!orderCtx.awaitingOrderItems ||
      !!orderCtx.awaitingQuoteApproval ||
      !!orderCtx.awaitingCliente ||
      !!orderCtx.awaitingClienteChoice ||
      !!orderCtx.awaitingEntrega ||
      !!orderCtx.awaitingFecha ||
      !!orderCtx.awaitingDescuento)

  // Aclaración pendiente (bot conversacional). La resolución corre después
  // del extractor; los ids de botón se separan ya para que expense/attendance
  // no consuman el tap de una pregunta aclaratoria.
  const clarifyLoad = await loadClarifyContext(supabaseAdmin(), conversation.id)

  // Parse message content based on type
  const { contentText, mediaUrl, mediaType, interactiveReplyId } =
    await parseMessageContent(message, accessToken)

  // Audio → transcripción: se trata como texto y sigue el mismo pipeline
  // (extracción → router → gasto/asistencia/assistant). Reemplaza el viejo
  // flujo de "pedidos por voz".
  let audioTranscription: string | null = null
  if (message.type === 'audio' && message.audio?.id) {
    try {
      const mediaInfo = await getMediaUrl({ mediaId: message.audio.id, accessToken })
      const audio = await downloadMedia({ downloadUrl: mediaInfo.url, accessToken })
      const tLogs: TranscribeLog[] = []
      audioTranscription = await transcribeAudio(
        audio.buffer,
        message.audio.mime_type || 'audio/ogg',
        tLogs,
      )
      console.log('[audio] transcrito len=%d', audioTranscription.length)
    } catch (err) {
      console.error('[audio] transcribe failed:', err instanceof Error ? err.message : String(err))
    }
  }

  // Resolve swipe-reply context if present. A missing parent is fine —
  // we just store NULL and the UI renders the message without a quote.
  let replyToInternalId: string | null = null
  if (message.context?.id) {
    replyToInternalId = await lookupInternalIdByMetaId(
      message.context.id,
      conversation.id
    )
    if (!replyToInternalId) {
      console.warn(
        '[webhook] reply context parent not found:',
        message.context.id
      )
    }
  }

  // Insert message — field names MUST match the messages table schema
  // (see supabase/migrations/001_initial_schema.sql):
  //   conversation_id, sender_type, content_type, content_text,
  //   media_url, template_name, message_id, status, created_at
  // `mediaType` is intentionally unused — the schema has no media_type
  // column; the MIME type is only used to construct the proxy URL during
  // parseMessageContent. Silence the unused-var warning:
  void mediaType

  // The messages.content_type CHECK constraint (widened in migration 010
  // to add 'interactive' for button/list taps) allows:
  //   text, image, document, audio, video, location, template, interactive
  // Map incoming WhatsApp types that aren't in that list to the closest
  // allowed value so the INSERT doesn't fail with a constraint error.
  const ALLOWED_CONTENT_TYPES = new Set([
    'text', 'image', 'document', 'audio', 'video',
    'location', 'template', 'interactive',
  ])
  const contentType = ALLOWED_CONTENT_TYPES.has(message.type)
    ? message.type
    : message.type === 'sticker'
      ? 'image'   // stickers are images
      : 'text'    // reaction, unknown → text fallback

  // Determine whether this is the contact's very first inbound message
  // BEFORE we insert, so the count is accurate. Covers the case where
  // the contact row already exists (manual add / CSV import) but they've
  // never messaged us before — which new_contact_created wouldn't catch.
  const { count: priorCustomerMsgCount } = await supabaseAdmin()
    .from('messages')
    .select('id', { count: 'exact', head: true })
    .eq('conversation_id', conversation.id)
    .eq('sender_type', 'customer')
  const isFirstInboundMessage = (priorCustomerMsgCount ?? 0) === 0

  const { error: msgError } = await supabaseAdmin().from('messages').insert({
    conversation_id: conversation.id,
    sender_type: 'customer',
    content_type: contentType,
    content_text: audioTranscription ?? contentText,
    media_url: mediaUrl,
    message_id: message.id,
    status: 'delivered',
    created_at: new Date(parseInt(message.timestamp) * 1000).toISOString(),
    reply_to_message_id: replyToInternalId,
    // Only populated for content_type='interactive'. Migration 010 added
    // the column; null for every other content_type so existing inserts
    // behave identically.
    interactive_reply_id: interactiveReplyId,
  })

  if (msgError) {
    console.error('Error inserting message:', msgError)
    return
  }

  // Update conversation
  const { error: convError } = await supabaseAdmin()
    .from('conversations')
    .update({
      last_message_text: contentText || `[${message.type}]`,
      last_message_at: new Date().toISOString(),
      unread_count: (conversation.unread_count || 0) + 1,
      updated_at: new Date().toISOString(),
    })
    .eq('id', conversation.id)

  if (convError) {
    console.error('Error updating conversation:', convError)
  }

  // If this contact was a recent broadcast recipient, flag the reply
  // so the broadcast's `replied_count` advances (via the aggregate
  // trigger installed in migration 003).
  await flagBroadcastReplyIfAny(accountId, contactRecord.id)

  // ============================================================
  // Interactive replies de los bots multi-turn (asistencia/gastos).
  //
  // Un tap a un botón [✅]/[✏️]/[❌] llega como mensaje `interactive`.
  // Se maneja AQUÍ, antes de `dispatchInboundToFlows`, y se marca como
  // consumido para que el flow runner / automaciones / AI reply no se
  // lo arrebaten (la respuesta es la conclusión de un multi-turno del bot,
  // no navegación de menú).
  // ============================================================
  let interactiveConsumed = false
  // Los taps a botones de aclaración (ids clarify_*) los resuelve el flujo
  // clarify de abajo, nunca los confirms de expense/attendance/voucher.
  const clarifyButtonIds =
    clarifyLoad && !clarifyLoad.expired ? clarifyLoad.state.options.map((o) => o.id) : []
  const clarifyTapConsumed = !!interactiveReplyId &&
    (clarifyButtonIds.includes(interactiveReplyId) || interactiveReplyId.startsWith('clarify_'))
  if (botAllowed && interactiveReplyId && !clarifyTapConsumed) {
    const expenseConfirming =
      expenseCtx.stage === 'confirming' &&
      (!!expenseCtx.pendingExpense || !!expenseCtx.pendingMultiple)
    const attendanceCorrecting = attendanceCtx.awaitingCorrection === true

    if (interactiveReplyId === VOUCHER_CONFIRM_ID || interactiveReplyId === VOUCHER_CANCEL_ID) {
      // Botones de confirmación de pago (transferencia por texto): se traducen
      // a respuesta de texto para que los procese el pending del voucher.
      interactiveConsumed = true
      if (hasPendingVoucher) {
        const synthetic = interactiveReplyId === VOUCHER_CONFIRM_ID ? 'sí' : 'cancelar'
        console.log('[voucher] button tap -> synthetic "%s" conversation=%s', synthetic, conversation.id)
        bgTasks.push(
          processVoucherMessage({
            message: { id: message.id, from: message.from, type: 'text', text: synthetic },
            accessToken, accountId, userId: configOwnerUserId,
            contactId: contactRecord.id, conversationId: conversation.id,
          }).catch((err) => console.error('[voucher] Button context error:', err))
        )
      } else {
        // El pending venció: si la marca dice que pedimos confirmación, se
        // contesta en texto (nunca se manda al agente LLM, que no puede pagar).
        const marker = await loadConfirmMarker(supabaseAdmin(), conversation.id)
        if (isConfirmMarkerFresh(marker)) {
          console.log('[voucher] button tap on expired confirm conv=%s invoice=%s', conversation.id, marker?.numero ?? '-')
          await saveConfirmMarker(supabaseAdmin(), conversation.id, null)
          const reply = interactiveReplyId === VOUCHER_CONFIRM_ID
            ? VOUCHER_CONFIRM_EXPIRED_MSG
            : VOUCHER_CONFIRM_EXPIRED_CANCEL_MSG
          bgTasks.push(
            engineSendText({
              accountId, userId: configOwnerUserId,
              conversationId: conversation.id, contactId: contactRecord.id,
              text: reply,
            })
              .then(() => {})
              .catch((err) => console.error('[voucher] expired-confirm reply failed:', err)),
          )
        }
      }
    } else if (expenseConfirming) {
      interactiveConsumed = true
      bgTasks.push(
        (async () => {
          try {
            await handleExpenseConfirmReply({
              replyId: interactiveReplyId,
              accessToken,
              senderPhone: message.from,
              senderName: contactName,
              accountId,
              userId: configOwnerUserId,
              conversationId: conversation.id,
              contactId: contactRecord.id,
            })
          } catch (err) {
            console.error('[expense] Confirm reply error:', err)
          }
        })()
      )
    } else if (attendanceCorrecting) {
      interactiveConsumed = true
      bgTasks.push(
        (async () => {
          try {
            await handleAttendanceConfirmReply({
              replyId: interactiveReplyId,
              accountId,
              userId: configOwnerUserId,
              conversationId: conversation.id,
              contactId: contactRecord.id,
              messageId: message.id,
            })
          } catch (err) {
            console.error('[attendance] Confirm reply error:', err)
          }
        })()
      )
    } else if (hasPendingOrder && interactiveReplyId.startsWith('pedido_')) {
      // Botones del flujo de pedidos (cliente / tipo de entrega): el contexto
      // los resuelve. Se consumen acá para que ningún otro dominio se los lleve.
      interactiveConsumed = true
      bgTasks.push(
        (async () => {
          try {
            await processPedidoMessage({
              db: supabaseAdmin(),
              text: contentText ?? '',
              interactiveReplyId,
              accountId,
              userId: configOwnerUserId,
              conversationId: conversation.id,
              contactId: contactRecord.id,
              senderPhone: message.from,
              senderName: contactName,
              accessToken,
              messageId: message.id,
            })
          } catch (err) {
            console.error('[pedido] Button error:', err)
          }
        })()
      )
    }
  }

  // ============================================================
  // Voucher processing (comprobante de pago).
  //
  // When a customer sends an image or PDF, fire the full pipeline
  // in the background: download media → extract via OpenRouter →
  // query FacBal pending invoices → match → register payment or
  // ask for clarification. Fire-and-forget so it never blocks the
  // webhook response or subsequent messages in the same batch.
  // ============================================================
  // Vocabulario del catálogo para los gates de clasificación y el fallback regex
  // (Plan A1). Cacheado (TTL 5 min, siempre con glosario); fail-open: si FacBal
  // falla, se usa el comportamiento histórico (listas de código).
  //
  // Solo se carga si el mensaje trae texto (o caption de media): un sticker,
  // una reacción o un mensaje sin contenido no necesita el catálogo ni debe
  // pagar la latencia de 2 HTTP + 1 query en el camino del webhook.
  // ============================================================
  const mediaCaption = message.image?.caption || message.document?.caption || ''
  const textForVocab = (audioTranscription ?? contentText ?? '').trim() || mediaCaption.trim()
  let vocab: BotVocabulary | null = null
  if (textForVocab) {
    try {
      vocab = await getVocabulary(accountId, supabaseAdmin())
    } catch (err) {
      console.warn('[webhook] vocabulary unavailable:', err instanceof Error ? err.message : String(err))
    }
  }

  const mediaLooksLikeExpense = looksLikeExpense(mediaCaption, vocab)

  // ============================================================
  // Media consumption — prevent multiple systems processing the same image
  // ============================================================
  let mediaConsumedByVoucher = false

  if (botAllowed && (message.type === 'image' || message.type === 'document')) {
    mediaConsumedByVoucher = true
    const captionForVoucher = message.image?.caption || message.document?.caption || null
    bgTasks.push(
      processVoucherMessage({
        message: {
          id: message.id,
          from: message.from,
          type: message.type,
          image: message.image ? { id: message.image.id, mime_type: message.image.mime_type } : undefined,
          document: message.document ? { id: message.document.id, mime_type: message.document.mime_type } : undefined,
          caption: captionForVoucher,
        },
        accessToken,
        accountId,
        userId: configOwnerUserId,
        contactId: contactRecord.id,
        conversationId: conversation.id,
      }).catch((err) => {
        console.error('[webhook] Voucher processing error:', err)
      })
    )
  }

  // ============================================================
  // Expense Bot: image or document with expense intent in caption.
  // ============================================================
  if (botAllowed && (message.type === 'image' || message.type === 'document') && mediaLooksLikeExpense && !mediaConsumedByVoucher) {
    const msgType = message.type as 'image' | 'document'
    bgTasks.push(
      (async () => {
        try {
          await handleExpenseMessage({
            messageType: msgType,
            mediaId: message.image?.id || message.document?.id,
            mimeType: message.image?.mime_type || message.document?.mime_type,
            accessToken,
            senderPhone: message.from,
            senderName: contactName,
            accountId,
            userId: configOwnerUserId,
            conversationId: conversation.id,
            contactId: contactRecord.id,
            messageId: message.id,
          })
        } catch (err) {
          console.error('[expense] Media error:', err)
        }
      })()
    )
  }

  // Los audios se transcriben arriba (después de parseMessageContent) y se
  // rutean por el mismo pipeline de texto: gasto / asistencia / assistant.

  // Los flows se despachan DESPUÉS del bot (ver más abajo): para números
  // autorizados el bot corre primero y los flows actúan solo si el bot no se
  // hizo cargo; para no autorizados, los flows corren como siempre.
  let flowConsumed = false

  const inboundText = audioTranscription ?? contentText ?? message.text?.body ?? ''

  // AI auto-reply movido a fallback del asistente (production.ts).
  // El bloque await previo se removió para que 'assistant' sea primero
  // y auto-reply solo corra si el asistente calla (fallback interno).

  // ── COMANDO DE CONTEXTO (cancelar / reiniciar) ──
  // Se resuelve antes del extractor/ruteo para que ningún handler (ni el
  // asistente) conteste de más. Solo aplica a texto libre.
  const ctxCommand = botAllowed && !flowConsumed && !interactiveReplyId
    ? classifyContextCommand(inboundText)
    : null
  if (ctxCommand) {
    const cmd = await handleContextCommand({
      db: supabaseAdmin(),
      conversationId: conversation.id,
      command: ctxCommand,
      active: {
        expense: hasPendingExpense,
        attendance: hasPendingAttendance,
        voucher: hasPendingVoucher,
        clarify: !!clarifyLoad?.state,
        order: hasPendingOrder,
      },
      // Fix #2: si no hay nada activo pero hay cotización vencida recordable,
      // "cancela" la menciona en vez de decir "nada pendiente".
      staleQuote: (() => {
        const stale = getStaleQuote(orderCtx)
        if (!stale) return null
        return { total: stale.total ?? null, items: stale.items?.length ?? 0 }
      })(),
    })
    if (cmd.handled) {
      console.log('[context-command] %s -> conv=%s', ctxCommand, conversation.id)
      await engineSendText({
        accountId, userId: configOwnerUserId,
        conversationId: conversation.id, contactId: contactRecord.id,
        text: cmd.reply || 'Listo.',
      }).catch((err) => console.error('[context-command] reply failed:', err))
      bgTasks.push(
        (async () => {
          await logRouterDecision({
            messageId: message.id,
            contactId: contactRecord.id,
            conversationId: conversation.id,
            accountId,
            rawText: inboundText,
            source: message.type,
            flowConsumed: false,
            interactive: false,
            hadContext: true,
            extraction: null,
            dispatchedTo: 'none',
            dispatchReason: 'context_command',
          })
          await recordBotTrace(
            buildBotTrace({
              messageId: message.id,
              producer: 'webhook',
              conversationId: conversation.id,
              contactId: contactRecord.id,
              accountId,
              source: message.type,
              rawText: inboundText,
              messageType: message.type,
              finalStatus: 'replied',
            }),
          )
        })(),
      )
      return
    }
  }

  // ── EXTRACTOR UNIFICADO (LLM): intent + campos + faltan_campos + dudoso ──
  const contextText = buildBotContextText({
    expenseCtx,
    attendanceCtx,
    voucherCtx,
    voucherAwaitingMatch,
    orderCtx,
    clarifyCtx: clarifyLoad?.state ?? null,
  })
  let extraction: UnifiedExtraction | null = null
  if (botAllowed && !flowConsumed && !interactiveReplyId && inboundText.trim()) {
    const pendingDomains: string[] = []
    if (hasPendingExpense) pendingDomains.push('expense')
    if (hasPendingAttendance) pendingDomains.push('attendance')
    if (hasPendingVoucher) pendingDomains.push('voucher')
    if (hasPendingOrder) pendingDomains.push('order')
    try {
      extraction = await extractBotMessage(inboundText, contextText, { pendingDomains, vocab })
    } catch (err) {
      console.error('[intent] extractor error:', err)
    }
  }

  const intent = extraction?.intent
  const confianza = extraction?.confianza

  if (extraction) {
    console.log('[intent] intent=%s confianza=%s dudoso=%s text=%s', intent, confianza, extraction.dudoso, inboundText.slice(0, 80))
  }

  // ============================================================
  // CLARIFY (bot conversacional): helpers de envío. La DECISIÓN de preguntar/
  // resolver la toma `engine.planTurn`; acá sólo quedan los envíos.
  // Regla dura: ningún camino termina en silencio, siempre hay mensaje.
  // ============================================================
  const clarifySendCtx = {
    accountId, userId: configOwnerUserId,
    conversationId: conversation.id, contactId: contactRecord.id,
  }
  // Envía la pregunta con botones y fallback a texto con letras.
  const sendClarifyQuestion = async (
    bodyText: string,
    options: { id: string; title: string }[],
  ): Promise<boolean> => {
    try {
      await engineSendInteractiveButtons({
        ...clarifySendCtx,
        bodyText,
        buttons: options.map((o) => ({ id: o.id, title: o.title })),
      })
      return true
    } catch (err) {
      console.error('[clarify] buttons failed, text fallback:', err instanceof Error ? err.message : String(err))
    }
    try {
      const letters = options
        .map((o, i) => `${String.fromCharCode(65 + i)}. ${o.title}`)
        .join('\n')
      await engineSendText({ ...clarifySendCtx, text: `${bodyText}\n\n${letters}` })
      return true
    } catch (err) {
      console.error('[clarify] text fallback failed:', err instanceof Error ? err.message : String(err))
      return false
    }
  }
  const sendClarifyText = async (text: string): Promise<void> => {
    try {
      await engineSendText({ ...clarifySendCtx, text })
    } catch (err) {
      console.error('[clarify] send failed:', err instanceof Error ? err.message : String(err))
    }
  }

  // ── MOTOR DE TURNOS (puro) ──
  // `engine.planTurn` decide clarify + dispatch + pipeline de texto + fallback
  // y devuelve acciones. Acá SÓLO se materializa el I/O. Context-command,
  // voucher-media, media-gasto y confirms interactivos son gates pre-turno y
  // quedan arriba/afuera (ver docs/bots/decisiones-y-gotchas.md §9).
  const voucherPendingCandidates = voucherCtx.pending.flatMap((p) => p.candidates)
  // ¿Todos los pendientes de voucher superaron la ventana fresca (30 min)?
  // Si sí, sólo se trata como respuesta lo que PAREZCA una respuesta real
  // (letra/sí/nombre): con un TTL de 24 h, secuestrar textos normales
  // ("gracias") durante un día produciría "No entendimos tu respuesta".
  const voucherPendingStale =
    voucherCtx.pending.length > 0 &&
    voucherCtx.pending.every(
      (p) => p.createdAt != null && Date.now() - p.createdAt > VOUCHER_CONFIRM_FRESH_MS,
    )
  const captionIsForcedVoucher =
    (message.type === 'image' || message.type === 'document') &&
    !!(message.image?.caption?.trim() || message.document?.caption?.trim()) &&
    !/^[a-zA-Z]\s*$/.test((message.image?.caption || message.document?.caption || '').trim()) &&
    !/^[a-zA-Z](\s*,\s*[a-zA-Z])+\s*$/.test((message.image?.caption || message.document?.caption || '').trim())

  // Marca de "confirmación pedida": sólo hace falta leerla si el mensaje
  // parece una respuesta a esa confirmación (evita 1 query por mensaje).
  const voucherConfirmMarker =
    !hasPendingVoucher && isConfirmationStyleReply(inboundText)
      ? await loadConfirmMarker(supabaseAdmin(), conversation.id)
      : null

  let plan = planTurn({
    botAllowed,
    inboundText,
    interactiveReplyId,
    flowConsumed,
    mediaConsumedByVoucher,
    messageType: message.type,
    extraction,
    clarify: clarifyLoad,
    voucherAwaitingMatch,
    voucherConfirmMarker,
    voucherPendingStale,
    hasPendingExpense,
    hasPendingAttendance,
    hasPendingVoucher,
    hasPendingOrder,
    hasResumableQuote,
    orderAwaiting,
    voucherCandidates: voucherPendingCandidates,
    captionIsForcedVoucher,
    vocab,
  }, { policy: { maxWritesPerTurn: 1, originalText: inboundText } })

  // ── Planner ACTIVO por dominio (Fase 4) ──
  // `on` + dominios habilitados (`ASSISTANT_PLANNER_DOMAINS`): el planner puede
  // CONDUCIR el turno. Vouchers, clarify pendiente y pendientes multi-turno
  // quedan protegidos por `reconcilePlans`. Las escrituras siguen confirmándose
  // dentro de cada handler. En `shadow` sólo se registra (Fase 3).
  const detPlan = plan
  const plannerMode = getPlannerMode()
  let plannerSource: 'deterministic' | 'planner' = 'deterministic'
  let plannerReason = 'mode_off'
  const plannerEligible = plannerMode !== 'off' && botAllowed && !flowConsumed && !interactiveReplyId && !!inboundText.trim()
  if (plannerEligible) {
    const allowedDomains = getPlannerDomains()
    if (plannerMode === 'on' && allowedDomains.size > 0) {
      const plannerResult = await runPlanner({
        text: inboundText,
        extraction: detPlan.extraction,
        conversationContext: contextText,
      })
      const recon = reconcilePlans({
        deterministic: detPlan,
        plannerActions: plannerResult.proposal?.actions ?? null,
        plannerDomains: plannerResult.proposal?.domains ?? [],
        plannerError: plannerResult.error ?? null,
        allowedDomains,
        hasBlockingPending: hasPendingExpense || hasPendingAttendance || hasPendingOrder,
        allowsWrites: plannerWritesEnabled(),
        originalText: inboundText,
        seenWriteKeys: new Set<string>(),
      })
      plan = recon.plan
      plannerSource = recon.source
      plannerReason = recon.reason
      console.log(
        '[planner] source=%s reason=%s det=%s final=%s lat=%dms',
        recon.source, recon.reason, detPlan.dispatchedTo, plan.dispatchedTo, plannerResult.latencyMs,
      )
      bgTasks.push(
        recordPlannerShadow({
          messageId: message.id,
          accountId,
          conversationId: conversation.id,
          contactId: contactRecord.id,
          source: message.type,
          comparison: compareShadow({
            deterministicDomain: detPlan.dispatchedTo,
            deterministicReason: detPlan.dispatchReason,
            result: plannerResult,
          }),
          proposal: plannerResult.proposal?.actions ?? null,
          drive: { source: plannerSource, reason: plannerReason },
        }).catch((err) => console.warn('[planner] record failed:', err instanceof Error ? err.message : String(err))),
      )
    } else if (plannerMode === 'shadow') {
      bgTasks.push(
        runPlannerShadow({
          messageId: message.id,
          accountId,
          conversationId: conversation.id,
          contactId: contactRecord.id,
          source: message.type,
          text: inboundText,
          extraction: detPlan.extraction,
          conversationContext: contextText,
          deterministicDomain: detPlan.dispatchedTo,
          deterministicReason: detPlan.dispatchReason,
        })
          .then(() => {})
          .catch((err) => console.warn('[planner-shadow] failed:', err instanceof Error ? err.message : String(err))),
      )
    }
  }

  // ── Reintento: si el turno anterior no dio respuesta útil, el agente toma
  // el mensaje con el contexto del fallo. El determinístico conserva la
  // prioridad ante un intent fuerte nuevo (el usuario cambió de tema).
  const sectionLastTurn = parseLastTurn((conversation as { bot_last_turn?: unknown }).bot_last_turn)
  const retryWorthy = isRetryWorthy(sectionLastTurn)
  const retryContextText = retryWorthy && sectionLastTurn ? buildRetryContext(sectionLastTurn) : null
  const hasPendingAny =
    hasPendingExpense ||
    hasPendingAttendance ||
    hasPendingVoucher ||
    hasPendingOrder ||
    hasResumableQuote ||
    !!clarifyLoad?.state ||
    !!voucherAwaitingMatch
  const canRetryTakeover =
    !flowConsumed &&
    !interactiveReplyId &&
    !mediaConsumedByVoucher &&
    !!inboundText.trim() &&
    (message.type === 'text' || message.type === 'audio')
  if (
    canRetryTakeover &&
    shouldTakeoverRetry({
      last: sectionLastTurn,
      botAllowed,
      hasPending: hasPendingAny,
      strongNewIntent: isStrongIntentForRetry(plan.extraction),
      clarifyHandled: plan.clarifyHandled,
    })
  ) {
    console.log(
      '[fallback] retry takeover conv=%s prevStatus=%s',
      conversation.id,
      sectionLastTurn?.status,
    )
    plan = {
      ...plan,
      dispatchedTo: 'assistant',
      dispatchReason: 'assistant_retry',
      actions: [{ kind: 'run_assistant', text: inboundText, extraction: plan.extraction }],
      responded: true,
    }
  }

  const dispatchedTo: string = plan.dispatchedTo
  const dispatchReason: string = plan.dispatchReason
  const responded: boolean = plan.responded
  const clarifyHandled: boolean = plan.clarifyHandled
  if (dispatchedTo === 'clarify') {
    console.log('[clarify] %s -> conversation=%s', dispatchReason, conversation.id)
  }

  // ── Fallback determinístico → agente con tools ──
  // El turno se marca "processing" antes de correr los handlers; cada tarea
  // actualiza `bot_last_turn` al terminar. Si el handler no respondió (o
  // falló), el agente toma el mensaje con estado fresco y tools.
  let currentTurn: LastTurn = {
    messageId: message.id,
    text: inboundText,
    domain: dispatchedTo,
    reason: dispatchReason,
    status: 'processing',
    at: new Date().toISOString(),
  }
  const persistTurn = async (patch: Partial<LastTurn>) => {
    currentTurn = { ...currentTurn, ...patch }
    await saveLastTurn(supabaseAdmin(), conversation.id, currentTurn)
  }

  const runAssistantTask = (
    text: string,
    extraction: UnifiedExtraction | null,
    opts: { retryContext?: string | null; fallbackFrom?: string | null } = {},
  ): Promise<'replied' | 'empty' | 'blocked' | 'error'> =>
    runAssistantForWebhook({
      accountId,
      conversationId: conversation.id,
      contactId: contactRecord.id,
      userId: configOwnerUserId,
      text,
      phone: message.from,
      messageId: message.id,
      extraction,
      conversationContext: contextText,
      retryContext: opts.retryContext ?? null,
      fallbackFrom: opts.fallbackFrom ?? null,
    }).catch((err) => {
      console.error('[assistant] dispatch error:', err)
      return 'error' as const
    })

  const pushAssistantTask = (
    text: string,
    extraction: UnifiedExtraction | null,
    opts: { retryContext?: string | null; fallbackFrom?: string | null } = {},
  ) => {
    bgTasks.push(
      (async () => {
        const outcome = await runAssistantTask(text, extraction, opts)
        await persistTurn({
          status: assistantOutcomeToStatus(outcome),
          fallbackFrom: opts.fallbackFrom ?? null,
        })
      })(),
    )
  }

  const runFallbackAgent = async (args: {
    domain: 'expense' | 'attendance' | 'pedido'
    outcome: HandlerOutcome
  }): Promise<void> => {
    if (!botAllowed) return
    console.log(
      '[fallback] domain=%s handled=%s replied=%s conv=%s',
      args.domain, args.outcome.handled, args.outcome.replied, conversation.id,
    )
    const outcome = await runAssistantTask(inboundText, plan.extraction ?? null, {
      retryContext: [retryContextText, buildFallbackContext({
        text: inboundText,
        domain: args.domain,
        outcome: args.outcome,
      })].filter(Boolean).join('\n\n'),
      fallbackFrom: args.domain,
    })
    await persistTurn({
      status: outcome === 'replied' ? 'fallback_replied' : assistantOutcomeToStatus(outcome),
      fallbackFrom: args.domain,
    })
  }

  const pushDeterministicTask = (
    domain: 'expense' | 'attendance' | 'pedido',
    run: () => Promise<HandlerOutcome>,
  ) => {
    bgTasks.push(
      (async () => {
        let outcome: HandlerOutcome
        try {
          outcome = await run()
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          console.error('[fallback] %s task error:', domain, msg)
          outcome = { handled: false, replied: false, error: msg }
        }
        const deadEnd = outcome.replied && isDeadEndReply(outcome.text)
        await persistTurn({
          status: outcome.replied
            ? deadEnd
              ? 'replied_dead_end'
              : 'replied'
            : outcome.error
              ? 'error'
              : 'declined',
        })
        if (shouldFallback({ domain, replied: outcome.replied, wrote: outcome.wrote })) {
          await runFallbackAgent({ domain, outcome })
        }
      })(),
    )
  }

  const pushExpenseTask = (ex?: UnifiedExtraction) =>
    pushDeterministicTask('expense', () =>
      handleExpenseMessage({
        messageType: 'text', text: inboundText, accessToken,
        senderPhone: message.from, senderName: contactName,
        accountId, userId: configOwnerUserId,
        conversationId: conversation.id, contactId: contactRecord.id,
        messageId: message.id,
        extraction: ex,
      }),
    )

  const pushAttendanceTask = (ex?: UnifiedExtraction) =>
    pushDeterministicTask('attendance', () =>
      handleAttendanceMessage({
        text: inboundText, accountId, userId: configOwnerUserId,
        conversationId: conversation.id, contactId: contactRecord.id,
        messageId: message.id,
        extraction: ex,
      }),
    )

  const pushPedidoTask = () =>
    pushDeterministicTask('pedido', async () => {
      const res = await processPedidoMessage({
        db: supabaseAdmin(),
        text: inboundText,
        accountId, userId: configOwnerUserId,
        conversationId: conversation.id, contactId: contactRecord.id,
        senderPhone: message.from, senderName: contactName,
        accessToken, messageId: message.id,
      })
      return {
        handled: res.handled,
        replied: !!(res.replied || res.handled),
        text: res.text ?? null,
        error: res.error ?? null,
        wrote: !!res.createdInvoice,
      }
    })

  // Fase 4: dominios donde el AGENTE es la vía principal (csv en
  // ASSISTANT_PRIMARY_DOMAINS, subset de {expense, attendance}). Vacío =
  // comportamiento determinístico actual. Pedido y voucher quedan siempre
  // determinísticos (flujo formal y pipeline congelado, respectivamente).
  const isAgentPrimary = (domain: 'expense' | 'attendance'): boolean => {
    const set = new Set(
      (process.env.ASSISTANT_PRIMARY_DOMAINS || '')
        .toLowerCase()
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    )
    return set.has(domain)
  }

  const executeAction = async (action: TurnAction): Promise<void> => {
    switch (action.kind) {
      case 'clear_context':
        switch (action.domain) {
          case 'expense': await clearExpenseContext(supabaseAdmin(), conversation.id); break
          case 'attendance': await clearAttendanceContext(supabaseAdmin(), conversation.id); break
          case 'voucher': await clearVoucherContext(supabaseAdmin(), conversation.id); break
          case 'clarify': await clearClarifyContext(supabaseAdmin(), conversation.id); break
          case 'order': await clearOrderContext(supabaseAdmin(), conversation.id); break
        }
        break
      case 'clear_voucher_awaiting':
        await clearAwaitingMatch(supabaseAdmin(), conversation.id)
        break
      case 'clear_voucher_confirm':
        await saveConfirmMarker(supabaseAdmin(), conversation.id, null)
        break
      case 'save_clarify':
        await saveClarifyContext(supabaseAdmin(), conversation.id, action.state)
        break
      case 'reply_text':
        bgTasks.push(sendClarifyText(action.text))
        break
      case 'reply_buttons':
        bgTasks.push(
          (async () => {
            const ok = await sendClarifyQuestion(action.body, action.options)
            if (!ok && action.clearOnFailure) {
              await clearClarifyContext(supabaseAdmin(), conversation.id)
            }
          })(),
        )
        break
      case 'run_expense':
        if (isAgentPrimary('expense')) {
          console.log('[assistant-primary] expense via agent conversation=%s', conversation.id)
          pushAssistantTask(action.text, action.extraction, {
            retryContext: retryContextText,
            fallbackFrom: 'retry',
          })
        } else {
          pushExpenseTask(action.extraction ?? undefined)
        }
        break
      case 'run_attendance':
        if (isAgentPrimary('attendance')) {
          console.log('[assistant-primary] attendance via agent conversation=%s', conversation.id)
          pushAssistantTask(action.text, action.extraction, {
            retryContext: retryContextText,
            fallbackFrom: 'retry',
          })
        } else {
          pushAttendanceTask(action.extraction ?? undefined)
        }
        break
      case 'run_order':
        pushPedidoTask()
        break
      case 'run_assistant':
        pushAssistantTask(action.text, action.extraction, {
          retryContext: retryContextText,
          fallbackFrom: dispatchReason === 'assistant_retry' ? 'retry' : null,
        })
        break
      case 'run_voucher_text':
        bgTasks.push(
          processVoucherText({
            messageId: message.id,
            contactId: contactRecord.id,
            conversationId: conversation.id,
            accountId,
            userId: configOwnerUserId,
            clientName: action.clientName,
            destName: action.destName,
            metodoPago: action.metodoPago,
            monto: action.monto,
            fecha: action.fecha,
          }).catch((err) => console.error('[voucher-text] error:', err)),
        )
        break
      case 'run_voucher_message_text':
        bgTasks.push(
          processVoucherMessage({
            message: { id: message.id, from: message.from, type: 'text', text: action.text },
            accessToken, accountId, userId: configOwnerUserId,
            contactId: contactRecord.id, conversationId: conversation.id,
          }).catch((err) => console.error('[voucher] Text context error:', err)),
        )
        break
      case 'store_voucher_pending_text':
        bgTasks.push(
          pushPendingText(supabaseAdmin(), conversation.id, action.text).catch((err) =>
            console.error('[voucher] pushPendingText error:', err),
          ),
        )
        break
      case 'none':
        break
    }
  }

  const hasAsyncTurn = plan.actions.some(
    (a) =>
      a.kind === 'run_expense' ||
      a.kind === 'run_attendance' ||
      a.kind === 'run_order' ||
      a.kind === 'run_assistant',
  )

  // Estado "processing" antes de correr handlers: el mensaje siguiente que
  // llegue mientras tanto no se considera reintento.
  if (botAllowed) await persistTurn({})

  for (const action of plan.actions) {
    await executeAction(action)
  }

  // Turnos sin handler asíncrono: el desenlace se conoce acá (reply/clarify/
  // voucher). Los handlers de expense/attendance/pedido/asistente actualizan
  // `bot_last_turn` al terminar.
  if (!hasAsyncTurn && botAllowed) {
    const replyText = plan.actions
      .map((a) =>
        a.kind === 'reply_text' ? a.text : a.kind === 'reply_buttons' ? a.body : '',
      )
      .join('\n')
    const hasVoucherAction = plan.actions.some(
      (a) =>
        a.kind === 'run_voucher_text' ||
        a.kind === 'run_voucher_message_text' ||
        a.kind === 'store_voucher_pending_text',
    )
    const status: LastTurn['status'] =
      plan.responded || hasVoucherAction
        ? isDeadEndReply(replyText)
          ? 'replied_dead_end'
          : 'replied'
        : 'declined'
    await persistTurn({ status })
  }

  // Auditoría: registrar la decisión del router en router_logs. Se hace
  // sincrónico (no en bgTasks) para que la fila exista antes de que corran
  // los handlers en background: el asistente la enriquece con un UPDATE en vez
  // de insertar una segunda fila (evita el log duplicado por turno).
  await logRouterDecision({
    messageId: message.id,
    contactId: contactRecord.id,
    conversationId: conversation.id,
    accountId,
    rawText: inboundText,
    source: message.type,
    flowConsumed,
    interactive: !!interactiveReplyId && !clarifyTapConsumed,
    hadContext: !!contextText,
    extraction: plan.extraction,
    dispatchedTo,
    dispatchReason,
    contextText,
    contextFlags: plan.contextFlags,
    interactiveReplyId,
    mediaConsumedByVoucher,
    whitelistAllowed: botAllowed,
  })

  // Traza visual del flujo (diagrama /bot-flow). Sincrónica por el mismo
  // motivo: el asistente/handlers en background enriquecen la MISMA traza
  // (recordBotTrace mergea por message_id) en vez de crear una segunda.
  await recordBotTrace(
    buildBotTrace({
      messageId: message.id,
      producer: 'webhook',
      conversationId: conversation.id,
      contactId: contactRecord.id,
      accountId,
      source: message.type,
      rawText: inboundText,
      messageType: message.type,
      contextFlags: {
        expense: hasPendingExpense,
        attendance: hasPendingAttendance,
        voucher: hasPendingVoucher,
        clarify: !!clarifyLoad?.state,
      },
      extraction: plan.extraction,
      contextText,
      dispatchedTo,
      dispatchReason,
      finalStatus: mediaConsumedByVoucher ? null : dispatchedTo,
      // Para gastos el terminal lo escribe el handler (arriba) con el
      // resultado real; evita pintar "Respondido" cuando quedó mudo.
      includeTerminal: dispatchedTo !== 'expense',
    }),
  )

  // ── Flows fallback (después del bot) ──
  // Flows está deshabilitado por defecto (poner FLOWS_ENABLED=true para
  // activarlo): con 0 flows activos es un no-op, pero apagarlo evita 2 SELECTs
  // por mensaje y cualquier interferencia futura. Para números autorizados,
  // además, el bot corre primero: los flows solo actuarían si el bot no se hizo
  // cargo. Los botones de confirmación del bot (interactiveConsumed) nunca
  // llegan a flows.
  const flowsEnabled = process.env.FLOWS_ENABLED === 'true'
  const botTookMessage =
    !interactiveReplyId &&
    (dispatchedTo !== 'none' || clarifyHandled || mediaConsumedByVoucher || responded)
  if (flowsEnabled && !interactiveConsumed && (!botAllowed || !botTookMessage)) {
    const flowResult = await dispatchInboundToFlows({
      accountId,
      userId: configOwnerUserId,
      contactId: contactRecord.id,
      conversationId: conversation.id,
      message:
        interactiveReplyId
          ? {
              kind: 'interactive_reply',
              reply_id: interactiveReplyId,
              reply_title: contentText ?? '',
              meta_message_id: message.id,
            }
          : {
              kind: 'text',
              text: contentText ?? message.text?.body ?? '',
              meta_message_id: message.id,
            },
      isFirstInboundMessage,
    })
    flowConsumed = flowResult.consumed
  }

  // Fire any automations that react to this webhook event. All dispatches
  // run here (not earlier) so the contact, conversation, and inbound
  // message all exist before any step — including send_message — runs.
  // Fire-and-forget: a slow or failing automation must not block the
  // webhook's 200 OK response to Meta.
  const automationTriggers: (
    | 'new_contact_created'
    | 'first_inbound_message'
    | 'new_message_received'
    | 'keyword_match'
  )[] = []
  // Content-level triggers are suppressed when a flow consumed the
  // message — see the comment block above.
  if (!flowConsumed) {
    automationTriggers.push('new_message_received', 'keyword_match')
  }
  // new_contact_created fires only when the webhook just auto-created the
  // contact row. first_inbound_message fires whenever this is the contact's
  // first-ever customer-sent message — a superset that also catches
  // manually-imported contacts sending for the first time. We dispatch both
  // so users can pick whichever semantic they want; an automation that
  // listens to only one trigger runs only when that trigger matches.
  if (contactOutcome.wasCreated) automationTriggers.unshift('new_contact_created')
  if (isFirstInboundMessage) automationTriggers.unshift('first_inbound_message')
  for (const triggerType of automationTriggers) {
    runAutomationsForTrigger({
      accountId,
      triggerType,
      contactId: contactRecord.id,
      context: {
        message_text: inboundText,
        conversation_id: conversation.id,
      },
    }).catch((err) => console.error('[automations] dispatch failed:', err))
  }

  // message.received webhook (public API). Awaited — not fire-and-forget
  // — because we're inside the route's `after()` block, which only keeps
  // the function alive for promises it can see; a detached promise could
  // be frozen before it delivers. `dispatchWebhookEvent` early-exits
  // when the account has no matching endpoint and never throws.
  // (conversation.created is emitted earlier, right after the thread is
  // opened.)
  await dispatchWebhookEvent(supabaseAdmin(), accountId, 'message.received', {
    conversation_id: conversation.id,
    contact_id: contactRecord.id,
    whatsapp_message_id: message.id,
    content_type: contentType,
    text: contentText,
  })
}

async function parseMessageContent(
  message: WhatsAppMessage,
  accessToken: string
): Promise<{
  contentText: string | null
  mediaUrl: string | null
  mediaType: string | null
  /**
   * For interactive button / list replies: the stable id of the tapped
   * option (whatever we put on the button when sending). Used by the
   * Flows engine to advance the per-contact run; persisted to
   * `messages.interactive_reply_id` so the inbox bubble can render the
   * tap with the right affordance. Null for everything else.
   */
  interactiveReplyId: string | null
}> {
  // getMediaUrl signature is (mediaId, accessToken) — earlier code had
  // the args swapped, so every verification hit an invalid Meta URL and
  // fell through to the catch block, leaving mediaUrl as null. That's
  // why images showed up as empty bubbles in the inbox.
  const verifyAndBuildUrl = async (
    mediaId: string
  ): Promise<string | null> => {
    try {
      await getMediaUrl({ mediaId, accessToken })
      return `/api/whatsapp/media/${mediaId}`
    } catch (error) {
      console.error(
        `Failed to verify media ${mediaId} with Meta:`,
        error instanceof Error ? error.message : error
      )
      return null
    }
  }

  // Default shape — each case overrides only the fields it cares about.
  // Keeps the new `interactiveReplyId` field DRY across every return site.
  const empty = {
    contentText: null,
    mediaUrl: null,
    mediaType: null,
    interactiveReplyId: null,
  }

  switch (message.type) {
    case 'text':
      return { ...empty, contentText: message.text?.body || null }

    case 'image':
      if (message.image?.id) {
        return {
          ...empty,
          contentText: message.image.caption || null,
          mediaUrl: await verifyAndBuildUrl(message.image.id),
          mediaType: message.image.mime_type,
        }
      }
      return empty

    case 'video':
      if (message.video?.id) {
        return {
          ...empty,
          contentText: message.video.caption || null,
          mediaUrl: await verifyAndBuildUrl(message.video.id),
          mediaType: message.video.mime_type,
        }
      }
      return empty

    case 'document':
      if (message.document?.id) {
        return {
          ...empty,
          contentText:
            message.document.caption || message.document.filename || null,
          mediaUrl: await verifyAndBuildUrl(message.document.id),
          mediaType: message.document.mime_type,
        }
      }
      return empty

    case 'audio':
      if (message.audio?.id) {
        return {
          ...empty,
          mediaUrl: await verifyAndBuildUrl(message.audio.id),
          mediaType: message.audio.mime_type,
        }
      }
      return empty

    case 'sticker':
      // Stickers are images under the hood. Treat them as such so the
      // MessageBubble renders the <img>. The caller maps the DB
      // content_type to 'image' for the CHECK constraint.
      if (message.sticker?.id) {
        return {
          ...empty,
          mediaUrl: await verifyAndBuildUrl(message.sticker.id),
          mediaType: message.sticker.mime_type,
        }
      }
      return empty

    case 'location':
      if (message.location) {
        const loc = message.location
        const locationText = [loc.name, loc.address, `${loc.latitude},${loc.longitude}`]
          .filter(Boolean)
          .join(' - ')
        return { ...empty, contentText: locationText }
      }
      return empty

    case 'reaction':
      return { ...empty, contentText: message.reaction?.emoji || null }

    case 'interactive': {
      // The customer tapped a reply button or a list row on a message
      // we previously sent. Meta delivers `interactive.button_reply` for
      // 3-button messages and `interactive.list_reply` for list messages.
      // Use the human-readable title as contentText so the inbox bubble
      // renders the tap legibly ("Existing customer"), and stash the
      // stable id separately so the Flows engine can route on it.
      const reply =
        message.interactive?.button_reply ?? message.interactive?.list_reply
      if (reply?.id) {
        return {
          ...empty,
          contentText: reply.title || reply.id,
          interactiveReplyId: reply.id,
        }
      }
      return { ...empty, contentText: '[Interactive reply]' }
    }

    default:
      return {
        ...empty,
        contentText: `[Unsupported message type: ${message.type}]`,
      }
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ContactRow = any

interface ContactOutcome {
  contact: ContactRow
  /** True when this call created the row; drives new_contact_created
   *  automation dispatch in processMessage. */
  wasCreated: boolean
}

async function findOrCreateContact(
  accountId: string,
  configOwnerUserId: string,
  phone: string,
  name: string
): Promise<ContactOutcome | null> {
  // Find an existing contact for this account by phone. The shared
  // helper pre-filters in SQL by the last-8-digit suffix (so we don't
  // pull every contact on every inbound message) then applies the
  // strict `phonesMatch` in JS on the small candidate set. The same
  // helper backs the manual contact form and CSV import, so all three
  // paths agree on what "same number" means (issue #212).
  const existingContact = await findExistingContact(
    supabaseAdmin(),
    accountId,
    phone,
  )

  if (existingContact) {
    // Update name if it changed
    if (name && name !== existingContact.name) {
      await supabaseAdmin()
        .from('contacts')
        .update({ name, updated_at: new Date().toISOString() })
        .eq('id', existingContact.id)
    }
    return { contact: existingContact, wasCreated: false }
  }

  // Create new contact. account_id is the tenancy column;
  // user_id is the NOT NULL FK audit column (no inbound message
  // has a single "user who created" it — we attribute to the
  // WhatsApp config owner as a stable default).
  const { data: newContact, error: createError } = await supabaseAdmin()
    .from('contacts')
    .insert({
      account_id: accountId,
      user_id: configOwnerUserId,
      phone,
      name: name || phone,
    })
    .select()
    .single()

  if (createError) {
    // Lost a race: a concurrent inbound delivery (or another path)
    // created this contact between our lookup and insert, and the
    // unique index (migration 022) rejected the duplicate. Re-resolve
    // the existing row instead of dropping the message.
    if (isUniqueViolation(createError)) {
      const raced = await findExistingContact(supabaseAdmin(), accountId, phone)
      if (raced) return { contact: raced, wasCreated: false }
    }
    console.error('Error creating contact:', createError)
    return null
  }

  return { contact: newContact, wasCreated: true }
}

async function findOrCreateConversation(
  accountId: string,
  configOwnerUserId: string,
  contactId: string,
) {
  // Look for existing conversation in this account
  const { data: existing, error: findError } = await supabaseAdmin()
    .from('conversations')
    .select('*')
    .eq('account_id', accountId)
    .eq('contact_id', contactId)
    .single()

  if (!findError && existing) {
    return { conversation: existing, created: false }
  }

  // Create new conversation. Same tenancy + audit split as
  // findOrCreateContact above.
  const { data: newConv, error: createError } = await supabaseAdmin()
    .from('conversations')
    .insert({
      account_id: accountId,
      user_id: configOwnerUserId,
      contact_id: contactId,
    })
    .select()
    .single()

  if (createError) {
    console.error('Error creating conversation:', createError)
    return null
  }

  return { conversation: newConv, created: true }
}
