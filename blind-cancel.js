// ブラインド注文のキャンセル時に、関連するブラインドデータ（結果・回答・フライト状態）を削除する共通処理。
//   BlindCancel.purge(db, batchId, groupIds) → Promise<{results, guesses, flight}>
//   - blindResults : batchId 一致（batchId が無い古いデータは groupId 一致）
//   - blindGuesses : batchId 一致
//   - blindFlights : doc(batchId)
// 削除内容は writeJournal（あれば）に記録する。
(function(global){
  async function purge(db, batchId, groupIds){
    var refs = [];   // {ref, col, id, before}
    var seen = {};
    function add(col, d){
      var key = col + '/' + d.id;
      if (seen[key]) return; seen[key] = 1;
      refs.push({ ref: d.ref, col: col, id: d.id, before: d.data ? d.data() : null });
    }
    if (batchId) {
      var r = await db.collection('blindResults').where('batchId', '==', batchId).get();
      r.forEach(function(d){ add('blindResults', d); });
      var g = await db.collection('blindGuesses').where('batchId', '==', batchId).get();
      g.forEach(function(d){ add('blindGuesses', d); });
      var f = await db.collection('blindFlights').doc(batchId).get();
      if (f.exists) add('blindFlights', f);
    }
    var gids = (groupIds || []).filter(Boolean);
    for (var i = 0; i < gids.length; i += 10) {
      var chunk = gids.slice(i, i + 10);
      var s = await db.collection('blindResults').where('groupId', 'in', chunk).get();
      s.forEach(function(d){ add('blindResults', d); });
    }
    for (var j = 0; j < refs.length; j += 400) {
      var b = db.batch();
      refs.slice(j, j + 400).forEach(function(x){ b.delete(x.ref); });
      await b.commit();
    }
    if (typeof global.writeJournal === 'function') {
      refs.forEach(function(x){ try { global.writeJournal('delete', x.col, x.id, x.before, null); } catch (e) {} });
    }
    var cnt = { results: 0, guesses: 0, flight: 0 };
    refs.forEach(function(x){ if (x.col === 'blindResults') cnt.results++; else if (x.col === 'blindGuesses') cnt.guesses++; else cnt.flight++; });
    return cnt;
  }
  global.BlindCancel = { purge: purge };
})(window);
