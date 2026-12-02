import test from 'node:test';
import assert from 'node:assert/strict';
import {
    detectStoreTypeChanges,
    formatStoreTypeNotice,
    mythicStoreSection,
    partitionMythicStores,
} from '../lib/mythicStores.js';

const store = (name: string, type: string | undefined, category?: string) => ({
    name,
    type,
    displayMetadata: category ? { shoppefront: { categories: [category] } } : {},
    catalogEntries: [],
});

// Store names and types as returned on 2026-12-02 (Patch 26.23).
const current = [
    store('MYTHIC_SHOPPE_FEATURED_25_13_NF_V1', 'STANDARD'),
    store('MYTHIC_SHOPPE_FEATURED_25_13_EMOTE_V1', 'STANDARD'),
    store('MYTHIC_SHOPPE_WEEKLY_ROTATION_V6', 'PERSONALIZED_ROTATING'),
    store('MYTHIC_SHOPPE_DAILY_ROTATION_V4', 'PERSONALIZED_ROTATING'),
    store('MYTHIC_SHOPPE_BIWEEKLY_ROTATION_V12', 'PERSONALIZED_ROTATING'),
];

test('only STANDARD stores are kept', () => {
    const { kept, skipped } = partitionMythicStores(current);
    assert.deepEqual(kept.map((k) => k.section), ['FEATURED', 'FEATURED']);
    assert.deepEqual(
        skipped.map((s) => s.section).sort(),
        ['BIWEEKLY', 'DAILY', 'WEEKLY'],
    );
});

test('shared rotations from before 26.22 and untyped stores are skipped', () => {
    const { kept, skipped } = partitionMythicStores([
        store('MYTHIC_SHOPPE_DAILY_ROTATION_V3', 'GLOBAL_ROTATING'),
        store('MYTHIC_SHOPPE_FEATURED_OLD', undefined),
        store('SOMETHING_ELSE', 'STANDARD'),
    ]);
    assert.equal(kept.length, 0);
    assert.equal(skipped.length, 3);
});

test('section comes from the store name, then the category, never a FEATURED default', () => {
    assert.equal(mythicStoreSection(store('MYTHIC_SHOPPE_BIWEEKLY_ROTATION_V12', 'X', 'FEATURED')), 'BIWEEKLY');
    assert.equal(mythicStoreSection(store('UNNAMED', 'X', 'weekly')), 'WEEKLY');
    assert.equal(mythicStoreSection(store('UNNAMED', 'X')), null);
});

test('section types are reported per section', () => {
    const { sectionTypes } = partitionMythicStores(current);
    assert.equal(sectionTypes.get('FEATURED')?.storeType, 'STANDARD');
    assert.equal(sectionTypes.get('DAILY')?.storeType, 'PERSONALIZED_ROTATING');
});

const seeded = [
    { section: 'FEATURED', store_type: 'STANDARD' },
    { section: 'DAILY', store_type: 'PERSONALIZED_ROTATING' },
    { section: 'WEEKLY', store_type: 'PERSONALIZED_ROTATING' },
    { section: 'BIWEEKLY', store_type: 'PERSONALIZED_ROTATING' },
];

test('no change means no notice', () => {
    const { sectionTypes } = partitionMythicStores(current);
    assert.deepEqual(detectStoreTypeChanges(seeded, sectionTypes).changes, []);
});

test('a rotation leaving PERSONALIZED_ROTATING is reported once', () => {
    const reopened = current.map((s) =>
        s.name.includes('DAILY') ? { ...s, type: 'STANDARD' } : s,
    );
    const { sectionTypes } = partitionMythicStores(reopened);
    const first = detectStoreTypeChanges(seeded, sectionTypes);
    assert.deepEqual(first.changes.map((c) => [c.section, c.from, c.to]), [
        ['DAILY', 'PERSONALIZED_ROTATING', 'STANDARD'],
    ]);
    assert.match(formatStoreTypeNotice(first.changes), /DAILY: PERSONALIZED_ROTATING → STANDARD.*shared again/);

    // After the state is saved, the next run is quiet.
    const saved = seeded.map((row) => first.rows.find((r) => r.section === row.section) ?? row);
    assert.deepEqual(detectStoreTypeChanges(saved, sectionTypes).changes, []);
});

test('a section missing from a snapshot is left alone', () => {
    const { sectionTypes } = partitionMythicStores(current.slice(0, 2));
    assert.deepEqual(detectStoreTypeChanges(seeded, sectionTypes).changes, []);
});
