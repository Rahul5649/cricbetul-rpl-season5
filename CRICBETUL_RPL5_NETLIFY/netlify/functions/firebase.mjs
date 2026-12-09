import { initializeApp, getApps, cert } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore, FieldValue } from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";
import { randomUUID, timingSafeEqual } from "node:crypto";

const json = (statusCode, body) => ({
  statusCode,
  headers: {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  },
  body: JSON.stringify(body),
});
const fail = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });
const clean = (value, max = 120) => String(value ?? "").trim().slice(0, max);
const int = (value, min, max, label) => {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < min || n > max) throw fail(label + " is invalid.");
  return n;
};

function adminApp() {
  if (getApps().length) return getApps()[0];
  const projectId = process.env.FIREBASE_ADMIN_PROJECT_ID || process.env.FIREBASE_PROJECT_ID;
  const clientEmail = process.env.FIREBASE_ADMIN_CLIENT_EMAIL;
  const privateKey = process.env.FIREBASE_ADMIN_PRIVATE_KEY?.replace(/\\n/g, "\n");
  if (!projectId || ! clientEmail || !privateKey) {
    throw fail("Firebase Admin credentials are not configured in Netlify environment variables.", 503);
  }
  return initializeApp({ credential: cert({ projectId, clientEmail, privateKey }), projectId });
}

async function identity(event, allowedRoles = []) {
  const auth = event.headers?.authorization || event.headers?.Authorization || "";
  const token = auth.replace(/^Bearer\s+/i, "");
  if (!token) throw fail("Sign in is required.", 401);
  let decoded;
  try { decoded = await getAuth(adminApp()).verifyIdToken(token, true); }
  catch { throw fail("Your login has expired. Sign in again.", 401); }
  const roles = ["superAdmin", "tournamentAdmin", "auctionOperator", "scorer", "broadcaster"];
  const permitted = allowedRoles.length === 0 || allowedRoles.some(role => decoded[role] === true);
  if (!permitted) throw fail("You do not have permission for this action.", 403);
  return { uid: decoded.uid, claims: decoded, franchiseId: clean(decoded.franchiseId, 100) };
}

function db() { return getFirestore(adminApp()); }
function tournamentIdFrom(event, body = {}) {
  const id = clean(body.tournamentId || event.queryStringParameters?.tournamentId || "rpl-season-5-2026-27", 100);
  if (!id) throw fail("Tournament ID is required.");
  return id;
}
function canOperateTournament(user, tournament) {
  return user.claims.superAdmin === true ||
    (user.claims.tournamentAdmin === true && (!user.claims.tournamentId || user.claims.tournamentId === tournament));
}

async function publicState(tournamentId) {
  const snap = await db().collection("publicDisplay").doc(tournamentId).get();
  if (!snap.exists) return {
    version: 1, updatedAt: new Date().toISOString(),
    config: { teamPurse: 30000, minIncrement: 100, maxSquad: 15, overs: null },
    players: [], teams: [], payments: [],
    auction: { status: "idle", playerId: null, basePrice: null, currentBid: 0, teamId: null, teamName: null, timerEndsAt: null, remainingSeconds: 20, history: [] },
  };
  const data = snap.data() || {};
  return data.state || data;
}

export default async (event) => {
  if (event.httpMethod === "OPTIONS") return { statusCode: 204, headers: { "Cache-Control": "no-store" }, body: "" };
  try {
    const query = event.queryStringParameters || {};
    if (event.httpMethod === "GET" && query.resource === "health") {
      adminApp();
      await db().collection("_health").doc("firebase").set({ checkedAt: FieldValue.serverTimestamp() }, { merge: true });
      return json(200, { ok: true, backend: "firebase", auth: "admin-sdk-ready", database: "connected" });
    }

    if (event.httpMethod === "GET" && query.resource === "config") {
      return json(200, {
        apiKey: process.env.NEXT_PUBLIC_FIREBASE_API_KEY || "",
        authDomain: process.env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN || "",
        projectId: process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID || process.env.FIREBASE_ADMIN_PROJECT_ID || "",
        storageBucket: process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET || "",
        appId: process.env.NEXT_PUBLIC_FIREBASE_APP_ID || ""
      });
    }


    if (event.httpMethod === "GET" && query.resource === "admin") {
      const user = await identity(event, ["superAdmin", "tournamentAdmin"]);
      const tournamentId = tournamentIdFrom(event);
      if (!canOperateTournament(user, tournamentId)) throw fail("Not authorized for this tournament.", 403);
      const snap = await db().collection("tournamentState").doc(tournamentId).get();
      if (!snap.exists) return json(200, { backend: true, state: { version:1, config:{ teamPurse:30000, minIncrement:100, maxSquad:15, basePrice:null, overs:null }, players:[], teams:[], payments:[], auction:{ status:"idle", playerId:null, currentBid:0, teamId:null, teamName:null, history:[] } } });
      return json(200, { backend:true, state:snap.data().state });
    }


    if (event.httpMethod === "GET" && query.resource === "matches") {
      const user = await identity(event, ["superAdmin", "tournamentAdmin", "scorer"]);
      const tid = tournamentIdFrom(event);
      if (!canOperateTournament(user, tid) && user.claims.scorer !== true) throw fail("Not authorized.", 403);
      const snap = await db().collection("matches").where("tournamentId", "==", tid).get();
      return json(200, { matches:snap.docs.map(d => ({id:d.id,...d.data()})) });
    }
    if (event.httpMethod === "GET" && query.resource === "match") {
      const user = await identity(event, ["superAdmin", "tournamentAdmin", "scorer"]);
      const tid = tournamentIdFrom(event), id = clean(query.matchId,100);
      const ref = db().collection("matches").doc(id), snap = await ref.get();
      if (!snap.exists || snap.data().tournamentId !== tid) throw fail("Match not found.",404);
      const is = await ref.collection("innings").get();
      const innings = await Promise.all(is.docs.map(async d => {
        const bs = await d.ref.collection("balls").orderBy("createdAt","asc").get();
        return {id:d.id,...d.data(),balls:bs.docs.map(b=>({id:b.id,...b.data()}))};
      }));
      return json(200,{match:{id:snap.id,...snap.data()},innings});
    }
    if (event.httpMethod === "GET" && query.resource === "public") {
      const tournamentId = tournamentIdFrom(event);
      return json(200, { backend: true, state: await publicState(tournamentId) });
    }
    if (event.httpMethod !== "POST") return json(405, { error: "Method not allowed." });

    const raw = event.isBase64Encoded
      ? Buffer.from(event.body || "", "base64").toString("utf8")
      : (event.body || "{}");
    if (raw.length > 100_000) throw fail("Request too large.", 413);
    let body;
    try { body = JSON.parse(raw); } catch { throw fail("Invalid JSON request body."); }
    const action = clean(query.action, 40);
    const tournamentId = tournamentIdFrom(event, body);
    const store = db();


    if (action === "login") {
      const supplied = clean(body.accessCode, 256);
      const expected = process.env.RPL_ADMIN_TOKEN || "";
      const a = Buffer.from(supplied), b = Buffer.from(expected);
      if (b.length < 32 || a.length !== b.length || !timingSafeEqual(a, b)) throw fail("Invalid organizer access code.", 401);
      const customToken = await getAuth(adminApp()).createCustomToken("rpl-season5-super-admin", {
        superAdmin: true, tournamentAdmin: true, auctionOperator: true, scorer: true, broadcaster: true
      });
      return json(200, { customToken });
    }

    if (action === "bid") {
      const user = await identity(event, ["superAdmin", "tournamentAdmin", "auctionOperator", "franchise"]);
      const lotId = clean(body.lotId, 100);
      const franchiseId = clean(body.franchiseId || user.franchiseId, 100);
      const amount = int(body.amount, 100, 10000000, "Bid amount");
      if (!lotId || !franchiseId) throw fail("Auction lot and franchise are required.");
      if (user.claims.franchiseId && user.claims.franchiseId !== franchiseId &&
          !user.claims.superAdmin && !user.claims.tournamentAdmin && !user.claims.auctionOperator) {
        throw fail("You cannot bid for this franchise.", 403);
      }
      const lotRef = store.collection("auctionLots").doc(lotId);
      const franchiseRef = store.collection("franchises").doc(franchiseId);
      const tournamentRef = store.collection("tournaments").doc(tournamentId);
      const result = await store.runTransaction(async tx => {
        const [lotSnap, franchiseSnap, tournamentSnap] = await Promise.all([
          tx.get(lotRef), tx.get(franchiseRef), tx.get(tournamentRef)
        ]);
        if (!lotSnap.exists || !franchiseSnap.exists || !tournamentSnap.exists) throw fail("Auction lot, franchise or tournament was not found.", 404);
        const lot = lotSnap.data();
        const franchise = franchiseSnap.data();
        const tournament = tournamentSnap.data();
        if (lot.tournamentId !== tournamentId || franchise.tournamentId !== tournamentId) throw fail("Auction record belongs to another tournament.", 403);
        if (lot.status !== "live") throw fail("This player is not currently open for bidding.", 409);
        if (franchise.status && franchise.status !== "approved") throw fail("This franchise is not approved.", 403);
        const minIncrement = int(tournament.minIncrement ?? 100, 100, 100000, "Minimum increment");
        if (minIncrement !== 100) throw fail("This tournament is configured for a different increment. Contact the administrator.", 409);
        const basePrice = int(lot.basePrice, 1, 10000000, "Player base price");
        const currentBid = Number(lot.currentBid || 0);
        const expected = currentBid > 0 ? currentBid + minIncrement : basePrice;
        if (amount !== expected) throw fail("Next valid bid is ₹" + expected.toLocaleString("en-IN") + ".", 409);
        const purse = Number(franchise.purse ?? tournament.teamPurse ?? 30000);
        const spent = Number(franchise.spent || 0);
        const squadCount = Number(franchise.squadCount || 0);
        const maxSquad = Number(tournament.maxSquad || 15);
        if (squadCount >= maxSquad) throw fail("Franchise squad limit of " + maxSquad + " players has been reached.", 409);
        if (spent + amount > purse) throw fail("Insufficient remaining purse for this bid.", 409);
        const playerRef = store.collection("players").doc(clean(lot.playerId, 100));
        const playerSnap = await tx.get(playerRef);
        if (!playerSnap.exists || playerSnap.data().status !== "approved" || playerSnap.data().auctionStatus !== "live") throw fail("This player is not approved or is no longer live for bidding.", 409);
        const bidRef = lotRef.collection("bids").doc(randomUUID());
        tx.create(bidRef, {
          tournamentId, lotId, playerId: lot.playerId, franchiseId,
          amount, bidderUid: user.uid, createdAt: FieldValue.serverTimestamp()
        });
        tx.update(lotRef, {
          currentBid: amount, leadingFranchiseId: franchiseId,
          bidCount: Number(lot.bidCount || 0) + 1,
          updatedAt: FieldValue.serverTimestamp()
        });
        return { accepted: true, lotId, amount, franchiseId, nextBid: amount + minIncrement };
      });
      return json(200, result);
    }

    if (action === "nominate") {
      const user = await identity(event, ["superAdmin", "tournamentAdmin", "auctionOperator"]);
      if (!canOperateTournament(user, tournamentId)) throw fail("Not authorized for this tournament.", 403);
      const playerId = clean(body.playerId, 100);
      const lotId = clean(body.lotId || ("lot-" + playerId), 120);
      const basePrice = int(body.basePrice, 1, 10000000, "Player base price");
      if (!playerId) throw fail("Select an approved player.");
      const playerRef = store.collection("players").doc(playerId);
      const lotRef = store.collection("auctionLots").doc(lotId);
      await store.runTransaction(async tx => {
        const pSnap = await tx.get(playerRef);
        const liveLots = await tx.get(store.collection("auctionLots").where("tournamentId","==",tournamentId).where("status","==","live"));
        if (!pSnap.exists || pSnap.data().tournamentId !== tournamentId || pSnap.data().status !== "approved" || pSnap.data().auctionStatus === "sold") throw fail("Player is not eligible for auction.", 409);
        if (!liveLots.empty) throw fail("Finish the current live lot before nominating another player.", 409);
        tx.set(lotRef, { tournamentId, playerId, basePrice, currentBid:0, leadingFranchiseId:null, bidCount:0, status:"live", nominatedBy:user.uid, createdAt:FieldValue.serverTimestamp(), updatedAt:FieldValue.serverTimestamp() });
        tx.update(playerRef, { auctionStatus:"live" });
      });
      return json(200, { ok:true, lotId, playerId, status:"live" });
    }

    if (action === "close-lot") {
      const user = await identity(event, ["superAdmin", "tournamentAdmin", "auctionOperator"]);
      if (!canOperateTournament(user, tournamentId)) throw fail("Not authorized for this tournament.", 403);
      const lotId = clean(body.lotId, 120);
      const outcome = clean(body.outcome, 10);
      if (!lotId || !["sold","unsold"].includes(outcome)) throw fail("Invalid auction close request.");
      const lotRef = store.collection("auctionLots").doc(lotId);
      const result = await store.runTransaction(async tx => {
        const lotSnap = await tx.get(lotRef);
        if (!lotSnap.exists || lotSnap.data().tournamentId !== tournamentId || lotSnap.data().status !== "live") throw fail("This auction lot is not live.", 409);
        const lot = lotSnap.data();
        const playerRef = store.collection("players").doc(lot.playerId);
        const playerSnap = await tx.get(playerRef);
        if (!playerSnap.exists) throw fail("Player record not found.", 404);
        if (playerSnap.data().status !== "approved" || playerSnap.data().auctionStatus !== "live") throw fail("Player is not eligible to close in this auction lot.", 409);
        const tournamentRef = store.collection("tournaments").doc(tournamentId);
        const tournamentSnap = await tx.get(tournamentRef);
        let teamName = "";
        if (outcome === "sold") {
          if (!lot.leadingFranchiseId || Number(lot.currentBid) <= 0) throw fail("A valid bid is required before marking SOLD.", 409);
          const franchiseRef = store.collection("franchises").doc(lot.leadingFranchiseId);
          const franchiseSnap = await tx.get(franchiseRef);
          if (!franchiseSnap.exists) throw fail("Winning franchise was not found.", 404);
          const f = franchiseSnap.data();
          const spent = Number(f.spent || 0) + Number(lot.currentBid);
          const squadCount = Number(f.squadCount || 0) + 1;
          const maxSquad = Number(tournamentSnap.exists ? tournamentSnap.data().maxSquad : 15) || 15;
          if (spent > Number(f.purse || 30000) || squadCount > maxSquad) throw fail("Winning franchise exceeds purse or squad limit.", 409);
          teamName = clean(f.name,80);
          tx.update(franchiseRef,{spent,squadCount,updatedAt:FieldValue.serverTimestamp()});
          tx.update(playerRef,{auctionStatus:"sold",soldTo:lot.leadingFranchiseId,soldPrice:Number(lot.currentBid),soldTeam:teamName});
        } else {
          tx.update(playerRef,{auctionStatus:"unsold"});
        }
        tx.update(lotRef,{status:outcome,closedAt:FieldValue.serverTimestamp(),closedBy:user.uid});
        return {ok:true,status:outcome,playerId:lot.playerId,amount:Number(lot.currentBid||0),teamName};
      });
      return json(200,result);
    }


    if (action === "create-match") {
      const user = await identity(event, ["superAdmin","tournamentAdmin"]);
      if (!canOperateTournament(user,tournamentId)) throw fail("Not authorized.",403);
      const teamA=clean(body.teamA,80), teamB=clean(body.teamB,80);
      const overs=int(body.overs,1,50,"Overs");
      if (!teamA || !teamB || teamA.toLowerCase()===teamB.toLowerCase()) throw fail("Select two different teams.");
      const ref=store.collection("matches").doc();
      await ref.set({tournamentId,teamA,teamB,teamAId:clean(body.teamAId,100),teamBId:clean(body.teamBId,100),overs,status:"scheduled",createdAt:FieldValue.serverTimestamp(),createdBy:user.uid});
      return json(201,{ok:true,matchId:ref.id});
    }
    if (action === "create-innings") {
      const user = await identity(event, ["superAdmin","tournamentAdmin","scorer"]);
      if (!canOperateTournament(user,tournamentId) && user.claims.scorer!==true) throw fail("Not authorized.",403);
      const matchId=clean(body.matchId,100), battingTeam=clean(body.battingTeam,80), bowlingTeam=clean(body.bowlingTeam,80);
      const inningsNo=int(body.inningsNo||1,1,2,"Innings");
      if (!matchId || !battingTeam || !bowlingTeam || battingTeam===bowlingTeam) throw fail("Select match and different batting/bowling teams.");
      const ref=store.collection("matches").doc(matchId), snap=await ref.get();
      if(!snap.exists || snap.data().tournamentId!==tournamentId) throw fail("Match not found.",404);
      await ref.collection("innings").doc(String(inningsNo)).set({tournamentId,matchId,inningsNo,battingTeam,bowlingTeam,runs:0,wickets:0,legalBalls:0,status:"live",createdAt:FieldValue.serverTimestamp(),createdBy:user.uid});
      await ref.set({status:"live",updatedAt:FieldValue.serverTimestamp()},{merge:true});
      return json(201,{ok:true,inningsId:String(inningsNo)});
    }
    if (action === "score-ball") {
      const user = await identity(event, ["superAdmin", "tournamentAdmin", "scorer"]);
      if (!canOperateTournament(user, tournamentId)) throw fail("Not authorized for this tournament.", 403);
      const matchId = clean(body.matchId, 100);
      const inningsId = clean(body.inningsId, 100);
      const ballId = clean(body.ballId, 100) || randomUUID();
      const batRuns = int(body.batRuns ?? 0, 0, 6, "Batter runs");
      const extraRuns = int(body.extraRuns ?? 0, 0, 7, "Extra runs");
      const extraType = clean(body.extraType || "none", 20);
      const wicket = body.wicket === true;
      const validExtras = ["none", "wide", "no-ball", "bye", "leg-bye", "penalty"];
      if (!validExtras.includes(extraType)) throw fail("Invalid extra type.");
      if (extraType === "none" && extraRuns !== 0) throw fail("Extra runs require an extra type.");
      if (!matchId || !inningsId) throw fail("Match and innings are required.");
      const matchRef = store.collection("matches").doc(matchId);
      const inningsRef = matchRef.collection("innings").doc(inningsId);
      const ballRef = inningsRef.collection("balls").doc(ballId);
      const result = await store.runTransaction(async tx => {
        const [mSnap, iSnap, existingBall] = await Promise.all([tx.get(matchRef), tx.get(inningsRef), tx.get(ballRef)]);
        if (existingBall.exists) return { duplicate: true, ballId };
        if (!mSnap.exists || !iSnap.exists) throw fail("Match or innings was not found.", 404);
        const match = mSnap.data(), innings = iSnap.data();
        if (match.tournamentId !== tournamentId || innings.status === "completed") throw fail("This innings is closed or belongs to another tournament.", 409);
        const legal = !(extraType === "wide" || extraType === "no-ball");
        const legalBalls = Number(innings.legalBalls || 0) + (legal ? 1 : 0);
        const oversLimit = Number(match.overs ?? 0);
        if (!Number.isInteger(oversLimit) || oversLimit < 1) throw fail("Set the match overs in tournament settings before scoring.", 409);
        if (legalBalls > oversLimit * 6) throw fail("The configured overs limit has been reached.", 409);
        const totalRuns = batRuns + extraRuns;
        const overNumber = Math.floor(Number(innings.legalBalls || 0) / 6);
        const ballNumber = (Number(innings.legalBalls || 0) % 6) + 1;
        tx.create(ballRef, {
          tournamentId, matchId, inningsId, ballId, overNumber, ballNumber,
          batRuns, extraRuns, extraType, totalRuns, wicket,
          legalDelivery: legal, scorerUid: user.uid,
          createdAt: FieldValue.serverTimestamp()
        });
        tx.update(inningsRef, {
          runs: Number(innings.runs || 0) + totalRuns,
          wickets: Number(innings.wickets || 0) + (wicket ? 1 : 0),
          legalBalls, updatedAt: FieldValue.serverTimestamp()
        });
        return { ok: true, ballId, totalRuns, legalBalls, wickets: Number(innings.wickets || 0) + (wicket ? 1 : 0) };
      });
      return json(200, result);
    }

    if (action === "publish-display") {
      const user = await identity(event, ["superAdmin", "tournamentAdmin", "auctionOperator", "scorer", "broadcaster"]);
      if (!canOperateTournament(user, tournamentId)) throw fail("Not authorized for this tournament.", 403);
      const state = body.state;
      if (!state || typeof state !== "object" || Array.isArray(state)) throw fail("Display state is required.");
      const safeState = {
        version: Number(state.version || 1),
        updatedAt: new Date().toISOString(),
        config: {
          teamPurse: 30000, minIncrement: 100, maxSquad: 15,
          overs: Number.isInteger(state.config?.overs) ? state.config.overs : null
        },
        players: Array.isArray(state.players) ? state.players.slice(0, 300).map(p => ({
          id: clean(p.id, 100), regId: clean(p.regId, 30), name: clean(p.name, 80),
          village: clean(p.village, 80), role: clean(p.role, 40), photo: clean(p.photo, 300),
          auctionStatus: clean(p.auctionStatus, 20), basePrice: Number(p.basePrice || 0),
          soldPrice: Number(p.soldPrice || 0), soldTeam: clean(p.soldTeam, 80)
        })) : [],
        teams: Array.isArray(state.teams) ? state.teams.slice(0, 16).map(t => ({
          id: clean(t.id, 100), name: clean(t.name, 80), logo: clean(t.logo, 300),
          budget: Number(t.budget || 30000), spent: Number(t.spent || 0)
        })) : [],
        payments: [],

        liveMatch: state.liveMatch && typeof state.liveMatch === "object" ? {
          matchId:clean(state.liveMatch.matchId,100),status:clean(state.liveMatch.status,20),
          teamA:clean(state.liveMatch.teamA,80),teamB:clean(state.liveMatch.teamB,80),
          battingTeam:clean(state.liveMatch.battingTeam,80),bowlingTeam:clean(state.liveMatch.bowlingTeam,80),
          inningsNo:Number(state.liveMatch.inningsNo||1),runs:Number(state.liveMatch.runs||0),
          wickets:Number(state.liveMatch.wickets||0),legalBalls:Number(state.liveMatch.legalBalls||0),
          oversLimit:Number(state.liveMatch.oversLimit||0),target:Number(state.liveMatch.target||0),
          currentOver:Array.isArray(state.liveMatch.currentOver)?state.liveMatch.currentOver.slice(-6).map(x=>clean(x,8)):[],
          lastEvent:clean(state.liveMatch.lastEvent,40),venue:clean(state.liveMatch.venue,100),
          matchLabel:clean(state.liveMatch.matchLabel,100),updatedAt:new Date().toISOString()
        } : null,
        auction: {
          status: clean(state.auction?.status, 20),
          playerId: clean(state.auction?.playerId, 100),
          basePrice: Number(state.auction?.basePrice || 0),
          currentBid: Number(state.auction?.currentBid || 0),
          teamId: clean(state.auction?.teamId, 100),
          teamName: clean(state.auction?.teamName, 80),
          timerEndsAt: Number(state.auction?.timerEndsAt || 0),
          remainingSeconds: Number(state.auction?.remainingSeconds || 0),
          history: Array.isArray(state.auction?.history) ? state.auction.history.slice(-10).map(h => ({
            playerName: clean(h.playerName, 80), teamName: clean(h.teamName, 80),
            amount: Number(h.amount || 0), status: clean(h.status, 20)
          })) : []
        }
      };
      await store.collection("publicDisplay").doc(tournamentId).set({ state: safeState, updatedAt: FieldValue.serverTimestamp() });
      return json(200, { ok: true, published: true });
    }



    if (action === "upload-image") {
      const dataUrl = String(body.dataUrl || "");
      const match = dataUrl.match(/^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/);
      if (!match) throw fail("Only JPG, PNG or WebP images are accepted.");
      const bytes = Buffer.from(match[2], "base64");
      if (!bytes.length || bytes.length > 350000) throw fail("Compressed image must be 350 KB or smaller.", 413);
      const ext = match[1] === "jpeg" ? "jpg" : match[1];
      const key = "rpl-season5/" + tournamentId + "/" + randomUUID() + "." + ext;
      const bucket = getStorage(adminApp()).bucket();
      const downloadToken = randomUUID();
      await bucket.file(key).save(bytes, { resumable:false, metadata:{ contentType: ext === "jpg" ? "image/jpeg" : "image/" + ext, cacheControl:"public,max-age=31536000,immutable", metadata:{ firebaseStorageDownloadTokens: downloadToken } } });
      return json(201, { ok:true, url:"https://firebasestorage.googleapis.com/v0/b/" + bucket.name + "/o/" + encodeURIComponent(key) + "?alt=media&token=" + downloadToken });
    }

    if (action === "register-player" || action === "register-team" || action === "submit-payment") {
      const id = randomUUID();
      const collection = action === "register-player" ? "players" : action === "register-team" ? "teams" : "payments";
      const item = { ...body, id, tournamentId, status: "pending", createdAt: new Date().toISOString() };
      delete item.adminToken;
      let label;
      if (action === "register-player") {
        item.name = clean(body.name, 80); item.phone = clean(body.phone, 10);
        item.village = clean(body.village, 80); item.role = clean(body.role, 40);
        if (!item.name || !/^[0-9]{10}$/.test(item.phone) || !item.village || !item.role) throw fail("Complete required player details and enter a valid 10-digit mobile number.");
        item.auctionStatus = "awaiting"; item.basePrice = null;
        item.regId = "RPL5-" + id.slice(0, 8).toUpperCase();
        label = { regId: item.regId };
      } else if (action === "register-team") {
        item.name = clean(body.name, 80); item.owner = clean(body.owner, 80);
        item.phone = clean(body.phone, 10); item.village = clean(body.village, 80);
        if (!item.name || !item.owner || !/^[0-9]{10}$/.test(item.phone) || !item.village) throw fail("Complete required team details and enter a valid 10-digit mobile number.");
        item.budget = null; item.spent = 0;
        label = { teamId: id };
      } else {
        item.payerName = clean(body.payerName, 80); item.payerPhone = clean(body.payerPhone, 10);
        item.utr = clean(body.utr, 40); item.amount = int(body.amount, 1, 1000000, "Payment amount");
        if (!item.payerName || !/^[0-9]{10}$/.test(item.payerPhone) || item.utr.length < 8) throw fail("Enter valid payer, mobile, amount and UTR details.");
        item.paymentId = "RPLPAY-" + id.slice(0, 8).toUpperCase();
        label = { paymentId: item.paymentId };
      }
      const stateRef = store.collection("tournamentState").doc(tournamentId);
      await store.runTransaction(async tx => {
        const stateSnap = await tx.get(stateRef);
        const current = stateSnap.exists ? (stateSnap.data().state || {}) : {};
        const listKey = action === "register-player" ? "players" : action === "register-team" ? "teams" : "payments";
        const list = Array.isArray(current[listKey]) ? current[listKey] : [];
        if (action === "register-player" && list.some(p => p.phone === item.phone && p.status !== "rejected")) throw fail("A player registration with this mobile number already exists.", 409);
        if (action === "register-team" && list.some(t => String(t.name || "").toLowerCase() === item.name.toLowerCase() && t.status !== "rejected")) throw fail("A team with this name is already registered.", 409);
        if (action === "submit-payment" && list.some(p => String(p.utr || "").toLowerCase() === item.utr.toLowerCase())) throw fail("This UTR has already been submitted.", 409);
        const next = { ...current, version: Number(current.version || 1), config: current.config || { teamPurse:30000, minIncrement:100, maxSquad:15, overs:null }, players: current.players || [], teams: current.teams || [], payments: current.payments || [], auction: current.auction || { status:"idle", playerId:null, currentBid:0, teamId:null, teamName:null, history:[] } };
        next[listKey] = [...list, item];
        next.updatedAt = new Date().toISOString();
        tx.set(stateRef, { state: next, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
        tx.create(store.collection(collection).doc(id), { ...item, createdAt: FieldValue.serverTimestamp() });
      });
      return json(201, { ok: true, id, ...label, status: "pending" });
    }

    if (action === "admin-save") {
      const user = await identity(event, ["superAdmin", "tournamentAdmin"]);
      if (!canOperateTournament(user, tournamentId)) throw fail("Not authorized for this tournament.", 403);
      const state = body.state || body;
      if (!state || typeof state !== "object" || !Array.isArray(state.players) || !Array.isArray(state.teams) || !Array.isArray(state.payments) || !state.auction || !state.config) throw fail("Invalid tournament state payload.");
      if (state.players.length > 240 || state.teams.length > 16 || state.payments.length > 10000) throw fail("Tournament record limit exceeded (240 players, 16 teams, 10,000 payment records).", 413);
      const stateRef = store.collection("tournamentState").doc(tournamentId);
      const privateState = await store.runTransaction(async tx => {
        const snap = await tx.get(stateRef);
        const current = snap.exists ? (snap.data().state || {}) : {};
        const merge = (oldList, newList) => {
          const map = new Map((oldList || []).filter(x => x?.id).map(x => [x.id, x]));
          for (const item of (newList || [])) if (item?.id) map.set(item.id, { ...(map.get(item.id) || {}), ...item });
          return [...map.values()];
        };
        const next = { ...current, ...state, tournamentId, updatedAt: new Date().toISOString(),
          players: merge(current.players, state.players), teams: merge(current.teams, state.teams),
          payments: merge(current.payments, state.payments) };
        tx.set(stateRef, { state: next, updatedAt: FieldValue.serverTimestamp(), updatedBy: user.uid });
        return next;
      });
      const syncBatch = store.batch();
      syncBatch.set(store.collection("tournaments").doc(tournamentId), { tournamentId, teamPurse: Number(privateState.config?.teamPurse ?? 30000), minIncrement: 100, maxSquad: Number(privateState.config?.maxSquad ?? 15), overs: Number.isInteger(privateState.config?.overs) ? privateState.config.overs : null, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
      for (const p of privateState.players) {
        if (!p?.id) continue;
        syncBatch.set(store.collection("players").doc(clean(p.id,100)), {
          tournamentId, status:clean(p.status,20), name:clean(p.name,80),
          auctionStatus:clean(p.auctionStatus,20), basePrice:Number(p.basePrice || 0),
          updatedAt:FieldValue.serverTimestamp()
        }, { merge:true });
      }
      for (const t of privateState.teams.slice(0,16)) {
        if (!t?.id) continue;
        const soldCount = privateState.players.filter(p => p.auctionStatus === "sold" && p.soldTo === t.id).length;
        syncBatch.set(store.collection("franchises").doc(clean(t.id,100)), {
          tournamentId, status:clean(t.status,20), name:clean(t.name,80),
          purse:Number(t.budget ?? 30000), spent:Number(t.spent || 0), squadCount:soldCount,
          updatedAt:FieldValue.serverTimestamp()
        }, { merge:true });
      }
      await syncBatch.commit();
      const publicPlayers = privateState.players.filter(p => p.status === "approved").map(p => ({
        id: clean(p.id,100), regId: clean(p.regId,30), name: clean(p.name,80), age: Number(p.age || 0),
        village: clean(p.village,80), role: clean(p.role,40), batting: clean(p.batting,40),
        bowling: clean(p.bowling,40), jersey: clean(p.jersey,8), photo: clean(p.photo,300),
        auctionStatus: clean(p.auctionStatus,20), basePrice: Number(p.basePrice || 0),
        soldPrice: Number(p.soldPrice || 0), soldTeam: clean(p.soldTeam,80)
      }));
      const publicTeams = privateState.teams.filter(t => t.status === "approved").slice(0,16).map(t => ({
        id: clean(t.id,100), name: clean(t.name,80), village: clean(t.village,80),
        logo: clean(t.logo,300), budget: Number(t.budget ?? 30000), spent: Number(t.spent || 0)
      }));
      const a = privateState.auction || {};
      const safeState = {
        version: Number(state.version || 1), updatedAt: new Date().toISOString(),
        config: { teamPurse: 30000, minIncrement: 100, maxSquad: 15, overs: Number.isInteger(state.config.overs) ? state.config.overs : null },
        players: publicPlayers, teams: publicTeams, payments: [],
        auction: {
          status: clean(a.status,20), playerId: clean(a.playerId,100), basePrice: Number(a.basePrice || 0),
          currentBid: Number(a.currentBid || 0), teamId: clean(a.teamId,100), teamName: clean(a.teamName,80),
          timerEndsAt: Number(a.timerEndsAt || 0), remainingSeconds: Number(a.remainingSeconds || 0),
          history: Array.isArray(a.history) ? a.history.slice(-10).map(h => ({
            playerName: clean(h.playerName,80), teamName: clean(h.teamName,80),
            amount: Number(h.amount || 0), status: clean(h.status,20)
          })) : []
        }
      };
      await store.collection("publicDisplay").doc(tournamentId).set({ state: safeState, updatedAt: FieldValue.serverTimestamp() });
      return json(200, { ok: true, updatedAt: new Date().toISOString() });
    }

    return json(404, { error: "Unknown Firebase API action." });
  } catch (error) {
    const status = Number(error?.statusCode) || 500;
    return json(status, { error: error?.message || "Unexpected server error." });
  }
};
