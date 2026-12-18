import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeSnapshot, createMemoryIndex, tokenize, formatOverview, formatStats, SNAPSHOT_LIMITS } from '../lib/memory-index.mjs';

const entries = [
  { id: 'e-yoga', date: '2026-09-02', text: '那天失眠到三点，第二天决定报瑜伽课', summary: '失眠后决定报瑜伽课', mood: '疲惫', tags: ['睡眠', '运动'] },
  { id: 'e-mom', date: '2026-11-20', text: '给妈妈打了电话，她说家里的桂花开了', summary: '和妈妈通话', mood: '开心', tags: ['家人'] },
  { id: 'e-run', date: '2026-12-10', text: '今天跑了五公里', summary: '跑步五公里', mood: '平静', tags: ['运动'] },
  { id: 'e-work', date: '2026-12-14', text: '加班到十点', summary: '加班', mood: '疲惫', tags: ['工作'] },
];
const diaries = [
  { id: 'd-qd', date: '2026-10-03', title: '国庆', text: '去了青岛。'.repeat(30) + '在栈桥边吃了一碗海鲜面，想起小时候和爸爸来过。', summary: '青岛之行', mood: '开心', tags: ['旅行'] },
  { id: 'd-empty', date: '2026-10-10', title: '', text: '', summary: '', tags: [] },
];
const todos = [
  { id: 't-1', text: '预约体检', done: false },
  { id: 't-2', text: '续费健身房', done: false },
  { id: 't-3', text: '寄明信片', done: true },
];
const today = '2026-12-16';
const index = () => createMemoryIndex({ entries, diaries, todos });

test('tokenize: Han runs become character bigrams, other scripts stay whole', () => {
  assert.deepEqual(tokenize('失眠那晚 DeepSeek 42'), ['失眠', '眠那', '那晚', 'deepseek', '42']);
  assert.deepEqual(tokenize('跑'), ['跑']);
  assert.deepEqual(tokenize(null), []);
});

test('normalizeSnapshot caps sizes and drops empty or malformed items', () => {
  const snapshot = normalizeSnapshot({
    entries: [
      ...Array.from({ length: SNAPSHOT_LIMITS.entries + 5 }, (_, i) => ({ id: `e${i}`, text: 'x' })),
      { id: 'empty', text: '   ', summary: '' },
      null,
      'not an object',
    ],
    diaries: [...diaries, { id: 'd-long', text: '长'.repeat(SNAPSHOT_LIMITS.diaryChars + 10) }],
    todos: [...todos, { text: '' }, { text: 'x'.repeat(500) }, 'junk'],
  });
  assert.equal(snapshot.entries.length, SNAPSHOT_LIMITS.entries);
  assert.equal(snapshot.diaries.length, 2, 'the empty diary is dropped, the long one is kept and clipped');
  assert.equal(snapshot.diaries.at(-1).text.length, SNAPSHOT_LIMITS.diaryChars);
  assert.equal(snapshot.todos.length, 4);
  assert.equal(snapshot.todos.at(-1).text.length, SNAPSHOT_LIMITS.todoChars);
  assert.deepEqual(normalizeSnapshot().entries, []);
  assert.deepEqual(normalizeSnapshot({ entries: 'x' }).entries, []);
});

test('search ranks matches by field weight: tags and summaries beat body text', () => {
  const { search } = index();
  const yoga = search({ query: '瑜伽' }).records;
  assert.equal(yoga[0].id, 'e-yoga');
  assert.equal(yoga.length, 1);

  // Both carry the 运动 tag with equal weight, so the newer record sorts first.
  const sport = search({ query: '运动', today }).records;
  assert.deepEqual(sport.map((r) => r.id), ['e-run', 'e-yoga']);
});

test('search finds details that only exist deep inside a diary body', () => {
  const { search } = index();
  const hit = search({ query: '海鲜面' }).records[0];
  assert.equal(hit.id, 'd-qd');
  assert.equal(hit.kind, 'diary');
  assert.equal(hit.title, '国庆');
});

test('search returns a snippet around the match and respects limit', () => {
  const { search } = index();
  const [hit] = search({ query: '桂花' }).records;
  assert.equal(hit.id, 'e-mom');
  assert.match(hit.snippet, /桂花/);
  assert.equal(search({ query: '运动' }).records.length, 2);
  assert.equal(search({ query: '运动', limit: 1 }).records.length, 1);
  assert.equal(search({ query: '运动', limit: 99 }).records.length, 2);
});

test('search filters by mood, tag and date range', () => {
  const { search } = index();
  assert.deepEqual(search({ mood: '疲惫' }).records.map((r) => r.id), ['e-work', 'e-yoga']);
  assert.deepEqual(search({ tag: '运动' }).records.map((r) => r.id).sort(), ['e-run', 'e-yoga']);
  assert.deepEqual(search({ query: '', tag: '#家人' }).records.map((r) => r.id), ['e-mom']);
  assert.deepEqual(search({ since: '2026-12-01' }).records.map((r) => r.id), ['e-work', 'e-run']);
  assert.deepEqual(search({ until: '2026-09-30' }).records.map((r) => r.id), ['e-yoga']);
  assert.deepEqual(search({ query: '打了电话', since: '2026-12-01' }).records, []);
});

test('search prefers records covering more of the query and breaks ties by recency', () => {
  const { search } = index();
  // "报瑜伽课" covers 报瑜/瑜伽/伽课, which only the September record matches.
  assert.equal(search({ query: '报瑜伽课' }).records[0].id, 'e-yoga');
  const work = search({ query: '加班 工作' }).records;
  assert.equal(work[0].id, 'e-work');
  // Recency only breaks ties: a weaker but newer match stays behind a stronger older one.
  const sleepy = search({ query: '失眠', today }).records;
  assert.deepEqual(sleepy.map((r) => r.id), ['e-yoga']);
  const tired = search({ query: '疲惫', today }).records;
  assert.deepEqual(tired.map((r) => r.id), ['e-work', 'e-yoga']);
});

test('search with no hits returns an empty list', () => {
  assert.deepEqual(index().search({ query: '量子物理' }), { records: [], total: 0 });
});

test('readRecords returns full text, bounded, and reports missing ids', () => {
  const ix = index();
  const out = ix.readRecords({ entryIds: ['e-yoga', 'ghost'], diaryIds: ['d-qd'] });
  assert.deepEqual(out.missing, ['ghost']);
  assert.deepEqual(
    out.records.map((r) => r.id),
    ['e-yoga', 'd-qd'],
    'entries first, then diaries'
  );
  assert.equal(out.records[0].text, entries[0].text);
  // A diary id passed as an entry id is simply not found there.
  assert.deepEqual(ix.readRecords({ entryIds: ['d-qd'] }).missing, ['d-qd']);
  const both = ix.readRecords({ diaryIds: ['d-qd'] });
  assert.match(both.records[0].text, /海鲜面/);
  assert.equal(both.records[0].title, '国庆');
  assert.deepEqual(ix.readRecords({ entryIds: Array.from({ length: 20 }, (_, i) => `e${i}`) }).records, []);
  assert.deepEqual(ix.readRecords({}).records, []);
});

test('listTodos splits open and done', () => {
  const ix = index();
  assert.deepEqual(ix.listTodos().todos.map((t) => t.id), ['t-1', 't-2']);
  assert.deepEqual(ix.listTodos({ status: 'done' }).todos.map((t) => t.id), ['t-3']);
  assert.equal(ix.listTodos({ status: 'all' }).todos.length, 3);
  assert.equal(ix.listTodos({ status: 'weird' }).openCount, 2);
});

test('overview summarises the recent window and falls back to the latest record', () => {
  const ix = index();
  const recent = ix.overview({ days: 7, today });
  assert.deepEqual(recent.recent.map((r) => r.date), ['2026-12-14', '2026-12-10']);
  assert.deepEqual(recent.moodCounts, { 疲惫: 1, 平静: 1 });
  assert.deepEqual(recent.openTodos, ['预约体检', '续费健身房']);

  const quiet = ix.overview({ days: 7, today: '2027-03-01' });
  assert.equal(quiet.recent.length, 0);
  assert.equal(quiet.latest.date, '2026-12-14');
  assert.match(quiet.latest.summary, /加班/);

  const empty = createMemoryIndex({}).overview({ days: 7, today });
  assert.equal(empty.latest, null);
  assert.match(formatOverview(empty), /还没有任何记录/);
});

test('formatOverview and formatStats render the blocks used in the system prompt', () => {
  const ix = index();
  const text = formatOverview(ix.overview({ days: 7, today }));
  assert.match(text, /【近 7 天概览】（截至 2026-12-16）/);
  assert.match(text, /- 12-14 \[疲惫\] 加班/);
  assert.match(text, /情绪分布：疲惫 1、平静 1/);
  assert.match(text, /【未完成待办】\n- 预约体检\n- 续费健身房/);
  assert.equal(formatStats(ix.stats()), '【记录范围】2026-09-02 至 2026-12-14，共 4 条随手记、1 篇日记、2 件未完成待办。');
});
