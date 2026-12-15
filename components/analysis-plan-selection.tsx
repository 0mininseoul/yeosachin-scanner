import { Gift } from 'lucide-react';
import type { ReactNode } from 'react';
import { Eyebrow } from '@/components/case-ui';
import type { PlanQuoteV1 } from '@/lib/contracts/analysis-v2';
import { isTopTierPlan, type PlanId } from '@/lib/domain/analysis/plan-catalog';
import { useEarlybirdPromotionDeadline } from '@/hooks/useEarlybirdPromotionDeadline';
import { formatEarlybirdPromotionDeadline } from '@/lib/domain/earlybird/catalog';
import { buildEarlybirdPlanPresentation, isEarlybirdPlanSelectable, isEarlybirdPlanSoldOut } from '@/lib/services/earlybird/ui-state';
import type { GiftCouponState } from '@/lib/gift-coupon';

const PLAN_NAMES: Readonly<Record<PlanId, string>> = {
    basic: 'Basic',
    standard: 'Standard',
    plus: 'Plus',
    pro: 'Pro',
};

function relationshipCapacityLabel(
    capacity: { followers: number; following: number },
    lowerBound?: { followers: number; following: number } | null
): string {
    const fmt = (value: number) => value.toLocaleString('ko-KR');
    if (capacity.followers === capacity.following) {
        const upper = capacity.followers;
        if (lowerBound && lowerBound.followers === lowerBound.following && lowerBound.followers > 0) {
            return `팔로워·팔로잉 중 하나가 ${fmt(lowerBound.followers)}명 초과이고 둘 다 ${fmt(upper)}명 이하`;
        }
        return `팔로워·팔로잉 각 ${fmt(upper)}명 이하`;
    }
    return `팔로워 ${fmt(capacity.followers)}명 · 팔로잉 ${fmt(capacity.following)}명 이하`;
}

export function AnalysisPlanSection({ children }: { children: ReactNode }) {
    return (
        <section
            id="plan-selection"
            className="mt-9 scroll-mt-20"
            aria-labelledby="plan-heading"
        >
            <Eyebrow>요금제 선택</Eyebrow>
            <h2
                id="plan-heading"
                className="mt-3 text-[22px] font-extrabold text-fg outline-none"
            >
                계정 규모에 맞는 플랜이에요
            </h2>
            <p className="mt-2 text-[13px] leading-relaxed text-fg-dim">
                전체 플랜을 비교해보고, 계정에 맞는 이용 가능한 플랜으로 진행하세요.
            </p>
            {children}
        </section>
    );
}

interface AnalysisPlanCardsProps {
    plans: readonly PlanQuoteV1[];
    requiredPlan: PlanId;
    selectedPlan: PlanId | null;
    onPlanSelection?: (planId: PlanId) => void;
    lockedPlan?: PlanId;
    showEarlybirdDeadline?: boolean;
    /**
     * The gift coupon (components/earlybird-gift.tsx): while it runs the cards say it is applied, and once it is over
     * they show the list prices. 'none' keeps the early-bird cards.
     */
    gift?: GiftCouponState;
}

export function pendingCheckoutActionLabel(planId: PlanId): string {
    return `${PLAN_NAMES[planId]} 결제 이어서 하기`;
}

/** Shown while the preflight already has an open checkout for `planId`. */
export function PendingCheckoutNotice({ planId }: { planId: PlanId }) {
    return (
        <div
            className="mt-4 border border-amber/45 bg-amber/10 px-3 py-2.5 text-[13px] leading-relaxed text-amber"
            role="status"
        >
            이미 {PLAN_NAMES[planId]} 결제창이 열려 있어요. 이 계정은 {PLAN_NAMES[planId]} 플랜으로만 이어서 결제할 수 있어요.
        </div>
    );
}

export function AnalysisPlanCards({
    plans, requiredPlan, selectedPlan, onPlanSelection, lockedPlan, showEarlybirdDeadline = false, gift = 'none',
}: AnalysisPlanCardsProps) {
    const earlybirdDeadlineMs = useEarlybirdPromotionDeadline();
    const earlybirdPromotionLabel = earlybirdDeadlineMs === null
        ? null
        : `얼리버드 선착순 할인 (~${formatEarlybirdPromotionDeadline(earlybirdDeadlineMs)})`;
    return (
        <fieldset className="mt-5 space-y-3">
            <legend className="sr-only">판독 플랜</legend>
            {plans.map((plan, index) => {
                const available = isEarlybirdPlanSelectable(
                    plan,
                    requiredPlan
                );
                const locked = lockedPlan !== undefined && plan.planId !== lockedPlan;
                const outsidePlusRange = isTopTierPlan(plan.planId) && requiredPlan !== plan.planId;
                const selected = selectedPlan === plan.planId;
                const presentation = buildEarlybirdPlanPresentation(plan.planId);
                const soldOut = isEarlybirdPlanSoldOut(plan);
                const showTimedOffer = gift === 'none' && showEarlybirdDeadline && presentation.referencePriceLabel && !soldOut;
                const listPriced = gift === 'expired' && Boolean(presentation.referencePriceLabel);
                const isStandardUpgrade = plan.planId === 'standard' && plan.selectionState === 'available_upgrade';
                const lowerBound = index > 0 && !isStandardUpgrade
                    ? plans[index - 1].relationshipCapacity
                    : null;
                return (
                    <label
                        key={plan.planId}
                        className={`block ${locked || outsidePlusRange ? 'cursor-not-allowed' : 'cursor-pointer'} border p-3.5 transition-colors ${
                            selected
                                ? 'border-blood bg-blood/[0.08]'
                                : 'border-line-2 bg-ink-2 hover:border-fg-dim'
                        }`}
                    >
                        <input
                            type="radio"
                            name="analysis-plan"
                            value={plan.planId}
                            checked={selected}
                            disabled={locked || outsidePlusRange}
                            onChange={() => onPlanSelection?.(plan.planId)}
                            className="sr-only"
                        />
                        <div className="flex items-start justify-between gap-3">
                            <div className="min-w-0">
                                <div className="flex items-center gap-2">
                                    <span className="text-[16px] font-extrabold text-fg">
                                        {PLAN_NAMES[plan.planId]}
                                    </span>
                                    {plan.selectionState === 'required' && (
                                        <span className="border border-blood/50 bg-blood/10 px-1.5 py-0.5 text-[10px] font-bold text-blood">
                                            이용 가능
                                        </span>
                                    )}
                                </div>
                                <p className="mt-1 text-[12px] text-fg-dim">
                                    {relationshipCapacityLabel(plan.relationshipCapacity, lowerBound)}
                                </p>
                            </div>
                            <span className={`mt-1 block h-[18px] w-[18px] shrink-0 rounded-full border ${
                                selected
                                    ? 'border-[5px] border-blood bg-white'
                                    : 'border-line-2'
                            }`} />
                        </div>

                        {listPriced ? (
                            <p className="num mt-2.5 text-[22px] font-black leading-none tracking-tight text-fg">
                                {presentation.referencePriceLabel}
                            </p>
                        ) : presentation.referencePriceLabel ? (
                            <div className="mt-2.5 flex flex-wrap items-baseline gap-x-2 gap-y-1">
                                <span className="num text-[18px] text-fg-mute line-through">
                                    {presentation.referencePriceLabel}
                                </span>
                                <span className="text-[15px] text-fg-mute" aria-hidden>→</span>
                                <span className="num text-[22px] font-black leading-none tracking-tight text-fg">
                                    {presentation.priceLabel}
                                </span>
                                {presentation.discountLabel && (
                                    <span className="self-center border border-blood bg-blood/10 px-2 py-[3px] text-[13px] font-extrabold leading-none text-blood">
                                        {presentation.discountLabel}
                                    </span>
                                )}
                            </div>
                        ) : (
                            <p className="num mt-2.5 text-[15px] font-bold text-fg-dim">
                                {presentation.priceLabel}
                            </p>
                        )}

                        {plan.selectionState !== 'unavailable' && soldOut ? (
                            <p className="mt-2.5 border-t border-line pt-2.5 text-[11px] font-bold text-fg-mute">
                                얼리버드 물량이 모두 소진되었어요.
                            </p>
                        ) : available && listPriced ? null : available && gift === 'active' ? (
                            <p className="mt-2.5 flex items-center gap-1.5 border-t border-line pt-2.5 text-[11px] font-extrabold text-blood">
                                <Gift size={13} aria-hidden="true" className="shrink-0" />
                                선물 쿠폰 적용 중
                            </p>
                        ) : available && typeof plan.remainingSlots === 'number' ? (
                            // No count of what is left (owner, 2026-12-13): the line keeps only the offer.
                            <p className="mt-2.5 flex items-center gap-1.5 border-t border-line pt-2.5 text-[11px] font-extrabold text-blood">
                                <span aria-hidden>🔥</span>
                                {showTimedOffer
                                    ? earlybirdPromotionLabel
                                    : '선착순 마감 임박'}
                            </p>
                        ) : available && presentation.referencePriceLabel ? (
                            <p className="mt-2.5 border-t border-line pt-2.5 text-[11px] font-bold text-amber">
                                {showTimedOffer
                                    ? earlybirdPromotionLabel
                                    : '얼리버드 선착순 한정'}
                            </p>
                        ) : !available ? (
                            <p className="mt-2.5 border-t border-line pt-2.5 text-[11px] font-medium text-fg-mute">
                                {showTimedOffer && (
                                    <span className="mb-1 block font-bold text-amber">
                                        {earlybirdPromotionLabel}
                                    </span>
                                )}
                                {plan.unavailableReason === 'below_required_plan' || outsidePlusRange
                                    ? '이 계정 규모에서는 이용 가능한 플랜이 아니에요.'
                                    : '아직 오픈 전인 플랜이에요.'}
                            </p>
                        ) : null}
                    </label>
                );
            })}
        </fieldset>
    );
}
