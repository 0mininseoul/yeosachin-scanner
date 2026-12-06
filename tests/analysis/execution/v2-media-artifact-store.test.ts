import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
    MAX_FEATURE_MEDIA,
    MAX_PARTNER_SAFETY_CONTACT_MEDIA,
} from '@/lib/domain/analysis/media-policy';
import {
    ANALYSIS_V2_MEDIA_ARTIFACT_DATABASE_NAMES,
    ANALYSIS_V2_MEDIA_BUNDLE_MAX_ITEMS,
    analysisV2MediaArtifactKey,
    analysisV2MediaArtifactObjectName,
    analysisV2MediaBundleArtifactKey,
    analysisV2MediaBundleArtifactKeyV2,
    cleanupConfiguredAnalysisV2TerminalMedia,
    createAnalysisV2MediaArtifactRegistry,
    createAnalysisV2MediaArtifactStore,
    createGoogleCloudPrivateMediaObjectClient,
    deserializeAnalysisV2MediaBundle,
    getAnalysisV2MediaArtifactBucket,
    serializeAnalysisV2MediaBundle,
    type AnalysisV2MediaArtifactCleanupRef,
    type AnalysisV2MediaArtifactRef,
    type AnalysisV2MediaArtifactRegistry,
    type AnalysisV2PrivateMediaObjectClient,
    type GoogleCloudStorageAuthorizedRequester,
} from '../../../lib/services/analysis/v2-media-artifact-store';

const requestId = '11111111-1111-4111-8111-111111111111';
const claimToken = '22222222-2222-4222-8222-222222222222';
const jobKey = 'profile-ai:0';
const jpeg = Buffer.from([0xff, 0xd8, 0x10, 0x20, 0xff, 0xd9]);
const jpeg2 = Buffer.from([0xff, 0xd8, 0x30, 0x40, 0xff, 0xd9]);
const jpeg3 = Buffer.from([0xff, 0xd8, 0x50, 0x60, 0xff, 0xd9]);

function contentHash(bytes: Buffer): string {
    return createHash('sha256').update(bytes).digest('hex');
}

function reference(overrides: Partial<AnalysisV2MediaArtifactRef> = {}):
AnalysisV2MediaArtifactRef {
    const artifactKind = overrides.artifactKind ?? 'jpeg';
    const artifactKey = overrides.artifactKey ?? analysisV2MediaArtifactKey('profile:1');
    const contentSha256 = overrides.contentSha256
        ?? '8d9efcb4f465533a7c1db9175f51c25d814cc97c8a1f76b9969539e2a1833cae';
    return {
        requestId,
        artifactKey,
        artifactKind,
        contentSha256,
        contentType: overrides.contentType ?? (
            artifactKind === 'jpeg' ? 'image/jpeg' : 'application/octet-stream'
        ),
        objectName: analysisV2MediaArtifactObjectName({
            requestId,
            artifactKey,
            contentSha256,
            artifactKind,
        }),
        objectGeneration: '1234567890123456',
        byteSize: jpeg.length,
        ...overrides,
    };
}

function registry(overrides: Partial<AnalysisV2MediaArtifactRegistry> = {}):
AnalysisV2MediaArtifactRegistry {
    return {
        register: vi.fn(async input => reference({
            requestId: input.requestId,
            artifactKey: input.artifactKey,
            contentSha256: input.contentSha256,
            objectName: input.objectName,
            objectGeneration: input.objectGeneration,
            byteSize: input.byteSize,
        })),
        load: vi.fn(async () => null),
        claimCleanup: vi.fn(async () => []),
        completeCleanup: vi.fn(async () => true),
        ...overrides,
    };
}

function objects(overrides: Partial<AnalysisV2PrivateMediaObjectClient> = {}):
AnalysisV2PrivateMediaObjectClient {
    return {
        create: vi.fn(async () => ({ created: true, generation: '1234567890123456' })),
        read: vi.fn(async () => jpeg),
        delete: vi.fn(async () => undefined),
        ...overrides,
    };
}

function concurrentFirstWriteHarness(
    bundleId: string,
    options: {
        legacyMedia?: readonly { selectionId: string; normalizedJpeg: Buffer }[];
        writerCount?: number;
    } = {},
) {
    const legacyArtifactKey = analysisV2MediaBundleArtifactKey(bundleId);
    const references = new Map<string, AnalysisV2MediaArtifactRef>();
    const objectBytes = new Map<string, Buffer>();
    const objectGenerations = new Map<string, string>();
    const deletedObjectNames: string[] = [];
    const writerCount = options.writerCount ?? 2;
    const legacyBytes = options.legacyMedia
        ? serializeAnalysisV2MediaBundle(options.legacyMedia)
        : null;
    if (legacyBytes) {
        const legacyReference = reference({
            artifactKey: legacyArtifactKey,
            artifactKind: 'media_bundle',
            contentSha256: contentHash(legacyBytes),
            contentType: 'application/octet-stream',
            byteSize: legacyBytes.length,
        });
        references.set(legacyArtifactKey, legacyReference);
        objectBytes.set(legacyReference.objectName, legacyBytes);
        objectGenerations.set(legacyReference.objectName, legacyReference.objectGeneration);
    }
    let legacyLoadCount = 0;
    let releaseLegacyLoads!: () => void;
    const legacyLoadsReleased = new Promise<void>(resolve => {
        releaseLegacyLoads = resolve;
    });
    let registrationTail = Promise.resolve();

    const objectClient = objects({
        create: vi.fn(async input => {
            const existing = objectBytes.get(input.objectName);
            if (existing) {
                if (!existing.equals(input.bytes)) {
                    throw new Error('OBJECT_PRECONDITION_CONTENT_MISMATCH');
                }
                return {
                    created: false,
                    generation: objectGenerations.get(input.objectName)!,
                };
            }
            const generation = String(objectBytes.size + 1);
            objectBytes.set(input.objectName, input.bytes);
            objectGenerations.set(input.objectName, generation);
            return { created: true, generation };
        }),
        read: vi.fn(async input => objectBytes.get(input.objectName) ?? Buffer.alloc(0)),
        delete: vi.fn(async input => {
            deletedObjectNames.push(input.objectName);
            objectBytes.delete(input.objectName);
        }),
    });
    const registryClient = registry({
        load: vi.fn(async input => {
            if (input.artifactKey === legacyArtifactKey && legacyLoadCount < writerCount) {
                legacyLoadCount += 1;
                if (legacyLoadCount === writerCount) releaseLegacyLoads();
                await legacyLoadsReleased;
            }
            return references.get(input.artifactKey) ?? null;
        }),
        register: vi.fn(async input => {
            const waitFor = registrationTail;
            let release!: () => void;
            registrationTail = new Promise<void>(resolve => {
                release = resolve;
            });
            await waitFor;
            try {
                const existing = references.get(input.artifactKey);
                if (existing) {
                    if (JSON.stringify(existing) === JSON.stringify(input)) return existing;
                    throw new Error('ANALYSIS_V2_MEDIA_ARTIFACT_CONFLICT');
                }
                references.set(input.artifactKey, input);
                return input;
            } finally {
                release();
            }
        }),
    });

    return {
        store: createAnalysisV2MediaArtifactStore({
            objects: objectClient,
            registry: registryClient,
        }),
        objectClient,
        objectBytes,
        deletedObjectNames,
        references,
        registryClient,
        legacyArtifactKey,
    };
}

describe('analysis V2 media artifact identities', () => {
    it('uses PII-free deterministic hashes and object paths', () => {
        const key = analysisV2MediaArtifactKey('post:opaque:media:0');
        const name = analysisV2MediaArtifactObjectName({
            requestId: requestId.toUpperCase(),
            artifactKey: key,
            contentSha256: 'a'.repeat(64),
        });

        expect(key).toMatch(/^[a-f0-9]{64}$/);
        expect(name).toBe(`analysis-v2/${requestId}/${key}/${'a'.repeat(64)}.jpg`);
        expect(name).not.toContain('username');
        expect(() => analysisV2MediaArtifactKey(' ')).toThrow('invalid selection id');
    });

    it('derives selection-scoped v2 bundle keys from normalized ordered selection hashes', () => {
        const forward = analysisV2MediaBundleArtifactKeyV2(
            ' candidate:private ',
            ['profile:private-source', 'post:opaque:1'],
        );
        const sameNormalizedSelection = analysisV2MediaBundleArtifactKeyV2(
            'candidate:private',
            ['profile:private-source', 'post:opaque:1'],
        );
        const reversed = analysisV2MediaBundleArtifactKeyV2(
            'candidate:private',
            ['post:opaque:1', 'profile:private-source'],
        );

        expect(forward).toMatch(/^[a-f0-9]{64}$/);
        expect(forward).toBe(sameNormalizedSelection);
        expect(forward).not.toBe(reversed);
        expect(forward).not.toContain('private-source');
        expect(() => analysisV2MediaBundleArtifactKeyV2('candidate:private', [])).toThrow(
            'invalid bundle size'
        );
    });

    it('uses unambiguous framing for bundle ids containing delimiter characters', () => {
        const profileKey = analysisV2MediaArtifactKey('profile:1');
        const bundleWithEmbeddedSelectionKey = analysisV2MediaBundleArtifactKeyV2(
            `candidate\n${profileKey}`,
            ['post:1'],
        );
        const separateBundleAndSelections = analysisV2MediaBundleArtifactKeyV2(
            'candidate',
            ['profile:1', 'post:1'],
        );

        expect(bundleWithEmbeddedSelectionKey).not.toBe(separateBundleAndSelections);
    });

    it('validates private artifact bucket configuration without exposing a default', () => {
        expect(getAnalysisV2MediaArtifactBucket({})).toBeNull();
        expect(getAnalysisV2MediaArtifactBucket({
            ANALYSIS_V2_MEDIA_ARTIFACT_BUCKET: 'private-ai-artifacts-1',
        })).toBe('private-ai-artifacts-1');
        expect(() => getAnalysisV2MediaArtifactBucket({
            ANALYSIS_V2_MEDIA_ARTIFACT_BUCKET: '../public',
        })).toThrow('invalid bucket');
    });
});

describe('analysis V2 normalized media bundles', () => {
    it('round-trips an ordered set without storing raw selection ids in the bundle header', () => {
        const selectionIds = ['profile:private-source', 'post:opaque:1'];
        const bundle = serializeAnalysisV2MediaBundle([
            { selectionId: selectionIds[0], normalizedJpeg: jpeg },
            { selectionId: selectionIds[1], normalizedJpeg: jpeg2 },
        ]);
        const loaded = deserializeAnalysisV2MediaBundle(bundle, selectionIds);

        expect(loaded).toEqual([
            { selectionId: selectionIds[0], normalizedJpeg: jpeg },
            { selectionId: selectionIds[1], normalizedJpeg: jpeg2 },
        ]);
        expect(bundle.toString('utf8')).not.toContain('private-source');
        expect(analysisV2MediaBundleArtifactKey('candidate:private')).toMatch(/^[a-f0-9]{64}$/);
    });

    it('rejects tampering and selection-order drift', () => {
        const bundle = serializeAnalysisV2MediaBundle([
            { selectionId: 'profile:1', normalizedJpeg: jpeg },
            { selectionId: 'post:1', normalizedJpeg: jpeg2 },
        ]);
        const tampered = Buffer.from(bundle);
        tampered[tampered.length - 3] ^= 0xff;

        expect(() => deserializeAnalysisV2MediaBundle(tampered, ['profile:1', 'post:1']))
            .toThrow('bundle content mismatch');
        expect(() => deserializeAnalysisV2MediaBundle(bundle, ['post:1', 'profile:1']))
            .toThrow('bundle selection mismatch');
    });

    it('supports the full partner-safety contact selection and rejects one item beyond it', () => {
        const selectionIds = Array.from(
            { length: MAX_PARTNER_SAFETY_CONTACT_MEDIA },
            (_, index) => `post:${index}`
        );
        const bundle = serializeAnalysisV2MediaBundle(selectionIds.map(selectionId => ({
            selectionId,
            normalizedJpeg: jpeg,
        })));

        expect(ANALYSIS_V2_MEDIA_BUNDLE_MAX_ITEMS).toBeGreaterThanOrEqual(MAX_FEATURE_MEDIA);
        expect(ANALYSIS_V2_MEDIA_BUNDLE_MAX_ITEMS)
            .toBeGreaterThanOrEqual(MAX_PARTNER_SAFETY_CONTACT_MEDIA);
        expect(deserializeAnalysisV2MediaBundle(bundle, selectionIds)).toHaveLength(
            MAX_PARTNER_SAFETY_CONTACT_MEDIA
        );
        expect(() => serializeAnalysisV2MediaBundle(Array.from({
            length: ANALYSIS_V2_MEDIA_BUNDLE_MAX_ITEMS + 1,
        }, (_, index) => ({
            selectionId: `post:${index}`,
            normalizedJpeg: jpeg,
        })))).toThrow('invalid bundle size');
    });

    it('rejects the aggregate-byte limit before constructing an oversized bundle', () => {
        const largeJpeg = Buffer.alloc(3 * 1024 * 1024, 0x11);
        largeJpeg[0] = 0xff;
        largeJpeg[1] = 0xd8;
        largeJpeg[largeJpeg.length - 2] = 0xff;
        largeJpeg[largeJpeg.length - 1] = 0xd9;
        expect(() => serializeAnalysisV2MediaBundle(Array.from({ length: 11 }, (_, index) => ({
            selectionId: `post:${index}`,
            normalizedJpeg: largeJpeg,
        })))).toThrow('media bundle too large');
    });
});

describe('analysis V2 media artifact registry', () => {
    it('uses only RPCs and verifies the exact registered response', async () => {
        const expected = reference();
        const rpc = vi.fn(async (name: string) => ({
            data: name === ANALYSIS_V2_MEDIA_ARTIFACT_DATABASE_NAMES.registerRpc
                ? expected
                : null,
            error: null,
        }));
        const store = createAnalysisV2MediaArtifactRegistry({ rpc });

        await expect(store.register({
            ...expected,
            jobKey,
            claimToken,
        })).resolves.toEqual(expected);
        expect(rpc).toHaveBeenCalledWith(
            ANALYSIS_V2_MEDIA_ARTIFACT_DATABASE_NAMES.registerRpc,
            expect.objectContaining({
                p_request_id: requestId,
                p_job_key: jobKey,
                p_claim_token: claimToken,
                p_object_generation: expected.objectGeneration,
            })
        );
    });

    it('rejects malformed or over-broad cleanup responses', async () => {
        const store = createAnalysisV2MediaArtifactRegistry({
            rpc: vi.fn(async () => ({ data: [reference()], error: null })),
        });
        await expect(store.claimCleanup(1)).rejects.toThrow('invalid cleanup token');
        await expect(store.claimCleanup(501)).rejects.toThrow('invalid cleanup limit');
    });

    it('rejects a load response for a different artifact identity', async () => {
        const requestedKey = analysisV2MediaArtifactKey('profile:1');
        const driftedKey = analysisV2MediaArtifactKey('profile:2');
        const drifted = reference({ artifactKey: driftedKey });
        drifted.objectName = analysisV2MediaArtifactObjectName(drifted);
        const store = createAnalysisV2MediaArtifactRegistry({
            rpc: vi.fn(async () => ({ data: drifted, error: null })),
        });

        await expect(store.load({ requestId, jobKey, claimToken, artifactKey: requestedKey }))
            .rejects.toThrow('load drift');
    });
});

describe('analysis V2 media artifact orchestration', () => {
    it('persists immutable JPEG bytes before registering the exact generation', async () => {
        const objectClient = objects();
        const registryClient = registry();
        const store = createAnalysisV2MediaArtifactStore({
            objects: objectClient,
            registry: registryClient,
        });

        const result = await store.persist({
            requestId,
            jobKey,
            claimToken,
            selectionId: 'profile:1',
            normalizedJpeg: jpeg,
        });

        expect(result.contentSha256).toMatch(/^[a-f0-9]{64}$/);
        expect(objectClient.create).toHaveBeenCalledWith(expect.objectContaining({
            bytes: jpeg,
            artifactKey: result.artifactKey,
            contentSha256: result.contentSha256,
        }));
        expect(registryClient.register).toHaveBeenCalledWith(expect.objectContaining({
            requestId,
            jobKey,
            claimToken,
            objectGeneration: '1234567890123456',
        }));
    });

    it('deletes a newly-created object when a stale lease blocks registration', async () => {
        const objectClient = objects();
        const store = createAnalysisV2MediaArtifactStore({
            objects: objectClient,
            registry: registry({
                register: vi.fn(async () => {
                    throw new Error('ANALYSIS_V2_MEDIA_ARTIFACT_FENCE_MISMATCH');
                }),
            }),
        });

        await expect(store.persist({
            requestId,
            jobKey,
            claimToken,
            selectionId: 'profile:1',
            normalizedJpeg: jpeg,
        })).rejects.toThrow('FENCE_MISMATCH');
        expect(objectClient.delete).toHaveBeenCalledTimes(1);
    });

    it('reconciles an ambiguously committed registration before deleting its generation', async () => {
        let committed: AnalysisV2MediaArtifactRef | null = null;
        const objectClient = objects();
        const store = createAnalysisV2MediaArtifactStore({
            objects: objectClient,
            registry: registry({
                register: vi.fn(async input => {
                    committed = input;
                    throw new Error('network response lost');
                }),
                load: vi.fn(async () => committed),
            }),
        });

        const persisted = await store.persist({
            requestId,
            jobKey,
            claimToken,
            selectionId: 'profile:1',
            normalizedJpeg: jpeg,
        });
        expect(persisted).toEqual(committed);
        expect(objectClient.delete).not.toHaveBeenCalled();
    });

    it('leaves an ambiguous generation to lifecycle cleanup when reconciliation is unavailable', async () => {
        const objectClient = objects();
        const store = createAnalysisV2MediaArtifactStore({
            objects: objectClient,
            registry: registry({
                register: vi.fn(async () => {
                    throw new Error('network response lost');
                }),
                load: vi.fn(async () => {
                    throw new Error('registry unavailable');
                }),
            }),
        });

        await expect(store.persist({
            requestId,
            jobKey,
            claimToken,
            selectionId: 'profile:1',
            normalizedJpeg: jpeg,
        })).rejects.toThrow('network response lost');
        expect(objectClient.delete).not.toHaveBeenCalled();
    });

    it('loads by stable selection id and verifies bytes against the registry hash', async () => {
        const artifactKey = analysisV2MediaArtifactKey('profile:1');
        const validReference = reference({
            artifactKey,
            contentSha256: 'f'.repeat(64),
        });
        validReference.objectName = analysisV2MediaArtifactObjectName(validReference);
        const store = createAnalysisV2MediaArtifactStore({
            objects: objects(),
            registry: registry({ load: vi.fn(async () => validReference) }),
        });

        await expect(store.load({
            requestId,
            jobKey,
            claimToken,
            selectionId: 'profile:1',
        })).rejects.toThrow('content mismatch');
    });

    it('generation-fences bounded terminal cleanup and leaves failures retryable', async () => {
        const first = { ...reference(), cleanupToken: claimToken };
        const second: AnalysisV2MediaArtifactCleanupRef = {
            ...reference({ artifactKey: 'b'.repeat(64) }),
            objectName: analysisV2MediaArtifactObjectName({
                requestId,
                artifactKey: 'b'.repeat(64),
                contentSha256: reference().contentSha256,
            }),
            cleanupToken: '33333333-3333-4333-8333-333333333333',
        };
        const registryClient = registry({
            claimCleanup: vi.fn(async () => [first, second]),
        });
        const objectClient = objects({
            delete: vi.fn(async artifact => {
                if (artifact.objectName === second.objectName) throw new Error('temporary');
            }),
        });
        const store = createAnalysisV2MediaArtifactStore({
            objects: objectClient,
            registry: registryClient,
        });

        await expect(store.cleanupTerminal()).resolves.toEqual({
            claimed: 2,
            deleted: 1,
            failed: 1,
        });
        expect(registryClient.completeCleanup).toHaveBeenCalledTimes(1);
        expect(registryClient.completeCleanup).toHaveBeenCalledWith(first);
    });

    it.each([101, 300, 900])(
        'drains all %i terminal artifacts across bounded cleanup batches',
        async artifactCount => {
            const pending: AnalysisV2MediaArtifactCleanupRef[] = Array.from(
                { length: artifactCount },
                (_, index) => {
                    const artifactKey = index.toString(16).padStart(64, '0');
                    const base = reference({ artifactKey });
                    return {
                        ...base,
                        objectName: analysisV2MediaArtifactObjectName(base),
                        cleanupToken: claimToken,
                    };
                }
            );
            const claimCleanup = vi.fn(async (limit = 100) => pending.splice(0, limit));
            const registryClient = registry({ claimCleanup });
            const objectClient = objects();
            const store = createAnalysisV2MediaArtifactStore({
                objects: objectClient,
                registry: registryClient,
            });

            await expect(store.cleanupTerminal()).resolves.toEqual({
                claimed: artifactCount,
                deleted: artifactCount,
                failed: 0,
            });
            expect(objectClient.delete).toHaveBeenCalledTimes(artifactCount);
            expect(registryClient.completeCleanup).toHaveBeenCalledTimes(artifactCount);
            expect(claimCleanup).toHaveBeenCalledTimes(artifactCount > 500 ? 2 : 1);
        }
    );

    it('bounds the number of cleanup batches accepted by a worker invocation', async () => {
        const store = createAnalysisV2MediaArtifactStore({
            objects: objects(),
            registry: registry(),
        });

        await expect(store.cleanupTerminal({ maxBatches: 11 }))
            .rejects.toThrow('invalid cleanup batch count');
    });

    it('turns partial deletion into a recovery-visible failure signal', async () => {
        const partialStore = {
            cleanupTerminal: vi.fn(async () => ({ claimed: 2, deleted: 1, failed: 1 })),
        } as unknown as ReturnType<typeof createAnalysisV2MediaArtifactStore>;

        await expect(cleanupConfiguredAnalysisV2TerminalMedia({ store: partialStore }))
            .rejects.toThrow('ANALYSIS_V2_MEDIA_ARTIFACT_CLEANUP_INCOMPLETE');
    });

    it('stores and reloads all normalized feature media through one bundle object', async () => {
        const references = new Map<string, AnalysisV2MediaArtifactRef>();
        const bytesByObjectName = new Map<string, Buffer>();
        const objectClient = objects({
            create: vi.fn(async input => {
                bytesByObjectName.set(input.objectName, input.bytes);
                return { created: true, generation: '1234567890123456' };
            }),
            read: vi.fn(async input => bytesByObjectName.get(input.objectName) ?? Buffer.alloc(0)),
        });
        const registryClient = registry({
            register: vi.fn(async input => {
                references.set(input.artifactKey, input);
                return input;
            }),
            load: vi.fn(async input => references.get(input.artifactKey) ?? null),
        });
        const store = createAnalysisV2MediaArtifactStore({
            objects: objectClient,
            registry: registryClient,
        });

        const persisted = await store.persistBundle({
            requestId,
            jobKey,
            claimToken,
            bundleId: 'candidate:opaque',
            media: [
                { selectionId: 'profile:1', normalizedJpeg: jpeg },
                { selectionId: 'post:1', normalizedJpeg: jpeg2 },
            ],
        });
        expect(persisted).toMatchObject({
            artifactKind: 'media_bundle',
            contentType: 'application/octet-stream',
        });
        expect(persisted.artifactKey).toBe(analysisV2MediaBundleArtifactKey('candidate:opaque'));
        expect(objectClient.create).toHaveBeenCalledTimes(1);

        await expect(store.loadBundle({
            requestId,
            jobKey,
            claimToken,
            bundleId: 'candidate:opaque',
            expectedSelectionIds: ['profile:1', 'post:1'],
        })).resolves.toEqual([
            { selectionId: 'profile:1', normalizedJpeg: jpeg },
            { selectionId: 'post:1', normalizedJpeg: jpeg2 },
        ]);
    });

    it('reuses a valid immutable bundle on retry even when normalization bytes drift', async () => {
        const references = new Map<string, AnalysisV2MediaArtifactRef>();
        const bytesByObjectName = new Map<string, Buffer>();
        const objectClient = objects({
            create: vi.fn(async input => {
                bytesByObjectName.set(input.objectName, input.bytes);
                return { created: true, generation: '1234567890123456' };
            }),
            read: vi.fn(async input => bytesByObjectName.get(input.objectName) ?? Buffer.alloc(0)),
        });
        const registryClient = registry({
            register: vi.fn(async input => {
                references.set(input.artifactKey, input);
                return input;
            }),
            load: vi.fn(async input => references.get(input.artifactKey) ?? null),
        });
        const store = createAnalysisV2MediaArtifactStore({ objects: objectClient, registry: registryClient });
        const base = { requestId, jobKey, claimToken, bundleId: 'candidate:retry' };
        const first = await store.persistBundle({
            ...base,
            media: [{ selectionId: 'profile:1', normalizedJpeg: jpeg }],
        });
        const retried = await store.persistBundle({
            ...base,
            media: [{ selectionId: 'profile:1', normalizedJpeg: jpeg2 }],
        });
        expect(retried).toEqual(first);
        expect(objectClient.create).toHaveBeenCalledTimes(1);
    });

    it('reuses an exact legacy bundle for a retry with content drift', async () => {
        const bundleId = 'candidate:legacy-exact';
        const legacyMedia = [
            { selectionId: 'profile:1', normalizedJpeg: jpeg },
            { selectionId: 'post:1', normalizedJpeg: jpeg2 },
        ];
        const legacyBytes = serializeAnalysisV2MediaBundle(legacyMedia);
        const legacyArtifactKey = analysisV2MediaBundleArtifactKey(bundleId);
        const legacyReference = reference({
            artifactKey: legacyArtifactKey,
            artifactKind: 'media_bundle',
            contentSha256: contentHash(legacyBytes),
            contentType: 'application/octet-stream',
            byteSize: legacyBytes.length,
        });
        const references = new Map([[legacyArtifactKey, legacyReference]]);
        const bytesByObjectName = new Map([[legacyReference.objectName, legacyBytes]]);
        const objectClient = objects({
            create: vi.fn(),
            read: vi.fn(async input => bytesByObjectName.get(input.objectName) ?? Buffer.alloc(0)),
        });
        const registryClient = registry({
            load: vi.fn(async input => references.get(input.artifactKey) ?? null),
            register: vi.fn(async input => {
                references.set(input.artifactKey, input);
                return input;
            }),
        });
        const store = createAnalysisV2MediaArtifactStore({
            objects: objectClient,
            registry: registryClient,
        });

        await expect(store.persistBundle({
            requestId,
            jobKey,
            claimToken,
            bundleId,
            media: [
                { selectionId: 'profile:1', normalizedJpeg: jpeg2 },
                { selectionId: 'post:1', normalizedJpeg: jpeg },
            ],
        })).resolves.toEqual(legacyReference);
        await expect(store.loadBundle({
            requestId,
            jobKey,
            claimToken,
            bundleId,
            expectedSelectionIds: ['profile:1', 'post:1'],
        })).resolves.toEqual(legacyMedia);

        expect(objectClient.create).not.toHaveBeenCalled();
        expect(registryClient.register).not.toHaveBeenCalled();
        expect(references.get(legacyArtifactKey)).toEqual(legacyReference);
    });

    it('creates and then reuses a selection-scoped bundle after a legacy selection mismatch', async () => {
        const bundleId = 'candidate:legacy-mismatch';
        const legacyMedia = [
            { selectionId: 'profile:1', normalizedJpeg: jpeg },
            { selectionId: 'post:1', normalizedJpeg: jpeg2 },
        ];
        const legacyBytes = serializeAnalysisV2MediaBundle(legacyMedia);
        const legacyArtifactKey = analysisV2MediaBundleArtifactKey(bundleId);
        const legacyReference = reference({
            artifactKey: legacyArtifactKey,
            artifactKind: 'media_bundle',
            contentSha256: contentHash(legacyBytes),
            contentType: 'application/octet-stream',
            byteSize: legacyBytes.length,
        });
        const references = new Map([[legacyArtifactKey, legacyReference]]);
        const objectBytes = new Map([[legacyReference.objectName, legacyBytes]]);
        const objectClient = objects({
            create: vi.fn(async input => {
                objectBytes.set(input.objectName, input.bytes);
                return { created: true, generation: '1234567890123456' };
            }),
            read: vi.fn(async input => objectBytes.get(input.objectName) ?? Buffer.alloc(0)),
        });
        const registryClient = registry({
            load: vi.fn(async input => references.get(input.artifactKey) ?? null),
            register: vi.fn(async input => {
                references.set(input.artifactKey, input);
                return input;
            }),
        });
        const store = createAnalysisV2MediaArtifactStore({
            objects: objectClient,
            registry: registryClient,
        });

        const persisted = await store.persistBundle({
            requestId,
            jobKey,
            claimToken,
            bundleId,
            media: [
                { selectionId: 'post:1', normalizedJpeg: jpeg2 },
                { selectionId: 'profile:1', normalizedJpeg: jpeg },
            ],
        });

        expect(persisted.artifactKey).not.toBe(legacyArtifactKey);
        const selectionScopedArtifactKey = analysisV2MediaBundleArtifactKeyV2(
            bundleId,
            ['post:1', 'profile:1'],
        );
        expect(persisted.artifactKey).toBe(selectionScopedArtifactKey);
        const retried = await store.persistBundle({
            requestId,
            jobKey,
            claimToken,
            bundleId,
            media: [
                { selectionId: 'post:1', normalizedJpeg: jpeg },
                { selectionId: 'profile:1', normalizedJpeg: jpeg2 },
            ],
        });
        expect(retried).toEqual(persisted);
        await expect(store.loadBundle({
            requestId,
            jobKey,
            claimToken,
            bundleId,
            expectedSelectionIds: ['post:1', 'profile:1'],
        })).resolves.toEqual([
            { selectionId: 'post:1', normalizedJpeg: jpeg2 },
            { selectionId: 'profile:1', normalizedJpeg: jpeg },
        ]);

        expect(registryClient.register).toHaveBeenCalledOnce();
        expect(objectClient.create).toHaveBeenCalledOnce();
        expect(references.get(legacyArtifactKey)).toEqual(legacyReference);
    });

    it('does not fall back to a mismatching legacy bundle during load', async () => {
        const bundleId = 'candidate:legacy-load-mismatch';
        const legacyMedia = [
            { selectionId: 'profile:1', normalizedJpeg: jpeg },
            { selectionId: 'post:1', normalizedJpeg: jpeg2 },
        ];
        const legacyBytes = serializeAnalysisV2MediaBundle(legacyMedia);
        const legacyArtifactKey = analysisV2MediaBundleArtifactKey(bundleId);
        const legacyReference = reference({
            artifactKey: legacyArtifactKey,
            artifactKind: 'media_bundle',
            contentSha256: contentHash(legacyBytes),
            contentType: 'application/octet-stream',
            byteSize: legacyBytes.length,
        });
        const references = new Map([[legacyArtifactKey, legacyReference]]);
        const bytesByObjectName = new Map([[legacyReference.objectName, legacyBytes]]);
        const objectClient = objects({
            read: vi.fn(async input => bytesByObjectName.get(input.objectName) ?? Buffer.alloc(0)),
        });
        const registryClient = registry({
            load: vi.fn(async input => references.get(input.artifactKey) ?? null),
        });
        const store = createAnalysisV2MediaArtifactStore({
            objects: objectClient,
            registry: registryClient,
        });
        await expect(store.loadBundle({
            requestId,
            jobKey,
            claimToken,
            bundleId,
            expectedSelectionIds: ['post:1', 'profile:1'],
        })).resolves.toBeNull();
        expect(objectClient.create).not.toHaveBeenCalled();
    });

    it('creates a distinct selection-scoped bundle when a retry changes selection order', async () => {
        const references = new Map<string, AnalysisV2MediaArtifactRef>();
        const bytesByObjectName = new Map<string, Buffer>();
        const objectClient = objects({
            create: vi.fn(async input => {
                bytesByObjectName.set(input.objectName, input.bytes);
                return { created: true, generation: '1234567890123456' };
            }),
            read: vi.fn(async input => bytesByObjectName.get(input.objectName) ?? Buffer.alloc(0)),
        });
        const registryClient = registry({
            register: vi.fn(async input => {
                references.set(input.artifactKey, input);
                return input;
            }),
            load: vi.fn(async input => references.get(input.artifactKey) ?? null),
        });
        const store = createAnalysisV2MediaArtifactStore({
            objects: objectClient,
            registry: registryClient,
        });
        const base = { requestId, jobKey, claimToken, bundleId: 'candidate:selection-drift' };
        const first = await store.persistBundle({
            ...base,
            media: [
                { selectionId: 'profile:1', normalizedJpeg: jpeg },
                { selectionId: 'post:1', normalizedJpeg: jpeg2 },
            ],
        });
        const reordered = await store.persistBundle({
            ...base,
            media: [
                { selectionId: 'post:1', normalizedJpeg: jpeg2 },
                { selectionId: 'profile:1', normalizedJpeg: jpeg },
            ],
        });
        expect(reordered.artifactKey).not.toBe(first.artifactKey);
        expect(objectClient.create).toHaveBeenCalledTimes(2);
        expect(registryClient.register).toHaveBeenCalledTimes(2);
    });

    it('rebuilds only a verified expired legacy generation with the same ordered bytes', async () => {
        const references = new Map<string, AnalysisV2MediaArtifactRef>();
        const storedBytes = new Map<string, Buffer>();
        const objectsClient = objects({
            create: vi.fn(async value => {
                storedBytes.set(value.objectName, value.bytes);
                return { created: true, generation: String(storedBytes.size + 1) };
            }),
            read: vi.fn(async value => {
                const bytes = storedBytes.get(value.objectName);
                if (!bytes) throw new Error('ANALYSIS_V2_MEDIA_ARTIFACT_OBJECT_ERROR: object read failed (404).');
                return bytes;
            }),
        });
        const registryClient = registry({
            register: vi.fn(async value => {
                references.set(value.artifactKey, value);
                return value;
            }),
            load: vi.fn(async value => references.get(value.artifactKey) ?? null),
        });
        const store = createAnalysisV2MediaArtifactStore({ objects: objectsClient, registry: registryClient });
        const bundleId = 'candidate:verified-expired-legacy';
        const base = { requestId, jobKey, claimToken, bundleId };
        const media = [{ selectionId: 'profile:1', normalizedJpeg: jpeg }];
        const original = await store.persistBundle({ ...base, media });
        storedBytes.delete(original.objectName);
        const expectedError = 'ANALYSIS_V2_MEDIA_ARTIFACT_OBJECT_ERROR: object read failed (404).';
        await expect(store.persistBundle({ ...base, media: [{ ...media[0]!, normalizedJpeg: jpeg2 }] }))
            .rejects.toThrow(expectedError);
        await expect(store.persistBundle({ ...base, media, verifiedExpiredLegacyBundle: 'unregistered' }))
            .rejects.toThrow(expectedError);
        await expect(store.persistBundle({ ...base, media: [{ ...media[0]!, normalizedJpeg: jpeg2 }],
            verifiedExpiredLegacyBundle: original.artifactKey })).rejects.toThrow(expectedError);
        expect(objectsClient.create).toHaveBeenCalledTimes(1);
        const repaired = await store.persistBundle({ ...base, media, verifiedExpiredLegacyBundle: original.artifactKey });
        expect(repaired.artifactKey).not.toBe(original.artifactKey);
        expect(repaired.contentSha256).toBe(original.contentSha256);
        expect(references.get(original.artifactKey)).toEqual(original);
        await expect(store.loadBundle({ ...base, expectedSelectionIds: ['profile:1'] })).resolves.toEqual(media);
        await expect(store.persistBundle({ ...base, media, verifiedExpiredLegacyBundle: original.artifactKey }))
            .resolves.toEqual(repaired);
        expect(objectsClient.create).toHaveBeenCalledTimes(2);
    });

    it('re-registers a lifecycle-deleted legacy bundle with the same bytes when a resumed job persists it again', async () => {
        const references = new Map<string, AnalysisV2MediaArtifactRef>();
        const storedBytes = new Map<string, Buffer>();
        const objectsClient = objects({
            create: vi.fn(async value => {
                storedBytes.set(value.objectName, value.bytes);
                return { created: true, generation: String(storedBytes.size + 1) };
            }),
            read: vi.fn(async value => {
                const bytes = storedBytes.get(value.objectName);
                if (!bytes) throw new Error('ANALYSIS_V2_MEDIA_ARTIFACT_OBJECT_ERROR: object read failed (404).');
                return bytes;
            }),
        });
        const registryClient = registry({
            register: vi.fn(async value => {
                references.set(value.artifactKey, value);
                return value;
            }),
            load: vi.fn(async value => references.get(value.artifactKey) ?? null),
        });
        const store = createAnalysisV2MediaArtifactStore({ objects: objectsClient, registry: registryClient });
        const base = { requestId, jobKey, claimToken, bundleId: 'candidate:resumed-after-lifecycle' };
        const media = [
            { selectionId: 'profile:1', normalizedJpeg: jpeg },
            { selectionId: 'post:2', normalizedJpeg: jpeg2 },
        ];
        const original = await store.persistBundle({ ...base, media });
        storedBytes.delete(original.objectName);

        const restored = await store.persistBundle({ ...base, media });

        expect(restored.artifactKey).not.toBe(original.artifactKey);
        expect(restored.contentSha256).toBe(original.contentSha256);
        expect(references.get(original.artifactKey)).toEqual(original);
        await expect(store.loadBundle({ ...base, expectedSelectionIds: ['profile:1', 'post:2'] }))
            .resolves.toEqual(media);
        await expect(store.persistBundle({ ...base, media })).resolves.toEqual(restored);
        expect(objectsClient.create).toHaveBeenCalledTimes(2);
    });

    it('converges concurrent first writes with content drift on the exact winning legacy row', async () => {
        const bundleId = 'candidate:concurrent-content-drift';
        const harness = concurrentFirstWriteHarness(bundleId);
        const base = { requestId, jobKey, claimToken, bundleId };
        const firstMedia = [{ selectionId: 'profile:1', normalizedJpeg: jpeg }];
        const secondMedia = [{ selectionId: 'profile:1', normalizedJpeg: jpeg2 }];

        const results = await Promise.allSettled([
            harness.store.persistBundle({ ...base, media: firstMedia }),
            harness.store.persistBundle({ ...base, media: secondMedia }),
        ]);

        expect(results).toHaveLength(2);
        if (!results.every(result => result.status === 'fulfilled')) {
            throw new Error('Concurrent content-drift writes did not converge.');
        }
        const fulfilledResults = results as PromiseFulfilledResult<AnalysisV2MediaArtifactRef>[];
        expect(fulfilledResults[0]!.value).toEqual(fulfilledResults[1]!.value);
        expect(fulfilledResults[0]!.value.artifactKey).toBe(harness.legacyArtifactKey);
        expect(harness.references.size).toBe(1);
        expect(harness.objectBytes.size).toBe(1);
        expect(harness.deletedObjectNames).toHaveLength(1);
        expect(harness.objectClient.create).toHaveBeenCalledTimes(2);
        expect(harness.registryClient.register).toHaveBeenCalledTimes(2);
    });

    it('converges concurrent first writes with selection drift by pivoting the loser to v2', async () => {
        const bundleId = 'candidate:concurrent-selection-drift';
        const harness = concurrentFirstWriteHarness(bundleId);
        const base = { requestId, jobKey, claimToken, bundleId };
        const firstMedia = [
            { selectionId: 'profile:1', normalizedJpeg: jpeg },
            { selectionId: 'post:1', normalizedJpeg: jpeg2 },
        ];
        const secondMedia = [
            { selectionId: 'post:1', normalizedJpeg: jpeg2 },
            { selectionId: 'profile:1', normalizedJpeg: jpeg },
        ];

        const results = await Promise.allSettled([
            harness.store.persistBundle({ ...base, media: firstMedia }),
            harness.store.persistBundle({ ...base, media: secondMedia }),
        ]);

        expect(results).toHaveLength(2);
        if (!results.every(result => result.status === 'fulfilled')) {
            throw new Error('Concurrent selection-drift writes did not converge.');
        }
        const fulfilledResults = results as PromiseFulfilledResult<AnalysisV2MediaArtifactRef>[];
        const keys = fulfilledResults.map(result => result.value.artifactKey);
        const v2Key = analysisV2MediaBundleArtifactKeyV2(
            bundleId,
            secondMedia.map(item => item.selectionId),
        );
        expect(keys).toContain(harness.legacyArtifactKey);
        expect(keys).toContain(v2Key);
        expect(harness.references.get(harness.legacyArtifactKey)).toBeDefined();
        expect(harness.references.get(v2Key)).toBeDefined();
        expect(harness.references.size).toBe(2);
        expect(harness.objectBytes.size).toBe(2);
        expect(harness.deletedObjectNames).toHaveLength(1);
        expect(harness.objectClient.create).toHaveBeenCalledTimes(3);
        expect(harness.registryClient.register).toHaveBeenCalledTimes(3);
    });

    it('reconciles concurrent same-v2-key retries against one mismatching legacy winner', async () => {
        const bundleId = 'candidate:concurrent-v2-content-drift';
        const legacyMedia = [
            { selectionId: 'profile:1', normalizedJpeg: jpeg },
            { selectionId: 'post:1', normalizedJpeg: jpeg2 },
        ];
        const harness = concurrentFirstWriteHarness(bundleId, {
            legacyMedia,
            writerCount: 3,
        });
        const base = { requestId, jobKey, claimToken, bundleId };
        const retryMedia = [
            [
                { selectionId: 'post:1', normalizedJpeg: jpeg },
                { selectionId: 'profile:1', normalizedJpeg: jpeg2 },
            ],
            [
                { selectionId: 'post:1', normalizedJpeg: jpeg2 },
                { selectionId: 'profile:1', normalizedJpeg: jpeg },
            ],
            [
                { selectionId: 'post:1', normalizedJpeg: jpeg3 },
                { selectionId: 'profile:1', normalizedJpeg: jpeg },
            ],
        ];

        const results = await Promise.allSettled(
            retryMedia.map(media => harness.store.persistBundle({ ...base, media }))
        );

        expect(results).toHaveLength(3);
        if (!results.every(result => result.status === 'fulfilled')) {
            throw new Error('Concurrent v2 content-drift writes did not converge.');
        }
        const fulfilledResults = results as PromiseFulfilledResult<AnalysisV2MediaArtifactRef>[];
        const winner = fulfilledResults[0]!.value;
        const v2Key = analysisV2MediaBundleArtifactKeyV2(
            bundleId,
            ['post:1', 'profile:1'],
        );
        expect(winner.artifactKey).toBe(v2Key);
        expect(fulfilledResults.map(result => result.value)).toEqual([winner, winner, winner]);
        expect(harness.references.get(v2Key)).toEqual(winner);
        expect(harness.references.get(harness.legacyArtifactKey)).toBeDefined();
        expect(harness.references.size).toBe(2);
        expect(harness.objectBytes.size).toBe(2);
        expect(harness.objectBytes.has(winner.objectName)).toBe(true);
        expect(harness.deletedObjectNames).toHaveLength(2);
        expect(new Set(harness.deletedObjectNames).size).toBe(2);
        expect(harness.deletedObjectNames).not.toContain(winner.objectName);
        expect(harness.deletedObjectNames).not.toContain(
            harness.references.get(harness.legacyArtifactKey)!.objectName,
        );
        expect(harness.objectClient.create).toHaveBeenCalledTimes(3);
        expect(harness.registryClient.register).toHaveBeenCalledTimes(3);
    });

    it('converges identical concurrent first writes through the object precondition', async () => {
        const bundleId = 'candidate:concurrent-identical';
        const harness = concurrentFirstWriteHarness(bundleId);
        const base = { requestId, jobKey, claimToken, bundleId };
        const media = [
            { selectionId: 'profile:1', normalizedJpeg: jpeg },
            { selectionId: 'post:1', normalizedJpeg: jpeg2 },
        ];

        const results = await Promise.all([
            harness.store.persistBundle({ ...base, media }),
            harness.store.persistBundle({ ...base, media }),
        ]);

        expect(results[0]).toEqual(results[1]);
        expect(results[0]!.artifactKey).toBe(harness.legacyArtifactKey);
        expect(harness.references.size).toBe(1);
        expect(harness.objectBytes.size).toBe(1);
        expect(harness.deletedObjectNames).toHaveLength(0);
        expect(harness.objectClient.create).toHaveBeenCalledTimes(2);
        expect(harness.registryClient.register).toHaveBeenCalledTimes(2);
    });

    it('rejects an invalid retry JPEG before registry or object operations', async () => {
        const objectClient = objects({
            create: vi.fn(),
            read: vi.fn(),
        });
        const registryClient = registry({ load: vi.fn() });
        const store = createAnalysisV2MediaArtifactStore({ objects: objectClient, registry: registryClient });

        await expect(store.persistBundle({
            requestId,
            jobKey,
            claimToken,
            bundleId: 'candidate:invalid-retry',
            media: [{ selectionId: 'profile:1', normalizedJpeg: Buffer.from([0x00]) }],
        })).rejects.toThrow('ANALYSIS_V2_MEDIA_ARTIFACT_VALIDATION_ERROR');
        expect(registryClient.load).not.toHaveBeenCalled();
        expect(objectClient.create).not.toHaveBeenCalled();
        expect(objectClient.read).not.toHaveBeenCalled();
    });
});

describe('Google Cloud private media object adapter', () => {
    it('creates or verifies a fixed opaque retained bundle and reads its current generation', async () => {
        const bytes = serializeAnalysisV2MediaBundle([
            { selectionId: 'profile:opaque', normalizedJpeg: jpeg },
        ]);
        const contentSha256 = contentHash(bytes);
        const objectName = `analysis-v2-retained/${'a'.repeat(64)}/${'b'.repeat(64)}.bin`;
        const metadata = {
            name: objectName,
            generation: '1234567890123456',
            size: String(bytes.length),
            contentType: 'application/octet-stream',
        };
        let created = false;
        const request = vi.fn(async (options: { method: string; responseType?: string }) => {
            if (options.method === 'POST') {
                if (created) throw Object.assign(new Error('precondition'), { code: 412 });
                created = true;
                return { data: metadata };
            }
            if (options.responseType === 'arraybuffer') return { data: bytes };
            return { data: metadata };
        });
        const client = createGoogleCloudPrivateMediaObjectClient({
            bucketName: 'private-artifacts-1',
            requester: { request } as GoogleCloudStorageAuthorizedRequester,
        });

        await expect(client.createRetained({
            objectName,
            bytes,
            contentSha256,
            contentType: 'application/octet-stream',
        })).resolves.toEqual({ created: true, generation: metadata.generation });
        await expect(client.createRetained({
            objectName,
            bytes,
            contentSha256,
            contentType: 'application/octet-stream',
        })).resolves.toEqual({ created: false, generation: metadata.generation });
        await expect(client.readRetained({
            objectName,
            maximumBytes: 32 * 1024 * 1024,
        })).resolves.toEqual(bytes);
    });

    it('creates once with a generation precondition and reads/deletes that generation', async () => {
        const artifactKey = 'a'.repeat(64);
        const contentSha256 = contentHash(jpeg);
        const objectName = analysisV2MediaArtifactObjectName({
            requestId,
            artifactKey,
            contentSha256,
        });
        const metadata = {
            name: objectName,
            generation: '1234567890123456',
            size: String(jpeg.length),
            contentType: 'image/jpeg',
        };
        const request = vi.fn(async (options: { method: string; responseType?: string }) => {
            if (options.method === 'POST') return { data: metadata };
            if (options.method === 'GET' && options.responseType === 'arraybuffer') {
                return { data: jpeg };
            }
            return { data: null };
        });
        const client = createGoogleCloudPrivateMediaObjectClient({
            bucketName: 'private-artifacts-1',
            requester: { request } as GoogleCloudStorageAuthorizedRequester,
        });
        const created = await client.create({
            objectName,
            bytes: jpeg,
            artifactKey,
            artifactKind: 'jpeg',
            contentSha256,
            contentType: 'image/jpeg',
        });

        expect(created).toEqual({ created: true, generation: '1234567890123456' });
        expect(request).toHaveBeenCalledWith(expect.objectContaining({
            url: 'https://storage.googleapis.com/upload/storage/v1/b/private-artifacts-1/o',
            method: 'POST',
            params: expect.objectContaining({
                uploadType: 'media',
                name: objectName,
                ifGenerationMatch: '0',
            }),
            data: jpeg,
        }));

        await expect(client.read({
            objectName,
            objectGeneration: created.generation,
            byteSize: jpeg.length,
        })).resolves.toEqual(jpeg);
        await client.delete({
            objectName,
            objectGeneration: created.generation,
        });
        expect(request).toHaveBeenCalledWith(expect.objectContaining({
            method: 'DELETE',
            params: {
                generation: created.generation,
                ifGenerationMatch: created.generation,
            },
        }));
    });

    it('reuses a pre-existing generation only after verifying its exact bytes', async () => {
        const artifactKey = 'a'.repeat(64);
        const existingHash = contentHash(jpeg);
        const objectName = analysisV2MediaArtifactObjectName({
            requestId,
            artifactKey,
            contentSha256: existingHash,
        });
        const request = vi.fn(async (options: { method: string; responseType?: string }) => {
            if (options.method === 'POST') {
                throw Object.assign(new Error('precondition'), { code: 412 });
            }
            if (options.responseType === 'arraybuffer') return { data: jpeg };
            return { data: {
                name: objectName,
                generation: '1234567890123456',
                size: String(jpeg.length),
                contentType: 'image/jpeg',
            } };
        });
        const client = createGoogleCloudPrivateMediaObjectClient({
            bucketName: 'private-artifacts-1',
            requester: { request } as GoogleCloudStorageAuthorizedRequester,
        });

        await expect(client.create({
            objectName,
            bytes: jpeg,
            artifactKey,
            artifactKind: 'jpeg',
            contentSha256: existingHash,
            contentType: 'image/jpeg',
        })).resolves.toEqual({ created: false, generation: '1234567890123456' });
        expect(existingHash).toMatch(/^[a-f0-9]{64}$/);
        expect(request).toHaveBeenCalledWith(expect.objectContaining({
            method: 'GET',
            params: { alt: 'media', generation: '1234567890123456' },
            responseType: 'arraybuffer',
        }));
    });

    it('rejects byte-hash or object-path drift before making a storage request', async () => {
        const request = vi.fn();
        const client = createGoogleCloudPrivateMediaObjectClient({
            bucketName: 'private-artifacts-1',
            requester: { request } as GoogleCloudStorageAuthorizedRequester,
        });

        await expect(client.create({
            objectName: analysisV2MediaArtifactObjectName({
                requestId,
                artifactKey: 'a'.repeat(64),
                contentSha256: 'b'.repeat(64),
            }),
            bytes: jpeg,
            artifactKey: 'a'.repeat(64),
            artifactKind: 'jpeg',
            contentSha256: 'b'.repeat(64),
            contentType: 'image/jpeg',
        })).rejects.toThrow('content hash mismatch');

        const actualHash = contentHash(jpeg);
        await expect(client.create({
            objectName: analysisV2MediaArtifactObjectName({
                requestId,
                artifactKey: 'c'.repeat(64),
                contentSha256: actualHash,
            }),
            bytes: jpeg,
            artifactKey: 'a'.repeat(64),
            artifactKind: 'jpeg',
            contentSha256: actualHash,
            contentType: 'image/jpeg',
        })).rejects.toThrow('object name mismatch');
        await expect(client.delete({
            objectName: 'unrelated/object.jpg',
            objectGeneration: '1234567890123456',
        })).rejects.toThrow('object name mismatch');
        expect(request).not.toHaveBeenCalled();
    });

    it('redacts provider errors that could otherwise retain uploaded image bytes', async () => {
        const artifactKey = 'a'.repeat(64);
        const contentSha256 = contentHash(jpeg);
        const objectName = analysisV2MediaArtifactObjectName({
            requestId,
            artifactKey,
            contentSha256,
        });
        const request = vi.fn(async () => {
            throw {
                message: 'secret-provider-detail',
                response: { status: 500 },
                config: { data: jpeg },
            };
        });
        const client = createGoogleCloudPrivateMediaObjectClient({
            bucketName: 'private-artifacts-1',
            requester: { request } as GoogleCloudStorageAuthorizedRequester,
        });

        let caught: unknown;
        try {
            await client.create({
                objectName,
                bytes: jpeg,
                artifactKey,
                artifactKind: 'jpeg',
                contentSha256,
                contentType: 'image/jpeg',
            });
        } catch (error) {
            caught = error;
        }
        expect(caught).toBeInstanceOf(Error);
        if (!(caught instanceof Error)) throw new Error('Expected a sanitized provider error.');
        expect(caught.message).toBe(
            'ANALYSIS_V2_MEDIA_ARTIFACT_OBJECT_ERROR: upload failed (500).'
        );
        expect(caught).not.toHaveProperty('cause');
    });

    it('preserves an HTTP status exposed on the provider error itself', async () => {
        const artifactKey = 'a'.repeat(64);
        const contentSha256 = contentHash(jpeg);
        const objectName = analysisV2MediaArtifactObjectName({
            requestId,
            artifactKey,
            contentSha256,
        });
        const request = vi.fn(async () => {
            throw {
                message: 'permission denied',
                status: 403,
                config: { data: jpeg },
            };
        });
        const client = createGoogleCloudPrivateMediaObjectClient({
            bucketName: 'private-artifacts-1',
            requester: { request } as GoogleCloudStorageAuthorizedRequester,
        });

        await expect(client.create({
            objectName,
            bytes: jpeg,
            artifactKey,
            artifactKind: 'jpeg',
            contentSha256,
            contentType: 'image/jpeg',
        })).rejects.toThrow(
            'ANALYSIS_V2_MEDIA_ARTIFACT_OBJECT_ERROR: upload failed (403).'
        );
    });

    it('uses the HTTP response status over a conflicting API error code', async () => {
        const artifactKey = 'a'.repeat(64);
        const contentSha256 = contentHash(jpeg);
        const objectName = analysisV2MediaArtifactObjectName({
            requestId,
            artifactKey,
            contentSha256,
        });
        const request = vi.fn(async () => {
            throw {
                // API payload codes are not authoritative for the transport result.
                code: 403,
                response: { status: 503 },
                config: { data: jpeg },
            };
        });
        const client = createGoogleCloudPrivateMediaObjectClient({
            bucketName: 'private-artifacts-1',
            requester: { request } as GoogleCloudStorageAuthorizedRequester,
        });

        await expect(client.create({
            objectName,
            bytes: jpeg,
            artifactKey,
            artifactKind: 'jpeg',
            contentSha256,
            contentType: 'image/jpeg',
        })).rejects.toThrow(
            'ANALYSIS_V2_MEDIA_ARTIFACT_OBJECT_ERROR: upload failed (503).'
        );
    });
});
