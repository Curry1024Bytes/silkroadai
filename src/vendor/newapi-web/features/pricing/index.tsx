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
import { useCallback, useMemo, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { Globe2, Info } from 'lucide-react'
import { billingLabel, multiplierLabel, tariffLabel } from '@/lib/models/tariff-display'
import type { ChannelGroupBillingUnit } from '@/lib/channel-group-billing-unit'
import type { BrowserTier } from '@/lib/models/catalog-browser-types'
import { formatTieredPrice } from '@/lib/models/tiered-pricing-details'

import { PublicLayout } from '@newapi/components/layout'
import { PageTransition } from '@newapi/components/page-transition'
import { getLobeIcon } from '@newapi/lib/lobe-icon'

import {
  LoadingSkeleton,
  EmptyState,
  SearchBar,
  PricingTable,
  PricingToolbar,
  ModelCardGrid,
  ModelDetailsDrawer,
} from './components'
import { EXCLUDED_GROUPS, FILTER_ALL, VIEW_MODES } from './constants'
import { useFilters } from './hooks/use-filters'
import { usePricingData } from './hooks/use-pricing-data'
import type { PricingData } from './types'
import { usePlazaRuntime } from '@newapi/lib/plaza-runtime'

const BILLING_UNIT_FILTERS: ChannelGroupBillingUnit[] = ['token', 'call', 'second']

function CatalogFilterChip({
  label,
  selected,
  onClick,
  count,
  icon,
  suffix,
  title,
}: {
  label: string
  selected: boolean
  onClick: () => void
  count?: number
  icon?: ReactNode
  suffix?: ReactNode
  title?: string
}) {
  return (
    <button
      type='button'
      aria-pressed={selected}
      onClick={onClick}
      title={title || label}
      className={`inline-flex min-h-11 min-w-0 max-w-full items-center gap-2 rounded-lg border px-3 py-1.5 text-[13px] font-medium tabular-nums transition-[background-color,border-color,color,scale,box-shadow] duration-150 ease-out focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring motion-safe:active:scale-[0.98] motion-reduce:transition-none sm:min-h-9 ${selected ? 'border-foreground bg-foreground text-background shadow-sm' : 'border-border bg-background text-foreground hover:border-primary/40 hover:bg-muted/70'}`}
    >
      {icon && <span aria-hidden='true' className='inline-flex size-4 shrink-0 items-center justify-center'>{icon}</span>}
      <span className='min-w-0 text-left leading-snug [overflow-wrap:anywhere]'>{label}</span>
      {suffix}
      {count != null && <span className='text-[11px] tabular-nums opacity-75 max-[360px]:sr-only'>{count}</span>}
    </button>
  )
}

function GroupTariffBadges({ tier, selected }: { tier: BrowserTier; selected: boolean }) {
  const ratio = multiplierLabel(tier)
  if (!ratio) return null
  return (
    <span className='inline-flex min-w-0 flex-wrap items-center justify-end gap-1 text-xs'>
      {ratio && (
        <span className={`rounded px-1.5 py-0.5 tabular-nums [overflow-wrap:anywhere] ${selected ? 'bg-background/15' : 'bg-accent text-secondary-foreground'}`}>
          {ratio}
        </span>
      )}
    </span>
  )
}

function FilterRow({
  label,
  children,
  mobileGrid = false,
}: {
  label: string
  children: ReactNode
  mobileGrid?: boolean
}) {
  return (
    <div role='group' aria-label={label} className='grid min-w-0 gap-1.5 sm:grid-cols-[5rem_minmax(0,1fr)] sm:gap-3'>
      <span className='text-muted-foreground text-xs font-semibold sm:pt-2.5'>{label}</span>
      <div className={`min-w-0 flex-wrap gap-2 ${mobileGrid ? 'grid grid-cols-2 sm:flex max-sm:[&>button]:justify-center max-sm:[&>button]:gap-1 max-sm:[&>button]:px-1.5 max-sm:[&>button]:text-xs' : 'flex'}`}>
        {children}
      </div>
    </div>
  )
}

export function Pricing({ initialData, embedded = false }: { initialData?: PricingData; embedded?: boolean }) {
  const { server_address, system_name } = usePlazaRuntime((s) => s.config)
  const { t, i18n } = useTranslation()
  const [selectedModelName, setSelectedModelName] = useState<string | null>(
    null
  )

  const {
    models,
    vendors,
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
    multiplierFilter,
    billingUnitFilter,
    availableBillingUnitCounts,
    quotaTypeFilter,
    endpointTypeFilter,
    tagFilter,
    modelTypeFilter,
    availableModelTypeCounts,
    availableModelTypeTotal,
    tokenUnit,
    viewMode,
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
    hasActiveFilters,
    activeFilterCount,
    vendorCounts,
    visibleGroups,
    selectedTier,
    multipliers,
    availableTags,
    clearFilters,
    clearSearch,
  } = useFilters(models, portalGroups)

  const showRechargePrice = false
  const groupLabels = Object.fromEntries(Object.entries(usableGroup).map(([key, value]) => [key, value.desc]))
  const portalGroupRatios = Object.fromEntries(
    visibleGroups.flatMap((tier) => tier.multiplier == null ? [] : [[tier.key, tier.multiplier]])
  )
  const groupDescriptions = Object.fromEntries(portalGroups.map((tier) => [tier.key, tier.description]))

  const handleModelClick = useCallback((modelName: string) => {
    setSelectedModelName(modelName)
  }, [])

  const selectedModel = useMemo(
    () =>
      selectedModelName
        ? filteredModels.find(
            (model) => model.model_name === selectedModelName
          ) || null
        : null,
    [filteredModels, selectedModelName]
  )

  const availableGroups = useMemo(
    () =>
      Object.keys(usableGroup || {}).filter(
        (g) => portalTariffs || !EXCLUDED_GROUPS.includes(g)
      ),
    [usableGroup, portalTariffs]
  )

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
            <div className='flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between'>
              <div className='min-w-0'>
                <p className='text-muted-foreground m-0 text-[11px] font-semibold tracking-[0.14em] uppercase'>
                  {system_name} · Catalog
                </p>
                <h1 className='m-0 mt-1 text-[clamp(1.65rem,3vw,2.1rem)] leading-tight font-bold tracking-tight'>
                  {t('Model Square')}
                </h1>
                <p className='text-muted-foreground m-0 mt-1.5 text-xs leading-5'>
                  {t('Prices in CNY')} <span className='mx-1 text-border'>·</span>
                  <span className='font-mono [overflow-wrap:anywhere]'>{server_address}</span>
                </p>
              </div>
              <SearchBar
                value={searchInput}
                onChange={setSearchInput}
                onClear={clearSearch}
                placeholder={t('Search model name, provider, endpoint, or tag...')}
                className='w-full lg:max-w-md'
              />
            </div>
            {vendors.length > 0 && (
              <nav className='mt-4 space-y-3 border-t border-border/70 pt-4' aria-label={t('Filter')}>
                <FilterRow label={t('Vendor')} mobileGrid>
                  <CatalogFilterChip
                    label={t('All Vendors')}
                    selected={vendorFilter === FILTER_ALL}
                    onClick={() => setVendorFilter(FILTER_ALL)}
                    count={models.length}
                    icon={<Globe2 className='size-4' />}
                  />
                  {vendors.filter((vendor) => vendorCounts.has(vendor.name)).map((vendor) => (
                    <CatalogFilterChip
                      key={vendor.id}
                      label={vendor.name}
                      selected={vendorFilter === vendor.name}
                      onClick={() => setVendorFilter(vendor.name)}
                      count={vendorCounts.get(vendor.name)}
                      icon={getLobeIcon(vendor.icon || vendor.name, 16)}
                    />
                  ))}
                </FilterRow>
                <FilterRow label={t('Tags')} mobileGrid>
                  <CatalogFilterChip
                    label={t('All Models')}
                    selected={modelTypeFilter === FILTER_ALL}
                    onClick={() => setModelTypeFilter(FILTER_ALL)}
                    count={availableModelTypeTotal}
                  />
                  {([
                    ['video', t('Video')],
                    ['image', t('Image')],
                    ['text', t('Text')],
                    ['audio', t('Audio')],
                    ['embedding', t('Embeddings')],
                  ] as const).filter(([type]) =>
                    (availableModelTypeCounts.get(type) ?? 0) > 0 || modelTypeFilter === type
                  ).map(([type, label]) => (
                    <CatalogFilterChip
                      key={type}
                      label={label}
                      selected={modelTypeFilter === type}
                      onClick={() => setModelTypeFilter(type)}
                      count={availableModelTypeCounts.get(type) ?? 0}
                    />
                  ))}
                </FilterRow>
                {portalTariffs && (availableBillingUnitCounts.size > 0 || billingUnitFilter !== FILTER_ALL) && (
                  <FilterRow label={t('Billing Method')}>
                    <CatalogFilterChip
                      label={t('All Billing Methods')}
                      selected={billingUnitFilter === FILTER_ALL}
                      onClick={() => setBillingUnitFilter(FILTER_ALL)}
                    />
                    {BILLING_UNIT_FILTERS.filter((unit) =>
                      (availableBillingUnitCounts.get(unit) ?? 0) > 0 || billingUnitFilter === unit
                    ).map((unit) => (
                      <CatalogFilterChip
                        key={unit}
                        label={billingLabel([unit], i18n.language === 'en')}
                        selected={billingUnitFilter === unit}
                        onClick={() => setBillingUnitFilter(unit)}
                        count={availableBillingUnitCounts.get(unit) ?? 0}
                      />
                    ))}
                  </FilterRow>
                )}
                {vendorFilter === FILTER_ALL ? (
                  <p className='text-muted-foreground m-0 text-xs leading-5 sm:pl-[5.75rem]'>
                    {t('Choose a vendor to see its groups.')}
                  </p>
                ) : visibleGroups.length > 0 && (
                  <div key={vendorFilter} className='space-y-3 motion-safe:animate-[plaza-card-enter_180ms_ease-out]'>
                    <FilterRow label={t('Groups')}>
                      <CatalogFilterChip
                        label={t('All Groups')}
                        selected={groupFilter === FILTER_ALL}
                        onClick={() => setGroupFilter(FILTER_ALL)}
                      />
                      {visibleGroups.map((tier) => (
                        <CatalogFilterChip
                          key={tier.key}
                          label={tier.label}
                          title={[tier.label, tariffLabel(tier), tier.description].filter(Boolean).join(' · ')}
                          selected={groupFilter === tier.key}
                          onClick={() => setGroupFilter(tier.key)}
                          suffix={
                            <>
                              {tier.isDefault && <span className='shrink-0 text-[11px] opacity-80'>{t('Default')}</span>}
                              <GroupTariffBadges tier={tier} selected={groupFilter === tier.key} />
                            </>
                          }
                        />
                      ))}
                    </FilterRow>
                    {multipliers.length > 0 && (
                      <FilterRow label={t('Multipliers')}>
                        <CatalogFilterChip
                          label={t('All Multipliers')}
                          selected={multiplierFilter === FILTER_ALL}
                          onClick={() => setMultiplierFilter(FILTER_ALL)}
                        />
                        {multipliers.map((ratio) => (
                          <CatalogFilterChip
                            key={ratio}
                            label={`×${formatTieredPrice(ratio)}`}
                            selected={multiplierFilter === String(ratio)}
                            onClick={() => setMultiplierFilter(String(ratio))}
                          />
                        ))}
                      </FilterRow>
                    )}
                    {selectedTier?.description && (
                      <div
                        key={selectedTier.key}
                        role='status'
                        className='grid grid-cols-[auto_minmax(0,1fr)] items-start gap-x-2 gap-y-1 rounded-lg bg-muted/60 px-3 py-2.5 text-[13px] leading-5 motion-safe:animate-[plaza-card-enter_180ms_ease-out] sm:ml-[5.75rem] sm:grid-cols-[auto_auto_minmax(0,1fr)]'
                      >
                        <Info aria-hidden className='text-primary mt-0.5 size-4 shrink-0' />
                        <span className='font-semibold'>{t('Group description')}</span>
                        <p className='col-span-full m-0 whitespace-pre-line [overflow-wrap:anywhere] sm:col-span-1'>
                          {selectedTier.description}
                        </p>
                      </div>
                    )}
                  </div>
                )}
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
                groupRatios={portalGroupRatios}
                groupLabels={groupLabels}
                groupDescriptions={groupDescriptions}
                tags={availableTags}
                models={models || []}
                activeFilterCount={activeFilterCount}
                hasActiveFilters={hasActiveFilters}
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
              groupRatio={portalGroupRatios}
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
