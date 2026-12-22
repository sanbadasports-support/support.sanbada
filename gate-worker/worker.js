// support.sanbada 접수·조회 문지기 Worker — 대리점 로그인 전용
// 홈페이지 → 이 Worker → Make 웹훅. Make 주소는 Worker 비밀값에만 있고 공개 코드에는 없습니다.
//
// 로그인 (문자 6자리 코드, 로그인 유지 30일)
// - POST /auth/start  : ph(휴대폰) 또는 hid(산바다 홈페이지 아이디) + ts(Turnstile)
//                       → 먼데이 대리점리스트에서 대리점 찾기 → 등록 휴대폰으로 코드 문자 → ch(확인용 봉투) 돌려줌
// - POST /auth/verify : ch + code (+ pick: 같은 번호에 매장이 여러 곳이면 고른 대리점 ID)
//                       → tok(로그인 표, 30일) 돌려줌
// - POST /auth/me     : tok → 로그인한 대리점 정보 (+ 사장/직원 구분)
// 직원 관리 (사장 = 대리점리스트에 등록된 번호나 홈페이지 아이디로 로그인한 사람만)
// - POST /staff/list · /staff/add(name, ph) · /staff/del(id)  → 먼데이 「대리점 직원」 보드 18441950449
//   직원은 자기 휴대폰으로 인증하고 그 매장으로 로그인. 지우면 다음 요청부터 막힘(접수·목록·조회 때마다 확인).
// 로그인 후 (tok 필수, 대리점은 자기 매장 건만)
// - POST /submit      : 접수 (who=dealer, dealer=로그인 대리점으로 고정)
// - POST /dealer/email : 매장 이메일(대리점리스트 「이메일」 칸, 매장당 1개) 읽기 / em 있으면 저장
//                       → A/S 보드 「대리점 이메일(자동)」 미러로 진행 현황 메일이 이 주소로 감
// - POST /more        : 추가 자료 올리기 (no, kind, memo, f1~f6 사진, fx+fxn 파일 1개) → 제출함 보드 + A/S 건
// 로그인 없이
// - POST /photo       : c(사진 코드) → 전화 문의 답변 사진 주소 목록
// - POST /lookup      : a=serial(자동완성) / a=track(접수번호로 진행 조회, 자기 매장 건만) / a=mine(우리 매장 접수 목록)
//
// 비밀값(대시보드 「암호화」): HOOK_SUBMIT, HOOK_LOOKUP, TURNSTILE_SECRET, (선택) SESSION_SECRET
// SESSION_SECRET이 없으면 TURNSTILE_SECRET에서 서명 키를 만듭니다. 바꾸면 모든 대리점이 다시 로그인해야 합니다.

const MAX_BODY = 15 * 1024 * 1024; // 사진 6장(각 1600px JPEG) 넉넉히
const OTP_TTL = 5 * 60;            // 인증번호 유효 5분
const SES_TTL = 30 * 24 * 3600;    // 로그인 유지 30일

export default {
  async fetch(req, env) {
    const origin = req.headers.get("Origin") || "";
    const allowed = String(env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
    const cors = { "Access-Control-Allow-Origin": allowed.includes(origin) ? origin : allowed[0] || "", "Vary": "Origin" };
    const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { ...cors, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });

    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: { ...cors, "Access-Control-Allow-Methods": "POST", "Access-Control-Allow-Headers": "Content-Type", "Access-Control-Max-Age": "86400" } });
    if (req.method !== "POST") return json({ ok: false, error: "없는 주소" }, 404);
    if (!allowed.includes(origin)) return json({ ok: false, error: "허용되지 않은 사이트" }, 403);

    const len = Number(req.headers.get("Content-Length") || 0);
    if (len > MAX_BODY) return json({ ok: false, error: "사진 용량이 너무 커요." }, 413);
    const ip = req.headers.get("CF-Connecting-IP") || "0";
    const path = new URL(req.url).pathname;

    let form;
    try { const raw = await req.text(); if (raw.length > MAX_BODY) return json({ ok: false, error: "사진 용량이 너무 커요." }, 413); form = new URLSearchParams(raw); }
    catch { return json({ ok: false, error: "잘못된 요청" }, 400); }

    const key = await signKey(env);
    if (!key) return json({ ok: false, error: "로그인 설정이 아직 안 됐어요." }, 500);

    // ── 로그인 ──────────────────────────────────────────
    if (path === "/auth/start") {
      if (!(await limit(env.RL_OTP, ip))) return json({ ok: false, error: "인증 요청을 너무 많이 했어요. 1분 뒤 다시 해 주세요." }, 429);
      if (!(await human(env, form.get("ts"), ip))) return json({ ok: false, error: "사람 확인에 실패했어요. 새로고침 후 다시 해 주세요." }, 403);
      const ph = digits(form.get("ph"));
      const hid = (form.get("hid") || "").trim();
      if (!ph && !hid) return json({ ok: false, error: "휴대폰 번호를 입력해 주세요." });
      if (ph && !isMobile(ph)) return json({ ok: false, error: "010으로 시작하는 휴대폰 번호를 입력해 주세요." });
      if (hid && !/^[A-Za-z0-9._@-]{2,60}$/.test(hid)) return json({ ok: false, error: "홈페이지 아이디를 확인해 주세요." });
      if (!(await limit(env.RL_OTP, "t:" + (ph || hid.toLowerCase())))) return json({ ok: false, error: "인증 요청을 너무 많이 했어요. 1분 뒤 다시 해 주세요." }, 429);

      const forms = ph ? phoneForms(ph) : ["~", "~", "~"];
      const r = await callMake(env.HOOK_LOOKUP, { a: "dealer", k: env.SUBMIT_KEY || "", p1: forms[0], p2: forms[1], p3: forms[2], h: hid || "~" });
      const items = (r && r.ok && Array.isArray(r.items)) ? r.items : null;
      if (!items) return json({ ok: false, error: "잠시 뒤 다시 시도해 주세요." }, 502);
      const staff = (ph && Array.isArray(r.staff)) ? r.staff : [];
      if (!items.length && !staff.length) return json({ ok: false, error: ph ? "대리점 목록에 등록된 휴대폰 번호가 아니에요. 본사(02-555-5199)로 문의해 주세요." : "홈페이지 아이디와 연결된 대리점을 찾지 못했어요. 휴대폰 번호로 로그인해 주세요." });

      // 문자 받을 번호: 입력한 휴대폰, 아이디로 왔으면 대리점에 등록된 휴대폰
      let to = ph;
      if (!to) { to = digits(cv(items[0], "m")); if (!isMobile(to)) return json({ ok: false, error: "대리점에 등록된 휴대폰 번호가 없어요. 휴대폰 번호로 로그인하거나 본사로 문의해 주세요." }); }
      const dealers = items.slice(0, 8).map((it) => ({ i: String(it.id), n: String(it.name || ""), r: "o" }));
      staff.forEach((st) => {
        const rel = (st.d && st.d[0]) || {}; const ids = rel.linked_item_ids || [];
        if (ids[0] && !dealers.some((d) => d.i === String(ids[0])) && dealers.length < 10)
          dealers.push({ i: String(ids[0]), n: String(rel.display_value || "").split(",")[0].trim(), r: "s", s: String(st.name || "").slice(0, 30), sid: String(st.id) });
      });

      const code = String(100000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 900000));
      const s = await callMake(env.HOOK_LOOKUP, { a: "sms", k: env.SUBMIT_KEY || "", to, code });
      if (!s || !s.ok) return json({ ok: false, error: "문자를 보내지 못했어요. 잠시 뒤 다시 해 주세요." }, 502);

      const body = b64u(JSON.stringify({ t: to, d: dealers, e: now() + OTP_TTL }));
      const ch = body + "." + (await hmac(key, "otp|" + body + "|" + code));
      return json({ ok: true, ch, to: mask(to) });
    }

    if (path === "/auth/verify") {
      const ch = form.get("ch") || "", code = digits(form.get("code"));
      if (!(await limit(env.RL_VERIFY, ip))) return json({ ok: false, error: "너무 많이 시도했어요. 1분 뒤 다시 해 주세요." }, 429);
      if (!(await limit(env.RL_VERIFY, "c:" + ch.slice(-24)))) return json({ ok: false, error: "너무 많이 시도했어요. 1분 뒤 다시 해 주세요." }, 429);
      const [body, sig] = ch.split(".");
      if (!body || !sig || code.length !== 6) return json({ ok: false, error: "인증번호 6자리를 입력해 주세요." });
      if (!(await same(sig, await hmac(key, "otp|" + body + "|" + code)))) return json({ ok: false, error: "인증번호가 맞지 않아요." });
      let p; try { p = JSON.parse(ub64u(body)); } catch { return json({ ok: false, error: "다시 인증해 주세요." }); }
      if (!p || p.e < now()) return json({ ok: false, error: "인증 시간이 지났어요. 다시 받아 주세요." });
      const list = Array.isArray(p.d) ? p.d : [];
      let pick = list[0];
      if (list.length > 1) {
        const want = form.get("pick");
        if (!want) return json({ ok: true, choose: list.map((d) => ({ id: d.i, name: d.n + (d.r === "s" ? " (직원)" : "") })) });
        pick = list.find((d) => d.i === want);
        if (!pick) return json({ ok: false, error: "매장을 다시 골라 주세요." });
      }
      if (!pick) return json({ ok: false, error: "다시 인증해 주세요." });
      const tok = await issue(key, { i: pick.i, n: pick.n, t: p.t, r: pick.r || "o", s: pick.s || "", sid: pick.sid || "" });
      return json({ ok: true, tok, dealer: me({ i: pick.i, n: pick.n, r: pick.r || "o", s: pick.s || "" }) });
    }

    // ── 전화 문의 답변 사진 보기 (로그인 없음) ─────────────────
    // 알림톡·문자의 [사진 보기] 주소(?photo=코드)에서 부름. 코드는 32자리 임의 값이라 추측 불가.
    // Make가 전화 문의 보드에서 코드로 항목을 찾아 「답변 사진 (공개)」 칸 사진의 임시 주소(1시간)를 돌려줌.
    if (path === "/photo") {
      if (!(await limit(env.RL_TRACK, "p:" + ip))) return json({ ok: false, error: "잠시 뒤 다시 열어 주세요." }, 429);
      const c = (form.get("c") || "").trim().toLowerCase();
      if (!/^[a-f0-9]{32}$/.test(c)) return json({ ok: true, photos: [] });
      const r = await callMake(env.HOOK_LOOKUP, { a: "photo", k: env.SUBMIT_KEY || "", c });
      if (!r || !r.ok) return json({ ok: false, error: "지금 사진을 불러올 수 없어요. 잠시 뒤 다시 열어 주세요." }, 502);
      const it = Array.isArray(r.items) && r.items[0];
      const photos = ((it && it.pic) || [])
        .filter((a) => a && /^https:\/\//.test(a.public_url || "") && /^\.(jpe?g|png|gif|webp|heic|heif)$/i.test(a.file_extension || ""))
        .slice(0, 10).map((a) => ({ url: a.public_url, name: String(a.name || "") }));
      return json({ ok: true, photos });
    }

    // ── 여기부터 로그인 필수 ──────────────────────────────
    const ses = await session(key, form.get("tok"));
    if (path === "/auth/me") return ses && (await staffOk(env, ses)) ? json({ ok: true, dealer: me(ses) }) : json({ ok: false, login: true });
    if (!ses) return json({ ok: false, login: true, error: "로그인이 필요해요." }, 401);
    // 직원 로그인은 사장님이 지웠는지 매번 확인(시리얼 자동완성 제외)
    if (!(path === "/lookup" && form.get("a") === "serial") && !(await staffOk(env, ses)))
      return json({ ok: false, login: true, error: "이 매장 직원 목록에서 빠져 로그인이 풀렸어요." }, 401);

    if (path.startsWith("/staff/")) {
      if (ses.r === "s") return json({ ok: false, error: "직원 관리는 사장님(대리점 등록 번호)만 할 수 있어요." }, 403);
      if (!(await limit(env.RL_TRACK, "d:" + ses.i))) return json({ ok: false, error: "잠시 뒤 다시 시도해 주세요." }, 429);
      const base = { k: env.SUBMIT_KEY || "", dl: ses.i };
      if (path === "/staff/list") {
        const r = await callMake(env.HOOK_LOOKUP, { ...base, a: "staff_list" });
        if (!r || !r.ok) return json({ ok: false, error: "잠시 뒤 다시 시도해 주세요." }, 502);
        return json({ ok: true, items: (r.items || []).map((it) => ({ id: String(it.id), name: it.name, ph: mask(digits(cv(it, "p"))), added: it.created_at })) });
      }
      if (path === "/staff/add") {
        const name = (form.get("name") || "").replace(/[\u0000-\u001f"\\<>]/g, "").trim().slice(0, 30), ph = digits(form.get("ph"));
        if (!name) return json({ ok: false, error: "직원 이름을 넣어 주세요." });
        if (!isMobile(ph)) return json({ ok: false, error: "010으로 시작하는 휴대폰 번호를 넣어 주세요." });
        const cur = await callMake(env.HOOK_LOOKUP, { ...base, a: "staff_list" });
        const list = (cur && cur.items) || [];
        if (list.some((it) => digits(cv(it, "p")) === ph)) return json({ ok: false, error: "이미 등록된 번호예요." });
        // 한 번호는 한 매장 직원으로만: 다른 매장에 남아 있으면 등록 거절(이전 매장이 지우거나 본사가 먼데이에서 삭제)
        const pf = phoneForms(ph);
        const dup = await callMake(env.HOOK_LOOKUP, { a: "dealer", k: env.SUBMIT_KEY || "", p1: pf[0], p2: pf[1], p3: pf[2], h: "~" });
        if (!dup || !dup.ok) return json({ ok: false, error: "잠시 뒤 다시 시도해 주세요." }, 502);
        // 대리점리스트에 사장님(매장) 번호로 올라 있는 번호도 직원으로 못 넣음 (대리점이었다가 다른 매장 직원이 된 경우 포함)
        const owners = dup.items || [];
        if (owners.some((it) => String(it.id) === ses.i)) return json({ ok: false, error: "이 매장 사장님(대리점 등록) 번호예요. 따로 등록하지 않아도 로그인돼요." });
        if (owners.length) return json({ ok: false, error: "다른 대리점의 등록 번호예요. 본사(02-555-5199)에 이전 매장 번호 정리를 요청해 주세요." });
        if ((dup.staff || []).length) return json({ ok: false, error: "다른 매장 직원으로 등록된 번호예요. 이전 매장에서 삭제하거나 본사(02-555-5199)에 삭제를 요청해 주세요." });
        if (list.length >= 30) return json({ ok: false, error: "직원은 매장당 30명까지 등록할 수 있어요." });
        const r = await callMake(env.HOOK_LOOKUP, { ...base, a: "staff_add", name, ph, by: ses.t || "" });
        return r && r.ok ? json({ ok: true }) : json({ ok: false, error: "등록하지 못했어요. 잠시 뒤 다시 해 주세요." }, 502);
      }
      if (path === "/staff/del") {
        const id = digits(form.get("id"));
        if (!id) return json({ ok: false, error: "잘못된 요청" });
        const r = await callMake(env.HOOK_LOOKUP, { ...base, a: "staff_del", id });
        return r && r.ok ? json({ ok: true }) : json({ ok: false, error: "삭제하지 못했어요." }, 502);
      }
    }

    if (path === "/dealer/email") {
      if (!(await limit(env.RL_TRACK, "e:" + ses.i))) return json({ ok: false, error: "잠시 뒤 다시 시도해 주세요." }, 429);
      const em = (form.get("em") || "").trim();
      if (em) {
        if (ses.r === "s") return json({ ok: false, error: "매장 대표 이메일은 사장님(대리점 등록 번호)만 바꿀 수 있어요." }, 403);
        if (em.length > 100 || !isEmail(em)) return json({ ok: false, error: "이메일 주소를 확인해 주세요." });
        const r = await callMake(env.HOOK_LOOKUP, { a: "dmail", k: env.SUBMIT_KEY || "", dl: ses.i, em });
        return r && r.ok ? json({ ok: true, email: em }) : json({ ok: false, error: "이메일을 저장하지 못했어요." }, 502);
      }
      const r = await callMake(env.HOOK_LOOKUP, { a: "dinfo", k: env.SUBMIT_KEY || "", dl: ses.i });
      const it = r && r.ok && Array.isArray(r.items) && r.items[0];
      if (!it || String((it.board || {}).id) !== "18408936024") return json({ ok: false, error: "매장 정보를 불러오지 못했어요." }, 502);
      const cur = cv(it, "e").trim();
      return json({ ok: true, email: isEmail(cur) ? cur : "" });
    }

    if (path === "/submit") {
      if (!(await limit(env.RL_SUBMIT, "d:" + ses.i))) return json({ ok: false, error: "잠시 뒤 다시 시도해 주세요." }, 429);
      if (form.get("hp")) return json({ ok: true, no: "" }); // 자동 프로그램이 숨은 칸을 채운 경우: 조용히 버림
      ["tok", "ts", "k", "name", "sp"].forEach((f) => form.delete(f));
      form.set("sp", isMobile(digits(ses.t)) ? digits(ses.t) : ""); // 접수자(로그인한 휴대폰) → 접수확인 알림톡
      form.set("who", "dealer"); form.set("dealer", ses.i); form.set("dealer_name", ses.n);
      if (ses.r === "s" && !(form.get("staff") || "").trim()) form.set("staff", ses.s || "");
      form.set("k", env.SUBMIT_KEY || "");
      return relay(env.HOOK_SUBMIT, form, cors);
    }
    if (path === "/more") { // 추가 자료 올리기: 우리 매장 건에만 (Make가 접수번호의 대리점 연결을 다시 확인)
      if (!(await limit(env.RL_SUBMIT, "d:" + ses.i))) return json({ ok: false, error: "잠시 뒤 다시 시도해 주세요." }, 429);
      const no = (form.get("no") || "").trim();
      if (!/^\d{6}-\d{2,3}$/.test(no)) return json({ ok: false, error: "접수번호를 확인해 주세요." });
      // 접수 내용은 고칠 수 없고, 본사가 「추가자료 접수 요청」으로 바꾼 건에만 자료를 덧붙일 수 있음
      const t = await callMake(env.HOOK_LOOKUP, { a: "track", no, dl: ses.i });
      if (!t || !t.ok) return json({ ok: false, error: "지금 보낼 수 없어요. 잠시 뒤 다시 해 주세요." }, 502);
      if (!t.found) return json({ ok: true, found: false });
      const st = ((t.cols || []).find((c) => c.id === "color_mm8m713b") || {}).text || "";
      if (st !== "추가자료 접수 요청") return json({ ok: false, error: "본사에서 추가 자료를 요청한 건에만 올릴 수 있어요. 접수 내용을 바꿔야 하면 본사(02-555-5199)로 연락해 주세요." });
      const b64 = /^[A-Za-z0-9+/]+={0,2}$/;
      const out = new URLSearchParams({ a: "more", k: env.SUBMIT_KEY || "", dl: ses.i, no,
        who: ses.n + (ses.r === "s" && ses.s ? " · " + ses.s : ""),
        kind: (form.get("kind") || "").trim().slice(0, 100), memo: (form.get("memo") || "").trim().slice(0, 1000) });
      let n = 0;
      for (let i = 1; i <= 6; i++) { const f = form.get("f" + i) || ""; if (f.length > 100 && b64.test(f)) { out.set("f" + i, f); n++; } }
      const fx = form.get("fx") || "", fxn = (form.get("fxn") || "").toLowerCase();
      if (fx.length > 100 && b64.test(fx) && /^\.(pdf|mp4|mov|m4v|heic|heif|jpg|jpeg|png|webp|zip|xlsx|xls|docx)$/.test(fxn)) { out.set("fx", fx); out.set("fxn", fxn); n++; }
      if (!n && !out.get("memo")) return json({ ok: false, error: "사진·파일이나 설명을 넣어 주세요." });
      out.set("n", String(n));
      return relay(env.HOOK_LOOKUP, out, cors);
    }
    if (path === "/lookup") {
      const a = form.get("a");
      if (a === "serial") {
        if (!(await limit(env.RL_SERIAL, "d:" + ses.i))) return json({ ok: false, error: "잠시 뒤 다시 시도해 주세요." }, 429);
        const q = (form.get("q") || "").trim();
        if (q.length < 3 || q.length > 30) return json({ ok: true, boards: [] });
        return relay(env.HOOK_LOOKUP, new URLSearchParams({ a, q }), cors);
      }
      if (a === "track") {
        if (!(await limit(env.RL_TRACK, "d:" + ses.i))) return json({ ok: false, error: "조회를 너무 많이 했어요. 1분 뒤 다시 해 주세요." }, 429);
        const no = (form.get("no") || "").trim();
        if (!/^\d{6}-\d{2,3}$/.test(no)) return json({ ok: true, found: false });
        return relay(env.HOOK_LOOKUP, new URLSearchParams({ a, no, dl: ses.i }), cors);
      }
      if (a === "mine") {
        if (!(await limit(env.RL_TRACK, "d:" + ses.i))) return json({ ok: false, error: "조회를 너무 많이 했어요. 1분 뒤 다시 해 주세요." }, 429);
        return relay(env.HOOK_LOOKUP, new URLSearchParams({ a, dl: ses.i }), cors);
      }
    }
    return json({ ok: false, error: "없는 주소" }, 404);
  },
};

// ── 도우미 ──────────────────────────────────────────────
const now = () => Math.floor(Date.now() / 1000);
const digits = (v) => String(v || "").replace(/\D/g, "");
const isEmail = (e) => /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(e);
const isMobile = (p) => /^01[016789]\d{7,8}$/.test(p);
const cv = (it, id) => { const c = (it && (it[id] || (it.c || []).find((x) => x.id === id))) || null; return Array.isArray(c) ? (c[0] && c[0].text) || "" : (c && c.text) || ""; };
function phoneForms(p) { // 먼데이에 「010-1234-5678」「01012345678」 두 형식이 섞여 있음
  const a = p.slice(0, 3), b = p.slice(3, p.length - 4), c = p.slice(-4);
  return [p, `${a}-${b}-${c}`, `${a} ${b} ${c}`];
}
function mask(p) { return p.slice(0, 3) + "-****-" + p.slice(-4); }

function me(p) { return { id: p.i, name: p.n, role: p.r === "s" ? "staff" : "owner", staff: p.s || "" }; }
async function staffOk(env, ses) {
  if (ses.r !== "s") return true;
  if (!/^\d{6,15}$/.test(ses.sid || "")) return false;
  const r = await callMake(env.HOOK_LOOKUP, { a: "staff_check", k: env.SUBMIT_KEY || "", dl: ses.i, id: ses.sid });
  return !!(r && r.ok && r.valid === true);
}

async function limit(rl, k) {
  if (!rl) return true; // 횟수 제한 설정 전에는 통과(배포 직후 대비)
  const { success } = await rl.limit({ key: k });
  return success;
}

async function human(env, token, ip) {
  if (!env.TURNSTILE_SECRET) return false; // 설정이 비면 거절(안전 쪽 기본값)
  if (!token) return false;
  const r = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
    method: "POST",
    body: new URLSearchParams({ secret: env.TURNSTILE_SECRET, response: token, remoteip: ip }),
  });
  const d = await r.json().catch(() => ({}));
  return d.success === true;
}

async function callMake(hook, data) {
  if (!hook) return null;
  try {
    const r = await fetch(hook, { method: "POST", body: new URLSearchParams(data) });
    return await r.json();
  } catch { return null; }
}

async function relay(hook, form, cors) {
  if (!hook) return new Response(JSON.stringify({ ok: false, error: "웹훅 주소가 설정되지 않았어요." }), { status: 500, headers: { ...cors, "Content-Type": "application/json; charset=utf-8" } });
  const r = await fetch(hook, { method: "POST", body: form });
  const h = new Headers({ ...cors, "Content-Type": r.headers.get("Content-Type") || "application/json; charset=utf-8", "Cache-Control": "no-store" });
  return new Response(r.body, { status: r.status, headers: h });
}

// 서명(HMAC-SHA256)
const enc = new TextEncoder();
async function signKey(env) {
  const base = env.SESSION_SECRET || (env.TURNSTILE_SECRET ? "sanbada-session|" + env.TURNSTILE_SECRET : "");
  if (!base) return null;
  return crypto.subtle.importKey("raw", enc.encode(base), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
}
async function hmac(key, msg) { return b64uBytes(new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(msg)))); }
async function same(a, b) { if (a.length !== b.length) return false; let x = 0; for (let i = 0; i < a.length; i++) x |= a.charCodeAt(i) ^ b.charCodeAt(i); return x === 0; }
async function issue(key, data) { const body = b64u(JSON.stringify({ ...data, e: now() + SES_TTL })); return body + "." + (await hmac(key, "ses|" + body)); }
async function session(key, tok) {
  if (!tok) return null;
  const [body, sig] = String(tok).split(".");
  if (!body || !sig || !(await same(sig, await hmac(key, "ses|" + body)))) return null;
  try { const p = JSON.parse(ub64u(body)); return p && p.e > now() && /^\d{6,15}$/.test(p.i) ? p : null; } catch { return null; }
}
function b64uBytes(u8) { let s = ""; u8.forEach((b) => (s += String.fromCharCode(b))); return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); }
function b64u(str) { return b64uBytes(enc.encode(str)); }
function ub64u(s) { s = s.replace(/-/g, "+").replace(/_/g, "/"); while (s.length % 4) s += "="; const bin = atob(s); return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0))); }
