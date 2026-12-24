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
import { useSearch } from '@newapi/lib/router-shim'
import { useMemo, useCallback, useState } from 'react'

import { useDebounce } from '@newapi/hooks/use-debounce'

import {
  FILTER_ALL,
  SORT_OPTIONS,
  QUOTA_TYPES,
  ENDPOINT_TYPES,
  DEFAULT_TOKEN_UNIT,
  VIEW_MODES,
  type ViewMode,
} from '../constants'
import {
  billingUnitCounts,
  filterByPlazaModelType,
  filterAndSortModels,
  extractAllTags,
  plazaModelTypeCounts,
  vendorFacets,
} from '../lib/filters'
import type { PricingModel, TokenUnit } from '../types'
import { normalizePlazaModelTypeFilter, type PlazaModelTypeFilter } from '@/lib/models/plaza-type-filter'
import { tierMultipliers } from '@/lib/models/tariff-display'
import type { BrowserTier } from '@/lib/models/catalog-browser-types'
import { parseChannelGroupBillingUnit } from '@/lib/channel-group-billing-unit'
import type { ChannelGroupBillingUnit } from '@/lib/channel-group-billing-unit'

type FilterState = {
  search?: string
  sort?: string
  vendor?: string
  group?: string
  multiplier?: string
  billingUnit?: ChannelGroupBillingUnit
  quotaType?: string
  endpointType?: string
  tag?: string
  modelType?: PlazaModelTypeFilter
  tokenUnit?: TokenUnit
  view?: ViewMode
  rechargePrice?: boolean
}

function normalizeViewMode(value: unknown): ViewMode {
  if (value === VIEW_MODES.TABLE) {
    return VIEW_MODES.TABLE
  }
  return VIEW_MODES.CARD
}

export function useFilters(models: PricingModel[], tiers: BrowserTier[]) {
  const search = useSearch({ from: '/pricing/' })
  const [filterState, setFilterState] = useState<FilterState>(() => ({
    search: search.search,
    sort: search.sort,
    vendor: search.vendor,
    group: search.group,
    multiplier: search.multiplier,
    billingUnit: parseChannelGroupBillingUnit(search.billingUnit) ?? undefined,
    quotaType: search.quotaType,
    endpointType: search.endpointType,
    tag: search.tag,
    modelType: normalizePlazaModelTypeFilter(search.modelType),
    tokenUnit: search.tokenUnit,
    view: search.view,
    rechargePrice: search.rechargePrice,
  }))

  const searchInput = filterState.search || ''
  const debouncedSearchInput = useDebounce(searchInput, 200)
  const sortBy = filterState.sort || SORT_OPTIONS.NAME
  const { counts: vendorCounts, groups, multipliers, multiplierFilter, visibleGroups } = useMemo(
    () => vendorFacets(models, tiers, filterState.vendor || FILTER_ALL, filterState.multiplier),
    [models, tiers, filterState.vendor, filterState.multiplier]
  )
  // URL filters and refreshed catalogs must obey the same hierarchy as clicks.
  const vendorFilter = filterState.vendor && vendorCounts.has(filterState.vendor) ? filterState.vendor : FILTER_ALL
  const selectedTier = visibleGroups.find((tier) => tier.key === filterState.group)
  const groupFilter = selectedTier?.key ?? FILTER_ALL
  const quotaTypeFilter = filterState.quotaType || QUOTA_TYPES.ALL
  const endpointTypeFilter = filterState.endpointType || ENDPOINT_TYPES.ALL
  const tagFilter = filterState.tag || FILTER_ALL
  const modelTypeFilter = filterState.modelType ?? FILTER_ALL
  const tokenUnit: TokenUnit =
    filterState.tokenUnit === 'K' ? 'K' : DEFAULT_TOKEN_UNIT
  const viewMode = normalizeViewMode(filterState.view)
  const showRechargePrice = filterState.rechargePrice === true
  const billingUnitFilter = parseChannelGroupBillingUnit(filterState.billingUnit) ?? FILTER_ALL
  const availableBillingUnitCounts = useMemo(
    () => billingUnitCounts(models, vendorFilter, groupFilter, multiplierFilter),
    [models, vendorFilter, groupFilter, multiplierFilter]
  )

  const updateFilters = useCallback((updates: Record<string, unknown>) => {
    setFilterState((prev) => {
      const next: Record<string, unknown> = { ...prev, ...updates }
      for (const key of Object.keys(next)) {
        if (next[key] === undefined || next[key] === null) {
          delete next[key]
        }
      }
      return next as FilterState
    })
  }, [])

  const setSearchInput = useCallback(
    (v: string) => updateFilters({ search: v || undefined }),
    [updateFilters]
  )
  const setSortBy = useCallback(
    (v: string) =>
      updateFilters({ sort: v === SORT_OPTIONS.NAME ? undefined : v }),
    [updateFilters]
  )
  const setVendorFilter = useCallback(
    (v: string) => {
      if (v !== vendorFilter) {
        updateFilters({ vendor: v === FILTER_ALL ? undefined : v, group: undefined, multiplier: undefined })
      }
    },
    [updateFilters, vendorFilter]
  )
  const setGroupFilter = useCallback(
    (v: string) => updateFilters({ group: v === FILTER_ALL ? undefined : v }),
    [updateFilters]
  )
  const setMultiplierFilter = useCallback(
    (v: string) => updateFilters({
      multiplier: v === FILTER_ALL ? undefined : v,
      group: v === FILTER_ALL || groups.some((tier) => tier.key === groupFilter && tierMultipliers(tier).includes(Number(v)))
        ? groupFilter
        : undefined,
    }),
    [updateFilters, groups, groupFilter]
  )
  const setBillingUnitFilter = useCallback(
    (v: string) => updateFilters({ billingUnit: parseChannelGroupBillingUnit(v) ?? undefined }),
    [updateFilters]
  )
  const setQuotaTypeFilter = useCallback(
    (v: string) =>
      updateFilters({ quotaType: v === QUOTA_TYPES.ALL ? undefined : v }),
    [updateFilters]
  )
  const setEndpointTypeFilter = useCallback(
    (v: string) =>
      updateFilters({
        endpointType: v === ENDPOINT_TYPES.ALL ? undefined : v,
      }),
    [updateFilters]
  )
  const setTagFilter = useCallback(
    (v: string) => updateFilters({ tag: v === FILTER_ALL ? undefined : v }),
    [updateFilters]
  )
  const setTokenUnit = useCallback(
    (v: TokenUnit) =>
      updateFilters({ tokenUnit: v === DEFAULT_TOKEN_UNIT ? undefined : v }),
    [updateFilters]
  )
  const setViewMode = useCallback(
    (v: ViewMode) =>
      updateFilters({ view: v === VIEW_MODES.CARD ? undefined : v }),
    [updateFilters]
  )
  const setShowRechargePrice = useCallback(
    (v: boolean) => updateFilters({ rechargePrice: v || undefined }),
    [updateFilters]
  )

  const availableTags = useMemo(() => {
    if (!models || models.length === 0) return []
    return extractAllTags(models)
  }, [models])

  const baseFilteredModels = useMemo(() => {
    if (!models || models.length === 0) return []

    return filterAndSortModels(models, {
      search: debouncedSearchInput,
      vendor: vendorFilter,
      group: groupFilter,
      multiplier: multiplierFilter,
      billingUnit: billingUnitFilter,
      quotaType: quotaTypeFilter,
      endpointType: endpointTypeFilter,
      tag: tagFilter,
      sortBy,
    })
  }, [
    models,
    debouncedSearchInput,
    vendorFilter,
    groupFilter,
    multiplierFilter,
    billingUnitFilter,
    quotaTypeFilter,
    endpointTypeFilter,
    tagFilter,
    sortBy,
  ])

  const availableModelTypeCounts = useMemo(
    () => plazaModelTypeCounts(baseFilteredModels),
    [baseFilteredModels]
  )

  const filteredModels = useMemo(
    () => filterByPlazaModelType(baseFilteredModels, modelTypeFilter),
    [baseFilteredModels, modelTypeFilter]
  )

  const setModelTypeFilter = useCallback(
    (v: string) => updateFilters({ modelType: normalizePlazaModelTypeFilter(v) }),
    [updateFilters]
  )

  const activeFilterCount = [
    vendorFilter !== FILTER_ALL,
    groupFilter !== FILTER_ALL,
    multiplierFilter !== FILTER_ALL,
    billingUnitFilter !== FILTER_ALL,
    quotaTypeFilter !== QUOTA_TYPES.ALL,
    endpointTypeFilter !== ENDPOINT_TYPES.ALL,
    tagFilter !== FILTER_ALL,
    modelTypeFilter !== FILTER_ALL,
  ].filter(Boolean).length

  const clearFilters = useCallback(() => {
    updateFilters({
      vendor: undefined,
      group: undefined,
      multiplier: undefined,
      billingUnit: undefined,
      quotaType: undefined,
      endpointType: undefined,
      tag: undefined,
      modelType: undefined,
    })
  }, [updateFilters])

  const clearSearch = useCallback(() => {
    updateFilters({ search: undefined })
  }, [updateFilters])

  return {
    searchInput,
    sortBy,
    vendorFilter,
    groupFilter,
    multiplierFilter,
    billingUnitFilter,
    availableBillingUnitCounts,
    quotaTypeFilter,
    endpointTypeFilter,
    tagFilter,
    modelTypeFilter,
    availableModelTypeCounts,
    availableModelTypeTotal: baseFilteredModels.length,
    tokenUnit,
    viewMode,
    showRechargePrice,
    setSearchInput,
    setSortBy,
    setVendorFilter,
    setGroupFilter,
    setMultiplierFilter,
    setBillingUnitFilter,
    setQuotaTypeFilter,
    setEndpointTypeFilter,
    setTagFilter,
    setModelTypeFilter,
    setTokenUnit,
    setViewMode,
    setShowRechargePrice,
    filteredModels,
    hasActiveFilters: activeFilterCount > 0,
    activeFilterCount,
    vendorCounts,
    visibleGroups,
    selectedTier,
    multipliers,
    availableTags,
    clearFilters,
    clearSearch,
  }
}
