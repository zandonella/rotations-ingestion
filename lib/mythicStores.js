// Mythic Shop store filtering shared by the Windows and Linux processors.
//
// Since Patch 26.22 Riot returns two kinds of Mythic stores. Featured stores
// (MYTHIC_SHOPPE_FEATURED_*) have type STANDARD and are the same for every
// player. The daily, weekly, and biweekly rotations have type
// PERSONALIZED_ROTATING and differ per player, so they cannot be published as
// "the" Mythic Shop. Before 26.22 the rotations were GLOBAL_ROTATING (shared).
// Only allowlisted store types are ingested; any other type is skipped and a
// change in a section's type is reported to staff (see mythicStoreTypeAlerts).

export const ALLOWED_MYTHIC_STORE_TYPES = Object.freeze(['STANDARD']);
export const PERSONALIZED_STORE_TYPE = 'PERSONALIZED_ROTATING';

const SECTION_FROM_NAME = /^MYTHIC_SHOPPE_(FEATURED|DAILY|WEEKLY|BIWEEKLY)(?:_|$)/;
const KNOWN_SECTIONS = new Set(['FEATURED', 'DAILY', 'WEEKLY', 'BIWEEKLY']);

/**
 * The Mythic section a store belongs to. The store name is authoritative; the
 * shoppefront category is a fallback. Returns null when neither is known, so an
 * unknown store is never silently treated as FEATURED.
 */
export function mythicStoreSection(store) {
    const fromName = SECTION_FROM_NAME.exec(String(store?.name ?? '').toUpperCase());
    if (fromName) return fromName[1];
    const category = store?.displayMetadata?.shoppefront?.categories?.[0];
    const upper = typeof category === 'string' ? category.toUpperCase() : '';
    return KNOWN_SECTIONS.has(upper) ? upper : null;
}

/**
 * Splits raw Mythic stores into the ones we ingest and the ones we skip, and
 * reports the store type observed for every section in this snapshot.
 *
 * sectionTypes maps section to a sorted, '+'-joined list of the types seen, so
 * a section split across several stores with mixed types is still visible.
 */
export function partitionMythicStores(stores, allowed = ALLOWED_MYTHIC_STORE_TYPES) {
    const kept = [];
    const skipped = [];
    const typesBySection = new Map();
    const namesBySection = new Map();

    for (const store of Array.isArray(stores) ? stores : []) {
        const type = typeof store?.type === 'string' ? store.type : null;
        const section = mythicStoreSection(store);
        if (section) {
            if (!typesBySection.has(section)) typesBySection.set(section, new Set());
            if (!namesBySection.has(section)) namesBySection.set(section, new Set());
            typesBySection.get(section).add(type ?? 'UNKNOWN');
            if (store?.name) namesBySection.get(section).add(store.name);
        }
        if (type && section && allowed.includes(type)) {
            kept.push({ store, section, type });
        } else {
            skipped.push({ name: store?.name ?? null, section, type });
        }
    }

    const sectionTypes = new Map(
        [...typesBySection].map(([section, types]) => [
            section,
            {
                storeType: [...types].sort().join('+'),
                storeNames: [...namesBySection.get(section)].sort().join(', '),
            },
        ]),
    );
    return { kept, skipped, sectionTypes };
}

/**
 * Compares this run's section types with the stored state. Sections missing
 * from this snapshot are left alone. Returns the changes to announce and the
 * state rows to write once the announcement has been delivered.
 */
export function detectStoreTypeChanges(previousRows, sectionTypes, now = new Date()) {
    const previous = new Map((previousRows ?? []).map((row) => [row.section, row]));
    const changes = [];
    const rows = [];
    for (const [section, { storeType, storeNames }] of sectionTypes) {
        const before = previous.get(section);
        if (before && before.store_type === storeType) continue;
        const change = {
            section,
            from: before?.store_type ?? null,
            to: storeType,
            storeNames,
        };
        changes.push(change);
        rows.push({
            section,
            store_type: storeType,
            store_name: storeNames || null,
            changed_at: now.toISOString(),
            notified_at: now.toISOString(),
        });
    }
    return { changes, rows };
}

/** Staff-facing text for a set of section type changes. */
export function formatStoreTypeNotice(changes) {
    const lines = changes.map((change) => {
        const from = change.from ?? 'no recorded type';
        const reopened =
            change.from === PERSONALIZED_STORE_TYPE &&
            !change.to.split('+').includes(PERSONALIZED_STORE_TYPE);
        const note = reopened ? ' It may be shared again, so review it for tracking.' : '';
        return `- ${change.section}: ${from} → ${change.to} (${change.storeNames || 'unnamed store'}).${note}`;
    });
    const ingested = ALLOWED_MYTHIC_STORE_TYPES.join(', ');
    return [
        'A Mythic Shop section changed store type.',
        ...lines,
        `Only ${ingested} stores are ingested. To track another type, add it to ALLOWED_MYTHIC_STORE_TYPES in lib/mythicStores.js after checking it is the same on more than one account.`,
    ].join('\n');
}
