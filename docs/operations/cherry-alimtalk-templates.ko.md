# 체리 알림톡 템플릿 (Track E에서 바뀐 것)

알림톡 본문은 `lib/services/cherry/notifications.ts`의 `buildCherryMessage`가 만든다. 솔라피·카카오에 **등록한 템플릿 문구와 글자 하나까지 같아야** 알림톡으로 나가고, 다르면 문자(LMS)로 대신 나간다. 템플릿 ID는 환경 변수 `CHERRY_ALIMTALK_TEMPLATES`(`{"종류":"템플릿ID"}`)에 넣는다. 실발송·등록은 사용자 확인 뒤에 한다.

변수는 `#{이름}`으로 등록한다(코드의 `variables` 이름과 같게).

## 1. `baseline_ready` — 맞팔 계정 리포트(시안 08, 문구 변경 → 재등록 필요)

```
[체리] #{target}님의 맞팔 계정 리포트 (#{date})

현재 맞팔 #{count}명을 저장했어요.
공개 #{public}명 · 비공개 #{private}명
내일부터 매일 새 맞팔을 확인해요.

리포트 보기
#{link}
```

- `link`는 구독마다 하나인 리포트 주소 `https://yeosachin.com/cherry/reports/{구독 ID}`. 매일 같은 주소가 최신 목록을 연다.
- 버튼(웹 링크) "리포트 보기" → `#{link}`.

## 2. `welcome` — 환영 알림톡(새 템플릿)

```
[체리] 체리 구독이 시작됐어요. 새 맞팔이 생기면 이 번호로 알려드려요.

내 서비스
#{link}
```

- 버튼: 채널 추가(카카오 채널 @cherry), 웹 링크 "내 서비스" → `#{link}`.
- 워커는 환경 변수 `CHERRY_WELCOME_ALIMTALK=1`일 때만 결제 후 하루 안의 구독에 쌓는다(기본 꺼짐). 템플릿을 등록하기 전에 켜면 문자로 나간다.

## 3. `baseline_delayed` — 24시간 첫 목록 미저장(문구 변경 → 재등록 필요)

```
[체리] 기다리게 해서 죄송해요. #{target} 계정의 첫 목록을 아직 저장하지 못했어요. 계속 준비하거나 전액 환불을 받을 수 있어요.

전액 환불 받기
#{link}
```

- 버튼(웹 링크) "전액 환불 받기" → `#{link}`(체리 홈, 홈의 '전액 환불 받기' 버튼).

## 신고와 알림

- 대상 계정이 신고되면 `new_mutual`·`baseline_ready`는 발송 직전 다시 확인해 `blocked`로 남고 나가지 않는다. 해제하면 `queued`로 돌아간다(36시간 지난 것은 만료).
- 중지·환불 안내(`target_unavailable` 등)는 막지 않는다. 영구 차단 확인 때 `target_unavailable`(code `blocked`)이 쌓인다.

## 그 밖의 운영 값

- 솔라피 API 키는 허용 IP에서만 발송된다. `cherry-worker`는 모든 외부 요청을 Cloud NAT(`cherry-egress-router`/`cherry-egress-nat`, 전용 서브넷 `cherry-egress` 10.20.0.0/26)로 내보내고, 고정 IP는 `cherry-egress-ip`(34.158.207.190)다. 배포 스크립트가 이 네트워크 설정을 유지한다.
- `new_mutual`(새 맞팔 알림) 본문은 항상 같은 모양이다. 예전에 맞팔이었을 수 있는 계정은 알림에 따로 적지 않고 리포트 화면에서만 표시한다.
- 홈의 "카카오톡 채널 @cherry 추가" 버튼은 공개 채널 주소 `https://pf.kakao.com/_aBIeX/friend`(코드 상수 `CHERRY_KAKAO_CHANNEL_URL`)로 항상 보인다.
