import fs from 'fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readClientSnapshot } from './lib/clientSnapshot.js';
import { isLocalMode } from './lib/localMode.js';
import { nextPollAt } from './lib/pollSchedule.js';

let clientSnapshot: Record<string, unknown> | null = null;
import type {
    CatalogSaleRecord,
    MythicSaleRecord,
    RawSanctumBanner,
    RawCatalogSale,
    RawMythicSale,
    SanctumSaleRecord,
    YourShopSaleRecord,
    sectionType,
    price,
} from './lib/types.js';
import { supabase } from './lib/supabaseLinux.ts';
import { DiscordLogger } from './lib/discordLoggerLinux.ts';
import { createSanctumBannerImageUrl } from './lib/images.ts';
import { upsertCatalogWithFallback } from './lib/catalogSaleFallback.js';
import { dedupeCatalogSales } from './lib/catalogSales.ts';
import { partitionMythicStores } from './lib/mythicStores.js';
import {
    deactivateUnlistedMythicSales,
    syncMythicStoreTypes,
} from './lib/mythicStoreSync.ts';
import { refreshPublicApi } from './lib/refreshPublicApiLinux.ts';
import {
    isActiveYourShopStatus,
    minimizeYourShopStatus,
} from './lib/yourShop.ts';

const logger = new DiscordLogger('processClientData');
let affectedItems = 0;

let catalogNames: Map<string, string> | undefined;
function warnMissingItem(shop: string, id: string | number, type?: number) {
    if (shop === 'Catalog' && !catalogNames) {
        const catalog = JSON.parse(readSource('catalog')) as Array<RawCatalogSale & { localizations?: { en_US?: { name?: string } } }>;
        catalogNames = new Map(catalog.map(item => [
            `${getItemTypeByName(item.subInventoryType === 'RECOLOR' ? item.subInventoryType : item.inventoryType)}:${item.itemId}`,
            item.localizations?.en_US?.name ?? '',
        ]));
    }
    const label = shop === 'Catalog' ? catalogNames?.get(`${type}:${id}`) : undefined;
    const detail = `Skipped ${shop} sale: ${label ? `${label}; ` : ''}item ${id}${type === undefined ? '' : `, type ${type}`}; missing CatalogItem metadata. Will retry on later pulls.`;
    affectedItems += 1;
    console.warn(detail);
    logger.warn(detail);
}

function readSource(name: string): string {
    if (clientSnapshot) return JSON.stringify(clientSnapshot[name]);
    return fs.readFileSync(`data/source/${name}.json`, 'utf8');
}

// helpers
function minDate(a: Date | null, b: Date | null): Date | null {
    if (a === null) return b;
    if (b === null) return a;
    return a.getTime() < b.getTime() ? a : b;
}

function getPriceInfo(prices: price[], preferredCurrency?: string): price {
    const nonZeroPrices = prices.filter((p) => p.cost != 0);
    const price =
        (preferredCurrency
            ? nonZeroPrices.find((p) => p.currency === preferredCurrency)
            : undefined) ??
        nonZeroPrices.find((p) => p.currency === 'IP') ??
        nonZeroPrices.find((p) => p.currency === 'RP') ??
        nonZeroPrices[0];
    if (!price) {
        return { cost: 0, currency: 'UNKNOWN', discount: 0 };
    }
    return price;
}

function getCatalogPriceInfo(sale: RawCatalogSale) {
    const salePriceInfo = sale.sale
        ? getPriceInfo(sale.sale.prices)
        : getPriceInfo(sale.prices);
    const normalPriceInfo = getPriceInfo(sale.prices, salePriceInfo.currency);

    return {
        normalPrice:
            normalPriceInfo.currency === salePriceInfo.currency
                ? normalPriceInfo.cost
                : salePriceInfo.cost,
        salePrice: salePriceInfo.cost,
        discount: sale.sale ? salePriceInfo.discount : 0,
        currency: salePriceInfo.currency,
    };
}

function getItemTypeByName(name: string) {
    switch (name) {
        case 'CHAMPION_SKIN':
            return 1;
        case 'RECOLOR':
            return 2;
        case 'EMOTE':
            return 3;
        case 'SUMMONER_ICON':
            return 4;
        case 'WARD_SKIN':
            return 6;
        default:
            return 0;
    }
}

function hasLimitedAvailabilityTag(sale: RawCatalogSale) {
    return (
        sale.tags?.some((tag) => tag.toLowerCase().includes('limited')) ?? false
    );
}

function isLimitedSale(sale: RawCatalogSale) {
    if (hasLimitedAvailabilityTag(sale)) return true;
    if (sale.inventoryType !== 'CHAMPION_SKIN' || sale.inactiveDate == null) {
        return false;
    }
    const inactiveDate = new Date(sale.inactiveDate);
    const releaseDate = new Date(sale.releaseDate);
    const now = new Date();
    const sixMonthsFromNow = new Date();
    sixMonthsFromNow.setMonth(sixMonthsFromNow.getMonth() + 6);
    const sixMonthsAgo = new Date();
    sixMonthsAgo.setMonth(sixMonthsAgo.getMonth() - 6);
    // Riot's "limited" tags are unreliable (some limited skins lack them).
    // Permanent items use sentinel inactiveDates (2999+); a near-future
    // inactiveDate plus a recent releaseDate (reset on re-release, which
    // rules out skins being vaulted) marks a limited-availability sale.
    return (
        inactiveDate > now &&
        inactiveDate < sixMonthsFromNow &&
        releaseDate > sixMonthsAgo
    );
}

function filterCatalogSales(salesData: RawCatalogSale[]) {
    salesData = salesData.filter((sale) => sale.sale != null);
    salesData = salesData.filter(
        (sale) =>
            sale.inventoryType == 'CHAMPION_SKIN' ||
            sale.inventoryType == 'EMOTE' ||
            sale.inventoryType == 'SUMMONER_ICON' ||
            sale.inventoryType == 'WARD_SKIN' ||
            sale.subInventoryType == 'RECOLOR',
    );
    salesData = salesData.filter((sale) => !isLimitedSale(sale));
    return salesData;
}

function getLimitedSales(salesData: RawCatalogSale[]) {
    salesData = salesData.filter((sale) => sale.inactiveDate != null);
    salesData = salesData.filter((sale) => isLimitedSale(sale));
    salesData = salesData.filter(
        (sale) => sale.inventoryType == 'CHAMPION_SKIN',
    );
    salesData = salesData.filter((sale) => {
        const inactiveDate = new Date(sale.inactiveDate!);
        const now = new Date();
        const sixMonthsFromNow = new Date();
        sixMonthsFromNow.setMonth(sixMonthsFromNow.getMonth() + 6);
        return inactiveDate > now && inactiveDate < sixMonthsFromNow;
    });

    return salesData;
}

function minimizeCatalogSale(sales: RawCatalogSale[]): CatalogSaleRecord[] {
    const minimizedSales = sales.map((sale) => {
        const rawStartDate = new Date(sale.sale!.startDate);
        const rawEndDate = new Date(sale.sale!.endDate);
        const priceInfo = getCatalogPriceInfo(sale);

        const now = new Date();
        const isActive = rawStartDate <= now && rawEndDate > now;

        let itemType;

        if (sale.subInventoryType === 'RECOLOR') {
            itemType = getItemTypeByName(sale.subInventoryType);
        } else {
            itemType = getItemTypeByName(sale.inventoryType);
        }

        // rawStartDate.setHours(rawStartDate.getHours() + 6);
        // rawEndDate.setHours(rawEndDate.getHours() + 6);
        return {
            RiotItemID: sale.itemId,
            SaleStartAt: rawStartDate,
            SaleEndAt: rawEndDate,
            ItemType: itemType,
            NormalPrice: priceInfo.normalPrice,
            SalePrice: priceInfo.salePrice,
            PercentOff: Math.round(priceInfo.discount * 100),
            Currency: priceInfo.currency,
            IsActive: isActive,
            Limited: false,
        };
    });
    return minimizedSales;
}

function minimizeLimitedSale(sales: RawCatalogSale[]): CatalogSaleRecord[] {
    const minimizedSales = sales.map((sale) => {
        const rawStartDate = new Date(sale.releaseDate);
        const rawEndDate = new Date(sale.inactiveDate!);
        const priceInfo = getCatalogPriceInfo(sale);

        const now = new Date();
        const isActive = rawStartDate <= now && rawEndDate > now;

        let itemType;

        if (sale.subInventoryType === 'RECOLOR') {
            itemType = getItemTypeByName(sale.subInventoryType);
        } else {
            itemType = getItemTypeByName(sale.inventoryType);
        }

        // rawStartDate.setHours(rawStartDate.getHours() + 6);
        // rawEndDate.setHours(rawEndDate.getHours() + 6);
        return {
            RiotItemID: sale.itemId,
            SaleStartAt: rawStartDate,
            SaleEndAt: rawEndDate,
            ItemType: itemType,
            NormalPrice: priceInfo.normalPrice,
            SalePrice: priceInfo.salePrice,
            PercentOff: Math.round(priceInfo.discount * 100),
            Currency: priceInfo.currency,
            IsActive: isActive,
            Limited: true,
        };
    });
    return minimizedSales;
}

function getPrimaryPurchaseUnit(entry: RawMythicSale['catalogEntries'][0]) {
    // find first unit with payment options
    const unitWithPayment = entry.purchaseUnits.find(
        (unit) => unit.paymentOptions && unit.paymentOptions.length > 0,
    );

    return unitWithPayment;
}

function getAllIncludedItems(entry: RawMythicSale['catalogEntries'][0]) {
    const itemIds = entry.purchaseUnits.map((unit) => unit.fulfillment.itemId);

    return itemIds;
}

function minimizeMythicSale(
    stores: { store: RawMythicSale; section: string; type: string }[],
): MythicSaleRecord[] {
    const now = new Date();

    const minimizedSales = stores.flatMap(({ store: sale, section, type }) => {
        const saleStartAt = new Date(sale.startTime);

        return sale.catalogEntries.flatMap((entry) => {
            const primaryPurchaseUnit = getPrimaryPurchaseUnit(entry);

            if (!primaryPurchaseUnit) {
                return [];
            }
            const payment = primaryPurchaseUnit.paymentOptions![0].payments[0];
            const saleEndAt = new Date(entry.endTime);

            const includedItems = getAllIncludedItems(entry);

            const isBundle =
                entry.displayMetadata?.type?.toUpperCase() === 'BUNDLE' ||
                includedItems.length > 1;

            return {
                OfferID: entry.id,
                PrimaryItemID: primaryPurchaseUnit.fulfillment.itemId,
                SaleStartAt: saleStartAt,
                SaleEndAt: saleEndAt,
                Price: payment.finalDelta,
                Currency:
                    payment.name === 'lol_mythic_essence' ? 'ME' : 'UNKNOWN',
                IsActive: saleStartAt <= now && saleEndAt >= now,
                Section: section.toUpperCase() as sectionType,
                IsBundle: isBundle,
                IncludedItems: includedItems,
                BundleType:
                    entry.displayMetadata?.shoppefront?.bundleType || null,
                StoreType: type,
            };
        });
    });
    return minimizedSales;
}

// proccessing functions
function processCatalogSales(): CatalogSaleRecord[] {
    const salesJsonData = readSource('catalog');
    const salesData = JSON.parse(salesJsonData) as RawCatalogSale[];
    const filteredSales = filterCatalogSales(salesData);
    const limitedSales = getLimitedSales(salesData);

    const minimizedSales = minimizeCatalogSale(filteredSales);
    const minimizedLimitedSales = minimizeLimitedSale(limitedSales);

    return minimizedSales.concat(minimizedLimitedSales);
}

function processMythicSales() {
    const salesJsonData = readSource('mythicShop');
    return mythicFromStores(JSON.parse(salesJsonData));
}

// Only allowlisted (STANDARD, shared) stores are ingested; personalized
// rotations are skipped. See lib/mythicStores.js.
function mythicFromStores(stores: RawMythicSale[]) {
    const { kept, skipped, sectionTypes } = partitionMythicStores(stores);
    if (skipped.length > 0) {
        console.log(
            `Skipped ${skipped.length} Mythic stores that are not shared: ${skipped
                .map((store) => `${store.name ?? 'unnamed'} (${store.type ?? 'no type'})`)
                .join(', ')}.`,
        );
    }
    const sales = minimizeMythicSale(kept);
    const keptOfferIds = [
        ...new Set(kept.flatMap(({ store }) => store.catalogEntries.map((entry) => entry.id))),
    ];
    return { sales, keptOfferIds, sectionTypes };
}

async function processSanctumBanners(): Promise<{
    sales: SanctumSaleRecord[];
    success: boolean;
}> {
    const bannersJsonData = readSource('sanctumBanners');
    const banners = JSON.parse(bannersJsonData) as RawSanctumBanner[];
    if (banners.length === 0) return { sales: [], success: true };
    const riotItemIds = [
        ...new Set(banners.map((banner) => banner.bannerSkin.id)),
    ];

    const { data: catalogItems, error } = await supabase
        .from('CatalogItem')
        .select('RiotItemID, ItemType')
        .in('RiotItemID', riotItemIds);

    if (error) {
        console.error('Error resolving Sanctum banner item types:', error);
        await logger.error('Error resolving Sanctum banner item types.');
        return { sales: [], success: false };
    }

    const itemTypesByRiotId = new Map<number, number[]>();
    for (const item of catalogItems ?? []) {
        const itemTypes = itemTypesByRiotId.get(item.RiotItemID) ?? [];
        itemTypes.push(item.ItemType);
        itemTypesByRiotId.set(item.RiotItemID, itemTypes);
    }

    const now = new Date();
    const sales: SanctumSaleRecord[] = [];
    let success = true;

    for (const banner of banners) {
        const riotItemId = banner.bannerSkin.id;
        const matchingTypes = itemTypesByRiotId.get(riotItemId) ?? [];

        if (matchingTypes.length === 0) {
            warnMissingItem('Sanctum', riotItemId);
            continue;
        }

        const itemType = matchingTypes.includes(1) ? 1 : matchingTypes[0];
        if (matchingTypes.length > 1) {
            console.warn(
                `Sanctum banner ${riotItemId} matched item types ${matchingTypes.join(', ')}; using ${itemType}.`,
            );
            await logger.warn(
                `Sanctum banner ${riotItemId} matched multiple CatalogItem types; using ${itemType}.`,
            );
        }

        const saleStartAt = new Date(banner.startDate * 1000);
        const saleEndAt = new Date(banner.endDate * 1000);

        sales.push({
            RiotItemID: riotItemId,
            ItemType: itemType,
            SaleStartAt: saleStartAt,
            SaleEndAt: saleEndAt,
            Rarity:
                banner.bannerSkin.rarity === 'kExalted'
                    ? 'EXALTED'
                    : 'MYTHIC_VARIANT',
            ChasePityThreshold: banner.chasePityThreshold,
            BannerImageURL: createSanctumBannerImageUrl(banner, itemType),
            IsActive: saleStartAt <= now && now <= saleEndAt,
        });
    }

    return { sales, success };
}

function processYourShopStatus():
    | { kind: 'fetched'; sale: YourShopSaleRecord | null }
    | { kind: 'failed' } {
    const statusJsonData = readSource('yourShopStatus');
    const status = JSON.parse(statusJsonData) as unknown;

    if (
        typeof status === 'object' &&
        status !== null &&
        'fetchSucceeded' in status &&
        status.fetchSucceeded === false
    ) {
        return { kind: 'failed' };
    }

    return {
        kind: 'fetched',
        sale: isActiveYourShopStatus(status)
            ? minimizeYourShopStatus(status)
            : null,
    };
}

// upsert functions
async function upsertCatalogSales(sales: CatalogSaleRecord[]) {
    try {
        const directory = process.env.CLIENT_DATA_DIRECTORY || path.join(path.dirname(fileURLToPath(import.meta.url)), 'data/source');
        await upsertCatalogWithFallback(sales, {
            cacheFile: isLocalMode() ? undefined : path.join(directory, 'catalog-confirmed-items.json'),
            upsert: (rows: CatalogSaleRecord[]) => supabase.from('CatalogSale').upsert(rows, {
                onConflict: 'ItemType,RiotItemID,SaleStartAt',
            }),
            lookup: (type: number, ids: number[]) => supabase.from('CatalogItem')
                .select('ItemType,RiotItemID').eq('ItemType', type).in('RiotItemID', ids),
            warn: (row: CatalogSaleRecord) => warnMissingItem('Catalog', row.RiotItemID, row.ItemType),
        });
        console.log('Catalog sales upserted successfully.');
        return true;
    } catch (error) {
        console.error('Error upserting catalog sales:', error);
        await logger.error('Error upserting catalog sales.');
        return false;
    }
}

async function upsertMythicSales(sales: MythicSaleRecord[]) {
    if (sales.length === 0) return true;
    const primaryIds = [...new Set(sales.map((s) => s.PrimaryItemID))];

    const { data: existingItems, error: existingError } = await supabase
        .from('CatalogItem')
        .select('ItemID')
        .in('ItemID', primaryIds);

    if (existingError) {
        console.error('Error fetching existing catalog items:', existingError);
        await logger.error(
            'Error fetching existing catalog items before MythicSale upsert.',
        );
        return false;
    }

    const existingIdSet = new Set(existingItems.map((item) => item.ItemID));

    const validSales = sales.filter((sale) =>
        existingIdSet.has(sale.PrimaryItemID),
    );
    const skippedSales = sales.filter(
        (sale) => !existingIdSet.has(sale.PrimaryItemID),
    );

    if (skippedSales.length > 0) {
        for (const sale of skippedSales) warnMissingItem('Mythic Shop', sale.PrimaryItemID);
    }

    if (validSales.length === 0) {
        console.log('No valid mythic sales to upsert.');
        return true;
    }

    const { error } = await supabase.from('MythicSale').upsert(validSales, {
        onConflict: 'SaleStartAt,PrimaryItemID,Section,SaleEndAt',
    });

    if (error) {
        console.error('Error upserting mythic sales:', error);
        await logger.error('Error upserting mythic sales.');
    } else {
        console.log('Mythic sales upserted successfully.');
    }
    return !error;
}

async function upsertSanctumSales(sales: SanctumSaleRecord[]) {
    if (sales.length === 0) {
        console.log('No valid Sanctum sales to upsert.');
        return true;
    }

    const { error } = await supabase.from('SanctumSale').upsert(sales, {
        onConflict: 'RiotItemID,SaleStartAt,SaleEndAt',
    });

    if (error) {
        console.error('Error upserting Sanctum sales:', error);
        await logger.error('Error upserting Sanctum sales.');
    } else {
        console.log('Sanctum sales upserted successfully.');
    }
    return !error;
}

async function syncYourShopSale(sale: YourShopSaleRecord | null) {
    const deactivateQuery = supabase
        .from('YourShopSale')
        .update({ IsActive: false })
        .eq('IsActive', true);
    const { error: deactivateError } = sale
        ? await deactivateQuery.neq('ShopName', sale.ShopName)
        : await deactivateQuery;

    if (deactivateError) {
        console.error(
            'Error deactivating previous Your Shops:',
            deactivateError,
        );
        await logger.error('Error deactivating previous Your Shops.');
        return false;
    }

    if (!sale) {
        console.log('No active Your Shop reported by the League client.');
        return true;
    }

    const { error } = await supabase.from('YourShopSale').upsert(sale, {
        onConflict: 'ShopName',
    });

    if (error) {
        console.error('Error upserting Your Shop:', error);
        await logger.error('Error upserting Your Shop.');
    } else {
        console.log('Your Shop upserted successfully.');
    }
    return !error;
}

async function deactivateOldSales(
    table: 'CatalogSale' | 'MythicSale' | 'SanctumSale',
) {
    const now = new Date().toISOString();
    const { error } = await supabase
        .from(table)
        .update({ IsActive: false })
        .lt('SaleEndAt', now);

    if (error) {
        console.error('Error deactivating old sales:', error);
        await logger.error(`Error deactivating old sales in ${table}.`);
    } else {
        console.log('Old sales deactivated successfully.');
    }
    return !error;
}

function getUTCMidnight(date: Date) {
    const result = new Date(date);
    result.setUTCHours(0, 0, 0, 0);
    return result;
}

function getNextRefresh(from: Date) {
    const next = getUTCMidnight(from);
    next.setUTCDate(next.getUTCDate() + 1);
    return next;
}

function getNextRefreshBeforeDefault(saleTimes: Date[]) {
    const now = new Date();

    const currentDayUTCMidnight = getUTCMidnight(now);
    const nextDefaultRefresh = getNextRefresh(now);

    console.log(
        currentDayUTCMidnight.toISOString(),
        nextDefaultRefresh.toISOString(),
    );

    let earliest: Date | null = null;

    for (const saleTime of saleTimes) {
        const time = saleTime.getTime();

        if (
            time > currentDayUTCMidnight.getTime() &&
            time < nextDefaultRefresh.getTime()
        ) {
            if (!earliest || time < earliest.getTime()) {
                earliest = saleTime;
            }
        }
    }

    return earliest;
}

async function scheduleNextRefresh(nextRefresh: Date) {
    if (isLocalMode() || process.env.WAKE_SCHEDULER_ENABLED === 'false') return;
    const res = await fetch(process.env.WAKE_SCHEDULER_URL || 'http://100.99.1.41:3000/schedule-wake', {
        signal: AbortSignal.timeout(5000),
        redirect: 'error',
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({
            wake_at: nextRefresh.toISOString(),
        }),
    });

    if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
    }

    console.log(await res.json());
}

async function writeHeartbeat(nextExpectedAt: Date, message?: string) {
    const { error } = await supabase.from('ingestion_heartbeat').upsert({
        script_name: 'processClientData',
        last_run_at: new Date().toISOString(),
        next_expected_at: nextExpectedAt.toISOString(),
        // The monitor owns the single staff escalation; collection remains successful.
        status: logger.hasErrors ? 'error' : logger.hasWarnings ? 'warn' : 'ok',
        message: [message, affectedItems ? `${affectedItems} sales skipped for missing item metadata; see run log for identities.` : undefined].filter(Boolean).join(' ') || null,
    });

    if (error) {
        console.error('Error writing ingestion heartbeat:', error);
        await logger.warn('Failed to write ingestion heartbeat.');
    }
}

// main function
async function main() {
    const pollMinutes = process.env.INGESTION_POLL_INTERVAL_MINUTES;
    // Validate scheduling configuration before any database writes.
    if (pollMinutes !== undefined) nextPollAt(pollMinutes, Date.now(), process.env.INGESTION_POLL_OFFSET_MINUTES ?? 0);
    const directory = process.env.CLIENT_DATA_DIRECTORY || path.join(path.dirname(fileURLToPath(import.meta.url)), 'data/source');
    clientSnapshot = readClientSnapshot(directory, {
        maxAgeSeconds: process.env.CLIENT_SNAPSHOT_MAX_AGE_SECONDS ?? 1800,
    });
    if (!clientSnapshot && process.env.CLIENT_REQUIRE_SNAPSHOT === 'true') {
        throw new Error('A fresh clientSnapshot.json is required. Run the collector first.');
    }
    const sales = dedupeCatalogSales(processCatalogSales());
    const catalogSaved = await upsertCatalogSales(sales);
    const catalogExpired = await deactivateOldSales('CatalogSale');

    const mythic = processMythicSales();
    const mythicSales = mythic.sales;
    const mythicSaved = await upsertMythicSales(mythicSales);
    const mythicExpired =
        (await deactivateOldSales('MythicSale')) &&
        (await deactivateUnlistedMythicSales(supabase, mythic.keptOfferIds, logger));
    await syncMythicStoreTypes(supabase, mythic.sectionTypes, logger);

    const sanctumResult = await processSanctumBanners();
    const sanctumSales = sanctumResult.sales;
    const sanctumSaved = await upsertSanctumSales(sanctumSales);
    const sanctumExpired = await deactivateOldSales('SanctumSale');

    const yourShopStatus = processYourShopStatus();
    let yourShopSynced = false;
    if (yourShopStatus.kind === 'failed') {
        console.warn(
            'Skipping Your Shop sync because the client request failed.',
        );
        await logger.warn(
            'Skipped Your Shop sync because the client request failed.',
        );
    } else {
        yourShopSynced = await syncYourShopSale(yourShopStatus.sale);
    }

    const allSaved = catalogSaved && catalogExpired && mythicSaved && mythicExpired &&
        sanctumResult.success && sanctumSaved && sanctumExpired && yourShopSynced;
    console.log(`Processed ${sales.length} catalog sales, ${mythicSales.length} Mythic offers, ${sanctumSales.length} Sanctum banners; ${affectedItems} missing metadata items.`);
    if (allSaved) {
        await refreshPublicApi(logger);
    } else {
        process.exitCode = 1;
        await logger.error('Client data processing was incomplete.');
    }

    if (pollMinutes !== undefined) {
        await writeHeartbeat(nextPollAt(pollMinutes, Date.now(), process.env.INGESTION_POLL_OFFSET_MINUTES ?? 0), `Polling every ${pollMinutes} minutes at offset ${process.env.INGESTION_POLL_OFFSET_MINUTES ?? 0}; no wake scheduled.`);
        return;
    }

    const nextCatalogRefresh = getNextRefreshBeforeDefault(
        sales.map((sale) => sale.SaleEndAt),
    );
    const nextMythicRefresh = getNextRefreshBeforeDefault(
        mythicSales.map((sale) => sale.SaleEndAt),
    );
    // Banner starts matter too: a banner upserted before it opens is inactive
    // until the run after SaleStartAt flips it.
    const nextSanctumRefresh = getNextRefreshBeforeDefault(
        sanctumSales.flatMap((sale) => [sale.SaleStartAt, sale.SaleEndAt]),
    );
    const nextYourShopRefresh = getNextRefreshBeforeDefault(
        yourShopStatus.kind === 'fetched' && yourShopStatus.sale
            ? [yourShopStatus.sale.SaleEndAt]
            : [],
    );

    console.log('Next Catalog Refresh:', nextCatalogRefresh);
    console.log('Next Mythic Refresh:', nextMythicRefresh);
    console.log('Next Sanctum Refresh:', nextSanctumRefresh);
    console.log('Next Your Shop Refresh:', nextYourShopRefresh);

    const nextRefresh = minDate(
        minDate(nextCatalogRefresh, nextMythicRefresh),
        minDate(nextSanctumRefresh, nextYourShopRefresh),
    );
    console.log('Overall Next Refresh:', nextRefresh);

    let heartbeatMessage: string | undefined;

    if (nextRefresh) {
        try {
            await scheduleNextRefresh(nextRefresh);
        } catch (error) {
            console.error('Error scheduling next refresh:', error);
            await logger.error('Failed to schedule next wake-up.');
            heartbeatMessage = 'Wake scheduling failed.';
            process.exitCode = 1;
        }
    } else {
        // Normal case: no sale ends before the default 5pm PDT wake, so the
        // Pi's systemd timer covers the next refresh on its own.
        console.log(
            'No upcoming sales found to schedule a refresh; default wake covers it.',
        );
        heartbeatMessage = 'No wake scheduled; no upcoming sales.';
    }

    await writeHeartbeat(
        nextRefresh ?? getNextRefresh(new Date()),
        heartbeatMessage,
    );
}

main()
    .then(async () => {
        await logger.finish();
    })
    .catch(async (error: unknown) => {
        console.error('Unexpected error during client data processing:', error);
        await logger.error('Unexpected error during client data processing.');
        await logger.finish();
        process.exitCode = 1;
    });
