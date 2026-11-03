-- ============================================================
-- 057_voucher_confirm_marker.sql
--
-- Marca de "confirmación de voucher pedida" ("¿Es esa? Respondé sí",
-- "¿Confirmás que querés pagar estas facturas?").
--
-- Vive en su propia columna (igual que voucher_awaiting_match, migración 055)
-- para NO hacer read-modify-write sobre `conversations.voucher_context`: los
-- pendientes se appendean con las RPCs atómicas de la migración 043 y un
-- read-modify-write concurrente los pisaría.
--
-- Para qué sirve: si el usuario contesta "sí" cuando el pending ya venció,
-- el webhook responde de forma determinística ("esa confirmación venció")
-- en vez de dejar que el agente LLM improvise un "Tomo el pago…" sin
-- registrar nada.
--
-- TTL controlado en `voucher-context.ts` (VOUCHER_CONFIRM_MARKER_TTL_MS).
--
-- Idempotent — safe to run multiple times.
-- ============================================================

ALTER TABLE conversations
  ADD COLUMN IF NOT EXISTS voucher_confirm_marker jsonb;
