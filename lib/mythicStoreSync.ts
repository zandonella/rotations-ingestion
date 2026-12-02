import {
    ALLOWED_MYTHIC_STORE_TYPES,
    detectStoreTypeChanges,
    formatStoreTypeNotice,
} from './mythicStores.js';

type Logger = {
    warn(context: string): void;
    error(context: string): void;
    staffNotice(context: string): Promise<boolean>;
};

type StoreTypeState = { section: string; store_type: string };

/**
 * Deactivates every active Mythic offer that this snapshot no longer lists
 * from an allowlisted store. Expiry alone is not enough: a store that stops
 * being ingested (for example a rotation that became personalized) would
 * otherwise stay active until its own end time and keep feeding the site,
 * the public API, and wishlist matching.
 */
export async function deactivateUnlistedMythicSales(
    db: any,
    keptOfferIds: string[],
    logger: Logger,
) {
    const allowed = `(${ALLOWED_MYTHIC_STORE_TYPES.join(',')})`;
    const byType = await db
        .from('MythicSale')
        .update({ IsActive: false })
        .eq('IsActive', true)
        .or(`StoreType.is.null,StoreType.not.in.${allowed}`);

    let byOffer: { error: unknown } = { error: null };
    const unlisted = db
        .from('MythicSale')
        .update({ IsActive: false })
        .eq('IsActive', true);
    byOffer = keptOfferIds.length
        ? await unlisted.not('OfferID', 'in', `(${keptOfferIds.join(',')})`)
        : await unlisted;

    const error = byType.error || byOffer.error;
    if (error) {
        console.error('Error deactivating unlisted Mythic offers:', error);
        logger.error('Error deactivating Mythic offers that are no longer listed.');
    }
    return !error;
}

/**
 * Records the store type of each Mythic section and tells staff when it
 * changes. State is only advanced after the notice is delivered, so a failed
 * notice is retried on the next run instead of being lost.
 */
export async function syncMythicStoreTypes(
    db: any,
    sectionTypes: Map<string, { storeType: string; storeNames: string }>,
    logger: Logger,
) {
    if (sectionTypes.size === 0) return;
    const { data, error } = await db
        .from('mythic_store_type_state')
        .select('section,store_type');
    if (error) {
        console.error('Error reading Mythic store type state:', error);
        logger.warn('Could not read Mythic store type state; type changes were not checked.');
        return;
    }

    const { changes, rows } = detectStoreTypeChanges(
        data as StoreTypeState[],
        sectionTypes,
    );
    if (changes.length === 0) return;

    const text = formatStoreTypeNotice(changes);
    console.warn(text);
    const delivered = await logger.staffNotice(text);
    if (!delivered) {
        logger.warn('A Mythic Shop section changed store type, but the staff notice was not delivered.');
        return;
    }

    const { error: writeError } = await db
        .from('mythic_store_type_state')
        .upsert(rows, { onConflict: 'section' });
    if (writeError) {
        console.error('Error saving Mythic store type state:', writeError);
        logger.warn('Could not save Mythic store type state; the change notice may repeat.');
    }
}
