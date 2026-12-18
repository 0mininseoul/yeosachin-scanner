/**
 * The code an operator pastes into the DevTools console of instagram.com, signed in, to read a target's follower and
 * following lists for the console's 로그인 수집 필요 (owner, 2026-12-18). Safe for the browser: no server imports.
 */
export const CHERRY_LOGGED_IN_READ_KIND = 'cherry_logged_in_read';
export const CHERRY_LOGGED_IN_READ_VERSION = 1;

export function cherryLoggedInReadScript(target: { id: string; username: string }): string {
    const fixed = JSON.stringify({ id: target.id, username: target.username });
    return `(async () => {
  const TARGET = ${fixed};
  const HEADERS = { 'X-IG-App-ID': '936619743392459', 'X-Requested-With': 'XMLHttpRequest' };
  const sleep = ms => new Promise(done => setTimeout(done, ms));
  const say = text => console.log('%c[체리] ' + text, 'color:#d6336c');
  if (location.hostname !== 'www.instagram.com') throw new Error('[체리] instagram.com 탭에서 실행해 주세요.');
  async function get(path) {
    for (let tries = 0; tries < 3; tries++) {
      const response = await fetch(path, { headers: HEADERS, credentials: 'include' });
      if (response.status === 429) { say('요청이 많아 60초 쉬어요.'); await sleep(60000); continue; }
      if (!response.ok) throw new Error('[체리] ' + response.status + ' 응답이에요. 로그인 상태를 확인해 주세요.');
      return response.json();
    }
    throw new Error('[체리] 요청 제한(429)이 계속돼요. 몇 시간 뒤 다시 해 주세요.');
  }
  const user = (await get('/api/v1/users/' + TARGET.id + '/info/')).user;
  if (!user || String(user.pk ?? user.id) !== TARGET.id) throw new Error('[체리] 등록된 계정을 찾지 못했어요.');
  if (user.is_private) throw new Error('[체리] 비공개 계정이에요. 체리는 공개 계정만 확인해요.');
  if (typeof user.follower_count !== 'number' || typeof user.following_count !== 'number') throw new Error('[체리] 팔로워·팔로잉 수를 읽지 못했어요. 잠시 뒤 다시 해 주세요.');
  const account = u => ({ id: String(u.pk ?? u.id), username: u.username, fullName: u.full_name || null,
    isPrivate: !!u.is_private, isVerified: !!u.is_verified, pictureUrl: u.profile_pic_url || null });
  async function read(direction, count, surface, found) {
    let maxId = null;
    for (let page = 0; page < 200; page++) {
      const query = new URLSearchParams({ count: String(count) });
      if (surface) query.set('search_surface', surface);
      if (maxId) query.set('max_id', maxId);
      const body = await get('/api/v1/friendships/' + TARGET.id + '/' + direction + '/?' + query);
      for (const u of body.users ?? []) found.set(String(u.pk ?? u.id), account(u));
      maxId = body.next_max_id ?? null;
      say((direction === 'followers' ? '팔로워 ' : '팔로잉 ') + found.size + '명');
      if (!maxId) return found;
      await sleep(1500 + Math.random() * 1500);
    }
    return found;
  }
  // Instagram repeats accounts across pages, so a short list is read once more with another page size.
  const followers = await read('followers', 100, 'follow_list_page', new Map());
  if (followers.size < user.follower_count) { await sleep(2500); await read('followers', 50, null, followers); }
  await sleep(2500);
  const following = await read('following', 100, null, new Map());
  if (following.size < user.following_count) { await sleep(2500); await read('following', 50, null, following); }
  const result = JSON.stringify({
    kind: '${CHERRY_LOGGED_IN_READ_KIND}', version: ${CHERRY_LOGGED_IN_READ_VERSION}, readAt: new Date().toISOString(),
    target: { id: String(user.pk ?? user.id), username: user.username, fullName: user.full_name || null,
      followers: user.follower_count, following: user.following_count, posts: user.media_count ?? 0,
      isPrivate: !!user.is_private, isVerified: !!user.is_verified,
      pictureUrl: user.hd_profile_pic_url_info?.url || user.profile_pic_url || null },
    followers: [...followers.values()], following: [...following.values()],
  });
  say('팔로워 ' + followers.size + '/' + user.follower_count + ', 팔로잉 ' + following.size + '/' + user.following_count + ' 읽음');
  try { copy(result); say('결과를 클립보드에 복사했어요. 운영 콘솔에 붙여 넣어 주세요.'); }
  catch { window.__cherryRead = result; say('복사하지 못했어요. copy(window.__cherryRead) 를 입력해 주세요.'); }
})();`;
}
