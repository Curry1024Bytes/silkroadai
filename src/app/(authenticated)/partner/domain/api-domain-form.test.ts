import { describe, expect, it } from 'vitest';
import { relativeApiRecordHosts } from './api-domain-form';

describe('relativeApiRecordHosts', () => {
    it('returns relative host fields for an API subdomain under the partner zone', () => {
        expect(relativeApiRecordHosts('api.modelfree.cc', 'modelfree.cc')).toEqual({
            txt: '_llmroute-verify.api',
            cname: 'api',
        });
    });

    it('normalizes trailing dots and casing', () => {
        expect(relativeApiRecordHosts('API.MODELFREE.CC.', 'MODELFree.CC.')).toEqual({
            txt: '_llmroute-verify.api',
            cname: 'api',
        });
    });

    it('does not guess a relative host for an unrelated or nested domain', () => {
        expect(relativeApiRecordHosts('api.example.net', 'modelfree.cc')).toBeNull();
        expect(relativeApiRecordHosts('v1.api.modelfree.cc', 'modelfree.cc')).toBeNull();
    });
});
