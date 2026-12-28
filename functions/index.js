// firebase-functions v6ではトップレベルがv2 APIのため、v1 APIを明示的に読み込む
const functions = require('firebase-functions/v1');
const admin = require('firebase-admin');
const { defineSecret } = require('firebase-functions/params');
admin.initializeApp();

const db = admin.firestore();
const auth = admin.auth();

// ── Stripe（決済） ────────────────────────────────────────────────
// stripeWebhook / createStripeCustomer 用のシークレット。値はGCP側で設定済み。
const stripeSecretKey = defineSecret('STRIPE_SECRET_KEY');
const stripeWebhookSecret = defineSecret('STRIPE_WEBHOOK_SECRET');
// テキーラニュース自動収集用（Grok / xAI）。値はGCP Secret Manager に XAI_API_KEY として設定する。
const xaiApiKey = defineSecret('XAI_API_KEY');
// StripeのPrice ID → 会員グレード対応
const PRICE_GRADE_MAP = {
  'price_1TUegc1PL3PJaVpo3Hc1vuH6': 1,
  'price_1TUei41PL3PJaVpoiiQn3Or0': 2,
};

// ── roleをCustom Claimsに設定 ──────────────────────────────────
// Firestoreのmembers/{memberId}.roleをCustom Claimsに同期する
exports.setCustomClaims = functions.region('asia-northeast1')
  .firestore.document('members/{memberId}')
  .onWrite(async (change, context) => {
    const data = change.after.exists ? change.after.data() : null;
    if (!data) return null;

    const role = data.role || null;
    const authUid = data.authUid || null;
    if (!authUid) return null;

    try {
      const currentUser = await auth.getUser(authUid);
      const currentClaims = currentUser.customClaims || {};
      if (currentClaims.role === role) return null; // 変更なし

      await auth.setCustomUserClaims(authUid, { role: role });
      console.log(`Set role=${role} for uid=${authUid} (memberId=${context.params.memberId})`);
    } catch (e) {
      console.error('setCustomClaims error:', e);
    }
    return null;
  });

// ── members.email 変更を memberIndex に同期（会員IDログインの解決用） ──
// memberIndexはスタッフ限定書き込みのため、会員本人のメール変更確定時は
// このトリガーがサーバー権限で反映する
exports.syncMemberIndex = functions.region('asia-northeast1')
  .firestore.document('members/{memberId}')
  .onWrite(async (change, context) => {
    const after = change.after.exists ? change.after.data() : null;
    if (!after) return null;
    const before = change.before.exists ? change.before.data() : {};
    const newEmail = after.email || '';
    if (!newEmail || newEmail === (before.email || '')) return null;
    try {
      await db.collection('memberIndex').doc(context.params.memberId)
        .set({ email: newEmail }, { merge: true });
    } catch (e) {
      console.error('syncMemberIndex error:', e);
    }
    return null;
  });

// ── 既存会員のClaims一括設定（初回セットアップ用） ─────────────
exports.syncAllRoles = functions.region('asia-northeast1')
  .https.onCall(async (data, context) => {
    // ownerのみ実行可能
    if (!context.auth || context.auth.token.role !== 'owner') {
      throw new functions.https.HttpsError('permission-denied', 'オーナー権限が必要です');
    }
    const snap = await db.collection('members').where('role', '!=', null).get();
    const results = [];
    for (const doc of snap.docs) {
      const d = doc.data();
      if (!d.authUid || !d.role) continue;
      try {
        await auth.setCustomUserClaims(d.authUid, { role: d.role });
        results.push({ memberId: doc.id, authUid: d.authUid, role: d.role, ok: true });
      } catch (e) {
        results.push({ memberId: doc.id, authUid: d.authUid, error: e.message });
      }
    }
    return { results };
  });

// ── スタッフ管理（home.htmlから呼び出し） ─────────────────────
exports.setUserRole = functions.region('asia-northeast1')
  .https.onCall(async (data, context) => {
    if (!context.auth || context.auth.token.role !== 'owner') {
      throw new functions.https.HttpsError('permission-denied', 'オーナー権限が必要です');
    }
    const { uid, role } = data;
    if (!uid) throw new functions.https.HttpsError('invalid-argument', 'uidが必要です');

    if (role === null || role === undefined) {
      await auth.setCustomUserClaims(uid, {});
    } else {
      await auth.setCustomUserClaims(uid, { role });
    }
    // Firestoreのmembersも更新
    const snap = await db.collection('members').where('authUid', '==', uid).limit(1).get();
    if (!snap.empty) {
      await snap.docs[0].ref.update({ role: role || null });
    }
    return { ok: true };
  });

exports.getStaffList = functions.region('asia-northeast1')
  .https.onCall(async (data, context) => {
    if (!context.auth || context.auth.token.role !== 'owner') {
      throw new functions.https.HttpsError('permission-denied', 'オーナー権限が必要です');
    }
    const listResult = await auth.listUsers(1000);
    const staff = listResult.users
      .filter(u => u.customClaims && u.customClaims.role)
      .map(u => ({
        uid: u.uid,
        email: u.email,
        role: u.customClaims.role
      }));
    return { staff };
  });

// ── 共通: スタッフ/オーナー権限チェック ─────────────────────────
// claims → staffRoles/{uid} → members(authUid).role の順で確認する
async function resolveStaffRole(context) {
  if (!context.auth) return null;
  const claimRole = context.auth.token.role;
  if (claimRole === 'owner' || claimRole === 'staff') return claimRole;
  try {
    const sr = await db.collection('staffRoles').doc(context.auth.uid).get();
    if (sr.exists && ['owner', 'staff'].includes(sr.data().role)) return sr.data().role;
  } catch (e) { /* noop */ }
  try {
    const ms = await db.collection('members').where('authUid', '==', context.auth.uid).limit(1).get();
    if (!ms.empty && ['owner', 'staff'].includes(ms.docs[0].data().role)) return ms.docs[0].data().role;
  } catch (e) { /* noop */ }
  return null;
}

async function assertStaff(context) {
  const role = await resolveStaffRole(context);
  if (!role) throw new functions.https.HttpsError('permission-denied', 'スタッフ権限が必要です');
  return role;
}

// ── 会員本人の来店・注文・ブラインド結果を返す ─────────────────
// visits/orders はセキュリティルールでスタッフ限定読み取りのため、
// 会員向けページ（mypage/tastinglog/member_map）はここ経由で本人分のみ取得する
// Firestore の Timestamp / GeoPoint / DocumentReference などは callable の応答JSONに
// そのまま含めると、ハンドラの try/catch の「外側」（フレームワークのシリアライズ処理）で
// 失敗し、捕捉不能な INTERNAL になる。返却前に必ずプレーンなJSONへ再帰変換する。
function jsonSafe(v) {
  if (v === null || v === undefined) return v;
  if (typeof v !== 'object') return v;
  const FS = admin.firestore;
  if (FS && FS.Timestamp && v instanceof FS.Timestamp) return v.toMillis();
  if (typeof v.toDate === 'function' && typeof v.toMillis === 'function') return v.toMillis();
  if (v instanceof Date) return v.getTime();
  if (FS && FS.GeoPoint && v instanceof FS.GeoPoint) return { lat: v.latitude, lng: v.longitude };
  if (FS && FS.DocumentReference && v instanceof FS.DocumentReference) return v.path;
  if (Array.isArray(v)) return v.map(jsonSafe);
  const out = {};
  Object.keys(v).forEach((k) => { const s = jsonSafe(v[k]); if (s !== undefined) out[k] = s; });
  return out;
}

exports.getMemberActivity = functions.region('asia-northeast1')
  .https.onCall(async (data, context) => {
   try {
    if (!context.auth || context.auth.token.firebase && context.auth.token.firebase.sign_in_provider === 'anonymous') {
      throw new functions.https.HttpsError('unauthenticated', 'ログインが必要です');
    }
    // 対象会員の解決（previewMemberId はスタッフのみ指定可能）
    let memberId = null;
    let memberData = null;
    const preview = data && data.previewMemberId ? String(data.previewMemberId) : null;
    if (preview) {
      await assertStaff(context);
      const mDoc = await db.collection('members').doc(preview).get();
      if (!mDoc.exists) throw new functions.https.HttpsError('not-found', '会員が見つかりません');
      memberId = mDoc.id; memberData = mDoc.data();
    } else {
      const snap = await db.collection('members').where('authUid', '==', context.auth.uid).limit(1).get();
      if (snap.empty) throw new functions.https.HttpsError('not-found', '会員情報が見つかりません');
      memberId = snap.docs[0].id; memberData = snap.docs[0].data();
    }

    // visits: realId（docID）と旧displayIdの両方で紐づく可能性がある
    const idSet = new Set([memberId]);
    if (memberData.memberId) idSet.add(String(memberData.memberId));
    if (memberData.displayId) idSet.add(String(memberData.displayId));

    // 集計は段階的に行い、途中で失敗しても（例: 特定コレクションのクエリ例外）
    // 500(INTERNAL)にせず、取得できた分だけ返す。少なくとも来場履歴(visits)は表示できる。
    let visits = []; let orders = []; let blindResults = []; let batchOrders = [];
    let visitMemberMap = {}; let memberNames = {};
    try {
      const visitsMap = {};
      for (const mid of idSet) {
        const vs = await db.collection('visits').where('memberId', '==', mid).get();
        vs.forEach((d) => { visitsMap[d.id] = Object.assign({ id: d.id }, d.data()); });
      }
      visits = Object.values(visitsMap);
      const visitIds = visits.map((v) => v.id);

      // orders: visitKey（新）/visitId（旧）両対応
      const ordersMap = {};
      for (let i = 0; i < visitIds.length; i += 30) {
        const chunk = visitIds.slice(i, i + 30);
        if (!chunk.length) continue;
        const s1 = await db.collection('orders').where('visitKey', 'in', chunk).get();
        s1.forEach((d) => { ordersMap[d.id] = Object.assign({ id: d.id }, d.data()); });
        const s2 = await db.collection('orders').where('visitId', 'in', chunk).get();
        s2.forEach((d) => { ordersMap[d.id] = Object.assign({ id: d.id }, d.data()); });
      }
      // キャンセル済(served=0)は会員の注文履歴・試飲履歴に一切出さない（売上データ画面でのみ確認）。
      // 有効な注文が残っていないバッチのブラインド結果も、下の batchIds から外れて返らない。
      orders = Object.values(ordersMap).filter((o) => !(o.served === 0 || o.served === '0'));

      // blindResults: 自分の注文が属するバッチ全員分（正解表示・同席者表示に必要）
      const batchIds = [...new Set(orders.map((o) => o.batchId).filter(Boolean))];
      for (let i = 0; i < batchIds.length; i += 30) {
        const chunk = batchIds.slice(i, i + 30);
        if (!chunk.length) continue;
        const s = await db.collection('blindResults').where('batchId', 'in', chunk).get();
        s.forEach((d) => {
          const r = Object.assign({ id: d.id }, d.data());
          if (r.answeredAt && r.answeredAt.toMillis) r.answeredAt = r.answeredAt.toMillis();
          blindResults.push(r);
        });
      }

      // 同席情報: 同一バッチ内の他会員の注文（visitKey/batchIdのみ返す）
      const myVkSet = new Set(visitIds);
      for (let i = 0; i < batchIds.length; i += 30) {
        const chunk = batchIds.slice(i, i + 30);
        if (!chunk.length) continue;
        const s = await db.collection('orders').where('batchId', 'in', chunk).get();
        s.forEach((d) => {
          const o = d.data();
          // 奢りの支払注文(isGiftPayer)は「支払のみ・本人は飲んでいない」ため同席者に数えない。
          // 本人も飲む場合は別途 isGiftSelf の0円注文があり、そちらが同席者として拾われる。
          if (o.isGiftPayer) return;
          if (o.served === 0 || o.served === '0') return; // キャンセル済は同席者に数えない
          const vk = o.visitKey || o.visitId;
          if (vk && !myVkSet.has(vk)) batchOrders.push({ visitKey: vk, batchId: o.batchId });
        });
      }

      // 他visitKey → memberId、memberId → ニックネーム
      const otherVks = [...new Set([
        ...batchOrders.map((b) => b.visitKey),
        ...blindResults.map((r) => r.visitKey || r.visitId).filter((vk) => vk && !myVkSet.has(vk)),
      ])].filter((vk) => vk != null && vk !== '');
      for (let i = 0; i < otherVks.length; i += 100) {
        const refs = otherVks.slice(i, i + 100).map((vk) => db.collection('visits').doc(String(vk)));
        if (!refs.length) continue;
        const snaps = await db.getAll(...refs);
        snaps.forEach((s) => { if (s.exists && s.data().memberId) visitMemberMap[s.id] = s.data().memberId; });
      }
      const otherMids = [...new Set([
        ...Object.values(visitMemberMap),
        ...blindResults.map((r) => r.customerId).filter(Boolean),
      ])].filter((m) => m != null && m !== '' && m !== memberId);
      for (let i = 0; i < otherMids.length; i += 100) {
        const refs = otherMids.slice(i, i + 100).map((m) => db.collection('members').doc(String(m)));
        if (!refs.length) continue;
        const snaps = await db.getAll(...refs);
        snaps.forEach((s) => {
          if (s.exists) { const md = s.data(); memberNames[s.id] = md.nickname || md.name || s.id; }
        });
      }
    } catch (e) {
      // 例外の詳細はサーバーログに残し、画面には部分結果を返す（INTERNALを表示しない）
      console.error('[getMemberActivity] aggregation failed for member ' + memberId + ':', (e && e.stack) || e);
    }

    const _ret = jsonSafe({ memberId, visits, orders, blindResults, batchOrders, visitMemberMap, memberNames });
    // callable のフレームワーク側エンコーダが特定のFirestore型で失敗し、ハンドラの
    // try/catch の外側で捕捉不能な 500(INTERNAL) になる問題を回避するため、応答は
    // JSON文字列として返す（文字列は必ずエンコードできる）。クライアントで JSON.parse する。
    let _json;
    try { _json = JSON.stringify(_ret); } catch (se) {
      throw new functions.https.HttpsError('failed-precondition', 'MA-serialize: ' + ((se && se.message) || se));
    }
    return { __json: _json };
   } catch (e) {
     if (e instanceof functions.https.HttpsError) throw e;
     console.error('[getMemberActivity] error:', (e && e.stack) || e);
     // internal はメッセージがクライアントで INTERNAL に潰れるため、原因表示用に別コードを使う
     throw new functions.https.HttpsError('failed-precondition', 'MA-error: ' + ((e && e.message) || e));
   }
  });

// ── 会員登録（新規・引継コード共通） ─────────────────────────────
// カウンター採番・アカウント作成・会員ドキュメント作成をサーバー側で行う
function allocDisplayId() {
  const year = String(new Date().getFullYear()).slice(2);
  const ref = db.collection('settings').doc('memberCounter');
  return db.runTransaction(async (tx) => {
    const doc = await tx.get(ref);
    const d = doc.exists ? doc.data() : {};
    const seqMap = d.memberSeq || {};
    const next = (seqMap[year] || 0) + 1;
    seqMap[year] = next;
    tx.set(ref, { memberSeq: seqMap }, { merge: true });
    return year + String(next).padStart(4, '0');
  });
}
function allocRealId() {
  const ref = db.collection('settings').doc('memberCounter');
  return db.runTransaction(async (tx) => {
    const doc = await tx.get(ref);
    const d = doc.exists ? doc.data() : {};
    const realSeq = d.realSeq || 101;
    tx.set(ref, { realSeq: realSeq + 1 }, { merge: true });
    return String(realSeq).padStart(6, '0');
  });
}
function regError(e) {
  if (e && e.code === 'auth/email-already-exists') {
    return new functions.https.HttpsError('already-exists', 'このメールアドレスは既に登録されています');
  }
  if (e && e.code === 'auth/invalid-email') {
    return new functions.https.HttpsError('invalid-argument', 'メールアドレスの形式が正しくありません');
  }
  if (e && e.code === 'auth/invalid-password') {
    return new functions.https.HttpsError('invalid-argument', 'パスワードは8文字以上にしてください');
  }
  return new functions.https.HttpsError('internal', (e && e.message) || '登録に失敗しました');
}
function writeServerJournal(op, col, docId, before, after, page) {
  return db.collection('journals').add({
    op, col, docId: String(docId),
    before: before || null, after: after || null,
    by: 'functions:' + page, at: admin.firestore.FieldValue.serverTimestamp(), page,
  }).catch(() => {});
}

// ── 会員本人のデポジット履歴を返す（depositData はスタッフ限定読み取りのため） ──
exports.getMyDepositHistory = functions.region('asia-northeast1')
  .https.onCall(async (data, context) => {
    if (!context.auth || context.auth.token.firebase && context.auth.token.firebase.sign_in_provider === 'anonymous') {
      throw new functions.https.HttpsError('unauthenticated', 'ログインが必要です');
    }
    let memberId = null;
    let memberData = null;
    const preview = data && data.previewMemberId ? String(data.previewMemberId) : null;
    if (preview) {
      await assertStaff(context);
      const mDoc = await db.collection('members').doc(preview).get();
      if (!mDoc.exists) throw new functions.https.HttpsError('not-found', '会員が見つかりません');
      memberId = mDoc.id; memberData = mDoc.data();
    } else {
      const snap = await db.collection('members').where('authUid', '==', context.auth.uid).limit(1).get();
      if (snap.empty) throw new functions.https.HttpsError('not-found', '会員情報が見つかりません');
      memberId = snap.docs[0].id; memberData = snap.docs[0].data();
    }
    const ds = await db.collection('depositData').where('memberId', '==', memberId).get();
    const items = ds.docs.map((d) => {
      const x = d.data();
      return {
        date: x.date || '', time: x.time || '',
        amount: x.amount || 0,
        balanceAfter: x.balanceAfter != null ? x.balanceAfter : null,
        kind: x.kind || '', source: x.source || '',
      };
    });
    items.sort((a, b) => (b.date + b.time).localeCompare(a.date + a.time));
    const enabled = memberData.depositEnabled === 1 || memberData.depositEnabled === '1' || memberData.depositEnabled === true;
    return { enabled, balance: Number(memberData.depositBalance || 0), items };
  });

exports.registerMember = functions.region('asia-northeast1')
  .https.onCall(async (data, context) => {
    const nickname = ((data && data.nickname) || '').trim();
    const email = ((data && data.email) || '').trim();
    const password = (data && data.password) || '';
    const transferCode = ((data && data.transferCode) || '').trim().toUpperCase();
    const wantStatus = (data && data.status) === 'active' ? 'active' : 'pending';
    // ページ表示言語（デフォルト日本語）。ログイン時のページ表示に使用。
    const pageLang = (['ja', 'en', 'es'].indexOf((data && data.pageLang) || '') >= 0) ? data.pageLang : 'ja';
    if (!password || password.length < 8) {
      throw new functions.https.HttpsError('invalid-argument', 'パスワードは8文字以上にしてください');
    }
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new functions.https.HttpsError('invalid-argument', 'メールアドレスの形式が正しくありません');
    }
    const today = new Date().toISOString().slice(0, 10);

    if (transferCode) {
      // ── 引継コードによる本登録 ──
      if (!email) throw new functions.https.HttpsError('invalid-argument', 'メールアドレスを入力してください');
      const codeRef = db.collection('tempRegistrations').doc(transferCode);
      const codeSnap = await codeRef.get();
      if (!codeSnap.exists) throw new functions.https.HttpsError('not-found', '引継コードが見つかりません');
      const cd = codeSnap.data();
      if (cd.used) throw new functions.https.HttpsError('failed-precondition', '引継コードは既に使用済みです');
      if (cd.expiresAt && new Date(cd.expiresAt) < new Date()) {
        throw new functions.https.HttpsError('failed-precondition', '引継コードの有効期限が切れています');
      }
      const realId = String(cd.tempId || '');
      const memRef = db.collection('members').doc(realId);
      const memSnap = await memRef.get();
      if (!memSnap.exists) throw new functions.https.HttpsError('not-found', '引継対象の会員が見つかりません');
      const memBefore = memSnap.data();
      if (memBefore.authUid) {
        throw new functions.https.HttpsError('already-exists', 'この会員は既にアカウント連携済みです');
      }
      let user;
      try { user = await auth.createUser({ email, password }); } catch (e) { throw regError(e); }
      try {
        const displayId = await allocDisplayId();
        const upd = {
          authUid: user.uid, email, nickname: nickname || cd.nickname || memBefore.nickname || null,
          status: 'pending', isGuest: false, registeredAt: today,
          displayId, memberId: displayId, pageLang,
        };
        const batch = db.batch();
        batch.update(memRef, upd);
        batch.set(db.collection('memberIndex').doc(realId), { email });
        batch.update(codeRef, { used: true });
        await batch.commit();
        await writeServerJournal('update', 'members', realId, memBefore, Object.assign({}, memBefore, upd), 'registerMember');
        return { memberId: displayId, realId, authEmail: email, transfer: true };
      } catch (e) {
        await auth.deleteUser(user.uid).catch(() => {});
        throw new functions.https.HttpsError('internal', '登録処理に失敗しました: ' + e.message);
      }
    }

    // ── 新規登録 ──
    if (!nickname) throw new functions.https.HttpsError('invalid-argument', 'ニックネームを入力してください');
    const realId = await allocRealId();
    const displayId = await allocDisplayId();
    const authEmail = email || (displayId + '@tequiladojo.member');
    let user;
    try { user = await auth.createUser({ email: authEmail, password }); } catch (e) { throw regError(e); }
    try {
      const memberDoc = {
        authUid: user.uid, realId, displayId, memberId: displayId,
        email: email || null,
        status: email ? wantStatus : 'active',
        nickname, registeredAt: today, pageLang,
        visitCount: 0, totalAmount: 0, totalTequila: 0,
      };
      const batch = db.batch();
      batch.set(db.collection('members').doc(realId), memberDoc);
      batch.set(db.collection('memberIndex').doc(realId), { email: authEmail });
      await batch.commit();
      await writeServerJournal('create', 'members', realId, null, memberDoc, 'registerMember');
      return { memberId: displayId, realId, authEmail, transfer: false };
    } catch (e) {
      await auth.deleteUser(user.uid).catch(() => {});
      throw new functions.https.HttpsError('internal', '登録処理に失敗しました: ' + e.message);
    }
  });

// ── 会員IDログイン: ID→メール解決とパスワード検証をサーバー側で行う ──
// memberIndexを公開読み取りにするとID総当たりで全会員のメールが列挙できてしまうため、
// メールアドレスを端末に返さずにログインを成立させる。
// 検証はIdentity Toolkitに委譲し、成功時のみカスタムトークンを返す。
exports.loginWithMemberId = functions.region('asia-northeast1')
  .https.onCall(async (data, context) => {
    const memberId = ((data && data.memberId) || '').trim();
    const password = (data && data.password) || '';
    if (!/^[A-Za-z0-9_-]{1,20}$/.test(memberId) || !password) {
      throw new functions.https.HttpsError('invalid-argument', 'IDとパスワードを入力してください');
    }
    // ID→メール解決
    // 入力IDは会員に表示される「表示ID(displayId)」。ただし members ドキュメントの
    // IDは内部ID(realId)であることが多く、memberIndex も realId でキーされ、さらに
    // 登録経路によっては members.email が実際のAuthメールと一致しない。そこで、
    //  1) 入力IDから会員ドキュメントを特定（docId一致→displayId→memberId、文字列/数値両対応）
    //  2) 会員の authUid から Auth レコードの「実メール」を取得（最も確実）
    //  3) 取れなければ members.email／仮想メール／memberIndex にフォールバック
    let memberDoc = null;
    try {
      const direct = await db.collection('members').doc(memberId).get();
      if (direct.exists) {
        memberDoc = direct;
      } else {
        const tryFields = ['displayId', 'memberId'];
        const vals = [memberId];
        if (/^\d+$/.test(memberId)) vals.push(Number(memberId)); // 数値保存されているケース
        for (let fi = 0; fi < tryFields.length && !memberDoc; fi++) {
          for (let vi = 0; vi < vals.length && !memberDoc; vi++) {
            const snap = await db.collection('members').where(tryFields[fi], '==', vals[vi]).limit(1).get();
            if (!snap.empty) memberDoc = snap.docs[0];
          }
        }
      }
    } catch (e) { /* noop */ }

    // 認証を試すメール候補を優先順で組み立てる（登録経路によるメール不整合に強くする）。
    // すべてサーバー側で試行し、最初に成功したもので確定する。失敗時は同一メッセージ（列挙対策）。
    const candidates = [];
    const addCand = (e) => { if (e && candidates.indexOf(e) === -1) candidates.push(e); };
    if (memberDoc) {
      const m = memberDoc.data();
      if (m.authUid) {
        try { const u = await auth.getUser(m.authUid); if (u && u.email) addCand(u.email); } catch (e) { /* noop */ }
      }
      addCand(m.email);
      addCand((m.displayId || '') && (m.displayId + '@tequiladojo.member'));
      addCand((m.memberId || '') && (m.memberId + '@tequiladojo.member'));
      addCand(memberDoc.id + '@tequiladojo.member');
    }
    try {
      const idx = await db.collection('memberIndex').doc(memberId).get();
      if (idx.exists && idx.data().email) addCand(idx.data().email);
    } catch (e) { /* noop */ }
    addCand(memberId + '@tequiladojo.member');

    // パスワード検証（Web APIキーは公開情報のため秘匿対象ではない）
    const API_KEY = 'AIzaSyD6a3i-N1RyXyAfXmztPQrYtx4x62YGth0';
    let localId = null;
    let workingEmail = null;
    for (let i = 0; i < candidates.length && !localId; i++) {
      try {
        const resp = await fetch(
          'https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=' + API_KEY,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email: candidates[i], password, returnSecureToken: true }),
          }
        );
        const body = await resp.json().catch(() => ({}));
        if (resp.ok && body.localId) { localId = body.localId; workingEmail = candidates[i]; }
      } catch (e) { /* 次の候補へ */ }
    }
    if (!localId) {
      // 存在しないID・誤パスワードを区別せず同一メッセージ（列挙対策）
      throw new functions.https.HttpsError('unauthenticated', 'IDまたはパスワードが正しくありません');
    }
    // カスタムトークン発行にはサービスアカウントの署名権限
    // （iam.serviceAccounts.signBlob ＝「サービス アカウント トークン作成者」ロール）が必要で、
    // 付与されていない環境では createCustomToken が例外を投げ 500 になる。パスワードは上で
    // 検証済みなので、その場合は確定したメールアドレスを返し、クライアント側で
    // signInWithEmailAndPassword によりログインさせる（パスワード成功時のみ返すため列挙対策は保たれる）。
    try {
      const token = await auth.createCustomToken(localId);
      return { token };
    } catch (e) {
      console.warn('createCustomToken unavailable; returning email for client sign-in:', (e && e.message) || e);
      return { email: workingEmail };
    }
  });

// ── パスワード再設定メールの送信（会員ID指定・ログイン不要） ─────────
// 会員IDから登録メール（外部の実アドレス）をサーバー側で特定し、Firebase の
// パスワード再設定メール（Identity Toolkit の PASSWORD_RESET）を送信する。
// メールアドレスはクライアントへ返さず、ID/メールの有無も秘匿（常に ok を返す）。
exports.requestPasswordReset = functions.region('asia-northeast1')
  .https.onCall(async (data, context) => {
    const memberId = ((data && data.memberId) || '').trim();
    if (!/^[A-Za-z0-9_-]{1,20}$/.test(memberId)) {
      throw new functions.https.HttpsError('invalid-argument', 'IDを入力してください');
    }
    // ID→会員ドキュメント特定（loginWithMemberId と同じ方針）
    let memberDoc = null;
    try {
      const direct = await db.collection('members').doc(memberId).get();
      if (direct.exists) {
        memberDoc = direct;
      } else {
        const tryFields = ['displayId', 'memberId'];
        const vals = [memberId];
        if (/^\d+$/.test(memberId)) vals.push(Number(memberId));
        for (let fi = 0; fi < tryFields.length && !memberDoc; fi++) {
          for (let vi = 0; vi < vals.length && !memberDoc; vi++) {
            const snap = await db.collection('members').where(tryFields[fi], '==', vals[vi]).limit(1).get();
            if (!snap.empty) memberDoc = snap.docs[0];
          }
        }
      }
    } catch (e) { /* noop */ }

    // 送信可能な外部メールを特定（内部仮想アドレス @tequiladojo.member は除外）
    const isReal = (e) => !!e && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e) && !/@tequiladojo\.member$/i.test(e);
    let email = null;
    if (memberDoc) {
      const m = memberDoc.data() || {};
      if (m.authUid) {
        try { const u = await auth.getUser(m.authUid); if (u && isReal(u.email)) email = u.email; } catch (e) { /* noop */ }
      }
      if (!email && isReal(m.email)) email = m.email;
    }

    let sent = false;
    if (email) {
      const API_KEY = 'AIzaSyD6a3i-N1RyXyAfXmztPQrYtx4x62YGth0';
      try {
        const resp = await fetch(
          'https://identitytoolkit.googleapis.com/v1/accounts:sendOobCode?key=' + API_KEY,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ requestType: 'PASSWORD_RESET', email }),
          }
        );
        sent = resp.ok;
        if (!resp.ok) { const b = await resp.json().catch(() => ({})); console.warn('sendOobCode not ok:', b && b.error && b.error.message); }
      } catch (e) { console.warn('sendOobCode failed:', (e && e.message) || e); }
    }
    // ID/メールの有無は返さない（列挙対策）。sent は内部ログ用途にとどめる。
    console.log('requestPasswordReset memberId=%s hasEmail=%s sent=%s', memberId, !!email, sent);
    return { ok: true };
  });

// ── ログイン会員の来場予約（今後の分）を取得（reservationsはスタッフ限定読取のためサーバー経由） ──
exports.getMyReservations = functions.region('asia-northeast1')
  .https.onCall(async (data, context) => {
    if (!context.auth) throw new functions.https.HttpsError('unauthenticated', 'ログインが必要です');
    const uid = context.auth.uid;
    let memberDoc = null;
    try {
      const snap = await db.collection('members').where('authUid', '==', uid).limit(1).get();
      if (!snap.empty) memberDoc = snap.docs[0];
    } catch (e) { /* noop */ }
    if (!memberDoc) return { reservations: [] };
    const m = memberDoc.data() || {};
    // 本人を表す顧客コード候補（6桁ゼロ埋めも含める）
    const codes = new Set();
    const addc = (v) => { if (v == null || v === '') return; const s = String(v); codes.add(s); codes.add(s.padStart(6, '0')); };
    addc(m.displayId); addc(m.memberId); addc(memberDoc.id);
    // 今日(JST)以降
    const jst = new Date(Date.now() + 9 * 3600 * 1000);
    const todayY = String(jst.getUTCFullYear()).slice(2) + ('0' + (jst.getUTCMonth() + 1)).slice(-2) + ('0' + jst.getUTCDate()).slice(-2);
    let rs;
    try { rs = await db.collection('reservations').where('reservationDate', '>=', todayY).get(); }
    catch (e) { rs = await db.collection('reservations').get(); }
    const out = [];
    rs.forEach((d) => {
      const r = d.data() || {};
      const inArr = Array.isArray(r.memberIds) && r.memberIds.some((x) => codes.has(String(x)) || codes.has(String(x).padStart(6, '0')));
      const match = codes.has(String(r.customerCode || '')) || codes.has(String(r.memberId || '')) || inArr;
      if (!match) return;
      out.push({
        id: d.id,
        reservationDate: r.reservationDate || '',
        startTime: r.startTime || '',
        endTime: r.endTime || '',
        guests: r.guests || 0,
        charterType: r.charterType || 0,
      });
    });
    out.sort((a, b) => (a.reservationDate + a.startTime).localeCompare(b.reservationDate + b.startTime));
    return { reservations: out };
  });

// ── 会員が自分の予約申請をキャンセル（理由つき）──────────────────
// 承認済み（reservationId付き）の場合は確定予約(reservations)も削除する。
exports.cancelMyReservation = functions.region('asia-northeast1')
  .https.onCall(async (data, context) => {
    if (!context.auth) throw new functions.https.HttpsError('unauthenticated', 'ログインが必要です');
    const uid = context.auth.uid;
    const reqId = String((data && data.requestId) || '');
    const reason = String((data && data.reason) || '').slice(0, 500);
    if (!reqId) throw new functions.https.HttpsError('invalid-argument', 'requestId が必要です');
    const ref = db.collection('reservationRequests').doc(reqId);
    const snap = await ref.get();
    if (!snap.exists) throw new functions.https.HttpsError('not-found', '予約が見つかりません');
    const r = snap.data() || {};
    if (r.authUid !== uid) throw new functions.https.HttpsError('permission-denied', 'この予約を操作する権限がありません');
    if (r.status === 'cancelled') return { ok: true };
    // 承認済みの確定予約を削除
    if (r.reservationId) {
      try { await db.collection('reservations').doc(String(r.reservationId)).delete(); } catch (e) { /* noop */ }
    }
    await ref.update({
      status: 'cancelled',
      cancelReason: reason || null,
      cancelledAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    return { ok: true };
  });

// ── 会員が自分の予約申請を変更（承認済みは未承認に戻す）──────────
exports.updateMyReservation = functions.region('asia-northeast1')
  .https.onCall(async (data, context) => {
    if (!context.auth) throw new functions.https.HttpsError('unauthenticated', 'ログインが必要です');
    const uid = context.auth.uid;
    const reqId = String((data && data.requestId) || '');
    if (!reqId) throw new functions.https.HttpsError('invalid-argument', 'requestId が必要です');
    const ymd = String((data && data.reservationDate) || '');
    const start = String((data && data.startTime) || '');
    const end = String((data && data.endTime) || '');
    const guests = parseInt((data && data.guests), 10) || 0;
    const memo = (data && data.memo != null && String(data.memo) !== '') ? String(data.memo).slice(0, 1000) : null;
    const memberIds = Array.isArray(data && data.memberIds) ? data.memberIds.map((x) => String(x)).slice(0, 50) : [];
    const guestNames = Array.isArray(data && data.guestNames) ? data.guestNames.map((x) => String(x).slice(0, 40)).slice(0, 50) : [];
    if (!/^\d{6}$/.test(ymd)) throw new functions.https.HttpsError('invalid-argument', '日付が不正です');
    if (!/^\d{6}$/.test(start) || !/^\d{6}$/.test(end)) throw new functions.https.HttpsError('invalid-argument', '時間が不正です');
    if (start >= end) throw new functions.https.HttpsError('invalid-argument', '終了時間は開始時間より後にしてください');
    if (guests < 1 || guests > 50) throw new functions.https.HttpsError('invalid-argument', '人数が不正です');
    const ref = db.collection('reservationRequests').doc(reqId);
    const snap = await ref.get();
    if (!snap.exists) throw new functions.https.HttpsError('not-found', '予約が見つかりません');
    const r = snap.data() || {};
    if (r.authUid !== uid) throw new functions.https.HttpsError('permission-denied', 'この予約を操作する権限がありません');
    if (r.status === 'cancelled' || r.status === 'rejected') throw new functions.https.HttpsError('failed-precondition', 'この予約は変更できません');
    // 承認済みだった場合、確定予約を取り消して未承認へ戻す
    if (r.reservationId) {
      try { await db.collection('reservations').doc(String(r.reservationId)).delete(); } catch (e) { /* noop */ }
    }
    await ref.update({
      reservationDate: ymd,
      startTime: start,
      endTime: end,
      guests: guests,
      memo: memo,
      memberIds: memberIds,
      guestNames: guestNames,
      status: 'pending',
      reservationId: admin.firestore.FieldValue.delete(),
      approvedAt: admin.firestore.FieldValue.delete(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    return { ok: true, status: 'pending' };
  });

// ── 予約サマリー（個人情報を含まない集計）──────────────────────
// 日付ごとの「予約人数合計・予約件数・時間帯(from-to)」だけを返す。
// 氏名・顧客コード等は返さないため、公開ページ/会員ページから利用可能（認証不要）。
// data: { from?: 'YYMMDD', to?: 'YYMMDD' } 省略時は本日(JST)から14日間。
exports.getReservationSummary = functions.region('asia-northeast1')
  .https.onCall(async (data, context) => {
    const jst = new Date(Date.now() + 9 * 3600 * 1000);
    const todayY = String(jst.getUTCFullYear()).slice(2) + ('0' + (jst.getUTCMonth() + 1)).slice(-2) + ('0' + jst.getUTCDate()).slice(-2);
    let from = (data && typeof data.from === 'string' && /^\d{6}$/.test(data.from)) ? data.from : todayY;
    let to = (data && typeof data.to === 'string' && /^\d{6}$/.test(data.to)) ? data.to : null;
    if (!to) {
      const end = new Date(jst.getTime() + 14 * 86400 * 1000);
      to = String(end.getUTCFullYear()).slice(2) + ('0' + (end.getUTCMonth() + 1)).slice(-2) + ('0' + end.getUTCDate()).slice(-2);
    }
    let rs;
    try { rs = await db.collection('reservations').where('reservationDate', '>=', from).where('reservationDate', '<=', to).get(); }
    catch (e) { rs = await db.collection('reservations').get(); }
    const summary = {};
    rs.forEach((d) => {
      const r = d.data() || {};
      const rd = String(r.reservationDate || '');
      if (rd.length < 6) return;
      if (rd < from || rd > to) return;
      if (!summary[rd]) summary[rd] = { guests: 0, count: 0, start: '', end: '', charter: false };
      const s = summary[rd];
      s.guests += parseInt(r.guests, 10) || 0;
      s.count += 1;
      if (r.charterType === 1 || r.charterType === '1') s.charter = true;
      const st = String(r.startTime || '');
      const et = String(r.endTime || '');
      if (st && (!s.start || st < s.start)) s.start = st;
      if (et && (!s.end || et > s.end)) s.end = et;
    });
    return { summary };
  });

// ── 店頭ステータス（Firestore + RTDB）をスタッフ権限で更新 ──────
// RTDB側は「.write: false」にしてこの関数経由のみとする
// RTDBはデプロイ後に作成されてもよいようURLを明示し、失敗しても
// Firestore更新が成功していればエラーにしない（index.htmlはgetStoreStatusにフォールバックする）
const RTDB_URL = 'https://tequiladojo-default-rtdb.firebaseio.com';
exports.setStoreStatus = functions.region('asia-northeast1')
  .https.onCall(async (data, context) => {
    await assertStaff(context);
    const status = (data && data.status) || 'closed';
    if (!['open', 'closed', 'break'].includes(status)) {
      throw new functions.https.HttpsError('invalid-argument', 'statusはopen/closed/breakのいずれかです');
    }
    const extraIn = (data && data.extra) || {};
    const extra = {};
    ['layoutId', 'sessionDate', 'breakResumeTime'].forEach((k) => {
      if (extraIn[k] !== undefined && extraIn[k] !== null) extra[k] = extraIn[k];
    });
    const fsData = Object.assign({ status, updatedAt: admin.firestore.FieldValue.serverTimestamp() }, extra);
    const prev = await db.collection('storeStatus').doc('current').get();
    await db.collection('storeStatus').doc('current').set(fsData);
    let rtdbOk = true;
    try {
      await admin.app().database(RTDB_URL).ref('storeStatus')
        .set(Object.assign({ status, updatedAt: Date.now() }, extra));
    } catch (e) {
      rtdbOk = false;
      console.warn('RTDB write failed (RTDB未作成の可能性。Firestore更新は成功):', e.message);
    }
    await writeServerJournal('update', 'storeStatus', 'current',
      prev.exists ? prev.data() : null, Object.assign({ status }, extra), 'setStoreStatus');
    return { ok: true, rtdb: rtdbOk };
  });

// ── 公開: 店頭ステータス＋来店数を返す（index.html用・認証不要） ──
// ── TOPページのアクセス記録（同日・同IPで1件。IPはハッシュ化。国も記録） ──
// IP はサーバー側でしか取れないため getStoreStatus に相乗り（data.logTop=true の時のみ）。
async function lookupCountry(ip) {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 1500);
    const r = await fetch('https://ipwho.is/' + encodeURIComponent(ip) + '?fields=success,country,country_code', { signal: ctrl.signal });
    clearTimeout(t);
    const j = await r.json();
    if (j && j.success !== false) return { name: j.country || '', code: j.country_code || '' };
  } catch (e) { /* ignore */ }
  return { name: '', code: '' };
}
async function recordTopAccess(context, page) {
  page = (page === 'member') ? 'member' : 'top'; // 公開TOP(index) / 会員TOP(会員ページ)
  const req = context && context.rawRequest;
  if (!req) { console.warn('[topAccess] no rawRequest'); return; }
  const xff = (req.headers && (req.headers['x-forwarded-for'] || req.headers['x-appengine-user-ip'] || req.headers['fastly-client-ip'])) || '';
  let ip = String(xff).split(',')[0].trim();
  if (!ip && req.ip) ip = String(req.ip);
  if (!ip) { console.warn('[topAccess] no ip (xff=' + JSON.stringify(xff) + ')'); return; }
  const crypto = require('crypto');
  const SALT = 'tequiladojo-topaccess-v1'; // 固定ソルト（必要なら将来Secret化）。生IPは保存しない。
  const ipHash = crypto.createHash('sha256').update(SALT + '|' + ip).digest('hex').slice(0, 40);
  const jd = new Date(Date.now() + 9 * 3600 * 1000); // JST
  const p2 = (n) => String(n).padStart(2, '0');
  const dayCompact = '' + jd.getUTCFullYear() + p2(jd.getUTCMonth() + 1) + p2(jd.getUTCDate());
  const dayIso = jd.getUTCFullYear() + '-' + p2(jd.getUTCMonth() + 1) + '-' + p2(jd.getUTCDate());
  const FV = admin.firestore.FieldValue;
  // 公開TOPは従来どおりのdocId（後方互換）。会員TOPはpageを挟んで別集計にする。
  const idSuffix = (page === 'top') ? '' : (page + '_');
  const ref = db.collection('topAccessLogs').doc(dayCompact + '_' + idSuffix + ipHash);
  const snap = await ref.get();
  if (snap.exists) {
    await ref.update({ hits: FV.increment(1), lastAt: FV.serverTimestamp() });
    console.log('[topAccess] hit++ ' + page + ' ' + dayCompact + '_' + ipHash.slice(0, 8));
    return;
  }
  const geo = await lookupCountry(ip);
  await ref.set({
    day: dayIso, ipHash, page,
    country: geo.name || '', countryCode: geo.code || '',
    hits: 1, firstAt: FV.serverTimestamp(), lastAt: FV.serverTimestamp(),
  });
  console.log('[topAccess] new ' + page + ' ' + dayCompact + '_' + ipHash.slice(0, 8) + ' country=' + (geo.name || '?'));
}

exports.getStoreStatus = functions.region('asia-northeast1')
  .https.onCall(async (data, context) => {
    // TOPページからの呼び出し時のみアクセス記録（本来のステータス応答には影響させない）
    const logPage = (data && data.page === 'member') ? 'member' : 'top';
    console.log('[topAccess] getStoreStatus called, logTop=' + !!(data && data.logTop) + ' page=' + logPage);
    const logP = (data && data.logTop)
      ? recordTopAccess(context, logPage).catch((e) => console.error('[topAccess] error:', (e && e.message) || e))
      : Promise.resolve();
    const statusP = (async () => {
      const doc = await db.collection('storeStatus').doc('current').get();
      if (!doc.exists) return { status: 'closed' };
      const sd = doc.data();
      const out = { status: sd.status || 'closed' };
      if (out.status === 'break') {
        out.breakResumeTime = sd.breakResumeTime || null;
        return out;
      }
      if (out.status === 'open') {
        if (sd.sessionDate) {
          out.sessionDate = sd.sessionDate; // 現在の営業セッション日（会員ページの「来場中」判定に使用）
          const vs = await db.collection('visits').where('visitDate', '==', sd.sessionDate).get();
          out.active = vs.docs.filter((d) => !d.data().checkoutTime && !d.data().isStaff).length;
        }
        if (sd.layoutId) {
          const l = await db.collection('layouts').doc(String(sd.layoutId)).get();
          if (l.exists) out.seats = l.data().seats;
        }
      }
      return out;
    })();
    const [out] = await Promise.all([statusP, logP]);
    return out;
  });

// ── オーナーによる会員メールアドレス変更 ──────────────────────────
exports.adminUpdateEmail = functions.region('asia-northeast1')
  .https.onCall(async (data, context) => {
    if (!context.auth || context.auth.token.role !== 'owner') {
      throw new functions.https.HttpsError('permission-denied', 'オーナー権限が必要です');
    }
    const { memberId, newEmail } = data;
    if (!memberId) throw new functions.https.HttpsError('invalid-argument', 'memberIdが必要です');
    if (!newEmail || !newEmail.includes('@')) throw new functions.https.HttpsError('invalid-argument', '有効なメールアドレスを入力してください');

    const memberDoc = await db.collection('members').doc(memberId).get();
    if (!memberDoc.exists) throw new functions.https.HttpsError('not-found', '会員が見つかりません');
    const memberData = memberDoc.data();
    if (!memberData.authUid) throw new functions.https.HttpsError('failed-precondition', 'Auth連携がありません');

    // メールアドレスの重複確認
    try {
      const existing = await auth.getUserByEmail(newEmail);
      if (existing.uid !== memberData.authUid) {
        throw new functions.https.HttpsError('already-exists', 'そのメールアドレスは既に使用されています');
      }
    } catch (e) {
      if (e.code !== 'auth/user-not-found') throw e;
    }

    await auth.updateUser(memberData.authUid, { email: newEmail, emailVerified: true });

    const batch = db.batch();
    batch.update(db.collection('members').doc(memberId), {
      email: newEmail,
      pendingEmail: admin.firestore.FieldValue.delete(),
      status: 'active'
    });
    batch.set(db.collection('memberIndex').doc(memberId), { email: newEmail });
    await batch.commit();

    return { ok: true };
  });

// ── 孤児Auth検出 ──────────────────────────────────────────────────
// membersドキュメントに紐づかない（＝ログインできるのに会員マスタに存在しない）
// Firebase Authアカウントを洗い出す。ハード削除でAuthだけ残ったケース等の調査用。
exports.listOrphanAuthUsers = functions.region('asia-northeast1')
  .https.onCall(async (data, context) => {
    if (!context.auth || context.auth.token.role !== 'owner') {
      throw new functions.https.HttpsError('permission-denied', 'オーナー権限が必要です');
    }
    // members の authUid を収集（削除済みも含めて突合する）
    const memSnap = await db.collection('members').get();
    const linkedUids = new Set();
    memSnap.forEach((d) => { const u = d.data().authUid; if (u) linkedUids.add(u); });

    const orphans = [];
    let totalAuth = 0;
    let pageToken;
    do {
      const res = await auth.listUsers(1000, pageToken);
      res.users.forEach((u) => {
        totalAuth++;
        if (!linkedUids.has(u.uid)) {
          orphans.push({
            uid: u.uid,
            email: u.email || null,
            disabled: !!u.disabled,
            creationTime: (u.metadata && u.metadata.creationTime) || null,
            lastSignInTime: (u.metadata && u.metadata.lastSignInTime) || null,
          });
        }
      });
      pageToken = res.pageToken;
    } while (pageToken);

    return { orphans, totalAuth, totalMembers: memSnap.size, linkedCount: linkedUids.size };
  });

// ═══════════════════════════════════════════════════════════════════
// 以下は従来 us-central1 にデプロイされている関数（Stripe決済・旧admin系）。
// リージョン未指定のため us-central1 にデプロイされる（現状維持）。
// ※注意: setUserRole / getStaffList の旧版（staffコレクション使用）は
//   asia-northeast1 版（上部）が現行のため、ここには含めない。
// ═══════════════════════════════════════════════════════════════════

// ── Stripe Webhook（サブスク支払い状態を members に反映） ──
exports.stripeWebhook = functions
  .runWith({ secrets: ['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET'] })
  .https.onRequest(async (req, res) => {
    const stripe = require('stripe')(stripeSecretKey.value());
    const webhookSecret = stripeWebhookSecret.value();
    let event;
    try {
      event = stripe.webhooks.constructEvent(
        req.rawBody,
        req.headers['stripe-signature'],
        webhookSecret
      );
    } catch (err) {
      return res.status(400).send('Webhook Error: ' + err.message);
    }

    const obj = event.data.object;

    if (event.type === 'invoice.payment_succeeded') {
      const cid = obj.customer;
      const line = (obj.lines && obj.lines.data && obj.lines.data[0]) || {};
      // StripeのAPIバージョン差異に耐性を持たせる（旧: line.price / 新: line.pricing.price_details.price）
      let priceId = (line.price && line.price.id)
        || (line.pricing && line.pricing.price_details && line.pricing.price_details.price)
        || (line.plan && line.plan.id) || null;
      // subscription も旧 invoice.subscription / 新 parent.subscription_details.subscription 等に対応
      let subId = obj.subscription
        || (obj.parent && obj.parent.subscription_details && obj.parent.subscription_details.subscription)
        || (line.parent && line.parent.subscription_item_details && line.parent.subscription_item_details.subscription)
        || null;
      let periodEnd = (line.period && line.period.end) || obj.period_end || null;
      // 請求書(invoice)の形はAPIバージョンで揺れるため、取れない項目はサブスク本体から補完する
      // （サブスクの items.data[0].price.id は版に依らず安定して取得できる）
      if ((!priceId || !periodEnd) && subId) {
        try {
          const sub = await stripe.subscriptions.retrieve(subId);
          const it = sub.items && sub.items.data && sub.items.data[0];
          if (!priceId && it && it.price) priceId = it.price.id;
          if (!periodEnd) periodEnd = sub.current_period_end || (it && it.current_period_end) || null;
        } catch (e) { /* ignore */ }
      }
      // plans コレクションから priceId→level を動的解決（無ければ旧マップにフォールバック）
      let grade = null;
      let planId = null;
      try {
        const psnap = await db.collection('plans')
          .where('stripePriceId', '==', priceId).limit(1).get();
        if (!psnap.empty) {
          grade = Number(psnap.docs[0].data().level) || 0;
          planId = psnap.docs[0].id;
        }
      } catch (e) { /* ignore */ }
      if (grade == null) grade = PRICE_GRADE_MAP[priceId];
      if (grade != null) {
        const snap = await db.collection('members')
          .where('stripeCustomerId', '==', cid).limit(1).get();
        if (!snap.empty) {
          await snap.docs[0].ref.update({
            grade: grade,
            subscriptionPlanId: planId,
            stripeSubscriptionId: subId,
            subscriptionStatus: 'active',
            subscriptionPeriodEnd: periodEnd ? new Date(periodEnd * 1000) : null,
            subscriptionPastDueSince: null, // 支払い完了で遅延状態を解消
          });
        }
      }
    } else if (event.type === 'invoice.payment_failed') {
      const cid = obj.customer;
      const snap = await db.collection('members')
        .where('stripeCustomerId', '==', cid).limit(1).get();
      if (!snap.empty) {
        const upd = { subscriptionStatus: 'past_due' };
        // 支払い遅延の開始時刻を初回のみ記録（1ヶ月経過で「休会中」表示に使う）。
        if (!snap.docs[0].data().subscriptionPastDueSince) {
          upd.subscriptionPastDueSince = admin.firestore.FieldValue.serverTimestamp();
        }
        await snap.docs[0].ref.update(upd);
      }
    } else if (event.type === 'customer.subscription.deleted') {
      const cid = obj.customer;
      const snap = await db.collection('members')
        .where('stripeCustomerId', '==', cid).limit(1).get();
      if (!snap.empty) {
        await snap.docs[0].ref.update({
          grade: 0,
          subscriptionPlanId: null,
          stripeSubscriptionId: null,
          subscriptionStatus: 'canceled',
          subscriptionPeriodEnd: null,
          cancelAtPeriodEnd: false,
          subscriptionPastDueSince: null,
        });
      }
    } else if (event.type === 'customer.subscription.created' || event.type === 'customer.subscription.updated') {
      // サブスクの作成・変更（申込直後のグレード付与／プラン変更・期末解約予約・状態遷移）を反映する。
      // invoice.payment_succeeded の請求書パースはAPIバージョンで揺れるため、グレード付与は
      // price.id が安定して取れる customer.subscription.* を主経路にする（created を必ず購読すること）。
      const cid = obj.customer;
      const item = (obj.items && obj.items.data && obj.items.data[0]) || {};
      const priceId = (item.price && item.price.id) || (item.plan && item.plan.id) || null;
      let grade = null;
      let planId = null;
      if (priceId) {
        try {
          const psnap = await db.collection('plans')
            .where('stripePriceId', '==', priceId).limit(1).get();
          if (!psnap.empty) { grade = Number(psnap.docs[0].data().level) || 0; planId = psnap.docs[0].id; }
        } catch (e) { /* ignore */ }
        if (grade == null && PRICE_GRADE_MAP[priceId] != null) grade = PRICE_GRADE_MAP[priceId];
      }
      const status = obj.status; // active / trialing / past_due / canceled / unpaid / incomplete...
      const periodEnd = obj.current_period_end || item.current_period_end || null;
      const snap = await db.collection('members')
        .where('stripeCustomerId', '==', cid).limit(1).get();
      if (!snap.empty) {
        const upd = {
          stripeSubscriptionId: obj.id,
          subscriptionStatus: (status === 'trialing' ? 'active' : status),
          cancelAtPeriodEnd: !!obj.cancel_at_period_end,
        };
        if (periodEnd) upd.subscriptionPeriodEnd = new Date(periodEnd * 1000);
        // 有効な間はグレードを最新プランへ追随（プラン変更に対応）。
        // 失効（canceled/unpaid 等）は customer.subscription.deleted 側で grade=0 に落とす。
        if (grade != null && (status === 'active' || status === 'trialing' || status === 'past_due')) {
          upd.grade = grade;
          upd.subscriptionPlanId = planId;
        }
        // 支払い遅延の開始時刻: 有効化で解消、past_due開始時に初回のみ記録
        if (status === 'active' || status === 'trialing') {
          upd.subscriptionPastDueSince = null;
        } else if (status === 'past_due' && !snap.docs[0].data().subscriptionPastDueSince) {
          upd.subscriptionPastDueSince = admin.firestore.FieldValue.serverTimestamp();
        }
        await snap.docs[0].ref.update(upd);
      }
    } else if (event.type === 'payment_intent.succeeded' && obj.metadata && obj.metadata.source === 'wisepad3' && obj.metadata.terminalDocId) {
      // 店頭カード決済の成功を Stripe から直接受け取り、端末アプリが書き戻せなかった場合でも記録を成功にする
      try {
        const ref = db.collection('terminalPayments').doc(String(obj.metadata.terminalDocId));
        const snap = await ref.get();
        if (snap.exists && snap.data().status !== 'succeeded') {
          await ref.set({ status: 'succeeded', paymentIntentId: obj.id, errorMessage: null, repairedFrom: snap.data().status || null,
            repairedAt: admin.firestore.FieldValue.serverTimestamp(), updatedAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
        }
      } catch (e) { console.error('webhook terminal succeeded', e && e.message); }
    } else if (event.type === 'checkout.session.completed') {
      // 単発購入（セミナー等）の完了 → 購入記録を書き込み
      const md = obj.metadata || {};
      if (md.type === 'seminar' && md.memberId && md.seminarId) {
        const pid = md.memberId + '_' + md.seminarId;
        await db.collection('seminarPurchases').doc(pid).set({
          memberId: md.memberId,
          seminarId: md.seminarId,
          amount: obj.amount_total || null,
          stripeSessionId: obj.id,
          createdAt: admin.firestore.FieldValue.serverTimestamp(),
        }, { merge: true });
      } else if (md.type === 'onlineTreat' && md.treatId) {
        // オンライン奢りの決済完了 → 奢りを paid にして管理者通知に載せる
        const tref = db.collection('onlineTreats').doc(md.treatId);
        const tsnap = await tref.get();
        if (tsnap.exists && tsnap.data().status === 'created') {
          await tref.update({
            status: 'paid',
            paymentIntentId: obj.payment_intent || null,
            stripeSessionId: obj.id,
            amountPaid: obj.amount_total || null,
            paidAt: admin.firestore.FieldValue.serverTimestamp(),
          });
        }
      }
    }

    res.json({ received: true });
  });

// ── サブスク Checkout / カスタマーポータル（会員向け・us-central1） ──
const SUBSCRIPTION_ALLOWED_ORIGINS = [
  'https://tequiladojo.com',
  'https://www.tequiladojo.com',
  'https://tequiladojo.web.app',
  'https://tequiladojo.firebaseapp.com',
];
function safeSubOrigin(o) {
  if (typeof o === 'string' && SUBSCRIPTION_ALLOWED_ORIGINS.indexOf(o) >= 0) return o;
  return SUBSCRIPTION_ALLOWED_ORIGINS[0];
}
// サイトの対応言語のみ許可（Stripeの preferred_locales / Checkout locale に使う）。
// これにより支払い失敗時のダニングメール・請求書ページ・ポータルが会員の言語で届く。
function normalizeLang(l) {
  const s = String(l || '').toLowerCase().slice(0, 2);
  return (s === 'en' || s === 'es') ? s : 'ja';
}

// 保存済みの stripeCustomerId が現在のStripe上で有効か確認し、無効（削除済み・
// 存在しない・別モード）なら顧客を作り直して members に保存する。
// これにより checkout.sessions.create に無効な customer を渡して
// 400 (resource_missing - customer) になるのを未然に防ぐ。
async function resolveValidCustomerId(stripe, memberRef, member, memberId) {
  const existing = member && member.stripeCustomerId;
  if (existing) {
    try {
      const c = await stripe.customers.retrieve(existing);
      if (c && !c.deleted) return existing;
    } catch (e) {
      // 存在しない(resource_missing)なら作り直す。それ以外の障害は上位へ。
      if (!(e && e.code === 'resource_missing')) throw e;
    }
  }
  const customer = await stripe.customers.create({
    email: (member && (member.email || member.authEmail)) || undefined,
    name: (member && member.name) || '',
    metadata: { memberId: String(memberId || '') },
  });
  await memberRef.update({ stripeCustomerId: customer.id });
  return customer.id;
}

// 有料会員サブスクの申込 Checkout セッションを作成
exports.createSubscriptionCheckout = functions
  .runWith({ secrets: ['STRIPE_SECRET_KEY'] })
  .https.onCall(async (data, context) => {
    if (!context.auth || context.auth.token.firebase && context.auth.token.firebase.sign_in_provider === 'anonymous') {
      throw new functions.https.HttpsError('unauthenticated', 'ログインが必要です');
    }
    const stripe = require('stripe')(stripeSecretKey.value());
    const planId = data && data.planId;
    if (!planId) throw new functions.https.HttpsError('invalid-argument', 'planId が必要です');
    const origin = safeSubOrigin(data && data.origin);
    const lang = normalizeLang(data && data.lang); // 会員の表示言語（Stripeの言語設定に使う）

    const msnap = await db.collection('members')
      .where('authUid', '==', context.auth.uid).limit(1).get();
    if (msnap.empty) throw new functions.https.HttpsError('not-found', '会員情報が見つかりません');
    const memberRef = msnap.docs[0].ref;
    const member = msnap.docs[0].data();
    const memberId = msnap.docs[0].id;

    const pdoc = await db.collection('plans').doc(planId).get();
    if (!pdoc.exists) throw new functions.https.HttpsError('not-found', 'プランが見つかりません');
    const plan = pdoc.data();
    if (!plan.stripePriceId) {
      throw new functions.https.HttpsError('failed-precondition', 'このプランにはStripe Price IDが未設定です');
    }

    function sessionParams(cust) {
      return {
        mode: 'subscription',
        customer: cust,
        line_items: [{ price: plan.stripePriceId, quantity: 1 }],
        client_reference_id: memberId,
        metadata: { memberId: memberId, planId: planId, level: String(plan.level != null ? plan.level : '') },
        success_url: origin + '/member_subscription.html?checkout=success',
        cancel_url: origin + '/member_subscription.html?checkout=cancel',
        allow_promotion_codes: true,
        locale: lang, // Checkout画面を会員の言語で表示
      };
    }

    // 保存済み顧客IDが無効なら作り直してから発行（無効なcustomerで400になるのを防ぐ）。
    // resolveValidCustomerId をすり抜けて古い customer が渡り
    // "No such customer"(resource_missing / param=customer) になった場合は、
    // 顧客を作り直して members を更新し、1回だけ再試行する（自己修復）。
    // それ以外のStripe失敗（無効/一回課金/テスト・本番不一致のPrice等）は素の
    // INTERNAL に潰さず、原因が分かるメッセージにして返す。
    async function freshCustomerId() {
      const c = await stripe.customers.create({
        email: (member && (member.email || member.authEmail)) || undefined,
        name: (member && member.name) || '',
        metadata: { memberId: String(memberId || '') },
      });
      await memberRef.update({ stripeCustomerId: c.id });
      return c.id;
    }
    // 会員の言語を Stripe顧客に設定（支払い失敗時のダニングメール・請求書ページ・
    // ポータルが会員の言語で届く）。会員ドキュメントにも保存しておく。
    async function applyLocale(cid) {
      try { await stripe.customers.update(cid, { preferred_locales: [lang] }); } catch (e) { /* 非致命 */ }
      try { await memberRef.update({ preferredLang: lang }); } catch (e) { /* 非致命 */ }
    }
    let session;
    try {
      const customerId = await resolveValidCustomerId(stripe, memberRef, member, memberId);
      await applyLocale(customerId);
      session = await stripe.checkout.sessions.create(sessionParams(customerId));
    } catch (e) {
      const staleCustomer = e && e.code === 'resource_missing' && e.param === 'customer';
      if (staleCustomer) {
        try {
          const cid = await freshCustomerId();
          await applyLocale(cid);
          session = await stripe.checkout.sessions.create(sessionParams(cid));
        } catch (e2) {
          console.error('createSubscriptionCheckout retry error', {
            memberId: memberId, planId: planId, priceId: plan.stripePriceId,
            code: e2 && e2.code, type: e2 && e2.type, message: e2 && e2.message,
          });
          throw new functions.https.HttpsError('failed-precondition',
            '申込に失敗しました: ' + ((e2 && e2.message) || 'Stripe処理でエラーが発生しました'));
        }
      } else {
        console.error('createSubscriptionCheckout stripe error', {
          memberId: memberId, planId: planId, priceId: plan.stripePriceId,
          code: e && e.code, type: e && e.type, message: e && e.message,
        });
        throw new functions.https.HttpsError('failed-precondition',
          '申込に失敗しました: ' + ((e && e.message) || 'Stripe処理でエラーが発生しました'));
      }
    }
    return { url: session.url };
  });

// 会員が自分でサブスクを管理・解約するためのカスタマーポータル
exports.createCustomerPortal = functions
  .runWith({ secrets: ['STRIPE_SECRET_KEY'] })
  .https.onCall(async (data, context) => {
    if (!context.auth || context.auth.token.firebase && context.auth.token.firebase.sign_in_provider === 'anonymous') {
      throw new functions.https.HttpsError('unauthenticated', 'ログインが必要です');
    }
    const stripe = require('stripe')(stripeSecretKey.value());
    const origin = safeSubOrigin(data && data.origin);
    const msnap = await db.collection('members')
      .where('authUid', '==', context.auth.uid).limit(1).get();
    if (msnap.empty) throw new functions.https.HttpsError('not-found', '会員情報が見つかりません');
    const member = msnap.docs[0].data();
    if (!member.stripeCustomerId) {
      throw new functions.https.HttpsError('failed-precondition', 'サブスク情報がありません');
    }
    let session;
    try {
      session = await stripe.billingPortal.sessions.create({
        customer: member.stripeCustomerId,
        return_url: origin + '/member_subscription.html',
      });
    } catch (e) {
      console.error('createCustomerPortal stripe error', {
        customerId: member.stripeCustomerId, code: e && e.code, type: e && e.type, message: e && e.message,
      });
      const detail = (e && e.message) ? e.message : 'Stripe処理でエラーが発生しました';
      throw new functions.https.HttpsError('failed-precondition', 'ポータルを開けませんでした: ' + detail);
    }
    return { url: session.url };
  });

// ── 有料セミナー（動画）: 単発購入 / グレード連動 / 視聴アクセス ──

// 会員の有効プランを解決（手動plan > 有効サブスクgrade > 無料）
async function resolveMemberPlan(member) {
  if (member.plan) {
    const pd = await db.collection('plans').doc(member.plan).get();
    if (pd.exists) return pd.data();
  }
  if (member.subscriptionStatus === 'active' && member.grade != null && member.grade !== '') {
    const ps = await db.collection('plans').where('level', '==', Number(member.grade)).limit(1).get();
    if (!ps.empty) return ps.docs[0].data();
  }
  return null;
}

// セミナーへのアクセス可否を判定
async function memberHasSeminarAccess(memberId, member, seminar) {
  const mode = seminar.accessMode || 'purchase';
  if (mode === 'grade' || mode === 'both') {
    const feature = seminar.requiredFeature || 'seminar';
    const plan = await resolveMemberPlan(member);
    if (plan && plan.features && plan.features[feature]) return true;
  }
  if (mode === 'purchase' || mode === 'both') {
    const pd = await db.collection('seminarPurchases').doc(memberId + '_' + seminar.id).get();
    if (pd.exists) return true;
  }
  return false;
}

async function requireMember(context) {
  if (!context.auth || context.auth.token.firebase && context.auth.token.firebase.sign_in_provider === 'anonymous') {
    throw new functions.https.HttpsError('unauthenticated', 'ログインが必要です');
  }
  const msnap = await db.collection('members').where('authUid', '==', context.auth.uid).limit(1).get();
  if (msnap.empty) throw new functions.https.HttpsError('not-found', '会員情報が見つかりません');
  return { ref: msnap.docs[0].ref, id: msnap.docs[0].id, data: msnap.docs[0].data() };
}

// 単発セミナーの購入 Checkout（mode: payment）
exports.createSeminarCheckout = functions
  .runWith({ secrets: ['STRIPE_SECRET_KEY'] })
  .https.onCall(async (data, context) => {
    const m = await requireMember(context);
    const stripe = require('stripe')(stripeSecretKey.value());
    const seminarId = data && data.seminarId;
    if (!seminarId) throw new functions.https.HttpsError('invalid-argument', 'seminarId が必要です');
    const origin = safeSubOrigin(data && data.origin);

    const sdoc = await db.collection('seminars').doc(seminarId).get();
    if (!sdoc.exists) throw new functions.https.HttpsError('not-found', 'セミナーが見つかりません');
    const s = sdoc.data();

    // 既に購入済みなら二重購入を防ぐ
    const owned = await db.collection('seminarPurchases').doc(m.id + '_' + seminarId).get();
    if (owned.exists) throw new functions.https.HttpsError('already-exists', '既に購入済みです');

    let lineItem;
    if (s.stripePriceId) {
      lineItem = { price: s.stripePriceId, quantity: 1 };
    } else if (s.price != null && Number(s.price) > 0) {
      lineItem = {
        price_data: { currency: 'jpy', product_data: { name: s.title || 'セミナー' }, unit_amount: Math.round(Number(s.price)) },
        quantity: 1,
      };
    } else {
      throw new functions.https.HttpsError('failed-precondition', 'このセミナーには価格が設定されていません');
    }

    // 保存済み顧客IDが無効なら作り直してから発行（無効なcustomerで400になるのを防ぐ）
    const customerId = await resolveValidCustomerId(stripe, m.ref, m.data, m.id);

    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      customer: customerId,
      line_items: [lineItem],
      client_reference_id: m.id,
      metadata: { type: 'seminar', memberId: m.id, seminarId: seminarId },
      success_url: origin + '/seminars.html?purchase=success',
      cancel_url: origin + '/seminars.html?purchase=cancel',
    });
    return { url: session.url };
  });

// 視聴アクセス検証つきで vimeoId を返す（アクセス不可なら locked）
exports.getSeminarVideo = functions
  .runWith({ secrets: ['STRIPE_SECRET_KEY'] })
  .https.onCall(async (data, context) => {
    const m = await requireMember(context);
    const seminarId = data && data.seminarId;
    if (!seminarId) throw new functions.https.HttpsError('invalid-argument', 'seminarId が必要です');
    const sdoc = await db.collection('seminars').doc(seminarId).get();
    if (!sdoc.exists) throw new functions.https.HttpsError('not-found', 'セミナーが見つかりません');
    const s = Object.assign({ id: seminarId }, sdoc.data());
    const ok = await memberHasSeminarAccess(m.id, m.data, s);
    if (!ok) return { locked: true };
    const src = await db.collection('seminarSources').doc(seminarId).get();
    return { vimeoId: src.exists ? (src.data().vimeoId || '') : '' };
  });

// 会員が購入済みのセミナーID一覧（UI表示用）
exports.getMyPurchasedSeminars = functions
  .https.onCall(async (data, context) => {
    const m = await requireMember(context);
    const snap = await db.collection('seminarPurchases').where('memberId', '==', m.id).get();
    return { ids: snap.docs.map((d) => d.data().seminarId) };
  });

// ── 会員作成時に Stripe 顧客を作成 ──
exports.createStripeCustomer = functions
  .runWith({ secrets: ['STRIPE_SECRET_KEY'] })
  .firestore.document('members/{uid}')
  .onCreate(async (snap) => {
    const stripe = require('stripe')(stripeSecretKey.value());
    const data = snap.data();
    const email = data.email || data.authEmail;
    if (!email) return;
    try {
      const customer = await stripe.customers.create({
        email: email,
        name: data.name || '',
      });
      await snap.ref.update({ stripeCustomerId: customer.id });
    } catch (err) {
      console.error('Stripe顧客作成失敗:', err.message);
    }
  });

// ── 会員削除時にFirebase Authアカウントも削除 ──
// 実際のFirebase Auth UIDは members ドキュメントの authUid フィールドに入っている。
// ドキュメントID（現行モデルでは realId）はAuth UIDと一致しないため、authUid を優先し、
// 無い場合のみ従来どおりドキュメントIDにフォールバックする（旧データ互換）。
// これによりハード削除時にAuthアカウントが残る（孤児Auth）問題を防止する。
exports.deleteMemberAuth = functions
  .runWith({ secrets: ['STRIPE_SECRET_KEY'] })
  .firestore.document('members/{uid}')
  .onDelete(async (snap, context) => {
    const data = (snap && snap.data()) || {};
    const authUid = data.authUid || context.params.uid;
    try {
      await admin.auth().deleteUser(authUid);
      console.log('Auth削除成功:', authUid);
    } catch (err) {
      if (err.code === 'auth/user-not-found') {
        console.log('Auth既に削除済み:', authUid);
      } else {
        console.error('Auth削除失敗:', err.message);
      }
    }
  });

// ── authEmailからauthUidを補完するHTTPS Function（旧データ移行用） ──
exports.fixMemberAuthUids = functions
  .runWith({ secrets: ['STRIPE_SECRET_KEY'] })
  .https.onRequest(async (req, res) => {
    if (req.query.secret !== 'tequiladojo-admin-fix') {
      return res.status(403).json({ error: 'Forbidden' });
    }
    const snap = await db.collection('members').get();
    const results = [];
    for (const doc of snap.docs) {
      const d = doc.data();
      if (d.authEmail && !d.authUid) {
        try {
          const userRecord = await admin.auth().getUserByEmail(d.authEmail);
          await doc.ref.update({ authUid: userRecord.uid });
          results.push({ id: doc.id, authEmail: d.authEmail, uid: userRecord.uid, status: 'fixed' });
        } catch (e) {
          results.push({ id: doc.id, authEmail: d.authEmail, status: 'error', message: e.message });
        }
      }
    }
    res.json({ fixed: results.length, results });
  });

// ── 管理者によるAuth操作（作成・削除・メール/パスワード変更） ──
exports.adminAuthOperation = functions
  .runWith({ secrets: ['STRIPE_SECRET_KEY'] })
  .https.onCall(async (data, context) => {
    if (!context.auth) {
      throw new functions.https.HttpsError('unauthenticated', '認証が必要です');
    }
    const callerDoc = await db.collection('members')
      .where('authUid', '==', context.auth.uid).limit(1).get();
    if (callerDoc.empty || callerDoc.docs[0].data().role !== 'owner') {
      throw new functions.https.HttpsError('permission-denied', '管理者権限が必要です');
    }

    const { operation, memberId, email, password, authUid } = data;

    if (operation === 'create') {
      const authEmail = email || (memberId + '@tequiladojo.member');
      try {
        const user = await admin.auth().createUser({ email: authEmail, password: password });
        await db.collection('members').doc(memberId).update({ authUid: user.uid });
        return { success: true, uid: user.uid };
      } catch (e) {
        throw new functions.https.HttpsError('already-exists', e.message);
      }
    } else if (operation === 'delete') {
      try {
        await admin.auth().deleteUser(authUid);
        return { success: true };
      } catch (e) {
        throw new functions.https.HttpsError('not-found', e.message);
      }
    } else if (operation === 'updateEmail') {
      try {
        await admin.auth().updateUser(authUid, { email: data.email });
        return { success: true };
      } catch (e) {
        throw new functions.https.HttpsError('not-found', e.message);
      }
    } else if (operation === 'updatePassword') {
      try {
        await admin.auth().updateUser(authUid, { password: password });
        return { success: true };
      } catch (e) {
        throw new functions.https.HttpsError('not-found', e.message);
      }
    }
    throw new functions.https.HttpsError('invalid-argument', '不明な操作です');
  });

// ── 管理者による強制本登録（emailVerifiedをtrueに設定） ──
exports.forceVerifyEmail = functions
  .runWith({ secrets: ['STRIPE_SECRET_KEY'] })
  .https.onCall(async (data, context) => {
    if (!context.auth) {
      throw new functions.https.HttpsError('unauthenticated', '認証が必要です');
    }
    const callerSnap = await db.collection('members')
      .where('authUid', '==', context.auth.uid).limit(1).get();
    if (callerSnap.empty || callerSnap.docs[0].data().role !== 'owner') {
      throw new functions.https.HttpsError('permission-denied', '管理者権限が必要です');
    }
    const { authUid, email } = data;
    try {
      await admin.auth().updateUser(authUid, { emailVerified: true, email: email });
      return { success: true };
    } catch (e) {
      throw new functions.https.HttpsError('not-found', e.message);
    }
  });

// ── テストユーザー管理（オーナー限定・シークレット非依存） ──
// admin_testuser.html から呼び出す。作成（create）と物理削除（hardDelete）。
// hardDelete は安全のため isTest:true の会員のみ対象。
exports.manageTestUser = functions.region('asia-northeast1')
  .https.onCall(async (data, context) => {
    if (!context.auth) {
      throw new functions.https.HttpsError('unauthenticated', '認証が必要です');
    }
    const callerSnap = await db.collection('members')
      .where('authUid', '==', context.auth.uid).limit(1).get();
    if (callerSnap.empty || callerSnap.docs[0].data().role !== 'owner') {
      throw new functions.https.HttpsError('permission-denied', 'オーナー権限が必要です');
    }
    const op = (data && data.operation) || '';
    const memberId = ((data && data.memberId) || '').trim();
    if (!/^[A-Za-z0-9_-]{1,20}$/.test(memberId)) {
      throw new functions.https.HttpsError('invalid-argument', 'IDが不正です（英数字1〜20文字）');
    }
    const authEmail = memberId + '@tequiladojo.member';

    if (op === 'create') {
      const password = (data && data.password) || '';
      const nickname = (((data && data.nickname) || ('テスト' + memberId)) + '').trim();
      if (password.length < 6) {
        throw new functions.https.HttpsError('invalid-argument', 'パスワードは6文字以上が必要です');
      }
      let uid;
      try {
        const existing = await auth.getUserByEmail(authEmail).catch(() => null);
        if (existing) { uid = existing.uid; await auth.updateUser(uid, { password }); }
        else { const u = await auth.createUser({ email: authEmail, password }); uid = u.uid; }
      } catch (e) {
        throw new functions.https.HttpsError('internal', 'Auth作成に失敗しました: ' + e.message);
      }
      const today = new Date().toISOString().slice(0, 10);
      const ref = db.collection('members').doc(memberId);
      const snap = await ref.get();
      if (snap.exists) {
        await ref.set({ authUid: uid, isTest: true, nickname }, { merge: true });
      } else {
        await ref.set({
          authUid: uid, realId: memberId, displayId: memberId, memberId: memberId,
          email: null, status: 'active', role: 'member',
          nickname, registeredAt: today,
          visitCount: 0, totalAmount: 0, totalTequila: 0, isTest: true,
        });
      }
      await db.collection('memberIndex').doc(memberId).set({ email: authEmail });
      return { success: true, uid };
    }

    if (op === 'hardDelete') {
      const snap = await db.collection('members').doc(memberId).get();
      if (!snap.exists) {
        throw new functions.https.HttpsError('not-found', '会員が見つかりません');
      }
      const m = snap.data() || {};
      if (m.isTest !== true) {
        throw new functions.https.HttpsError('permission-denied', 'テストユーザー(isTest:true)のみ物理削除できます');
      }
      // Auth削除（authUid、無ければメールから解決）
      let authDeleted = false;
      try {
        let uid = m.authUid;
        if (!uid) { const u = await auth.getUserByEmail(authEmail).catch(() => null); uid = u && u.uid; }
        if (uid) { await auth.deleteUser(uid); authDeleted = true; }
      } catch (e) { /* Authが無くてもFirestore削除は続行 */ }
      // 関連データ削除（visits / orders / cocktailOrders / memberPrivate / memberIndex / members）
      const visitsSnap = await db.collection('visits').where('memberId', '==', memberId).get();
      const visitIds = visitsSnap.docs.map((d) => d.id);
      const orderRefs = [];
      const seen = {};
      const pushRef = (r) => { const k = r.path; if (!seen[k]) { seen[k] = true; orderRefs.push(r); } };
      for (let i = 0; i < visitIds.length; i += 10) {
        const chunk = visitIds.slice(i, i + 10);
        const s1 = await db.collection('orders').where('visitKey', 'in', chunk).get();
        s1.docs.forEach((d) => pushRef(d.ref));
        const s1b = await db.collection('orders').where('visitId', 'in', chunk).get();
        s1b.docs.forEach((d) => pushRef(d.ref));
        const s2 = await db.collection('cocktailOrders').where('visitKey', 'in', chunk).get();
        s2.docs.forEach((d) => pushRef(d.ref));
      }
      const allRefs = [];
      visitsSnap.docs.forEach((d) => allRefs.push(d.ref));
      orderRefs.forEach((r) => allRefs.push(r));
      for (let i = 0; i < allRefs.length; i += 450) {
        const b = db.batch();
        allRefs.slice(i, i + 450).forEach((r) => b.delete(r));
        await b.commit();
      }
      const fin = db.batch();
      fin.delete(db.collection('members').doc(memberId));
      fin.delete(db.collection('memberIndex').doc(memberId));
      fin.delete(db.collection('memberPrivate').doc(memberId));
      await fin.commit();
      return { success: true, authDeleted, deletedVisits: visitsSnap.size, deletedOrders: orderRefs.length };
    }

    throw new functions.https.HttpsError('invalid-argument', '不明な操作です');
  });

// ═══════════════════════════════════════════════════════════════════
//  会員セルフ来店（QR）＆ オンライン注文
//  visits/orders はスタッフ限定書き込みのため、会員操作はここ経由で行う。
// ═══════════════════════════════════════════════════════════════════

// 認証済み会員本人を authUid から解決する
async function resolveMember(context) {
  if (!context.auth || context.auth.token.firebase && context.auth.token.firebase.sign_in_provider === 'anonymous') {
    throw new functions.https.HttpsError('unauthenticated', 'ログインが必要です');
  }
  const snap = await db.collection('members')
    .where('authUid', '==', context.auth.uid).limit(1).get();
  if (snap.empty) throw new functions.https.HttpsError('not-found', '会員情報が見つかりません');
  return { id: snap.docs[0].id, data: snap.docs[0].data() };
}

// 現在の店頭ステータス（open判定・営業日）を取得
async function getStoreState() {
  const ss = await db.collection('storeStatus').doc('current').get();
  if (!ss.exists) return { open: false, sessionDate: null };
  const d = ss.data();
  return { open: d.status === 'open', sessionDate: d.sessionDate || null };
}

// 会員の「未退場」来店を営業日で探す（realId・旧displayId両対応）
async function findActiveVisit(member, sessionDate) {
  if (!sessionDate) return null;
  const idSet = [member.id];
  if (member.data.displayId) idSet.push(String(member.data.displayId));
  if (member.data.memberId) idSet.push(String(member.data.memberId));
  let visitKey = null;
  for (const mid of [...new Set(idSet)]) {
    const vs = await db.collection('visits')
      .where('memberId', '==', mid).where('visitDate', '==', sessionDate).get();
    vs.forEach((d) => { if (!d.data().checkoutTime) visitKey = d.id; });
  }
  return visitKey;
}

// ── 店舗来店QRトークンの再発行（スタッフ） ──
exports.rotateCheckinToken = functions.region('asia-northeast1')
  .https.onCall(async (data, context) => {
    await assertStaff(context);
    const token = 'CK' + Math.random().toString(36).slice(2, 10).toUpperCase()
      + Date.now().toString(36).toUpperCase();
    await db.collection('settings').doc('checkinConfig').set({
      token, updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    }, { merge: true });
    return { ok: true, token };
  });

// ── 会員のセルフ来店リクエスト（来店QRスキャン） ──
// トークン照合＋開店中チェックの上、承認待ちリクエストを作成する。
// 実際の来店確定・来店時刻はスタッフ承認時に確定する。
exports.requestCheckin = functions.region('asia-northeast1')
  .https.onCall(async (data, context) => {
    const member = await resolveMember(context);
    const raw = (data && data.token ? String(data.token) : '').trim();
    // URL形式（...?checkin=xxx）で渡された場合はクエリを抽出
    let token = raw;
    const m = raw.match(/[?&]checkin=([^&\s]+)/);
    if (m) token = decodeURIComponent(m[1]);

    const cfg = await db.collection('settings').doc('checkinConfig').get();
    const validToken = cfg.exists ? (cfg.data().token || '') : '';
    if (!validToken) {
      throw new functions.https.HttpsError('failed-precondition', '来店QRが未設定です。スタッフにお知らせください。');
    }
    if (!token || token !== validToken) {
      throw new functions.https.HttpsError('invalid-argument', '来店QRが正しくありません。店舗のQRを読み取ってください。');
    }
    const store = await getStoreState();
    if (!store.open) {
      throw new functions.https.HttpsError('failed-precondition', '現在は営業時間外です。');
    }
    // 既に来店中（承認済み・未退場）なら成功として返す
    const active = await findActiveVisit(member, store.sessionDate);
    if (active) return { ok: true, status: 'checkedin', visitKey: active };
    // 承認待ちの重複を防ぐ
    const existReq = await db.collection('checkinRequests')
      .where('memberId', '==', member.id)
      .where('sessionDate', '==', store.sessionDate)
      .where('status', '==', 'pending').limit(1).get();
    if (!existReq.empty) return { ok: true, status: 'pending', requestId: existReq.docs[0].id };

    const name = member.data.nickname || member.data.name || member.data.displayId || member.id;
    const ref = await db.collection('checkinRequests').add({
      memberId: member.id,
      memberName: name,
      displayId: member.data.displayId || member.data.memberId || null,
      sessionDate: store.sessionDate,
      status: 'pending',
      source: 'qr',
      requestedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    return { ok: true, status: 'pending', requestId: ref.id };
  });

// ── 会員の現在の来店状況（注文可否判定用） ──
exports.getMyVisitStatus = functions.region('asia-northeast1')
  .https.onCall(async (data, context) => {
    try {
      const member = await resolveMember(context);
      const store = await getStoreState();
      const visitKey = store.open ? await findActiveVisit(member, store.sessionDate) : null;
      let pending = false;
      if (store.open && store.sessionDate) {
        const pr = await db.collection('checkinRequests')
          .where('memberId', '==', member.id)
          .where('sessionDate', '==', store.sessionDate)
          .where('status', '==', 'pending').limit(1).get();
        pending = !pr.empty;
      }
      return jsonSafe({
        storeOpen: store.open,
        sessionDate: store.sessionDate,
        checkedIn: !!visitKey,
        visitKey: visitKey || null,
        pending,
        memberId: member.id,
        memberName: member.data.nickname || member.data.name || member.id,
      });
    } catch (e) {
      if (e instanceof functions.https.HttpsError) throw e;
      console.error('[getMyVisitStatus] error:', (e && e.stack) || e);
      throw new functions.https.HttpsError('failed-precondition', 'VS-error: ' + ((e && e.message) || e));
    }
  });

// ── 会員のオンライン注文（来店確定者のみ） ──
// 商品マスタをサーバー側で検証し価格を確定して orders を作成する。
exports.placeMemberOrder = functions.region('asia-northeast1')
  .https.onCall(async (data, context) => {
    const member = await resolveMember(context);
    const items = (data && Array.isArray(data.items)) ? data.items : [];
    if (!items.length) throw new functions.https.HttpsError('invalid-argument', '注文内容がありません');
    if (items.length > 30) throw new functions.https.HttpsError('invalid-argument', '一度に注文できる品数を超えています');

    const store = await getStoreState();
    if (!store.open) throw new functions.https.HttpsError('failed-precondition', '現在は営業時間外です');
    if (!store.sessionDate) throw new functions.https.HttpsError('failed-precondition', '営業セッションが確認できません');
    const visitKey = await findActiveVisit(member, store.sessionDate);
    if (!visitKey) {
      throw new functions.https.HttpsError('failed-precondition',
        '来店登録が必要です。店舗のQRから来店手続きを行い、スタッフの承認をお待ちください。');
    }

    // 商品マスタ検証・価格算出（テキーラ／その他ドリンクのみ）
    const ALLOWED = { tequila: 'bottleData', other: 'otherBottles', misc: 'miscProducts' };
    const resolved = [];
    for (const it of items) {
      const pt = String(it.productType || '');
      const pid = String(it.productId || '');
      if (!ALLOWED[pt]) throw new functions.https.HttpsError('invalid-argument', '注文できない商品種別です: ' + pt);
      if (!pid) throw new functions.https.HttpsError('invalid-argument', '商品IDがありません');
      const doc = await db.collection(ALLOWED[pt]).doc(pid).get();
      if (!doc.exists) throw new functions.https.HttpsError('not-found', '商品が見つかりません');
      const p = doc.data();
      const isMl = (pt === 'tequila' || pt === 'other');
      let qty = Math.round(Number(it.qty || 0));
      if (isMl) {
        if (!(qty > 0) || qty > 500) throw new functions.https.HttpsError('invalid-argument', 'ml数が不正です');
      } else {
        if (!(qty > 0) || qty > 99) throw new functions.https.HttpsError('invalid-argument', '数量が不正です');
      }
      if (pt === 'tequila') {
        const vis = p.visibility;
        const orderable = (vis === '0' || vis === 0 || vis === false || vis === undefined || vis === null);
        if (!orderable) throw new functions.https.HttpsError('failed-precondition', 'この商品は現在注文できません');
      }
      const unitPrice = Number(p.price != null ? p.price
        : (p.unitPrice != null ? p.unitPrice : (p.price10 != null ? p.price10 : 0))) || 0;
      const name = (pt === 'tequila')
        ? (p.bottleEs || p.bottleEsBase || p.bottleJa || p.name || pid)
        : (pt === 'other')
          ? (p.bottleEn || p.bottleName || p.name || p.bottleJa || pid)
          : (p.name || p.productName || pid);
      resolved.push({ productType: pt, productId: pid, qty, unit: isMl ? 'ml' : '個', unitPrice, productName: name });
    }

    // 注文時刻（営業時間・日跨ぎは24h+表記に合わせる）
    let openHHMM = null;
    try {
      const sess = await db.collection('sessions').where('date', '==', store.sessionDate).limit(1).get();
      if (!sess.empty) {
        const ot = String(sess.docs[0].data().openTime || '');
        if (ot.length >= 4) openHHMM = parseInt(ot.slice(0, 4), 10);
      }
    } catch (e) { /* noop */ }
    const jd = new Date(Date.now() + 9 * 3600 * 1000); // JST
    let oh = jd.getUTCHours(); const omin = jd.getUTCMinutes(); const osec = jd.getUTCSeconds();
    if (openHHMM != null && (oh * 100 + omin) < openHHMM) oh += 24;
    const orderTime = String(oh).padStart(2, '0') + String(omin).padStart(2, '0') + String(osec).padStart(2, '0');

    // orderGroupId 採番（会員の来店内で連番）・batchId は本注文で一意
    const vkOrders = await db.collection('orders').where('visitKey', '==', visitKey).get();
    let maxG = 0;
    vkOrders.forEach((d) => {
      const g = d.data().orderGroupId || '';
      const n = parseInt(g.slice(visitKey.length), 10) || 0;
      if (n > maxG) maxG = n;
    });
    const orderGroupId = visitKey + String(maxG + 1).padStart(2, '0');
    const batchId = store.sessionDate + 'M' + Date.now().toString(36).slice(-5).toUpperCase();

    const batch = db.batch();
    const created = [];
    resolved.forEach((r, i) => {
      const ref = db.collection('orders').doc();
      const od = {
        orderDate: store.sessionDate, orderTime,
        customerId: member.id, visitKey, orderGroupId, batchId,
        itemSeq: i + 1, productCode: r.productId, productName: r.productName,
        productType: r.productType, qty: r.qty, unit: r.unit, unitPrice: r.unitPrice,
        blindId: 0, blindMarkId: null, served: 1, source: 'online',
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
      };
      batch.set(ref, od);
      created.push({ id: ref.id, data: od });
    });
    await batch.commit();
    created.forEach((c) => writeServerJournal('create', 'orders', c.id, null, c.data, 'placeMemberOrder'));
    return { ok: true, count: created.length, orderGroupId, batchId };
  });

// ── Stripe Terminal SDK（WisePad 3 等のBluetooth端末・アプリ組込用） ──────
// Androidアプリ（terminal-app-android）から呼ぶ。スタッフ認証必須。

// 接続トークン発行（Terminal SDK の ConnectionTokenProvider が要求する）
exports.terminalConnectionToken = functions
  .runWith({ secrets: ['STRIPE_SECRET_KEY'] })
  .https.onCall(async (data, context) => {
    await assertStaff(context);
    const stripe = require('stripe')(stripeSecretKey.value());
    const token = await stripe.terminal.connectionTokens.create();
    return { secret: token.secret };
  });

// 決済用 PaymentIntent を作成し client_secret を返す（SDKが読み取り〜確定する）。
// JPYはゼロ十進のため amount は「円」そのまま。capture は即時。
exports.terminalCreatePaymentIntent = functions
  .runWith({ secrets: ['STRIPE_SECRET_KEY'] })
  .https.onCall(async (data, context) => {
    await assertStaff(context);
    // 端末アプリが定期的に呼んで関数を温めておく（コールドスタートで決済開始が遅れる/タイムアウトするのを防ぐ）
    if (data && data.warmup) return { ok: true, warm: true };
    const stripe = require('stripe')(stripeSecretKey.value());
    const amount = Math.round(Number(data && data.amount));
    if (!Number.isInteger(amount) || amount <= 0) {
      throw new functions.https.HttpsError('invalid-argument', '金額（amount, 円）が不正です');
    }
    if (amount > 1000000) {
      throw new functions.https.HttpsError('invalid-argument', '金額が上限（¥1,000,000）を超えています');
    }
    const pi = await stripe.paymentIntents.create({
      amount,
      currency: 'jpy',
      payment_method_types: ['card_present'],
      capture_method: 'automatic',
      description: (data && data.description) ? String(data.description).slice(0, 200) : 'テキーラ道場 お会計',
      metadata: Object.assign({ source: 'wisepad3' }, (data && data.terminalDocId) ? { terminalDocId: String(data.terminalDocId).slice(0, 100) } : {}),
    });
    // 決済記録に PaymentIntent を先に結び付けておく（端末アプリが確定後に落ちても、Stripe側の結果で照合・復旧できる）
    if (data && data.terminalDocId) {
      try {
        await db.collection('terminalPayments').doc(String(data.terminalDocId)).set({
          paymentIntentId: pi.id, piCreatedAt: admin.firestore.FieldValue.serverTimestamp(),
        }, { merge: true });
      } catch (e) { /* 記録できなくても決済は続行 */ }
    }
    return { id: pi.id, clientSecret: pi.client_secret };
  });

// 店頭カード決済の実際の結果を Stripe に問い合わせ、記録（terminalPayments）と食い違っていれば直す。
// 端末アプリの「確定失敗」（通信切れ等）や、アプリが落ちて「処理中」のまま残った決済でも、
// Stripe 側で支払いが成功していれば succeeded に復旧する（二重決済の防止）。
// 入力: { terminalDocId } または { paymentIntentId }
exports.terminalPaymentStatus = functions
  .runWith({ secrets: ['STRIPE_SECRET_KEY'] })
  .https.onCall(async (data, context) => {
    await assertStaff(context);
    const stripe = require('stripe')(stripeSecretKey.value());
    let docRef = null, doc = null;
    let piId = data && data.paymentIntentId ? String(data.paymentIntentId) : '';
    if (data && data.terminalDocId) {
      docRef = db.collection('terminalPayments').doc(String(data.terminalDocId));
      const snap = await docRef.get();
      if (snap.exists) { doc = snap.data(); if (!piId) piId = doc.paymentIntentId || ''; }
    }
    if (!piId) return { found: false, reason: 'no-payment-intent' };
    const pi = await stripe.paymentIntents.retrieve(piId, { expand: ['latest_charge'] });
    const ch = pi.latest_charge && typeof pi.latest_charge === 'object' ? pi.latest_charge : null;
    const cp = (ch && ch.payment_method_details && ch.payment_method_details.card_present) || {};
    const out = { found: true, paymentIntentId: pi.id, status: pi.status, amount: pi.amount,
      lastError: pi.last_payment_error ? (pi.last_payment_error.message || pi.last_payment_error.code || null) : null,
      brand: cp.brand || null, last4: cp.last4 || null, repaired: false };
    if (!docRef && pi.metadata && pi.metadata.terminalDocId) {
      docRef = db.collection('terminalPayments').doc(String(pi.metadata.terminalDocId));
      const snap = await docRef.get(); doc = snap.exists ? snap.data() : null;
    }
    if (docRef && doc && pi.status === 'succeeded' && doc.status !== 'succeeded') {
      await docRef.set({ status: 'succeeded', paymentIntentId: pi.id, errorMessage: null, repairedFrom: doc.status || null,
        repairedAt: admin.firestore.FieldValue.serverTimestamp(), updatedAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
      out.repaired = true;
      writeServerJournal('update', 'terminalPayments', docRef.id, { status: doc.status || null }, { status: 'succeeded', paymentIntentId: pi.id }, 'terminalPaymentStatus');
    }
    return out;
  });

// 決済のカード情報（ブランド・読み取り方法）を PaymentIntent から取得する。
// 対面(card_present)決済の brand（visa/jcb等）と read_method（contactless=タッチ / contact=挿入）を返す。
// 管理ページ「カード決済ログ」が paymentIntentId を渡して呼び、結果を各ログに保存(キャッシュ)する。
exports.terminalChargeInfo = functions
  .runWith({ secrets: ['STRIPE_SECRET_KEY'] })
  .https.onCall(async (data, context) => {
    await assertStaff(context);
    const stripe = require('stripe')(stripeSecretKey.value());
    const id = data && data.paymentIntentId;
    if (!id || typeof id !== 'string') {
      throw new functions.https.HttpsError('invalid-argument', 'paymentIntentId が必要です');
    }
    const pi = await stripe.paymentIntents.retrieve(String(id), { expand: ['latest_charge'] });
    const ch = pi && pi.latest_charge;
    const cp = ch && ch.payment_method_details && ch.payment_method_details.card_present;
    if (!cp) return { brand: null, readMethod: null, last4: null };
    return { brand: cp.brand || null, readMethod: cp.read_method || null, last4: cp.last4 || null };
  });

// サブスクリプション決済（オンライン継続課金）の履歴を Stripe の請求書(invoice)から取得する。
// 管理ページ「カード決済ログ」の種別=サブスクで表示する（terminalPayments とは別系統）。
exports.subscriptionPayments = functions
  .runWith({ secrets: ['STRIPE_SECRET_KEY'] })
  .https.onCall(async (data, context) => {
    await assertStaff(context);
    try {
    const stripe = require('stripe')(stripeSecretKey.value());
    const limit = Math.min(Math.max(Number(data && data.limit) || 100, 1), 100);
    const params = { limit, status: 'paid' };
    if (data && data.sinceSec) params.created = { gte: Math.floor(Number(data.sinceSec)) };
    const inv = await stripe.invoices.list(params);
    const rows = (inv.data || []).map(function (v) {
      const line = (v.lines && v.lines.data && v.lines.data[0]) || {};
      const priceId = (line.price && line.price.id)
        || (line.pricing && line.pricing.price_details && line.pricing.price_details.price)
        || (line.plan && line.plan.id) || null;
      return {
        id: v.id,
        number: v.number || null,
        created: v.created || null,
        amount: (v.amount_paid != null ? v.amount_paid : (v.total || 0)),
        currency: v.currency || 'jpy',
        customerId: (typeof v.customer === 'string' ? v.customer : (v.customer && v.customer.id)) || null,
        customerEmail: v.customer_email || null,
        customerName: v.customer_name || null,
        priceId: priceId,
        status: v.status || null,
        subscription: (typeof v.subscription === 'string' ? v.subscription : (v.subscription && v.subscription.id)) || null,
        hostedInvoiceUrl: v.hosted_invoice_url || null,
      };
    });
    return { rows: rows, hasMore: !!inv.has_more };
    } catch (e) {
      // Stripe等の実際のエラーを internal で潰さず、メッセージを返す
      throw new functions.https.HttpsError('internal', 'サブスク取得エラー: ' + ((e && e.message) ? e.message : String(e)));
    }
  });

// ── オンライン決済（サイトからのカード決済: オンライン奢り・セミナー等）の一覧 ──
// Stripe Checkout の単発決済（mode=payment）のうち支払い済みのものを返す。サブスク・店頭決済は別系統。
exports.onlinePayments = functions
  .runWith({ secrets: ['STRIPE_SECRET_KEY'] })
  .https.onCall(async (data, context) => {
    await assertStaff(context);
    try {
      const stripe = require('stripe')(stripeSecretKey.value());
      const params = { limit: 100, expand: ['data.payment_intent', 'data.payment_intent.latest_charge'] };
      if (data && data.sinceSec) params.created = { gte: Math.floor(Number(data.sinceSec)) };
      const list = await stripe.checkout.sessions.list(params);
      const sessions = (list.data || []).filter((ss) => ss.mode === 'payment' && ss.payment_status === 'paid');
      const rows = [];
      for (const ss of sessions) {
        const md = ss.metadata || {};
        const pi = ss.payment_intent && typeof ss.payment_intent === 'object' ? ss.payment_intent : null;
        const ch = pi && pi.latest_charge && typeof pi.latest_charge === 'object' ? pi.latest_charge : null;
        const pmd = (ch && ch.payment_method_details) || {};
        const card = pmd.card || {};
        const row = {
          id: ss.id, created: ss.created || null, amount: ss.amount_total || 0,
          type: md.type || 'other', memberId: md.memberId || ss.client_reference_id || null,
          customerEmail: (ss.customer_details && ss.customer_details.email) || null,
          customerName: (ss.customer_details && ss.customer_details.name) || null,
          paymentIntentId: pi ? pi.id : (typeof ss.payment_intent === 'string' ? ss.payment_intent : null),
          refunded: ch ? (ch.amount_refunded || 0) : 0,
          cardBrand: card.brand || null, cardLast4: card.last4 || null,
          // カード以外（Link・PayPay 等）や Apple Pay / Google Pay（ウォレット）も種別が分かるように
          pmType: pmd.type || null, wallet: (card.wallet && card.wallet.type) || null,
          receiptUrl: ch ? (ch.receipt_url || null) : null,
          title: '',
        };
        try {
          if (row.type === 'onlineTreat' && md.treatId) {
            const t = await db.collection('onlineTreats').doc(md.treatId).get();
            if (t.exists) { const d = t.data(); row.title = (d.fromMemberName || '') + ' → ' + (d.toMemberName || '') + '：' + (d.style === 'soda' ? 'ソーダ割り' : 'ストレート') + ' ' + (d.ml || '') + 'ml・' + (d.baseName || ''); row.treatStatus = d.status || null; }
          } else if (row.type === 'seminar' && md.seminarId) {
            const sm = await db.collection('seminars').doc(md.seminarId).get();
            row.title = sm.exists ? (sm.data().title || 'セミナー') : 'セミナー';
          }
        } catch (e) { /* 名称が引けなくても一覧は返す */ }
        rows.push(row);
      }
      return { rows, hasMore: !!list.has_more };
    } catch (e) {
      throw new functions.https.HttpsError('internal', 'オンライン決済の取得エラー: ' + ((e && e.message) ? e.message : String(e)));
    }
  });

// ── 売上と入金（Stripe の残高・入金(payout)・入金ごとの明細）オーナー専用 ──
async function _assertOwnerCtx(context) {
  const role = await resolveStaffRole(context);
  if (role !== 'owner') throw new functions.https.HttpsError('permission-denied', 'オーナー権限が必要です');
}
// 決済の経路を推定: 店頭(WisePad)=card_present、サブスク=invoiceあり、オンライン=Checkout等
function _txCategory(src) {
  if (!src || typeof src !== 'object') return 'other';
  const pmd = src.payment_method_details || {};
  if (pmd.type === 'card_present' || pmd.type === 'interac_present') return 'store';
  if (src.invoice) return 'subscription';
  // 新しい API ではサブスクの請求が charge.invoice に入らないため、説明（Subscription creation/update/cycle）でも判定
  if (/^Subscription\b/i.test(String(src.description || ''))) return 'subscription';
  const md = src.metadata || {};
  if (md.type === 'onlineTreat') return 'onlineTreat';
  if (md.type === 'seminar') return 'seminar';
  return 'online';
}
exports.stripePayouts = functions
  .runWith({ secrets: ['STRIPE_SECRET_KEY'] })
  .https.onCall(async (data, context) => {
    await _assertOwnerCtx(context);
    try {
      const stripe = require('stripe')(stripeSecretKey.value());
      const params = { limit: 100 };
      if (data && data.sinceSec) params.arrival_date = { gte: Math.floor(Number(data.sinceSec)) };
      const [bal, po] = await Promise.all([stripe.balance.retrieve(), stripe.payouts.list(params)]);
      const sum = (arr) => (arr || []).filter((x) => x.currency === 'jpy').reduce((s, x) => s + (x.amount || 0), 0);
      return {
        balance: { available: sum(bal.available), pending: sum(bal.pending) },
        payouts: (po.data || []).map((p) => ({
          id: p.id, amount: p.amount, status: p.status, arrivalDate: p.arrival_date, created: p.created,
          method: p.method, automatic: !!p.automatic, failureMessage: p.failure_message || null,
          bankLast4: (p.destination && typeof p.destination === 'object' && p.destination.last4) || null,
        })),
        hasMore: !!po.has_more,
      };
    } catch (e) {
      throw new functions.https.HttpsError('internal', '入金情報の取得エラー: ' + ((e && e.message) ? e.message : String(e)));
    }
  });
// 1回の入金に含まれる取引（売上・手数料・返金など）の明細と集計
exports.stripePayoutDetail = functions
  .runWith({ secrets: ['STRIPE_SECRET_KEY'], timeoutSeconds: 120 })
  .https.onCall(async (data, context) => {
    await _assertOwnerCtx(context);
    const payoutId = String((data && data.payoutId) || '');
    if (!payoutId) throw new functions.https.HttpsError('invalid-argument', 'payoutId が必要です');
    try {
      const stripe = require('stripe')(stripeSecretKey.value());
      const txs = [];
      let starting_after = null;
      for (let page = 0; page < 10; page++) {
        const p = { payout: payoutId, limit: 100, expand: ['data.source'] };
        if (starting_after) p.starting_after = starting_after;
        const r = await stripe.balanceTransactions.list(p);
        txs.push(...(r.data || []));
        if (!r.has_more || !r.data.length) break;
        starting_after = r.data[r.data.length - 1].id;
      }
      const rows = [];
      const totals = { gross: 0, fee: 0, net: 0, refunds: 0, byCategory: {} };
      txs.forEach((t) => {
        if (t.type === 'payout') return; // 入金そのもの
        const src = t.source && typeof t.source === 'object' ? t.source : null;
        const chargeSrc = src && src.object === 'refund' ? null : src;
        const cat = t.type === 'refund' ? 'refund' : (t.type === 'charge' || t.type === 'payment' ? _txCategory(chargeSrc) : t.type);
        totals.gross += t.amount; totals.fee += t.fee; totals.net += t.net;
        if (t.type === 'refund') totals.refunds += t.amount;
        const c = totals.byCategory[cat] || (totals.byCategory[cat] = { count: 0, gross: 0, fee: 0, net: 0 });
        c.count++; c.gross += t.amount; c.fee += t.fee; c.net += t.net;
        const card = (chargeSrc && chargeSrc.payment_method_details && (chargeSrc.payment_method_details.card || chargeSrc.payment_method_details.card_present)) || {};
        rows.push({
          id: t.id, type: t.type, category: cat, created: t.created, amount: t.amount, fee: t.fee, net: t.net,
          description: t.description || (chargeSrc && chargeSrc.description) || '',
          cardBrand: card.brand || null, cardLast4: card.last4 || null,
          paymentIntentId: (chargeSrc && chargeSrc.payment_intent) || null,
          customerId: (chargeSrc && (typeof chargeSrc.customer === 'string' ? chargeSrc.customer : (chargeSrc.customer && chargeSrc.customer.id))) || null,
          mdMemberId: (chargeSrc && chargeSrc.metadata && chargeSrc.metadata.memberId) || null,
          receiptUrl: (chargeSrc && chargeSrc.receipt_url) || null,
        });
      });
      rows.sort((a, b) => (a.created || 0) - (b.created || 0));
      // 顧客（会員ID・ニックネーム）を解決: ①Stripe顧客ID→members.stripeCustomerId ②店頭決済→terminalPayments→来場→会員 ③metadata.memberId
      const memByDoc = {}, memByCust = {}, memByDisp = {};
      const pick = (d) => ({ docId: d.id, memberId: String((d.data() || {}).memberId || d.id), nickname: (d.data() || {}).nickname || (d.data() || {}).name || '' });
      const chunk = (a) => { const o = []; for (let i = 0; i < a.length; i += 30) o.push(a.slice(i, i + 30)); return o; };
      const custs = [...new Set(rows.map((r) => r.customerId).filter(Boolean))];
      for (const c of chunk(custs)) { const sn = await db.collection('members').where('stripeCustomerId', 'in', c).get(); sn.forEach((d) => { memByCust[d.data().stripeCustomerId] = pick(d); }); }
      const pis = [...new Set(rows.filter((r) => r.category === 'store' && r.paymentIntentId).map((r) => r.paymentIntentId))];
      const piVisit = {};
      for (const c of chunk(pis)) { const sn = await db.collection('terminalPayments').where('paymentIntentId', 'in', c).get(); sn.forEach((d) => { const vk = (d.data().visitKeys || [])[0]; if (vk) piVisit[d.data().paymentIntentId] = vk; }); }
      const vks = [...new Set(Object.values(piVisit))], visitMem = {};
      for (const c of chunk(vks)) { const sn = await db.collection('visits').where(admin.firestore.FieldPath.documentId(), 'in', c).get(); sn.forEach((d) => { if (d.data().memberId) visitMem[d.id] = d.data().memberId; }); }
      const docIds = [...new Set(Object.values(visitMem).concat(rows.map((r) => r.mdMemberId).filter(Boolean)))];
      for (const c of chunk(docIds)) { const sn = await db.collection('members').where(admin.firestore.FieldPath.documentId(), 'in', c).get(); sn.forEach((d) => { memByDoc[d.id] = pick(d); }); }
      const disps = rows.map((r) => r.mdMemberId).filter((x) => x && !memByDoc[x]);
      for (const c of chunk([...new Set(disps)])) { const sn = await db.collection('members').where('memberId', 'in', c).get(); sn.forEach((d) => { memByDisp[String(d.data().memberId)] = pick(d); }); }
      rows.forEach((r) => {
        const m = (r.customerId && memByCust[r.customerId])
          || (r.paymentIntentId && piVisit[r.paymentIntentId] && memByDoc[visitMem[piVisit[r.paymentIntentId]]])
          || (r.mdMemberId && (memByDoc[r.mdMemberId] || memByDisp[r.mdMemberId])) || null;
        if (m) { r.memberId = m.memberId; r.nickname = m.nickname; }
        if (r.paymentIntentId && piVisit[r.paymentIntentId]) r.visitKey = piVisit[r.paymentIntentId];
      });
      return { rows, totals };
    } catch (e) {
      throw new functions.https.HttpsError('internal', '入金明細の取得エラー: ' + ((e && e.message) ? e.message : String(e)));
    }
  });

// ── 個人テキーラログ: 道場注文からの自動登録 ─────────────────────
// 会員(有料)の道場注文(tequila/cocktail)を個人ログ(source=auto)へ同期する。
// 冪等: ログID = 'auto_' + orderId。注文の追加/編集/削除に追従。
// 会員のメモ・評価は自動更新で上書きしない（初回作成時のみ初期化）。

// 会員の有料レベルを解決（手動plan優先 > 有効サブスクgrade > 0）
async function memberPaidLevel(m) {
  if (!m) return 0;
  if (m.plan) {
    const pd = await db.collection('plans').doc(String(m.plan)).get();
    return pd.exists ? (Number(pd.data().level) || 0) : 0;
  }
  if (m.subscriptionStatus === 'active' && m.grade != null && m.grade !== '') {
    const ps = await db.collection('plans').where('level', '==', Number(m.grade)).limit(1).get();
    if (!ps.empty) return Number(ps.docs[0].data().level) || 0;
    return Number(m.grade) || 0;
  }
  return 0;
}

// 注文 → ログ項目（対象外なら null）
function orderToLogFields(o) {
  if (!o || o.served === 0 || o.isAdjustment) return null;
  const pt = String(o.productType || '');
  let bottleId = null; let style = null; let ml = 0;
  if (pt === 'tequila') { bottleId = o.productCode; style = 'straight'; ml = Number(o.qty) || 0; } else if (pt === 'cocktail') { bottleId = o.baseProductCode || null; style = 'cocktail'; ml = Number(o.baseSpiritMl) || 0; } else return null;
  if (!bottleId) return null;
  const od = String(o.orderDate || ''); const ot = String(o.orderTime || '');
  if (od.length < 6) return null;
  const drunkAt = '20' + od.slice(0, 6) + (ot.length >= 4 ? ot.slice(0, 4) : '0000'); // JST
  return { bottleId: String(bottleId), style, amountMl: ml, drunkAt };
}

// 1注文分を同期（作成/更新/削除）。orderData が null なら削除扱い。
async function syncOneOrderLog(orderId, orderData) {
  const logRef = db.collection('tequilaLogs').doc('auto_' + orderId);
  const mapped = orderData ? orderToLogFields(orderData) : null;
  // 対象外/削除 → 対応ログを削除
  if (!mapped) { await logRef.delete().catch(() => {}); return 'deleted'; }
  const customerId = orderData.customerId;
  if (!customerId) { await logRef.delete().catch(() => {}); return 'deleted'; }
  const mdoc = await db.collection('members').doc(String(customerId)).get();
  if (!mdoc.exists) { await logRef.delete().catch(() => {}); return 'skipped'; }
  const m = mdoc.data();
  const level = await memberPaidLevel(m);
  // 未有料 → 新規作成しない（既存ログは残す＝解約後も保持）
  if (!(level > 0) || !m.authUid) return 'skipped';
  // ボトル名（denormalize）
  let bottleName = orderData.productName || mapped.bottleId;
  try { const bd = await db.collection('bottles').doc(mapped.bottleId).get(); if (bd.exists) { const b = bd.data(); bottleName = b.bottleJa || b.bottleEs || b.bottleEn || bottleName; } } catch (e) { /* noop */ }
  const existing = await logRef.get();
  const base = {
    authUid: m.authUid, memberId: String(m.memberId || customerId), memberName: String(m.nickname || m.name || ''),
    drunkAt: mapped.drunkAt, drunkAtLocal: mapped.drunkAt, tz: 'Asia/Tokyo',
    bottleId: mapped.bottleId, bottleName, style: mapped.style, amountMl: mapped.amountMl,
    barId: 'B00000', barText: null, source: 'auto', orderRef: orderId,
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  };
  if (!existing.exists) { base.note = null; base.rating = 0; base.createdAt = admin.firestore.FieldValue.serverTimestamp(); }
  await logRef.set(base, { merge: true });
  return existing.exists ? 'updated' : 'created';
}

// Firestoreトリガー: 注文の書込に追従
exports.syncTequilaLogFromOrder = functions.region('asia-northeast1')
  .firestore.document('orders/{orderId}')
  .onWrite(async (change, context) => {
    try {
      const after = change.after.exists ? change.after.data() : null;
      await syncOneOrderLog(context.params.orderId, after);
    } catch (e) { console.error('syncTequilaLogFromOrder', e.message); }
    return null;
  });

// 過去注文からの取り込み（バックフィル）。
// - 会員本人が呼ぶと自分の分を取り込む（途中入会時など）。
// - スタッフは memberId 指定で任意会員分を取り込める。
exports.backfillTequilaLogs = functions.region('asia-northeast1')
  .https.onCall(async (data, context) => {
    if (!context.auth || context.auth.token.firebase && context.auth.token.firebase.sign_in_provider === 'anonymous') {
      throw new functions.https.HttpsError('unauthenticated', 'ログインが必要です');
    }
    const claimRole = context.auth.token.role;
    const isStaffCaller = (claimRole === 'owner' || claimRole === 'staff');
    let memberId = data && data.memberId;
    if (!isStaffCaller) {
      // 会員は自分の分のみ
      const ms = await db.collection('members').where('authUid', '==', context.auth.uid).limit(1).get();
      if (ms.empty) throw new functions.https.HttpsError('not-found', '会員情報が見つかりません');
      memberId = ms.docs[0].id;
    }
    if (!memberId) throw new functions.https.HttpsError('invalid-argument', 'memberId が必要です');
    const snap = await db.collection('orders').where('customerId', '==', String(memberId)).get();
    let created = 0; let updated = 0; let skipped = 0;
    for (const d of snap.docs) {
      const res = await syncOneOrderLog(d.id, d.data());
      if (res === 'created') created++; else if (res === 'updated') updated++; else skipped++;
    }
    // 一度取り込んだら会員に実行済みフラグを立てる（会員ページの初回バナー制御用）
    await db.collection('members').doc(String(memberId))
      .set({ tequilaLogBackfilledAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true })
      .catch(() => {});
    return { ok: true, orders: snap.size, created, updated, skipped };
  });

// ── SwitchBot 温湿度センサー ───────────────────────────────────────
// 店内の SwitchBot 温湿度計（ハブ連携）の値を定期取得して settings/envSensor に
// キャッシュし、注文作成時（orders onCreate）にその値を注文へスタンプする。
// 秘密情報は Secret Manager に設定:
//   firebase functions:secrets:set SWITCHBOT_TOKEN
//   firebase functions:secrets:set SWITCHBOT_SECRET
// 複数台ある場合は settings/envSensorConfig.deviceId を手動設定（未設定なら自動検出）。
const switchbotToken = defineSecret('SWITCHBOT_TOKEN');
const switchbotSecret = defineSecret('SWITCHBOT_SECRET');

// SwitchBot v1.1 API 署名ヘッダを生成
function switchbotHeaders(token, secret) {
  const crypto = require('crypto');
  const t = Date.now().toString();
  const nonce = crypto.randomUUID();
  const sign = crypto.createHmac('sha256', secret)
    .update(Buffer.from(token + t + nonce, 'utf-8'))
    .digest('base64').toUpperCase();
  return { 'Authorization': token, 'sign': sign, 't': t, 'nonce': nonce, 'Content-Type': 'application/json' };
}

async function switchbotGet(path, token, secret) {
  const resp = await fetch('https://api.switch-bot.com' + path, { method: 'GET', headers: switchbotHeaders(token, secret) });
  const json = await resp.json();
  if (!json || json.statusCode !== 100) {
    throw new Error('SwitchBot API error: ' + (json && (json.message || json.statusCode)) + ' (HTTP ' + resp.status + ')');
  }
  return json.body;
}

// 温湿度計デバイスIDを解決（settings/envSensorConfig.deviceId 優先。無ければ自動検出しキャッシュ）
async function resolveSwitchbotDeviceId(token, secret) {
  const cfg = await db.collection('settings').doc('envSensorConfig').get();
  if (cfg.exists && cfg.data().deviceId) return cfg.data().deviceId;
  const body = await switchbotGet('/v1.1/devices', token, secret);
  const list = (body && body.deviceList) || [];
  // 温湿度計: Meter / MeterPlus / Meter Pro / WoIOSensor(屋外) など。Hub 2 も温湿度を持つ。
  const meter = list.find((d) => /meter|wosensor|woiosensor|hub 2/i.test(String(d.deviceType || '')));
  if (!meter) throw new Error('温湿度計（Meter）デバイスが見つかりません。settings/envSensorConfig.deviceId を手動設定してください');
  await db.collection('settings').doc('envSensorConfig').set({
    deviceId: meter.deviceId, deviceType: meter.deviceType || null, deviceName: meter.deviceName || '',
    autoDetectedAt: admin.firestore.FieldValue.serverTimestamp()
  }, { merge: true });
  return meter.deviceId;
}

// 5分毎に温湿度を取得して settings/envSensor に保存
exports.refreshEnvSensor = functions.region('asia-northeast1')
  .runWith({ secrets: [switchbotToken, switchbotSecret] })
  .pubsub.schedule('every 5 minutes').timeZone('Asia/Tokyo')
  .onRun(async () => {
    const token = switchbotToken.value();
    const secret = switchbotSecret.value();
    if (!token || !secret) { console.warn('refreshEnvSensor: SwitchBot secrets 未設定'); return null; }
    // ── 店内 ──
    try {
      const deviceId = await resolveSwitchbotDeviceId(token, secret);
      const status = await switchbotGet('/v1.1/devices/' + encodeURIComponent(deviceId) + '/status', token, secret);
      const temperature = (typeof status.temperature === 'number') ? status.temperature : null;
      const humidity = (typeof status.humidity === 'number') ? status.humidity : null;
      await db.collection('settings').doc('envSensor').set({
        temperature, humidity, deviceId, deviceType: status.deviceType || null,
        ok: (temperature !== null || humidity !== null),
        readAt: admin.firestore.FieldValue.serverTimestamp(), error: null
      }, { merge: true });
    } catch (e) {
      console.error('refreshEnvSensor (indoor) error:', e);
      await db.collection('settings').doc('envSensor').set({
        ok: false, error: String((e && e.message) || e),
        readAt: admin.firestore.FieldValue.serverTimestamp()
      }, { merge: true });
    }
    // ── 冷凍庫（settings/envSensorConfig.freezerDeviceId が設定されている場合のみ） ──
    try {
      const cfg = await db.collection('settings').doc('envSensorConfig').get();
      const fid = cfg.exists && cfg.data().freezerDeviceId;
      if (fid) {
        const fstat = await switchbotGet('/v1.1/devices/' + encodeURIComponent(fid) + '/status', token, secret);
        const ft = (typeof fstat.temperature === 'number') ? fstat.temperature : null;
        const fh = (typeof fstat.humidity === 'number') ? fstat.humidity : null;
        await db.collection('settings').doc('envSensor').set({
          freezerTemperature: ft, freezerHumidity: fh, freezerDeviceId: fid,
          freezerOk: (ft !== null || fh !== null),
          freezerReadAt: admin.firestore.FieldValue.serverTimestamp(), freezerError: null
        }, { merge: true });
      }
    } catch (fe) {
      console.error('refreshEnvSensor (freezer) error:', fe);
      await db.collection('settings').doc('envSensor').set({
        freezerOk: false, freezerError: String((fe && fe.message) || fe),
        freezerReadAt: admin.firestore.FieldValue.serverTimestamp()
      }, { merge: true });
    }
    return null;
  });

// JST の YYMMDD を返す
function jstYmd6(date) {
  const j = new Date(date.getTime() + 9 * 3600 * 1000);
  const y = j.getUTCFullYear() % 100;
  return String(y).padStart(2, '0') + String(j.getUTCMonth() + 1).padStart(2, '0') + String(j.getUTCDate()).padStart(2, '0');
}

// 注文作成時に、キャッシュ済みの温湿度を注文へスタンプ
// ・既に temperature/humidity がある場合はスキップ（手動入力・再作成を尊重）
// ・キャッシュが古すぎる（30分超）／取得失敗中はスタンプしない（誤記録防止）
// ・orderDate が当日/前日(JST)でない場合はスタンプしない（過去日の手入力注文への誤記録防止）
const ENV_MAX_AGE_MS = 30 * 60 * 1000;
exports.stampOrderEnv = functions.region('asia-northeast1')
  .firestore.document('orders/{orderId}')
  .onCreate(async (snap) => {
    const data = snap.data() || {};
    if (data.temperature != null || data.humidity != null) return null;
    if (data.orderDate) {
      const now = new Date();
      const today = jstYmd6(now);
      const yest = jstYmd6(new Date(now.getTime() - 24 * 3600 * 1000));
      if (data.orderDate !== today && data.orderDate !== yest) return null;
    }
    try {
      const env = await db.collection('settings').doc('envSensor').get();
      if (!env.exists) return null;
      const e = env.data();
      if (e.ok === false) return null;
      const readAtMs = (e.readAt && e.readAt.toMillis) ? e.readAt.toMillis() : 0;
      if (!readAtMs || (Date.now() - readAtMs) > ENV_MAX_AGE_MS) return null;
      const upd = {};
      if (typeof e.temperature === 'number') upd.temperature = e.temperature;
      if (typeof e.humidity === 'number') upd.humidity = e.humidity;
      if (!Object.keys(upd).length) return null;
      upd.envAt = e.readAt;
      upd.envSource = 'switchbot';
      await snap.ref.set(upd, { merge: true });
      return null;
    } catch (err) {
      console.error('stampOrderEnv error:', err);
      return null;
    }
  });

// 外気（千葉市中央区長洲1丁目付近）の気温・湿度を Open-Meteo から取得（APIキー不要・無料・商用可）
const CHIBA_LAT = 35.598, CHIBA_LON = 140.116;
async function fetchOutdoorWeather() {
  try {
    const url = 'https://api.open-meteo.com/v1/forecast?latitude=' + CHIBA_LAT + '&longitude=' + CHIBA_LON +
      '&current=temperature_2m,relative_humidity_2m&timezone=Asia%2FTokyo';
    const resp = await fetch(url);
    const json = await resp.json();
    const c = json && json.current;
    if (!c) return { t: null, h: null };
    return {
      t: (typeof c.temperature_2m === 'number') ? c.temperature_2m : null,
      h: (typeof c.relative_humidity_2m === 'number') ? c.relative_humidity_2m : null
    };
  } catch (e) { console.warn('fetchOutdoorWeather error:', e); return { t: null, h: null }; }
}

// 毎時、店内(settings/envSensor)＋外気(Open-Meteo)の温湿度を envLog に記録（時間毎グラフ・月次分析用）
// ・doc id = YYYYMMDDHH（JST）で1時間1件。冪等（merge）。
// ・店内キャッシュが20分超で古い/取得失敗中は店内値は欠測扱い（null）。外気は毎回取得。
// 負荷: 実行24回/日・書込24件/日・外部API24回/日と極小。
exports.logEnvHourly = functions.region('asia-northeast1')
  .pubsub.schedule('every 60 minutes').timeZone('Asia/Tokyo')
  .onRun(async () => {
    try {
      const env = await db.collection('settings').doc('envSensor').get();
      const e = env.exists ? env.data() : {};
      const readAtMs = (e.readAt && e.readAt.toMillis) ? e.readAt.toMillis() : 0;
      const indoorFresh = e.ok !== false && readAtMs && (Date.now() - readAtMs) <= 20 * 60 * 1000;
      const fReadAtMs = (e.freezerReadAt && e.freezerReadAt.toMillis) ? e.freezerReadAt.toMillis() : 0;
      const freezerFresh = e.freezerOk !== false && fReadAtMs && (Date.now() - fReadAtMs) <= 20 * 60 * 1000;
      const out = await fetchOutdoorWeather();
      const j = new Date(Date.now() + 9 * 3600 * 1000); // JST
      const p2 = (n) => String(n).padStart(2, '0');
      const Y = j.getUTCFullYear(), M = p2(j.getUTCMonth() + 1), D = p2(j.getUTCDate()), H = j.getUTCHours();
      const ymd = '' + Y + M + D;
      const id = ymd + p2(H);
      await db.collection('envLog').doc(id).set({
        ts: admin.firestore.FieldValue.serverTimestamp(),
        temperature: (indoorFresh && typeof e.temperature === 'number') ? e.temperature : null,
        humidity: (indoorFresh && typeof e.humidity === 'number') ? e.humidity : null,
        outdoorTemperature: out.t,
        outdoorHumidity: out.h,
        freezerTemperature: (freezerFresh && typeof e.freezerTemperature === 'number') ? e.freezerTemperature : null,
        freezerHumidity: (freezerFresh && typeof e.freezerHumidity === 'number') ? e.freezerHumidity : null,
        date: ymd, ym: '' + Y + M, hour: H
      }, { merge: true });
      return null;
    } catch (err) {
      console.error('logEnvHourly error:', err);
      return null;
    }
  });

// SwitchBotの温湿度計デバイス一覧（現在値つき）を返す。管理画面でセンサー割り当てに使う。
exports.listSwitchbotMeters = functions.region('asia-northeast1')
  .runWith({ secrets: [switchbotToken, switchbotSecret] })
  .https.onCall(async (data, context) => {
    await assertStaff(context);
    const token = switchbotToken.value();
    const secret = switchbotSecret.value();
    if (!token || !secret) throw new functions.https.HttpsError('failed-precondition', 'SwitchBotのトークンが未設定です');
    const body = await switchbotGet('/v1.1/devices', token, secret);
    const all = (body && body.deviceList) || [];
    // 温湿度を持ちうるデバイスに限定（Meter系 / Hub 2 / 屋外センサー）
    const candidates = all.filter((d) => /meter|hub\s?2|iosensor|wocsensor|sensor/i.test((d.deviceType || '')));
    const meters = [];
    for (const d of candidates.slice(0, 30)) {
      let t = null, h = null, err = null;
      try {
        const s = await switchbotGet('/v1.1/devices/' + encodeURIComponent(d.deviceId) + '/status', token, secret);
        t = (typeof s.temperature === 'number') ? s.temperature : null;
        h = (typeof s.humidity === 'number') ? s.humidity : null;
      } catch (e) { err = String((e && e.message) || e); }
      if (t !== null || h !== null) meters.push({ deviceId: d.deviceId, deviceName: d.deviceName || '', deviceType: d.deviceType || '', temperature: t, humidity: h });
    }
    const cfg = await db.collection('settings').doc('envSensorConfig').get();
    const c = cfg.exists ? cfg.data() : {};
    return { meters, indoorDeviceId: c.deviceId || null, freezerDeviceId: c.freezerDeviceId || null };
  });

// センサー割り当て（店内/冷凍庫のdeviceId）を保存。スタッフ可。
exports.setEnvSensorDevices = functions.region('asia-northeast1')
  .https.onCall(async (data, context) => {
    await assertStaff(context);
    const upd = {};
    if (data && typeof data.indoorDeviceId === 'string') upd.deviceId = data.indoorDeviceId.trim() || null;
    if (data && typeof data.freezerDeviceId === 'string') upd.freezerDeviceId = data.freezerDeviceId.trim() || null;
    if (!Object.keys(upd).length) throw new functions.https.HttpsError('invalid-argument', '設定する項目がありません');
    upd.updatedAt = admin.firestore.FieldValue.serverTimestamp();
    await db.collection('settings').doc('envSensorConfig').set(upd, { merge: true });
    return { ok: true, indoorDeviceId: upd.deviceId !== undefined ? upd.deviceId : null, freezerDeviceId: upd.freezerDeviceId !== undefined ? upd.freezerDeviceId : null };
  });

// ── カレンダーHTMLをサイトリポジトリへ公開（owner専用・GitHubトークンはFirestoreに保存） ──
// ブラウザにトークンを保存しないため、都度の再入力が不要になる（初回のみ入力）。
exports.publishCalendar = functions.region('asia-northeast1')
  .https.onCall(async (data, context) => {
    if (!context.auth) throw new functions.https.HttpsError('unauthenticated', '認証が必要です');
    // owner判定（claim または members.role）
    let isOwner = context.auth.token && context.auth.token.role === 'owner';
    if (!isOwner) {
      const cs = await db.collection('members').where('authUid', '==', context.auth.uid).limit(1).get();
      isOwner = !cs.empty && cs.docs[0].data().role === 'owner';
    }
    if (!isOwner) throw new functions.https.HttpsError('permission-denied', 'オーナー権限が必要です');

    const files = Array.isArray(data && data.files) ? data.files : [];
    if (!files.length) throw new functions.https.HttpsError('invalid-argument', 'ファイルがありません');
    for (const f of files) {
      if (!f || typeof f.path !== 'string' || typeof f.content !== 'string') {
        throw new functions.https.HttpsError('invalid-argument', 'ファイル形式が不正です');
      }
      if (!/^calendar\/[A-Za-z0-9_.\-]+\.(html|js|json)$/.test(f.path)) {
        throw new functions.https.HttpsError('invalid-argument', 'パスが不正です: ' + f.path);
      }
      if (f.content.length > 800000) {
        throw new functions.https.HttpsError('invalid-argument', 'ファイルが大きすぎます: ' + f.path);
      }
    }

    const cfgRef = db.collection('appConfig').doc('github');
    let token = (data && typeof data.token === 'string' && data.token.trim()) ? data.token.trim() : '';
    if (token) {
      await cfgRef.set({ calToken: token, calTokenUpdatedAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
    } else {
      const snap = await cfgRef.get();
      token = (snap.exists && snap.data().calToken) || '';
    }
    if (!token) throw new functions.https.HttpsError('failed-precondition', 'GitHubトークンが未設定です。初回のみトークンを入力してください。');

    const owner = 'teqmae23', repo = 'tequiladojo-site', branch = 'main';
    const results = [];
    for (const f of files) {
      const url = 'https://api.github.com/repos/' + owner + '/' + repo + '/contents/' + f.path;
      const headers = {
        'Authorization': 'token ' + token,
        'Accept': 'application/vnd.github.v3+json',
        'Content-Type': 'application/json',
        'User-Agent': 'tequiladojo-calendar'
      };
      let sha = null;
      const getRes = await fetch(url + '?ref=' + encodeURIComponent(branch), { headers });
      if (getRes.status === 401) throw new functions.https.HttpsError('unauthenticated', 'GitHubトークンが無効です。トークンを入力し直してください。');
      if (getRes.ok) { const j = await getRes.json(); sha = (j && j.sha) || null; }
      const body = { message: 'Update ' + f.path, content: Buffer.from(f.content, 'utf8').toString('base64'), branch };
      if (sha) body.sha = sha;
      const putRes = await fetch(url, { method: 'PUT', headers, body: JSON.stringify(body) });
      if (putRes.status === 401) throw new functions.https.HttpsError('unauthenticated', 'GitHubトークンが無効です。トークンを入力し直してください。');
      if (!putRes.ok) {
        const t = await putRes.text();
        throw new functions.https.HttpsError('internal', 'GitHub API error (' + f.path + '): ' + putRes.status + ' ' + t.slice(0, 200));
      }
      results.push({ path: f.path, ok: true });
    }
    return { ok: true, files: results };
  });

// ── 三菱UFJ 窓口為替相場(TTS/TTB)をサーバー側で取得（スタッフのみ） ──
// 管理画面「窓口レート」の実レート自動入力用。ページHTMLを取得し通貨コード毎に TTS/TTB を抽出。
// 通貨コード(USD/MXN等)・数値はASCIIのため、ページの文字コードに依存せず抽出できる。
// 三菱UFJは平日11時頃に当日レートを公開（それ以前は前営業日分が表示される）。
exports.getBankRatesMUFG = functions.region('asia-northeast1')
  .runWith({ timeoutSeconds: 30, memory: '256MB' })
  .https.onCall(async (data, context) => {
    // 権限: owner/staff（Custom Claims か staffRoles フォールバック）
    let role = (context.auth && context.auth.token && context.auth.token.role) || '';
    if (role !== 'owner' && role !== 'staff') {
      try {
        const uid = context.auth && context.auth.uid;
        if (uid) { const d = await db.collection('staffRoles').doc(uid).get(); role = d.exists ? (d.data().role || '') : ''; }
      } catch (e) {}
    }
    if (role !== 'owner' && role !== 'staff') {
      throw new functions.https.HttpsError('permission-denied', 'スタッフ権限が必要です');
    }
    // bk.mufg.jp は数値をJSで描画するため静的HTMLは「----」。実数値が入るサーバー描画の
    // MURC(三菱UFJリサーチ&コンサルティング)を優先し、数値(小数)を含むページを採用する。
    const urls = [
      'https://www.murc-kawasesouba.jp/fx/index.php',
      'https://www.murc-kawasesouba.jp/fx/',
      'https://www.bk.mufg.jp/ippan/kinri/list_j/kinri/kawase.html'
    ];
    const diag = [];
    let text = '', picked = '';
    for (const u of urls) {
      try {
        const resp = await fetch(u, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; tequiladojo-rate-fetcher)' }, redirect: 'follow' });
        const body = await resp.text();
        const t = body.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/[\s　]+/g, ' ');
        const hasDec = /\d+\.\d{2}\b/.test(t);
        const li = t.search(/米ドル|USD/);
        diag.push({ url: u, status: resp.status, len: body.length, hasDecimal: hasDec, ctx: li >= 0 ? t.slice(li, li + 140) : null });
        if (!text && hasDec && li >= 0) { text = t; picked = u; break; } // 数値のあるページを採用
      } catch (e) { diag.push({ url: u, error: String((e && e.message) || e) }); }
    }
    const wanted = (data && Array.isArray(data.codes) && data.codes.length)
      ? data.codes.map(function (c) { return String(c).toUpperCase(); })
      : ['USD','EUR','MXN','GBP','AUD','CAD','CHF','CNY','HKD','KRW','SGD','THB','NZD','ZAR','SEK','NOK','DKK'];
    const rates = {};
    wanted.forEach(function (code) {
      if (!/^[A-Z]{3}$/.test(code) || !text) return;
      const m = new RegExp('\\b' + code + '\\b\\s+(unquoted|\\d+(?:\\.\\d+)?)\\s+(unquoted|\\d+(?:\\.\\d+)?)').exec(text);
      if (m) {
        rates[code] = {
          s: (m[1] === 'unquoted' ? null : parseFloat(m[1])),
          b: (m[2] === 'unquoted' ? null : parseFloat(m[2]))
        };
      }
    });
    const found = Object.keys(rates).length;
    const res = { source: 'mufg', asof: new Date().toISOString().slice(0, 10), rates: rates, found: found, diag: diag, picked: picked };
    if (!found) {
      // レイアウト確認用に、採用ページ(数値あり)の「米ドル」周辺を広めに返す
      const li = text.search(/米ドル|USD/);
      res.sample = li >= 0 ? text.slice(Math.max(0, li - 40), li + 2400) : (text || '').slice(0, 2400);
    }
    return res;
  });

// ── 為替の実レートを3社まとめて取得（三菱UFJ=MURC / GPA / プレスティア）スタッフのみ ──
// 各社の公開ページをサーバー側で取得し、通貨ごとに売買を抽出。抽出できない社は診断情報を返す。
exports.getBankRatesLive = functions.region('asia-northeast1')
  .runWith({ timeoutSeconds: 60, memory: '256MB' })
  .https.onCall(async (data, context) => {
    let role = (context.auth && context.auth.token && context.auth.token.role) || '';
    if (role !== 'owner' && role !== 'staff') {
      try { const uid = context.auth && context.auth.uid; if (uid) { const d = await db.collection('staffRoles').doc(uid).get(); role = d.exists ? (d.data().role || '') : ''; } } catch (e) {}
    }
    if (role !== 'owner' && role !== 'staff') throw new functions.https.HttpsError('permission-denied', 'スタッフ権限が必要です');

    const UA = 'Mozilla/5.0 (compatible; tequiladojo-rate-fetcher)';
    const codes = (data && Array.isArray(data.codes) && data.codes.length)
      ? data.codes.map(function (c) { return String(c).toUpperCase(); }) : ['USD', 'MXN', 'EUR'];
    const JP = { USD:'米ドル', EUR:'ユーロ', MXN:'メキシコ', GBP:'英ポンド', AUD:'豪ドル', CAD:'カナダ', CHF:'スイス', CNY:'中国', HKD:'香港', KRW:'ウォン', SGD:'シンガポール', THB:'バーツ', NZD:'ニュージーランド', ZAR:'ランド' };

    async function grab(urls) {
      const diag = []; let text = '', picked = '';
      for (const u of urls) {
        try {
          const resp = await fetch(u, { headers: { 'User-Agent': UA }, redirect: 'follow' });
          const body = await resp.text();
          const t = body.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/[\s　]+/g, ' ');
          const hasDec = /\d+\.\d{2}\b/.test(t);
          const li = t.search(/米ドル|USD/);
          diag.push({ url: u, status: resp.status, len: body.length, hasDecimal: hasDec, ctx: li >= 0 ? t.slice(li, li + 160) : null });
          if (!text && hasDec) { text = t; picked = u; break; }
        } catch (e) { diag.push({ url: u, error: String((e && e.message) || e) }); }
      }
      return { text: text, picked: picked, diag: diag };
    }
    function sampleOf(text) { if (!text) return ''; const li = text.search(/米ドル|USD|ドル/); return li >= 0 ? text.slice(Math.max(0, li - 60), li + 2400) : text.slice(0, 2400); }
    // MUFG(MURC): code の直後に TTS TTB が並ぶ
    function parseMURC(text) {
      const r = {}; if (!text) return r;
      codes.forEach(function (code) {
        const m = new RegExp('\\b' + code + '\\b\\s+(unquoted|\\d+(?:\\.\\d+)?)\\s+(unquoted|\\d+(?:\\.\\d+)?)').exec(text);
        if (m) r[code] = { s: (m[1] === 'unquoted' ? null : parseFloat(m[1])), b: (m[2] === 'unquoted' ? null : parseFloat(m[2])) };
      });
      return r;
    }
    // 汎用: コード or 和名の直後の最初の2つの小数を s,b とみなす（GPA/プレスティア暫定）
    function parseGeneric(text) {
      const r = {}; if (!text) return r;
      codes.forEach(function (code) {
        let m = new RegExp('\\b' + code + '\\b[^0-9]{0,24}?(\\d+(?:\\.\\d+)?)[^0-9]{1,16}?(\\d+(?:\\.\\d+)?)').exec(text);
        if (!m && JP[code]) m = new RegExp(JP[code] + '[^0-9]{0,48}?(\\d+(?:\\.\\d+)?)[^0-9]{1,16}?(\\d+(?:\\.\\d+)?)').exec(text);
        if (m) r[code] = { s: parseFloat(m[1]), b: parseFloat(m[2]) };
      });
      return r;
    }
    // GPA(成田・両替所): 「通貨名 レート 紙幣単位 コード」形式。レートは購入(お客様が外貨を買う=売/TTS相当)の1本。
    // 例: 「アメリカ ドル 162.28 100・50…・1 USD」「メキシコ ペソ 10.74 500・100… MXN」。買取(b)は当ページに無いため null。
    function parseGPA(text) {
      const r = {}; if (!text) return r;
      codes.forEach(function (code) {
        const m = new RegExp('(\\d+(?:\\.\\d+)?)\\s+[\\d,\\s・]+?\\s+' + code + '\\b').exec(text);
        if (m) r[code] = { s: parseFloat(m[1]), b: null };
      });
      return r;
    }
    const sources = {};
    // 三菱UFJ(MURC): 確定済みパーサ。ready=true で会員表示に採用
    const gM = await grab(['https://www.murc-kawasesouba.jp/fx/index.php', 'https://www.murc-kawasesouba.jp/fx/']);
    { const rates = parseMURC(gM.text); sources.mufg = { rates: rates, ready: true, diag: gM.diag, picked: gM.picked }; if (!Object.keys(rates).length) sources.mufg.sample = sampleOf(gM.text); }
    // GPA: 確定済み(購入レート=売)。ready=true
    const gG = await grab(['https://gpa-exchange-onlinestore.jp/rate', 'https://www.gpa-net.co.jp/ja/passenger-service/rate/']);
    { const rates = parseGPA(gG.text); sources.gpa = { rates: rates, ready: true, diag: gG.diag, picked: gG.picked }; if (!Object.keys(rates).length) sources.gpa.sample = sampleOf(gG.text); }
    // プレスティア(SMBC信託): 公開XML FX_INT.xml がTTS/仲値/TTBを保持（サーバー描画・静的・Akamai非対象）。
    // 構造: <ratetable id="foreignexchange1"> の各 <row> に「通貨名 (CODE)」「TTS」「仲値」「TTB」。
    // TTS=売(お客さまが外貨を買う=s) / TTB=買(お客さまが外貨を売る=b)。MUFGと同じ s/b 規約。
    function parsePrestiaFX(xml) {
      const r = {}; if (!xml) return r;
      codes.forEach(function (code) {
        // 「(CODE)</col>」の後に続く3つの数値(TTS・仲値・TTB)を取得
        const re = new RegExp('\\(' + code + '\\)\\s*<\\/col>\\s*<col[^>]*>\\s*([\\d.]+|--)\\s*<\\/col>\\s*<col[^>]*>\\s*([\\d.]+|--)\\s*<\\/col>\\s*<col[^>]*>\\s*([\\d.]+|--)\\s*<\\/col>', 'i');
        const m = re.exec(xml);
        if (m) {
          const s = (m[1] === '--') ? null : parseFloat(m[1]);
          const b = (m[3] === '--') ? null : parseFloat(m[3]);
          if (s != null || b != null) r[code] = { s: s, b: b };
        }
      });
      return r;
    }
    { // プレスティア: FX_INT.xml から実レート抽出。ready=true で会員表示に採用
      let xml = '', status = 0, err = null;
      try {
        const rp = await fetch('https://www.smbctb.co.jp/common/xml/FX_INT.xml', { headers: { 'User-Agent': UA, 'Referer': 'https://www.smbctb.co.jp/about_interest_rate/exchange_list.html' } });
        status = rp.status; xml = await rp.text();
      } catch (e) { err = String((e && e.message) || e); }
      const rates = parsePrestiaFX(xml);
      // 更新時刻(caption「現在 : 2026/09/25 15:00」)を抽出
      let asof = null; const cm = /<caption>\s*現在\s*:\s*([^<]+?)\s*<\/caption>/.exec(xml); if (cm) asof = cm[1];
      sources.prestia = { rates: rates, ready: true, source: 'FX_INT.xml', asof: asof, diag: { status: status, len: (xml || '').length, found: Object.keys(rates).length, error: err } };
      if (!Object.keys(rates).length) { sources.prestia.ready = false; sources.prestia.sample = sampleOf((xml || '').replace(/<[^>]+>/g, ' ').replace(/[\s　]+/g, ' ')); }
    }
    return { asof: new Date().toISOString().slice(0, 10), sources: sources };
  });

// ══════════════════════════════════════════════════════════════════
// オンライン奢り（マイ道場からの奢り。Stripe Checkout 決済 / 承認で注文登録）
// 受取会員は当面 260003（テキミチ）固定。決済系は us-central1（Stripe関数群）に置く。
// ══════════════════════════════════════════════════════════════════
const TREAT_RECIPIENT_ID = '260003';
function _treatHms() { // JST の HHMMSS
  const d = new Date(Date.now() + 9 * 3600 * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return p(d.getUTCHours()) + p(d.getUTCMinutes()) + p(d.getUTCSeconds());
}
function _treatMsg(v) { return String(v == null ? '' : v).trim().slice(0, 100); }

// 会員が奢りを作成し、Stripe Checkout（一回払い）のURLを返す
exports.createTreatCheckout = functions
  .runWith({ secrets: ['STRIPE_SECRET_KEY'] })
  .https.onCall(async (data, context) => {
    if (!context.auth || (context.auth.token.firebase && context.auth.token.firebase.sign_in_provider === 'anonymous')) {
      throw new functions.https.HttpsError('unauthenticated', 'ログインが必要です');
    }
    const stripe = require('stripe')(stripeSecretKey.value());
    const origin = safeSubOrigin(data && data.origin);
    const lang = normalizeLang(data && data.lang);
    const style = (data && data.style) === 'soda' ? 'soda' : 'straight';
    const baseBottleId = String((data && data.baseBottleId) || '');
    const message = _treatMsg(data && data.message);
    let ml = parseInt(data && data.ml, 10);
    if (style === 'soda') ml = 30;
    if ([10, 20, 30].indexOf(ml) < 0) throw new functions.https.HttpsError('invalid-argument', '量が不正です');
    if (!baseBottleId) throw new functions.https.HttpsError('invalid-argument', 'テキーラを選択してください');

    const msnap = await db.collection('members').where('authUid', '==', context.auth.uid).limit(1).get();
    if (msnap.empty) throw new functions.https.HttpsError('not-found', '会員情報が見つかりません');
    const memberRef = msnap.docs[0].ref;
    const member = msnap.docs[0].data();
    const fromMemberId = String(member.memberId || msnap.docs[0].id);
    const fromMemberName = member.nickname || member.name || fromMemberId;

    const bsnap = await db.collection('bottleData').doc(baseBottleId).get();
    if (!bsnap.exists) throw new functions.https.HttpsError('not-found', 'テキーラが見つかりません');
    const b = bsnap.data();
    const price10 = parseInt(b.price != null ? b.price : (b.unitPrice != null ? b.unitPrice : b.price10), 10) || 0;
    if (price10 < 300) throw new functions.https.HttpsError('failed-precondition', 'このテキーラは対象外です（10ml 300円以上のみ）');
    // テキーラは Es 名（bottleEs）が正式名称。AuthRole.bdName(b,'es') と同じ優先順で解決し、
    // 空のときのみ ID にフォールバックする（従来は bottleEs を見ずに ID になっていた）。
    let baseName = b.bottleEsBase || b.bottleEs || b.bottleJaBase || b.bottleJa || b.bottleEn || b.bottleName || b.name || baseBottleId;
    {
      const sfx = String(b.suffix || '').trim();
      if (sfx) baseName = baseName.replace(new RegExp(' ?\\(' + sfx.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\)$'), '') + ' (' + sfx + ')';
    }
    // NOM=蒸留所ID=brandId/bottleIdの先頭4桁。nom優先、無ければ紐づくID先頭4桁。"T000"等の仮IDは保存しない。
    let nom = String((b.nom != null ? b.nom : '')).trim();
    if (!/^\d{4}$/.test(nom)) {
      const cand = [b.brandId, b.bottleId, b.baseBottleId, b.productCode, baseBottleId, b.id];
      nom = '';
      for (const c of cand) { const p = String(c == null ? '' : c).trim().slice(0, 4); if (/^\d{4}$/.test(p)) { nom = p; break; } }
    }

    const tequilaAmount = Math.round(price10 * ml / 10);
    const sodaFee = style === 'soda' ? 100 : 0;
    const amount = tequilaAmount + sodaFee;
    if (amount <= 0) throw new functions.https.HttpsError('failed-precondition', '金額が不正です');

    let storeOpen = false, sessionDate = null;
    try {
      const ss = await db.collection('storeStatus').doc('current').get();
      if (ss.exists) { storeOpen = ss.data().status === 'open'; sessionDate = ss.data().sessionDate || null; }
    } catch (e) { /* noop */ }

    // 受取会員: memberId(displayId=260003) で検索し、ドキュメントID(realId)と authUid を取得。
    // visits.memberId / orders.customerId は members のドキュメントID(realId)なので、承認時の
    // 来場照合にはこの toMemberDocId を使う（displayId とは別物）。
    let toName = 'テキミチ', toUid = null, toDocId = TREAT_RECIPIENT_ID;
    try {
      const rq = await db.collection('members').where('memberId', '==', TREAT_RECIPIENT_ID).limit(1).get();
      if (!rq.empty) { toName = rq.docs[0].data().nickname || rq.docs[0].data().name || toName; toUid = rq.docs[0].data().authUid || null; toDocId = rq.docs[0].id; }
    } catch (e) { /* noop */ }

    const treatRef = db.collection('onlineTreats').doc();
    const treatId = treatRef.id;
    await treatRef.set({
      treatId, fromUid: context.auth.uid, fromMemberId, fromMemberName,
      toMemberId: TREAT_RECIPIENT_ID, toMemberDocId: toDocId, toMemberName: toName, toUid: toUid,
      style, baseBottleId, baseProductCode: baseBottleId, baseName, nom,
      ml, soda: style === 'soda',
      unitPrice10: price10, tequilaAmount, sodaFee, amount,
      message: message || null, reply: null, replyAt: null,
      status: 'created', storeOpenAtCreate: storeOpen, sessionDateAtCreate: sessionDate,
      thanksAck: false,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    const desc = 'オンライン奢り: ' + baseName + '（' + (style === 'soda' ? ('ソーダ割 ' + ml + 'ml') : ('ストレート ' + ml + 'ml')) + '）→ ' + toName;
    async function freshCustomerId() {
      const c = await stripe.customers.create({ email: (member && (member.email || member.authEmail)) || undefined, name: (member && member.name) || '', metadata: { memberId: fromMemberId } });
      await memberRef.update({ stripeCustomerId: c.id });
      return c.id;
    }
    function sessionParams(cust) {
      return {
        mode: 'payment',
        customer: cust,
        line_items: [{ price_data: { currency: 'jpy', unit_amount: amount, product_data: { name: desc } }, quantity: 1 }],
        client_reference_id: fromMemberId,
        metadata: { type: 'onlineTreat', treatId, memberId: fromMemberId },
        payment_intent_data: { metadata: { type: 'onlineTreat', treatId } },
        success_url: origin + '/member_treat.html?paid=1&t=' + treatId,
        cancel_url: origin + '/member_treat.html?canceled=1&t=' + treatId,
        locale: lang,
      };
    }
    let session;
    try {
      const customerId = await resolveValidCustomerId(stripe, memberRef, member, fromMemberId);
      session = await stripe.checkout.sessions.create(sessionParams(customerId));
    } catch (e) {
      const stale = e && e.code === 'resource_missing' && e.param === 'customer';
      if (stale) { const cid = await freshCustomerId(); session = await stripe.checkout.sessions.create(sessionParams(cid)); }
      else {
        console.error('createTreatCheckout stripe error', { treatId, code: e && e.code, message: e && e.message });
        throw new functions.https.HttpsError('failed-precondition', '決済の開始に失敗しました: ' + ((e && e.message) || 'Stripe error'));
      }
    }
    await treatRef.update({ stripeSessionId: session.id });
    return { url: session.url, treatId };
  });

// 未決済（created のまま）の奢りについて、Stripe 側の状態と失敗理由を調べる（スタッフ用）。
// Checkout セッション → PaymentIntent → 最新の Charge の順に辿り、拒否コード・3Dセキュア等の理由を返す。
// Stripe 上は支払い済みなのに Webhook を取りこぼして created のままのものは、paid に復旧する。
exports.treatPaymentStatus = functions
  .runWith({ secrets: ['STRIPE_SECRET_KEY'] })
  .https.onCall(async (data, context) => {
    if (!context.auth || (context.auth.token.role !== 'owner' && context.auth.token.role !== 'staff')) {
      throw new functions.https.HttpsError('permission-denied', 'スタッフ権限が必要です');
    }
    const ids = (Array.isArray(data && data.treatIds) ? data.treatIds : [data && data.treatId]).filter(Boolean).slice(0, 20).map(String);
    const stripe = require('stripe')(stripeSecretKey.value());
    const out = [];
    for (const treatId of ids) {
      const r = { treatId };
      try {
        const tref = db.collection('onlineTreats').doc(treatId);
        const tsnap = await tref.get();
        if (!tsnap.exists) { r.error = '奢りが見つかりません'; out.push(r); continue; }
        const t = tsnap.data();
        r.status = t.status;
        if (!t.stripeSessionId) { r.summary = '決済画面（Stripe Checkout）が作成されていません。決済開始時にエラーになった可能性があります。'; out.push(r); continue; }
        const ss = await stripe.checkout.sessions.retrieve(t.stripeSessionId, { expand: ['payment_intent', 'payment_intent.latest_charge'] });
        r.session = { status: ss.status, payment_status: ss.payment_status, expires_at: ss.expires_at || null, created: ss.created || null };
        const pi = ss.payment_intent && typeof ss.payment_intent === 'object' ? ss.payment_intent : null;
        if (pi) {
          const le = pi.last_payment_error || null;
          r.paymentIntent = {
            id: pi.id, status: pi.status,
            lastError: le ? { type: le.type || null, code: le.code || null, decline_code: le.decline_code || null, message: le.message || null } : null,
          };
          const ch = pi.latest_charge && typeof pi.latest_charge === 'object' ? pi.latest_charge : null;
          if (ch) {
            const oc = ch.outcome || {};
            const pmc = (ch.payment_method_details && ch.payment_method_details.card) || {};
            r.charge = {
              status: ch.status, failure_code: ch.failure_code || null, failure_message: ch.failure_message || null,
              outcome: { network_status: oc.network_status || null, reason: oc.reason || null, seller_message: oc.seller_message || null, type: oc.type || null, risk_level: oc.risk_level || null },
              card: { brand: pmc.brand || null, last4: pmc.last4 || null, country: pmc.country || null, three_d_secure: (pmc.three_d_secure && pmc.three_d_secure.result) || null },
            };
          }
        }
        // 要約（日本語）
        if (ss.payment_status === 'paid') {
          r.summary = 'Stripe 上は支払い済みです（決済完了の通知を取りこぼしていました）。承認待ちに復旧しました。';
          if (t.status === 'created') {
            await tref.update({ status: 'paid', paymentIntentId: pi ? pi.id : (ss.payment_intent || null), amountPaid: ss.amount_total || null, paidAt: admin.firestore.FieldValue.serverTimestamp(), recoveredByStatusCheck: true });
            r.recovered = true;
          }
        } else if (!pi) {
          r.summary = (ss.status === 'expired' ? '決済画面の有効期限切れ。' : '決済画面は開かれたままです。') + 'カード情報の送信（支払いボタン）まで進んでいません（途中で閉じた・戻った等）。';
        } else {
          const le = r.paymentIntent.lastError, ch = r.charge;
          const parts = [];
          if (pi.status === 'requires_action') parts.push('3Dセキュア（本人認証）の途中で止まっています。');
          if (le && le.code === 'payment_intent_authentication_failure') parts.push('3Dセキュア（本人認証）に失敗しました。');
          if (le && le.decline_code) parts.push('カード会社の拒否（' + le.decline_code + '）。');
          if (ch && ch.outcome && ch.outcome.type === 'blocked') parts.push('Stripe の不正検知（Radar）でブロックされました（' + (ch.outcome.reason || '') + '）。');
          if (le && le.message) parts.push('Stripe のメッセージ: ' + le.message);
          if (!parts.length) parts.push('支払いは未完了です（PaymentIntent: ' + pi.status + '）。');
          r.summary = parts.join(' ');
        }
      } catch (e) {
        r.error = String(e && e.message ? e.message : e).slice(0, 300);
      }
      out.push(r);
    }
    return { ok: true, results: out };
  });

// スタッフが奢りを承認（承認済）。この時点では注文を作らない。
// 実際の提供（注文＝未提供）と売上計上は drinkOnlineTreat（奢り管理の「飲む」）で行う。
exports.approveOnlineTreat = functions
  .https.onCall(async (data, context) => {
    if (!context.auth || (context.auth.token.role !== 'owner' && context.auth.token.role !== 'staff')) {
      throw new functions.https.HttpsError('permission-denied', 'スタッフ権限が必要です');
    }
    const treatId = String((data && data.treatId) || '');
    if (!treatId) throw new functions.https.HttpsError('invalid-argument', 'treatId が必要です');
    const tref = db.collection('onlineTreats').doc(treatId);
    const tsnap = await tref.get();
    if (!tsnap.exists) throw new functions.https.HttpsError('not-found', '奢りが見つかりません');
    if (tsnap.data().status !== 'paid') throw new functions.https.HttpsError('failed-precondition', 'この奢りは承認できません（状態: ' + tsnap.data().status + '）');
    await tref.update({ status: 'approved', approvedAt: admin.firestore.FieldValue.serverTimestamp(), approvedByUid: context.auth.uid });
    return { ok: true };
  });

// スタッフが奢り管理で「飲む」→ 受取会員(来場中)の注文（未提供 served:1）を作成。ストレートは飲酒ログにも登録。
// 売上は「飲んだ日・奢り者」に計上するため、奢り者(fromMember)の売上専用の仮想来場(virtual:true)を
// その日に作り、金額付きオーダー(isGiftPayer)を紐づける。受取人側は ¥0 の消費オーダー(isGiftRecipient)。
exports.drinkOnlineTreat = functions
  .https.onCall(async (data, context) => {
    if (!context.auth || (context.auth.token.role !== 'owner' && context.auth.token.role !== 'staff')) {
      throw new functions.https.HttpsError('permission-denied', 'スタッフ権限が必要です');
    }
    const treatId = String((data && data.treatId) || '');
    if (!treatId) throw new functions.https.HttpsError('invalid-argument', 'treatId が必要です');
    const tref = db.collection('onlineTreats').doc(treatId);
    const tsnap = await tref.get();
    if (!tsnap.exists) throw new functions.https.HttpsError('not-found', '奢りが見つかりません');
    const t = tsnap.data();
    if (t.status !== 'approved') throw new functions.https.HttpsError('failed-precondition', 'この奢りは「飲む」にできません（状態: ' + t.status + '）');
    // 旧フロー（承認時に注文を作成していた）で承認済みのものは二重登録になるため拒否。
    if (Array.isArray(t.orderIds) && t.orderIds.length) throw new functions.https.HttpsError('failed-precondition', 'この奢りは旧方式で既に注文登録済みです（手動で提供してください）');

    // 受取会員(来場中)の実来場を特定（visits.memberId は members ドキュメントID=realId）。
    const recipientKey = t.toMemberDocId || t.toMemberId;
    const vsnap = await db.collection('visits').where('memberId', '==', recipientKey).get();
    const active = vsnap.docs.map((d) => Object.assign({ id: d.id }, d.data())).filter((v) => !v.checkoutTime && !v.checkoutPayTime);
    if (!active.length) throw new functions.https.HttpsError('failed-precondition', '受取会員が来場中ではありません。来場後に操作してください。');
    active.sort((a, b) => String(b.visitDate || b.id).localeCompare(String(a.visitDate || a.id)));
    const visit = active[0];
    const visitKey = visit.id;
    const useDate = String(visit.visitDate || visitKey.slice(0, 6));
    const orderTime = _treatHms();
    const payerName = t.fromMemberName || t.fromMemberId;
    // 奢り者の売上専用・仮想来場。来場者数には数えない(virtual)。docId は実来場と衝突しないよう
    // 'T'+treatId を付けつつ先頭は営業日(6桁)を維持。売上集計は visitDate フィールドで拾われる。
    const payerVisitKey = useDate + 'T' + treatId;

    // ソーダ割りは通常注文と同じく「カクテル（ソーダ割り）」1行で記録する
    //   productType:'cocktail'、productName:'ソーダ割り（銘柄×30ml）'、baseProductCode/baseBottleId/baseSpiritMl を保持。
    let soda = null;
    if (t.soda) {
      let cocktailId = 'SODA', cocktailName = 'ソーダ割り';
      try {
        const cq = await db.collection('cocktailMaster').where('name', '==', 'ソーダ割り').limit(1).get();
        if (!cq.empty) { cocktailId = cq.docs[0].id; cocktailName = cq.docs[0].data().name || cocktailName; }
      } catch (e) { /* マスタが引けなくても記録は続行 */ }
      let baseMasterId = null;
      try {
        const bd = await db.collection('bottleData').doc(String(t.baseBottleId || t.baseProductCode)).get();
        if (bd.exists) baseMasterId = bd.data().bottleId || null;
      } catch (e) { /* ignore */ }
      soda = {
        cocktailId, baseMasterId,
        name: cocktailName + '（' + t.baseName + '×' + t.ml + 'ml）',
        base: { baseProductCode: t.baseProductCode, baseBottleId: baseMasterId, baseProductType: 'tequila', baseSpiritMl: t.ml },
      };
    }

    // 注文ID採番（受取人分 + 奢り者分）
    const nLines = 1;
    const dateSnap = await db.collection('orders').where('orderDate', '==', useDate).get();
    let maxSeq = 0, maxBatch = 0;
    dateSnap.docs.forEach((d) => {
      const id = d.id; if (id.slice(0, 6) === useDate) { const s = parseInt(id.slice(6)) || 0; if (s > maxSeq) maxSeq = s; }
      const bid = d.data().batchId || ''; if (bid.slice(0, 6) === useDate) { const bs = parseInt(bid.slice(6)) || 0; if (bs > maxBatch) maxBatch = bs; }
    });
    const vkSnap = await db.collection('orders').where('visitKey', '==', visitKey).get();
    const usedG = vkSnap.docs.map((d) => parseInt((d.data().orderGroupId || '').slice(visitKey.length)) || 0);
    const orderGroupId = visitKey + String((usedG.length ? Math.max.apply(null, usedG) : 0) + 1).padStart(2, '0');
    const payerGroupId = payerVisitKey + '01';

    const counterRef = db.collection('counters').doc('orderSeq');
    const seqStart = await db.runTransaction(async (tx) => {
      const cs = await tx.get(counterRef);
      const cur = cs.exists ? (cs.data()[useDate] || 0) : 0;
      const start = Math.max(cur, maxSeq);
      const upd = {}; upd[useDate] = start + nLines * 2;
      tx.set(counterRef, upd, { merge: true });
      return start;
    });
    const batchId = useDate + String(maxBatch + 1).padStart(3, '0');
    let seq = seqStart;
    const batch = db.batch();
    const orderIds = [];

    // 奢り者の仮想来場（会計済で作成＝開かない。virtual で来場者数・バッジから除外）
    const payerVisitRef = db.collection('visits').doc(payerVisitKey);
    batch.set(payerVisitRef, {
      visitDate: useDate, visitTime: orderTime.slice(0, 4), seq: 0,
      memberId: t.fromMemberId, checkinGroupId: null,
      tequilaAmount: 0, amount: t.amount || 0, payment: 'online', receiptIssued: '0',
      checkoutTime: orderTime, checkoutPayTime: orderTime,
      virtual: true, isOnlineTreatPayer: true, treatId,
      note: 'オンライン奢り（' + payerName + ' → ' + (t.toMemberName || '') + '）',
    });

    // ① 受取人の消費オーダー（¥0, isGiftRecipient）— 実来場に紐づく。飲酒は受取人側に計上。
    {
      const docId = useDate + String(++seq).padStart(3, '0');
      orderIds.push(docId);
      const line = soda
        ? Object.assign({ productCode: soda.cocktailId, productName: soda.name, productType: 'cocktail', qty: 1, unit: '杯' }, soda.base)
        : { productCode: t.baseProductCode, productName: t.baseName, productType: 'tequila', qty: t.ml, unit: 'ml', baseProductCode: t.baseProductCode };
      batch.set(db.collection('orders').doc(docId), Object.assign({
        orderDate: useDate, orderTime, customerId: recipientKey, visitKey, orderGroupId, batchId,
        itemSeq: 1, unitPrice: 0,
        blindId: 0, blindMarkId: null, served: 1,
        isGiftRecipient: true, giftFromName: payerName, giftFromMemberId: t.fromMemberId, giftFromVisitKey: payerVisitKey,
        isOnlineTreat: true, treatId,
      }, line));
    }

    // ② 奢り者の課金オーダー（金額）— 仮想来場に紐づく。served:3（会計済・提供待ち行列には出さない）。
    //    isGiftPayer で飲酒ml集計からは除外。注文一覧(キッチン)には virtual 来場なので表示されない。
    {
      const docId = useDate + String(++seq).padStart(3, '0');
      // ソーダ割り: 1杯の金額 = テキーラ30ml分 + ソーダ代（＝奢りの支払額）
      const sodaPrice = soda ? (Number(t.amount) || (Math.round((Number(t.unitPrice10) || 0) * t.ml / 10) + 100)) : 0;
      const line = soda
        ? Object.assign({ productCode: soda.cocktailId, productName: soda.name, productType: 'cocktail', qty: 1, unit: '杯', unitPrice: sodaPrice }, soda.base)
        : { productCode: t.baseProductCode, productName: t.baseName, productType: 'tequila', qty: t.ml, unit: 'ml', unitPrice: t.unitPrice10, baseProductCode: t.baseProductCode };
      batch.set(db.collection('orders').doc(docId), Object.assign({
        orderDate: useDate, orderTime, customerId: t.fromMemberId, visitKey: payerVisitKey, orderGroupId: payerGroupId, batchId,
        itemSeq: 1,
        blindId: 0, blindMarkId: null, served: 3,
        isGiftPayer: true, giftCount: 1, giftTo: [{ name: t.toMemberName || '', memberId: t.toMemberId, visitKey: visitKey }],
        isOnlineTreatPayer: true, treatId,
      }, line));
      // 通常のカクテル注文と同じく cocktailOrders にも記録（カクテル売上の集計用）
      if (soda) {
        batch.set(db.collection('cocktailOrders').doc(docId), {
          orderId: docId, cocktailId: soda.cocktailId,
          baseProductCode: t.baseProductCode || null, baseBottleId: soda.baseMasterId || null,
          baseUnitPrice10ml: Number(t.unitPrice10) || 0, totalAmount: sodaPrice,
        });
      }
    }

    batch.update(tref, {
      status: 'drinking', drinkAt: admin.firestore.FieldValue.serverTimestamp(),
      recipientVisitKey: visitKey, payerVisitKey, orderIds, orderDate: useDate, drinkByUid: context.auth.uid,
    });
    await batch.commit();

    if (!t.soda) {
      try {
        const rq = await db.collection('members').where('memberId', '==', t.toMemberId).limit(1).get();
        const rUid = rq.empty ? null : (rq.docs[0].data().authUid || null);
        await db.collection('tequilaLogs').add({
          authUid: rUid, memberId: t.toMemberId,
          bottleId: t.baseBottleId, bottleName: t.baseName,
          amountMl: t.ml, source: 'onlineTreat', treatId,
          note: 'オンライン奢り（' + payerName + 'より）', rating: null,
          createdAt: admin.firestore.FieldValue.serverTimestamp(),
        });
      } catch (e) { console.error('treat tequilaLog error', e && e.message); }
    }
    return { ok: true, orderIds: orderIds };
  });

// 過去のオンライン奢り（ソーダ割り）の注文を、通常注文と同じ「ソーダ割り（銘柄×30ml）1杯」の1行に変換する（オーナー専用）。
// 旧形式: 奢り者・受取人それぞれ「テキーラ30ml」＋「ソーダ割り（ソーダ代）」の2行。
// 変換: テキーラ行を cocktail 行（金額 = テキーラ分 + ソーダ代）に書き換え、ソーダ代行を削除。来場金額の合計は変わらない。
// data.dryRun=true なら変更せず対象一覧だけ返す。
exports.migrateOnlineTreatSoda = functions
  .https.onCall(async (data, context) => {
    if (!context.auth || context.auth.token.role !== 'owner') {
      throw new functions.https.HttpsError('permission-denied', 'オーナー権限が必要です');
    }
    const dryRun = !!(data && data.dryRun);
    let cocktailId = 'SODA', cocktailName = 'ソーダ割り';
    try {
      const cq = await db.collection('cocktailMaster').where('name', '==', 'ソーダ割り').limit(1).get();
      if (!cq.empty) { cocktailId = cq.docs[0].id; cocktailName = cq.docs[0].data().name || cocktailName; }
    } catch (e) { /* ignore */ }
    const tsnap = await db.collection('onlineTreats').where('soda', '==', true).get();
    const results = [];
    for (const td of tsnap.docs) {
      const t = td.data() || {};
      const osnap = await db.collection('orders').where('treatId', '==', td.id).get();
      const ords = osnap.docs.map((d) => ({ id: d.id, ref: d.ref, d: d.data() || {} }));
      const sodaLines = ords.filter((o) => o.d.productCode === 'SODA' && o.d.productType === 'misc');
      if (!sodaLines.length) continue; // 変換済み or 新形式
      let baseMasterId = null;
      try {
        const bd = await db.collection('bottleData').doc(String(t.baseBottleId || t.baseProductCode || '')).get();
        if (bd.exists) baseMasterId = bd.data().bottleId || null;
      } catch (e) { /* ignore */ }
      const changes = [];
      // 奢り者側・受取人側それぞれで「テキーラ行＋ソーダ代行」を1行にまとめる
      ['payer', 'recipient'].forEach((side) => {
        const mine = ords.filter((o) => side === 'payer' ? !!o.d.isOnlineTreatPayer : !!o.d.isOnlineTreat);
        const teq = mine.find((o) => o.d.productType === 'tequila');
        const soda = mine.find((o) => o.d.productCode === 'SODA' && o.d.productType === 'misc');
        if (!teq || !soda) return;
        const ml = Number(teq.d.qty) || Number(t.ml) || 30;
        const teqAmt = Math.round((Number(teq.d.unitPrice) || 0) * ml / 10);
        const sodaAmt = (Number(soda.d.unitPrice) || 0) * (Number(soda.d.qty) || 1);
        const baseName = teq.d.productName || t.baseName || '';
        const upd = {
          productCode: cocktailId, productName: cocktailName + '（' + baseName + '×' + ml + 'ml）', productType: 'cocktail',
          qty: 1, unit: '杯', unitPrice: teqAmt + sodaAmt,
          baseProductCode: teq.d.baseProductCode || teq.d.productCode || t.baseProductCode || null,
          baseBottleId: baseMasterId, baseProductType: 'tequila', baseSpiritMl: ml,
          migratedFromSodaSplit: true,
        };
        changes.push({ side, keepId: teq.id, deleteId: soda.id, before: { teq: teq.d, soda: soda.d }, upd, ref: teq.ref, sodaRef: soda.ref, baseUnitPrice10ml: Number(teq.d.unitPrice) || 0 });
      });
      if (!changes.length) continue;
      results.push({
        treatId: td.id, from: t.fromMemberName || t.fromMemberId || '', to: t.toMemberName || t.toMemberId || '',
        orderDate: t.orderDate || '', lines: changes.map((c) => ({ side: c.side, keepId: c.keepId, deleteId: c.deleteId, newName: c.upd.productName, newPrice: c.upd.unitPrice })),
      });
      if (dryRun) continue;
      const batch = db.batch();
      changes.forEach((c) => {
        batch.update(c.ref, c.upd);
        batch.delete(c.sodaRef);
        if (c.side === 'payer') {
          batch.set(db.collection('cocktailOrders').doc(c.keepId), {
            orderId: c.keepId, cocktailId, baseProductCode: c.upd.baseProductCode, baseBottleId: baseMasterId,
            baseUnitPrice10ml: c.baseUnitPrice10ml, totalAmount: c.upd.unitPrice,
          });
        }
      });
      // 奢りドキュメントの orderIds から削除したソーダ代行を外す
      if (Array.isArray(t.orderIds)) {
        const del = changes.map((c) => c.deleteId);
        batch.update(td.ref, { orderIds: t.orderIds.filter((id) => del.indexOf(id) < 0), sodaMigratedAt: admin.firestore.FieldValue.serverTimestamp() });
      }
      await batch.commit();
      for (const c of changes) {
        await writeServerJournal('update', 'orders', c.keepId, c.before.teq, Object.assign({}, c.before.teq, c.upd), 'migrateOnlineTreatSoda');
        await writeServerJournal('delete', 'orders', c.deleteId, c.before.soda, null, 'migrateOnlineTreatSoda');
      }
    }
    return { ok: true, dryRun, count: results.length, results };
  });

// 奢りのキャンセル（承認前のみ）。会員本人 or スタッフ。paid の場合は Stripe 返金。
exports.cancelOnlineTreat = functions
  .runWith({ secrets: ['STRIPE_SECRET_KEY'] })
  .https.onCall(async (data, context) => {
    if (!context.auth) throw new functions.https.HttpsError('unauthenticated', 'ログインが必要です');
    const treatId = String((data && data.treatId) || '');
    if (!treatId) throw new functions.https.HttpsError('invalid-argument', 'treatId が必要です');
    const tref = db.collection('onlineTreats').doc(treatId);
    const tsnap = await tref.get();
    if (!tsnap.exists) throw new functions.https.HttpsError('not-found', '奢りが見つかりません');
    const t = tsnap.data();
    const role = context.auth.token.role;
    const isStaff = role === 'owner' || role === 'staff';
    const isOwnerMember = t.fromUid === context.auth.uid;
    if (!isStaff && !isOwnerMember) throw new functions.https.HttpsError('permission-denied', 'キャンセル権限がありません');
    // 飲む(drinking)＝注文作成済みのためキャンセル不可。承認済(approved)は注文未作成なので返金キャンセル可。
    if (t.status === 'drinking' || t.status === 'served') throw new functions.https.HttpsError('failed-precondition', '提供手続き後のためキャンセルできません');
    if (t.status === 'cancelled') return { ok: true, already: true };
    if (t.status !== 'paid' && t.status !== 'created' && t.status !== 'approved') throw new functions.https.HttpsError('failed-precondition', 'この状態ではキャンセルできません（' + t.status + '）');

    let refundId = null;
    if ((t.status === 'paid' || t.status === 'approved') && t.paymentIntentId) {
      const stripe = require('stripe')(stripeSecretKey.value());
      try {
        const r = await stripe.refunds.create({ payment_intent: t.paymentIntentId });
        refundId = r.id;
      } catch (e) {
        console.error('cancelOnlineTreat refund error', { treatId, message: e && e.message });
        throw new functions.https.HttpsError('failed-precondition', '返金に失敗しました: ' + ((e && e.message) || 'Stripe error'));
      }
    }
    await tref.update({ status: 'cancelled', cancelledAt: admin.firestore.FieldValue.serverTimestamp(), cancelledByUid: context.auth.uid, refundId: refundId });
    return { ok: true, refundId: refundId };
  });

// 管理者が奢りのステータスを後から手動で変更する（奢り管理の「ステータス変更」）。
// 状態の付け替えのみで、返金・注文作成・売上計上などの副作用は一切行わない。
// 例: 実際は提供済みなのに「承認済」「提供準備中」のまま止まった奢りを「提供済み」に直す。
const TREAT_MANUAL_STATUSES = ['created', 'paid', 'approved', 'drinking', 'served', 'cancelled'];
const TREAT_STATUS_TS_FIELD = { paid: 'paidAt', approved: 'approvedAt', drinking: 'drinkAt', served: 'servedAt', cancelled: 'cancelledAt' };
exports.setOnlineTreatStatus = functions
  .https.onCall(async (data, context) => {
    if (!context.auth || (context.auth.token.role !== 'owner' && context.auth.token.role !== 'staff')) {
      throw new functions.https.HttpsError('permission-denied', 'スタッフ権限が必要です');
    }
    const treatId = String((data && data.treatId) || '');
    const status = String((data && data.status) || '');
    if (!treatId) throw new functions.https.HttpsError('invalid-argument', 'treatId が必要です');
    if (TREAT_MANUAL_STATUSES.indexOf(status) < 0) throw new functions.https.HttpsError('invalid-argument', '不正なステータスです: ' + status);
    const tref = db.collection('onlineTreats').doc(treatId);
    const tsnap = await tref.get();
    if (!tsnap.exists) throw new functions.https.HttpsError('not-found', '奢りが見つかりません');
    const t = tsnap.data();
    const from = t.status || '';
    if (from === status) return { ok: true, unchanged: true };
    const now = admin.firestore.FieldValue.serverTimestamp();
    const upd = {
      status: status,
      statusManualAt: now,
      statusManualByUid: context.auth.uid,
      statusHistory: admin.firestore.FieldValue.arrayUnion({
        from: from, to: status, byUid: context.auth.uid, at: admin.firestore.Timestamp.now(), manual: true,
      }),
    };
    const tsField = TREAT_STATUS_TS_FIELD[status];
    if (tsField && !t[tsField]) upd[tsField] = now;
    await tref.update(upd);
    return { ok: true, from: from, to: status };
  });

// 受取会員が奢りに返信（100字以内）。奢り履歴に残る。
exports.replyOnlineTreat = functions
  .https.onCall(async (data, context) => {
    if (!context.auth) throw new functions.https.HttpsError('unauthenticated', 'ログインが必要です');
    const treatId = String((data && data.treatId) || '');
    const reply = _treatMsg(data && data.reply);
    if (!treatId) throw new functions.https.HttpsError('invalid-argument', 'treatId が必要です');
    if (!reply) throw new functions.https.HttpsError('invalid-argument', '返信内容を入力してください');
    const tref = db.collection('onlineTreats').doc(treatId);
    const tsnap = await tref.get();
    if (!tsnap.exists) throw new functions.https.HttpsError('not-found', '奢りが見つかりません');
    const t = tsnap.data();
    const role = context.auth.token.role;
    const isStaff = role === 'owner' || role === 'staff';
    // 受取会員本人（authUid or memberId 一致）または スタッフ
    let isRecipient = false;
    try {
      const rq = await db.collection('members').where('authUid', '==', context.auth.uid).limit(1).get();
      if (!rq.empty) {
        const mid = String(rq.docs[0].data().memberId || rq.docs[0].id);
        isRecipient = (mid === String(t.toMemberId));
      }
    } catch (e) { /* noop */ }
    if (!isRecipient && !isStaff) throw new functions.https.HttpsError('permission-denied', '返信権限がありません');
    await tref.update({ reply: reply, replyAt: admin.firestore.FieldValue.serverTimestamp(), repliedByUid: context.auth.uid });
    return { ok: true };
  });

// 奢った会員が「提供済み（お礼）」通知を確認して解除する
exports.ackTreatThanks = functions
  .https.onCall(async (data, context) => {
    if (!context.auth) throw new functions.https.HttpsError('unauthenticated', 'ログインが必要です');
    const treatId = String((data && data.treatId) || '');
    if (!treatId) throw new functions.https.HttpsError('invalid-argument', 'treatId が必要です');
    const tref = db.collection('onlineTreats').doc(treatId);
    const tsnap = await tref.get();
    if (!tsnap.exists) throw new functions.https.HttpsError('not-found', '奢りが見つかりません');
    if (tsnap.data().fromUid !== context.auth.uid) throw new functions.https.HttpsError('permission-denied', '権限がありません');
    await tref.update({ thanksAck: true });
    return { ok: true };
  });

// 奢り注文が提供済み(served 1→3)になったら奢りを served にし、奢った会員へお礼通知を出す
exports.onTreatOrderServed = functions.firestore
  .document('orders/{orderId}')
  .onUpdate(async (change, context) => {
    const before = change.before.data() || {};
    const after = change.after.data() || {};
    if (!after.isOnlineTreat || !after.treatId) return null;
    if (before.served !== 3 && after.served === 3) {
      const tref = db.collection('onlineTreats').doc(after.treatId);
      const tsnap = await tref.get();
      if (tsnap.exists && (tsnap.data().status === 'drinking' || tsnap.data().status === 'approved')) {
        await tref.update({ status: 'served', servedAt: admin.firestore.FieldValue.serverTimestamp() });
      }
    }
    return null;
  });

// ── イベント動画の変換（1080p H.264 MP4 + ポスター生成） ───────────────────
// 会員が event_videos_raw/{eventId}/{mediaId}.{ext} に動画をアップロードすると、
// このトリガーが ffmpeg で 1080p H.264(MP4/+faststart) に変換し、ポスター画像とともに
// event_videos/{eventId}/ に出力する。完了後 events/{eventId}/photos/{mediaId} を
// status:'ready' に更新し、元の生ファイルは削除する（保存容量の節約）。
// 全端末での再生互換（iPhoneのHEVC .mov → H.264）と容量/通信の抑制が目的。
function _storageDownloadUrl(bucket, objPath, token) {
  return 'https://firebasestorage.googleapis.com/v0/b/' + bucket +
    '/o/' + encodeURIComponent(objPath) + '?alt=media&token=' + token;
}
function _runFfmpeg(ffmpegPath, args) {
  const { spawn } = require('child_process');
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => { err += d.toString(); if (err.length > 20000) err = err.slice(-20000); });
    p.on('error', reject);
    p.on('close', (code) => code === 0 ? resolve() : reject(new Error('ffmpeg exit ' + code + ': ' + err.slice(-800))));
  });
}
exports.transcodeEventVideo = functions.region('asia-northeast1')
  .runWith({ memory: '2GB', timeoutSeconds: 540 })
  .storage.object().onFinalize(async (obj) => {
    const name = obj.name || '';
    if (!name.startsWith('event_videos_raw/')) return null; // 対象パス以外は無視
    const m = name.match(/^event_videos_raw\/([^/]+)\/([^/.]+)\.[^./]+$/);
    if (!m) { console.warn('transcodeEventVideo: unexpected path', name); return null; }
    const eventId = m[1], mediaId = m[2];
    const path = require('path');
    const os = require('os');
    const fs = require('fs');
    const crypto = require('crypto');
    const ffmpegPath = require('ffmpeg-static');
    const docRef = db.collection('events').doc(eventId).collection('photos').doc(mediaId);
    const bucket = admin.storage().bucket(obj.bucket);
    const tmpIn = path.join(os.tmpdir(), mediaId + '_in');
    const tmpOut = path.join(os.tmpdir(), mediaId + '.mp4');
    const tmpPoster = path.join(os.tmpdir(), mediaId + '.jpg');
    const outBase = 'event_videos/' + eventId + '/' + mediaId;
    const cleanup = () => [tmpIn, tmpOut, tmpPoster].forEach((p) => { try { if (fs.existsSync(p)) fs.unlinkSync(p); } catch (_) {} });
    try {
      // 切り出し指定（クライアントがアップロード前にドキュメントへ保存）を読む
      let trimStart = 0, trimDur = 0;
      try {
        const snap = await docRef.get();
        const dd = snap.exists ? (snap.data() || {}) : {};
        trimStart = Math.max(0, Number(dd.trimStartSec) || 0);
        trimDur = Math.max(0, Number(dd.trimDurSec) || 0);
      } catch (e) { console.warn('trim読取失敗', mediaId, e && e.message); }
      await docRef.set({ status: 'processing' }, { merge: true });
      await bucket.file(name).download({ destination: tmpIn });
      // 切り出しがあれば入力側シーク(-ss)＋出力長(-t)を付与（高速・十分な精度）
      const preMain = trimStart > 0 ? ['-ss', String(trimStart)] : [];
      const postMain = trimDur > 0 ? ['-t', String(trimDur)] : [];
      // 1080p相当（長辺1920に収める・寸法は偶数化）・H.264・+faststart(ストリーミング最適化)・AAC
      await _runFfmpeg(ffmpegPath, ['-y', ...preMain, '-i', tmpIn, ...postMain,
        '-vf', "scale='min(1920,iw)':'min(1920,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
        '-c:a', 'aac', '-b:a', '128k', '-max_muxing_queue_size', '1024', tmpOut]);
      // ポスター（切り出し開始＋1秒地点の1フレーム・長辺1280）。失敗しても本体は続行。
      let hasPoster = false;
      try {
        await _runFfmpeg(ffmpegPath, ['-y', '-ss', String(trimStart + 1), '-i', tmpIn, '-frames:v', '1',
          '-vf', "scale='min(1280,iw)':'min(1280,ih)':force_original_aspect_ratio=decrease", '-q:v', '4', tmpPoster]);
        hasPoster = fs.existsSync(tmpPoster);
      } catch (e) { console.warn('poster failed', mediaId, e && e.message); }
      const vTok = crypto.randomUUID();
      await bucket.upload(tmpOut, { destination: outBase + '.mp4', resumable: false, metadata: {
        contentType: 'video/mp4', cacheControl: 'public,max-age=31536000',
        metadata: { firebaseStorageDownloadTokens: vTok } } });
      const videoUrl = _storageDownloadUrl(obj.bucket, outBase + '.mp4', vTok);
      let posterUrl = null;
      if (hasPoster) {
        const pTok = crypto.randomUUID();
        await bucket.upload(tmpPoster, { destination: outBase + '_poster.jpg', resumable: false, metadata: {
          contentType: 'image/jpeg', cacheControl: 'public,max-age=31536000',
          metadata: { firebaseStorageDownloadTokens: pTok } } });
        posterUrl = _storageDownloadUrl(obj.bucket, outBase + '_poster.jpg', pTok);
      }
      const upd = {
        status: 'ready', mediaType: 'video', url: videoUrl, videoUrl: videoUrl,
        posterUrl: posterUrl, storagePath: outBase, storagePathRaw: admin.firestore.FieldValue.delete(),
        transcodedAt: admin.firestore.FieldValue.serverTimestamp(),
      };
      if (posterUrl) upd.thumbUrl = posterUrl; // 既存ギャラリーはthumbUrlでサムネ表示するため兼用
      await docRef.set(upd, { merge: true });
      await bucket.file(name).delete().catch(() => {}); // 生ファイル削除
    } catch (e) {
      console.error('transcodeEventVideo error', eventId, mediaId, e);
      await docRef.set({ status: 'error', errorMsg: String((e && e.message) || e).slice(0, 300) }, { merge: true }).catch(() => {});
      await bucket.file(name).delete().catch(() => {}); // 失敗時も生ファイルは残さない
    } finally {
      cleanup();
    }
    return null;
  });

// ── 動画削除時のStorageクリーンアップ ──────────────────────────────────
// events/{eventId}/photos/{photoId} の削除時、動画(mediaType==='video')なら
// 変換後のMP4・ポスター・残っていれば生ファイルをAdmin権限で削除する。
// （クライアントは event_videos/ への書込=削除ができないため、ここで後始末する）
exports.cleanupEventVideo = functions.region('asia-northeast1')
  .firestore.document('events/{eventId}/photos/{photoId}')
  .onDelete(async (snap, context) => {
    const d = snap.data() || {};
    if (d.mediaType !== 'video') return null;
    const bucket = admin.storage().bucket();
    const targets = [];
    if (d.storagePath) { targets.push(d.storagePath + '.mp4'); targets.push(d.storagePath + '_poster.jpg'); }
    if (d.storagePathRaw) targets.push(d.storagePathRaw);
    await Promise.all(targets.map((p) => bucket.file(p).delete().catch(() => {})));
    return null;
  });

// ── 既存イベント写真の中サイズ(1080px)バックフィル ──────────────────────
// セミナー配信で参加者端末が使う中サイズ(urlMed)を、既存写真にも後付けで生成する。
// 原本は保存していないため、フル(長辺1600)から1080pxへ縮小する（劣化はごくわずか）。
// スタッフがイベント単位で呼び出し、1回で limit 件ずつ処理して remaining を返す。
// 管理画面側は remaining が 0 になるまで繰り返し呼ぶ。
exports.backfillEventMediumImages = functions.region('asia-northeast1')
  .runWith({ memory: '1GB', timeoutSeconds: 300 })
  .https.onCall(async (data, context) => {
    await assertStaff(context);
    const eventId = ((data && data.eventId) || '').toString().trim();
    if (!eventId) throw new functions.https.HttpsError('invalid-argument', 'eventIdが必要です');
    const limit = Math.min(Math.max(parseInt((data && data.limit) || 20, 10) || 20, 1), 40);

    const path = require('path');
    const os = require('os');
    const fs = require('fs');
    const crypto = require('crypto');
    const ffmpegPath = require('ffmpeg-static');
    const bucket = admin.storage().bucket();
    const bktName = bucket.name;

    const col = db.collection('events').doc(eventId).collection('photos');
    const snap = await col.get();
    // 対象: 画像(動画でない) かつ urlMed 未設定 かつ 直近でエラーになっていないもの
    const targets = [];
    snap.forEach((doc) => {
      const d = doc.data() || {};
      if (d.mediaType === 'video') return;
      if (d.urlMed) return;
      if (d.urlMedError) return; // 失敗済みは再処理しない（無限ループ防止）
      targets.push({ id: doc.id, d });
    });

    const batch = targets.slice(0, limit);
    let updated = 0, failed = 0;
    for (const t of batch) {
      const base = t.d.storagePath || ('event_photos/' + eventId + '/' + t.id);
      const srcPath = base + '.jpg';
      const medPath = base + '_med.jpg';
      const tmpIn = path.join(os.tmpdir(), t.id + '_full.jpg');
      const tmpOut = path.join(os.tmpdir(), t.id + '_med.jpg');
      const cleanup = () => [tmpIn, tmpOut].forEach((p) => { try { if (fs.existsSync(p)) fs.unlinkSync(p); } catch (_) {} });
      try {
        await bucket.file(srcPath).download({ destination: tmpIn });
        // フル(長辺1600)→ 長辺1080 に縮小。拡大はしない（元が小さければそのまま）。
        await _runFfmpeg(ffmpegPath, ['-y', '-i', tmpIn,
          '-vf', "scale='min(1080,iw)':'min(1080,ih)':force_original_aspect_ratio=decrease",
          '-q:v', '4', tmpOut]);
        const tok = crypto.randomUUID();
        await bucket.upload(tmpOut, { destination: medPath, resumable: false, metadata: {
          contentType: 'image/jpeg', cacheControl: 'public,max-age=31536000',
          metadata: { firebaseStorageDownloadTokens: tok } } });
        const urlMed = _storageDownloadUrl(bktName, medPath, tok);
        await col.doc(t.id).set({ urlMed: urlMed, urlMedError: admin.firestore.FieldValue.delete() }, { merge: true });
        updated++;
      } catch (e) {
        failed++;
        console.error('backfillEventMediumImages error', eventId, t.id, (e && e.message) || e);
        await col.doc(t.id).set({ urlMedError: String((e && e.message) || e).slice(0, 200) }, { merge: true }).catch(() => {});
      } finally {
        cleanup();
      }
    }
    const remaining = Math.max(0, targets.length - batch.length);
    return { ok: true, eventId, total: targets.length, processed: batch.length, updated, failed, remaining, done: remaining === 0 };
  });

// ── 画像データ量の集計（フル vs 中サイズ）──────────────────────────────
// 各写真の フル(.jpg) と 中(_med.jpg) の「ファイルサイズ」だけをメタデータで読み、
// 合計を返す（画像本体はダウンロードしないので軽量）。削減率の実数表示に使う。
exports.measureEventMediumSavings = functions.region('asia-northeast1')
  .runWith({ memory: '256MB', timeoutSeconds: 180 })
  .https.onCall(async (data, context) => {
    await assertStaff(context);
    const eventId = ((data && data.eventId) || '').toString().trim();
    if (!eventId) throw new functions.https.HttpsError('invalid-argument', 'eventIdが必要です');
    const bucket = admin.storage().bucket();
    const col = db.collection('events').doc(eventId).collection('photos');
    const snap = await col.get();
    const rows = [];
    snap.forEach((doc) => {
      const d = doc.data() || {};
      if (d.mediaType === 'video') return;
      rows.push(d.storagePath || ('event_photos/' + eventId + '/' + doc.id));
    });
    let imgTotal = rows.length, withMed = 0, noMed = 0;
    let fullBytesAll = 0, fullBytesWithMed = 0, medBytes = 0, thumbBytes = 0;
    async function sizeOf(path) {
      try { const [m] = await bucket.file(path).getMetadata(); return parseInt(m.size) || 0; }
      catch (e) { return -1; } // 無ければ -1
    }
    // 同時実行を絞ってメタデータ取得
    const CONC = 16;
    for (let i = 0; i < rows.length; i += CONC) {
      const chunk = rows.slice(i, i + CONC);
      await Promise.all(chunk.map(async (base) => {
        const [fb, mb, tb] = await Promise.all([sizeOf(base + '.jpg'), sizeOf(base + '_med.jpg'), sizeOf(base + '_thumb.jpg')]);
        if (fb > 0) fullBytesAll += fb;
        if (tb > 0) thumbBytes += tb;
        if (mb > 0) { withMed++; medBytes += mb; if (fb > 0) fullBytesWithMed += fb; }
        else { noMed++; }
      }));
    }
    return {
      ok: true, eventId, imgTotal, withMed, noMed,
      fullBytesAll, fullBytesWithMed, medBytes, thumbBytes,
    };
  });

// ════════════════════════════════════════════════════════════════
// テキーラ関連ニュース 自動収集（Grok / xAI Live Search）
// ════════════════════════════════════════════════════════════════
const TQNEWS_DEFAULT_KEYWORDS = [
  '新商品情報', 'テキーラ関連ニュース', 'アガベプラント関連情報',
  'アガベスピリッツ情報', '訴訟関係（アガベスピリッツ関連訴訟）'
];
// xAI Agent Tools API（Responses API）。旧Live Search(search_parameters)は廃止されたため web_search ツールを使用。
const XAI_ENDPOINT = 'https://api.x.ai/v1/responses';

function tqnDateStr(d) { return d.toISOString().slice(0, 10); }
function tqnJstDateStr(d) { return new Date(d.getTime() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10); }

// xAI API 呼び出し（混雑時の 429 / 一時的な 5xx は待ってから再試行）
// 関数のタイムアウト(300秒)に収まるよう、開始から maxElapsedMs を過ぎたら再試行しない。
async function xaiFetch(apiKey, body, { maxAttempts = 3, maxElapsedMs = 150 * 1000 } = {}) {
  const started = Date.now();
  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let resp, txt;
    try {
      resp = await fetch(XAI_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + apiKey },
        body: JSON.stringify(body)
      });
      txt = await resp.text();
    } catch (e) {
      lastErr = new Error('xAI API 接続エラー: ' + String(e && e.message ? e.message : e).slice(0, 300));
      resp = null;
    }
    if (resp && resp.ok) return txt;
    const status = resp ? resp.status : 0;
    if (resp) lastErr = new Error('xAI API ' + status + ': ' + String(txt || '').slice(0, 500));
    const retryable = !resp || status === 429 || status >= 500;
    if (!retryable || attempt >= maxAttempts) break;
    const ra = resp ? Number(resp.headers.get('retry-after')) : NaN;
    const waitMs = Math.min(Number.isFinite(ra) && ra > 0 ? ra * 1000 : 20000 * attempt, 60000);
    if (Date.now() - started + waitMs > maxElapsedMs) break;
    console.warn('xaiFetch: ' + status + ' → ' + Math.round(waitMs / 1000) + '秒後に再試行 (' + (attempt + 1) + '/' + maxAttempts + ')');
    await new Promise((r) => setTimeout(r, waitMs));
  }
  throw lastErr || new Error('xAI API 呼び出しに失敗しました');
}

// 設定の読み込み（キーワード・モデル・自動収集ON/OFF）
async function tqnLoadConfig() {
  let cfg = {};
  try {
    const snap = await db.collection('tequilaNewsConfig').doc('settings').get();
    if (snap.exists) cfg = snap.data() || {};
  } catch (e) { /* ignore */ }
  const keywords = (Array.isArray(cfg.keywords) && cfg.keywords.length) ? cfg.keywords : TQNEWS_DEFAULT_KEYWORDS;
  const tagMaster = (Array.isArray(cfg.tagMaster) && cfg.tagMaster.length) ? cfg.tagMaster.filter(Boolean) : keywords;
  return {
    keywords,
    aiModel: cfg.aiModel || 'grok-4',
    autoEnabled: cfg.autoEnabled !== false,
    maxPerRun: Number(cfg.maxPerRun) || 15,
    tagMaster,
    tagAliases: (cfg.tagAliases && typeof cfg.tagAliases === 'object') ? cfg.tagAliases : {},
  };
}

// AIが付けたタグを整理する（無駄なタグの増殖防止）
//  - 管理画面で統合/削除したタグは tagAliases で付け替え（'' は削除扱い）
//  - 公式タグ（tagMaster）にないタグは捨てる。最大3つ。
function tqnNormalizeTags(raw, cfg) {
  const master = (cfg && cfg.tagMaster) || [];
  const aliases = (cfg && cfg.tagAliases) || {};
  const byLower = {};
  master.forEach((t) => { byLower[String(t).trim().toLowerCase()] = t; });
  const out = [];
  (Array.isArray(raw) ? raw : []).forEach((t0) => {
    let t = String(t0 || '').trim().replace(/^[#＃]+/, '').trim();
    if (!t) return;
    if (Object.prototype.hasOwnProperty.call(aliases, t)) t = String(aliases[t] || '');
    if (!t) return;
    const hit = byLower[t.toLowerCase()];
    if (!hit) return;
    if (out.indexOf(hit) < 0) out.push(hit);
  });
  return out.slice(0, 3);
}


// HTMLから本文テキストを粗く抽出（URL記事化のための補助コンテキスト）
function htmlToText(html) {
  if (!html) return '';
  let s = String(html);
  s = s.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ');
  s = s.replace(/<!--[\s\S]*?-->/g, ' ');
  s = s.replace(/<\/(p|div|br|li|h[1-6]|tr|section|article)>/gi, '\n');
  s = s.replace(/<[^>]+>/g, ' ');
  s = s.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
  s = s.replace(/[ \t]+/g, ' ').replace(/\n\s*\n\s*\n+/g, '\n\n');
  return s.trim();
}
async function fetchUrlText(url) {
  try {
    const ctrl = new AbortController();
    const to = setTimeout(() => ctrl.abort(), 20000);
    const resp = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; tequiladojo-newsbot)' }, redirect: 'follow', signal: ctrl.signal });
    clearTimeout(to);
    if (!resp.ok) return '';
    const html = await resp.text();
    return htmlToText(html).slice(0, 16000);
  } catch (e) { return ''; }
}

// 指定URLの記事を読み、翻訳・分類して1件の記事データに整形する。
async function grokArticleFromUrl({ apiKey, model, url, keywords }) {
  apiKey = String(apiKey || '').trim();
  if (!apiKey) throw new Error('XAI_API_KEY 未設定');
  if (!/^https?:\/\//i.test(url)) throw new Error('URLが不正です');
  const kwList = (keywords || []).filter(Boolean);
  const pageText = await fetchUrlText(url);
  const sys = [
    'あなたは日本のテキーラ愛好家コミュニティ「テキーラ道場」の編集アシスタントです。',
    '指定された記事ページを読み、会員向けの日本語記事データとして整形します。事実に忠実にまとめ、推測や未確認情報は加えないこと。',
    '原文（body, 元記事の言語そのまま）と和訳（bodyJa, 日本語）の両方を必ず埋めること。英語など外国語の記事で body を空にしないこと。',
    'titleJa は必ず日本語の見出しにすること（原題をそのまま入れない）。'
  ].join('');
  const schema = [
    '次のJSON形式のオブジェクトのみを返してください（配列ではなく単一オブジェクト。前後に説明文やコードフェンスを付けない）:',
    '{',
    '"title": "原語のタイトル（元記事の言語そのまま）",',
    '"titleJa": "日本語に翻訳したタイトル（必須・空にしない）",',
    '"summaryJa": "日本語の要約（2〜3文）",',
    '"body": "元記事の言語そのままの本文（3〜6段落。空にしない。原文が日本語なら日本語本文）",',
    '"bodyJa": "body の日本語訳（原文が日本語ならbodyと同じ）。空にしない",',
    '"originalLang": "ja|en|es|fr|pt|other（元記事の言語を正確に判定）",',
    '"sourceName": "媒体名",',
    '"sourceUrl": "' + url + '",',
    '"sourceDate": "YYYY-MM-DD（元記事の公開日。不明なら空文字）",',
    '"tags": ["分類タグ", ...]',
    '}'
  ].join('\n');
  const user = [
    '次のURLの記事を、会員向けの日本語記事データに整形してください。',
    'URL: ' + url,
    'web_search ツールでこのURLの内容を取得・確認すること。',
    (pageText ? ('参考（このページから抽出した本文テキスト。不足・文字化けがあれば web_search で補うこと）:\n' + pageText.slice(0, 12000)) : '（ページ本文を取得できなかったため web_search で内容を取得すること）'),
    '',
    'tags（分類）は次の候補の中から該当するものだけを選ぶこと（最大3つ。候補にないタグは絶対に作らない。該当がなければ空配列）:',
    kwList.length ? kwList.map((k) => '・' + k).join('\n') : '（候補なし）',
    'sourceUrl には上記URLをそのまま設定すること。',
    '',
    schema
  ].join('\n');

  const body = {
    model: model,
    input: [
      { role: 'system', content: sys },
      { role: 'user', content: user }
    ],
    tools: [{ type: 'web_search' }],
    temperature: 0.2,
    max_output_tokens: 8000
  };
  const txt = await xaiFetch(apiKey, body);
  let data; try { data = JSON.parse(txt); } catch (e) { throw new Error('xAI応答のJSON解析に失敗: ' + txt.slice(0, 300)); }
  let content = '';
  if (typeof data.output_text === 'string') {
    content = data.output_text;
  } else if (Array.isArray(data.output)) {
    data.output.forEach((item) => {
      if (item && (item.type === 'message' || item.role === 'assistant') && Array.isArray(item.content)) {
        item.content.forEach((c) => { if (c && typeof c.text === 'string' && (c.type === 'output_text' || c.type === 'text' || !c.type)) content += c.text; });
      } else if (item && typeof item.text === 'string') { content += item.text; }
    });
  }
  if (!content && data.choices && data.choices[0] && data.choices[0].message) content = data.choices[0].message.content || '';
  if (!content) throw new Error('xAI応答からテキストを抽出できません: ' + txt.slice(0, 400));
  let parsed;
  try { parsed = JSON.parse(content); }
  catch (e) {
    let s = String(content).replace(/```json/gi, '').replace(/```/g, '');
    const m = s.match(/\{[\s\S]*\}/);
    if (!m) throw new Error('記事JSONを抽出できません: ' + String(content).slice(0, 300));
    parsed = JSON.parse(m[0]);
  }
  const article = Array.isArray(parsed) ? parsed[0] : (parsed.article || (parsed.articles && parsed.articles[0]) || parsed);
  return article || null;
}


async function tqnRun({ apiKey, keywords, fromDate, toDate, maxItems, model, source }) {
  const run = { at: new Date().toISOString(), source: source || 'auto', ok: false, added: 0, skipped: 0, error: '' };
  try {
    // 2段階方式: ①候補URLの探索（地域×分類・多言語・Web＋X検索） → ②URLごとに記事化（キュー経由で並列処理）
    const { candidates, usedXSearch } = await grokFindNewsCandidates({ apiKey, model, keywords, fromDate, toDate, maxItems });
    const res = await tqnEnqueueCandidates(candidates, { source, model });
    run.ok = true; run.added = res.queued; run.skipped = res.skipped; run.found = candidates.length;
    run.mode = 'two-stage'; run.xSearch = !!usedXSearch;
  } catch (e) {
    run.error = String(e && e.message ? e.message : e).slice(0, 800);
  }
  // lastRun: 直近の実行（手動含む）／lastAutoRun: 直近の自動実行（手動で上書きされない）
  const upd = { lastRun: run };
  if (run.source === 'auto' || run.source === 'auto-manual') upd.lastAutoRun = run;
  try { await db.collection('tequilaNewsConfig').doc('settings').set(upd, { merge: true }); } catch (e) { /* ignore */ }
  return run;
}

// ─────────────────────────────────────────────
// テキーラニュース 2段階収集
//   ① grokFindNewsCandidates: 地域（日本/アメリカ/メキシコ）×分類（テキーラ/メスカル・その他アガベ）ごとに
//      英語・スペイン語・日本語で検索し、候補URLの一覧だけを返させる（本文は書かせない＝出力上限で件数が削られない）
//   ② tequilaNewsQueue に候補を積み、tequilaNewsQueueWorker が1件ずつ grokArticleFromUrl で記事化して下書き保存
// ─────────────────────────────────────────────
const TQN_REGIONS = [
  { key: 'japan', label: '日本', langs: '日本語', hint: 'PR TIMES・@Press・酒類業界紙・輸入代理店の発表など（例: 「テキーラ 発売」「メスカル 新発売」「テキーラ 輸入開始」）' },
  { key: 'usa', label: 'アメリカ', langs: '英語', hint: 'The Whiskey Wash, Shanken News Daily, The Spirits Business, Forbes, VinePair, Drinks International, BevNET, PR Newswire, Business Wire など（例: "tequila launch", "new reposado", "tequila brand acquisition", "agave spirits lawsuit"）' },
  { key: 'mexico', label: 'メキシコ', langs: 'スペイン語', hint: 'CRT（Consejo Regulador del Tequila）、El Universal, Milenio, El Economista, Expansión, 地方紙、州政府・観光局の発表など（例: "tequila", "mezcal", "sotol", "raicilla", "bacanora", "agave precio", "festival del mezcal"）' }
];
const TQN_CATEGORIES = [
  { key: 'tequila', label: 'テキーラ' },
  { key: 'agave', label: 'メスカル・その他のアガベスピリッツ（ソトル・ライシージャ・バカノラ等）・アガベ農業' }
];

function tqnNormUrl(raw) {
  let u = String(raw || '').trim();
  if (!u) return '';
  try {
    const url = new URL(u);
    const host = url.hostname.toLowerCase().replace(/^www\./, '');
    const path = url.pathname.replace(/\/+$/, '');
    const drop = /^(utm_|fbclid$|gclid$|mc_|ref$|ref_src$|igshid$|s$|t$)/i;
    const params = [];
    url.searchParams.forEach((v, k) => { if (!drop.test(k)) params.push(k.toLowerCase() + '=' + v); });
    params.sort();
    return host + path + (params.length ? '?' + params.join('&') : '');
  } catch (e) { return u.toLowerCase(); }
}

function xaiResponseText(txt) {
  let data; try { data = JSON.parse(txt); } catch (e) { throw new Error('xAI応答のJSON解析に失敗: ' + String(txt).slice(0, 300)); }
  let content = '';
  if (typeof data.output_text === 'string') content = data.output_text;
  else if (Array.isArray(data.output)) {
    data.output.forEach((item) => {
      if (item && (item.type === 'message' || item.role === 'assistant') && Array.isArray(item.content)) {
        item.content.forEach((c) => { if (c && typeof c.text === 'string' && (c.type === 'output_text' || c.type === 'text' || !c.type)) content += c.text; });
      } else if (item && typeof item.text === 'string') content += item.text;
    });
  }
  if (!content && data.choices && data.choices[0] && data.choices[0].message) content = data.choices[0].message.content || '';
  if (!content) throw new Error('xAI応答からテキストを抽出できません: ' + String(txt).slice(0, 400));
  return content;
}
function parseJsonLoose(content) {
  try { return JSON.parse(content); } catch (e) { /* fallthrough */ }
  const s = String(content).replace(/```json/gi, '').replace(/```/g, '');
  const m = s.match(/\{[\s\S]*\}/);
  if (!m) throw new Error('JSONを抽出できません: ' + String(content).slice(0, 300));
  return JSON.parse(m[0]);
}

async function grokFindNewsCandidates({ apiKey, model, keywords, fromDate, toDate, maxItems }) {
  apiKey = String(apiKey || '').trim();
  if (!apiKey) throw new Error('XAI_API_KEY 未設定');
  const max = Math.max(1, Math.min(Number(maxItems) || 15, 30));
  const kwList = (keywords || []).filter(Boolean);
  const sys = [
    'あなたは日本のテキーラ愛好家コミュニティ「テキーラ道場」のニュースリサーチャーです。',
    'テキーラ・メスカル等のアガベスピリッツ業界のニュースを、漏れなく幅広く探すことが役目です。',
    '検索は必ず地域ごとに、その地域の言語で何度も行うこと（日本語だけで済ませない）。web_search と x_search の両方を使うこと。',
    '実在し、指定期間に公開された記事・発表だけを挙げ、URLは記事ページそのもの（トップページや検索結果ページではない）にすること。推測やURLの創作は厳禁。'
  ].join('');
  const grid = [];
  TQN_REGIONS.forEach((r) => {
    TQN_CATEGORIES.forEach((c) => { grid.push('・【' + r.label + '】×【' + c.label + '】 検索言語: ' + r.langs + '／主な情報源: ' + r.hint); });
  });
  const user = [
    '対象期間: ' + fromDate + ' 〜 ' + toDate + '（この期間に公開・報道されたもの）',
    '',
    '次の6区分それぞれについて検索し、ニュースを探してください（区分ごとに最低2〜3回は検索語を変えて検索すること）:',
    grid.join('\n'),
    '',
    '対象とするニュースの種類: 新商品・限定品の発売、ブランドの買収・提携・人事、販売実績・市場統計、蒸留所・生産者の動向、アガベの価格・栽培・規制、CRT等の規格・認証、訴訟・商標、イベント・祭り・品評会。',
    kwList.length ? ('特に注目するトピック: ' + kwList.join('、')) : '',
    '',
    '最大 ' + max + ' 件。同じ出来事を報じた記事が複数ある場合は、最も詳しい1件だけにする。',
    '本文は書かなくてよい（URLと見出しの一覧だけ）。',
    '',
    '次のJSONのみを返してください（前後に説明文やコードフェンスを付けない）:',
    '{"candidates":[{"url":"https://...","title":"元記事の見出し（原語）","titleJa":"日本語の見出し","region":"japan|usa|mexico|other","category":"tequila|agave","sourceName":"媒体名","sourceDate":"YYYY-MM-DD"}]}',
    '該当がなければ {"candidates":[]} を返すこと。'
  ].filter((x) => x !== '').join('\n');
  const mk = (tools) => ({
    model: model,
    input: [{ role: 'system', content: sys }, { role: 'user', content: user }],
    tools: tools,
    temperature: 0.2,
    max_output_tokens: 6000
  });
  let txt, usedXSearch = true;
  try {
    txt = await xaiFetch(apiKey, mk([{ type: 'web_search' }, { type: 'x_search' }]), { maxElapsedMs: 200 * 1000 });
  } catch (e) {
    // x_search がモデル/プランで使えない場合（400）は Web 検索のみで再試行
    if (!/xAI API 4(00|22)/.test(String(e && e.message))) throw e;
    console.warn('grokFindNewsCandidates: x_search なしで再試行: ' + String(e.message).slice(0, 200));
    usedXSearch = false;
    txt = await xaiFetch(apiKey, mk([{ type: 'web_search' }]), { maxElapsedMs: 120 * 1000 });
  }
  const parsed = parseJsonLoose(xaiResponseText(txt));
  const list = Array.isArray(parsed) ? parsed : (parsed.candidates || parsed.articles || []);
  const seen = new Set();
  const candidates = [];
  (Array.isArray(list) ? list : []).forEach((c) => {
    const url = String((c && (c.url || c.sourceUrl)) || '').trim();
    if (!/^https?:\/\//i.test(url)) return;
    const key = tqnNormUrl(url);
    if (!key || seen.has(key)) return;
    seen.add(key);
    candidates.push({
      url, key,
      title: String(c.title || '').slice(0, 300),
      titleJa: String(c.titleJa || '').slice(0, 300),
      region: String(c.region || 'other').slice(0, 20),
      category: String(c.category || '').slice(0, 20),
      sourceName: String(c.sourceName || '').slice(0, 120),
      sourceDate: String(c.sourceDate || '').slice(0, 10)
    });
  });
  return { candidates: candidates.slice(0, max), usedXSearch };
}

// 候補を記事化キューに積む（既存記事・キュー済みのURLはスキップ）。キューのdoc IDはURL正規化のハッシュ。
async function tqnEnqueueCandidates(candidates, meta) {
  if (!candidates.length) return { queued: 0, skipped: 0 };
  const crypto = require('crypto');
  const existing = new Set();
  try {
    const snap = await db.collection('tequilaNews').get();
    snap.forEach((d) => { const u = (d.data() || {}).sourceUrl; if (u) existing.add(tqnNormUrl(u)); });
  } catch (e) { /* ignore */ }
  let queued = 0, skipped = 0;
  const nowISO = new Date().toISOString();
  for (const c of candidates) {
    if (existing.has(c.key)) { skipped++; continue; }
    const id = crypto.createHash('sha1').update(c.key).digest('hex').slice(0, 32);
    try {
      await db.collection('tequilaNewsQueue').doc(id).create(Object.assign({}, c, {
        status: 'pending', attempts: 0, source: (meta && meta.source) || 'auto', model: (meta && meta.model) || '',
        createdAt: nowISO, updatedAt: nowISO
      }));
      queued++;
    } catch (e) { skipped++; } // 既にキュー済み（ALREADY_EXISTS）
  }
  return { queued, skipped };
}

// キューの1件を記事化して下書き保存（status: pending → processing → done / failed）
exports.tequilaNewsQueueWorker = functions.region('asia-northeast1')
  .runWith({ secrets: ['XAI_API_KEY'], timeoutSeconds: 300, memory: '512MB' })
  .firestore.document('tequilaNewsQueue/{id}')
  .onWrite(async (change) => {
    if (!change.after.exists) return null;
    const q = change.after.data() || {};
    if (q.status !== 'pending') return null;
    const ref = change.after.ref;
    // 二重処理防止: pending → processing をトランザクションで確保
    const got = await db.runTransaction(async (tx) => {
      const cur = await tx.get(ref);
      if (!cur.exists || (cur.data() || {}).status !== 'pending') return false;
      tx.update(ref, { status: 'processing', attempts: (Number(cur.data().attempts) || 0) + 1, updatedAt: new Date().toISOString() });
      return true;
    });
    if (!got) return null;
    const apiKey = xaiApiKey.value();
    try {
      if (!apiKey) throw new Error('XAI_API_KEY 未設定');
      // 処理中に同じURLの記事が作られていないか再確認
      const dupSnap = await db.collection('tequilaNews').where('sourceUrl', '==', q.url).limit(1).get();
      if (!dupSnap.empty) { await ref.update({ status: 'done', articleId: dupSnap.docs[0].id, note: 'duplicate', updatedAt: new Date().toISOString() }); return null; }
      const cfg = await tqnLoadConfig();
      const a = await grokArticleFromUrl({ apiKey, model: q.model || cfg.aiModel, url: q.url, keywords: cfg.tagMaster });
      if (!a || !((a.title || '').trim() || (a.titleJa || '').trim())) throw new Error('記事を生成できませんでした（ページを取得できなかった可能性があります）');
      const nowISO = new Date().toISOString();
      const doc = {
        title: (a.title || q.title || '').trim(),
        titleJa: (a.titleJa || q.titleJa || '').trim(),
        summaryJa: (a.summaryJa || '').trim(),
        bodyJa: (a.bodyJa || '').trim(),
        body: (a.body || '').trim(),
        originalLang: (a.originalLang || 'ja'),
        sourceName: (a.sourceName || q.sourceName || '').trim(),
        sourceUrl: q.url,
        sourceDate: (a.sourceDate || q.sourceDate || '').slice(0, 10),
        tags: tqnNormalizeTags(a.tags, cfg),
        region: q.region || '',
        published: false, newsLinked: false, aiGenerated: true, aiSource: q.source || 'auto',
        createdAt: nowISO, updatedAt: nowISO
      };
      const added = await db.collection('tequilaNews').add(doc);
      writeServerJournal('create', 'tequilaNews', added.id, null, doc, 'tequilaNewsQueueWorker');
      await ref.update({ status: 'done', articleId: added.id, error: '', updatedAt: nowISO });
    } catch (e) {
      await ref.update({ status: 'failed', error: String(e && e.message ? e.message : e).slice(0, 500), updatedAt: new Date().toISOString() });
    }
    return null;
  });

// 失敗したキューを再投入（最大3回まで）。毎時の再実行から呼ぶ。
async function tqnRequeueFailed() {
  try {
    const snap = await db.collection('tequilaNewsQueue').where('status', '==', 'failed').get();
    let n = 0;
    for (const d of snap.docs) {
      if ((Number((d.data() || {}).attempts) || 0) >= 3) continue;
      await d.ref.update({ status: 'pending', updatedAt: new Date().toISOString() }); n++;
    }
    if (n) console.log('tqnRequeueFailed: ' + n + '件を再投入');
  } catch (e) { console.warn('tqnRequeueFailed:', e && e.message); }
}

// 自動収集の本体（毎朝7時と、その再試行で共用）
async function tqnAutoCollect(label, cfg, source) {
  const apiKey = xaiApiKey.value();
  if (!apiKey) { console.warn(label + ': XAI_API_KEY 未設定'); return null; }
  const now = new Date();
  const from = new Date(now.getTime() - 2 * 24 * 60 * 60 * 1000); // 直近2日
  const run = await tqnRun({
    apiKey, keywords: cfg.keywords, fromDate: tqnDateStr(from), toDate: tqnDateStr(now),
    maxItems: cfg.maxPerRun, model: cfg.aiModel, source: source || 'auto'
  });
  console.log(label + ':', JSON.stringify(run));
  return run;
}

// 毎朝7時(JST)に自動収集（前日〜当日のニュースを下書き生成）
exports.tequilaNewsDaily = functions.region('asia-northeast1')
  .runWith({ secrets: ['XAI_API_KEY'], timeoutSeconds: 300, memory: '512MB' })
  .pubsub.schedule('0 7 * * *').timeZone('Asia/Tokyo')
  .onRun(async () => {
    const cfg = await tqnLoadConfig();
    if (!cfg.autoEnabled) { console.log('tequilaNewsDaily: 自動収集OFF'); return null; }
    await tqnAutoCollect('tequilaNewsDaily', cfg);
    return null;
  });

// 自動収集が失敗したら、成功するまで1時間ごと（毎時0分, JST）に再実行する。
// 直近の定時(7:00 JST)以降に自動収集が成功していれば何もしない（＝次の定時まで待つ）。
function tqnCycleStart(now) {
  // 直近の 7:00 JST（UTC 22:00）を返す
  const d = new Date(now.getTime());
  d.setUTCHours(22, 0, 0, 0);
  if (d.getTime() > now.getTime()) d.setUTCDate(d.getUTCDate() - 1);
  return d;
}
exports.tequilaNewsDailyRetry = functions.region('asia-northeast1')
  .runWith({ secrets: ['XAI_API_KEY'], timeoutSeconds: 300, memory: '512MB' })
  .pubsub.schedule('0 * * * *').timeZone('Asia/Tokyo')
  .onRun(async () => {
    const now = new Date();
    if (new Date(now.getTime() + 9 * 3600 * 1000).getUTCHours() === 7) return null; // 7時は定時実行に任せる
    await tqnRequeueFailed(); // 記事化に失敗した候補を再投入（最大3回）
    const cfg = await tqnLoadConfig();
    if (!cfg.autoEnabled) return null;
    let last = null;
    try {
      const snap = await db.collection('tequilaNewsConfig').doc('settings').get();
      const d = (snap.exists && snap.data()) || {};
      last = d.lastAutoRun || (d.lastRun && d.lastRun.source === 'auto' ? d.lastRun : null);
    } catch (e) { return null; } // 状態が読めない時は無理に実行しない
    const lastAt = last && last.at ? Date.parse(last.at) : NaN;
    if (last && last.ok && lastAt >= tqnCycleStart(now).getTime()) return null; // 成功済み → 次の定時まで待つ
    console.log('tequilaNewsDailyRetry: 前回の自動収集が未成功のため再実行');
    await tqnAutoCollect('tequilaNewsDailyRetry', cfg);
    return null;
  });

// 自動収集の手動再実行（管理画面の「今すぐ再実行」ボタン）
// 自動収集と同じ条件（設定キーワード・直近2日）で実行し、結果は lastAutoRun にも記録する。
// 成功すれば1時間ごとの再実行は止まり、次の7:00まで待つ。
exports.rerunTequilaNewsAuto = functions.region('asia-northeast1')
  .runWith({ secrets: ['XAI_API_KEY'], timeoutSeconds: 300, memory: '512MB' })
  .https.onCall(async (data, context) => {
    await assertStaff(context);
    if (!xaiApiKey.value()) throw new functions.https.HttpsError('failed-precondition', 'XAI_API_KEY が未設定です。GCPシークレットに設定してください。');
    const cfg = await tqnLoadConfig();
    const run = await tqnAutoCollect('rerunTequilaNewsAuto', cfg, 'auto-manual');
    if (!run) throw new functions.https.HttpsError('internal', '実行できませんでした');
    return run;
  });

// 手動収集（管理画面から：キーワード＋期間を指定して随時実行）
exports.collectTequilaNews = functions.region('asia-northeast1')
  .runWith({ secrets: ['XAI_API_KEY'], timeoutSeconds: 300, memory: '512MB' })
  .https.onCall(async (data, context) => {
    await assertStaff(context);
    const apiKey = xaiApiKey.value();
    if (!apiKey) throw new functions.https.HttpsError('failed-precondition', 'XAI_API_KEY が未設定です。GCPシークレットに設定してください。');
    const cfg = await tqnLoadConfig();
    let keywords = Array.isArray(data && data.keywords) ? data.keywords.filter(Boolean) : [];
    if (data && typeof data.freeKeywords === 'string') {
      data.freeKeywords.split(',').map((s) => s.trim()).filter(Boolean).forEach((k) => keywords.push(k));
    }
    if (!keywords.length) keywords = cfg.keywords;
    const toDate = (data && data.toDate) ? String(data.toDate).slice(0, 10) : tqnDateStr(new Date());
    const fromDate = (data && data.fromDate) ? String(data.fromDate).slice(0, 10) : tqnDateStr(new Date(Date.now() - 7 * 24 * 60 * 60 * 1000));
    const maxItems = Math.min(Number(data && data.maxItems) || cfg.maxPerRun || 8, 20);
    const run = await tqnRun({ apiKey, keywords, fromDate, toDate, maxItems, model: cfg.aiModel, source: 'manual' });
    if (!run.ok) throw new functions.https.HttpsError('internal', run.error || '収集に失敗しました');
    return { ok: true, added: run.added, skipped: run.skipped, found: run.found || 0, fromDate, toDate };
  });

// URLから記事化（管理画面から：URLを指定して投稿を取得し、翻訳・分類して下書き作成）
exports.articleFromUrl = functions.region('asia-northeast1')
  .runWith({ secrets: ['XAI_API_KEY'], timeoutSeconds: 300, memory: '512MB' })
  .https.onCall(async (data, context) => {
    await assertStaff(context);
    const apiKey = xaiApiKey.value();
    if (!apiKey) throw new functions.https.HttpsError('failed-precondition', 'XAI_API_KEY が未設定です。GCPシークレットに設定してください。');
    const url = (data && data.url ? String(data.url) : '').trim();
    if (!/^https?:\/\//i.test(url)) throw new functions.https.HttpsError('invalid-argument', '有効なURL（http/https）を指定してください');
    const cfg = await tqnLoadConfig();
    let article;
    try {
      article = await grokArticleFromUrl({ apiKey, model: cfg.aiModel, url, keywords: cfg.tagMaster });
    } catch (e) {
      throw new functions.https.HttpsError('internal', String(e && e.message ? e.message : e).slice(0, 800));
    }
    if (!article || !((article.title || '').trim() || (article.titleJa || '').trim())) {
      throw new functions.https.HttpsError('internal', '記事を生成できませんでした（ページを取得できなかった可能性があります）');
    }
    const nowISO = new Date().toISOString();
    const doc = {
      title: (article.title || '').trim(),
      titleJa: (article.titleJa || '').trim(),
      summaryJa: (article.summaryJa || '').trim(),
      bodyJa: (article.bodyJa || '').trim(),
      body: (article.body || '').trim(),
      originalLang: (article.originalLang || 'ja'),
      sourceName: (article.sourceName || '').trim(),
      sourceUrl: (article.sourceUrl || url).trim(),
      sourceDate: (article.sourceDate || '').slice(0, 10),
      tags: tqnNormalizeTags(article.tags, cfg),
      published: false, newsLinked: false, aiGenerated: true, aiSource: 'url',
      createdAt: nowISO, updatedAt: nowISO
    };
    const ref = await db.collection('tequilaNews').add(doc);
    writeServerJournal('create', 'tequilaNews', ref.id, null, doc, 'articleFromUrl');
    return { ok: true, id: ref.id };
  });
