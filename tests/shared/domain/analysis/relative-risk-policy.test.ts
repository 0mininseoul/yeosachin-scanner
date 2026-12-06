import { describe, expect, it } from 'vitest';
import {
    assignRelativeRiskTiers,
    assignRelativeRiskTiersV25,
    assignRelativeRiskTiersV26,
    type RelativeRiskCandidate,
} from '../../../../lib/domain/analysis/relative-risk-policy';

function candidate(
    candidateId: string,
    naturalDisplayScore: number,
    naturalRiskBand: RelativeRiskCandidate['naturalRiskBand'] = 'normal',
    partnerCapApplied = false,
    naturalPublicScore = naturalDisplayScore,
    isInbound = false,
    personalRiskEligible = true
): RelativeRiskCandidate {
    return {
        candidateId,
        naturalPublicScore,
        naturalDisplayScore,
        naturalRiskBand,
        partnerCapApplied,
        isInbound,
        personalRiskEligible,
    };
}

describe('relative risk tier policy', () => {
    it.each([0, 1, 2])(
        'preserves natural scores and bands when only %i rows are eligible',
        count => {
            const input = Array.from(
                { length: count },
                (_, index) => candidate(`candidate:${index}`, 2 + index)
            );

            expect(assignRelativeRiskTiers(input)).toEqual(input.map(row => ({
                candidateId: row.candidateId,
                displayScore: row.naturalDisplayScore,
                riskBand: row.naturalRiskBand,
                relativeTierApplied: false,
            })));
        }
    );

    it('assigns one high-risk and two caution tiers to three all-normal rows', () => {
        const result = assignRelativeRiskTiers([
            candidate('candidate:a', 3.3),
            candidate('candidate:b', 2.2),
            candidate('candidate:c', 1.1),
        ]);

        expect(result.map(row => row.riskBand))
            .toEqual(['high_risk', 'caution', 'caution']);
        expect(result.map(row => row.displayScore)).toEqual([6.8, 4.2, 4.2]);
        expect(result.every(row => row.relativeTierApplied)).toBe(true);
    });

    it('restricts high-risk selection to inbound candidates when any are present', () => {
        const result = assignRelativeRiskTiers([
            candidate('candidate:no-inbound', 4.1, 'normal', false, 4.1),
            candidate('candidate:inbound', 1.1, 'normal', false, 1.1, true),
            candidate('candidate:other', 1, 'normal'),
        ]);

        expect(result.find(row => row.candidateId === 'candidate:inbound')?.riskBand)
            .toBe('high_risk');
        expect(result.find(row => row.candidateId === 'candidate:no-inbound')?.riskBand)
            .toBe('caution');
    });

    it('uses the full eligible pool for the all-zero-inbound fallback', () => {
        const result = assignRelativeRiskTiers([
            candidate('candidate:top', 4.1),
            candidate('candidate:middle', 2),
            candidate('candidate:low', 1),
        ]);

        expect(result.find(row => row.candidateId === 'candidate:top')?.riskBand)
            .toBe('high_risk');
    });

    it('caps quota assignment at three high and ten caution rows', () => {
        const result = assignRelativeRiskTiers(Array.from(
            { length: 20 },
            (_, index) => candidate(`candidate:${index}`, 9 - index * 0.1, 'high_risk')
        ));

        expect(result.filter(row => row.riskBand === 'high_risk')).toHaveLength(3);
        expect(result.filter(row => row.riskBand === 'caution')).toHaveLength(10);
        expect(result.filter(row => row.riskBand === 'normal')).toHaveLength(7);
    });

    it('keeps an official account out of personal ranking and normal in presentation', () => {
        const result = assignRelativeRiskTiers([
            candidate('candidate:official', 9, 'high_risk', false, 9, true, false),
            candidate('candidate:a', 3),
            candidate('candidate:b', 2),
            candidate('candidate:c', 1),
        ]);

        expect(result.find(row => row.candidateId === 'candidate:official')).toEqual({
            candidateId: 'candidate:official',
            displayScore: 4.1,
            riskBand: 'normal',
            relativeTierApplied: false,
        });
    });

    it('keeps the two lowest eligible rows caution when every natural row is high-risk', () => {
        const result = assignRelativeRiskTiers([
            candidate('candidate:a', 9.8, 'high_risk'),
            candidate('candidate:b', 9.1, 'high_risk'),
            candidate('candidate:c', 8.4, 'high_risk'),
        ]);

        expect(result.map(row => row.riskBand))
            .toEqual(['high_risk', 'caution', 'caution']);
        expect(result.map(row => row.displayScore)).toEqual([9.8, 6.7, 6.7]);
    });

    it('excludes strong-partner-capped rows from the three-row minimum pool', () => {
        const result = assignRelativeRiskTiers([
            candidate('candidate:partner', 3.4, 'normal', true),
            candidate('candidate:a', 3.3),
            candidate('candidate:b', 3.2),
        ]);

        expect(result.map(row => row.riskBand)).toEqual(['normal', 'normal', 'normal']);
        expect(result.every(row => row.relativeTierApplied === false)).toBe(true);
    });

    it('uses candidate ID as the deterministic tie-break without changing input order', () => {
        const result = assignRelativeRiskTiers([
            candidate('candidate:c', 2),
            candidate('candidate:b', 2),
            candidate('candidate:a', 2),
        ]);

        expect(result.map(row => row.candidateId))
            .toEqual(['candidate:c', 'candidate:b', 'candidate:a']);
        expect(result.find(row => row.candidateId === 'candidate:a')).toMatchObject({
            displayScore: 6.8,
            riskBand: 'high_risk',
        });
        expect(result.find(row => row.candidateId === 'candidate:b')?.riskBand).toBe('caution');
        expect(result.find(row => row.candidateId === 'candidate:c')?.riskBand).toBe('caution');
    });

    it('orders display-score ties by the unrounded natural public score first', () => {
        const result = assignRelativeRiskTiers([
            candidate('candidate:a', 3.3, 'normal', false, 3.26),
            candidate('candidate:z', 3.3, 'normal', false, 3.34),
            candidate('candidate:m', 2.2),
        ]);

        expect(result.find(row => row.candidateId === 'candidate:z')).toMatchObject({
            displayScore: 6.8,
            riskBand: 'high_risk',
        });
        expect(result.find(row => row.candidateId === 'candidate:a')?.riskBand).toBe('caution');
    });

    it('keeps a large weak set monotonic with at least one high and two cautions', () => {
        const result = assignRelativeRiskTiers(Array.from(
            { length: 77 },
            (_, index) => candidate(
                `candidate:${String(index).padStart(2, '0')}`,
                Math.max(1, Math.round((4 - index * 0.05) * 10) / 10)
            )
        ));
        const sorted = result.slice().sort((left, right) =>
            right.displayScore - left.displayScore
            || left.candidateId.localeCompare(right.candidateId));

        expect(result.filter(row => row.riskBand === 'high_risk')).toHaveLength(1);
        expect(result.filter(row => row.riskBand === 'caution').length).toBeGreaterThanOrEqual(2);
        expect(sorted.findIndex(row => row.riskBand === 'normal'))
            .toBeGreaterThan(sorted.findLastIndex(row => row.riskBand === 'caution'));
    });

    it('rejects duplicate IDs and invalid natural score-band pairs', () => {
        expect(() => assignRelativeRiskTiers([
            candidate('candidate:same', 3),
            candidate('candidate:same', 2),
            candidate('candidate:other', 1),
        ])).toThrow('candidate IDs must be unique');
        expect(() => assignRelativeRiskTiers([
            candidate('candidate:a', 3.4, 'high_risk'),
        ])).toThrow('natural score and band are incompatible');
    });
});

describe('relative risk tier policy v2.5', () => {
    it('assigns two high-risk and two caution tiers from four eligible candidates', () => {
        const result = assignRelativeRiskTiersV25([
            candidate('candidate:a', 4.1),
            candidate('candidate:b', 3.1),
            candidate('candidate:c', 2.1),
            candidate('candidate:d', 1.1),
        ]);

        expect(result.map(row => row.riskBand))
            .toEqual(['high_risk', 'high_risk', 'caution', 'caution']);
    });

    it('assigns three high-risk tiers only when the third high-pool score is caution-worthy', () => {
        const qualified = assignRelativeRiskTiersV25([
            candidate('candidate:a', 7.1, 'high_risk'),
            candidate('candidate:b', 6.1, 'caution'),
            candidate('candidate:c', 4.2, 'caution'),
            candidate('candidate:d', 3.1),
            candidate('candidate:e', 2.1),
        ]);
        const belowThreshold = assignRelativeRiskTiersV25([
            candidate('candidate:a', 7.1, 'high_risk'),
            candidate('candidate:b', 6.1, 'caution'),
            candidate('candidate:c', 4.1, 'normal'),
            candidate('candidate:d', 3.1),
            candidate('candidate:e', 2.1),
        ]);

        expect(qualified.filter(row => row.riskBand === 'high_risk')).toHaveLength(3);
        expect(qualified.filter(row => row.riskBand === 'caution')).toHaveLength(2);
        expect(belowThreshold.filter(row => row.riskBand === 'high_risk')).toHaveLength(2);
        expect(belowThreshold.filter(row => row.riskBand === 'caution')).toHaveLength(2);
    });

    it('preserves the inbound-only high pool and uses only feasible floors', () => {
        const result = assignRelativeRiskTiersV25([
            candidate('candidate:top-no-inbound', 9, 'high_risk', false, 9),
            candidate('candidate:only-inbound', 2, 'normal', false, 2, true),
            candidate('candidate:c', 1.8),
            candidate('candidate:d', 1.6),
            candidate('candidate:e', 1.4),
        ]);

        expect(result.filter(row => row.riskBand === 'high_risk')).toEqual([
            expect.objectContaining({ candidateId: 'candidate:only-inbound' }),
        ]);
        expect(result.filter(row => row.riskBand === 'caution')).toHaveLength(2);
    });

    it('keeps v2.4 behavior unchanged for the same four-candidate input', () => {
        const input = [
            candidate('candidate:a', 4.1),
            candidate('candidate:b', 3.1),
            candidate('candidate:c', 2.1),
            candidate('candidate:d', 1.1),
        ];

        expect(assignRelativeRiskTiers(input).filter(row => row.riskBand === 'high_risk'))
            .toHaveLength(1);
    });
});

function natural(candidateId: string, publicScore: number, isInbound = true): RelativeRiskCandidate {
    return candidate(
        candidateId,
        Math.round((publicScore + Number.EPSILON) * 10) / 10,
        publicScore < 4.2 ? 'normal' : publicScore < 6.8 ? 'caution' : 'high_risk',
        false,
        publicScore,
        isInbound
    );
}

function scores(rows: ReturnType<typeof assignRelativeRiskTiersV26>) {
    return Object.fromEntries(rows.map(row => [row.candidateId, [row.riskBand, row.displayScore]]));
}

describe('relative risk tier policy v2.6', () => {
    it('spreads promoted high-risk and caution rows by rank instead of the band floor', () => {
        const input = [6.6, 6.4, 6.2, 6.0, 5.8, 5.6, 5.4, 5.2, 5.0, 4.8, 4.6, 4.4, 4.2, 4.0]
            .map((score, index) => natural(`c${String(index).padStart(2, '0')}`, score));
        const v25 = assignRelativeRiskTiersV25(input);
        const v26 = assignRelativeRiskTiersV26(input);

        expect(v26.map(row => row.riskBand)).toEqual(v25.map(row => row.riskBand));
        expect(v25.filter(row => row.riskBand === 'high_risk').map(row => row.displayScore))
            .toEqual([6.8, 6.8, 6.8]);
        expect(v26.filter(row => row.riskBand === 'high_risk').map(row => row.displayScore))
            .toEqual([9.1, 8.2, 7.3]);
        expect(v26.filter(row => row.riskBand === 'caution').map(row => row.displayScore))
            .toEqual([6.5, 6.3, 6.0, 5.8, 5.5, 5.3, 5.0, 4.8, 4.5, 4.3]);
        expect(v26.filter(row => row.riskBand === 'normal').map(row => row.displayScore))
            .toEqual([4.0]);
    });

    it('keeps a natural score above its slot and caps at the band maximum', () => {
        const rows = scores(assignRelativeRiskTiersV26([
            natural('top', 9.64),
            natural('second', 8.0),
            natural('third', 6.9),
            natural('outbound-high', 8.5, false),
            natural('caution', 4.4),
            natural('low', 1.2),
        ]));

        expect(rows.top).toEqual(['high_risk', 9.6]);
        expect(rows.second).toEqual(['high_risk', 8.2]);
        expect(rows.third).toEqual(['high_risk', 7.3]);
        expect(rows['outbound-high']).toEqual(['caution', 6.7]);
        expect(rows.caution).toEqual(['caution', 6.3]);
    });

    it('gives equal natural scores one displayed score using competition ranks', () => {
        const rows = scores(assignRelativeRiskTiersV26([
            natural('a', 7.5),
            natural('b', 7.5),
            natural('c', 7.0),
            natural('d', 5.0),
            natural('e', 5.0),
            natural('f', 4.5),
            natural('g', 1.0),
        ]));

        expect(rows.a).toEqual(['high_risk', 9.1]);
        expect(rows.b).toEqual(['high_risk', 9.1]);
        expect(rows.c).toEqual(['high_risk', 7.3]);
        expect(rows.d).toEqual(['caution', 6.5]);
        expect(rows.e).toEqual(['caution', 6.5]);
        expect(rows.f).toEqual(['caution', 6.0]);
    });

    it('leaves official, strong-partner, and normal rows exactly as v2.5 shows them', () => {
        const input = [
            natural('a', 5.0),
            natural('b', 3.0),
            natural('c', 2.0),
            natural('d', 1.5),
            candidate('official', 9.0, 'high_risk', false, 9.0, true, false),
            candidate('partner', 3.4, 'normal', true, 3.4, true),
        ];
        const v25 = assignRelativeRiskTiersV25(input);
        const v26 = assignRelativeRiskTiersV26(input);
        for (const id of ['official', 'partner']) {
            expect(v26.find(row => row.candidateId === id))
                .toEqual(v25.find(row => row.candidateId === id));
        }
        expect(v26.filter(row => row.riskBand === 'normal'))
            .toEqual(v25.filter(row => row.riskBand === 'normal'));
    });

    it('keeps display order monotonic with the natural score inside each band', () => {
        const input = Array.from({ length: 40 }, (_, index) => natural(
            `r${String(index).padStart(2, '0')}`,
            1 + ((index * 37) % 90) / 10,
            index % 3 !== 0
        ));
        const rows = assignRelativeRiskTiersV26(input);
        const byId = new Map(input.map(row => [row.candidateId, row]));
        for (const band of ['high_risk', 'caution'] as const) {
            const banded = rows.filter(row => row.riskBand === band)
                .sort((left, right) => byId.get(right.candidateId)!.naturalPublicScore
                    - byId.get(left.candidateId)!.naturalPublicScore);
            for (let index = 1; index < banded.length; index += 1) {
                expect(banded[index]!.displayScore).toBeLessThanOrEqual(banded[index - 1]!.displayScore);
            }
        }
    });
});
