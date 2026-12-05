# 12월 2일 19:39 Basic 총평 작업 키 검증

이 문서는 코드 검토와 로컬 빌드에 사용한다. 운영 분석 배차와 검증 작업 생성·실행은 별도 결정이다.

## 입력과 읽기 범위

- canonical Supabase CLI는 19:39:51 Basic 3,900원 원결제에 한정한다. 원결제와 원요청에 연결된 정밀 검토 이행 행이 1개인지 같은 읽기 전용 조회에서 확인한다. `PAID_1939_WITNESS_HASH_PLAN`에는 이행 행 개수와 최신 서명 rev1에서 확인한 두 후보의 순서, 원본 특징·미디어 해시, 대상 증거 해시, 거절된 원래 작업 해시 2개, 프로필 Apify 영수증 3개의 작업·입력 해시를 넣는다. 상세 값, 원본 계정·프로필·이미지, 구매자 식별자, 키 값은 파일이나 배포·실행 인자에 넣지 않는다.
- Node 프로그램은 원결제, 결제 승인 및 환불 존재 여부, 현재 요청의 모델 정책과 정확한 두 특징 응답을 GET으로 읽는다. Apify 영수증 3개는 기존 `load_analysis_v2_provider_run` 읽기 전용 RPC로 대조한다. 이 함수의 HTTP POST는 PostgREST 인자 전달이며 내부 작업은 SELECT이다.
- Apify는 `actor-runs`·`acts`·해당 실행의 `INPUT`·해당 dataset 메타데이터와 items만 GET한다. 성공, 귀속, 정산액, 비용 상한, 페이지 수를 대조한다. GCS는 해시로 지정한 기존 아카이브를 다운로드해 메모리에서 검증한다. 출력은 2개의 총평 작업 키·입력과 이미지 해시, 이미지 수, 기존 거절 키 일치 여부이다.
- 두 후보 입력은 실제 워커 함수에 넘긴다. 기존 8,192 토큰 v2 키와 한 건이 일치해야 한다. 새 작업은 12,288 토큰 v4이며 첫째는 반응 먼저, 둘째는 프로필 먼저인 합의된 정상 순서를 쓴다. 새 키 두 개는 서로 다르고 기존 거절 키와 겹치지 않아야 한다.

## 로컬 검사

```sh
npx tsc --noEmit --pretty false
mkdir -p .next/recovery-witness-local
node_modules/.bin/esbuild scripts/read-retained-1939-narrative-witness.mts \
  --bundle --platform=node --format=esm --conditions=react-server --packages=external \
  --outfile=.next/recovery-witness-local/paid-1939-witness.mjs
NODE_OPTIONS=--conditions=react-server node .next/recovery-witness-local/paid-1939-witness.mjs < /dev/null
```

마지막 명령은 증빙 입력이 없어 일반 오류 한 줄로 종료해야 한다. 인증 정보와 프로필 스냅샷이 없어도 번들의 모듈 로드까지 확인하는 검사다.

## 독립 검증 작업의 적용 순서

1. 운영 `analysis-paid-worker`에서 현재 이미지·서비스 계정과 설정 키의 이름을 메타데이터로 확인한다. 작업 런타임은 같은 Node 버전과 체크아웃을 사용한다. 코드를 보내기 전에 `read-retained-1939-narrative-witness.mts`와 필요한 제품 모듈을 로컬에서 빌드한다.
2. 검토자가 원격 작업 생성을 승인하면, 정식 워커와 별개인 일회성 Cloud Run Job에 위 코드만 넣는다. 기존 워커와 동일한 서비스 계정, Apify secondary와 Supabase 서버 키의 기존 secret reference, 공개 Supabase URL과 GCS 버킷 설정을 사용한다. IAM 권한을 추가하거나 키 값을 해석하지 않는다. `tasks=1`, `parallelism=1`, `max-retries=0`, 실행 제한 120초를 적용한다. 운영 웹·워크플로·Cloud Tasks에는 이 작업을 연결하지 않는다.
3. 별도 검토 뒤 1회 실행한다. `candidates`가 2개이며 기존 거절 키 일치가 하나이고 새 키 둘이 다를 때만 검증 영수증으로 채택한다. 확인할 범위는 검증 작업의 종료 상태와 정해진 JSON 필드이다. 모델·Apify 실행·DB 쓰기 작업을 호출하는 코드가 이 검증 진입점에 없어야 한다.
