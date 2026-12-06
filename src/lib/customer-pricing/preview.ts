import type { OfficialContext } from './context';
import type { NativeModelPrice, OfficialCustomerRule, OfficialPricingDraft, OfficialPricingPreview } from './types';
import {
    compileOfficialRatio,
    compileOfficialPolicyModel,
    CustomerPricingError,
    fingerprint,
    internalModelGroup,
    officialMultiplierOf,
    officialVideoCondition,
    roundPrice,
    selectOfficialRule,
} from './math';
import type { LLmRoutePricingModel } from '@/lib/newapi/llmroute-pricing';

export function rulesAfterDraft(rules: OfficialCustomerRule[], draft: OfficialPricingDraft): OfficialCustomerRule[] {
    const modelIds = draft.model_ids ?? [draft.model_id ?? null];
    const condition = draft.condition ?? '';
    const next = rules.filter(
        (r) => r.tier_key !== draft.tier_key || !modelIds.includes(r.model_id) || (r.condition ?? '') !== condition,
    );
    if (draft.official_multiplier === null) return next;
    for (const modelId of modelIds) {
        const prior = rules.find(
            (r) => r.tier_key === draft.tier_key && r.model_id === modelId && (r.condition ?? '') === condition,
        );
        next.push({
            id: prior?.id ?? (draft.model_ids ? `draft:${modelId}` : 'draft'),
            tier_key: draft.tier_key,
            model_id: modelId,
            ...(condition && { condition }),
            official_multiplier: draft.official_multiplier,
            revision: (prior?.revision ?? 0) + 1,
        });
    }
    return next;
}

export function compileCustomerPreview(context: OfficialContext, draft: OfficialPricingDraft, affectedKeys: number) {
    const tier = context.tiers.find((t) => t.key === draft.tier_key);
    if (!tier) throw new CustomerPricingError('tier_missing', '该分组不可用。', 404);
    const batchModelIds = draft.model_ids;
    const checkedModelIds = batchModelIds ? new Set(batchModelIds) : null;
    if (checkedModelIds && (!checkedModelIds.size || checkedModelIds.size !== batchModelIds?.length))
        throw new CustomerPricingError('invalid_model_selection', '请勾选至少一个型号，型号不能重复。', 400);
    const modelIds = batchModelIds ?? (draft.model_id ? [draft.model_id] : []);
    if (modelIds.some((id) => !tier.models.some((m) => m.model_id === id)))
        throw new CustomerPricingError('model_missing', '模型不属于所选分组。', 400);
    const policyMode = context.condition_pricing === true;
    const condition = draft.condition ?? '';
    if (
        condition &&
        (!policyMode ||
            modelIds.length !== 1 ||
            !officialVideoCondition(condition) ||
            !tier.models.find((model) => model.model_id === modelIds[0])?.cells.some((cell) => cell.key === condition))
    )
        throw new CustomerPricingError('invalid_condition', '请选择当前模型实际支持的计费规格。', 400);
    if (
        draft.official_multiplier !== null &&
        (!Number.isFinite(draft.official_multiplier) ||
            draft.official_multiplier <= 0 ||
            draft.official_multiplier > 100)
    )
        throw new CustomerPricingError('invalid_multiplier', '官方价倍率须大于 0 且不超过 100。', 400);
    const rules = rulesAfterDraft(context.rules, draft);
    const restoring = !rules.some((r) => r.tier_key === tier.key) && tier.legacy_multiplier === null;
    const cells: OfficialPricingPreview['cells'] = [];
    const blocked: string[] = [];
    const warnings: string[] = [];
    const models: NativeModelPrice[] = [];
    const policyModels: Record<string, LLmRoutePricingModel> | undefined = policyMode ? {} : undefined;
    if (!tier.models.length) blocked.push('该分组没有可售模型。');
    if (tier.binding_status && tier.binding_status !== 'active')
        blocked.push('该客户有未核验完成的专属定价，请先恢复发布。');
    const names = new Set<string>();
    for (const model of tier.models) {
        if (names.has(model.model_name)) blocked.push(`多个目录模型共用 ${model.model_name}，无法分别定价。`);
        names.add(model.model_name);
        const preserveCurrent = checkedModelIds !== null && !checkedModelIds.has(model.model_id);
        const rule = selectOfficialRule(rules, tier.key, model.model_id);
        const applies = rules.some(
            (entry) => entry.tier_key === tier.key && (entry.model_id === null || entry.model_id === model.model_id),
        );
        let ratio = preserveCurrent ? model.current_ratio : (tier.legacy_multiplier ?? tier.public_ratio);
        let policyModel: LLmRoutePricingModel | undefined;
        try {
            if (!model.source_channel_ids.length)
                throw new CustomerPricingError('channel_missing', '没有可用来源渠道。');
            if (policyMode) {
                if (preserveCurrent && model.current_ratio_verified === false)
                    throw new CustomerPricingError('ratio_unverified', '无法保留未勾选型号的当前价格。');
                if (applies && policyModels) {
                    policyModel = compileOfficialPolicyModel(model, rules, tier.legacy_multiplier ?? tier.public_ratio);
                    policyModels[model.model_name] = policyModel;
                }
                ratio = policyModel?.ratio ?? tier.legacy_multiplier ?? tier.public_ratio;
            } else if (preserveCurrent) {
                if (model.current_ratio_verified === false || (restoring && ratio !== tier.public_ratio))
                    throw new CustomerPricingError('ratio_unverified', '无法保留未勾选型号的当前价格。');
            } else if (rule) ratio = compileOfficialRatio(model, rule.official_multiplier);
            if (!Number.isFinite(ratio) || ratio <= 0)
                throw new CustomerPricingError('ratio_missing', '当前计费倍率无效。');
        } catch (error) {
            blocked.push(`${model.display_name}：${error instanceof Error ? error.message : '不能确定客户价。'}`);
        }
        const existing = context.registry.find((g) => g.tier_key === tier.key && g.model_id === model.model_id);
        models.push({
            model_id: model.model_id,
            model_name: model.model_name,
            group: existing?.internal_group ?? internalModelGroup(tier.key, model.model_id),
            public_ratio: tier.public_ratio,
            customer_ratio: ratio,
            source_channel_ids: model.source_channel_ids,
            replica_channel_ids: existing?.replica_channel_ids ?? [],
            ...(existing?.source_fingerprint ? { source_fingerprint: existing.source_fingerprint } : {}),
        });
        if (preserveCurrent || (condition && !modelIds.includes(model.model_id))) continue;
        for (const cell of model.cells) {
            if (condition && cell.key !== condition) continue;
            const cellRule = policyMode ? selectOfficialRule(rules, tier.key, model.model_id, cell.key) : rule;
            const scope = cellRule
                ? cellRule.model_id
                    ? 'model'
                    : 'tier'
                : tier.legacy_multiplier !== null
                  ? 'legacy'
                  : null;
            const cellRatio = policyModel?.conditions?.[cell.key] ?? ratio;
            const actual = roundPrice(cell.base_cny * cellRatio);
            cells.push({
                model_id: model.model_id,
                model_name: model.display_name,
                label: cell.label,
                ...(officialVideoCondition(cell.key) && { condition: cell.key }),
                unit: cell.unit,
                official_cny: cell.official_cny,
                cost_cny: cell.cost_cny,
                before_cny: roundPrice(
                    cell.base_cny * (model.current_condition_ratios?.[cell.key] ?? model.current_ratio),
                ),
                target_cny: cellRule ? roundPrice(cell.official_cny * cellRule.official_multiplier) : actual,
                actual_cny: actual,
                margin: cell.cost_cny === null || actual === 0 ? null : (actual - cell.cost_cny) / actual,
                rule_scope: scope,
                official_multiplier: cellRule?.official_multiplier ?? officialMultiplierOf(model.cells, cellRatio),
            });
        }
    }
    if (cells.some((c) => c.cost_cny === null)) warnings.push('部分模型未登记可靠采购成本，毛利显示为未知。');
    if (cells.some((c) => Math.abs(c.actual_cny - c.target_cny) > 1e-9))
        warnings.push('内部倍率保留 12 位小数，预览列出了实际单价。每笔请求还按 quota 粒度取整。');
    if (tier.legacy_multiplier !== null)
        warnings.push(`未命中新官方价规则的模型继续沿用原有 ${tier.legacy_multiplier} 分组倍率。`);
    warnings.push('仅同步该客户在当前分组的 Key，Key 字符串和其他分组的 Key 保持不变。');
    const preview: OfficialPricingPreview = {
        version: context.version,
        hash: fingerprint({ version: context.version, draft, models, cells, ...(policyModels && { policyModels }) }),
        draft,
        cells,
        below_cost: cells.some((c) => c.cost_cny !== null && c.actual_cny < c.cost_cny - 1e-9),
        has_increases: cells.some((c) => c.actual_cny > c.before_cny + 1e-9),
        blocked: [...new Set(blocked)],
        warnings,
        affected_keys: affectedKeys,
    };
    // A legacy multiplier is still an active customer-price contract. Removing the
    // last new-style rule must republish the native customer group so that models
    // continue using that legacy factor; only a tier with neither rule type can be
    // restored to the public group.
    return {
        preview,
        models,
        policyModels,
        rules,
        tier,
        restoring,
    };
}
