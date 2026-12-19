import 'server-only';
import {
    ANALYSIS_PLAN_CATALOG,
    OFFERED_PLAN_IDS,
} from '@/lib/domain/analysis/plan-catalog';
import {
    FEATURED_RISK_LIMITS,
    PRE_SCORE_MAX,
    RAW_SCORE_MAX,
    RISK_COMPONENT_WEIGHTS,
    RISK_DISPLAY_THRESHOLDS,
    RISK_POLICY_VERSION,
    STRONG_PARTNER_PUBLIC_SCORE_CAP,
    VERIFICATION_SHORTLIST_LIMIT,
    WEAK_PARTNER_RAW_ADJUSTMENT,
} from '@/lib/domain/analysis/risk-policy';
import {
    RISK_POLICY_V26_CAUTION_SLOTS,
    RISK_POLICY_V26_HIGH_RISK_SLOTS,
} from '@/lib/domain/analysis/relative-risk-policy';
import {
    ANALYSIS_V2_FEATURED_HIGH_RISK_LIMIT,
    ANALYSIS_V2_PRIVATE_NAME_BATCH_LIMIT,
    ANALYSIS_V2_PROFILE_BATCH_LIMIT,
    ANALYSIS_V2_TARGET_INTERACTOR_LIMIT,
} from '@/lib/services/analysis/v2-dag-planner';
import {
    ANALYSIS_V2_FINALIZER_MAX_ATTEMPTS,
    ANALYSIS_V2_JOB_MAX_ATTEMPTS,
    ANALYSIS_V2_UNCLASSIFIED_RETRY_LIMIT,
    type AnalysisV2StageId,
} from '@/lib/services/analysis/v2-worker';
import {
    PAID_BASIC_STARTED_RESOLVER_WAIT_MS,
    PAID_GENDER_RULE_V2_MAXIMUM_UNRESOLVED_PERCENT,
    PAID_MAXIMUM_UNRESOLVED_GENDER_PERCENT,
} from '@/lib/services/analysis/v2-ai-scoring-executors';
import { APIFY_FREE_CREDENTIAL_SLOTS } from '@/lib/services/instagram/providers/types';
import { RESULT_IMAGE_RETENTION_MS } from '@/lib/services/media/result-image-capture';
import { BLITE_PRODUCTION_SOURCE_CUTOFF_MS } from '@/lib/services/precheckout/blite-deadline';
import { FREE_PREFLIGHT_DAILY_LIMIT } from '@/lib/domain/analysis/free-preflight-limit';

/**
 * Operator-console map of the analysis pipeline, from the target-account input
 * to the published result.
 *
 * Keep this in sync with the pipeline (AGENTS.md "분석 파이프라인 맵"):
 * - Worker stages are keyed by `AnalysisV2StageId`, so adding, renaming or
 *   removing a DAG stage fails the typecheck until this map is updated.
 * - Numbers come from the code's own constants, so policy changes show up here
 *   without edits; prose that describes behaviour still needs a manual check.
 * - `tests/operations/pipeline-map.test.ts` checks that every code path exists
 *   and that the graph stays connected.
 */

export type PipelineNodeKind = 'infra' | 'collect' | 'ai' | 'join';
export type PipelineBandId = 'before_payment' | 'payment' | 'worker' | 'result';
export type PipelineEdgeRoute = 'auto' | 'elbow-h' | 'elbow-v' | 'bus';

export type PipelineNumber = Readonly<{ label: string; value: string }>;

export type PipelineNode = Readonly<{
    id: string;
    band: PipelineBandId;
    col: number;
    row: number;
    kind: PipelineNodeKind;
    title: string;
    subtitle: string;
    workerStage: AnalysisV2StageId | null;
    /** Runs once per batch (drawn as a stack). */
    batched: boolean;
    /** Turned on or off by configuration (drawn dashed). */
    optional: boolean;
    does: readonly string[];
    services: string;
    numbers: readonly PipelineNumber[];
    failure: string;
    code: readonly string[];
}>;

export type PipelineEdge = Readonly<{
    from: string;
    to: string;
    route: PipelineEdgeRoute;
    dashed: boolean;
    label: string;
}>;

export type PipelineBand = Readonly<{ id: PipelineBandId; title: string; rows: number }>;
export type PipelineNote = Readonly<{ band: PipelineBandId; col: number; row: number; text: string }>;

export type PipelineMap = Readonly<{
    riskPolicyVersion: string;
    workerStageCount: number;
    deployedCommit: string | null;
    bands: readonly PipelineBand[];
    nodes: readonly PipelineNode[];
    edges: readonly PipelineEdge[];
    notes: readonly PipelineNote[];
}>;

type NodeSpec = Omit<PipelineNode, 'id' | 'band' | 'workerStage' | 'batched' | 'optional'>
    & Partial<Pick<PipelineNode, 'batched' | 'optional'>>;

const n = (value: number) => value.toLocaleString('ko-KR');
const points = (value: number) => `${n(value)}점`;
const people = (value: number) => `${n(value)}명`;
const W = RISK_COMPONENT_WEIGHTS;
const PLANS = ANALYSIS_PLAN_CATALOG;

const BEFORE_PAYMENT: Record<string, NodeSpec> = {
    input: {
        col: 0, row: 0, kind: 'infra', title: '대상 계정 입력', subtitle: '/analyze · 리드 기록',
        does: [
            '분석할 인스타그램 아이디를 받습니다. 로그인 없이도 입력할 수 있습니다.',
            '입력 1회를 리드 1행으로 남기고 유입 경로를 함께 기록합니다.',
        ],
        services: '없음 (Vercel)',
        numbers: [{ label: '기록 테이블', value: 'landing_leads' }],
        failure: '형식이 틀리면 화면에서 바로 막습니다.',
        code: ['app/analyze/page.tsx', 'lib/services/landing/landing-lead-journey.ts'],
    },
    preflight: {
        col: 1, row: 0, kind: 'collect', title: 'Preflight 사전 점검', subtitle: '대상 프로필 · 필요 플랜',
        does: [
            '무료 사전 점검은 한국시간 자정마다 횟수를 초기화합니다. 같은 브라우저에서 로그인하면 비로그인 접수도 합산합니다. 기존 요청을 다시 보거나 재전송할 때는 차감하지 않습니다.',
            '익명 접수에는 서비스 공용 일일 예산과 기기·대상별 10분 한도도 적용합니다.',
            '일반 익명 사전 점검은 유효한 프로필 캐시를 재사용합니다. 새로 수집할 때는 잔액·동시 실행·분당 호출 한도에 여유가 있는 Apify 무료 계정 중 가장 오래 쉬었던 계정을 선택합니다. 조회를 받을 무료 계정이 하나도 없으면 일반 사전 점검은 유료 Secondary 계정으로 조회합니다(워커 설정 PREFLIGHT_PAID_FALLBACK_SLOT=secondary일 때만, 자체 동시 실행 4·분당 30 한도). 베타 사전 점검은 잡아 둔 무료 계정을 그대로 씁니다.',
            '비공개·없는 계정·형식 오류를 판정하고 팔로워·팔로잉 수로 필요한 플랜을 계산합니다. 일반 사전 점검은 대상과 필수 프로필 정보가 확인되면 게시물 총수나 미리보기 게시물 일부가 빠져도 플랜을 안내합니다. 게시물 총수가 없는 응답은 캐시에서 제외하고, B-lite용 게시물은 개별 검증합니다. 일부 게시물이 잘못된 경우 검증된 게시물은 계속 사용하고, 사용할 게시물이 없으면 확인된 공개 프로필 정보를 표시합니다. B-lite 미리보기를 만들지 않을 때는 수집한 게시물 총수를 함께 기록합니다.',
            '승인된 Dev Standard 재생은 봉인된 대상 프로필과 사전 판독 결과를 사용합니다.',
            '별도 정산 작업이 주기적으로 Apify 사용액을 확인해 실제 사용액을 기록하고 보류 비용을 정리합니다.',
        ],
        services: 'Apify 무료 계정 풀 · 소진 시 유료 Secondary',
        numbers: [
            { label: 'API', value: 'POST /api/analysis/preflight' },
            { label: '무료 사전 점검 일일 한도', value: `${n(FREE_PREFLIGHT_DAILY_LIMIT)}건` },
            { label: '수집 계정', value: `${n(APIFY_FREE_CREDENTIAL_SLOTS.length)}개` },
        ],
        failure: '외부 호출 전 대기 시간이 부족하면 신규 예약을 취소하고 다시 시도합니다. 운영 사전점검 큐의 최소 재시도 간격은 8초입니다. Cloud Tasks가 프로젝트 결제 비활성화로 일반 운영 접수를 거절하면 작업 예약과 결과 조회를 유지합니다. 복구 경로는 유효한 예약을 다시 큐에 넣습니다. 원본이 이미 정리된 일반 v2 사전 점검 작업은 워커가 재시도 없이 종료합니다. 수집 대기 자체는 실패 원장에 기록하지 않습니다. 수집기가 대상에 대해 no_items만 반환하면 추가 호출 없이 공급자 실패로 기록합니다. 기다리던 Apify 실행이 시간 초과·실패·중단으로 끝나면 사전 점검당 실행이 하나뿐이므로 재시도 없이 멈추고, 공급자 일시 오류로 기록합니다. 차단된 요청은 사유를 콘솔에 표시합니다.',
        code: ['app/api/analysis/preflight/route.ts', 'app/api/analysis/preflight/recover/route.ts', 'app/api/analysis/preflight/retention/route.ts', 'lib/services/analysis/preflight.ts', 'lib/services/analysis/preflight-provider-run.ts', 'lib/services/analysis/preflight-failure-ledger.ts'],
    },
    plan: {
        col: 2, row: 0, kind: 'infra', title: '제외 계정 · 플랜', subtitle: '여자친구 제외 · 플랜 카드',
        does: [
            '여자친구 계정을 입력하거나 건너뜁니다. 이 계정은 이후 모든 단계에서 빠집니다.',
            '플랜 카드를 보여주고, 수용 상한을 넘는 플랜은 선택할 수 없게 막습니다.',
        ],
        services: '없음',
        numbers: OFFERED_PLAN_IDS.map(id => ({
            label: `${id} 수용 상한 · 상세 분석`,
            value: `각 ${n(PLANS[id].relationshipCapacity.followers)} · ${people(PLANS[id].detailedMutualLimit)}`,
        })),
        failure: '상한을 넘는 계정은 결제 전에 막습니다.',
        code: ['lib/domain/analysis/plan-catalog.ts', 'components/analysis-preflight-presentation.tsx'],
    },
    blite: {
        col: 3, row: 0, kind: 'ai', title: 'B-lite 티저', subtitle: '결제 전 미리보기 · 설정', optional: true,
        does: [
            '결제 전에 대상 계정의 성향을 짧게 미리 보여줍니다. 큐 예약이 유효하면 Gemini 실행 슬롯을 확보하는 동안 이미지 준비를 최대 2초간 병행합니다.',
            '그래프 시연이 끝나거나 화면으로 돌아오면 즉시 확인합니다. 프로필 또는 미리보기가 준비 중이면 시연 종료 후 30초 동안 서버가 안내한 짧은 간격으로 다시 확인합니다. 시연 중 결과가 준비되면 필요한 판독 방향 확인을 먼저 받을 수 있습니다.',
            '실제 분석은 하지 않고, 후보 수는 팔로워·팔로잉 수로 계산한 범위로만 보여줍니다.',
            '유저에게 처음 표시한 결과 또는 대체 안내 유형을 운영자 보관본에 기록합니다.',
        ],
        services: 'Gemini (Vertex AI 또는 MonoGPT 키로 연결한 OpenRouter)',
        numbers: [
            { label: '켜는 설정', value: 'PRECHECKOUT_BLITE_ENABLED' },
            { label: '운영 게시물 수집 인정 시한', value: `${n(BLITE_PRODUCTION_SOURCE_CUTOFF_MS / 1_000)}초` },
        ],
        failure: '검증된 게시물로 성향과 관계 신호를 생성합니다. B-lite 대상으로 선정된 공개 계정의 미리보기 생성이 실패하면 확인된 팔로워·팔로잉 수와 조건이 맞을 때 판독 후보 범위를 표시합니다. 기록된 게시물 총수가 0이면 팔로우 수치와 잠긴 상세 결과 항목을 보여주는 게시물 없는 계정 화면을 표시합니다.',
        code: ['app/api/analysis/precheckout-blite/route.ts', 'lib/services/precheckout/blite-runner.ts', 'components/precheckout-immersive.tsx'],
    },
};

const PAYMENT: Record<string, NodeSpec> = {
    checkout: {
        col: 2, row: 0, kind: 'infra', title: '결제 (Groble)', subtitle: '주문 생성 · 결제창',
        does: [
            '주문을 결제 대기로 만들고 Groble 결제창으로 보냅니다.',
            '플랜 화면에서 발급한 결제 의도를 로그인 콜백에서 검증한 뒤 결제창으로 바로 이동합니다.',
            '사전 점검 하나에는 주문 하나만 둡니다. 결제 대기 주문이 있으면 플랜 화면은 그 플랜만 이어서 결제하게 합니다.',
            '결제 기기 정보를 주문에 남깁니다.',
        ],
        services: 'Groble',
        numbers: [{ label: 'API', value: 'POST /api/earlybird/checkout' }],
        failure: '결제창에서 이탈하면 주문은 결제 대기로 남습니다.',
        code: ['app/api/earlybird/checkout/route.ts', 'app/api/earlybird/checkout/intent/route.ts', 'app/auth/callback/route.ts', 'lib/services/earlybird/checkout.ts'],
    },
    webhook: {
        col: 1, row: 0, kind: 'infra', title: '결제 웹훅 확정', subtitle: 'paid · 결제 증거',
        does: [
            'Groble 웹훅으로 결제를 확정하고 결제 증거를 기록합니다.',
            'Plus·Pro 운영자 파일럿은 지정한 구매자와 사전 점검에 연결된 서명 결제만 자동 입장시킵니다.',
            '수동 전달 주문은 결제만 확정하고 운영자 승인을 기다립니다.',
            '자동 결과 안내 주문은 서명된 결제와 암호화한 이메일 주소를 함께 저장합니다.',
            '그로블이 승인한 0원 쿠폰 주문도 같은 기준으로 판독을 접수합니다.',
            '승인된 외부 고객 주문은 Amplitude에 기록합니다. 취소·환불 처리와 Discord 알림도 여기서 시작합니다.',
            '승인하지 못한 결제도 전액 환불되면 환불 완료로 닫습니다. 승인된 적 없이 환불된 주문에 같은 구매자가 같은 Groble 주문으로 다시 결제하면 그 주문을 다시 열어 정상 결제로 받습니다.',
        ],
        services: 'Groble · Discord · Amplitude',
        numbers: [{ label: 'API', value: 'POST /api/webhooks/groble' }],
        failure: '이메일 주소를 저장할 수 없으면 자동 주문의 결제 이벤트를 재시도합니다. 같은 이벤트는 한 번만 반영합니다. 금액·상품 불일치처럼 결제를 승인하지 못하거나 환불을 주문에 반영하지 못하면 [위여] 이슈 알림 스레드로 운영자에게 한 번 알립니다.',
        code: ['app/api/webhooks/groble/route.ts', 'lib/services/earlybird/payment-issue-discord.ts'],
    },
    admission: {
        col: 0, row: 0, kind: 'infra', title: '실행 승인', subtitle: '크레딧 예약 · Cloud Tasks',
        does: [
            '결제된 주문에 Apify 자격을 연결합니다. Basic·Standard·Plus·Pro는 같은 분석 자리 한도를 씁니다. 빈자리에는 첫 분석을 기다리는 결제 주문을 접수 순서대로 먼저 배정하고, 이어서 복구 주문을 배정합니다.',
            '자리 대기 중에는 구매자에게 순번과 예상 대기 시간을 표시합니다. 분석이 시작되면 구매 내역에서 진행 화면으로 이어집니다.',
            '분석 요청을 만들기 전에 대상 계정의 팔로워·팔로잉 수를 Apify로 다시 확인합니다.',
            '사전 확인이 끝나면 자리를 배정받은 주문에 분석 요청을 만들고 첫 작업을 Cloud Tasks에 등록합니다.',
            '같은 구매자의 별도 유료 주문도 대상 계정이 다르고 각각 자리를 배정받으면 함께 진행됩니다.',
            '분석 자리를 받은 주문들의 수집·AI 작업은 유료 작업 큐 하나를 함께 쓰며, 큐는 작업을 동시에 8개까지 실행합니다. 같은 주문의 프로필 수집과 프로필 AI 배치도 동시에 진행됩니다.',
            '외부 호출 한도는 큐가 아니라 DB가 막습니다. Apify는 동시 8개·분당 30회입니다. v2.11 유료 주문의 Gemini 호출은 유료 전용 32슬롯을 나눠 쓰고(특징 분석 최대 24, 성별 판정 최대 8, 비공개 이름 최대 2), 슬롯마다 키 하나가 분당 15회까지 호출합니다. 워커 한 대는 특징 분석을 동시에 5개까지 돌립니다. 한도에 차면 실패하지 않고 잠시 뒤 다시 시도합니다.',
        ],
        services: 'Cloud Tasks · Apify 크레딧 풀',
        numbers: [
            { label: '작업 최대 시도', value: `${n(ANALYSIS_V2_JOB_MAX_ATTEMPTS)}회` },
            { label: '미분류 오류 재시도', value: `${n(ANALYSIS_V2_UNCLASSIFIED_RETRY_LIMIT)}회` },
            { label: '유료 큐 동시 작업', value: '8개' },
        ],
        failure: `preflight가 만료됐으면 다시 묶고, 안 되면 운영자 확인으로 넘깁니다. 결제 후 재확인에서 대상이 비공개·없는 계정이면 주문을 바로 환불 대기로 바꾸고 구매자에게 분석 불가·전액 환불을 안내하며, 운영자에게 환불 필요 알림을 보냅니다. 환불은 Groble 판매자 화면에서 직접 하고, Groble 환불 웹훅이 환불 완료로 닫습니다. 작업 실패 코드는 실패 분류표로 묶어 재시도 방식·심각도·알림 대상을 정합니다. 알려진 영구 오류는 바로 주문을 멈추고, 분류되지 않은 오류는 작업 시도 ${n(ANALYSIS_V2_UNCLASSIFIED_RETRY_LIMIT)}회째까지 큐 백오프로 다시 실행한 뒤 멈춥니다. 재실행은 이미 기록된 AI 호출과 예약된 Apify 실행을 그대로 이어받아 중복 과금하지 않습니다. 단계 안에서 작업 소유권을 잃으면(주문이 이미 끝났거나 임대가 만료됨) 주문을 다시 실패 처리하지 않고 그 배송만 멈춥니다.`,
        code: ['lib/services/earlybird/fulfillment-store.ts', 'lib/services/analysis/fresh-plan-admission.ts', 'lib/services/analysis/v2-tasks.ts', 'lib/services/analysis/failure-categories.ts'],
    },
};

/** One entry per DAG stage: a new `AnalysisV2StageId` fails the typecheck here. */
const WORKER_STAGES: Record<AnalysisV2StageId, NodeSpec> = {
    relationships: {
        col: 0, row: 0, kind: 'collect', title: '관계 수집', subtitle: 'relationships',
        does: [
            '팔로워·팔로잉을 수집해 맞팔을 뽑고 제외 계정을 뺍니다.',
            '일반 유료 분석의 공식 Apify·Coregent 대체 목록은 수집 건수와 기존 목록을 함께 확인합니다. 겹치는 계정이 두 목록 각각의 90%에 못 미치거나 대조할 목록이 없으면 정밀 검토로 넘깁니다.',
            '인스타그램은 같은 목록을 읽을 때마다 다른 일부만 돌려주므로, 일반 유료 Standard·Plus·Pro 분석에서 Coregent 목록도 기준에 못 미치면 Coregent로 최대 두 번 더 읽습니다. Basic은 원가 때문에 다시 읽지 않고 정밀 검토로 넘깁니다. 각 결과를 다른 실행의 가장 큰 기존 목록과 합치며, 계정 ID가 일치하고 작은 목록의 80% 이상이 겹치고 합친 수가 기준 인원 이하여야 합니다. 두 실행의 정산을 확인한 뒤 합친 목록이 기준을 충족하면 저장합니다. 기준을 넘는 Coregent 목록이 90% 대조에만 실패한 경우에도 같은 방식으로 합칩니다.',
            '기존 수집기·공식 Apify·Coregent 중 서로 다른 두 수집기의 목록이 계정 하나도 다르지 않고 기준 인원의 95% 이상이면, 누락 기준에 못 미쳐도 그 목록을 받아들이고 결과 요약에 예외로 남깁니다. 기존 수집기와 공식 Apify가 일치하면 Coregent를 읽지 않고, 재수집 중에도 일치하는 두 목록이 생기면 거기서 멈춥니다. 95% 미만이거나 일치하는 두 목록이 없으면 위의 재수집으로 넘어갑니다. 이 예외는 기준 통일 전에 시작한 주문에만 해당합니다. 통일 후 주문은 95% 이상인 목록이 기준만으로 통과합니다.',
            '승인된 Basic 정정 건은 두 수집본에서 일치한 팔로워와 확인된 팔로잉을 재사용합니다. 기존 목록의 계정 구성과 맞팔 수를 다시 검증합니다.',
            '대상 자료 수집 중 중단된 지정 Standard 복구에서는 대상 자료 검증 후 필요한 두 방향을 공식 수집기로 한 번씩 처리합니다.',
            '공개·비공개로 나누고 프로필 배치와 비공개 이름 배치를 계획합니다.',
            '지정 Basic 복구는 저장된 관계와 대상 자료를 재사용하고, 원래 비공개 이름 입력이 일치할 때만 이전 실패를 재호출 없이 처리합니다.',
            '팔로워가 부족했던 지정 복구 주문은 저장된 팔로잉을 재사용하고 팔로워만 새로 수집합니다. 필요하면 같은 시간대의 NoLogin 결과를 한 번 확인합니다.',
            '별도 지정된 Basic 복구 주문은 세 기존 팔로워 수집본이 모두 99%에 못 미칠 때 주문당 Coregent 팔로워 수집을 한 번 실행합니다. 새 목록만으로 99%를 확인합니다.',
            '운영에서 데이터셋의 전체 행 수가 기준보다 적다고 확인한 지정 보완 실행은 동일한 영수증을 대조해 기존 미달 증빙으로 사용합니다.',
            '팔로잉 수집이 부족했던 지정 Basic 복구는 저장된 팔로워를 재사용합니다. 승인된 CoderX, NoLogin 또는 Public Signal Labs 실행의 출처를 검증하고, 새 팔로잉 목록만으로 99%를 확인합니다. 대상 프로필을 다시 확인해야 하는 지정 복구는 기존 수집 증빙을 불러온 뒤 팔로잉만 배차합니다.',
            '별도 지정된 Basic 복구 한 건은 기존 팔로잉과 대상 자료를 먼저 복원하고, 기존 팔로워 목록 두 개가 기준에 못 미치면 Coregent를 한 번 실행합니다.',
            '지정 Basic 주문은 정산된 팔로잉 목록을 계정 ID로 대조하고 상태가 다른 계정을 제외합니다. 팔로워 저장본과 함께 일반 수집 기준을 다시 검사합니다.',
            '양쪽 목록이 부족했던 지정 Basic·Standard 복구는 저장된 대상 자료를 활용합니다. 방향별로 기존에 시도하지 않은 공식 Apify 또는 Coregent를 한 번 실행합니다. 지정 Basic 복구는 팔로잉의 99% 충족과 비용 정산을 저장한 뒤 팔로워 수집을 시작합니다. 전체 관계를 확정하려면 양쪽 모두 99%를 충족하고 비용이 정산되어야 합니다.',
            '별도 지정된 Standard 복구는 정산된 Coregent 팔로워를 먼저 검증해 저장하고, 팔로잉에 CoderX를 한 번 실행합니다. 새 팔로잉 목록만으로 99%를 확인합니다.',
            '지정 Basic 복구는 한 Coregent 실행의 정산된 팔로워와 팔로잉 목록을 신규 누락 기준으로 검증하고, 기존 제외 계정을 유지해 관계를 확정합니다.',
            '공식 Apify 저장본을 채택하는 지정 Standard 복구는 정산된 Coregent 팔로워와 공식 Apify 팔로잉을 신규 누락 기준으로 확인합니다. 새 수집은 실행하지 않습니다.',
            '별도 지정된 Standard 복구 한 건은 팔로잉 315명을 재사용합니다. CoderX 팔로워 수집을 한 번 실행하고 해당 목록에 신규 누락 허용 기준을 적용합니다.',
            '승인된 Standard 한 건은 기존 팔로잉 315명과 정산된 팔로워 두 목록에서 검증한 고유 660명을 사용합니다. 새 관계 수집은 실행하지 않습니다.',
            '이 주문을 프로필 판독부터 복구할 때 실패한 배치는 검증된 저장 응답만 재사용하고, 분석을 시작하지 않은 배치는 정상 판독합니다.',
            '승인된 Plus 한 건은 기존 팔로잉 339명과 정산된 팔로워 두 목록에서 검증한 고유 1,044명을 사용합니다. 새 관계 수집은 실행하지 않습니다.',
            '공식 Apify를 아직 시도하지 않은 지정 Basic 복구는 해당 팔로워 수집을 먼저 한 번 사용하고, 기존 두 업체가 모두 부족했던 팔로잉에는 Coregent를 한 번 사용합니다.',
            '두 지정 Basic 주문은 기존 대상 자료를 사용합니다. NoLogin이 빈 결과로 종료된 검증 회차에서는 Public Signal Labs 팔로잉과 미시도 공식 Apify 또는 Coregent 팔로워 수집을 각각 한 번 병렬로 실행합니다. 기준을 충족하고 정산한 방향은 저장하고, 양쪽이 99%를 충족했을 때 관계를 확정합니다.',
            '지정 Basic 복구는 정산이 끝난 Coregent 팔로잉을 먼저 검증해 저장합니다. 앞선 팔로워 자료 두 곳이 기준에 못 미쳤으면 Coregent 팔로워를 한 번 실행하고 99% 기준을 확인합니다.',
            '승인된 Basic 한 건은 정산된 Coregent 팔로잉 356/357명과 팔로워 376/380명을 재사용해 관계를 확정합니다.',
            '별도 승인된 Basic 복구 한 건은 정산된 Coregent 팔로잉 293/295명을 확인해 저장한 뒤, 이전에 시도하지 않은 공식 Apify 팔로워 수집을 한 번 실행합니다.',
            '별도로 승인된 Basic 한 건은 저장된 팔로잉 341/343명과 정산된 공식 Apify 팔로워 191/193명을 재사용해 관계를 확정합니다.',
            '별도 지정된 Basic 복구는 대상 프로필과 정산된 관계 수집본을 다시 읽고, 새 관계 수집 없이 두 목록에 99% 기준을 적용합니다.',
            '신규 누락 기준을 통과한 지정 Basic 주문은 동일 주문에 정산된 기본 수집기의 양방향 저장본과 대상 정보를 재사용하며 관계 수집을 추가 실행하지 않습니다.',
            '별도 지정된 Standard·Plus 복구는 정산된 기존 팔로워 수집본 두 개가 모두 99%에 못 미칠 때 Coregent 팔로워 수집을 한 번 실행합니다. 저장된 팔로잉과 대상 자료를 재사용합니다.',
            '결제 후 대상이 비공개로 바뀐 승인 Basic 한 건은 기존 수집기에 저장된 팔로잉 193/209명과 팔로워 204/204명을 재사용해 관계를 확정합니다. 새 관계 수집은 실행하지 않습니다.',
        ],
        services: 'Apify (기존 관계 수집기 · 공식 수집기 · Coregent 2차 보완·재수집)',
        numbers: [
            { label: '프로필 배치', value: people(ANALYSIS_V2_PROFILE_BATCH_LIMIT) },
            { label: '비공개 이름 배치', value: people(ANALYSIS_V2_PRIVATE_NAME_BATCH_LIMIT) },
        ],
        failure: '표시 이름의 제어문자는 저장 전에 공백으로 바꿉니다. 수집이 불완전하면 첫 실행의 정산을 확인합니다. 일반 운영은 팔로워와 팔로잉 모두 기존 수집기 → 공식 Apify → Coregent 순서로 보완합니다. 기존 수집기와 공식 Apify가 모두 수집 기준 미달이고 두 실행의 정산이 확인되면, 방향별 설정에 따라 Coregent를 한 번 시도합니다. Coregent도 부족하면 Coregent 재수집을 최대 두 번 하고 기존 목록과 합친 목록으로 기준을 다시 확인합니다. 합친 목록도 부족하면 관계 수집을 실패로 끝냅니다. 이미 시작된 NoLogin 팔로워 보완은 재배달 때 같은 실행으로만 이어갑니다. 유료 주문은 방향별로 "기준 인원의 10%를 내림한 인원과 10명 중 작은 수"와 "기준 인원의 5%를 내림한 인원" 중 큰 수까지 누락을 허용합니다(200명 미만은 최대 10명, 1,500명이면 1,425명 이상). 기준 통일 전에 만든 주문과 그 주문의 공개 전 복구는 10%와 10명 중 작은 수까지만 허용합니다. 결과가 공개된 주문은 공개 시의 기준을 사용합니다. 지정 Plus 검증 주문은 같은 주문의 수집 결과를 재사용할 수 있습니다.',
        code: ['lib/services/analysis/v2-collection-executors.ts', 'lib/services/analysis/v2-evidence-store.ts', 'lib/services/analysis/v2-dag-planner.ts'],
    },
    target_evidence: {
        col: 2, row: 0, kind: 'collect', title: '대상 상호작용 수집', subtitle: 'target_evidence',
        does: [
            '지정 유료 주문은 정산된 대상 프로필을 재사용하고, 이전 시도에서 시작되지 않은 대상 상호작용과 관계 수집을 기존 기준으로 진행합니다.',
            '지정 Standard 복구는 기존 대상 자료를 확인하고 부족하면 대상 계정만 다른 프로필 수집기로 한 번 보완합니다. 대상 증거가 완성될 때까지 관계 수집은 대기합니다.',
            '지정 복구에서 대상 게시물 한 개만 빠진 경우, 정산이 끝난 프로필 수집의 게시물을 재사용하고 확인된 릴스를 공식 수집기로 한 번만 수집합니다.',
            '대상의 최근 게시물에 좋아요·댓글을 남긴 계정을 수집합니다.',
            '관계 수집과 동시에 진행됩니다.',
        ],
        services: 'Apify (상호작용 actor)',
        numbers: [{ label: '상호작용 계정 상한', value: people(ANALYSIS_V2_TARGET_INTERACTOR_LIMIT) }],
        failure: '작업 단위로 재시도합니다. 대상 프로필이 결과 없음이나 형식 오류로 확정되면 주문을 멈추지 않고 대상 상호작용 없이 진행합니다. 댓글 수집기가 댓글 없는 게시물을 no_items(HTTP 404 또는 HTTP 200)로 돌려주면 그 게시물은 댓글 없음으로 처리합니다. 일시 오류와 지정 복구 주문은 기존처럼 멈춥니다. 이 단계의 수집 오류로 멈춘 유료 주문은 운영자가 수정 배포 뒤 한 번 재개할 수 있고, 성공한 Apify 실행은 다시 읽습니다.',
        code: ['lib/services/analysis/v2-collection-executors.ts', 'lib/services/analysis/v2-ai-scoring-runtime-deps.ts'],
    },
    profile_fetch: {
        col: 0, row: 1, kind: 'collect', title: '공개 프로필 수집', subtitle: 'profile_fetch', batched: true,
        does: [
            '지정 유료 복구에서는 정산된 프로필을 재사용하고, 이전에 시작하지 않았거나 수집 오류가 확인된 프로필만 새로 수집합니다.',
            '지정 Basic 복구는 저장된 프로필 63명과 정산이 끝난 수집 기록을 재사용하며, 근거가 부족한 한 명은 판독 불가로 남깁니다.',
            `공개 맞팔의 프로필과 게시물을 ${people(ANALYSIS_V2_PROFILE_BATCH_LIMIT)}씩 수집합니다.`,
            '일반 판독은 현재 배치에 배정된 계정 목록만 DB에서 읽습니다.',
            '유료 Apify 경로는 공개 프로필을 배치마다 직접 수집합니다.',
            '승인된 쿠폰 주문 복구는 같은 주문의 정산된 수집을 재사용하고, 승인된 누락 배치만 새로 수집합니다.',
            '지정 주문 복구는 정산된 기존 프로필 데이터셋을 확인하고, 중단된 배치에서 빠진 계정만 다른 수집기로 한 번 보완합니다.',
            '기존 수집이 배치 완료 기준을 충족한 지정 복구는 정산된 자료를 재사용하고, 이전에 시작하지 않은 프로필 배치만 수집합니다.',
            '같은 Standard 주문을 재개할 때 이미 과금된 보완 프로필을 재사용하고, 기존 응답에 없고 과금되지 않은 계정만 확인해 한 번 더 수집합니다.',
            '표시 이름 제어문자 오류로 중단된 지정 유료 복구는 정산된 대상 프로필·팔로워·팔로잉 수집본을 재사용해 같은 기준으로 다시 검증합니다.',
            '팔로잉만 부족했던 지정 유료 복구는 정산된 대상 프로필·팔로워와 두 기존 팔로잉 수집본을 다시 읽고, 두 팔로잉 목록이 모두 기준에 못 미칠 때 Coregent를 한 번 실행합니다.',
            '팔로워만 부족했던 지정 유료 복구는 정산된 대상 프로필·댓글·좋아요·팔로잉을 재사용하고, 공식 Apify 팔로워 수집을 한 번 실행해 99% 기준을 확인합니다.',
            '일일 예산 장애로 중단된 지정 유료 주문은 기존 수집의 입력과 정산을 확인해 재사용합니다. 이미 성공한 수집과 같은 입력의 새 예약은 차단합니다.',
        ],
        services: 'Apify',
        numbers: [{ label: '배치 크기', value: people(ANALYSIS_V2_PROFILE_BATCH_LIMIT) }],
        failure: 'Apify 실행 자리가 부족하면 현재 배치를 대기열에서 다시 시도합니다. 일반 유료 주문의 후보 배치에서 Apify 실행이 시간 초과·오류로 끝나고 과금이 $0이면 정산을 확인한 뒤 새 실행으로 최대 2번 다시 수집합니다. 과금된 실패, 3번째 실패, 중단된 실행, 지정 복구·대상 프로필의 실패는 외부 서비스 실패로 멈춥니다. 요청 종료 정리로 중단된 실행은 운영자 재개 뒤에만 과금과 관계없이 새 실행으로 다시 수집합니다. 수집 결과가 불완전하거나 형식이 맞지 않아 읽지 못한 프로필은 배치가 아니라 주문의 공개 프로필 전체를 기준으로 10%까지 허용하고, 그 계정은 판독 불가로 남깁니다. 이 한도를 넘으면 주문이 멈추며, 저장된 결과가 한도 안인데 멈춘 주문은 운영자가 한 번 재개할 수 있습니다. 베타 무료 주문과 Plus 같은 비매출 테스트 주문은 Apify 직행 대상이 아니어서 프로필 수집 단계에서 설정 오류로 멈춥니다. 함께 진행되던 관계 수집은 이미 Apify를 썼을 수 있습니다.',
        code: ['lib/services/analysis/v2-collection-executors.ts', 'lib/services/instagram/scraper.ts'],
    },
    profile_ai: {
        col: 0, row: 2, kind: 'ai', title: '프로필 AI', subtitle: 'profile_ai', batched: true,
        does: [
            '맞팔 계정의 성별을 판정합니다 (1차 → 트리아지 → 해결).',
            'Standard 1차 판독은 호출 전에 후보 묶음을 저장합니다. 작업이 재전달되면 처음 사용한 이미지와 같은 묶음의 호출 기록을 복구합니다.',
            '표시 이름 우선 정책이 적용된 신규 결제는 공개 후보의 표시 이름으로 먼저 추정하고 시각 근거로 최종 판정합니다. 참고 추정이 활성화된 신규 주문은 이름으로 추정한 값을 상세 판독에 전달합니다. 표시 이름이 비어 있으면 기존 사진 기반 1차 판독을 사용합니다.',
            '프로필 사진 1차 판독이 고정된 신규 결제는 표시 이름이 있고 프로필 사진을 불러온 후보를 표시 이름·아이디·프로필 사진 한 장으로 함께 추정합니다. "남성, 확신도 높음"이면 상세 판독 없이 제외하고, 나머지는 프로필 사진을 포함해 상세 판독으로 넘깁니다. 프로필 사진이 없거나 불러오지 못하면 표시 이름만으로 추정합니다.',
            '같은 결제의 재실행 요청도 첫 요청에 고정된 표시 이름 우선·참고 추정·성별 규칙 v2·프로필 사진 1차 판독 설정을 그대로 따릅니다.',
            '모델 호출 전 결과 저장 여부와 이전 호출 기록을 한 번에 조회합니다.',
            '이미지 준비가 시간 초과되면 대기·다운로드를 취소합니다. 픽셀 한도를 넘은 이미지만 축소해 다시 받고, 배치와 이미지 순서 및 실패 단계를 기록합니다.',
            '지정 복구의 이미지 증빙 조회가 시간 초과되면, 검증한 배치별 식별 정보를 사용해 완료 단계 이후부터 같은 요청에서 이어갈 수 있습니다.',
            '임시 이미지 묶음이 하루 보관 기간이 지나 지워졌으면(재개된 주문 등), 다시 만든 묶음이 원래 파일과 바이트까지 같을 때만 새 키로 다시 등록합니다. 내용이 다르면 기존처럼 실패합니다.',
            '프로필 배치를 저장하기 전에 재사용한 판독의 출처를 한 번 검증합니다. 지정 Standard 복구는 원래 시도의 성별 재판독에 응답이 남아 있지 않고 정산이 확정된 경우, 입력이 일치할 때 그 판독만 다시 호출할 수 있습니다.',
            '별도 지정된 Standard 복구는 같은 결제의 저장 이미지와 원래 해시가 일치한 추가 판독 응답을 복원합니다. 확인할 수 없는 추가 판독 응답은 다시 호출하지 않고 기존 판정을 유지합니다.',
            '이 복구에서 원래 불러오지 못한 이미지 위치는 그대로 보존합니다. 끝난 배치는 유지하고 실패하거나 취소된 배치만 이어서 진행합니다.',
            '지정 Standard 주문은 기존 완료 배치와 수집본을 보존하고 미완료 프로필 배치 두 개만 다시 배차합니다. 이전 시도의 응답을 확인할 수 없는 판독은 다시 요청하지 않습니다.',
            '지정 Plus 복구는 확정된 관계 목록과 완료 배치를 보존합니다. 저장된 프로필 판독을 재사용하고 이전에 시작하지 않은 것으로 확인한 후보만 처음 판독합니다.',
            '별도 승인된 Basic 복구는 원본 이미지와 판독 입력이 일치하고 성공 정산 영수증에 응답이 없는 후보 네 명만 각 한 번 판독합니다. 새 응답은 원래 배치와 분리해 보존하고, 정밀 분석 상태의 공개 기준을 유지합니다.',
            '정산된 응답 검증 거절로 끝난 별도 Basic 복구는 원본 이미지 네 장이 일치하는 후보 한 명만 다시 판독합니다. 새 응답과 이미지 묶음의 저장을 확인하면 해당 후보를 서명된 검토 결과에 합칩니다.',
            '첫 프로필 판독 호출이 거절된 지정 Standard 주문은 같은 결제의 수집·판독·이미지를 재사용합니다. 기존 요청에서 시작하지 않은 것으로 확인된 후보만 새로 판독합니다.',
            '이전 판독이 거절되어 중립 응답만 남은 지정 Standard 복구는 같은 입력에서 기존 중립 결과를 유지합니다. 시작 기록이 없는 후보의 판독만 새로 시작합니다.',
            '지정된 쿠폰 복구는 검증된 판독을 재사용합니다. 결과가 없는 승인 연산 한 건은 이전 예약액을 예산에 포함한 채 한 번 재시도할 수 있습니다.',
            '일일 예산 장애로 중단된 지정 유료 주문은 같은 작업의 승인된 응답과 정산을 확인해 판독을 이어갑니다. 성공·미확정 호출과 같은 작업의 새 예약은 차단합니다.',
            '지정 유료 Basic 복구는 같은 요청에 보존된 이미지와 판독을 재사용합니다. 이미 시도한 작업의 재예약은 차단합니다.',
            '보존된 일부 판독으로 재개하는 지정 Basic 주문은 결과가 남은 판독을 이어 쓰고, 아직 판독하지 않은 후보만 처음 분석합니다.',
            '성공 응답 본문이 남지 않은 지정 주문은 보존된 이미지로 승인된 후보의 1차 판독을 한 번 보완합니다.',
            '지정 Basic 주문의 서명 판정은 보존된 이미지로 승인 후보만 한 번 추가 판독하고, 정산을 확인한 결과를 같은 주문에 반영합니다.',
            '해당 Basic 주문은 정산된 특징 판독 7건을 원래 이미지·판독 기록과 대조한 뒤 수동 판정에 함께 반영합니다.',
            '정산된 수집본으로 후속 요청을 만드는 지정 Basic·Standard 복구는 이전에 시도한 배치를 미확정으로 보존하고, 공개 후보 전체를 판정 완료율에 포함합니다.',
            '이 복구에서 새 판독에 필요한 자료가 없는 배치는 후보를 미확정으로 기록합니다. 공개 판정 기준과 후보 수에는 기존 기준을 적용합니다.',
            '서명된 운영자 판정이 있는 지정 Basic 후속 복구는 원래 수집본·프로필 판독·이미지 해시를 대조해 판독 배치를 복원합니다.',
            '별도 승인된 Basic 주문 한 건은 저장된 특징 6건을 쓰고, 모델이 거절한 후보 한 명은 점수와 후속 검증에서 제외합니다. 서명된 성별 판정은 분포에 유지합니다.',
            '운영 자동 분석에서 특징 판독의 HTTP 403 거절 기록이 저장되면 해당 후보만 미확정으로 남깁니다. 같은 요청은 다시 호출하지 않으며 기존 판정 완료율을 검사합니다.',
            'Plus·Pro는 이미 시작한 추가 성별 판독의 응답과 비용 저장, 모델 자리 반환을 워커 마감 시간 안에서 기다립니다.',
            `운영 유료 Basic은 이미 시작한 추가 성별 판독의 응답을 최대 ${PAID_BASIC_STARTED_RESOLVER_WAIT_MS / 1000}초까지 기다립니다. 대기 중인 새 호출은 시작하지 않습니다.`,
            '모델이 1차 성별 판독의 일부 요청을 명시적으로 거절하면 해당 묶음을 미확정으로 남기고 공개 후보 전체의 판정 완료율을 검사합니다.',
            '여성 후보는 외모·노출·계정 성격·파트너 근거를 분석합니다.',
            '저추론 특징 판독 기간(운영자가 시작·종료 시각을 정함)에 결제된 신규 주문은 특징 판독을 같은 모델·프롬프트·응답 검증·재시도로, 추론 수준만 HIGH 대신 LOW로 호출합니다. 같은 결제의 후속 요청도 첫 요청의 설정을 그대로 따릅니다.',
            '업체·반려동물 판별 기간(운영자가 시작·종료 시각을 정함)에 결제된 신규 주문은 특징 판독이 계정 주체(사람·업체·반려동물·불확실)와 그 근거도 함께 답합니다. 근거가 있는 업체·반려동물 계정은 공식·브랜드 계정처럼 개인 순위에서 빠져 일반으로 표시됩니다. 점수 감사에는 업체·반려동물 제외 사유와 판별 전 계정 성격을 남깁니다. 같은 결제의 후속 요청도 첫 요청의 설정을 그대로 따릅니다.',
            '표시 이름 성별 규칙 기간(운영자가 시작·종료 시각을 정함)에 결제된 신규 주문은, 추가 성별 판독까지 끝나도 미확정이고 1차·특징·추가 판독 어느 것도 남성으로 보지 않은 계정의 표시 이름이 목록에 있는 한국 여성 이름(성과 이름 또는 이름만, 다른 글자·숫자 없음)이면 여성으로 판정합니다. 반려동물로 판별된 계정은 아이디·표시 이름·소개에 반려동물 단서(강아지·고양이·집사·dog 등)가 없으면 사람 계정으로 되돌리고, 성과 이름이 함께 있을 때만 이름 규칙을 적용합니다. 같은 결제의 후속 요청도 첫 요청의 설정을 그대로 따릅니다.',
            '피드 이미지 저해상도 기간(운영자가 시작·종료 시각을 정함)에 결제되고 저추론으로 고정된 신규 주문은 특징 판독에서 첫 이미지(대개 프로필 사진)만 요청 해상도로 두고 나머지 피드 이미지를 낮은 해상도(MonoGPT detail low, Vertex 이미지별 LOW)로 보냅니다. 모델·프롬프트·응답 검증·재시도는 같고 결과 키만 별도 프롬프트 버전으로 구분합니다. 같은 결제의 후속 요청도 첫 요청의 설정을 그대로 따릅니다.',
            '한 줄 개요만 검증에서 거절되면 저장된 소개나 캡션으로 개요를 다시 구성합니다. 근거가 없으면 해당 후보의 특징 판독만 미확정으로 남깁니다.',
            'MonoGPT를 활성화하면 같은 Gemini 모델과 같은 이미지 해상도로 OpenRouter의 Google 경로를 호출하고(MEDIUM은 요청 단위 media_resolution으로 보냄), 응답에 포함된 실제 사용액을 기록합니다.',
            'MonoGPT가 408을 뺀 HTTP 4xx(403·429 등)로 거절하면 같은 시도 안에서 같은 모델을 Vertex AI로 직접 호출합니다. 그것도 4xx로 실패하면 1차·추가 성별, 비공개 이름, 총평만 OpenAI gpt-6-luna로 한 번 더 요청합니다. 특징 판독은 OpenAI로 보내지 않습니다.',
            '408·5xx·타임아웃은 이미 생성·과금됐을 수 있어 다른 경로로 다시 보내지 않고, 대체 호출이 그렇게 끝나면 자동 재시도를 막습니다. 대체 호출은 첫 호출의 제한 시간 안에서 남은 시간만 쓰고, 30초 미만이면 건너뜁니다.',
            'MonoGPT 403 뒤 대체 호출이 쓸 수 있는 답을 못 주면 403으로 기록해 그 후보의 특징 판독만 빼고 주문은 계속합니다.',
            '400·422 거절 본문이 콘텐츠·안전 사유를 밝히면 403처럼 생성 없는 거절로 기록합니다. 1차 성별 묶음·비공개 이름·파트너 근거·총평은 해당 묶음이나 후보만 미확정 또는 정형 결과로 처리합니다. 인증 실패·모델 없음·형식 오류 같은 다른 4xx는 기존처럼 주문을 멈춥니다. 예산·키 한도 소진을 밝힌 MonoGPT 403은 402와 같이 기록해 어느 단계도 거절로 정산하지 않습니다.',
            '저장된 판독 결과가 현재 검증을 통과하지 못하면 1차 성별은 해당 묶음을, 특징 판독은 해당 후보만 미확정으로 남기고 주문은 계속합니다. 같은 결과는 다시 호출하지 않습니다.',
        ],
        services: 'Gemini (MonoGPT → Vertex AI 직접 → 텍스트 단계만 OpenAI)',
        numbers: [{ label: '외모·노출 배점', value: points(W.appearanceExposure) }],
        failure: '일시적인 DB 저장 오류와 아직 정산 중인 예약 때문에 생긴 예산 부족은 재시도합니다. AI 일일 예산(UTC 하루)은 기본 한도를 넘으면 그날 AI를 쓴 유료 주문마다 주문당 허용액만큼 늘어나고, 무료·사전 점검·체리·쿠폰 지출은 자기 지출만으로 기본 한도를 지킵니다. 모든 지출은 고정 안전 상한을 넘지 못합니다. 운영 유료 판독이 이 한도에 닿으면 저장된 작업을 유지하고 5분 뒤 이어가며, 지출이 안전 상한의 경고선·상한이나 주문당 평균 경고선에 닿으면 운영 알림을 보냅니다. 모든 판독이 쓰는 OpenRouter 키도 남은 한도가 최소선이나 최근 이틀치 사용량 아래로 내려가거나 만료가 7일 안으로 다가오면 운영 알림을 보냅니다(키가 바닥나거나 만료된 뒤 Vertex 대체도 답하지 못하면 OpenAI 대체가 없는 featureAnalysis 등의 판독이 멈춥니다). 실행·주문 한도는 그대로 적용합니다. 승인된 확장 배치에서 모델 자리를 기다리는 항목을 유예하고 미결 호출과 비용 기록을 보존합니다. 응답이 검증에서 거절된 판독(출력 토큰 한도 초과 포함)은 다시 호출하지 않습니다. 남은 시도가 이 거절과 요청 한도 초과뿐이면 다음 배송이 작업을 이어받을 때 바로 미확정으로 처리하고, 그 밖의 시도(응답 대기·저장 전 성공·시간 제한으로 끊긴 호출·403 등)가 있으면 마지막 실행 배정 후 최대 6분까지 결과를 기다립니다. MonoGPT가 HTTP 402(키·크레딧 한도)로 거절하고 대체 호출도 답을 주지 못하면 재시도하지 않고 주문을 멈추며, \'외부 서비스 결제·한도 소진\' 분류로 긴급 알림을 보냅니다.',
        code: ['lib/services/ai/v2-staged-analysis.ts', 'lib/services/analysis/v2-ai-scoring-executors.ts', 'lib/services/analysis/v2-ai-result-store.ts'],
    },
    private_names: {
        col: 1, row: 1, kind: 'ai', title: '비공개 이름 성별', subtitle: 'private_names', batched: true,
        does: [
            '비공개 맞팔은 이름만으로 성별을 추정합니다.',
            '기존 이름 판독이 응답 없이 종료된 지정 복구는 같은 입력을 확인한 뒤 미확정으로 남깁니다.',
            '두 비공개 이름 배치에 모두 미확정 대체 응답이 남은 지정 복구는 작업 키를 대조해 기존 두 응답을 재사용합니다.',
            '결과는 결과 화면의 비공개 계정 목록에 쓰입니다.',
        ],
        services: 'Gemini',
        numbers: [{ label: '배치 크기', value: people(ANALYSIS_V2_PRIVATE_NAME_BATCH_LIMIT) }],
        failure: '모델이 요청을 명시적으로 거절(403, 또는 콘텐츠·안전 사유를 밝힌 400·422)하면 계정 목록을 보존하고 해당 이름 판정을 미확정으로 남깁니다.',
        code: ['lib/services/ai/private-name-analysis.ts'],
    },
    primary_join: {
        col: 2, row: 3, kind: 'join', title: '예비 점수 조인', subtitle: 'primary_join',
        does: [
            '관계·대상 상호작용·프로필 AI 결과를 합칩니다.',
            '운영 유료 분석은 판독 대상 공개 맞팔 후보의 남성·여성 판정과 근거를 확인한 브랜드·단체를 확정으로 셉니다. 업체·반려동물 판별이 고정된 주문은 근거가 있는 업체·반려동물 계정도 확정으로 셉니다. 표시 이름 성별 규칙으로 사람 계정으로 되돌린 반려동물 계정은 여기서 제외합니다. 미확정이 상한을 넘으면 정밀 검토로 보냅니다.',
            '성별 규칙 v2가 고정된 주문은 이름이나 이미지 판독이 남성(중간 확신)인 미확정 계정을 확정으로 세고, 게시물이 0개인 미확정 공개 계정은 비율 계산에서 뺍니다. 후보 선정과 점수에는 이 판정을 쓰지 않습니다.',
            '품질 검사가 적용된 요청에서 미확정 비율이 기준을 넘으면 저장된 AI 정책에 따라 성별을 재판독합니다.',
            '승인된 주문을 복구할 때는 저장한 운영자 판정 버전을 적용하고 기존 프로필 AI 결과를 재사용합니다.',
            '별도 승인된 Standard 주문 한 건은 저장된 네 배치에서 115명 중 61명이 확정된 경우에만 근거 결합과 최종 공개를 계속합니다.',
            '검증된 여성 후보마다 예비 점수를 계산합니다 (대상→후보 좋아요 제외).',
        ],
        services: 'Gemini (재판독 시)',
        numbers: [
            { label: '운영 유료 미확정 비율 상한', value: `${PAID_MAXIMUM_UNRESOLVED_GENDER_PERCENT}%` },
            { label: '성별 규칙 v2 미확정 상한', value: `${PAID_GENDER_RULE_V2_MAXIMUM_UNRESOLVED_PERCENT}%` },
            { label: '예비 점수 상한', value: points(PRE_SCORE_MAX) },
            { label: '후보→대상 좋아요', value: points(W.candidateToTargetLikes) },
            { label: '후보→대상 댓글', value: points(W.candidateToTargetComments) },
            { label: '후보→대상 태그·언급', value: points(W.candidateToTargetTagOrCaptionMention) },
            { label: '대상→후보 태그·언급', value: points(W.targetToCandidateTagOrCaptionMention) },
            { label: '최근 맞팔', value: points(W.recentMutual) },
            { label: '외모·노출', value: points(W.appearanceExposure) },
        ],
        failure: '모든 배치가 완료돼야 시작합니다. 적용되는 품질 기준을 충족하지 못한 운영 주문은 결과를 공개하기 전에 정밀 분석으로 보냅니다.',
        code: ['lib/domain/analysis/risk-policy.ts', 'lib/services/analysis/v2-ai-scoring-executors.ts', 'lib/services/analysis/v2-dag-planner.ts'],
    },
    screening: {
        col: 2, row: 4, kind: 'join', title: '검증 후보 선별', subtitle: 'screening',
        does: ['예비 점수 상위 후보를 검증 대상으로 고정합니다. 고정된 목록은 다시 바뀌지 않습니다.'],
        services: '없음',
        numbers: [{ label: '검증 대상', value: `상위 ${people(VERIFICATION_SHORTLIST_LIMIT)}` }],
        failure: '예비 점수가 모두 저장된 뒤에만 시작합니다.',
        code: ['lib/domain/analysis/risk-policy.ts'],
    },
    reverse_likes: {
        col: 2, row: 5, kind: 'collect', title: '역방향 좋아요 확인', subtitle: 'reverse_likes',
        does: [
            '검증 대상의 최신 게시물 좋아요 목록에서 대상 계정을 찾습니다.',
            '수집하지 못한 경우는 0점이 아니라 미수집으로 남깁니다.',
            '승인된 Dev Standard 재생은 관계·프로필·상호작용과 함께 보관된 역방향 좋아요를 사용합니다.',
            '최종 점수 단계에서 실패한 쿠폰 주문을 운영자가 복구하면, 같은 게시물 목록의 정산된 좋아요 수집 결과를 재사용합니다.',
            '지정 Standard 복구는 이전 두 수집의 요청 범위와 정산을 대조하고, 현재 필요한 게시물이 모두 확인되면 저장된 좋아요를 재사용합니다.',
            '프로필 체크포인트부터 복구하는 지정 Standard 주문은 기존 역방향 좋아요 실행이 없을 때 정식 분석 범위에서 처음 한 번 수집할 수 있습니다.',
            '수집 도중 중단된 지정 Basic 복구는 이전 정산을 보존하고, 같은 게시물 목록의 역방향 좋아요만 한 번 다시 수집합니다.',
            '수동 판정 뒤 재개한 지정 Basic 주문은 기존 수집과 동일한 게시물 범위에서 정산된 자료를 읽고, 확인할 수 없는 좋아요는 미수집으로 남깁니다.',
        ],
        services: 'Apify (상호작용 actor)',
        numbers: [{ label: '대상→후보 좋아요', value: points(W.targetToCandidateLike) }],
        failure: '작업 단위로 재시도합니다.',
        code: ['lib/services/analysis/v2-ai-scoring-executors.ts'],
    },
    partner_safety: {
        col: 3, row: 5, kind: 'ai', title: '파트너 근거 확인', subtitle: 'partner_safety',
        does: [
            '추가 성별 판독으로 확정된 후보는 최종 판정값으로 관계 검증에 들어갑니다.',
            '검증 대상의 게시물에서 연인으로 보이는 근거를 확인합니다.',
            '저장 전에 재사용한 프로필 판독의 출처를 작업당 한 번 검증합니다.',
            '지정 Basic 복구는 기존 후보 이미지와 정산된 관계 검증을 대조해 보존 결과를 사용합니다.',
        ],
        services: 'Gemini',
        numbers: [
            { label: '약한 근거', value: `원점수 ${WEAK_PARTNER_RAW_ADJUSTMENT}` },
            { label: '강한 근거', value: `공개 점수 ${STRONG_PARTNER_PUBLIC_SCORE_CAP} 상한` },
        ],
        failure: '추가 확인 요청이 명시적으로 거절(403, 또는 콘텐츠·안전 사유를 밝힌 400·422)되면 이미 확인된 프로필 판독 근거만 사용합니다. 저장된 판독이 현재 검증을 통과하지 못하면 새 작업 키로 한 번만 다시 판독하고(호출하지 않는 복구 전용 확인에서는 다시 판독하지 않음), 다시 판독한 결과는 재배송 때 재사용합니다.',
        code: ['lib/services/ai/v2-staged-analysis.ts'],
    },
    final_score: {
        col: 2, row: 6, kind: 'join', title: '최종 점수', subtitle: 'final_score',
        does: [
            `${points(RAW_SCORE_MAX)} 만점 점수를 1.0~10.0으로 바꾸고 위험 구간을 나눕니다.`,
            `구간 안에서는 원래 점수 순위대로 표시 점수를 나눕니다. 고위험은 ${RISK_POLICY_V26_HIGH_RISK_SLOTS.map(value => value.toFixed(1)).join('·')}, 주의는 ${RISK_POLICY_V26_CAUTION_SLOTS[0]!.toFixed(1)}부터 ${RISK_POLICY_V26_CAUTION_SLOTS.at(-1)!.toFixed(1)}까지입니다. 원래 점수가 더 높으면 원래 점수를, 같은 점수는 같은 표시 점수를 씁니다.`,
            '대표 후보를 고릅니다.',
        ],
        services: '없음',
        numbers: [
            { label: '주의', value: `${RISK_DISPLAY_THRESHOLDS.caution} 이상` },
            { label: '고위험', value: `${RISK_DISPLAY_THRESHOLDS.high} 이상` },
            { label: '대표 고위험 / 주의', value: `${people(FEATURED_RISK_LIMITS.high_risk)} / ${people(FEATURED_RISK_LIMITS.caution)}` },
        ],
        failure: '역방향 좋아요와 파트너 근거가 모두 와야 시작합니다.',
        code: ['lib/domain/analysis/risk-policy.ts'],
    },
    narrative: {
        col: 2, row: 7, kind: 'ai', title: '고위험 총평', subtitle: 'narrative',
        does: [
            '지정 유료 복구는 공용 대기열을 거쳐 점수와 성공 총평을 재사용하고 누락 총평만 한 번 다시 요청합니다.',
            '서명된 운영자 판정으로 후보가 바뀐 지정 Basic 후속 복구는 입력을 다시 확인한 총평 두 건만 각 한 번 요청합니다.',
            '표시 이름 변경으로 달라진 요청은 저장된 후보·이미지와 모델 호출 전 취소 기록을 대조한 뒤 재개합니다.',
            '점수와 총평 본문이 삭제된 지정 주문에서는 보존된 수집본·이미지·판독 결과를 검증해 연결하고, 결과를 복원할 수 없는 판독 단계만 다시 실행합니다.',
            '대표 고위험 후보의 확인된 댓글·좋아요·태그·멘션을 총평에 반영합니다.',
            '새 요청은 행동부터, 프로필부터, 반응을 마지막에 두는 세 가지 구성을 프롬프트로 권합니다. 문장 위치와 질문 여부는 검증하지 않습니다.',
            '직접 반응이 없으면 후보의 게시물·프로필에서 확인된 단서를 씁니다.',
            '저장된 특징 이미지가 하루 보관 기간이 지나 지워졌으면(재개된 주문) 같은 이미지를 원본에서 다시 받고, 받지 못한 이미지는 빼고 프로필 글 근거로 씁니다.',
            '운영자가 수동 판정으로 여성으로 확정한 후보는 원래 미확정이라 저장된 이미지 묶음이 없으므로, 판독에 쓴 이미지를 원본에서 다시 받아 같은 방식으로 씁니다.',
            '검증은 수집되지 않은 반응·답글 언급, 확인된 반응의 방향 누락, 아이디·점수·숫자 노출과 결과 카드 공통 형식만 거절합니다.',
            '거절되면 지켜야 할 조건을 붙여 한 번 다시 생성합니다. 그것도 거절되면 확인된 사실로 만든 정형 문장으로 고쳐 씁니다.',
            '원장에 확정된 첫 응답 거절을 다시 읽으면 재생성 호출로 이어가고, 재생성까지 확정 거절이면 새 모델 호출 없이 확인된 사실로 만든 정형 문장으로 해당 후보만 저장합니다.',
            '모델이 요청 자체를 거절하면(403, 또는 콘텐츠·안전 사유를 밝힌 400·422) 재생성 없이 해당 후보만 정형 문장으로 저장합니다. 요청 한도 소진과 응답 여부가 불명확한 호출(5xx·시간 초과)은 정형 문장으로 바꾸지 않습니다.',
        ],
        services: 'Gemini',
        numbers: [{ label: '총평 대상', value: `최대 ${people(ANALYSIS_V2_FEATURED_HIGH_RISK_LIMIT)}` }],
        failure: '응답이 거절되면 조건을 알려 1회 재생성하고, 다시 거절되거나 요청이 거절되면 확인된 사실로 만든 정형 문장으로 해당 후보만 저장해 주문을 계속합니다.',
        code: ['lib/services/ai/v2-staged-analysis.ts'],
    },
    finalize: {
        col: 2, row: 8, kind: 'infra', title: '결과 확정', subtitle: 'finalize',
        does: [
            '총평과 비공개 이름 결과가 모두 모이면 결과를 저장합니다.',
            '수집으로 판독할 공개 맞팔 후보가 0명임을 확인한 경우 후보 프로필 판독 없이 결과를 저장합니다.',
            '이전 단계에서 재개한 운영 유료 주문도 미확정 비율을 다시 확인한 뒤 결과를 저장합니다. 성별 규칙 v2가 고정된 주문은 기본 조인에서 한 번만 검사합니다.',
            '성별 규칙 v2가 고정된 주문은 결과를 저장할 때, 끝까지 미확정으로 남은 공개 계정 중 저장된 1차 판독(이름 또는 이미지)이 남성(중간 확신)인 계정을 결과 화면의 성별 분포와 주문 감사에서 남성으로 셉니다. 운영자 검토가 적용된 주문, 브랜드·단체로 확인된 계정, 업체·반려동물 판별 주문에서 근거가 있는 업체·반려동물 계정, 단계 판정이 충돌한 계정, 특징 분석이나 추가 판독이 여성으로 본 계정은 그대로 둡니다.',
            '지정 Basic 복구에서 판독에 사용한 저장 프로필의 보완 수집본을 결과 공개 전에도 대조합니다.',
            '결과 화면용 이미지를 R2에 보관하고 주문 감사 번들을 대기열에 넣습니다.',
            '수집본 보관을 켠 Dev Standard는 필수 입력을 확인해 비공개 수집본을 봉인합니다.',
        ],
        services: 'Cloudflare R2',
        numbers: [{ label: '최대 시도', value: `${n(ANALYSIS_V2_FINALIZER_MAX_ATTEMPTS)}회` }],
        failure: '일시적인 이미지 저장 오류는 기존 저장 내역부터 확인해 재시도합니다. 필수 이미지가 준비돼야 결과를 발행합니다.',
        code: ['lib/services/analysis/v2-worker.ts', 'lib/services/analysis/v2-ai-scoring-executors.ts', 'lib/services/media/result-image-capture.ts'],
    },
};

const RESULT: Record<string, NodeSpec> = {
    publish: {
        col: 2, row: 0, kind: 'infra', title: '결과 공개', subtitle: '발행 확인 · 주문 완료',
        does: [
            'DB가 주문·이행의 발행 조건을 확인한 뒤에만 유료 결과를 읽을 수 있게 합니다.',
            '주문을 완료로 바꿉니다.',
            '유료 주문 완료가 확인되면 첫 분석을 기다리는 주문부터 다음 한 건을 배차합니다. 정기 배차도 같은 순서를 적용합니다.',
            '결과 안내 메일은 발행이 확인된 뒤 예약된 복구 작업에서 보냅니다.',
        ],
        services: 'Resend (결과 안내 메일)',
        numbers: [{ label: '발행 확인', value: 'isAnalysisResultAuthoritativelyPublished' }],
        failure: '발행 전에는 결과 화면이 대기 상태로 보입니다.',
        code: ['lib/services/analysis/result-publication-authority.ts', 'app/api/analysis/v2/worker/route.ts', 'lib/services/earlybird/result-email.ts'],
    },
    result: {
        col: 1, row: 0, kind: 'infra', title: '결과 화면', subtitle: '/result · 이미지 보관',
        does: ['진행 화면이 끝나면 결과 화면으로 넘어갑니다.', '후보는 페이지 단위로 불러옵니다.', '구매자 리포트에는 대상 프로필 이름과 고위험 후보의 확인된 댓글과 좋아요 방향을 함께 보여줍니다.'],
        services: 'Cloudflare R2 (이미지)',
        numbers: [{ label: '결과 이미지 보관', value: `${n(RESULT_IMAGE_RETENTION_MS / 86_400_000)}일` }],
        failure: '이미지가 만료되면 기본 아바타로 보입니다.',
        code: ['app/result/[requestId]/page.tsx', 'app/api/analysis/v2/result/[requestId]/route.ts'],
    },
    audit: {
        col: 3, row: 0, kind: 'infra', title: '감사 · 원가 기록', subtitle: '주문 감사 메뉴 근거',
        does: [
            '주문별 감사 번들과 원가 스냅샷을 남깁니다.',
            '분석이 실패하면 새 AI 호출을 차단하고 감사 번들을 저장합니다.',
            '결제가 확인된 정밀 분석 대상은 이미 저장된 수집본과 판독 체크포인트를 실패 시점부터 7일간 보존합니다.',
            '복구 시 저장된 비공개 판독 이미지 중 검증 가능한 자료를 재사용할 수 있습니다. 시험 주문에는 별도 보존 기한이 적용됩니다.',
            '업체·반려동물 판별 주문에서 근거가 있는 업체·반려동물 계정은 주문 감사에 비개인 근거로 남습니다.',
            '운영 콘솔 주문 감사 메뉴가 이 기록을 읽습니다.',
            '멈춘 유료 주문은 실패 영수증의 원인 코드와 그 분류를 콘솔 주문 상세의 실패 원인 카드와 유료 분석 알림에 보여줍니다. 저장된 코드는 바꾸지 않습니다.',
        ],
        services: '없음',
        numbers: [{ label: '콘솔 메뉴', value: '주문 감사' }],
        failure: '기록이 없으면 주문 감사에 번들 없음으로 표시합니다.',
        code: ['lib/services/analysis/order-audit-bundle.ts', 'lib/services/analysis/failure-cause-read.ts'],
    },
};

const BANDS: readonly PipelineBand[] = [
    { id: 'before_payment', title: '① 결제 전 · Vercel API', rows: 1 },
    { id: 'payment', title: '② 결제 · 실행 승인 (오른쪽에서 왼쪽으로)', rows: 1 },
    { id: 'worker', title: '③ 분석 워커 · Cloud Tasks → Cloud Run DAG', rows: 9 },
    { id: 'result', title: '④ 결과', rows: 1 },
];

function edge(from: string, to: string, options: Partial<Omit<PipelineEdge, 'from' | 'to'>> = {}): PipelineEdge {
    return { from, to, route: options.route ?? 'auto', dashed: options.dashed ?? false, label: options.label ?? '' };
}

const EDGES: readonly PipelineEdge[] = [
    edge('input', 'preflight'),
    edge('preflight', 'plan'),
    edge('plan', 'blite', { dashed: true, label: '설정이 켜져 있을 때' }),
    edge('plan', 'checkout'),
    edge('checkout', 'webhook'),
    edge('webhook', 'admission'),
    edge('admission', 'relationships'),
    edge('admission', 'target_evidence', { route: 'bus' }),
    edge('relationships', 'profile_fetch'),
    edge('relationships', 'private_names', { route: 'elbow-h' }),
    edge('profile_fetch', 'profile_ai'),
    edge('profile_ai', 'primary_join', { route: 'elbow-v', label: '모든 배치가 끝난 뒤' }),
    edge('target_evidence', 'primary_join'),
    edge('primary_join', 'screening'),
    edge('screening', 'reverse_likes'),
    edge('screening', 'partner_safety', { route: 'elbow-h' }),
    edge('reverse_likes', 'final_score'),
    edge('partner_safety', 'final_score', { route: 'elbow-v' }),
    edge('final_score', 'narrative'),
    edge('narrative', 'finalize'),
    edge('private_names', 'finalize', { route: 'elbow-v', dashed: true }),
    edge('finalize', 'publish'),
    edge('publish', 'result'),
    edge('publish', 'audit'),
];

const NOTES: readonly PipelineNote[] = [
    { band: 'worker', col: 3, row: 0, text: '트랙 B · 트랙 A(관계·프로필)와 동시에 진행' },
    { band: 'worker', col: 3, row: 3, text: `다음 단계(검증 후보 선별)에서 상위 ${people(VERIFICATION_SHORTLIST_LIMIT)}만 남깁니다` },
];

function nodesOf(band: PipelineBandId, specs: Record<string, NodeSpec>, worker: boolean): PipelineNode[] {
    return Object.entries(specs).map(([id, spec]) => ({
        ...spec,
        id,
        band,
        workerStage: worker ? id as AnalysisV2StageId : null,
        batched: spec.batched ?? false,
        optional: spec.optional ?? false,
    }));
}

export function buildPipelineMap(env: Readonly<Record<string, string | undefined>> = process.env): PipelineMap {
    const sha = env.VERCEL_GIT_COMMIT_SHA?.trim();
    return {
        riskPolicyVersion: RISK_POLICY_VERSION,
        workerStageCount: Object.keys(WORKER_STAGES).length,
        deployedCommit: sha ? sha.slice(0, 7) : null,
        bands: BANDS,
        nodes: [
            ...nodesOf('before_payment', BEFORE_PAYMENT, false),
            ...nodesOf('payment', PAYMENT, false),
            ...nodesOf('worker', WORKER_STAGES, true),
            ...nodesOf('result', RESULT, false),
        ],
        edges: EDGES,
        notes: NOTES,
    };
}
