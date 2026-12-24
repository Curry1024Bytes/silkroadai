import { describe, expect, it } from 'vitest';
import {
    countChannelGroupsByModelType,
    filterChannelGroups,
    type SearchableChannelGroup,
} from '../channel-group-filter';

const groups: SearchableChannelGroup[] = [
    {
        key: 'sd-special',
        display_name: 'SD 特惠',
        newapi_group: 'sd-special-v2',
        description: '视频生成',
        newapi_channel_ids: [21, 22],
        enabled: true,
        billing_unit: 'second',
        model_type_counts: { video: 2, text: 1 },
    },
    {
        key: 'claude-kiro-tier',
        display_name: 'Claude Kiro 正价',
        newapi_group: 'claude-kiro',
        description: null,
        newapi_channel_ids: [28],
        enabled: false,
        billing_unit: 'token',
        model_type_counts: { text: 3, audio: 1 },
    },
    {
        key: 'image-call',
        display_name: '图像模型',
        newapi_group: 'image-call',
        description: null,
        newapi_channel_ids: [32],
        enabled: true,
        billing_unit: 'call',
        model_type_counts: { image: 2 },
    },
];

describe('filterChannelGroups', () => {
    it('searches group names, upstream names, keys, descriptions, and channel IDs', () => {
        expect(filterChannelGroups(groups, 'SD 特惠', 'all').map((group) => group.key)).toEqual(['sd-special']);
        expect(filterChannelGroups(groups, 'claude-kiro', 'all').map((group) => group.key)).toEqual([
            'claude-kiro-tier',
        ]);
        expect(filterChannelGroups(groups, '视频生成', 'all').map((group) => group.key)).toEqual(['sd-special']);
        expect(filterChannelGroups(groups, '28', 'all').map((group) => group.key)).toEqual(['claude-kiro-tier']);
    });

    it('applies multiple search terms and enabled state together', () => {
        expect(filterChannelGroups(groups, 'SD 21', 'enabled').map((group) => group.key)).toEqual(['sd-special']);
        expect(filterChannelGroups(groups, 'claude', 'enabled')).toEqual([]);
        expect(filterChannelGroups(groups, '', 'disabled').map((group) => group.key)).toEqual(['claude-kiro-tier']);
    });

    it('filters billing methods and groups call/image billing together', () => {
        expect(filterChannelGroups(groups, '', 'all', 'token').map((group) => group.key)).toEqual(['claude-kiro-tier']);
        expect(filterChannelGroups(groups, '', 'all', 'request').map((group) => group.key)).toEqual(['image-call']);
        expect(filterChannelGroups(groups, '', 'enabled', 'second').map((group) => group.key)).toEqual(['sd-special']);
    });

    it('returns every group when no filters are selected', () => {
        expect(filterChannelGroups(groups, '  ', 'all')).toEqual(groups);
    });

    it('filters groups by contained model type and combines it with other filters', () => {
        expect(filterChannelGroups(groups, '', 'all', 'all', 'text').map((group) => group.key)).toEqual([
            'sd-special',
            'claude-kiro-tier',
        ]);
        expect(filterChannelGroups(groups, 'SD', 'enabled', 'second', 'video').map((group) => group.key)).toEqual([
            'sd-special',
        ]);
        expect(filterChannelGroups(groups, '', 'all', 'all', 'audio').map((group) => group.key)).toEqual([
            'claude-kiro-tier',
        ]);
    });

    it('counts groups containing each type after non-type filters', () => {
        expect(countChannelGroupsByModelType(filterChannelGroups(groups, '', 'enabled'))).toEqual({
            video: 1,
            text: 1,
            image: 1,
        });
    });
});
