-- One-time Mythic cleanup for the switch to featured-only tracking.
--
-- Mythic tracking was switched off on the site at 2026-11-04T05:00:00Z, when
-- Riot began personalizing the Mythic rotations. Rows collected after that
-- point from the daily, weekly, and biweekly rotations reflect one account's
-- personal shop, and Mythic wishlist emails queued since then were held and
-- never sent. This script removes both. Featured offers are kept.
--
-- Run with psql against the target database, phase 1 before the first
-- ingestion run on the new code and phase 2 right after it:
--   psql "$DB_URL" -v ON_ERROR_STOP=1 -v phase=1 -f prune_mythic_after_switch_off.sql
--   psql "$DB_URL" -v ON_ERROR_STOP=1 -v phase=2 -f prune_mythic_after_switch_off.sql
-- Each phase runs in one transaction and aborts without changes if a sent
-- email references a row it would delete.

\set cutoff '''2026-11-04T05:00:00Z'''

SELECT (:'phase' = '1') AS phase_one, (:'phase' IN ('1','2')) AS phase_valid \gset
\if :phase_valid
\else
\echo 'Set -v phase=1 or -v phase=2.'
\quit
\endif

BEGIN;

\echo 'Before:'
SELECT "Section", count(*) AS rows_after_cutoff,
       count(*) FILTER (WHERE "IsActive") AS active
FROM public."MythicSale" WHERE "SaleStartAt" >= :cutoff::timestamptz
GROUP BY 1 ORDER BY 1;
SELECT "Status", count(*) AS mythic_email_logs
FROM public."WishlistEmailLog" WHERE "SaleType" = 'Mythic' GROUP BY 1 ORDER BY 1;

\if :phase_one

-- Rows to prune: rotation rows that started after the switch-off.
CREATE TEMP TABLE prune_mythic ON COMMIT DROP AS
SELECT "SaleID" FROM public."MythicSale"
WHERE "SaleStartAt" >= :cutoff::timestamptz AND "Section" <> 'FEATURED';

\else

-- Phase 2, after a run on the new code: any post-cutoff FEATURED row that the
-- run did not stamp as STANDARD was not in a shared store.
CREATE TEMP TABLE prune_mythic ON COMMIT DROP AS
SELECT "SaleID" FROM public."MythicSale"
WHERE "SaleStartAt" >= :cutoff::timestamptz AND "Section" = 'FEATURED'
  AND "StoreType" IS DISTINCT FROM 'STANDARD';

\endif

-- Never delete anything a sent or in-flight email points at.
DO $$
DECLARE blocked bigint;
BEGIN
    SELECT count(*) INTO blocked FROM public."WishlistEmailLog" q
    WHERE (q."MythicSaleID" IN (SELECT "SaleID" FROM prune_mythic)
           OR (q."SaleType" = 'Mythic' AND q."SaleID" IN (SELECT "SaleID" FROM prune_mythic)))
      AND (q."Status" = 'SENT' OR q."SentAt" IS NOT NULL OR q."DeliveryBatchID" IS NOT NULL);
    IF blocked > 0 THEN
        RAISE EXCEPTION 'Aborting: % sent or claimed email logs reference Mythic rows to prune', blocked;
    END IF;
END $$;

-- Drop Mythic emails that were never sent: every pending one, and any failed
-- one tied to a row being pruned or to any offer from after the switch-off
-- (including featured offers that are kept).
DELETE FROM public."WishlistEmailLog" q
WHERE q."SaleType" = 'Mythic' AND q."SentAt" IS NULL AND q."DeliveryBatchID" IS NULL
  AND (q."Status" = 'PENDING'
       OR q."MythicSaleID" IN (SELECT "SaleID" FROM prune_mythic)
       OR q."SaleID" IN (SELECT "SaleID" FROM prune_mythic)
       OR EXISTS (SELECT 1 FROM public."MythicSale" s
                  WHERE s."SaleID" = coalesce(q."MythicSaleID", q."SaleID")
                    AND s."SaleStartAt" >= :cutoff::timestamptz));

DELETE FROM public."MythicSale" WHERE "SaleID" IN (SELECT "SaleID" FROM prune_mythic);

-- Anything still active that ingestion has not stamped with a store type was
-- not seen in a shared store; the next run reactivates current STANDARD rows.
\if :phase_one
UPDATE public."MythicSale" SET "IsActive" = false
WHERE "IsActive" AND "StoreType" IS NULL;
\endif

\echo 'After:'
SELECT "Section", count(*) AS rows_after_cutoff,
       count(*) FILTER (WHERE "IsActive") AS active
FROM public."MythicSale" WHERE "SaleStartAt" >= :cutoff::timestamptz
GROUP BY 1 ORDER BY 1;
SELECT "Status", count(*) AS mythic_email_logs
FROM public."WishlistEmailLog" WHERE "SaleType" = 'Mythic' GROUP BY 1 ORDER BY 1;

COMMIT;
