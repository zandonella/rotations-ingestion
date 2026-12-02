-- Delivery claims and receipt recording used by the email worker.
-- Copied from rotations-email/sql/20261028_email_delivery_claims.sql, which
-- production already runs. Every statement is idempotent so applying this
-- migration where the SQL was applied by hand is a no-op.
CREATE TABLE IF NOT EXISTS public."WishlistEmailDeliveryBatch" (
 "BatchID" uuid PRIMARY KEY,
 "UserID" uuid NOT NULL REFERENCES public."Profile"(id),
 "RecipientEmail" text NOT NULL,
 "Records" jsonb NOT NULL,
 "State" text NOT NULL DEFAULT 'CLAIMED' CHECK("State" IN('CLAIMED','RECORDED','REVIEW')),
 "SESMessageID" text,
 "CreatedAt" timestamptz NOT NULL DEFAULT now(),
 "RecordedAt" timestamptz
);
ALTER TABLE public."WishlistEmailDeliveryBatch" ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public."WishlistEmailDeliveryBatch" FROM PUBLIC,anon,authenticated;
GRANT SELECT,INSERT,UPDATE ON public."WishlistEmailDeliveryBatch" TO service_role;
ALTER TABLE public."WishlistEmailLog" ADD COLUMN IF NOT EXISTS "DeliveryBatchID" uuid REFERENCES public."WishlistEmailDeliveryBatch"("BatchID");
CREATE INDEX IF NOT EXISTS wishlist_email_delivery_batch_idx ON public."WishlistEmailLog"("DeliveryBatchID");

CREATE OR REPLACE FUNCTION public.wishlist_email_log_is_eligible(q public."WishlistEmailLog")
RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER SET search_path='' AS $$
 SELECT EXISTS(SELECT 1 FROM public."Profile" p JOIN public."WishlistItem" w ON w."UserID"=p.id
  JOIN public."CatalogItem" i ON i."ItemID"=w."ItemID"
  WHERE p.id=q."UserID" AND p."EmailStatus"='active' AND w."ItemID"=q."ItemID"
  AND ((q."SaleType"='Mythic' AND EXISTS(SELECT 1 FROM public."MythicSale" s
    WHERE s."SaleID"=q."SaleID" AND s."SaleID"=q."MythicSaleID" AND s."IsActive" AND s."SaleStartAt"<=now() AND s."SaleEndAt">now()
    AND (s."PrimaryItemID"=q."ItemID" OR q."ItemID"::text=ANY(s."IncludedItems"))))
   OR (q."SaleType"='Catalog' AND EXISTS(SELECT 1 FROM public."CatalogSale" s
    WHERE s."SaleID"=q."SaleID" AND s."SaleID"=q."CatalogSaleID" AND s."IsActive" AND s."SaleStartAt"<=now() AND s."SaleEndAt">now()
    AND s."RiotItemID"=i."RiotItemID" AND s."ItemType"=i."ItemType"))
   OR (q."SaleType"='Sanctum' AND EXISTS(SELECT 1 FROM public."SanctumSale" s
    WHERE s."SaleID"=q."SaleID" AND s."SaleID"=q."SanctumSaleID" AND s."IsActive" AND s."SaleStartAt"<=now() AND s."SaleEndAt">now()
    AND s."RiotItemID"=i."RiotItemID" AND s."ItemType"=i."ItemType"))))
$$;
REVOKE ALL ON FUNCTION public.wishlist_email_log_is_eligible(public."WishlistEmailLog") FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.wishlist_email_log_is_eligible(public."WishlistEmailLog") TO service_role;

CREATE OR REPLACE FUNCTION public.retire_ineligible_wishlist_email_logs()
RETURNS bigint LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE n bigint;
BEGIN
 UPDATE public."WishlistEmailLog" q SET "Status"='FAILED',"SentAt"=NULL
 WHERE q."Status"='PENDING' AND q."DeliveryBatchID" IS NULL AND NOT public.wishlist_email_log_is_eligible(q);
 GET DIAGNOSTICS n=ROW_COUNT; RETURN n;
END $$;
REVOKE ALL ON FUNCTION public.retire_ineligible_wishlist_email_logs() FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.retire_ineligible_wishlist_email_logs() TO service_role;

CREATE OR REPLACE FUNCTION public.claim_wishlist_email_delivery(batch_id uuid,recipient_id uuid,recipient_email text,records jsonb)
RETURNS bigint LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE n bigint;
BEGIN
 IF records IS NULL OR jsonb_typeof(records)<>'array' OR jsonb_array_length(records)=0 THEN RAISE EXCEPTION 'Invalid delivery claim'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public."Profile" WHERE id=recipient_id AND email=recipient_email AND "EmailStatus"='active') THEN RAISE EXCEPTION 'Recipient is not eligible'; END IF;
 IF EXISTS(SELECT 1 FROM jsonb_to_recordset(records) r("UserID" uuid,"ItemID" uuid,"SaleID" uuid)
  WHERE r."UserID" IS DISTINCT FROM recipient_id OR r."ItemID" IS NULL OR r."SaleID" IS NULL) THEN RAISE EXCEPTION 'Mixed recipient claim'; END IF;
 IF (SELECT count(DISTINCT (r."ItemID",r."SaleID")) FROM jsonb_to_recordset(records) r("ItemID" uuid,"SaleID" uuid))<>jsonb_array_length(records) THEN RAISE EXCEPTION 'Duplicate delivery identities'; END IF;
 INSERT INTO public."WishlistEmailDeliveryBatch"("BatchID","UserID","RecipientEmail","Records") VALUES(batch_id,recipient_id,recipient_email,records);
 UPDATE public."WishlistEmailLog" q SET "DeliveryBatchID"=batch_id
 FROM jsonb_to_recordset(records) r("UserID" uuid,"ItemID" uuid,"SaleID" uuid)
 WHERE q."UserID"=r."UserID" AND q."ItemID"=r."ItemID" AND q."SaleID"=r."SaleID" AND q."Status"='PENDING' AND q."DeliveryBatchID" IS NULL
 AND public.wishlist_email_log_is_eligible(q);
 GET DIAGNOSTICS n=ROW_COUNT;
 IF n<>jsonb_array_length(records) THEN RAISE EXCEPTION 'Delivery claim incomplete or already claimed'; END IF;
 RETURN n;
END $$;

CREATE OR REPLACE FUNCTION public.confirm_wishlist_email_delivery(batch_id uuid,message_id text)
RETURNS bigint LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE n bigint; expected bigint; state text;
BEGIN
 IF message_id IS NULL OR length(message_id)=0 THEN RAISE EXCEPTION 'Missing SES receipt'; END IF;
 SELECT jsonb_array_length("Records"),"State" INTO expected,state FROM public."WishlistEmailDeliveryBatch" WHERE "BatchID"=batch_id FOR UPDATE;
 IF expected IS NULL OR state<>'CLAIMED' THEN RAISE EXCEPTION 'Unknown or completed delivery claim'; END IF;
 UPDATE public."WishlistEmailLog" SET "Status"='SENT',"SentAt"=now() WHERE "DeliveryBatchID"=batch_id AND "Status"='PENDING';
 GET DIAGNOSTICS n=ROW_COUNT;
 IF n<>expected THEN RAISE EXCEPTION 'Delivery acknowledgement incomplete'; END IF;
 UPDATE public."WishlistEmailDeliveryBatch" SET "State"='RECORDED',"SESMessageID"=message_id,"RecordedAt"=now() WHERE "BatchID"=batch_id;
 RETURN n;
END $$;
REVOKE ALL ON FUNCTION public.claim_wishlist_email_delivery(uuid,uuid,text,jsonb) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION public.confirm_wishlist_email_delivery(uuid,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.claim_wishlist_email_delivery(uuid,uuid,text,jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.confirm_wishlist_email_delivery(uuid,text) TO service_role;
NOTIFY pgrst,'reload schema';
