'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const provider = require('../src/providers/varzesh3');
const { getMatchesByDate } = require('../src/services/dailyMatchService');
const { ProviderRequestError } = require('../src/providers/varzesh3/httpClient');
const date = '2026-12-20';
const now = () => Date.parse(date + 'T12:00:00Z');
const entry = (id, utcTime, status) => ({
  match: { id, utcTime, status, host: { id: 11, name: 'Home' }, guest: { id: 12, name: 'Away' },
    goals: { host: 2, guest: 1 }, isLive: status === 2 },
  date: {}, round: 'Week 12'
});
test('recent schedule peek is bounded, isolated, and never starts fetches', async () => {
  let clock = 0, calls = 0;
  const cache = provider.createSeasonDataCache({ now: () => clock, fetchMatches: async () => {
    calls++; return { matches: [entry(1,date+'T15:00:00Z',1)] };
  } });
  assert.equal(cache.peekRecentMatches('varzesh3',3,902037,100),null);
  await cache.getMatches('varzesh3',3,902037);
  clock = 99;
  cache.peekRecentMatches('varzesh3','3','902037',100).matches.pop();
  assert.equal(cache.peekRecentMatches('varzesh3',3,902037,100).matches.length,1);
  clock = 101;
  assert.equal(cache.peekRecentMatches('varzesh3',3,902037,100),null);
  assert.equal(calls,1);
});
test('outage or empty daily feed falls back to recent scoped fixtures without scores or live claims', async t => {
  provider.clearSeasonDataCache();
  t.after(() => provider.clearSeasonDataCache());
  let calls = 0;
  t.mock.method(provider,'fetchSeasonMatches',async () => {
    calls++;
    return { matches: [
      entry(101,date+'T10:00:00Z',7),
      entry(102,date+'T11:00:00Z',2),
      entry(103,date+'T16:00:00Z',1),
      entry(104,date+'T21:00:00Z',1)
    ] };
  });
  const daily = t.mock.method(provider,'getFreshLivescoreByOffset',async () => { throw new ProviderRequestError('timeout'); });
  await assert.rejects(getMatchesByDate(date,{now}), /Provider unavailable/);
  await provider.getSeasonMatches(3,902037);
  for (const empty of [false,true]) {
    if (empty) daily.mock.mockImplementation(async()=>[]);
    const result = await getMatchesByDate(date,{now});
    assert.equal(result.groups.length,1);
    assert.equal(result.groups[0].competition.key,'premier_league');
    assert.equal(result.errors[0].code,'cached_schedule');
    const matches = result.groups[0].matches;
    assert.deepEqual(matches.map(m=>m.status),['pending_result','pending_result','upcoming']);
    for (const m of matches) {
      assert.equal(m.is_live,false);
      assert.equal(m.is_finished,false);
      assert.equal(m.home_score,null);
      assert.equal(m.away_score,null);
      assert.equal(m.external_match_id,undefined);
      assert.ok(m.warnings.includes('cached_schedule_unverified'));
    }
  }
  daily.mock.mockImplementation(async()=>[{...entry(105,date+'T16:00:00Z',1).match,
    startOnUtc:date+'T16:00:00Z',provider_league_id:3,provider_sport:1}]);
  const recovered=await getMatchesByDate(date,{now});
  assert.equal(recovered.groups[0].matches.length,1);
  assert.equal(recovered.errors.length,0);
  assert.equal(calls,1);
});
test('slow background refresh does not block or expose expired live scores', async () => {
  let clock = 0, calls = 0, release;
  const cache = provider.createLivescoreCache({
    now: () => clock, ttlMs: 10000, waitMs: 5,
    fetchMatches: () => { calls++; return new Promise(resolve => { release = resolve; }); }
  });
  await Promise.all([1, 2].map(() => assert.rejects(cache.getFast(), {kind:'warming'})));
  assert.equal(calls,1);
  clock = 15000;
  release([{id:1,isLive:true}]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await cache.getFast())[0].id,1);
  clock = 25001;
  await assert.rejects(cache.getFast(), {kind:"warming"});
  assert.equal(calls,2);
  release([]);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(await cache.getFast(),[]);
  cache.clear();
});
test('extracts the selected day from rendered website data when the API snapshot is stale', () => {
  const league=[{id:3,sport:1,dates:[{matches:[{id:77,startOnUtc:'2026-12-21T12:00:00Z',isLive:true}]}]}];
  const text=JSON.stringify({title:'امروز',selected:true,_links:[],id:3,dataFetched:true,leagues:league});
  const html='<script>self.__next_f.push([1,'+JSON.stringify(text)+'])</script>';
  assert.deepEqual(provider.todayLeaguesFromHtml(html),league);
  assert.throws(()=>provider.todayLeaguesFromHtml('<html></html>'), /Varzesh3 request failed/);
});

test('cold and expired daily readers join a quick live refresh immediately', async () => {
  let clock = 0, calls = 0;
  const cache = provider.createLivescoreCache({
    now: () => clock, ttlMs: 10000,
    fetchMatches: async () => [{ id: ++calls, isLive: true }]
  });
  for (const id of [1, 2]) {
    const [a,b] = await Promise.all([cache.getFast(), cache.getFast()]);
    assert.deepEqual(a, [{id, isLive:true}]);
    assert.deepEqual(a,b);
    assert.notEqual(a,b);
    clock += 15000;
  }
  assert.equal(calls,2);
});
