import type { TypeName } from './categorize';

export type PlazaModelTypeFilter = 'video' | 'image' | 'text' | 'audio' | 'embedding';

export const PLAZA_MODEL_TYPE_FILTERS: readonly PlazaModelTypeFilter[] = [
    'video',
    'image',
    'text',
    'audio',
    'embedding',
];

export function normalizePlazaModelTypeFilter(value: unknown): PlazaModelTypeFilter | undefined {
    return typeof value === 'string' && PLAZA_MODEL_TYPE_FILTERS.includes(value as PlazaModelTypeFilter)
        ? (value as PlazaModelTypeFilter)
        : undefined;
}

export function plazaModelTypeFilterForType(type: TypeName): PlazaModelTypeFilter {
    if (type === 'chat' || type === 'vision') return 'text';
    if (type === 'image-gen') return 'image';
    return type;
}

export function matchesPlazaModelType(type: TypeName | undefined, filter: PlazaModelTypeFilter): boolean {
    return type !== undefined && plazaModelTypeFilterForType(type) === filter;
}

export function countPlazaModelTypes(types: readonly (TypeName | undefined)[]): Map<PlazaModelTypeFilter, number> {
    const counts = new Map<PlazaModelTypeFilter, number>();
    for (const filter of PLAZA_MODEL_TYPE_FILTERS) {
        const count = types.filter((type) => matchesPlazaModelType(type, filter)).length;
        if (count > 0) counts.set(filter, count);
    }
    return counts;
}
