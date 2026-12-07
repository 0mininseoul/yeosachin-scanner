import { describe, it, expect } from 'vitest';
import {
    assertAnalysisV2FreshProvenanceConfiguration,
    getInteractionScraperConfig,
    getScraperConfig,
    DEFAULT_PROVIDERS,
    parseScraperProviderSelection,
} from '../../../../lib/services/instagram/config';

describe('getScraperConfig', () => {
    it('env가 비면 현행 기본값을 쓴다', () => {
        const c = getScraperConfig({});
        expect(c).toEqual({
            profile: 'apify',
            profilesBatch: 'apify',
            followers: 'apify',
            following: 'apify',
            fallback: true,
        });
    });

    it('env로 relationship 프로바이더와 fallback을 덮어쓴다', () => {
        const c = getScraperConfig({
            SCRAPER_FOLLOWING: 'rapidapi',
            SCRAPER_FALLBACK: 'false',
        });
        expect(c.following).toBe('rapidapi');
        expect(c.fallback).toBe(false);
    });

    it('ignores leftover profile selectors, including the retired self-hosted value', () => {
        for (const value of ['selfhosted', 'selfhosted_auth', 'garbage', '']) {
            const c = getScraperConfig({
                SCRAPER_PROFILE: value,
                SCRAPER_PROFILES_BATCH: value,
            });
            expect(c.profile).toBe('apify');
            expect(c.profilesBatch).toBe('apify');
        }
    });

    it('명시적으로 잘못된 프로바이더와 fallback 값을 거부한다', () => {
        expect(() => getScraperConfig({ SCRAPER_FOLLOWING: 'garbage' }))
            .toThrow('SCRAPING_CONFIG_ERROR');
        expect(() => getScraperConfig({ SCRAPER_FALLBACK: 'yes' }))
            .toThrow('SCRAPING_CONFIG_ERROR');
        expect(() => getScraperConfig({ SCRAPER_FOLLOWERS: '' }))
            .toThrow('SCRAPING_CONFIG_ERROR');
    });

    it('생산 기본은 모든 기능이 Apify다', () => {
        expect(DEFAULT_PROVIDERS).toEqual({
            profile: 'apify',
            profilesBatch: 'apify',
            followers: 'apify',
            following: 'apify',
        });
    });

    it('request 선택은 기능별 허용 프로바이더만 받는다', () => {
        expect(parseScraperProviderSelection({ followers: 'coderx', fallback: false })).toEqual({
            followers: 'coderx',
            fallback: false,
        });
        expect(() => parseScraperProviderSelection({ followers: 'selfhosted_auth' })).toThrow();
        expect(() => parseScraperProviderSelection({ followers: 'selfhosted' })).toThrow();
        expect(() => parseScraperProviderSelection({ profile: 'selfhosted' })).toThrow('profile');
        expect(() => parseScraperProviderSelection({ profilesBatch: 'selfhosted' }))
            .toThrow('profilesBatch');
        expect(parseScraperProviderSelection({ profile: 'apify', profilesBatch: 'apify' }))
            .toEqual({ profile: 'apify', profilesBatch: 'apify' });
        expect(() => parseScraperProviderSelection({ typo: 'flashapi' })).toThrow('typo');
    });

    it('상호작용 provider를 Apify 또는 명시적 disabled로 선택한다', () => {
        expect(parseScraperProviderSelection({
            likers: 'apify',
            comments: 'disabled',
        })).toEqual({ likers: 'apify', comments: 'disabled' });
        expect(() => parseScraperProviderSelection({ likers: 'selfhosted_auth' }))
            .toThrow('likers');
        expect(() => parseScraperProviderSelection({ likers: 'selfhosted' }))
            .toThrow('likers');
    });

    it('rejects the retired authenticated provider and ignores its old kill switch', () => {
        for (const key of [
            'SCRAPER_FOLLOWERS',
            'SCRAPER_FOLLOWING',
        ]) {
            expect(() => getScraperConfig({
                SELFHOSTED_AUTH_ENABLED: 'true',
                [key]: 'selfhosted_auth',
            })).toThrow('SCRAPING_CONFIG_ERROR');
        }
        expect(getScraperConfig({ SELFHOSTED_AUTH_ENABLED: 'yes' }))
            .toEqual(getScraperConfig({}));
    });
});

describe('getInteractionScraperConfig', () => {
    it('defaults interactions to the existing Apify path', () => {
        expect(getInteractionScraperConfig({})).toEqual({
            likers: 'apify',
            comments: 'apify',
            fallback: true,
        });
    });

    it('rejects the retired authenticated provider for either interaction source', () => {
        expect(() => getInteractionScraperConfig({
            SELFHOSTED_AUTH_ENABLED: 'true',
            SCRAPER_LIKERS: 'selfhosted_auth',
        })).toThrow('SCRAPING_CONFIG_ERROR');
        expect(() => getInteractionScraperConfig({
            SELFHOSTED_AUTH_ENABLED: 'true',
            SCRAPER_COMMENTS: 'selfhosted_auth',
        })).toThrow('SCRAPING_CONFIG_ERROR');
    });

    it('rejects disabled and malformed interaction providers in the executable env path', () => {
        expect(() => getInteractionScraperConfig({ SCRAPER_LIKERS: 'disabled' }))
            .toThrow('SCRAPING_CONFIG_ERROR');
        expect(() => getInteractionScraperConfig({ SCRAPER_COMMENTS: 'selfhosted' }))
            .toThrow('SCRAPING_CONFIG_ERROR');
    });
});

describe('assertAnalysisV2FreshProvenanceConfiguration', () => {
    const strictApify = {
        SCRAPER_FALLBACK: 'false',
        SCRAPER_PROFILE: 'apify',
        SCRAPER_PROFILES_BATCH: 'apify',
        SCRAPER_FOLLOWERS: 'apify',
        SCRAPER_FOLLOWING: 'apify',
        SCRAPER_LIKERS: 'apify',
        SCRAPER_COMMENTS: 'apify',
    } as const;

    it('allows only all-Apify collection without fallback for fresh revenue provenance', () => {
        expect(() => assertAnalysisV2FreshProvenanceConfiguration(strictApify)).not.toThrow();
        expect(() => assertAnalysisV2FreshProvenanceConfiguration({
            ...strictApify,
            SCRAPER_FOLLOWERS: 'coderx',
        })).toThrow('FRESH_PROVENANCE');
        // Profile selectors are no longer read, so a leftover retired value is harmless.
        expect(() => assertAnalysisV2FreshProvenanceConfiguration({
            ...strictApify,
            SCRAPER_PROFILE: 'selfhosted',
            SCRAPER_PROFILES_BATCH: 'selfhosted',
        })).not.toThrow();
        expect(() => assertAnalysisV2FreshProvenanceConfiguration({
            ...strictApify,
            SCRAPER_FALLBACK: 'true',
        })).toThrow('FRESH_PROVENANCE');
    });
});
