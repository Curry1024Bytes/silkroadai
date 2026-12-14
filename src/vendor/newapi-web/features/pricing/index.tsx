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
import { useCallback, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { PublicLayout } from '@newapi/components/layout'
import { PageTransition } from '@newapi/components/page-transition'

import {
  LoadingSkeleton,
  EmptyState,
  SearchBar,
  PricingTable,
  PricingToolbar,
  ModelCardGrid,
  ModelDetailsDrawer,
} from './components'
import { ENDPOINT_TYPES, EXCLUDED_GROUPS, FILTER_ALL, QUOTA_TYPES, VIEW_MODES } from './constants'
import { useFilters } from './hooks/use-filters'
import { usePricingData } from './hooks/use-pricing-data'
import type { PricingData } from './types'
import { usePlazaRuntime } from '@newapi/lib/plaza-runtime'

export function Pricing({ initialData, embedded = false }: { initialData?: PricingData; embedded?: boolean }) {
  const { server_address, system_name } = usePlazaRuntime((s) => s.config)
  const { t } = useTranslation()
  const [selectedModelName, setSelectedModelName] = useState<string | null>(
    null
  )

  const {
    models,
    vendors,
    groupRatio,
    usableGroup,
    portalGroups,
    endpointMap,
    autoGroups,
    isLoading,
    error,
    refetch,
    portalTariffs,
    priceRate,
    usdExchangeRate,
  } = usePricingData(initialData)

  const {
    searchInput,
    sortBy,
    vendorFilter,
    groupFilter,
    quotaTypeFilter,
    endpointTypeFilter,
    tagFilter,
    tokenUnit,
    viewMode,
    setSearchInput,
    setSortBy,
    setVendorFilter,
    setGroupFilter,
    setQuotaTypeFilter,
    setEndpointTypeFilter,
    setTagFilter,
    setTokenUnit,
    setViewMode,
    setShowRechargePrice,
    filteredModels,
    hasActiveFilters,
    availableTags,
    clearFilters,
    clearSearch,
  } = useFilters(models || [])

  const showRechargePrice = false
  const groupLabels = Object.fromEntries(Object.entries(usableGroup).map(([key, value]) => [key, value.desc]))
  const groupDescriptions = Object.fromEntries(portalGroups.map((tier) => [tier.key, tier.description]))

  const handleModelClick = useCallback((modelName: string) => {
    setSelectedModelName(modelName)
  }, [])

  const selectedModel = useMemo(
    () =>
      selectedModelName
        ? (models || []).find(
            (model) => model.model_name === selectedModelName
          ) || null
        : null,
    [models, selectedModelName]
  )

  const availableGroups = useMemo(
    () =>
      Object.keys(usableGroup || {}).filter(
        (g) => portalTariffs || !EXCLUDED_GROUPS.includes(g)
      ),
    [usableGroup, portalTariffs]
  )

  const groupCounts = useMemo(() => {
    const counts = new Map<string, number>()
    for (const model of models || []) {
      for (const group of new Set(model.enable_groups || [])) {
        counts.set(group, (counts.get(group) ?? 0) + 1)
      }
    }
    return counts
  }, [models])

  const advancedFilterCount =
    (vendorFilter !== FILTER_ALL ? 1 : 0) +
    (quotaTypeFilter !== QUOTA_TYPES.ALL ? 1 : 0) +
    (endpointTypeFilter !== ENDPOINT_TYPES.ALL ? 1 : 0) +
    (tagFilter !== FILTER_ALL ? 1 : 0)
  const hasAdvancedFilters = advancedFilterCount > 0

  const handleClearAll = useCallback(() => {
    clearFilters()
    clearSearch()
  }, [clearFilters, clearSearch])

  const renderPricingContent = () => {
    if (filteredModels.length === 0) {
      return (
        <EmptyState
          searchQuery={searchInput}
          hasActiveFilters={hasActiveFilters}
          onClearFilters={handleClearAll}
        />
      )
    }

    if (viewMode === VIEW_MODES.CARD) {
      return (
        <ModelCardGrid
          models={filteredModels}
          onModelClick={handleModelClick}
          priceRate={priceRate}
          usdExchangeRate={usdExchangeRate}
          tokenUnit={tokenUnit}
          showRechargePrice={showRechargePrice}
          selectedGroup={groupFilter}
        />
      )
    }

    return (
      <PricingTable
        models={filteredModels}
        priceRate={priceRate}
        usdExchangeRate={usdExchangeRate}
        tokenUnit={tokenUnit}
        showRechargePrice={showRechargePrice}
        selectedGroup={groupFilter}
        onModelClick={handleModelClick}
      />
    )
  }

  if (error) {
    return <div className='mx-auto max-w-3xl px-4 py-12' role='alert'>
      <h1 className='text-2xl font-semibold'>模型广场</h1>
      <p className='my-4 text-sm'>当前无法获取模型清单与价格，请稍后重试。</p>
      <button type='button' className='rounded border px-4 py-2 text-sm' onClick={() => void refetch()}>重试</button>
    </div>
  }

  if (isLoading) {
    return (
      <PublicLayout showMainContainer={false}>
        <div className='mx-auto w-full max-w-[1800px] px-3 pt-16 pb-8 sm:px-6 sm:pt-20 sm:pb-10 xl:px-8'>
          <LoadingSkeleton viewMode={viewMode} />
        </div>
      </PublicLayout>
    )
  }

  return (
    <PublicLayout showMainContainer={false}>
      <div className='relative'>
        <PageTransition className={`relative mx-auto w-full max-w-[1800px] px-3 pb-8 sm:px-6 sm:pb-10 xl:px-8 ${embedded ? 'pt-3' : 'pt-5 sm:pt-6'}`}>
          <header className='mb-4 rounded-2xl border border-border/70 bg-card p-4 shadow-sm sm:mb-5 sm:p-6'>
            <div className='flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between'>
              <div className='min-w-0'>
                <p className='text-primary m-0 text-[11px] font-semibold tracking-[0.16em] uppercase'>{system_name} · Catalog</p>
                <h1 className='m-0 mt-1 text-[clamp(1.75rem,3.2vw,2.5rem)] leading-tight font-bold tracking-tight'>
                  {t('Model Square')}
                </h1>
                <p className='text-muted-foreground m-0 mt-2 text-sm leading-relaxed'>
                  {t('This site currently has {{count}} models enabled', {
                    count: models?.length || 0,
                  })}
                  <span className='mx-2 text-border'>·</span>
                  {t('Discover curated AI models, compare pricing and capabilities, and choose the right model for every scenario.')}
                </p>
              </div>
              <p className='text-muted-foreground m-0 shrink-0 text-xs'>
                {t('Prices in CNY')} <span className='mx-1 text-border'>·</span>
                <span className='font-mono text-foreground/80'>{server_address}</span>
              </p>
            </div>
            <SearchBar
              value={searchInput}
              onChange={setSearchInput}
              onClear={clearSearch}
              placeholder={t(
                'Search model name, provider, endpoint, or tag...'
              )}
              className='mt-5 w-full max-w-3xl'
            />
            {availableGroups.length > 0 && (
              <nav className='mt-5 border-t border-border/70 pt-4' aria-label={t('Groups')}>
                <div className='mb-2.5 flex flex-col gap-1 sm:flex-row sm:items-center sm:justify-between'>
                  <h2 className='text-foreground m-0 text-sm font-semibold'>{t('Pricing by Group')}</h2>
                  <span className='text-muted-foreground text-xs'>
                    {groupFilter === FILTER_ALL
                      ? t('Each model shows its default group; verified multipliers appear on its card.')
                      : t('Showing prices for the selected group; multipliers appear when verified.')}
                  </span>
                </div>
                <div className='flex gap-2 overflow-x-auto pb-1' role='group' aria-label={t('Groups')}>
                  <button
                    type='button'
                    aria-pressed={groupFilter === FILTER_ALL}
                    onClick={() => setGroupFilter(FILTER_ALL)}
                    className={`inline-flex min-h-9 shrink-0 items-center gap-2 rounded-lg border px-3 text-sm font-medium transition-[background-color,border-color,color,transform,box-shadow] duration-200 ease-out focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring active:scale-[0.98] ${groupFilter === FILTER_ALL ? 'border-primary bg-primary text-primary-foreground shadow-sm' : 'border-border bg-background text-foreground hover:border-primary/40 hover:bg-muted/70'}`}
                  >
                    <span>{t('All Groups')}</span>
                    <span className='text-[11px] tabular-nums opacity-75'>{models?.length ?? 0}</span>
                  </button>
                  {portalGroups
                    .filter((tier) => availableGroups.includes(tier.key))
                    .map((tier) => (
                      <button
                        key={tier.key}
                        type='button'
                        aria-pressed={groupFilter === tier.key}
                        title={groupDescriptions[tier.key] || tier.label}
                        onClick={() => setGroupFilter(tier.key)}
                        className={`inline-flex min-h-9 shrink-0 items-center gap-2 rounded-lg border px-3 text-sm font-medium transition-[background-color,border-color,color,transform,box-shadow] duration-200 ease-out focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring active:scale-[0.98] ${groupFilter === tier.key ? 'border-primary bg-primary text-primary-foreground shadow-sm' : 'border-border bg-background text-foreground hover:border-primary/40 hover:bg-muted/70'}`}
                      >
                        <span className='max-w-48 truncate'>{tier.label}</span>
                        {tier.isDefault && <span className='rounded bg-background/15 px-1.5 py-0.5 text-[10px]'>{t('Default')}</span>}
                        <span className='text-[11px] tabular-nums opacity-75'>{groupCounts.get(tier.key) ?? 0}</span>
                      </button>
                    ))}
                </div>
              </nav>
            )}
          </header>

          <div className='space-y-4'>
            <section aria-label='模型列表' className='min-w-0 space-y-4'>
              <PricingToolbar
                portalTariffs={portalTariffs}
                filteredCount={filteredModels.length}
                totalCount={models?.length}
                sortBy={sortBy}
                onSortChange={setSortBy}
                tokenUnit={tokenUnit}
                onTokenUnitChange={setTokenUnit}
                showRechargePrice={showRechargePrice}
                onRechargePriceChange={setShowRechargePrice}
                viewMode={viewMode}
                onViewModeChange={setViewMode}
                quotaTypeFilter={quotaTypeFilter}
                endpointTypeFilter={endpointTypeFilter}
                vendorFilter={vendorFilter}
                groupFilter={groupFilter}
                tagFilter={tagFilter}
                onQuotaTypeChange={setQuotaTypeFilter}
                onEndpointTypeChange={setEndpointTypeFilter}
                onVendorChange={setVendorFilter}
                onGroupChange={setGroupFilter}
                onTagChange={setTagFilter}
                vendors={vendors || []}
                groups={availableGroups}
                groupRatios={groupRatio}
                groupLabels={groupLabels}
                groupDescriptions={groupDescriptions}
                tags={availableTags}
                models={models || []}
                activeFilterCount={advancedFilterCount}
                hasActiveFilters={hasAdvancedFilters}
                onClearFilters={clearFilters}
              />

              {renderPricingContent()}
            </section>
          </div>

          {selectedModel && (
            <ModelDetailsDrawer
              open={Boolean(selectedModel)}
              onOpenChange={(open) => {
                if (!open) setSelectedModelName(null)
              }}
              model={selectedModel}
              selectedGroup={groupFilter}
              groupRatio={groupRatio || {}}
              usableGroup={usableGroup || {}}
              endpointMap={
                (endpointMap as Record<
                  string,
                  { path?: string; method?: string }
                >) || {}
              }
              autoGroups={autoGroups || []}
              priceRate={priceRate ?? 1}
              usdExchangeRate={usdExchangeRate ?? 1}
              tokenUnit={tokenUnit}
              showRechargePrice={showRechargePrice}
            />
          )}
        </PageTransition>
      </div>
    </PublicLayout>
  )
}
