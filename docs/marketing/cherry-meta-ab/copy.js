// Ad copy for the Cherry Meta A/B test (design §5.6, approved 2026-11-23).
// Within a concept, only these strings differ between the two variants.
window.COPY = {
  bf: {
    brand: '남친 맞팔 알리미 체리',
    c1Lead: '내 남친은 나 몰래',
    c2Lead: '남친이 딴 여자랑 맞팔하면',
    c3Label: '남친 팔로잉',
    c4Friend: '야 너 남친 어제 어떤 여자랑 맞팔했던데?',
  },
  crush: {
    brand: '짝남 맞팔 알리미 체리',
    c1Lead: '내 짝남은 내가 모르는 사이',
    c2Lead: '짝남이 딴 여자랑 맞팔하면',
    c3Label: '짝남 팔로잉',
    c4Friend: '야 너 짝남 어제 어떤 여자랑 맞팔했던데?',
    // Sales-era v2 (2026-12-09): the reservation chip gives way to the lock line, as on arm C.
    assure: '짝남에게 완전 비밀 보장',
    // Alarm band. `limit` is only true on 12/11 (the ad set ends 14:00 KST); ?limit=soon renders the
    // wording for the days before it.
    limit: '오늘 신규 등록 마감',
    limitSoon: '신규 등록 마감 임박',
    // C2 resubmission (2026-12-09, after Meta's spam rejection): no handle shown — the message names the
    // account as 짝남 인스타, the two new mutuals are masked like Instagram does — and no lock line.
    c2Account: '짝남 인스타',
    maskHandles: true,
    c2Assure: false,
  },
  // Arm C (2026-11-27): no pre-reservation or deadline wording, so the ad keeps running after 12/1.
  ex: {
    brand: '전남친 맞팔 알리미 체리',
    c1Lead: '전남친은 나랑 헤어지고 요즘',
    c2Lead: '전남친이 딴 여자랑 맞팔하면',
    c3Label: '전남친 팔로잉',
    c4Friend: '야 너 전남친 어제 어떤 여자랑 맞팔했던데?',
    // A reassurance line with a lock icon replaces the offer chip.
    assure: '전남친에게 완전 비밀 보장',
  },
};

// Shared by both variants.
window.SHARED = {
  c1Punch: ['어떤 여자랑', '맞팔하고', '다닐까?'],
  c2Punch: '바로 알려드려요',
  c2Message: '등록하신 @maru.onair_ 계정에서<br>오늘 새 맞팔 2명을 확인했어요.',
  c3Question: ['방금 맞팔한 이 사람,', '누굴까?'],
  c3Answer: '체리가 바로 알려드려요',
  c4Answer: ['이제 친구보다', '체리가 먼저 알려줘요'],
  offer: '사전예약 · 선착순 300명',
};
