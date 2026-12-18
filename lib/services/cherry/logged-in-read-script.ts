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
    for (let tries = 1; tries <= 5; tries++) {
      const response = await fetch(path, { headers: HEADERS, credentials: 'include' });
      if (response.status === 429) { say('요청이 많아 90초 쉬어요 (' + tries + '/5).'); await sleep(90000); continue; }
      if (!response.ok) throw new Error('[체리] ' + response.status + ' 응답이에요. 로그인 상태를 확인해 주세요.');
      return response.json();
    }
    throw new Error('[체리] 요청 제한(429)이 계속돼요. 몇 시간 뒤 다시 해 주세요.');
  }
  const NAMED = { quot: '"', apos: "'", lt: '<', gt: '>', amp: '&' };
  // One pass, so '&amp;quot;' stays '&quot;'; a code point past Unicode stays as written.
  const decode = text => text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|quot|apos|lt|gt|amp);/g, (whole, code) => {
    if (code[0] !== '#') return NAMED[code];
    const point = code[1] === 'x' ? parseInt(code.slice(2), 16) : Number(code.slice(1));
    return point <= 0x10FFFF ? String.fromCodePoint(point) : whole;
  });
  // Instagram can refuse the profile request (429) for hours while the lists still open (12-19). The profile page
  // carries the same counts in its description, so the read goes on from there.
  async function profileFromPage() {
    const response = await fetch('/' + TARGET.username + '/', { credentials: 'include' });
    if (!response.ok) throw new Error('[체리] 프로필 화면을 열지 못했어요 (' + response.status + '). 잠시 뒤 다시 해 주세요.');
    const html = await response.text();
    // The page names its own account as profilePage_<id>; the id elsewhere (a tag, a follower) is someone else's page.
    if (!html.includes('"page_id":"profilePage_' + TARGET.id + '"')) throw new Error('[체리] 등록된 계정을 찾지 못했어요. 아이디가 바뀌었을 수 있어요.');
    if (html.includes('"is_private":true')) throw new Error('[체리] 비공개 계정이에요. 체리는 공개 계정만 확인해요.');
    let description = '';
    for (const tag of html.match(/<meta[^>]*>/g) ?? []) {
      if (!tag.includes('property="og:description"')) continue;
      description = decode((tag.match(/content="([^"]*)"/) ?? ['', ''])[1]);
      break;
    }
    // The counts lead the description ('팔로워 538명, 팔로잉 496명, 게시물 1개 - 이름…'); the name after them is not read.
    const head = description.split(' - ')[0];
    const number = patterns => {
      for (const pattern of patterns) { const found = head.match(pattern); if (found) return Number(found[1].replace(/,/g, '')); }
      return null;
    };
    const followers = number([/^팔로워 ([0-9,]+)명/, /^([0-9,]+) Followers?/i]);
    const following = number([/, 팔로잉 ([0-9,]+)명/, /, ([0-9,]+) Following/i]);
    if (followers === null || following === null) throw new Error('[체리] 프로필 화면에서 팔로워·팔로잉 수를 읽지 못했어요. 인스타그램 언어를 한국어나 영어로 두고 다시 해 주세요.');
    const name = decode((html.match(/<title[^>]*>([^<]*)/) ?? ['', ''])[1]).match(/^(.*)[(]@[^)]*[)]/);
    // A private target is stopped above when the page says so; one it does not mark stops at its lists unless this
    // account follows it, and the worker's own profile read on the next check ends a target that went private.
    return { id: TARGET.id, username: TARGET.username, fullName: name ? name[1].trim() || null : null, followers, following,
      posts: number([/, 게시물 ([0-9,]+)개/, /, ([0-9,]+) Posts?/i]) ?? 0, isPrivate: false, isVerified: false, pictureUrl: null };
  }
  async function profile() {
    const response = await fetch('/api/v1/users/' + TARGET.id + '/info/', { headers: HEADERS, credentials: 'include' });
    if (response.status === 429) { say('프로필 정보 요청이 막혀 있어(429) 프로필 화면에서 수를 읽어요.'); return profileFromPage(); }
    if (!response.ok) throw new Error('[체리] ' + response.status + ' 응답이에요. 로그인 상태를 확인해 주세요.');
    const user = (await response.json()).user;
    if (!user || String(user.pk ?? user.id) !== TARGET.id) throw new Error('[체리] 등록된 계정을 찾지 못했어요.');
    if (user.is_private) throw new Error('[체리] 비공개 계정이에요. 체리는 공개 계정만 확인해요.');
    if (typeof user.follower_count !== 'number' || typeof user.following_count !== 'number') throw new Error('[체리] 팔로워·팔로잉 수를 읽지 못했어요. 잠시 뒤 다시 해 주세요.');
    return { id: String(user.pk ?? user.id), username: user.username, fullName: user.full_name || null,
      followers: user.follower_count, following: user.following_count, posts: user.media_count ?? 0,
      isPrivate: !!user.is_private, isVerified: !!user.is_verified,
      pictureUrl: user.hd_profile_pic_url_info?.url || user.profile_pic_url || null };
  }
  const target = await profile();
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
  // Instagram repeats and skips accounts across pages, and each page size skips different ones, so a short list is
  // read again with other sizes (12-19: a third read at 200 took one list from 89.0% to 96.0%).
  async function readList(direction, declared, surface) {
    const found = await read(direction, 100, surface, new Map());
    if (found.size < declared) { await sleep(2500); await read(direction, 50, null, found); }
    if (declared - found.size > 3 && found.size < declared * 0.95) { await sleep(2500); await read(direction, 200, null, found); }
    return found;
  }
  const followers = await readList('followers', target.followers, 'follow_list_page');
  await sleep(2500);
  const following = await readList('following', target.following, null);
  const result = JSON.stringify({
    kind: '${CHERRY_LOGGED_IN_READ_KIND}', version: ${CHERRY_LOGGED_IN_READ_VERSION}, readAt: new Date().toISOString(),
    target,
    followers: [...followers.values()], following: [...following.values()],
  });
  say('팔로워 ' + followers.size + '/' + target.followers + ', 팔로잉 ' + following.size + '/' + target.following + ' 읽음');
  try { copy(result); say('결과를 클립보드에 복사했어요. 운영 콘솔에 붙여 넣어 주세요.'); }
  catch { window.__cherryRead = result; say('복사하지 못했어요. copy(window.__cherryRead) 를 입력해 주세요.'); }
})();`;
}
