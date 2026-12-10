# 체리 알림톡 템플릿

알림 본문은 `lib/services/cherry/notifications.ts`의 `buildCherryMessage`가 같은 파일의 `CHERRY_ALIMTALK_TEMPLATE_TEXT`에서 만든다. 알림톡은 솔라피·카카오에 **등록한 템플릿 문구에 변수를 채운 결과와 글자 하나까지 같아야** 나가므로, 아래 템플릿을 그대로 등록한다. 이 문서의 템플릿 블록·버튼·변수·환경 변수 키는 `tests/cherry/messages-and-money.test.ts`가 코드와 같은지 확인한다. 문구를 바꿀 때는 코드와 이 문서를 같이 고치고, 카카오 재심사를 받는다. 등록·실발송은 사용자 확인 뒤에 한다.

> **2026-12-09 현재: 카카오 비즈니스 채널 인증 완료, 템플릿 미등록.** 아래 13개 템플릿을 솔라피에 등록해 승인받고 `CHERRY_KAKAO_CHANNEL_ID`·`CHERRY_ALIMTALK_TEMPLATES`를 넣어 워커를 배포하면 그때부터 알림톡으로 나간다. 그 전에는 모든 알림이 문자(본문, 빈 줄, 링크)로 나간다.

## 발송 설정

- **발신프로필**: 체리 카카오 채널 **체리(어센텀)**(`pf.kakao.com/_aBIeX`)을 솔라피 콘솔에서 카카오 발신프로필로 연동한다. 솔라피가 발급한 이 채널의 pfId를 `CHERRY_KAKAO_CHANNEL_ID`에 넣는다. 값이 없으면 알림톡을 시도하지 않고 문자로 보낸다.
- **템플릿 ID**: 승인된 템플릿 ID를 `CHERRY_ALIMTALK_TEMPLATES`에 아래 키로 넣는다(`{"키":"템플릿ID"}`). 키가 없는 알림은 문자로 나간다. JSON 형식이 깨지면 알림톡 전체가 꺼지고 문자만 나간다. `target_unavailable`은 환불액이 있을 때, `target_unavailable_norefund`는 환불액이 0원일 때 쓴다.

```json
{
  "welcome": "템플릿ID",
  "baseline_ready": "템플릿ID",
  "new_mutual": "템플릿ID",
  "baseline_delayed": "템플릿ID",
  "target_unavailable": "템플릿ID",
  "target_unavailable_norefund": "템플릿ID",
  "refund_done": "템플릿ID",
  "renewal_due": "템플릿ID",
  "subscription_lapsed": "템플릿ID",
  "payment_failed": "템플릿ID",
  "price_change": "템플릿ID",
  "private_ready": "템플릿ID",
  "limit_raised": "템플릿ID"
}
```

- **버튼**: 모든 템플릿에 웹 링크 버튼 1개를 등록하고, 모바일·PC 링크를 모두 `https://yeosachin.com/#{path}`로 둔다. 주소 전체를 변수로 두면 솔라피·카카오가 거절하고, 도메인 뒤의 변수만 허용한다. `path`는 알림 링크에서 `https://yeosachin.com/`을 뺀 나머지다(예: `cherry/reports/<구독 ID>?a=crush`, `cherry/home?a=ex`). 링크가 `https://yeosachin.com/`으로 시작하지 않으면 그 알림은 알림톡을 쓰지 않고 문자로 보낸다.
- **랜딩 표시**: 모든 링크는 회원이 들어온 랜딩을 `?a=crush`(짝남) / `?a=ex`(전남친)로 붙인다(남친은 없음). 탭 제목과 링크 미리보기만 바꾸고 접근 권한이나 광고 귀속(`v=`)과는 무관하다. 랜딩은 시작 화면이 `cherry_members.page_variant`에 남긴 값, 없으면 구독의 광고 변형(`variant`), 그것도 없으면 남친.
- **변수 값**은 문자 본문에 쓰는 글자와 같다. 숫자는 `1,234`처럼 쉼표를 넣고, 아이디는 `@아이디`로 쓴다. 날짜는 `baseline_ready`가 `2026.11.30`(마지막 확인일, 한국 시간), `renewal_due`·`price_change`가 `12월 31일`이다.
- **알림톡으로 보낼 수 없는 경우**(운영 콘솔의 보낼 문자로 넘어감): `baseline_ready`에 날짜나 공개·비공개 수가 없을 때, `new_mutual`에 보여 줄 계정이 하나도 없을 때, 변수 값이 비었을 때(예: 만료일이 없는 `renewal_due`), 링크가 위 주소가 아닐 때, 템플릿 ID나 채널 ID가 없을 때. 본문 모양이 템플릿과 달라지기 때문이다.
- **실패와 대체 발송** (2026-12-10 사업자 결정: 워커는 알림톡만 보내고, 문자는 보내지 않으며, 대체발송도 하지 않는다)
  - 알림톡은 `kakaoOptions.disableSms: true`로 보내고 `replacements`를 넣지 않는다. 솔라피 템플릿의 대체발송 설정도 '안함'이다.
  - 알림톡으로 보낼 수 없는 알림(위 경우), 솔라피가 접수를 바로 거절한 알림(4xx 또는 전부 등록 실패), 접수 뒤 카카오가 전달하지 못한 알림은 `manual` 상태가 된다. 워커는 다시 가져가지 않고, 운영 콘솔 > 서비스 운영 > **보낼 문자**에 이유와 함께 뜬다. 사업자가 체리 번호 폰에서 직접 보낸다.
  - 접수 뒤 결과: 워커가 보낸 지 1분이 지난 알림톡을 24시간 동안 매분 솔라피 그룹 메시지 조회(`GET /messages/v4/groups/fast/{groupId}/messages`, 모르면 일반 그룹 경로)로 확인한다. 상태 코드 4000이면 전달 완료(`delivery_checked_at`만 기록), 2000·3000이면 아직 진행 중이라 다음에 다시 보고, 그 밖의 코드(예: 3104 카카오톡 미사용자, 3107 알림톡 차단)면 `manual`, `error_code='kakao_<코드>'`로 넘긴다. 근거: [솔라피 상태 코드](https://solapi.com/guides/message-status-codes), [그룹 메시지 조회](https://solapi.com/developers/api/msg-groups-getGroupMessageList).
  - 응답을 알 수 없으면(시간 초과, 5xx) 이미 나갔을 수 있으므로 `unconfirmed`로 멈춰 운영자가 확인한다.
  - 전화번호가 없는 회원만 이메일로 보낸다.

## 템플릿

### `welcome` — 구독 시작

- 카테고리: 구매 > 상품가입 (002002)
- 버튼(웹 링크): "내 서비스 보기" → `https://yeosachin.com/#{path}`
- 변수: `#{target}` `#{path}`
- `path`: `cherry/home`
- 워커는 결제 후 하루 안의 구독에 항상 쌓는다(12/8부터). 체리 번호에서 오는 첫 문자라서 이 번호가 무엇인지 알려 준다.

```text
[체리] 체리 구독이 시작됐어요. #{target}의 새 맞팔이 생기면 바로 알려드려요.
```

### `baseline_ready` — 맞팔 계정 리포트

- 카테고리: 서비스이용 > 처리완료 (004003)
- 버튼(웹 링크): "리포트 보기" → `https://yeosachin.com/#{path}`
- 변수: `#{target}` `#{date}` `#{count}` `#{public}` `#{private}` `#{path}`
- `path`: `cherry/reports/<구독 ID>`. 구독마다 하나인 리포트 주소이고, 매일 같은 주소가 최신 목록을 연다.

```text
[체리] 신청하신 #{target}님의 맞팔 계정 리포트 (#{date})

현재 맞팔 #{count}명을 저장했어요.
공개 #{public}명 · 비공개 #{private}명
내일부터 매일 새 맞팔을 확인해요.

※ 이 메시지는 고객님이 신청하신 맞팔 계정 알림으로, 맞팔 계정 확인 결과가 있을 때 발송돼요.
```

### `new_mutual` — 새 맞팔

- 카테고리: 서비스이용 > 이용안내/공지 (004001)
- 버튼(웹 링크): "새 맞팔 보기" → `https://yeosachin.com/#{path}`
- 변수: `#{target}` `#{count}` `#{accounts}` `#{path}`
- `path`: `cherry/reports/<리포트 ID>`
- `accounts`는 계정을 최대 3개까지 한 줄에 하나씩(`@아이디`) 쓰고, 더 있으면 마지막 줄에 `외 N명`을 쓴다.

```text
[체리] 신청하신 맞팔 알림이에요.
등록하신 #{target} 계정에서 새 맞팔 #{count}명을 확인했어요.

새 맞팔 계정 아이디:
#{accounts}

※ 이 메시지는 고객님이 신청하신 맞팔 알림으로, 등록하신 계정에 새 맞팔이 확인될 때마다 발송돼요.
```

### `baseline_delayed` — 준비 지연

- 카테고리: 구매 > 진행상태 (002003)
- 버튼(웹 링크): "계속·환불 선택하기" → `https://yeosachin.com/#{path}`
- 변수: `#{target}` `#{path}`
- `path`: `cherry/home`. 홈에서 계속 준비하거나 '전액 환불 받기'를 고른다.
- 결제 후 24시간 안에 첫 목록을 저장하지 못하면 보낸다.

```text
[체리] 결제하신 체리 구독에서 등록하신 #{target} 계정의 첫 목록을 아직 저장하지 못했어요. 기다리게 해서 죄송해요. 계속 준비하거나 전액 환불을 받을 수 있어요.
```

### `target_unavailable` — 이용 중지(환불 있음)

- 카테고리: 서비스이용 > 이용안내/공지 (004001)
- 버튼(웹 링크): "내 서비스 보기" → `https://yeosachin.com/#{path}`
- 변수: `#{target}` `#{reason}` `#{refund}` `#{path}`
- `path`: `cherry/home`
- `reason`은 `비공개로 전환되어`, `확인되지 않아`, `확인할 수 있는 인원을 넘어`, `확인 중단 대상이 되어`, `고객센터에서 처리되어` 중 하나다. 환불액이 0원이면 아래 `target_unavailable_norefund`로 보낸다.

```text
[체리] #{target} 계정이 #{reason} 이용을 중지했어요. 다음 결제는 청구되지 않아요.
남은 기간 요금 #{refund}원을 환불해 드려요.
```

### `target_unavailable_norefund` — 이용 중지(환불 없음)

- 카테고리: 서비스이용 > 이용안내/공지 (004001)
- 버튼(웹 링크): "내 서비스 보기" → `https://yeosachin.com/#{path}`
- 변수: `#{target}` `#{reason}` `#{path}`
- `path`: `cherry/home`

```text
[체리] #{target} 계정이 #{reason} 이용을 중지했어요. 다음 결제는 청구되지 않아요.
```

### `refund_done` — 환불 완료

- 카테고리: 구매 > 구매취소 (002004)
- 버튼(웹 링크): "내 서비스 보기" → `https://yeosachin.com/#{path}`
- 변수: `#{refund}` `#{path}`
- `path`: `cherry/home`

```text
[체리] #{refund}원 환불을 마쳤어요. 카드사에 따라 3~4영업일이 걸릴 수 있어요.
```

### `renewal_due` — 만료 예정

- 카테고리: 서비스이용 > 리마인드 (004008)
- 버튼(웹 링크): "내 서비스 보기" → `https://yeosachin.com/#{path}`
- 변수: `#{date}` `#{path}`
- `path`: `cherry/home`

```text
[체리] 이용 중인 체리 이용권이 #{date}에 끝나요.
```

### `subscription_lapsed` — 만료

- 카테고리: 서비스이용 > 이용안내/공지 (004001)
- 버튼(웹 링크): "내 서비스 보기" → `https://yeosachin.com/#{path}`
- 변수: `#{target}` `#{path}`
- `path`: `cherry/home`

```text
[체리] 이용권이 끝나 #{target} 계정 확인을 멈췄어요.
```

### `payment_failed` — 결제 실패

- 카테고리: 리포팅 > 요금청구 (005002)
- 버튼(웹 링크): "내 서비스 보기" → `https://yeosachin.com/#{path}`
- 변수: `#{path}`
- `path`: `cherry/home`

```text
[체리] 정기 결제가 승인되지 않았어요. 결제 수단을 확인해 주세요.
```

### `price_change` — 요금 안내

- 카테고리: 리포팅 > 요금청구 (005002)
- 버튼(웹 링크): "내 서비스 보기" → `https://yeosachin.com/#{path}`
- 변수: `#{date}` `#{price}` `#{path}`
- `path`: `cherry/home`

```text
[체리] 혜택 기간이 끝나 #{date} 이후 결제부터 월 #{price}원이 적용돼요. 원하지 않으면 그 전에 해지할 수 있어요.
```

### `private_ready` — 비공개 계정 지원 안내

- 카테고리: 구매 > 구매예약/입고알림 (002005)
- 버튼(웹 링크): "등록하러 가기" → `https://yeosachin.com/#{path}`
- 변수: `#{target}` `#{path}`
- 비공개 계정 알림을 신청한 회원(`cherry_private_requests`)에게 보낼 안내다. 템플릿만 먼저 등록하고, 보내는 기능은 아직 없다. `path`(등록 화면 주소)는 그 기능을 만들 때 정한다.

```text
[체리] 알림 신청하신 #{target} 계정 소식이에요. 이제 비공개 계정도 새 맞팔 알림을 받을 수 있어요.
```

### `limit_raised` — 등록 한도 상향 안내

- 카테고리: 구매 > 구매예약/입고알림 (002005)
- 버튼(웹 링크): "등록하러 가기" → `https://yeosachin.com/#{path}`
- 변수: `#{target}` `#{limit}` `#{path}`
- 팔로워·팔로잉 한도를 넘어 알림을 신청한 회원에게 보낼 안내다. `private_ready`처럼 보내는 기능은 아직 없다.

```text
[체리] 알림 신청하신 #{target} 계정 소식이에요. 이제 팔로워·팔로잉 합계 #{limit}명까지 등록할 수 있어요.
```

## 문자(SMS/LMS)와 이메일

- 알림톡이 아닐 때는 본문과 링크를 한 통에 넣는다(본문, 빈 줄, 링크). 통신사가 API 문자마다 "[Web발신]"을 붙여, 링크만 따로 보낸 문자는 미리보기가 생기지 않고 표시만 두 번 보였기 때문이다(12/7 실기기 확인). 이메일도 같은 모양이다.
- 90바이트(한글 45자) 이하는 단문(SMS), 넘으면 제목이 있는 장문(LMS)으로 나간다.
- 결제 후 화면과 홈에는 알림 번호 저장 카드 대신 카카오톡 채널 추가 카드를 보여 준다(2026-12-10). 직접 보내는 문자는 연락처에 없는 번호에서 가므로, 아이폰에서는 링크를 바로 누르지 못할 수 있다.

## 직접 보내는 문자(운영 콘솔)

초기 구독자(약 30명까지)는 솔라피를 켜지 않고 체리 번호 폰에서 직접 보낸다(12/8 결정). 운영 콘솔 스위치 "알림 발송"을 꺼 두면 워커가 알림을 가져가지 않고, 알림은 `queued`로 남는다. 운영 콘솔 > 체리 > 서비스 운영 > **보낼 문자** 순서로 들어가서 아래처럼 처리한다.

1. 받는 번호와 본문을 확인한다. 본문은 솔라피 문자와 같은 문구(본문, 빈 줄, 링크)다.
2. 체리 번호(010-5756-3484) 회선을 쓰는 아이폰에서 [문자 앱 열기]를 누른다. 받는 사람과 본문이 채워진다. 보내는 회선이 '업무용'인지 확인하고 보낸다.
3. 보낸 뒤 [보냄 처리]를 누른다. 기록은 `sent`, 채널 `sms`, `provider_message_id='manual'`로 남는다. 보내지 않을 알림은 [보내지 않음]을 누르고(`canceled`, `operator_skipped`), 되돌릴 때는 알림 문제 목록에서 다시 보내기를 누른다.

보내도 되는 문자가 생기면 워커가 체리 디스코드 스레드(결제 알림과 같은 곳)에 종류와 건수만 알린다. 번호, 아이디, 본문은 담지 않는다. 알리는 시점은 문자가 생긴 때가 아니라 보내도 되는 때(`send_after`)다. 매일 7시 확인에서 나온 새 맞팔은 9시(`notify_hour_kst`)에, 밤 9시 이후에 생긴 문자는 다음 날 9시에 알린다. 콘솔도 그 전에는 [문자 앱 열기]를 숨긴다. 36시간이 지난 문자는 자동 발송처럼 보내지 않고 [보내지 않음]만 남긴다. 이미 알린 문자 id는 `cherry_audit_log`의 `manual_notice_alert` 행에 남겨 다시 알리지 않는다. 보내거나 넘겨서 목록에서 빠진 문자는 기록에서도 빠지므로, 신고 해제 등으로 다시 쌓이면 다시 알린다. 신고로 멈춘 계정의 문자는 [보내지 않음]을 눌러도 워커처럼 `blocked`로 남아서 신고가 풀리면 돌아온다.

"알림 발송"을 켜면 워커가 `queued` 알림을 알림톡으로 보낸다. 알림톡으로 못 보낸 알림(`manual`)만 콘솔 보낼 문자와 디스코드 알림에 남는다. 켜기 전에 손으로 이미 보낸 `queued` 알림은 [보냄 처리]로 정리한다. 켤 때 남아 있는 알림은 36시간 만료와 야간 금지 규칙을 따라 나간다.

## 신고와 알림

- 대상 계정이 신고되면 `new_mutual`·`baseline_ready`는 발송 직전 다시 확인해 `blocked`로 남고 나가지 않는다. 해제하면 `queued`로 돌아간다(36시간 지난 것은 만료).
- 중지·환불 안내(`target_unavailable` 등)는 막지 않는다. 영구 차단 확인 때 `target_unavailable`(code `blocked`)이 쌓인다.

## 그 밖의 운영 값

- 솔라피 API 키는 허용 IP에서만 발송된다. `cherry-worker`는 모든 외부 요청을 Cloud NAT(`cherry-egress-router`/`cherry-egress-nat`, 전용 서브넷 `cherry-egress` 10.20.0.0/26)로 내보내고, 고정 IP는 `cherry-egress-ip`(34.158.207.190)다. 배포 스크립트가 이 네트워크 설정을 유지한다.
- `new_mutual`(새 맞팔 알림) 본문은 항상 같은 모양이다. 예전에 맞팔이었을 수 있는 계정은 알림에 따로 적지 않고 리포트 화면에서만 표시한다.
- 2026-12-10부터 플랜 화면·결제 후 화면·홈은 알림톡으로 안내한다(사업자 결정, PR #1137·#1138). 알림 번호 저장 카드는 삭제했고, 연락처 파일 `/cherry/contact.vcf`만 남아 있다.
