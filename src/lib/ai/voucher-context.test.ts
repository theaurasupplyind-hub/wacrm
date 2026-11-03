import { describe, it, expect } from 'vitest'
import {
  isConfirmMarkerFresh,
  isConfirmationStyleReply,
  isBareConfirmReply,
  isBareCancelReply,
  VOUCHER_PENDING_TTL_MS,
  VOUCHER_CONFIRM_FRESH_MS,
  VOUCHER_CONFIRM_MARKER_TTL_MS,
  type VoucherConfirmMarker,
} from './voucher-context'

function marker(askedAt: number): VoucherConfirmMarker {
  return { invoiceId: 1, numero: 'F-11043', cliente: 'Marcelo', monto: 158000, askedAt }
}

describe('TTLs del voucher', () => {
  it('la confirmación no vence a los 30 minutos (regresión 2026-11-03)', () => {
    // Antes el pending vivía 30 min: el usuario contestaba a los 34 min y el
    // "sí" caía al agente LLM, que decía "Tomo el pago…" sin registrar nada.
    expect(VOUCHER_PENDING_TTL_MS).toBeGreaterThanOrEqual(6 * 60 * 60 * 1000)
    expect(VOUCHER_CONFIRM_MARKER_TTL_MS).toBe(VOUCHER_PENDING_TTL_MS)
    expect(VOUCHER_CONFIRM_FRESH_MS).toBeLessThan(VOUCHER_PENDING_TTL_MS)
  })
})

describe('isConfirmMarkerFresh', () => {
  it('marca de hace 40 min → fresca', () => {
    expect(isConfirmMarkerFresh(marker(Date.now() - 40 * 60 * 1000))).toBe(true)
  })

  it('marca de hace 25 h → vencida', () => {
    expect(isConfirmMarkerFresh(marker(Date.now() - 25 * 60 * 60 * 1000))).toBe(false)
  })

  it('sin marca → no está fresca', () => {
    expect(isConfirmMarkerFresh(null)).toBe(false)
    expect(isConfirmMarkerFresh(undefined)).toBe(false)
  })

  it('reloj adelantado (delta < 0) → no está fresca', () => {
    expect(isConfirmMarkerFresh(marker(Date.now() + 60_000))).toBe(false)
  })
})

describe('isConfirmationStyleReply', () => {
  it('acepta sí/no pelados y una sola letra', () => {
    for (const t of ['sí', 'Si', 'OK', 'dale', 'confirmo', 'no', 'cancelar', 'A', 'b', 'C']) {
      expect(isConfirmationStyleReply(t), t).toBe(true)
    }
  })

  it('rechaza texto normal, preguntas y nombres', () => {
    for (const t of ['gracias', '¿sí?', 'Marcelo', 'pagó 5000', '']) {
      expect(isConfirmationStyleReply(t), t).toBe(false)
    }
  })

  it('distingue confirmación de cancelación', () => {
    expect(isBareConfirmReply('sí')).toBe(true)
    expect(isBareConfirmReply('cancelar')).toBe(false)
    expect(isBareCancelReply('cancelar')).toBe(true)
    expect(isBareCancelReply('sí')).toBe(false)
  })
})
