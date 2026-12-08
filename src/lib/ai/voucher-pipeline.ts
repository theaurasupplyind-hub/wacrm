import { getMediaUrl, downloadMedia } from '@/lib/whatsapp/meta-api'
import { engineSendText, engineSendInteractiveButtons } from '@/lib/flows/meta-send'
import { supabaseAdmin } from '@/lib/ai/admin-client'
import { extractVoucherData } from './voucher-extraction'
import { type MatchStatus, findExactClientSumMatches, montoDistance, NAME_MATCH_THRESHOLD, getMontoTolerancia, sanitizeClientName, pickStickyExact, captionMatchesClient, preferByCaption, isNameMatch, isStrongNameMatch, selectNameCandidates } from './voucher-matching'
import { loadVoucherContext, addPendingVoucher, removePendingVoucher, clearVoucherContext, consumePendingText, saveAwaitingMatch, clearAwaitingMatch, VOUCHER_CONFIRM_FRESH_MS } from './voucher-context'
import {
  matchVoucherByName,
  createVoucherReview,
  registrarPago,
  findClientMatchesFuzzy,
} from '../facbal/client'
import type { MatchVoucherCandidate, DestinationCandidate } from '../facbal/client'
import { runVoucherDryRun } from '../bot-beta/voucher-dryrun'
import { buildBotTrace } from '../bot-trace/build-trace'
import { recordBotTrace } from '../bot-trace/record'

const MEDIA_TIMEOUT_MS = 15_000

interface PipelineArgs {
  message: {
    id: string
    from: string
    type: string
    text?: string
    image?: { id: string; mime_type: string }
    document?: { id: string; mime_type: string }
    caption?: string | null
  }
  accessToken: string
  accountId: string
  userId: string
  contactId: string
  conversationId: string
}

function mediaTimeout(): Promise<never> {
  return new Promise((_, reject) =>
    setTimeout(() => reject(new Error('Media download timed out after 15s')), MEDIA_TIMEOUT_MS),
  )
}

function formatMonto(n: number): string {
  return `$${n.toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

function labelForIndex(i: number): string {
  return String.fromCharCode(65 + i)
}

function formatCandidatesMessage(cands: MatchVoucherCandidate[], monto: number | null): string {
  const clientesUnicos = new Set(cands.map(c => c.cliente_nombre)).size
  const intro = monto && monto > 0
    ? `Recibimos un pago de ${formatMonto(monto)}. Hay ${clientesUnicos} clientes posibles con facturas cercanas a ese monto.\n\n`
    : 'Comprobante con las siguientes facturas pendientes:\n\n'
  return intro +
    cands.map((c, i) => `${labelForIndex(i)}. ${c.cliente_nombre} — Factura ${c.numero_factura} — Saldo: ${formatMonto(c.saldo_pendiente)}`).join('\n') +
    '\n\nRespondé con la letra de la opción (A, B, C...).'
}

function formatMultiInvoiceMessage(
  candidates: MatchVoucherCandidate[],
  monto: number | null,
  clientName: string,
): string {
  const total = candidates.reduce((s, c) => s + c.saldo_pendiente, 0)
  return `Tu pago de ${formatMonto(monto ?? total)} coincide exactamente con el saldo total de ${clientName}. ¿Confirmás que querés pagar estas facturas?\n\n` +
    candidates.map((c, i) => `${labelForIndex(i)}. ${c.cliente_nombre} — Factura ${c.numero_factura} — Saldo: ${formatMonto(c.saldo_pendiente)}`).join('\n') +
    '\n\nRespondé "sí" o la letra de cada factura (ej: A, B).'
}

function normalizeDate(isoDate: string | null | undefined): string {
  if (!isoDate) return new Date().toISOString().slice(0, 10)
  const parts = isoDate.trim().split(/[-/]/)
  if (parts.length === 3) {
    if (parts[0] && parts[0].length === 4) {
      return `${parts[0]}-${parts[1].padStart(2, '0')}-${parts[2].padStart(2, '0')}`
    }
    if (parts[2] && parts[2].length === 4) {
      return `${parts[2]}-${parts[1].padStart(2, '0')}-${parts[0].padStart(2, '0')}`
    }
  }
  return isoDate
}

async function notify(args: {
  accountId: string
  userId: string
  conversationId: string
  contactId: string
  text: string
}): Promise<void> {
  try {
    await engineSendText(args)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.error('[voucher] notify failed:', msg)
  }
}

/**
 * Normaliza respuestas de aclaración A/B/C: minúsculas, sin tildes,
 * sin artículos ni muletillas ("la B", "opción B", "B de Juan", "2").
 */
function normalizeSelectionText(text: string): string {
  let s = (text || '').trim().toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
  s = s.replace(/^(la|el|los|las|opcion|opción)\s+/i, '').trim()
  s = s.replace(/\s+(de|del|para)\s+.*$/, '').trim()
  s = s.replace(/^[("'\[]+|[)"'.\]]+$/g, '').trim()
  return s
}

/**
 * Extrae un nombre de cliente de una respuesta de corrección:
 * "el cliente es Test", "es Test", "es para Test", "Test" (nombre suelto).
 * Usa `sanitizeClientName` para descartar basura. Null si no hay nombre.
 */
export function extractClientNameFromReply(text: string): string | null {
  const t = (text || '').trim()
  if (!t) return null
  const patterns = [
    /^(?:el\s+|la\s+)?cliente\s+es\s+(.+)$/i,
    /^es\s+para\s+(.+)$/i,
    /^es\s+(.+)$/i,
    /^para\s+(.+)$/i,
    /^a\s+nombre\s+de\s+(.+)$/i,
  ]
  for (const re of patterns) {
    const m = t.match(re)
    if (m?.[1]) {
      const name = sanitizeClientName(m[1].replace(/[?¿!.,;:]+$/g, '').trim())
      if (name) return name
    }
  }
  // Nombre suelto (1 a 3 palabras) — pero no si parece una letra/número/respuesta.
  if (!/^[a-zA-Z](\s*,\s*[a-zA-Z])+$/.test(t) && !/^[a-zA-Z]$/.test(t) && !/^\d{1,3}$/.test(t)) {
    const words = t.split(/\s+/).filter(Boolean)
    if (words.length >= 1 && words.length <= 3 && /^[A-Za-zÁÉÍÓÚáéíóúÑñ]/.test(t)) {
      const name = sanitizeClientName(t)
      if (name) return name
    }
  }
  return null
}

/**
 * ¿El texto parece una respuesta a la aclaración pendiente del voucher
 * (letra, número, "sí", n° de factura, nombre de candidato)?
 * Se usa en el webhook para no robar órdenes nuevas (pedidos, gastos,
 * asistencia) cuando hay un comprobante pendiente.
 */
export function isVoucherClarificationReply(
  text: string,
  candidates: MatchVoucherCandidate[],
): boolean {
  if (candidates.length === 0) return false
  if (interpretUserResponse(text, candidates)) return true
  if (interpretMultiInvoiceResponse(text, candidates).length > 0) return true
  return false
}

function interpretUserResponse(
  text: string,
  candidates: MatchVoucherCandidate[],
): MatchVoucherCandidate | null {
  if (candidates.length === 0) return null
  const cleaned = normalizeSelectionText(text)

  // "sí/ok" con un único candidato = confirmar ese (caso "¿Es correcto?").
  if (/^(si|confirmo?|ok|dale|adelante|todos?|todas)$/i.test(cleaned)) {
    return candidates.length === 1 ? candidates[0] : null
  }

  // Letra (A, B, C...) — tolera "la B", "opción B", "B."
  if (/^[a-z]$/.test(cleaned)) {
    const idx = cleaned.charCodeAt(0) - 97
    if (idx >= 0 && idx < candidates.length) {
      return candidates[idx]
    }
  }

  // Número 1-based ("2", "opción 2")
  if (/^\d{1,2}$/.test(cleaned)) {
    const idx = parseInt(cleaned, 10) - 1
    if (idx >= 0 && idx < candidates.length) {
      return candidates[idx]
    }
  }

  // Try matching by invoice number
  for (const c of candidates) {
    if (c.numero_factura.toLowerCase().includes(cleaned) || cleaned.includes(c.numero_factura.toLowerCase())) {
      return c
    }
  }

  // "la otra / la restante / la que queda": con 1 sola candidata es esa.
  if (candidates.length === 1 && /(^|\s)(otra|otro|restante|que queda|quedaba|la que falta)(\s|$)/i.test(cleaned)) {
    return candidates[0]
  }

  // Try matching by normalized name tokens (sin tildes en ambos lados)
  const nameTokens = (name: string) =>
    name.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').split(/\s+/).filter(Boolean)
  const inputTokens = nameTokens(cleaned)
  if (inputTokens.length > 0) {
    for (const c of candidates) {
      const ct = nameTokens(c.cliente_nombre)
      const match = inputTokens.some((t) => t.length >= 3 && ct.some((ctok) => ctok.includes(t) || t.includes(ctok)))
      if (match) return c
    }
  }

  return null
}

function interpretMultiInvoiceResponse(
  text: string,
  candidates: MatchVoucherCandidate[],
): MatchVoucherCandidate[] {
  const cleaned = text.trim().toLowerCase()

  // "si", "sí", "confirmar", "ok", "todas", "ambas", "las 2" → all candidates.
  // Las formas con dígito ("las 2") valen solo si coinciden con la cantidad.
  if (/^(si|sí|confirmo?|ok|dale|adelante|todos|todas|ambos|ambas|las dos|los dos)$/i.test(cleaned)) {
    return [...candidates]
  }
  const lasN = cleaned.match(/^(las?|los)\s+(\d+)$/)
  if (lasN && Number(lasN[2]) === candidates.length) {
    return [...candidates]
  }

  // Letras sueltas (A, B, AB, A,B, A y B): cada token debe ser UNA letra,
  // así "bastidores" no matchea y la "y" de "A y B" se ignora si sobra.
  const letterTokens = cleaned.split(/[\s,.\-/]+/).filter(Boolean)
  if (letterTokens.length > 0 && letterTokens.every((t) => /^[a-z]$/.test(t))) {
    const indices = [
      ...new Set(
        letterTokens
          .map((c) => c.charCodeAt(0) - 97)
          .filter((i) => i >= 0 && i < candidates.length),
      ),
    ]
    if (indices.length > 0) {
      return indices.map((i) => candidates[i])
    }
  }

  // Try parsing numbers separated by commas, spaces, "y", "e" — solo si el
  // texto es solo números y separadores ("2 bastidores" es un pedido, no "2").
  const numbersOnly = cleaned.match(/^[\d\s,.\-/y]+$/) && /\d/.test(cleaned)
  const numbers = numbersOnly ? cleaned.match(/\d+/g) : null
  if (numbers) {
    const indices = numbers.map(Number).filter((n) => n >= 1 && n <= candidates.length)
    if (indices.length > 0) {
      return indices.map((i) => candidates[i - 1])
    }
  }

  // Try matching by invoice numbers
  const matched: MatchVoucherCandidate[] = []
  for (const c of candidates) {
    if (c.numero_factura.toLowerCase().includes(cleaned) || cleaned.includes(c.numero_factura.toLowerCase())) {
      matched.push(c)
    }
  }
  if (matched.length > 0) return matched

  return []
}

/**
 * Revalida que la factura siga pendiente con el MISMO saldo antes de honrar
 * una confirmación vieja (pending con `createdAt` mayor a
 * `VOUCHER_CONFIRM_FRESH_MS`).
 *
 * Motivo: el TTL del pending se subió a 24 h para que "sí" tarde no caiga al
 * agente LLM, pero un pending viejo no puede pagar a ciegas — la factura pudo
 * haberse pagado o haber cambiado de saldo entre la pregunta y la respuesta.
 *
 * Devuelve `null` si sigue válida; si no, el motivo por el que NO se debe pagar.
 * Si FacBal falla tampoco se paga: mejor pedir de nuevo el comprobante que
 * arriesgar un pago duplicado.
 */
async function revalidateStaleInvoice(
  invoiceId: number,
  expectedSaldo: number,
  clientName: string | null,
): Promise<string | null> {
  try {
    const res = await matchVoucherByName({
      nombre_cliente: clientName,
      nombre_origen: null,
      nombre_destino: null,
      cbu_destino: null,
      cuit_destino: null,
      monto: expectedSaldo,
      // Búsqueda ancha (3% o $50) para ENCONTRAR la factura; la decisión se
      // toma con la comparación exacta de abajo.
      tolerancia: getMontoTolerancia(expectedSaldo),
      timeoutMs: 15_000,
    })
    const found = (res.invoice_candidates || []).find((c) => c.invoice_id === invoiceId)
    if (!found) return 'ya no figura pendiente en el sistema'
    if (Math.abs(found.saldo_pendiente - expectedSaldo) > 0.01) {
      return `el saldo cambió (ahora ${formatMonto(found.saldo_pendiente)})`
    }
    return null
  } catch (err) {
    console.error(
      '[voucher] revalidate failed invoice=%s:',
      invoiceId,
      err instanceof Error ? err.message : String(err),
    )
    return 'no pudimos verificarla en el sistema'
  }
}

export async function processVoucherMessage(args: PipelineArgs): Promise<void> {
  const { message, accessToken, accountId, userId, contactId, conversationId } = args
  const normalizedPhone = message.from
  const sendCtx = { accountId, userId, conversationId, contactId }
  const db = supabaseAdmin()

  // Un comprobante nuevo (imagen/PDF) supersede el follow-up de nombre/monto.
  await clearAwaitingMatch(db, conversationId)

  console.log('[voucher] START msg_id=%s phone=%s type=%s', message.id, normalizedPhone.slice(-6), message.type)

  // STEP 0 — Idempotencia: skip if this message was already processed
  if (message.type !== 'text' && message.id) {
    try {
      const { data: existing } = await db
        .from('voucher_extractions')
        .select('message_id')
        .eq('message_id', message.id)
        .maybeSingle()
      if (existing) {
        console.log('[voucher] SKIP duplicate msg_id=%s', message.id)
        return
      }
    } catch {
      // table might not exist, continue anyway
    }
  }

  // STEP 0b — Load context for multi-turn
  const ctx = await loadVoucherContext(db, conversationId)

  // STEP 0b — If there are pending items awaiting clarification and this is a text reply.
  // Se elige el pending que realmente matchea la respuesta (no siempre el
  // primero): con varios comprobantes en cola, "B" debe ir al pending
  // correcto. Los pendings sin candidatos se limpian en vez de repreguntar.
  const withCandidates = ctx.pending.filter((p) => p.candidates.length > 0)
  for (const stale of ctx.pending.filter((p) => p.candidates.length === 0)) {
    console.log('[voucher] dropping candidate-less pending msg=%s', stale.sourceMessageId)
    await removePendingVoucher(db, conversationId, stale.sourceMessageId)
  }
  const pendingItem =
    withCandidates.find((p) => isVoucherClarificationReply(message.text || '', p.candidates)) ||
    withCandidates.find((p) => p.multiInvoice) ||
    (withCandidates.length > 0 ? withCandidates[0] : null)
  if (pendingItem && (message.type === 'text' || message.text)) {
    const userText = message.text || ''
    console.log('[voucher] User reply to clarification: "%s" (pending msg=%s multiInvoice=%s)', userText, pendingItem.sourceMessageId, pendingItem.multiInvoice)

    // Confirmación tardía: el pending vive hasta 24 h (para que un "sí" no
    // caiga al agente LLM), pero un pending viejo no paga a ciegas. Pasados
    // los 30 min frescos se revalida la factura en FacBal antes de registrar.
    const askedAt = pendingItem.createdAt ?? 0
    const ageMs = askedAt > 0 ? Date.now() - askedAt : 0
    const staleConfirm = ageMs > VOUCHER_CONFIRM_FRESH_MS

    // "no" / "cancelar" anula el pending en vez de repreguntar en loop.
    if (isCancelReply(userText)) {
      await removePendingVoucher(db, conversationId, pendingItem.sourceMessageId)
      await notify({ ...sendCtx, text: 'Listo, no registré ningún pago. Si querés retomar, mandame de nuevo el comprobante.' })
      return
    }

    if (pendingItem.multiInvoice) {
      const selected = interpretMultiInvoiceResponse(userText, pendingItem.candidates)
      if (selected.length > 0) {
        if (staleConfirm) {
          const problems: string[] = []
          for (const inv of selected) {
            const reason = await revalidateStaleInvoice(
              inv.invoice_id,
              inv.saldo_pendiente,
              inv.cliente_nombre,
            )
            if (reason) problems.push(`Factura ${inv.numero_factura}: ${reason}`)
          }
          if (problems.length > 0) {
            await removePendingVoucher(db, conversationId, pendingItem.sourceMessageId)
            await notify({
              ...sendCtx,
              text: `Esa confirmación ya no se puede aplicar:\n${problems.join('\n')}\nReenviá el comprobante y lo revisamos de nuevo.`,
            })
            return
          }
        }
        await removePendingVoucher(db, conversationId, pendingItem.sourceMessageId)
        const fechaPago = normalizeDate(pendingItem.extraction.fecha)
        const metodoPendiente = methodFromMimeType(pendingItem.mediaMimeType)
        const paidList: string[] = []
        const errors: string[] = []
        let remaining = pendingItem.extraction.monto ?? 0

        for (const inv of selected) {
          const pago = Math.min(remaining, inv.saldo_pendiente)
          if (pago <= 0) continue

          try {
            await registrarPago({
              invoiceId: inv.invoice_id,
              monto: pago,
              fecha: fechaPago,
              method: metodoPendiente,
              entityType: pendingItem.bestDestination?.entity_type ?? undefined,
              entityId: pendingItem.bestDestination?.entity_id ?? undefined,
            })
            paidList.push(`${inv.cliente_nombre} — Factura ${inv.numero_factura}: ${formatMonto(pago)}`)
            remaining -= pago
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err)
            errors.push(`${inv.numero_factura}: ${msg}`)
          }
        }

        if (paidList.length > 0) {
          let reply = `Se registraron los pagos:\n${paidList.join('\n')}`
          if (remaining > 0) {
            reply += `\n\nQuedó un saldo de ${formatMonto(remaining)} sin asignar.`
          }
          if (errors.length > 0) {
            reply += `\n\nErrores al registrar:\n${errors.join('\n')}`
          }
          await notify({ ...sendCtx, text: reply })
        } else {
          await notify({
            ...sendCtx,
            text: errors.length > 0
              ? `No se pudo registrar ningún pago:\n${errors.join('\n')}\nUn agente lo revisará.`
              : 'No se pudo registrar ningún pago.',
          })
        }
      } else {
        const lines = pendingItem.candidates.map(
          (c, i) => `${labelForIndex(i)}. ${c.cliente_nombre} — Factura ${c.numero_factura} — Saldo: $${c.saldo_pendiente.toLocaleString('es-AR')}`,
        )
        await notify({
          ...sendCtx,
          text: 'No entendimos tu respuesta. Respondé con las letras separadas por coma (ej: A, B), decí "todas" o escribí CANCELAR.\n\n' + lines.join('\n'),
        })
      }
      return
    }
    let chosen = interpretUserResponse(userText, pendingItem.candidates)
    // ── Corrección de nombre: "el cliente es X" / "es X" / nombre suelto ──
    // Si la respuesta no elige una candidata pero nombra un cliente, se
    // re-busca por ese nombre (sin depender de las candidatas previas).
    if (!chosen) {
      const nameGuess = extractClientNameFromReply(userText)
      if (nameGuess) {
        try {
          const re = await matchVoucherByName({
            nombre_cliente: nameGuess,
            nombre_origen: nameGuess,
            nombre_destino: null,
            cbu_destino: null,
            cuit_destino: null,
            monto: pendingItem.extraction.monto,
            tolerancia: 50,
          })
          const cands = selectNameCandidates(nameGuess, re.invoice_candidates || [])
          console.log('[voucher] name correction "%s" -> %d candidates', nameGuess, cands.length)
          if (cands.length === 1) {
            chosen = cands[0]
          } else if (cands.length > 1) {
            await removePendingVoucher(db, conversationId, pendingItem.sourceMessageId)
            await addPendingVoucher(db, conversationId, {
              ...pendingItem,
              candidates: cands.slice(0, 15),
              multiInvoice: false,
            })
            const lines = cands.slice(0, 15).map(
              (c, i) => `${labelForIndex(i)}. ${c.cliente_nombre} — Factura ${c.numero_factura} — Saldo: ${formatMonto(c.saldo_pendiente)}`,
            )
            await notify({
              ...sendCtx,
              text: `${nameGuess} tiene ${cands.length} facturas pendientes:\n\n${lines.join('\n')}\n\nRespondé con la letra de la opción (A, B, C...).`,
            })
            return
          } else {
            await notify({ ...sendCtx, text: `No encontré facturas pendientes de ${nameGuess}.` })
            return
          }
        } catch (err) {
          console.error('[voucher] name correction search failed:', err instanceof Error ? err.message : String(err))
        }
      }
    }
    // "sí" pelado con N candidatos: no se sabe a cuál se refiere → pregunta
    // cuál, ofreciendo AMBAS. ("todas"/"ambas" sí pagan todo, van abajo.)
    if (!chosen && isBareYes(userText) && pendingItem.candidates.length > 1) {
      const lines = pendingItem.candidates.map(
        (c, i) => `${labelForIndex(i)}. ${c.cliente_nombre} — Factura ${c.numero_factura} — Saldo: ${formatMonto(c.saldo_pendiente)}`,
      )
      await notify({
        ...sendCtx,
        text: `¿A cuál te referís? Respondé con la letra (A, B...) o escribí AMBAS si son todas.\n\n${lines.join('\n')}`,
      })
      return
    }
    // "A y B" / "A,B" / "ambas" sobre un pending single: pagar cada elegida
    // (sin monto → cada una por su total; con monto → se reparte con tope).
    const multiChosen = !chosen ? interpretMultiInvoiceResponse(userText, pendingItem.candidates) : []
    if (!chosen && multiChosen.length > 1) {
      await removePendingVoucher(db, conversationId, pendingItem.sourceMessageId)
      const fechaPago = normalizeDate(pendingItem.extraction.fecha)
      const metodoPendiente = methodFromMimeType(pendingItem.mediaMimeType)
      const paidList: string[] = []
      const errors: string[] = []
      // Sin monto el total es abierto: cada factura se paga completa.
      let remaining = pendingItem.extraction.monto ?? Number.POSITIVE_INFINITY
      for (const inv of multiChosen) {
        const pago = Math.min(remaining, inv.saldo_pendiente)
        if (pago <= 0) continue
        // Staging solo con imagen real; en texto se saltea (backend exige
        // media) y nunca bloquea el pago.
        if (hasRealMedia(pendingItem)) {
          try {
            await createVoucherReview({
            source_message_id: pendingItem.sourceMessageId,
            wa_id: normalizedPhone,
            contact_name: null,
            extracted_monto: pago,
            extracted_fecha: pendingItem.extraction.fecha ?? null,
            extracted_referencia: null,
            extracted_banco: null,
            extracted_nombre_cliente: pendingItem.extraction.nombre_cliente ?? null,
            extracted_nombre_origen: pendingItem.extraction.nombre_origen ?? null,
            extracted_nombre_destino: pendingItem.extraction.nombre_destino ?? null,
            extracted_cbu_destino: null,
            extracted_cuit_destino: null,
            match_status: 'matched' as const,
            matched_invoice_id: inv.invoice_id,
            matched_invoice_numero: inv.numero_factura,
            matched_cliente_nombre: inv.cliente_nombre,
            matched_saldo_pendiente: inv.saldo_pendiente,
            entity_type: pendingItem.bestDestination?.entity_type ?? null,
            entity_id: pendingItem.bestDestination?.entity_id ?? null,
            entity_name: pendingItem.bestDestination?.entity_name ?? null,
            candidatas: [{
              invoice_id: inv.invoice_id,
              numero_factura: inv.numero_factura,
              saldo_pendiente: inv.saldo_pendiente,
              cliente_nombre: inv.cliente_nombre,
              fecha: inv.fecha,
            }],
            media_mime_type: pendingItem.mediaMimeType,
            media_base64: pendingItem.mediaBase64,
            })
          } catch (err) {
            console.error('[voucher] staging (multi) failed:', err instanceof Error ? err.message : String(err))
          }
        }
        try {
          await registrarPago({
            invoiceId: inv.invoice_id,
            monto: pago,
            fecha: fechaPago,
            method: metodoPendiente,
            entityType: pendingItem.bestDestination?.entity_type ?? undefined,
            entityId: pendingItem.bestDestination?.entity_id ?? undefined,
          })
          paidList.push(`${inv.cliente_nombre} — Factura ${inv.numero_factura}: ${formatMonto(pago)}`)
          remaining -= pago
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          errors.push(`${inv.numero_factura}: ${msg}`)
        }
      }
      if (paidList.length > 0) {
        let reply = `Se registraron los pagos:\n${paidList.join('\n')}`
        if (Number.isFinite(remaining) && remaining > 0) {
          reply += `\n\nQuedó un saldo de ${formatMonto(remaining)} sin asignar.`
        }
        if (errors.length > 0) {
          reply += `\n\nErrores al registrar:\n${errors.join('\n')}`
        }
        await notify({ ...sendCtx, text: reply })
      } else {
        await notify({
          ...sendCtx,
          text: errors.length > 0
            ? `No se pudo registrar ningún pago:\n${errors.join('\n')}\nUn agente lo revisará.`
            : 'No se pudo registrar ningún pago.',
        })
      }
      return
    }
    if (chosen) {
      const montoPago = pendingItem.extraction.monto ?? chosen.saldo_pendiente

      // Confirmación tardía: revalidar antes de pagar (ver revalidateStaleInvoice).
      if (staleConfirm) {
        const reason = await revalidateStaleInvoice(
          chosen.invoice_id,
          chosen.saldo_pendiente,
          chosen.cliente_nombre,
        )
        if (reason) {
          await removePendingVoucher(db, conversationId, pendingItem.sourceMessageId)
          await notify({
            ...sendCtx,
            text: `Esa confirmación ya no se puede aplicar: la factura ${chosen.numero_factura} ${reason}. Reenviá el comprobante y lo revisamos de nuevo.`,
          })
          return
        }
      }

      await removePendingVoucher(db, conversationId, pendingItem.sourceMessageId)

      // Los pendientes de voucher por texto ("Jo pago en efectivo", "Jo pago
      // en transferencia a Jorge") conservan su método tras la A/B.
      const metodoPendiente = methodFromMimeType(pendingItem.mediaMimeType)
      // Confirmado honesto: solo se avisa éxito si el pago se registró posta.
      let pagoOk = false
      let pagoError: string | null = null
      // Stage the confirmed match — solo con imagen real. Los vouchers por
      // texto no pasan por el review (el backend exige media_base64); van
      // directo al pago con auditoría local. El staging nunca bloquea el pago.
      if (hasRealMedia(pendingItem)) {
        try {
          const payload = {
          source_message_id: pendingItem.sourceMessageId,
          wa_id: normalizedPhone,
          contact_name: null,
          extracted_monto: pendingItem.extraction.monto ?? null,
          extracted_fecha: pendingItem.extraction.fecha ?? null,
          extracted_referencia: pendingItem.extraction.referencia ?? null,
          extracted_banco: pendingItem.extraction.banco ?? null,
          extracted_nombre_cliente: pendingItem.extraction.nombre_cliente ?? null,
          extracted_nombre_origen: pendingItem.extraction.nombre_origen ?? null,
          extracted_nombre_destino: pendingItem.extraction.nombre_destino ?? null,
          extracted_cbu_destino: pendingItem.extraction.cbu_destino ?? null,
          extracted_cuit_destino: pendingItem.extraction.cuit_destino ?? null,
          match_status: 'matched' as const,
          matched_invoice_id: chosen.invoice_id,
          matched_invoice_numero: chosen.numero_factura,
          matched_cliente_nombre: chosen.cliente_nombre,
          matched_saldo_pendiente: chosen.saldo_pendiente,
          entity_type: pendingItem.bestDestination?.entity_type ?? null,
          entity_id: pendingItem.bestDestination?.entity_id ?? null,
          entity_name: pendingItem.bestDestination?.entity_name ?? null,
          candidatas: pendingItem.candidates.map((c) => ({
            invoice_id: c.invoice_id,
            numero_factura: c.numero_factura,
            saldo_pendiente: c.saldo_pendiente,
            cliente_nombre: c.cliente_nombre,
            fecha: c.fecha,
          })),
          media_mime_type: pendingItem.mediaMimeType,
          media_base64: pendingItem.mediaBase64,
          }
          await createVoucherReview(payload)
          console.log('[voucher] Staged for review after user clarification')
        } catch (err) {
          console.error('[voucher] STAGING after clarification failed:', err instanceof Error ? err.message : String(err))
        }
      }

      if (montoPago > 0) {
        try {
          const fechaPago = normalizeDate(pendingItem.extraction.fecha)
          await registrarPago({
            invoiceId: chosen.invoice_id,
            monto: montoPago,
            fecha: fechaPago,
            method: metodoPendiente,
            entityType: pendingItem.bestDestination?.entity_type ?? undefined,
            entityId: pendingItem.bestDestination?.entity_id ?? undefined,
          })
          pagoOk = true
          console.log('[voucher] Payment registered after clarification: invoice=%s amount=%s', chosen.invoice_id, montoPago)
        } catch (err) {
          pagoError = err instanceof Error ? err.message : String(err)
          console.error('[voucher] PAYMENT after clarification failed:', pagoError)
        }
      } else {
        pagoError = 'monto inválido'
      }

      if (pagoOk) {
        await notify({
          ...sendCtx,
          text: (() => {
            const metodo = methodFromMimeType(pendingItem.mediaMimeType)
            const metodoLabel = metodo === 'Efectivo' ? ' en efectivo' : metodo === 'Transferencia' ? ' en transferencia' : ''
            const destino = pendingItem.extraction.nombre_destino ? ` a ${pendingItem.extraction.nombre_destino}` : ''
            return `Confirmado. Pago de ${formatMonto(pendingItem.extraction.monto ?? chosen.saldo_pendiente)}${metodoLabel}${destino} registrado para ${chosen.cliente_nombre} — Factura ${chosen.numero_factura}.`
          })(),
        })
      } else {
        await notify({
          ...sendCtx,
          text: `No pudimos registrar el pago de ${formatMonto(pendingItem.extraction.monto ?? chosen.saldo_pendiente)} — Factura ${chosen.numero_factura}${pagoError ? ` (${pagoError})` : ''}. Un agente lo revisará.`,
        })
      }
    } else {
      const lines = pendingItem.candidates.map(
        (c, i) => `${labelForIndex(i)}. ${c.cliente_nombre} — Factura ${c.numero_factura} — Saldo: $${c.saldo_pendiente.toLocaleString('es-AR')}`,
      )
      await notify({
        ...sendCtx,
        text: 'No entendimos tu respuesta. Respondé con la letra de la opción (A, B, C...); podés elegir varias (ej: A y B) o escribir CANCELAR.\n\n' + lines.join('\n'),
      })
    }
    return
  }

  // STEP 1 — ACK for new media message
  await notify({ ...sendCtx, text: 'Comprobante recibido, revisando, tomara un segundo...' })

  let mediaBase64: string
  let mimeType: string

  try {
    const mediaId =
      message.image?.id ??
      message.document?.id ??
      null

    mimeType =
      message.image?.mime_type ??
      message.document?.mime_type ??
      'application/octet-stream'

    if (!mediaId) {
      console.error('[voucher] NO_MEDIA_ID')
      await saveAttempt({
        messageId: message.id,
        contactId,
        matchStatus: 'no_match',
        errorMessage: 'No media ID in message',
      })
      return
    }

    console.log('[voucher] Downloading media id=%s mime=%s', mediaId, mimeType)
    const { url: downloadUrl } = await Promise.race([
      getMediaUrl({ mediaId, accessToken }),
      mediaTimeout(),
    ])
    const { buffer } = await Promise.race([
      downloadMedia({ downloadUrl, accessToken }),
      mediaTimeout(),
    ])
    mediaBase64 = Buffer.from(buffer).toString('base64')
    console.log('[voucher] Media downloaded size=%d bytes', buffer.length)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.error('[voucher] MEDIA_DOWNLOAD failed:', msg)
    await saveAttempt({
      messageId: message.id,
      contactId,
      matchStatus: 'no_match',
      errorMessage: `Media download: ${msg}`,
    })
    await notify({ ...sendCtx, text: 'No pudimos descargar la imagen.' })
    return
  }

  // STEP 2 — Downloaded, now analyzing
  let extractedAmount: number | null = null
  let extractedDate: string | null = null
  let extractedReference: string | null = null
  let extractedBank: string | null = null
  let extractedNombreCliente: string | null = null
  let extractedNombreOrigen: string | null = null
  let extractedNombreDestino: string | null = null
  let extractedCbuDestino: string | null = null
  let extractedCuitDestino: string | null = null
  let matchStatus: MatchStatus = 'no_match'
  let matchedInvoiceId: number | null = null
  let matchedInvoiceNumero: string | null = null
  let matchedClienteNombre: string | null = null
  let matchedSaldoPendiente: number | null = null
  let candidates: MatchVoucherCandidate[] = []
  /** Score de nombre de la factura auto-pagada (solo observabilidad, no veto). */
  let decisionNameScore: number | null = null
  const allDestinationCandidates: DestinationCandidate[] = []
  let bestDest: DestinationCandidate | null = null
  let mensajeRespuesta = 'Error inesperado al procesar el comprobante.'
  let errorMessage: string | null = null
  const debugInfo: Record<string, unknown> = {
    phase1: null,
    phase2: null,
    phase3: null,
    final: null,
  }

  try {
    console.log('[voucher] Calling OpenRouter model=%s', process.env.VOUCHER_AI_MODEL || 'google/gemini-3.5-flash-lite')
    const voucher = await extractVoucherData({
      base64: mediaBase64,
      mimeType,
    })

    extractedAmount = voucher.monto
    extractedDate = voucher.fecha
    extractedReference = voucher.referencia
    extractedBank = voucher.banco
    extractedNombreCliente = voucher.nombre_cliente
    extractedNombreOrigen = voucher.nombre_origen
    extractedNombreDestino = voucher.nombre_destino
    extractedCbuDestino = voucher.cbu_destino
    extractedCuitDestino = voucher.cuit_destino
    console.log(
      '[voucher] Extracted: monto=%s fecha=%s ref=%s banco=%s nombre=%s origen=%s destino=%s cbu=%s cuit=%s',
      voucher.monto, voucher.fecha, voucher.referencia, voucher.banco, voucher.nombre_cliente, voucher.nombre_origen, voucher.nombre_destino, voucher.cbu_destino, voucher.cuit_destino,
    )

    // El caption es una PREFERENCIA, no un veto: si la imagen vino con
    // "Jesus Daniel" prioriza a ese cliente (pago parcial), pero si no
    // matchea ningún cliente se cae al nombre/monto reales del comprobante.
    // Un caption inválido ("Gracias!", "Comprobante") se ignora. El nombre
    // extraído original se conserva por si el caption no sirve.
    const forcedCaptionRaw = args.message.caption?.trim() || null
    const isLetterSelectionCaption = forcedCaptionRaw ? /^[a-zA-Z]\s*$/.test(forcedCaptionRaw) || /^[a-zA-Z](\s*,\s*[a-zA-Z])+\s*$/.test(forcedCaptionRaw) : false
    const forcedCaptionCandidate = forcedCaptionRaw && !isLetterSelectionCaption && forcedCaptionRaw.length >= 3 ? forcedCaptionRaw : null
    const forcedCaption = forcedCaptionCandidate && sanitizeClientName(forcedCaptionCandidate) ? forcedCaptionCandidate : null
    if (forcedCaptionCandidate && !forcedCaption) {
      console.log('[voucher] forcedCaption descartado como inválido: "%s"', forcedCaptionCandidate)
      debugInfo.invalidCaption = forcedCaptionCandidate
    }
    // Nombres reales extraídos del comprobante, antes de que el caption los
    // pise: sirven de respaldo si el caption no matchea ningún cliente.
    const nombreClienteVoucher = voucher.nombre_cliente
    const nombreOrigenVoucher = voucher.nombre_origen
    // Nombre extraído (antes del override del caption) para el match local.
    const nombreParaMatch = nombreClienteVoucher ?? nombreOrigenVoucher ?? null
    if (forcedCaption) {
      console.log('[voucher] forcedCaption override: "%s" (replaces nombre_cliente="%s")', forcedCaption, voucher.nombre_cliente)
      extractedNombreCliente = forcedCaption
      extractedNombreOrigen = forcedCaption
      voucher.nombre_cliente = forcedCaption
      voucher.nombre_origen = forcedCaption
      debugInfo.forcedCaption = forcedCaption
    }

    // Nombres inválidos ("Gracias!", "Comprobante") nunca son un cliente:
    // se descartan para que el match use el cliente real extraído del
    // voucher (origen/destino) en vez de fallar a "no encontramos factura".
    // nombre_destino se conserva siempre (titular real de la cuenta destino,
    // sirve al destination matching aunque no sea el cliente pagador).
    const nombreClienteOriginal = voucher.nombre_cliente
    const nombreOrigenOriginal = voucher.nombre_origen
    if (nombreClienteOriginal && !sanitizeClientName(nombreClienteOriginal)) {
      console.log('[voucher] nombre_cliente descartado como inválido: "%s", se usará origen/destino del voucher', nombreClienteOriginal)
      voucher.nombre_cliente = null
      extractedNombreCliente = null
      debugInfo.invalidClientName = nombreClienteOriginal
    }
    if (nombreOrigenOriginal && !sanitizeClientName(nombreOrigenOriginal)) {
      console.log('[voucher] nombre_origen descartado como inválido: "%s"', nombreOrigenOriginal)
      voucher.nombre_origen = null
      extractedNombreOrigen = null
      debugInfo.invalidOriginName = nombreOrigenOriginal
    }

    // STEP 3 — Extracted, now match
    // Candidate pool — accumulates unique matches across phases 1-3
    interface PoolEntry {
      type: 'single' | 'sum'
      invoices: MatchVoucherCandidate[]
      total: number
      clientName: string
    }
    const candidatePool: PoolEntry[] = []
    const poolInvoiceIds = new Set<number>()

    function tryAddToPool(entry: PoolEntry): boolean {
      for (const inv of entry.invoices) {
        if (poolInvoiceIds.has(inv.invoice_id)) return false
      }
      for (const inv of entry.invoices) {
        poolInvoiceIds.add(inv.invoice_id)
      }
      candidatePool.push(entry)
      return true
    }

    // Store Phase 1 candidates for Phase 2 reuse
    let amountCandidatesP1: MatchVoucherCandidate[] = []
    // Sticky: exactos de Fase 1 (monto idéntico, post-filtro de caption).
    // Si al final no se encontró nada, un único exacto se entrega.
    const phase1Exact: MatchVoucherCandidate[] = []
    // Store Phase 3 candidates for name-based disambiguation (Phase 4)
    let nameCandidates: MatchVoucherCandidate[] = []

    // ── Phase 1: Exact amount (individual invoices) ──
    if (voucher.monto && voucher.monto > 0) {
      console.log('[voucher-debug] === Phase 1: Exact amount ===')
      console.log('[voucher-debug]   monto=%s', voucher.monto)
      const p1steps: Record<string, unknown>[] = []
      try {
        const amountResult = await matchVoucherByName({
          nombre_cliente: null,
          nombre_origen: null,
          nombre_destino: voucher.nombre_destino ?? null,
          cbu_destino: voucher.cbu_destino ?? null,
          cuit_destino: voucher.cuit_destino ?? null,
          monto: voucher.monto,
          tolerancia: 50,
          timeoutMs: 60_000,
        })
        amountCandidatesP1 = amountResult.invoice_candidates || []
        if (amountResult.destination_candidates?.length) {
          allDestinationCandidates.push(...amountResult.destination_candidates)
        }
        console.log('[voucher-debug] Phase 1 API: %d candidates, %d destinations', amountCandidatesP1.length, amountResult.destination_candidates?.length || 0)
        const phase1ApiResult = amountCandidatesP1.map(c => ({
          factura: c.numero_factura,
          cliente: c.cliente_nombre,
          saldo: c.saldo_pendiente,
          score: c.score,
        }))
        if (amountCandidatesP1.length > 0) {
          console.table(phase1ApiResult)
        }

        // El caption prioriza, no veta: si matchea algún exacto se usan esos;
        // si no matchea ninguno, se agregan todos los exactos (antes quedaba
        // el pool vacío y se perdía el monto exacto).
        const exactP1 = amountCandidatesP1.filter(
          (c) => montoDistance(voucher.monto!, c.saldo_pendiente) === 0,
        )
        const exactToAdd = preferByCaption(exactP1, forcedCaption, (c) => c.cliente_nombre)
        let exactCount = 0
        for (const c of exactToAdd) {
          phase1Exact.push(c)
          if (tryAddToPool({ type: 'single', invoices: [c], total: c.saldo_pendiente, clientName: c.cliente_nombre })) {
            exactCount++
          }
        }

        p1steps.push({
          step: 'Exact amount',
          input: phase1ApiResult,
          result: { apiCandidates: amountCandidatesP1.length, exactMatches: exactCount },
        })
        console.log('[voucher-debug] Phase 1: %d exact matches added to pool', exactCount)

        debugInfo.phase1 = {
          apiCall: { monto: voucher.monto, tolerancia: 50 },
          apiResult: phase1ApiResult,
          steps: p1steps,
          result: { apiCandidates: amountCandidatesP1.length, poolAdded: exactCount },
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        console.error('[voucher-debug] Phase 1 search FAILED:', msg)
        console.error('[voucher] Phase 1 search failed:', msg)
        errorMessage = [errorMessage, `Phase1: ${msg}`].filter(Boolean).join(' | ')
      }
    }

    // ── Phase 2: Exact sum of same client invoices ──
    if (voucher.monto && voucher.monto > 0) {
      console.log('[voucher-debug] === Phase 2: Exact sum of client invoices ===')
      const p2steps: Record<string, unknown>[] = []
      try {
        // Search ALL invoices with saldo in [0, 2*monto] so we can find
        // clients whose combined invoices sum to the voucher amount exactly.
        // Individual >= monto would already be caught by Phase 1.
        const p2Tolerancia = voucher.monto
        console.log('[voucher-debug] Phase 2 API: tolerancia=%s (full scan)', p2Tolerancia)
        const p2Result = await matchVoucherByName({
          nombre_cliente: null,
          nombre_origen: null,
          nombre_destino: voucher.nombre_destino ?? null,
          cbu_destino: voucher.cbu_destino ?? null,
          cuit_destino: voucher.cuit_destino ?? null,
          monto: voucher.monto,
          tolerancia: p2Tolerancia,
          timeoutMs: 60_000,
        })
        const allCandidates = (p2Result.invoice_candidates || [])
          .filter(c => c.saldo_pendiente < voucher.monto!)
        if (p2Result.destination_candidates?.length) {
          allDestinationCandidates.push(...p2Result.destination_candidates)
        }
        console.log('[voucher-debug] Phase 2 API: %d total candidates, %d with saldo < monto', (p2Result.invoice_candidates || []).length, allCandidates.length)
        const p2ApiResult = allCandidates.map(c => ({
          factura: c.numero_factura,
          cliente: c.cliente_nombre,
          saldo: c.saldo_pendiente,
          score: c.score,
        }))
        if (allCandidates.length > 0) {
          console.table(p2ApiResult)
        }

        const exactSums = findExactClientSumMatches(voucher.monto, allCandidates)
        const sumsToAdd = preferByCaption(exactSums, forcedCaption, (g) => g.clientName)
        let sumCount = 0
        for (const group of sumsToAdd) {
          if (tryAddToPool({ type: 'sum', invoices: group.invoices, total: group.total, clientName: group.clientName })) {
            sumCount++
          }
        }

        p2steps.push({
          step: 'Exact sum',
          result: { totalGroups: exactSums.length, addedToPool: sumCount, groups: exactSums.map(s => ({ clientName: s.clientName, total: s.total, invoices: s.invoices.map(i => i.numero_factura) })) },
        })
        console.log('[voucher-debug] Phase 2: %d sum groups added to pool', sumCount)

        debugInfo.phase2 = {
          apiCall: { monto: voucher.monto, tolerancia: p2Tolerancia },
          apiResult: p2ApiResult,
          steps: p2steps,
          result: { groupsFound: exactSums.length, poolAdded: sumCount },
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        console.error('[voucher-debug] Phase 2 search FAILED:', msg)
        console.error('[voucher] Phase 2 search failed:', msg)
        errorMessage = [errorMessage, `Phase2: ${msg}`].filter(Boolean).join(' | ')
      }
    }

    // ── Phase 3: Name-based + exact amount ──
    if (voucher.nombre_cliente || voucher.nombre_origen) {
      console.log('[voucher-debug] === Phase 3: Name + amount ===')
      console.log('[voucher-debug]   nombre_cliente="%s" nombre_origen="%s" monto=%s',
        voucher.nombre_cliente, voucher.nombre_origen, voucher.monto)
      const p3steps: Record<string, unknown>[] = []
      try {
        const nameResult = await matchVoucherByName({
          nombre_cliente: voucher.nombre_cliente,
          nombre_origen: voucher.nombre_origen,
          nombre_destino: voucher.nombre_destino,
          cbu_destino: voucher.cbu_destino,
          cuit_destino: voucher.cuit_destino,
          monto: voucher.monto,
          tolerancia: 50,
        })
        nameCandidates = nameResult.invoice_candidates || []
        if (nameResult.destination_candidates?.length) {
          allDestinationCandidates.push(...nameResult.destination_candidates)
        }
        console.log('[voucher-debug] Phase 3 API: %d candidates, %d destinations', nameCandidates.length, nameResult.destination_candidates?.length || 0)

        // Si el caption no matcheó ningún cliente ni hubo score confiable,
        // reintentar con el nombre real del comprobante (el caption no debe
        // borrar el nombre que traía el voucher).
        const captionHasNameMatchP3 = forcedCaption
          ? nameCandidates.some(c => captionMatchesClient(forcedCaption, c.cliente_nombre))
          : false
        const hasReliableP3 = nameCandidates.some(c => c.score >= NAME_MATCH_THRESHOLD)
        if (forcedCaption && !captionHasNameMatchP3 && !hasReliableP3 && (nombreClienteVoucher || nombreOrigenVoucher)) {
          console.log('[voucher-debug] Phase 3 retry con nombre real del voucher (caption sin match): cliente="%s" origen="%s"', nombreClienteVoucher, nombreOrigenVoucher)
          try {
            const retryResult = await matchVoucherByName({
              nombre_cliente: nombreClienteVoucher,
              nombre_origen: nombreOrigenVoucher,
              nombre_destino: voucher.nombre_destino,
              cbu_destino: voucher.cbu_destino,
              cuit_destino: voucher.cuit_destino,
              monto: voucher.monto,
              tolerancia: 50,
            })
            if (retryResult.destination_candidates?.length) {
              allDestinationCandidates.push(...retryResult.destination_candidates)
            }
            if ((retryResult.invoice_candidates || []).length > 0) {
              nameCandidates = retryResult.invoice_candidates
              console.log('[voucher-debug] Phase 3 retry: %d candidates', nameCandidates.length)
            }
          } catch (retryErr) {
            const msg = retryErr instanceof Error ? retryErr.message : String(retryErr)
            console.error('[voucher-debug] Phase 3 retry failed:', msg)
          }
        }

        const phase3ApiResult = nameCandidates.map(c => ({
          factura: c.numero_factura,
          cliente: c.cliente_nombre,
          saldo: c.saldo_pendiente,
          score: c.score,
        }))
        if (nameCandidates.length > 0) {
          console.table(phase3ApiResult)
        }

        let nameExactCount = 0
        const tolNombre = voucher.monto && voucher.monto > 0 ? getMontoTolerancia(voucher.monto) : null
        for (const c of nameCandidates) {
          const isForcedMatch = forcedCaption ? captionMatchesClient(forcedCaption, c.cliente_nombre) : false
          if (isNameMatch(nombreParaMatch, c) || isForcedMatch) {
            // Igual que dryrun: el saldo debe estar dentro de la tolerancia
            // del monto (3%), salvo que no haya monto (nombre puro).
            if (!isForcedMatch && tolNombre != null && montoDistance(voucher.monto!, c.saldo_pendiente) > tolNombre) {
              continue
            }
            if (tryAddToPool({ type: 'single', invoices: [c], total: c.saldo_pendiente, clientName: c.cliente_nombre })) {
              nameExactCount++
            }
          }
        }

        p3steps.push({
          step: 'Name match',
          input: phase3ApiResult,
          result: { apiCandidates: nameCandidates.length, exactWithName: nameExactCount },
        })
        console.log('[voucher-debug] Phase 3: %d name matches added to pool', nameExactCount)

        debugInfo.phase3 = {
          apiCall: { nombre_cliente: voucher.nombre_cliente, nombre_origen: voucher.nombre_origen, monto: voucher.monto, tolerancia: 50 },
          apiResult: phase3ApiResult,
          steps: p3steps,
          result: { apiCandidates: nameCandidates.length, poolAdded: nameExactCount },
          nameCandidates: nameCandidates.map(c => ({
            invoice_id: c.invoice_id,
            factura: c.numero_factura,
            cliente: c.cliente_nombre,
            saldo: c.saldo_pendiente,
            score: c.score,
          })),
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        console.error('[voucher-debug] Phase 3 search FAILED:', msg)
        console.error('[voucher] Phase 3 search failed:', msg)
        errorMessage = [errorMessage, `Phase3: ${msg}`].filter(Boolean).join(' | ')
      }
    }

    // ── Phase 4: Name-based resolution ──
    console.log('[voucher-debug] === Phase 4: Name resolution ===')
    console.log('[voucher-debug]   candidatePool size=%d', candidatePool.length)

    const p4steps: Record<string, unknown>[] = []
    const hasName = voucher.nombre_cliente?.trim()
                  || voucher.nombre_origen?.trim()
                  || voucher.nombre_destino?.trim()

    const nameIsReliable = nameCandidates.length > 0
      && nameCandidates.some(c => isNameMatch(nombreParaMatch, c))
    // El caption solo filtra si realmente matchea algún candidato; si no,
    // se usa el score (el caption no debe vetar ni dejar el pool vacío).
    const captionHasMatch = forcedCaption
      ? nameCandidates.some(c => captionMatchesClient(forcedCaption, c.cliente_nombre))
      : false
    const effectiveReliable = nameIsReliable || captionHasMatch
    const nameFilter = (c: MatchVoucherCandidate) =>
      captionHasMatch ? captionMatchesClient(forcedCaption!, c.cliente_nombre) : isNameMatch(nombreParaMatch, c)

    console.log('[voucher-debug] Phase 4: hasName=%s nameIsReliable=%s captionHasMatch=%s nameCands=%d',
      !!hasName, nameIsReliable, captionHasMatch, nameCandidates.length)

    // CASE A: Pool has multiple entries → narrow down by name
    if (candidatePool.length > 1 && effectiveReliable) {
      const highScoreIds = new Set(
        nameCandidates.filter(nameFilter).map(c => c.invoice_id)
      )
      const filteredPool = candidatePool.filter(entry =>
        entry.invoices.some(inv => highScoreIds.has(inv.invoice_id))
      )
      if (filteredPool.length === 1) {
        candidatePool.length = 0
        candidatePool.push(...filteredPool)
        p4steps.push({ step: 'Narrow pool by name', result: { narrowedTo: 1 } })
        console.log('[voucher-debug] Phase 4: narrowed pool to 1 via name match')
      } else {
        p4steps.push({ step: 'Narrow pool by name', result: { narrowedTo: filteredPool.length, kept: filteredPool.length > 0 ? 'partial' : 'none' } })
      }
    }

    // CASE B: Pool is empty → try to add best name match
    if (candidatePool.length === 0 && effectiveReliable) {
      const eligible = nameCandidates.filter(nameFilter)
      const bestMatch = eligible.sort((a, b) => b.score - a.score)[0]
      if (bestMatch) {
        if (tryAddToPool({ type: 'single', invoices: [bestMatch], total: bestMatch.saldo_pendiente, clientName: bestMatch.cliente_nombre })) {
          p4steps.push({ step: 'Add best name match', result: { factura: bestMatch.numero_factura, cliente: bestMatch.cliente_nombre, score: bestMatch.score, saldo: bestMatch.saldo_pendiente, added: true } })
          console.log('[voucher-debug] Phase 4: added best name match (score=%s, saldo=%s)', bestMatch.score, bestMatch.saldo_pendiente)
        }
      }
    }

    // CASE B2: Pool vacío pero el voucher trae un nombre rescatable
    // (origen/destino, o cliente válido cuyo monto no coincidió) → búsqueda
    // solo por nombre, sin filtro de monto. Evita el "no encontramos ninguna
    // factura" cuando el nombre_cliente era basura ("Gracias!") pero el
    // comprobante sí identifica al cliente real.
    if (candidatePool.length === 0) {
      const fallbackName =
        sanitizeClientName(nombreOrigenVoucher) ??
        sanitizeClientName(nombreClienteVoucher) ??
        sanitizeClientName(voucher.nombre_destino) ??
        (effectiveReliable ? null : sanitizeClientName(forcedCaption))
      if (fallbackName) {
        console.log('[voucher-debug] Phase 4b: fallback name-only search nombre="%s"', fallbackName)
        try {
          const fbResult = await matchVoucherByName({
            nombre_cliente: fallbackName,
            nombre_origen: fallbackName,
            nombre_destino: null,
            cbu_destino: null,
            cuit_destino: null,
            monto: null,
            tolerancia: 50,
            timeoutMs: 20_000,
          })
          if (fbResult.destination_candidates?.length) {
            allDestinationCandidates.push(...fbResult.destination_candidates)
          }
          const fbCands = (fbResult.invoice_candidates || [])
            .filter((c) => c.saldo_pendiente > 0 && isNameMatch(fallbackName, c))
            .sort((a, b) => b.score - a.score)
          console.log('[voucher-debug] Phase 4b: %d candidates for "%s"', fbCands.length, fallbackName)
          if (fbCands.length === 1) {
            if (tryAddToPool({ type: 'single', invoices: [fbCands[0]], total: fbCands[0].saldo_pendiente, clientName: fbCands[0].cliente_nombre })) {
              p4steps.push({ step: 'Fallback name-only match', result: { factura: fbCands[0].numero_factura, cliente: fbCands[0].cliente_nombre, score: fbCands[0].score, added: true } })
            }
          } else if (fbCands.length > 1) {
            matchStatus = 'ambiguous'
            candidates = fbCands.slice(0, 15)
            const lineas = candidates.map(
              (c, i) => `${labelForIndex(i)}. ${c.cliente_nombre} — Factura ${c.numero_factura} — Saldo: ${formatMonto(c.saldo_pendiente)}`,
            )
            mensajeRespuesta = voucher.monto && voucher.monto > 0
              ? `Recibimos un pago de ${formatMonto(voucher.monto)}. Lo asociamos al cliente "${fallbackName}" del comprobante, que tiene estas facturas pendientes:\n\n${lineas.join('\n')}\n\nRespondé con la letra de la opción (A, B, C...).`
              : `Asociamos el comprobante al cliente "${fallbackName}", que tiene estas facturas pendientes:\n\n${lineas.join('\n')}\n\nRespondé con la letra de la opción (A, B, C...).`
            p4steps.push({ step: 'Fallback name-only match', result: { nombre: fallbackName, candidates: fbCands.length, shown: candidates.length } })
            console.log('[voucher] Phase 4b: showing %d fallback candidates for "%s"', candidates.length, fallbackName)
          } else {
            p4steps.push({ step: 'Fallback name-only match', result: { nombre: fallbackName, candidates: 0 } })
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          console.error('[voucher-debug] Phase 4b fallback search failed:', msg)
          errorMessage = [errorMessage, `Phase4b: ${msg}`].filter(Boolean).join(' | ')
        }
      }
    }

    // CASE C: Pool still empty AND name not reliable → ask directly
    if (candidatePool.length === 0 && !effectiveReliable && matchStatus !== 'ambiguous') {
      matchStatus = 'ambiguous'
      mensajeRespuesta = voucher.monto && voucher.monto > 0
        ? `Recibimos un pago de ${formatMonto(voucher.monto)}. Decinos el nombre exacto del cliente para identificar la factura.`
        : 'Decinos el nombre exacto del cliente para identificar la factura.'
      p4steps.push({ step: 'Ask for client name', reason: 'name not reliable' })
      console.log('[voucher] Phase 4: no reliable name, asking for client name')
    }

    debugInfo.phase4 = {
      hasName: !!hasName,
      nameIsReliable,
      nameCandidatesCount: nameCandidates.length,
      bestNameScore: nameCandidates.length > 0
        ? Math.max(...nameCandidates.map(c => c.score)) : null,
      poolBefore: candidatePool.length,
      steps: p4steps,
      result: candidatePool.length,
    }

    // ── Decision after phase 4 ──
    console.log('[voucher-debug] === Decision after phase 4 ===')
    console.log('[voucher-debug]   candidatePool size=%d', candidatePool.length)

    if (candidatePool.length === 0 && matchStatus !== 'ambiguous') {
      // ── Phase 5: Wide search / partial payment ──
      console.log('[voucher-debug] === Phase 5: Wide search / partial payment ===')
      let phase4Cands: MatchVoucherCandidate[] = []
      let phase4Timeout = false

      try {
        const wideTolerancia = Math.min(Math.max(10_000, (voucher.monto ?? 0) * 0.5), 50_000)
        console.log('[voucher-debug] Phase 5: wide search tolerancia=%s', wideTolerancia)
        const wideResult = await matchVoucherByName({
          nombre_cliente: null,
          nombre_origen: null,
          nombre_destino: voucher.nombre_destino ?? null,
          cbu_destino: voucher.cbu_destino ?? null,
          cuit_destino: voucher.cuit_destino ?? null,
          monto: voucher.monto,
          tolerancia: wideTolerancia,
        })
        phase4Cands = wideResult.invoice_candidates || []
        if (wideResult.destination_candidates?.length) {
          allDestinationCandidates.push(...wideResult.destination_candidates)
        }
        // Filter to invoices with saldo >= monto (no overpayments)
        phase4Cands = phase4Cands.filter(c => c.saldo_pendiente >= (voucher.monto ?? 0))
        console.log('[voucher-debug] Phase 5: wide search returned %d candidates, %d destinations (after saldo>=monto filter)', phase4Cands.length, wideResult.destination_candidates?.length || 0)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        console.error('[voucher-debug] Phase 5 wide search failed:', msg)
        phase4Timeout = true
      }

      if (phase4Cands.length > 0 && phase4Cands.length <= 15) {
        // Manageable — show all to user
        candidates = phase4Cands
        matchStatus = 'ambiguous'
        const clientesUnicos = new Set(phase4Cands.map(c => c.cliente_nombre)).size
        console.table(phase4Cands.map(c => ({
          factura: c.numero_factura,
          cliente: c.cliente_nombre,
          saldo: c.saldo_pendiente,
        })))
        const intro = voucher.monto && voucher.monto > 0
          ? `Recibimos un pago de ${formatMonto(voucher.monto)}. Hay ${clientesUnicos} clientes posibles con facturas cercanas a ese monto.\n\n`
          : 'No pudimos leer el monto del comprobante. Estas son las facturas pendientes:\n\n'
        mensajeRespuesta = intro +
          phase4Cands.map((c, i) => `${labelForIndex(i)}. ${c.cliente_nombre} — Factura ${c.numero_factura} — Saldo: ${formatMonto(c.saldo_pendiente)}`).join('\n') +
          '\n\nRespondé con la letra de la opción (A, B, C...).'
        console.log('[voucher] Phase 5: showing %d candidates (%d clients) to user', phase4Cands.length, clientesUnicos)
      } else if (phase4Cands.length > 15 || phase4Timeout) {
        // Too many or timeout — ask for exact client name first
        matchStatus = 'ambiguous'
        mensajeRespuesta = voucher.monto && voucher.monto > 0
          ? `Recibimos un pago de ${formatMonto(voucher.monto)}. Decinos el nombre exacto del cliente para identificar la factura.`
          : 'Decinos el nombre exacto del cliente para identificar la factura.'
        console.log('[voucher] Phase 5: asking for client name (%d cands, timeout=%s)', phase4Cands.length, phase4Timeout)
      } else {
        console.log('[voucher-debug] Phase 5: no candidates found')
        matchStatus = 'no_match'
        mensajeRespuesta = voucher.monto && voucher.monto > 0
          ? `Recibimos un pago de ${formatMonto(voucher.monto)} pero no encontramos ninguna factura pendiente. Un agente lo revisará.`
          : 'No pudimos leer el monto del comprobante. Un agente lo revisará.'
      }

      debugInfo.phase5 = {
        wideSearch: { tolerancia: Math.min(Math.max(10_000, (voucher.monto ?? 0) * 0.5), 50_000), candidates: phase4Cands.length, timeout: phase4Timeout },
        result: { status: matchStatus, candidatesShown: phase4Cands.length > 0 && phase4Cands.length <= 15 ? phase4Cands.length : 0 },
      }
    } else if (candidatePool.length === 1) {
      const entry = candidatePool[0]
      if (entry.type === 'single') {
        // 1 factura con monto exacto → se registra directo (no se pregunta).
        // El nombre es una pista, no un veto: con UNA sola factura y saldo
        // exacto, preguntar por el nombre no desambiga nada (los pagos de
        // clientes vienen como "Cesar Adolfo Gutierrez Vasquez" contra un
        // cliente "Cesar Detalles"). Se registra el score en debugInfo para
        // auditar los auto-pagos con nombre distinto. Ver
        // docs/bots/decisiones-y-gotchas.md §14.
        const bestInvoice = entry.invoices[0]
        matchStatus = 'matched'
        matchedInvoiceId = bestInvoice.invoice_id
        matchedInvoiceNumero = bestInvoice.numero_factura
        matchedClienteNombre = bestInvoice.cliente_nombre
        matchedSaldoPendiente = bestInvoice.saldo_pendiente
        candidates = entry.invoices
        decisionNameScore =
          nameCandidates.find(c => c.invoice_id === bestInvoice.invoice_id)?.score ?? null
        mensajeRespuesta = bestInvoice.cliente_nombre
          ? `Confirmado. Pago de ${formatMonto(entry.total)} registrado para ${bestInvoice.cliente_nombre} — Factura ${bestInvoice.numero_factura}.`
          : `Confirmado. Pago de ${formatMonto(entry.total)} registrado para la factura ${bestInvoice.numero_factura}.`
        console.log('[voucher-debug] Decision: matched (single exact, invoice=%s nameScore=%s)', bestInvoice.numero_factura, decisionNameScore)
      } else {
        matchStatus = 'multi_invoice'
        candidates = entry.invoices
        mensajeRespuesta = formatMultiInvoiceMessage(entry.invoices, voucher.monto, entry.clientName)
        console.log('[voucher-debug] Decision: multi_invoice (exact sum, client=%s, invoices=%d)', entry.clientName, entry.invoices.length)
      }
    } else {
      // Multiple pool entries — show all to user
      matchStatus = 'ambiguous'
      candidates = candidatePool.flatMap(e => e.invoices)
      const lineas = candidatePool.map((e, i) => {
        if (e.type === 'single') {
          return `${labelForIndex(i)}. ${e.clientName} — Factura ${e.invoices[0].numero_factura} — Saldo: ${formatMonto(e.total)}`
        }
        return `${labelForIndex(i)}. ${e.clientName} — Suma de ${e.invoices.length} facturas: ${formatMonto(e.total)}`
      })
      const intro = `Recibimos un pago de ${formatMonto(voucher.monto ?? candidatePool[0].total)}. ${candidatePool.length} opciones posibles:\n\n`
      mensajeRespuesta = intro + lineas.join('\n') + '\n\nRespondé con la letra de la opción (A, B, C...).'
      console.log('[voucher-debug] Decision: ambiguous (%d pool entries)', candidatePool.length)
    }

    // Sticky Fase 1: si no se encontró nada pero hay UN único exacto por
    // monto, se entrega (monto idéntico = señal más fuerte). Con 2+ exactos
    // o ambigüedad real se mantiene lo decidido arriba (preguntar).
    const sticky = pickStickyExact(phase1Exact, matchStatus, candidatePool.length)
    if (sticky) {
      matchStatus = 'matched'
      matchedInvoiceId = sticky.invoice_id
      matchedInvoiceNumero = sticky.numero_factura
      matchedClienteNombre = sticky.cliente_nombre
      matchedSaldoPendiente = sticky.saldo_pendiente
      candidates = [sticky]
      mensajeRespuesta = sticky.cliente_nombre
        ? `Confirmado. Pago de ${formatMonto(sticky.saldo_pendiente)} registrado para ${sticky.cliente_nombre} — Factura ${sticky.numero_factura}.`
        : `Confirmado. Pago de ${formatMonto(sticky.saldo_pendiente)} registrado para la factura ${sticky.numero_factura}.`
      debugInfo.stickyFallback = { factura: sticky.numero_factura, cliente: sticky.cliente_nombre, saldo: sticky.saldo_pendiente }
      console.log('[voucher-debug] Decision: matched via sticky Fase 1 exact (invoice=%s)', sticky.numero_factura)
    }

    debugInfo.decision = {
      poolSize: candidatePool.length,
      entries: candidatePool.map(e => ({
        type: e.type,
        clientName: e.clientName,
        total: e.total,
        invoiceCount: e.invoices.length,
      })),
      finalStatus: matchStatus,
      nameScore: decisionNameScore,
    }

    console.log('[voucher-debug] === FINAL RESULT ===')
    console.log('[voucher-debug]   matchStatus=%s', matchStatus)
    console.log('[voucher-debug]   matchedInvoiceId=%s', matchedInvoiceId)
    console.log('[voucher-debug]   matchedInvoiceNumero=%s', matchedInvoiceNumero)
    console.log('[voucher-debug]   matchedClienteNombre=%s', matchedClienteNombre)
    console.log('[voucher-debug]   matchedSaldoPendiente=%s', matchedSaldoPendiente)
    console.log('[voucher-debug]   errorMessage=%s', errorMessage)
    console.log('[voucher-debug]   mensajeRespuesta: %s', mensajeRespuesta)

    debugInfo.final = {
      matchStatus,
      matchedInvoiceId,
      matchedInvoiceNumero,
      matchedClienteNombre,
      matchedSaldoPendiente,
      errorMessage,
    }

    bestDest = allDestinationCandidates.length > 0
      ? allDestinationCandidates.reduce((a, b) => a.score >= b.score ? a : b)
      : null
    if (bestDest) {
      debugInfo.final_destination = {
        entity_type: bestDest.entity_type,
        entity_id: bestDest.entity_id,
        entity_name: bestDest.entity_name,
        match_field: bestDest.match_field,
        score: bestDest.score,
      }
    }
    console.log('[voucher-debug]   destinationCandidates=%d bestDest=%s',
      allDestinationCandidates.length,
      bestDest ? `${bestDest.entity_type}:${bestDest.entity_id} (${bestDest.entity_name}, score=${bestDest.score})` : 'none')

  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.error('[voucher] EXTRACTION failed:', msg)
    errorMessage = `Extraction: ${msg}`
    matchStatus = 'no_match'
    mensajeRespuesta =
      'Gracias por tu comprobante. No pudimos leerlo automáticamente.'
  }

  // STEP 5 — Stage to backend_gal for ALL statuses (matched, ambiguous, no_match)
  // so they appear in the FacGal review panel. Only ambiguous also saves context
  // for multi-turn follow-up.
  async function stageVoucher(stageStatus: 'matched' | 'ambiguous' | 'no_match', reviewStatus?: string): Promise<void> {
    try {
      const payload = {
        source_message_id: message.id,
        wa_id: normalizedPhone,
        contact_name: null,
        extracted_monto: extractedAmount,
        extracted_fecha: extractedDate,
        extracted_referencia: extractedReference,
        extracted_banco: extractedBank,
        extracted_nombre_cliente: extractedNombreCliente,
        extracted_nombre_origen: extractedNombreOrigen,
        extracted_nombre_destino: extractedNombreDestino,
        extracted_cbu_destino: extractedCbuDestino,
        extracted_cuit_destino: extractedCuitDestino,
        match_status: stageStatus,
        review_status: reviewStatus,
        matched_invoice_id: matchedInvoiceId,
        matched_invoice_numero: matchedInvoiceNumero,
        matched_cliente_nombre: matchedClienteNombre,
        matched_saldo_pendiente: matchedSaldoPendiente,
        entity_type: bestDest?.entity_type ?? null,
        entity_id: bestDest?.entity_id ?? null,
        entity_name: bestDest?.entity_name ?? null,
        candidatas: candidates.map((c) => ({
          invoice_id: c.invoice_id,
          numero_factura: c.numero_factura,
          saldo_pendiente: c.saldo_pendiente,
          cliente_nombre: c.cliente_nombre,
          fecha: c.fecha,
        })),
        media_mime_type: mimeType,
        media_base64: mediaBase64,
      }
      await createVoucherReview(payload)
      console.log('[voucher] Staged for manual review (status=%s)', stageStatus)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      console.error('[voucher] STAGING failed:', msg)
      errorMessage = [errorMessage, `Staging: ${msg}`].filter(Boolean).join(' | ')
    }
  }

  // Stage to backend_gal first
  if (matchStatus === 'matched') {
    await stageVoucher('matched', 'completed')
  } else {
    const stageStatus: 'matched' | 'ambiguous' | 'no_match' =
      matchStatus === 'multi_invoice' ? 'ambiguous' : matchStatus
    await stageVoucher(stageStatus)
  }

  // If matched, register the actual payment — imagen siempre Transferencia
  if (matchStatus === 'matched' && matchedInvoiceId !== null && extractedAmount !== null && extractedAmount > 0) {
    try {
      const fechaPago = normalizeDate(extractedDate)
      await registrarPago({
        invoiceId: matchedInvoiceId,
        monto: extractedAmount,
        fecha: fechaPago,
        method: 'Transferencia',
        entityType: bestDest?.entity_type ?? undefined,
        entityId: bestDest?.entity_id ?? undefined,
      })
      console.log('[voucher] Payment registered OK invoice=%s amount=%s', matchedInvoiceId, extractedAmount)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      console.error('[voucher] PAYMENT_FAILED:', msg)
      errorMessage = [errorMessage, `Payment: ${msg}`].filter(Boolean).join(' | ')
      // The review is staged as 'completed' but payment failed — let user know
      mensajeRespuesta = 'Registramos el comprobante pero hubo un error al crear el pago.'
    }
  }

  if (matchStatus === 'multi_invoice') {
    await addPendingVoucher(db, conversationId, {
      sourceMessageId: message.id,
      extraction: {
        monto: extractedAmount,
        fecha: extractedDate,
        referencia: extractedReference,
        banco: extractedBank,
        nombre_cliente: extractedNombreCliente,
        nombre_origen: extractedNombreOrigen,
        nombre_destino: extractedNombreDestino,
        cbu_destino: extractedCbuDestino,
        cuit_destino: extractedCuitDestino,
      },
      candidates,
      bestDestination: bestDest,
      mediaBase64,
      mediaMimeType: mimeType,
      multiInvoice: true,
    })
    console.log('[voucher] multi_invoice: pushed to pending array, awaiting user selection')

    try {
      const pendingText = await consumePendingText(db, conversationId)
      if (pendingText) {
        console.log('[voucher] multi_invoice: auto-consuming pending text: "%s"', pendingText)
        const autoSelected = interpretMultiInvoiceResponse(pendingText, candidates)
        if (autoSelected.length > 0) {
          await removePendingVoucher(db, conversationId, message.id)
          const fechaPago = normalizeDate(extractedDate)
          let remaining = extractedAmount ?? 0
          const paidList: string[] = []

          for (const inv of autoSelected) {
            const pago = Math.min(remaining, inv.saldo_pendiente)
            if (pago <= 0) continue
            try {
              await registrarPago({
                invoiceId: inv.invoice_id,
                monto: pago,
                fecha: fechaPago,
                entityType: bestDest?.entity_type ?? undefined,
                entityId: bestDest?.entity_id ?? undefined,
              })
              paidList.push(`${inv.cliente_nombre} — Factura ${inv.numero_factura}: $${pago.toLocaleString('es-AR')}`)
              remaining -= pago
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err)
              console.error('[voucher] multi_invoice auto payment failed:', msg)
            }
          }

          if (paidList.length > 0) {
            let reply = `Se registraron los pagos:\n${paidList.join('\n')}`
            if (remaining > 0) {
              reply += `\n\nQuedó un saldo de $${remaining.toLocaleString('es-AR')} sin asignar.`
            }
            mensajeRespuesta = reply
            matchStatus = 'matched'
          }
        }
      }
    } catch (err) {
      console.error('[voucher] multi_invoice auto-consume error:', err)
    }
  }

  if (matchStatus === 'ambiguous') {
    // Push to pending array for follow-up multi-turn
    await addPendingVoucher(db, conversationId, {
      sourceMessageId: message.id,
      extraction: {
        monto: extractedAmount,
        fecha: extractedDate,
        referencia: extractedReference,
        banco: extractedBank,
        nombre_cliente: extractedNombreCliente,
        nombre_origen: extractedNombreOrigen,
        nombre_destino: extractedNombreDestino,
        cbu_destino: extractedCbuDestino,
        cuit_destino: extractedCuitDestino,
      },
      candidates,
      bestDestination: bestDest,
      mediaBase64,
      mediaMimeType: mimeType,
    })
    console.log('[voucher] Pushed to pending array, awaiting user clarification')

    // Auto-consume any pending text that was stored before the context
    try {
      const pendingText = await consumePendingText(db, conversationId)
      if (pendingText) {
        console.log('[voucher] Auto-consuming pending text: "%s"', pendingText)
        const autoChosen = interpretUserResponse(pendingText, candidates)
        if (autoChosen) {
          await removePendingVoucher(db, conversationId, message.id)
          // Stage confirmed match (same logic as user confirmation block)
          const payload = {
            source_message_id: message.id,
            wa_id: normalizedPhone,
            contact_name: null,
            extracted_monto: extractedAmount,
            extracted_fecha: extractedDate,
            extracted_referencia: extractedReference,
            extracted_banco: extractedBank,
            extracted_nombre_cliente: extractedNombreCliente,
            extracted_nombre_origen: extractedNombreOrigen,
            extracted_nombre_destino: extractedNombreDestino,
            extracted_cbu_destino: extractedCbuDestino,
            extracted_cuit_destino: extractedCuitDestino,
            match_status: 'matched' as const,
            matched_invoice_id: autoChosen.invoice_id,
            matched_invoice_numero: autoChosen.numero_factura,
            matched_cliente_nombre: autoChosen.cliente_nombre,
            matched_saldo_pendiente: autoChosen.saldo_pendiente,
            entity_type: bestDest?.entity_type ?? null,
            entity_id: bestDest?.entity_id ?? null,
            entity_name: bestDest?.entity_name ?? null,
            candidatas: candidates.map((c) => ({
              invoice_id: c.invoice_id,
              numero_factura: c.numero_factura,
              saldo_pendiente: c.saldo_pendiente,
              cliente_nombre: c.cliente_nombre,
              fecha: c.fecha,
            })),
            media_mime_type: mimeType,
            media_base64: mediaBase64,
          }
          await createVoucherReview(payload)
          console.log('[voucher] Auto-resolved by pending text')

          const montoAuto = extractedAmount ?? autoChosen.saldo_pendiente
          if (montoAuto > 0) {
            try {
              const fechaAuto = normalizeDate(extractedDate)
              await registrarPago({
                invoiceId: autoChosen.invoice_id,
                monto: montoAuto,
                fecha: fechaAuto,
                entityType: bestDest?.entity_type ?? undefined,
                entityId: bestDest?.entity_id ?? undefined,
              })
              console.log('[voucher] Payment auto-registered: invoice=%s amount=%s', autoChosen.invoice_id, montoAuto)
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err)
              console.error('[voucher] Auto payment failed:', msg)
            }
          }

          mensajeRespuesta = `Confirmado. Pago de ${formatMonto(montoAuto)} registrado para ${autoChosen.cliente_nombre} — Factura ${autoChosen.numero_factura}.`
          matchStatus = 'matched'
        } else {
          // Pending text didn't match, keep ambiguous state
          console.log('[voucher] Pending text did not match any candidate')
        }
      }
    } catch (err) {
      console.error('[voucher] Auto-consume pending text error:', err)
    }
  } else if (matchStatus === 'matched') {
    // Remove from pending stack if it was there (e.g. re-processed via context)
    await removePendingVoucher(db, conversationId, message.id)
  }

  // ── Defer: skip candidates message if other pending items exist ──
  if ((matchStatus === 'ambiguous' || matchStatus === 'multi_invoice') && candidates.length > 0) {
    const currentCtx = await loadVoucherContext(db, conversationId)
    const otherPending = currentCtx.pending.filter(p => p.sourceMessageId !== message.id)
    if (otherPending.length > 0) {
      mensajeRespuesta = extractedAmount && extractedAmount > 0
        ? `Recibimos tu comprobante de ${formatMonto(extractedAmount)}. Hay comprobantes anteriores pendientes, te consultaremos cuando los resolvamos.`
        : 'Comprobante guardado. Te consultaremos cuando resolvamos los anteriores.'
      console.log('[voucher] Deferred showing candidates due to %d other pending items', otherPending.length)
    }
  }

  // ── Next pending: if resolved and more items in queue, show the next ──
  // Un pending sin candidatos nunca se muestra como "Hay 0 clientes...":
  // se deriva a agente y se limpia para no trabar la cola.
  if ((matchStatus === 'matched' || matchStatus === 'multi_invoice') && candidates.length > 0) {
    const updatedCtx = await loadVoucherContext(db, conversationId)
    if (updatedCtx.pending.length > 0) {
      const nextItem = updatedCtx.pending[0]
      if (nextItem.candidates.length === 0) {
        await removePendingVoucher(db, conversationId, nextItem.sourceMessageId)
        mensajeRespuesta = 'El comprobante fue procesado. Hay otro comprobante pendiente sin opciones claras, un agente lo revisará.'
        console.log('[voucher] Next pending had 0 candidates, removed and deferred to agent')
      } else {
        const nextMsg = nextItem.multiInvoice
          ? formatMultiInvoiceMessage(nextItem.candidates, nextItem.extraction.monto, nextItem.candidates[0]?.cliente_nombre || '')
          : formatCandidatesMessage(nextItem.candidates, nextItem.extraction.monto)
        mensajeRespuesta = `El comprobante fue procesado.\n\nAhora, para el siguiente comprobante:\n${nextMsg}`
        console.log('[voucher] Showing next pending item (%d remaining)', updatedCtx.pending.length)
      }
    }
  }

  // ── Safety: if no candidates, strip any selection prompt ──
  if (candidates.length === 0 && matchStatus !== 'matched') {
    if (mensajeRespuesta.includes('Respondé con la letra') || mensajeRespuesta.includes('Respondé con el código')) {
      mensajeRespuesta = extractedAmount && extractedAmount > 0
        ? `Recibimos un pago de ${formatMonto(extractedAmount)} pero no encontramos ninguna factura pendiente. Un agente lo revisará.`
        : 'No pudimos leer el monto del comprobante. Un agente lo revisará.'
    }
  }

  await saveAttempt({
    messageId: message.id,
    contactId,
    extractedAmount,
    extractedDate,
    extractedReference,
    extractedBank,
    matchStatus,
    matchedInvoiceId,
    errorMessage,
    debugInfo,
  })

  // STEP 6 — Final response
  try {
    console.log('[voucher] Sending reply to WhatsApp')
    await engineSendText({ ...sendCtx, text: mensajeRespuesta! })
    console.log('[voucher] Reply sent OK')
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.error('[voucher] WHATSAPP_REPLY failed:', msg)
  }

  console.log('[voucher] END status=%s', matchStatus)
}

/**
 * Voucher por texto sin monto ("Jo pago en efectivo", "Jo pago en
 * transferencia a Jorge"): busca facturas pendientes por nombre de cliente
 * y paga el total.
 * - 0 facturas → avisa que no hay nada pendiente.
 * - 1 factura → la paga (con el método indicado) y avisa.
 * - N facturas → guarda pending y pregunta cuál (A/B/C).
 */
export type VoucherTextMethod = 'Efectivo' | 'Transferencia'

function mimeForTextMethod(metodo: VoucherTextMethod): string {
  return metodo === 'Efectivo' ? 'text/efectivo' : 'text/transferencia'
}

function methodFromMimeType(mime: string | null | undefined): VoucherTextMethod | undefined {
  if (mime === 'text/efectivo') return 'Efectivo'
  if (mime === 'text/transferencia') return 'Transferencia'
  return undefined
}

/**
 * ¿El pending trae imagen real? Los vouchers por texto (mimes text/*)
 * son una forma nueva sin imagen: no pasan por el review de FacGal
 * (el backend exige media_base64), solo se registra el pago + auditoría
 * local (voucher_extractions + router_logs).
 */
export function hasRealMedia(pending: { mediaMimeType: string; mediaBase64: string }): boolean {
  if (!pending.mediaBase64) return false
  if (pending.mediaMimeType.startsWith('text/')) return false
  return true
}

/** Ids de los botones de confirmación de pago (transferencia por texto). */
export const VOUCHER_CONFIRM_ID = 'voucher_confirm'
export const VOUCHER_CANCEL_ID = 'voucher_cancel'

/** "no", "cancelar", "mejor no"... → anula el pending en vez de repreguntar. */
export function isCancelReply(text: string): boolean {
  return /^(cancelar|cancelo|no|mejor no|todav[ií]a no|despu[eé]s)$/i.test(text.trim())
}

/**
 * "sí" pelado (sin letra): con N candidatos no se sabe a cuál se refiere.
 * ("todas"/"ambas" NO entran acá: esas sí pagan todo.)
 */
export function isBareYes(text: string): boolean {
  return /^(si|sí|confirmo?|ok|dale|adelante)$/i.test(text.trim())
}

/**
 * Pregunta de confirmación con botones y fallback a texto.
 * Nada se registra hasta que el usuario confirma.
 */
async function askTransferConfirm(args: {
  sendCtx: { accountId: string; userId: string; conversationId: string; contactId: string }
  bodyText: string
}): Promise<void> {
  const { sendCtx, bodyText } = args
  try {
    await engineSendInteractiveButtons({
      ...sendCtx,
      bodyText,
      buttons: [
        { id: VOUCHER_CONFIRM_ID, title: 'Confirmar' },
        { id: VOUCHER_CANCEL_ID, title: 'Cancelar' },
      ],
    })
  } catch (err) {
    console.error('[voucher] confirm buttons failed, text fallback:', err instanceof Error ? err.message : String(err))
    await notify({ ...sendCtx, text: `${bodyText}\n\nRespondé SÍ para confirmar o CANCELAR para anular.` })
  }
}

/**
 * Fallback cuando el nombre exacto no devuelve nada: clientes con nombre
 * parecido (Jaro-Winkler) cruzados con sus facturas pendientes.
 *
 * Es SOLO una sugerencia: "Martu" puntúa alto para Marta, Martin y Martina,
 * así que el caller siempre pide confirmación antes de pagar. Se queda con
 * las facturas de los clientes sugeridos (máx. 5) para no inundar el chat.
 */
async function findFuzzyInvoiceCandidates(clientName: string): Promise<MatchVoucherCandidate[]> {
  try {
    const clients = await findClientMatchesFuzzy(clientName, { limit: 8, minScore: 0.8 })
    if (clients.length === 0) return []

    const results = await Promise.allSettled(
      clients.map(async (m) => {
        const r = await matchVoucherByName({
          nombre_cliente: m.client.nombre,
          nombre_origen: m.client.nombre,
          nombre_destino: null,
          monto: null,
          tolerancia: 50,
          timeoutMs: 10_000,
        })
        return (r.invoice_candidates || []).filter(
          (c) => c.saldo_pendiente > 0 && isStrongNameMatch(c),
        )
      }),
    )

    const seen = new Set<number>()
    const out: MatchVoucherCandidate[] = []
    for (const r of results) {
      if (r.status !== 'fulfilled') continue
      for (const c of r.value) {
        if (seen.has(c.invoice_id)) continue
        seen.add(c.invoice_id)
        out.push(c)
      }
    }
    console.log('[voucher-text] fuzzy "%s": %d clients → %d invoices', clientName, clients.length, out.length)
    return out.slice(0, 5)
  } catch (err) {
    console.error('[voucher-text] fuzzy search failed:', err instanceof Error ? err.message : String(err))
    return []
  }
}

async function processVoucherSinMonto(args: {
  messageId: string
  contactId: string
  conversationId: string
  sendCtx: { accountId: string; userId: string; conversationId: string; contactId: string }
  clientName: string
  destName: string | null
  metodoPago: VoucherTextMethod
  fecha: string | null
}): Promise<void> {
  const { messageId, contactId, conversationId, sendCtx, clientName, destName, metodoPago, fecha } = args
  const db = supabaseAdmin()
  const metodoLabel = metodoPago === 'Efectivo' ? 'en efectivo' : 'en transferencia'
  const destinoLabel = destName ? ` a ${destName}` : ''
  console.log('[voucher-text] sin monto client=%s metodo=%s destino=%s', clientName, metodoPago, destName)

  let invoices: MatchVoucherCandidate[] = []
  let searchError: string | null = null
  try {
    const result = await matchVoucherByName({
      nombre_cliente: clientName,
      nombre_origen: clientName,
      nombre_destino: destName,
      monto: null,
      tolerancia: 50,
      timeoutMs: 20_000,
    })
    // Score del backend O coincidencia local ("Ale" → "Ale Casagrande").
    invoices = selectNameCandidates(clientName, result.invoice_candidates || [])
    console.log('[voucher-text] name search for "%s": %d candidates', clientName, invoices.length)
  } catch (err) {
    searchError = err instanceof Error ? err.message : String(err)
    console.error('[voucher-text] name search failed:', searchError)
  }

  if (searchError) {
    await saveAttempt({
      messageId,
      contactId,
      matchStatus: 'no_match',
      extractedAmount: null,
      extractedDate: fecha,
      errorMessage: searchError,
    })
    await notify({
      ...sendCtx,
      text: `No pudimos consultar las facturas de ${clientName} ahora. Un agente lo revisará.`,
    })
    return
  }

  // Sin match exacto/local: probar nombres parecidos cruzados con facturas
  // pendientes. Nunca se paga por fuzzy solo (ver comentario del helper).
  let fuzzyUsed = false
  if (invoices.length === 0) {
    const fuzzy = await findFuzzyInvoiceCandidates(clientName)
    if (fuzzy.length > 0) {
      invoices = fuzzy
      fuzzyUsed = true
    }
  }

  if (invoices.length === 0) {
    await saveAttempt({
      messageId,
      contactId,
      matchStatus: 'no_match',
      extractedAmount: null,
      extractedDate: fecha,
      errorMessage: `Sin facturas pendientes para ${clientName}`,
    })
    // El mensaje invita a responder con el monto o el nombre completo; el
    // motor lo consume en el próximo turno (voucher_awaiting_match).
    await saveAwaitingMatch(db, conversationId, {
      metodoPago,
      monto: null,
      fecha,
      destName,
      attemptedName: clientName,
    })
    await notify({
      ...sendCtx,
      text: `No encontramos facturas pendientes para ${clientName}. ¿Me pasás el monto del pago? También podés escribir el nombre completo como figura en el sistema.`,
    })
    return
  }

  if (invoices.length === 1) {
    const inv = invoices[0]
    // Fuerte (score >= 0.5) y efectivo → paga directo. Débil, fuzzy o
    // transferencia → confirmación explícita.
    const needsConfirm = fuzzyUsed || !isStrongNameMatch(inv) || metodoPago === 'Transferencia'

    if (needsConfirm) {
      await saveAttempt({
        messageId,
        contactId,
        matchStatus: 'ambiguous',
        extractedAmount: inv.saldo_pendiente,
        extractedDate: fecha,
        matchedInvoiceId: inv.invoice_id,
      })
      await addPendingVoucher(db, conversationId, {
        sourceMessageId: messageId,
        extraction: {
          monto: inv.saldo_pendiente, fecha, referencia: null, banco: null,
          nombre_cliente: clientName, nombre_origen: clientName,
          nombre_destino: destName, cbu_destino: null, cuit_destino: null,
        },
        candidates: [inv],
        bestDestination: null,
        mediaBase64: '',
        mediaMimeType: mimeForTextMethod(metodoPago),
        multiInvoice: false,
      })
      const intro = fuzzyUsed
        ? `No encontré "${clientName}" exacto. `
        : !isStrongNameMatch(inv)
          ? `El nombre "${clientName}" no coincide exactamente con el del sistema. `
          : ''
      console.log('[voucher-text] sin monto: 1 candidate, awaiting confirm (fuzzy=%s weak=%s metodo=%s)', fuzzyUsed, !isStrongNameMatch(inv), metodoPago)
      await askTransferConfirm({
        sendCtx,
        bodyText: `${intro}Encontré la factura ${inv.numero_factura} de ${inv.cliente_nombre} por ${formatMonto(inv.saldo_pendiente)}. ¿Es esa? ¿Confirmás el pago ${metodoLabel}${destinoLabel}?`,
      })
      return
    }

    await saveAttempt({
      messageId,
      contactId,
      matchStatus: 'matched',
      extractedAmount: inv.saldo_pendiente,
      extractedDate: fecha,
      matchedInvoiceId: inv.invoice_id,
    })
    // Sin review: voucher por texto (sin imagen) — solo pago + auditoría local.
    console.log('[voucher-text] direct pay without review (text voucher) invoice=%s', inv.invoice_id)
    try {
      await registrarPago({
        invoiceId: inv.invoice_id,
        monto: inv.saldo_pendiente,
        fecha: normalizeDate(fecha),
        method: metodoPago,
      })
      console.log('[voucher-text] Payment registered OK (%s, total) invoice=%s amount=%s', metodoPago, inv.invoice_id, inv.saldo_pendiente)
    } catch (err) {
      console.error('[voucher-text] registrarPago failed:', err instanceof Error ? err.message : String(err))
      await notify({ ...sendCtx, text: `Encontramos la factura ${inv.numero_factura} de ${inv.cliente_nombre} (${formatMonto(inv.saldo_pendiente)}) pero no pudimos registrar el pago. Un agente lo revisará.` })
      return
    }
    await notify({
      ...sendCtx,
      text: `Confirmado. Pago de ${formatMonto(inv.saldo_pendiente)} ${metodoLabel}${destinoLabel} registrado para ${inv.cliente_nombre} — Factura ${inv.numero_factura}.`,
    })
    return
  }

  // N facturas → preguntar cuál
  await saveAttempt({
    messageId,
    contactId,
    matchStatus: 'ambiguous',
    extractedAmount: null,
    extractedDate: fecha,
  })
  await addPendingVoucher(db, conversationId, {
    sourceMessageId: messageId,
    extraction: {
      monto: null, fecha, referencia: null, banco: null,
      nombre_cliente: clientName, nombre_origen: clientName,
      nombre_destino: destName, cbu_destino: null, cuit_destino: null,
    },
    candidates: invoices,
    bestDestination: null,
    mediaBase64: '',
    mediaMimeType: mimeForTextMethod(metodoPago),
    multiInvoice: false,
  })
  console.log('[voucher-text] sin monto: %d candidates, pending saved', invoices.length)
  const lines = invoices.map(
    (c, i) => `${labelForIndex(i)}. ${c.cliente_nombre} — Factura ${c.numero_factura} — Saldo: ${formatMonto(c.saldo_pendiente)}`,
  )
  const intro = fuzzyUsed
    ? `No encontré "${clientName}" exacto. Estas son las facturas más parecidas:\n\n`
    : `${clientName} tiene ${invoices.length} facturas pendientes. ¿Cuál pagó ${metodoLabel}${destinoLabel}?\n\n`
  await notify({
    ...sendCtx,
    text: `${intro}${lines.join('\n')}\n\nRespondé con la letra de la opción (A, B, C...).`,
  })
}


export async function processVoucherText(args: {
  messageId: string
  contactId: string
  conversationId: string
  accountId: string
  userId: string
  clientName: string
  destName: string | null
  metodoPago: VoucherTextMethod
  monto: number | null
  fecha: string | null
}): Promise<void> {
  const { messageId, contactId, conversationId, clientName, destName, metodoPago, monto, fecha } = args
  const sendCtx = { accountId: args.accountId, userId: args.userId, conversationId, contactId }
  const db = supabaseAdmin()
  console.log('[voucher-text] START metodo=%s client=%s destino=%s monto=%s fecha=%s', metodoPago, clientName, destName, monto, fecha)

  // Un voucher nuevo (con o sin monto) supersede el follow-up anterior.
  await clearAwaitingMatch(db, conversationId)

  // ── Sin monto ("Jo pago en efectivo", "Jo pago en transferencia a Jorge"):
  // se busca por nombre y se paga el total de la factura.
  // 1 factura → se paga y se avisa. N facturas → se pregunta cuál (A/B/C).
  if (monto == null) {
    await processVoucherSinMonto({ messageId, contactId, conversationId, sendCtx, clientName, destName, metodoPago, fecha })
    return
  }

  const dry = await runVoucherDryRun({
    monto,
    fecha,
    referencia: null,
    banco: null,
    nombre_cliente: clientName,
    nombre_origen: clientName,
    nombre_destino: destName,
    cbu_destino: null,
    cuit_destino: null,
  })

  const { matchStatus, candidates, matchedInvoiceId, matchedInvoiceNumero, matchedClienteNombre, matchedSaldoPendiente, matchedNameScore, bestDestination, mensajeRespuesta: mensajeDry, debugInfo, errorMessage } = dry
  // Aclarar método y destino en la respuesta (el dry-run es genérico).
  const destinoSufijo = destName ? ` Destino: ${destName}.` : ''
  let mensajeRespuesta = metodoPago === 'Transferencia' && matchStatus === 'matched'
    ? `${mensajeDry}${destinoSufijo}`
    : mensajeDry

  // Auditoría voucher_extractions para voucher por texto
  await saveAttempt({
    messageId,
    contactId,
    matchStatus: matchStatus as MatchStatus,
    extractedAmount: monto,
    extractedDate: fecha,
    matchedInvoiceId,
    errorMessage,
    debugInfo,
  })

  if (matchStatus === 'matched' && matchedInvoiceId) {
    const nameStrong =
      !!clientName &&
      matchedNameScore != null &&
      matchedNameScore >= NAME_MATCH_THRESHOLD
    // Efectivo + nombre fuerte → paga directo. Sin nombre, nombre débil o
    // transferencia → confirmación explícita (nunca pagar a ciegas).
    const needsConfirm = metodoPago === 'Transferencia' || !nameStrong

    if (needsConfirm) {
      // Confirmación previa: nada se registra hasta el SÍ.
      await addPendingVoucher(db, conversationId, {
        sourceMessageId: messageId,
        extraction: { monto, fecha, referencia: null, banco: null, nombre_cliente: clientName, nombre_origen: clientName, nombre_destino: destName, cbu_destino: null, cuit_destino: null },
        candidates: candidates.length > 0 ? candidates : [{
          invoice_id: matchedInvoiceId,
          numero_factura: matchedInvoiceNumero ?? '',
          cliente_nombre: matchedClienteNombre ?? clientName,
          cliente_telefono: '',
          saldo_pendiente: matchedSaldoPendiente ?? monto,
          total: matchedSaldoPendiente ?? monto,
          fecha: fecha ?? '',
          score: 1,
        }],
        bestDestination,
        mediaBase64: '',
        mediaMimeType: mimeForTextMethod(metodoPago),
        multiInvoice: false,
      })
      const mismatchIntro = !clientName
        ? 'No me dijiste el cliente. '
        : !nameStrong
          ? `El nombre "${clientName}" no coincide exactamente con el del sistema. `
          : ''
      const saldoInfo =
        matchedSaldoPendiente != null && monto < matchedSaldoPendiente
          ? ` (saldo ${formatMonto(matchedSaldoPendiente)}, queda ${formatMonto(matchedSaldoPendiente - monto)})`
          : ''
      console.log('[voucher-text] matched: awaiting confirm (metodo=%s nameStrong=%s)', metodoPago, nameStrong)
      await askTransferConfirm({
        sendCtx,
        bodyText: `${mismatchIntro}Encontré la factura ${matchedInvoiceNumero ?? ''} de ${matchedClienteNombre ?? clientName} por ${formatMonto(monto)}${saldoInfo}. ¿Es esa? ¿Confirmás el pago ${metodoPago === 'Efectivo' ? 'en efectivo' : 'en transferencia'}${destName ? ` a ${destName}` : ''}?`,
      })
      console.log('[voucher-text] END status=awaiting_confirm')
      return
    }

    // Efectivo + nombre fuerte: pago directo. Sin review: voucher por texto
    // (sin imagen) — solo pago + auditoría local.
    console.log('[voucher-text] direct pay without review (text voucher) invoice=%s', matchedInvoiceId)
    try {
      const fechaPago = normalizeDate(fecha)
      await registrarPago({
        invoiceId: matchedInvoiceId,
        monto,
        fecha: fechaPago,
        method: metodoPago,
        entityType: bestDestination?.entity_type ?? undefined,
        entityId: bestDestination?.entity_id ?? undefined,
      })
      console.log('[voucher-text] Payment registered OK (%s) invoice=%s amount=%s', metodoPago, matchedInvoiceId, monto)
    } catch (err) {
      console.error('[voucher-text] registrarPago failed:', err instanceof Error ? err.message : String(err))
    }
  } else if (matchStatus === 'ambiguous' || matchStatus === 'multi_invoice') {
    // Guardar pending para A/B
    await addPendingVoucher(db, conversationId, {
      sourceMessageId: messageId,
      extraction: { monto, fecha, referencia: null, banco: null, nombre_cliente: clientName, nombre_origen: clientName, nombre_destino: destName, cbu_destino: null, cuit_destino: null },
      candidates,
      bestDestination,
      mediaBase64: '',
      mediaMimeType: mimeForTextMethod(metodoPago),
      multiInvoice: matchStatus === 'multi_invoice',
    })
    console.log('[voucher-text] ambiguous/multi pending saved candidates=%s', candidates.length)
  } else if (matchStatus === 'no_match') {
    // El monto no alcanzó: guardar el follow-up para que el próximo mensaje
    // sea el nombre exacto (o un monto distinto).
    await saveAwaitingMatch(db, conversationId, {
      metodoPago,
      monto,
      fecha,
      destName,
      attemptedName: clientName || null,
    })
    mensajeRespuesta = `No encontré facturas pendientes por ${formatMonto(monto)}${clientName ? ` de ${clientName}` : ''}. ¿Me pasás el nombre exacto del cliente? También podés mandar el comprobante.`
  }

  try {
    await engineSendText({ ...sendCtx, text: mensajeRespuesta })
    console.log('[voucher-text] reply sent')
  } catch (err) {
    console.error('[voucher-text] reply failed:', err instanceof Error ? err.message : String(err))
  }
  console.log('[voucher-text] END status=%s', matchStatus)
}

async function saveAttempt(args: {
  messageId: string
  contactId: string
  matchStatus: MatchStatus
  extractedAmount?: number | null
  extractedDate?: string | null
  extractedReference?: string | null
  extractedBank?: string | null
  matchedInvoiceId?: number | null
  errorMessage?: string | null
  debugInfo?: Record<string, unknown>
}): Promise<void> {
  try {
    console.log('[voucher] Saving attempt: status=%s error=%s', args.matchStatus, args.errorMessage || 'none')
    await supabaseAdmin().from('voucher_extractions').insert({
      message_id: args.messageId,
      contact_id: args.contactId,
      extracted_amount: args.extractedAmount ?? null,
      extracted_date: args.extractedDate ?? null,
      extracted_reference: args.extractedReference ?? null,
      extracted_bank: args.extractedBank ?? null,
      match_status: args.matchStatus,
      matched_invoice_id: args.matchedInvoiceId ?? null,
      error_message: args.errorMessage ?? null,
      debug_info: args.debugInfo ?? null,
    })
    // Traza visual del flujo (diagrama /bot-flow). Se mergea con la que ya
    // haya registrado el webhook para el mismo message_id.
    await recordBotTrace(
      buildBotTrace({
        messageId: args.messageId,
        producer: 'voucher',
        contactId: args.contactId,
        source: 'voucher',
        voucherDebug: args.debugInfo ?? null,
        voucherStatus: args.matchStatus,
        finalStatus: args.matchStatus,
        errorMessage: args.errorMessage ?? null,
      }),
    )
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (msg.includes('relation') && msg.includes('does not exist')) {
      console.error('[voucher] TABLE MISSING — run migration 031_voucher_extractions.sql in Supabase')
    } else {
      console.error('[voucher] Failed to save extraction record:', msg)
    }
  }
}
