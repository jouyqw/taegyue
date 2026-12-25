/**
 * taeandkyujeonju.com/blog (전주개인회생) — 예약 큐 자동 보충
 *
 *   node scripts/refill-queue.mjs [--force N] [--check] [--git]
 *
 * content/queue/<slug>.json (초안 + publishAt) 을 채운다.
 * 발행은 publish-queue.yml 이 매일 하루 1건씩 queue→drafts→render 하고,
 * 이후 build-all.mjs·validate-content-quality.mjs 를 워크플로가 돌린다.
 * 여기서는 초안을 만들고 renderArticle·자체검증을 미리 돌려 통과분만 큐에 넣는다.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const QUEUE = path.join(ROOT, 'content', 'queue');
const DRAFTS = path.join(ROOT, 'content', 'drafts');
const LOG = path.join(ROOT, 'refill.log');
const LOCK = path.join(ROOT, '.refill.lock');
const DESK = path.join(process.env.USERPROFILE || '', 'Desktop', '전주개인회생칼럼_보충_실패.txt');

// 경고는 12편 아래에서 울리는데 보충은 6편 아래에서만 돌았다.
// 그 사이 6~11편 구간에서는 경고만 뜨고 아무것도 채워지지 않았다. 둘을 같은 선에 맞춘다.
const THRESHOLD = 12;
const TARGET = 20;
const MAX_ADD = 12;
const RETRY = 2;
const BATCH_TIMEOUT = 30 * 60 * 1000;
// 2026-10-28 지역 확대. 전북 안쪽(남원·김제·정읍)과 인접 광역시(광주·대전)를 더했다.
// 광주·대전은 전주지방법원 관할이 아니다 — 글마다 맞는 법원을 써야 한다(COURT 참고).
const REGIONS = ['jeonju', 'iksan', 'gunsan', 'gwangju', 'daejeon', 'namwon', 'gimje', 'jeongeup'];
// slug 접두사 검사용. REGIONS 를 늘리면 여기도 따라오므로 따로 고칠 일이 없다.
const REGION_RE = new RegExp('^(' + REGIONS.join('|') + ')-');

/**
 * 2026-11-02 지역을 인구순으로 가중한다.
 *
 * 그전에는 REGIONS[i % 8] 로 여덟 지역에 똑같이 나눠 줬다. 남원(7만)이
 * 대전(144만)과 같은 편수를 받고 있었다는 뜻이다.
 *
 * 네이버 검색량으로 재 보니 인구순과 거의 같았다.
 *   대전개인회생 2,870 · 전주개인회생 1,900 · 광주개인회생 1,550
 *   군산개인회생 290 · 익산개인회생 240
 *   남원·김제개인회생 — 월 100회 미만으로 조회조차 안 된다
 *
 * 그래서 남원·김제·정읍은 끊지 않고 가장 낮은 무게로만 남긴다.
 * 경쟁이 거의 없어 한 편으로도 자리를 잡고, 끊으면 그 자리를 내준다.
 * 전주는 사무실이 있는 곳이라 검색량(3위)보다 한 칸 올려 둔다.
 */
const REGION_WEIGHT = {
  daejeon: 4,   // 144만
  gwangju: 4,   // 141만
  jeonju: 4,    //  64만 — 사무실 소재지
  iksan: 2,     //  26.5만
  gunsan: 2,    //  26만
  jeongeup: 1,  //  10만
  gimje: 1,     //   8만
  namwon: 1,    //   7.4만
};

/**
 * 무게만큼 늘린 뒤 같은 지역이 연달아 붙지 않게 섞는다.
 * 그냥 ['daejeon','daejeon','daejeon','daejeon','gwangju',...] 로 두면
 * 하루 2편이 같은 지역으로 묶여 그날 글 둘이 서로 순위를 깎는다.
 */
function regionCycle() {
  const left = new Map(REGIONS.map((r) => [r, REGION_WEIGHT[r] ?? 1]));
  const out = [];
  let prev = null;
  while ([...left.values()].some((n) => n > 0)) {
    // 남은 편수가 가장 많은 지역부터. 단, 바로 앞과 같은 지역은 건너뛴다
    const next = [...left.entries()]
      .filter(([r, n]) => n > 0 && r !== prev)
      .sort((a, b) => b[1] - a[1])[0]
      // 마지막 하나가 앞과 같은 지역만 남은 경우에는 그대로 둔다
      ?? [...left.entries()].find(([, n]) => n > 0);
    left.set(next[0], next[1] - 1);
    out.push(next[0]);
    prev = next[0];
  }
  return out;
}
const REGION_PLAN = regionCycle();

/**
 * 지역별 타깃 키워드 풀.
 *
 * 예전에는 지역이 셋인데 본문 키워드는 "전주개인회생" 하나로 고정이었다.
 * 그래서 익산·군산 글도 전주 키워드만 반복했고, 정작 "익산개인회생변호사" 같은
 * 검색어에는 걸릴 근거가 없었다. 네이버·구글 웹사이트 영역은 이렇게 잘게 갈린
 * 지역 검색어에서 자리가 나므로, 글마다 그 지역 키워드 하나를 확실히 잡는다.
 */
// 괄호 안은 네이버 검색광고 API 실측 월간 검색수(2026-09-19).
// "○○개인회생변호사" 는 생각보다 검색이 없다 — 전주개인회생변호사는 50회인데
// 전주개인회생은 2,040회다. 익산·군산은 "개인회생변호사" 형태가 아예 10회 미만이라 뺐다.
// 대신 그 지역에서 실제로 검색되는 "○○법무사" 를 안내 각도로 잡는다.
const KEYWORD = {
  jeonju: [
    '전주개인회생',        // 2,040
    '전주파산',            // 150
    '전주개인회생전문',    // 130
    '전주개인회생변호사',  // 50
  ],
  iksan: ['익산개인회생'],   // 250
  gunsan: ['군산개인회생'],  // 320
  // 2026-10-28 실측. 대전·광주는 전주보다 크다.
  // 2026-11-02 인구순 가중을 넣어 둘이 한 바퀴에 4편씩 받게 됐다.
  // 키워드가 하나뿐이면 같은 말이 네 번 반복되므로 변형을 같이 넣었다.
  // 변형은 작지만(250·220) 경쟁 글이 적어 한 편으로도 자리가 잡힌다.
  gwangju: [
    '광주개인회생',      // 1,550
    '광주개인파산',      //   220
  ],
  daejeon: [
    '대전개인회생',      // 2,870
    '대전개인회생전문',  //   250 — 자칭이 아닌 설명 각도로만. 검사가 막아 준다
    '대전회생',          //   120
  ],
  namwon: ['남원개인회생'],    // 65
  gimje: ['김제개인회생'],     // 45
  jeongeup: ['정읍개인회생'],  // 70
};

/**
 * 검색 수요는 큰데 우리가 자칭할 수 없는 키워드.
 *
 * 태앤규는 법무법인(변호사)이라 "법무사" 를 내세울 수 없다. 그래서 이 키워드는
 * 자칭이 아니라 **찾는 사람에게 설명하는 각도**로만 쓴다.
 * (예: "개인회생을 법무사에게 맡길 때와 변호사에게 맡길 때 무엇이 다른가")
 * 검색 의도를 그대로 받으면서 표기 문제도 생기지 않는다.
 */
// 실측(2026-09-19): 익산법무사 460 · 전주법무사 1,120 · 군산법무사 220 ·
//                   정읍법무사 100 · 남원법무사 70 · 고창법무사 60 · 법무사변호사차이 1,110
// 개인회생 검색어보다 큰 경우가 많다(익산법무사 460 > 익산개인회생 250).
const KEYWORD_INFORMATIONAL = {
  jeonju: '전주법무사',
  iksan: '익산법무사',
  gunsan: '군산법무사',
  gwangju: '광주법무사',
  daejeon: '대전법무사',   // 2,350 — 이 지역에서 가장 큰 말이다
  namwon: '남원법무사',    // 90
  gimje: '김제시법무사',   // 35
  jeongeup: '정읍법무사',  // 110
};

const CLAUDE = [
  'C:\\Users\\c\\AppData\\Local\\Microsoft\\WinGet\\Packages\\Anthropic.ClaudeCode_Microsoft.Winget.Source_8wekyb3d8bbwe\\claude.exe',
  'claude',
].find((p) => p === 'claude' || fs.existsSync(p));

const BANNED = ['면책 보장', '반드시 면책', '100%', '무조건', '확실히 탕감', '전액 탕감 보장'];

const stamp = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
function log(m) { const l = `[${stamp()}] ${m}`; console.log(l); try { fs.appendFileSync(LOG, l + '\n'); } catch { } }
const unlock = () => { try { fs.rmSync(LOCK); } catch { } };
function fail(m, d = '') {
  log('!! ' + m); if (d) log(String(d).slice(0, 700));
  try { fs.writeFileSync(DESK, `${stamp()}\ntaeandkyujeonju.com/blog 큐 보충 실패\n\n${m}\n\n${String(d).slice(0, 1200)}\n\n확인: node scripts/refill-queue.mjs --check\n`); } catch { }
  unlock(); process.exit(1);
}
const sleep = (ms) => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { } };
const len = (s) => [...String(s || '')].length;
const textOf = (h) => String(h || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
const addDays = (iso, n) => { const d = new Date(iso + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const TODAY = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);

const jsonSlugs = (dir) => (fs.existsSync(dir) ? new Set(fs.readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => f.replace(/\.json$/, ''))) : new Set());
const queueItems = () => (fs.existsSync(QUEUE) ? fs.readdirSync(QUEUE).filter((f) => f.endsWith('.json')) : []);

function validate(slug, known) {
  const f = path.join(QUEUE, `${slug}.json`);
  if (!fs.existsSync(f)) return [`${slug}.json 없음`];
  let d;
  try { d = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return [`${slug} JSON 오류: ${e.message}`]; }
  const e = [];
  for (const k of ['slug', 'title', 'description', 'lead', 'bodyHtml', 'faqs', 'related', 'publishAt']) {
    if (d[k] === undefined || d[k] === '' || d[k] === null) e.push(`${k} 없음`);
  }
  if (e.length) return e.map((x) => `${slug}: ${x}`);
  if (d.slug !== slug) e.push('slug 불일치');
  if (!REGION_RE.test(d.slug)) e.push('slug 지역 접두사 없음');
  if (len(d.title) > 50) e.push(`title 50자 초과(${len(d.title)})`);
  const desc = len(d.description);
  if (desc < 45 || desc > 160) e.push(`description ${desc}자(45~160)`);
  if (!Array.isArray(d.faqs) || d.faqs.length < 3) e.push('faqs 3개 미만');
  if (!Array.isArray(d.related) || d.related.length < 2) e.push('related 2개 미만');
  const bt = len(textOf(d.bodyHtml));
  if (bt < 2000) e.push(`본문 ${bt}자(최소 2000)`);
  const h2 = (String(d.bodyHtml).match(/<h2/g) || []).length;
  if (h2 < 4) e.push(`h2 ${h2}개(최소 4)`);
  if (!/class=['"]?(infographic|table-wrap|callout|warn)/.test(d.bodyHtml)) e.push('비주얼 블록 없음');
  // 그 글의 지역 키워드가 들어 있는지 본다.
  //
  // 예전엔 어떤 글이든 "전주개인회생" 을 요구했다. 지역을 셋으로 넓힌 뒤에도 이 줄이
  // 그대로 남아 있어서, 익산·군산 글이 전부 "전주개인회생 키워드 없음" 으로 반려됐다.
  // 보충이 며칠째 0건으로 끝났고 큐가 말라 발행이 멈췄다(2026-09-26 확인).
  // 지역별 키워드 표를 그대로 쓴다 — 표를 늘리면 검사도 같이 따라온다.
  const region = (String(d.slug).match(REGION_RE) || [])[1];
  const wanted = KEYWORD[region] || [];
  const haystack = String(d.bodyHtml) + d.title;
  if (wanted.length && !wanted.some((k) => haystack.includes(k))) {
    e.push(`${region} 지역 키워드 없음 (${wanted.join('/')} 중 하나는 있어야 합니다)`);
  }
  for (const w of BANNED) if (String(d.bodyHtml).includes(w) || String(d.title).includes(w)) e.push(`금지표현: ${w}`);

  // '개인회생전문' 은 대한변협 전문분야 등록 명칭이 아니다.
  // 검색어로는 쓰되(전주개인회생전문 월 130회) 자칭으로 쓰면 광고규정 문제가 된다.
  // "전문변호사" 라는 말을 만들어 쓰는 것과, 저희를 전문이라고 칭하는 문장을 막는다.
  if (haystack.includes('전문변호사')) e.push("'전문변호사' 표기 금지 (등록 분야 명칭이 아닙니다)");
  if (/(저희|태앤규|법무법인)[^.]{0,20}개인회생전문/.test(haystack)
    || /개인회생전문[^.]{0,10}(법무법인|태앤규|입니다)/.test(haystack)) {
    e.push("'개인회생전문' 을 자칭으로 썼습니다 (찾는 사람에게 설명하는 각도로만 쓸 수 있습니다)");
  }
  if (known.titles.has(d.title)) e.push('제목 중복');
  for (const r of d.related || []) {
    const m = String(r.href || '').match(/^\/blog\/(.+?)\/?$/);
    if (!m) { e.push(`related href 형식: ${r.href}`); continue; }
    if (!known.published.has(m[1]) && !known.newSlugs.has(m[1])) e.push(`related 없는 글: ${r.href}`);
  }
  return e.map((x) => `${slug}: ${x}`);
}

function prompt(batch, known) {
  const recent = [...known.titles].slice(-40).map((t) => `- ${t}`).join('\n');
  const rows = batch.map((b) => `- 지역: ${b.region} / 타깃 키워드: ${b.keyword} / slug 접두사: ${b.region}- / publishAt: ${b.publishAt}`).join('\n');
  const relatable = [...known.published].slice(-40).map((s) => `/blog/${s}`).join('\n');
  return `너는 법무법인 태앤규(전주)의 전주개인회생 칼럼을 쓴다. taeandkyujeonju.com/blog 예약 큐에 ${batch.length}건을 채운다.

## 먼저 읽을 것
- AUTHORING.md — "★ 품질 상향 기준", 초안 JSON 형식, 비주얼 스니펫
- content/topic-bank.json — 주제 후보. content/drafts 에 이미 있는 slug 주제는 피한다.
  **angle 끝에 숫자가 적힌 주제를 먼저 쓴다.** 그 숫자는 네이버 검색광고 실측 월간 검색수다.
  배정표는 순서대로 쌓여 있어서 그냥 앞에서 꺼내면 큰 주제가 몇 주 뒤에나 나온다.
  지금 비어 있는 큰 말(2026-11-18 확인):
    개인회생신청자격 21,730 · 신속채무조정 14,480 · 지급명령신청 13,280 ·
    채권추심 12,760 · 채무조정제도 11,240 · 개인파산신청자격 8,500
  이 말들은 지역을 안 붙여도 된다 — 사람들은 변호사를 찾기 전에 절차를 먼저 검색한다.
  제목에 그 말을 띄어쓰기 없이 넣고, 배정된 지역은 본문에서 관할로 다룬다.

## 이번에 쓸 초안 (각 줄이 파일 하나: content/queue/<slug>.json)
${rows}

## "전주개인회생전문" 이 타깃 키워드일 때 (표기 주의)
검색어라서 쓰는 말이고, **우리를 전문이라고 칭하는 말이 아니다.**
'개인회생전문' 은 대한변협 전문분야 등록 명칭이 아니므로 자칭하면 광고규정 문제가 된다.
- "저희는 전주개인회생전문" 같은 자칭 금지.
- 대신 **찾는 사람에게 설명하는 각도**로만 쓴다. 법무사 키워드를 쓰는 방식과 같다.
  좋은 예: "전주개인회생전문 찾으실 때 무엇을 확인하셔야 하는지"
  나쁜 예: "전주개인회생전문 법무법인 태앤규입니다"
- 제목·본문 어디에도 "전문변호사" 라는 말을 만들어 쓰지 않는다.

## 형식 (category·keyword 필드는 없다)
{ "slug": "<지역>-...", "publishAt": "<위 날짜>", "date": "<위 날짜>",
  "title": "<타깃 키워드>로 시작, 50자 이하", "description": "45~160자",
  "lead": "결론부터 한두 문장", "bodyHtml": "<p>..</p><h2>..</h2>..",
  "faqs":[{"q","a"}x3], "related":[{"href":"/blog/<실제 슬러그>","label"}x2] }

## 품질(발행일 validate-content-quality 를 통과해야 하니 미리 지킨다)
- 본문 텍스트 2,400~3,000자. <h2> 5~6개(질문형, 첫 문단은 요지부터).
- 비주얼 2종 이상을 bodyHtml 에 반드시 넣는다(class 이름 유지):
  · <div class="callout"><span class="label">핵심</span><p>내용</p></div>
  · <div class="warn"><span class="label">주의</span><p>내용</p></div>
  · <div class="table-wrap"><table>...</table></div>
  · <div class="infographic">...</div> (svg 속성만 홑따옴표)
- 도입부는 상담에서 겪는 구체적 장면 하나로. 짧은 문단(1~2문장), 모바일 가독성 우선.
- **위에 배정된 "타깃 키워드" 를 제목과 본문에 쓴다**(자연스럽게 4~8회, 스터핑 금지).
  익산 글에 전주 키워드를 반복하지 말 것 — 지역마다 노리는 검색어가 다르다.
- **제목 접미사도 그 지역으로 맞춘다.** 기존 글은 군산 글인데도 제목이
  "｜전주개인회생변호사" 로 끝나 군산 검색어가 희석됐다.
  익산 글은 "｜익산개인회생변호사", 군산 글은 "｜군산개인회생변호사" 로 끝낸다.
- **배정된 지역의 사정을 실제로 쓴다.** 지역명만 갈아 끼운 같은 글이면 검색엔진이
  대량생성으로 보고 걸러낸다. 관할과 동선을 구체적으로 적는다.
  · 전주 → 전주지방법원 (전주회생법원 아님)
  · 익산 → 전주지방법원 군산지원
  · 군산 → 전주지방법원 군산지원
  · 남원 → 전주지방법원 남원지원
  · 정읍 → 전주지방법원 정읍지원
  · 김제 → 전주지방법원 (김제는 별도 지원이 없다)
  · **광주 → 광주지방법원** (전주지방법원이 아니다. 전북이 아니라 광주광역시다)
  · **대전 → 대전지방법원** (대전은 충청권이다. 전주 관할로 쓰면 틀린 글이 된다)
- **"법무사" 를 자칭하지 않는다.** 태앤규는 법무법인(변호사)이다.
  다만 "○○법무사" 로 검색해 들어오는 사람이 많으므로, 그 표현이 어울리는 주제라면
  **비교·안내 각도**로 다룬다 — 개인회생을 법무사에게 맡길 때와 변호사에게 맡길 때
  대리 범위·비용·법정 대응이 어떻게 다른지 사실만 적는다. 어느 한쪽을 깎아내리지 않는다.
- 면책·탕감 보장이나 단정 표현 금지.
- related 는 아래 "실제 존재하는 글" 에서만 고른다(깨진 링크 금지):
${relatable}
- slug 은 영문 소문자·하이픈, 지역 접두사 필수, 날짜 붙이지 말 것. 기존과 중복 금지.

## 기존 제목(겹치지 않게)
${recent}

## 하지 말 것
- render/git/build 등 명령 실행 금지. content/queue 의 JSON 만 쓴다. 기존 파일 수정 금지.

다 쓰면 파일명만 한 줄씩 출력하고 끝내라.`;
}

function runClaude(text) {
  for (let t = 1; t <= 3; t += 1) {
    const res = spawnSync(CLAUDE, ['-p', text, '--permission-mode', 'acceptEdits', '--allowedTools', 'Read,Write,Glob,Grep'],
      { cwd: ROOT, encoding: 'utf8', timeout: BATCH_TIMEOUT, maxBuffer: 64 * 1024 * 1024, windowsHide: true });
    if (!res.error && res.status === 0) return res;
    const why = String(res.stderr || res.stdout || res.error?.message || '').trim().slice(-300);
    log(`  !! claude 호출 실패 (${res.status ?? 'error'}) ${t}/3 — ${why}`);
    if (t < 3) { log('  60초 쉬었다가 다시'); sleep(60000); }
  }
  return null;
}

const argv = process.argv.slice(2);
const CHECK = argv.includes('--check');
const GIT = argv.includes('--git');
const fi = argv.indexOf('--force');
const FORCE = fi >= 0 ? Math.max(1, Math.min(MAX_ADD, Number(argv[fi + 1]) || 1)) : 0;
const git = (a) => execFileSync('git', a, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

fs.mkdirSync(QUEUE, { recursive: true });

// 원격을 세기 전에 먼저 반영한다.
// 예전에는 큐를 센 뒤 "보충 불필요"로 조기 종료한 다음에야 당겨왔다. 그래서 보충이 필요 없는
// 날에는 로컬이 영영 뒤처지고, publish-queue 가 매일 원격에서 한 편씩 빼가는데도 로컬 큐 개수는
// 그대로라 기준 미만으로 내려가질 않았다. 실제 큐가 0이 될 때까지 보충이 한 번도 안 돈다.
if (GIT) {
  try { git(['fetch', 'origin', 'main']); git(['merge', '--ff-only', 'origin/main']); log('원격 반영'); }
  catch (e) { fail('원격과 갈라짐', String(e.stdout || e.message)); }

  // 추적되지 않은 큐 파일이 남아 있으면 먼저 올린다.
  //
  // 발행은 "원격에 있는" 큐를 꺼내 쓴다. 그런데 이 스크립트는 로컬 파일을 세므로,
  // 파일이 git 에 안 올라가 있으면 로컬만 7편이고 원격은 0편인 상태가 된다.
  // 그러면 "7편 있음 → 보충 불필요" 로 끝나고, 원격은 빈 채로 발행이 멈춘다.
  // 2026-09-15~18 에 실제로 나흘간 이렇게 멈췄다. 로그에는 아무 이상도 안 보였다.
  try {
    const stray = git(['ls-files', '--others', '--exclude-standard', '--', 'content/queue'])
      .split('\n').map((s) => s.trim()).filter(Boolean);
    if (stray.length) {
      log(`!! 추적되지 않은 큐 ${stray.length}편 발견 — 먼저 올립니다`);
      git(['add', '--', 'content/queue']);
      git(['-c', 'core.autocrlf=false', 'commit', '-q', '-m', `큐 누락분 ${stray.length}편 올림`]);
      git(['push', '-q', 'origin', 'main']);
      log('   올림 완료');
    }
  } catch (e) {
    fail('추적되지 않은 큐를 올리지 못했습니다', String(e.stdout || e.message));
  }
}

let qn = queueItems().length;
log(`─── 큐 점검 (KST ${TODAY}) ─── 큐 ${qn}편 · 발행(초안) ${jsonSlugs(DRAFTS).size}편`);
/**
 * 배정표가 마르기 전에 알린다.
 *
 * 지금까지는 다 쓴 뒤에야 알 수 있었다. 주제가 떨어지면 보충은 실패가 아니라
 * "쓸 주제 없음" 으로 조용히 끝나 알림이 안 뜬다. 2026-10-28 에 확인해 보니
 * 남은 주제가 6편(사흘치)뿐이었다. 바닥나고 나서 알면 이미 발행이 끊긴 뒤다.
 */
{
  const bank = JSON.parse(fs.readFileSync(path.join(ROOT, 'content', 'topic-bank.json'), 'utf8'));
  // queueItems() 는 파일명 배열을 준다(내용이 아니다).
  const done = new Set([...jsonSlugs(DRAFTS), ...queueItems().map((f) => f.replace(/\.json$/, ''))]);
  const left = (bank.topics || []).filter((t) => !done.has(t.slug)).length;
  log(`배정표 남은 주제 ${left}편`);
  const BANK_LEFT = left;
  // 2026-12-25 중앙 감시(publish-watch)가 읽는 숫자. 20개 밑이면 알린다.
  try {
    fs.writeFileSync(path.join(ROOT, '.bank-left'),
      JSON.stringify({ left: BANK_LEFT, at: new Date().toISOString() }) + '\n');
  } catch { }
  if (left < 12) {       // 평일 2편 기준 6영업일
    log(`!! 배정표가 ${left}편뿐입니다 — content/topic-bank.json 에 주제를 더 넣어야 합니다`);
    try {
      fs.writeFileSync(path.join(process.env.USERPROFILE || '', 'Desktop', '전주개인회생_주제부족.txt'),
        `${stamp()}\ntaeandkyujeonju.com 칼럼 배정표가 ${left}편뿐입니다.\n\n`
        + `평일 2편이면 ${Math.floor(left / 2)}영업일 뒤 발행이 끊깁니다.\n`
        + `content/topic-bank.json 의 topics 에 주제를 추가해 주세요.\n`);
    } catch { }
  } else {
    try { fs.rmSync(path.join(process.env.USERPROFILE || '', 'Desktop', '전주개인회생_주제부족.txt')); } catch { }
  }
}

if (CHECK) {
  queueItems().sort().forEach((f) => { const d = JSON.parse(fs.readFileSync(path.join(QUEUE, f), 'utf8')); console.log(`  ${d.publishAt}  ${d.title}`); });
  process.exit(0);
}
let need = FORCE || (qn < THRESHOLD ? Math.min(MAX_ADD, TARGET - qn) : 0);
if (need <= 0) { log(`큐 ${qn}편 — 보충 불필요(기준 ${THRESHOLD})`); process.exit(0); }
if (fs.existsSync(LOCK)) { if (Date.now() - fs.statSync(LOCK).mtimeMs < BATCH_TIMEOUT * 2) { log('이미 실행 중'); process.exit(0); } unlock(); }
fs.writeFileSync(LOCK, stamp());

const existAt = queueItems().map((f) => JSON.parse(fs.readFileSync(path.join(QUEUE, f), 'utf8')).publishAt).sort();
let base = existAt.length ? existAt[existAt.length - 1] : addDays(TODAY, -1);
const known = { published: new Set([...jsonSlugs(DRAFTS)]), titles: new Set(), newSlugs: new Set() };
queueItems().forEach((f) => { try { known.titles.add(JSON.parse(fs.readFileSync(path.join(QUEUE, f), 'utf8')).title); known.published.add(f.replace(/\.json$/, '')); } catch {} });

/**
 * 이미 쓴 키워드를 세어 가장 적게 쓴 것부터 배정한다.
 * 순서대로만 돌리면 새로 넣은 지역 키워드가 뒤로 밀려 한동안 한 편도 안 나온다.
 * 초안에는 keyword 필드가 없으므로 본문에서 직접 센다.
 */
function keywordUsage() {
  const used = new Map();
  const all = Object.values(KEYWORD).flat();
  for (const dir of [DRAFTS, QUEUE]) {
    let files = [];
    try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')); } catch { }
    for (const f of files) {
      let text = '';
      try {
        const d = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
        text = `${d.title ?? ''} ${d.description ?? ''}`;
      } catch { continue; }
      // 제목·설명에 들어간 것만 센다. 본문 언급까지 세면 전주 키워드가 모든 글에 잡힌다.
      for (const k of all) if (text.includes(k)) used.set(k, (used.get(k) ?? 0) + 1);
    }
  }
  return used;
}

const usage = keywordUsage();
const pickKeyword = (region) => {
  const pool = KEYWORD[region];
  let best = pool[0];
  for (const k of pool) if ((usage.get(k) ?? 0) < (usage.get(best) ?? 0)) best = k;
  usage.set(best, (usage.get(best) ?? 0) + 1);
  return best;
};

// 2026-10-10 평일에만 하루 2편으로 바꿨다.
// 주말은 상담 문의가 거의 없어 그날 올린 글은 묻힌다. 같은 편수를 평일에 몰아 넣는다.
const PER_DAY = 2;
const isWeekend = (iso) => [0, 6].includes(new Date(`${iso}T00:00:00Z`).getUTCDay());
const nextWeekday = (iso) => { let d = addDays(iso, 1); while (isWeekend(d)) d = addDays(d, 1); return d; };

const batch = [];
let day = base;
let slotsToday = 0;
for (let i = 0; i < need; i += 1) {
  if (slotsToday === 0 || slotsToday >= PER_DAY) { day = nextWeekday(day); slotsToday = 0; }
  slotsToday += 1;
  const region = REGION_PLAN[i % REGION_PLAN.length];
  batch.push({ region, keyword: pickKeyword(region), publishAt: day });
}
log(`${need}건 보충 시작 → ${batch[0].publishAt} ~ ${batch[batch.length - 1].publishAt}`);
log('배정 키워드: ' + batch.map((b) => `${b.region}=${b.keyword}`).join(', '));

const written = [];
for (let i = 0; i < batch.length; i += 3) {
  const group = batch.slice(i, i + 3);
  let ok = false;
  for (let attempt = 0; attempt <= RETRY; attempt += 1) {
    if (attempt) log(`  재작성 ${attempt}회차`);
    const before = new Set(queueItems());
    if (!runClaude(prompt(group, known))) fail('claude 세 번 실패(사용량 한도로 보임)', `여기까지 ${written.length}건 반영`);
    const added = queueItems().filter((f) => !before.has(f));
    if (!added.length) { log('  !! 새 파일 없음'); continue; }
    added.forEach((f) => known.newSlugs.add(f.replace(/\.json$/, '')));
    const errs = added.flatMap((f) => validate(f.replace(/\.json$/, ''), known));
    if (!errs.length) { added.forEach((f) => { const d = JSON.parse(fs.readFileSync(path.join(QUEUE, f), 'utf8')); known.titles.add(d.title); known.published.add(f.replace(/\.json$/, '')); written.push(f.replace(/\.json$/, '')); }); ok = true; break; }
    log('  !! 규격 불통과: ' + errs.slice(0, 4).join(' / '));
    added.forEach((f) => { try { fs.rmSync(path.join(QUEUE, f)); known.newSlugs.delete(f.replace(/\.json$/, '')); } catch {} });
  }
  if (!ok) fail('규격을 통과하지 못했습니다', `여기까지 ${written.length}건 반영`);
  try { fs.writeFileSync(LOCK, stamp()); } catch {}
  log(`  통과 ${group.length}건 — 누적 ${written.length}`);
}
log(`─── 보충 완료 · ${written.length}건 ───`);
written.forEach((s) => log(`   ${s}`));
if (GIT && written.length) {
  try {
    git(['add', 'content/queue']);
    git(['-c', 'user.name=publish-bot', '-c', 'user.email=bot@auto.local', 'commit', '-m', `큐 보충: 전주개인회생 칼럼 ${written.length}건`]);
    git(['push', 'origin', 'main']);
    log('GitHub 푸시 완료 — publish-queue 가 매일 1건 발행');
  } catch (e) { fail('푸시 실패(큐는 로컬에 있음)', String(e.stdout || e.message)); }
}
try { if (fs.existsSync(DESK)) fs.rmSync(DESK); } catch {}
unlock();
