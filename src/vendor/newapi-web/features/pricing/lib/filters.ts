/*
Copyright (C) 2023-2026 QuantumNous

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as
published by the Free Software Foundation, either version 3 of the
License, or (at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program. If not, see <https://www.gnu.org/licenses/>.

For commercial licensing, please contact support@quantumnous.com
*/
import {
  SORT_OPTIONS,
  FILTER_ALL,
  QUOTA_TYPES,
  QUOTA_TYPE_VALUES,
  ENDPOINT_TYPES,
} from '../constants'
import type { PricingModel } from '../types'
import type { BrowserTier } from '@/lib/models/catalog-browser-types'
import type { ChannelGroupBillingUnit } from '@/lib/channel-group-billing-unit'
import { canonicalChannelGroupBillingUnit, parseChannelGroupBillingUnit } from '@/lib/channel-group-billing-unit'
import { displayMultiplier, summarizeTariffs, tierMultipliers } from '@/lib/models/tariff-display'
import { hasTaskUsageSchema } from './dynamic-price'
import { comparePlazaPrices, plazaBillingKind, plazaQuote } from '@/lib/models/plaza-pricing'
import {
  countPlazaModelTypes,
  matchesPlazaModelType,
  normalizePlazaModelTypeFilter,
  type PlazaModelTypeFilter,
} from '@/lib/models/plaza-type-filter'

// ----------------------------------------------------------------------------
// Filter Utilities
// ----------------------------------------------------------------------------

export function filterByPlazaModelType(
  models: PricingModel[],
  type: PlazaModelTypeFilter | string
): PricingModel[] {
  if (type === FILTER_ALL) return models
  const normalized = normalizePlazaModelTypeFilter(type)
  return normalized ? models.filter((model) => matchesPlazaModelType(model.portal?.type, normalized)) : []
}

export function plazaModelTypeCounts(models: PricingModel[]): Map<PlazaModelTypeFilter, number> {
  return countPlazaModelTypes(models.map((model) => model.portal?.type))
}

/**
 * Filter models by search query
 */
export function filterBySearch(
  models: PricingModel[],
  query: string
): PricingModel[] {
  if (!query) return models

  const lowerQuery = query.toLowerCase()
  return models.filter(
    (m) =>
      m.model_name?.toLowerCase().includes(lowerQuery) ||
      m.description?.toLowerCase().includes(lowerQuery) ||
      m.tags?.toLowerCase().includes(lowerQuery) ||
      m.vendor_name?.toLowerCase().includes(lowerQuery)
  )
}

/**
 * Filter models by vendor
 */
export function filterByVendor(
  models: PricingModel[],
  vendor: string
): PricingModel[] {
  if (vendor === FILTER_ALL) return models
  return models.filter((m) => m.vendor_name === vendor)
}

/** The catalog contains every public tier. Only offer memberships of this vendor. */
export function vendorFacets(models: PricingModel[], tiers: BrowserTier[], vendor: string, multiplier?: string) {
  const counts = new Map<string, number>()
  const memberships: BrowserTier[] = []
  for (const model of models) {
    if (!model.vendor_name) continue
    counts.set(model.vendor_name, (counts.get(model.vendor_name) ?? 0) + 1)
    if (vendor !== FILTER_ALL && model.vendor_name === vendor) {
      for (const tier of model.portal?.tiers ?? []) {
        if (model.enable_groups?.includes(tier.key)) memberships.push(tier)
      }
    }
  }
  const groups = summarizeTariffs(tiers, memberships)
  const ratios = new Set(groups.flatMap(tierMultipliers))
  const target = Number(multiplier)
  const multiplierFilter = ratios.has(target) ? String(target) : FILTER_ALL
  // A group can mix units at different prices. Only summarize the matching quotes.
  const visibleGroups = multiplierFilter === FILTER_ALL
    ? groups
    : summarizeTariffs(groups, memberships.filter((tier) => tier.multiplier === target))
  return { counts, groups, multipliers: [...ratios].sort((a, b) => a - b), multiplierFilter, visibleGroups }
}

/** Keep the matched tariffs for sorting, previews and details, without mutating the catalog. */
export function filterByMultiplier(
  models: PricingModel[],
  multiplier: string,
  group: string = FILTER_ALL
): PricingModel[] {
  if (multiplier === FILTER_ALL) return models
  const target = Number(multiplier)
  if (!displayMultiplier(target)) return []
  return models.flatMap((model) => {
    if (!model.portal) return []
    const tiers = model.portal.tiers.filter((tier) =>
      tier.multiplier === target && model.portal?.pricesByTier[tier.key] != null &&
      (group === FILTER_ALL || tier.key === group) &&
      model.enable_groups?.includes(tier.key)
    )
    if (!tiers.length) return []
    return [{ ...model, enable_groups: tiers.map((tier) => tier.key), portal: { ...model.portal, tiers } }]
  })
}

/**
 * Filter models by group
 */
export function filterByGroup(
  models: PricingModel[],
  group: string
): PricingModel[] {
  if (group === FILTER_ALL) return models
  return models.filter((m) => m.enable_groups?.includes(group))
}

/** Count exact billing units for the quote currently shown in each model. */
export function billingUnitCounts(
  models: PricingModel[],
  vendor: string,
  group: string,
  multiplier: string = FILTER_ALL
): Map<ChannelGroupBillingUnit, number> {
  const scoped = filterByMultiplier(
    filterByGroup(filterByVendor(models, vendor), group),
    multiplier,
    group
  )
  const counts = new Map<ChannelGroupBillingUnit, number>()
  for (const model of scoped) {
    const units = new Set(
      (plazaQuote(model, group)?.tier?.billingUnits ?? [])
        .map((unit) => canonicalChannelGroupBillingUnit(unit))
        .filter((unit): unit is ChannelGroupBillingUnit => unit !== null)
    )
    for (const unit of units) counts.set(unit, (counts.get(unit) ?? 0) + 1)
  }
  return counts
}

/** Billing-unit filters follow the exact group quote shown (default group when all are selected). */
export function filterByBillingUnit(
  models: PricingModel[],
  billingUnit: string,
  group: string = FILTER_ALL
): PricingModel[] {
  if (billingUnit === FILTER_ALL) return models
  const target = parseChannelGroupBillingUnit(billingUnit)
  if (!target) return []
  const canonicalTarget = canonicalChannelGroupBillingUnit(target)
  return models.filter((model) =>
    plazaQuote(model, group)?.tier?.billingUnits?.some(
      (unit) => canonicalChannelGroupBillingUnit(unit) === canonicalTarget
    )
  )
}

/**
 * Filter models by quota type
 */
export function filterByQuotaType(
  models: PricingModel[],
  quotaType: string,
  group?: string
): PricingModel[] {
  if (quotaType === QUOTA_TYPES.ALL) return models
  if (models.every((model) => model.portal)) return models.filter((model) => plazaBillingKind(model, group) === quotaType)
  // Task-usage models form their own bucket, disjoint from token/request.
  if (quotaType === QUOTA_TYPES.TASK) {
    return models.filter((m) => hasTaskUsageSchema(m))
  }
  const targetType =
    quotaType === QUOTA_TYPES.TOKEN
      ? QUOTA_TYPE_VALUES.TOKEN
      : QUOTA_TYPE_VALUES.REQUEST
  return models.filter(
    (m) => m.quota_type === targetType && !hasTaskUsageSchema(m)
  )
}

/**
 * Filter models by endpoint type
 */
export function filterByEndpointType(
  models: PricingModel[],
  endpointType: string
): PricingModel[] {
  if (endpointType === ENDPOINT_TYPES.ALL) return models
  return models.filter((m) =>
    m.supported_endpoint_types?.includes(endpointType)
  )
}

/**
 * Get model price for sorting
 */
function getModelPrice(model: PricingModel): number {
  return model.quota_type === 0 ? (model.model_ratio ?? Number.NaN) : (model.model_price ?? Number.NaN)
}

/**
 * Sort models by specified option
 */
export function sortModels(
  models: PricingModel[],
  sortBy: string,
  group?: string
): PricingModel[] {
  const sorted = [...models]
  if (models.every((model) => model.portal) && (sortBy === SORT_OPTIONS.PRICE_LOW || sortBy === SORT_OPTIONS.PRICE_HIGH)) {
    return sorted.sort((a, b) => comparePlazaPrices(a, b, group, sortBy === SORT_OPTIONS.PRICE_HIGH))
  }

  switch (sortBy) {
    case SORT_OPTIONS.NAME:
      sorted.sort((a, b) =>
        (a.model_name || '').localeCompare(b.model_name || '')
      )
      break
    case SORT_OPTIONS.PRICE_LOW:
      sorted.sort((a, b) => getModelPrice(a) - getModelPrice(b))
      break
    case SORT_OPTIONS.PRICE_HIGH:
      sorted.sort((a, b) => getModelPrice(b) - getModelPrice(a))
      break
  }

  return sorted
}

/**
 * Apply all filters and sorting to models
 */
export function filterAndSortModels(
  models: PricingModel[],
  filters: {
    search: string
    vendor: string
    group: string
    multiplier?: string
    billingUnit?: string
    quotaType: string
    endpointType: string
    tag: string
    sortBy: string
  }
): PricingModel[] {
  let result = filterBySearch(models, filters.search)
  result = filterByVendor(result, filters.vendor)
  result = filterByGroup(result, filters.group)
  result = filterByMultiplier(result, filters.multiplier ?? FILTER_ALL, filters.group)
  result = filterByBillingUnit(result, filters.billingUnit ?? FILTER_ALL, filters.group)
  result = filterByQuotaType(result, filters.quotaType, filters.group)
  result = filterByEndpointType(result, filters.endpointType)
  result = filterByTag(result, filters.tag)
  result = sortModels(result, filters.sortBy, filters.group)

  return result
}

/**
 * Parse tags from comma-separated string
 */
export function parseTags(tagsString?: string): string[] {
  if (!tagsString) return []
  return tagsString
    .split(/[,;|\s]+/)
    .map((t) => t.trim())
    .filter(Boolean)
}

/**
 * Extract all unique tags from models
 */
export function extractAllTags(models: PricingModel[]): string[] {
  const tagSet = new Set<string>()

  models.forEach((model) => {
    if (model.tags) {
      const tags = parseTags(model.tags)
      tags.forEach((tag) => {
        tagSet.add(tag.toLowerCase())
      })
    }
  })

  return Array.from(tagSet).sort((a, b) => a.localeCompare(b))
}

/**
 * Filter models by tag
 */
export function filterByTag(
  models: PricingModel[],
  tag: string
): PricingModel[] {
  if (tag === FILTER_ALL) return models

  const tagLower = tag.toLowerCase()
  return models.filter((m) => {
    if (!m.tags) return false
    const modelTags = parseTags(m.tags).map((t) => t.toLowerCase())
    return modelTags.includes(tagLower)
  })
}
