-- Mythic Shop: track only shared (STANDARD) featured stores.
--
-- Since Patch 26.22 Riot personalizes the daily, weekly, and biweekly Mythic
-- rotations per player (store type PERSONALIZED_ROTATING). Only the featured
-- stores (type STANDARD) are the same for everyone. Ingestion now records the
-- store type and skips everything that is not STANDARD, and wishlist emails
-- only consider featured offers that started after Mythic emails resumed, so
-- offers listed before or during the tracking pause can never be emailed.

ALTER TABLE public."MythicSale" ADD COLUMN IF NOT EXISTS "StoreType" text;

-- Last store type seen per Mythic section, so ingestion can tell staff when a
-- section changes type (for example a rotation becoming shared again).
CREATE TABLE IF NOT EXISTS public.mythic_store_type_state (
    section text PRIMARY KEY,
    store_type text NOT NULL,
    store_name text,
    changed_at timestamptz NOT NULL DEFAULT now(),
    notified_at timestamptz
);
ALTER TABLE public.mythic_store_type_state ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.mythic_store_type_state FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.mythic_store_type_state TO service_role;

-- Seed with the types verified on 2026-12-02 so the first run after this
-- migration only alerts on a real change.
INSERT INTO public.mythic_store_type_state (section, store_type, changed_at) VALUES
    ('FEATURED', 'STANDARD', '2026-12-02T00:00:00Z'),
    ('DAILY', 'PERSONALIZED_ROTATING', '2026-12-02T00:00:00Z'),
    ('WEEKLY', 'PERSONALIZED_ROTATING', '2026-12-02T00:00:00Z'),
    ('BIWEEKLY', 'PERSONALIZED_ROTATING', '2026-12-02T00:00:00Z')
ON CONFLICT (section) DO NOTHING;

-- Single-row policy: Mythic offers that started before resume_at are never
-- emailed. Set once, when this migration is applied.
CREATE TABLE IF NOT EXISTS public.mythic_email_policy (
    id smallint PRIMARY KEY CHECK (id = 1),
    resume_at timestamptz NOT NULL
);
ALTER TABLE public.mythic_email_policy ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.mythic_email_policy FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.mythic_email_policy TO service_role;
INSERT INTO public.mythic_email_policy (id, resume_at) VALUES (1, now())
ON CONFLICT (id) DO NOTHING;

-- One definition of "this Mythic offer may produce a wishlist email", used by
-- both queueing and the delivery claim recheck. Fails closed: a missing policy
-- row makes the comparison null, which is not true.
CREATE OR REPLACE FUNCTION public.mythic_sale_is_emailable(s public."MythicSale")
RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
    SELECT coalesce(
        s."StoreType" = 'STANDARD'
        AND s."Section" = 'FEATURED'
        AND s."SaleStartAt" >= (SELECT p.resume_at FROM public.mythic_email_policy p WHERE p.id = 1),
        false
    );
$$;
REVOKE ALL ON FUNCTION public.mythic_sale_is_emailable(public."MythicSale") FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.mythic_sale_is_emailable(public."MythicSale") TO service_role;

CREATE OR REPLACE FUNCTION public.get_active_wishlist_sale_matches()
RETURNS TABLE (
    "UserID" text,
    "ItemID" text,
    "SaleID" text,
    "SaleType" text,
    "MythicSaleID" text,
    "CatalogSaleID" text,
    "SanctumSaleID" text
)
LANGUAGE sql
STABLE
AS $$
    SELECT DISTINCT
        w."UserID"::text,
        w."ItemID"::text,
        cs."SaleID"::text,
        'Catalog'::text,
        null::text,
        cs."SaleID"::text,
        null::text
    FROM public."WishlistItem" w
    JOIN public."Profile" p
        ON p."id" = w."UserID"
    JOIN public."CatalogItem" ci
        ON ci."ItemID" = w."ItemID"
    JOIN public."CatalogSale" cs
        ON cs."RiotItemID" = ci."RiotItemID"
       AND cs."ItemType" = ci."ItemType"
    WHERE p."EmailStatus" = 'active'
      AND cs."IsActive" = true

    UNION ALL

    SELECT DISTINCT
        w."UserID"::text,
        w."ItemID"::text,
        ms."SaleID"::text,
        'Mythic'::text,
        ms."SaleID"::text,
        null::text,
        null::text
    FROM public."WishlistItem" w
    JOIN public."Profile" p
        ON p."id" = w."UserID"
    JOIN public."MythicSale" ms
        ON w."ItemID"::text = any(ms."IncludedItems")
    WHERE p."EmailStatus" = 'active'
      AND ms."IsActive" = true
      AND public.mythic_sale_is_emailable(ms)

    UNION ALL

    SELECT DISTINCT
        w."UserID"::text,
        w."ItemID"::text,
        ss."SaleID"::text,
        'Sanctum'::text,
        null::text,
        null::text,
        ss."SaleID"::text
    FROM public."WishlistItem" w
    JOIN public."Profile" p
        ON p."id" = w."UserID"
    JOIN public."CatalogItem" ci
        ON ci."ItemID" = w."ItemID"
    JOIN public."SanctumSale" ss
        ON ss."RiotItemID" = ci."RiotItemID"
       AND ss."ItemType" = ci."ItemType"
    WHERE p."EmailStatus" = 'active'
      AND ss."IsActive" = true;
$$;

-- Only the backend queue uses this; clients never needed it.
REVOKE ALL ON FUNCTION public.get_active_wishlist_sale_matches() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_active_wishlist_sale_matches() TO service_role;

-- The delivery claim rechecks eligibility right before sending, so it applies
-- the same Mythic rule.
CREATE OR REPLACE FUNCTION public.wishlist_email_log_is_eligible(q public."WishlistEmailLog")
RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER SET search_path='' AS $$
 SELECT EXISTS(SELECT 1 FROM public."Profile" p JOIN public."WishlistItem" w ON w."UserID"=p.id
  JOIN public."CatalogItem" i ON i."ItemID"=w."ItemID"
  WHERE p.id=q."UserID" AND p."EmailStatus"='active' AND w."ItemID"=q."ItemID"
  AND ((q."SaleType"='Mythic' AND EXISTS(SELECT 1 FROM public."MythicSale" s
    WHERE s."SaleID"=q."SaleID" AND s."SaleID"=q."MythicSaleID" AND s."IsActive" AND s."SaleStartAt"<=now() AND s."SaleEndAt">now()
    AND public.mythic_sale_is_emailable(s)
    AND (s."PrimaryItemID"=q."ItemID" OR q."ItemID"::text=ANY(s."IncludedItems"))))
   OR (q."SaleType"='Catalog' AND EXISTS(SELECT 1 FROM public."CatalogSale" s
    WHERE s."SaleID"=q."SaleID" AND s."SaleID"=q."CatalogSaleID" AND s."IsActive" AND s."SaleStartAt"<=now() AND s."SaleEndAt">now()
    AND s."RiotItemID"=i."RiotItemID" AND s."ItemType"=i."ItemType"))
   OR (q."SaleType"='Sanctum' AND EXISTS(SELECT 1 FROM public."SanctumSale" s
    WHERE s."SaleID"=q."SaleID" AND s."SaleID"=q."SanctumSaleID" AND s."IsActive" AND s."SaleStartAt"<=now() AND s."SaleEndAt">now()
    AND s."RiotItemID"=i."RiotItemID" AND s."ItemType"=i."ItemType"))))
$$;
REVOKE ALL ON FUNCTION public.wishlist_email_log_is_eligible(public."WishlistEmailLog") FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.wishlist_email_log_is_eligible(public."WishlistEmailLog") TO service_role;

NOTIFY pgrst, 'reload schema';
