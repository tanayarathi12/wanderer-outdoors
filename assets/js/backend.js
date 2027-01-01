/* ============================================================
   The Wanderer Outdoors — static backend (Supabase)
   ------------------------------------------------------------
   This provides the static backend that works on ANY host
   (Cloudflare Pages, GitHub Pages, GoDaddy static, Netlify, etc.).
   It exposes a single global: window.Backend.

   Loaded as a plain <script> (no modules). It expects the
   Supabase UMD build (window.supabase) to already be on the
   page, and window.WO_CONFIG to be set by config.js.
   ============================================================ */
(function () {
  "use strict";

  var cfg = window.WO_CONFIG || {};
  var URL = cfg.url || "";
  var ANON = cfg.anon || "";
  var client = null;
  // Preview copies may read public content, but must never write to production.
  var previewOnly = typeof location !== "undefined" && location.hostname.endsWith(".pages.dev");
  function previewBlocked() { return {ok:false,error:"Preview only — live writes are disabled."}; }

  function configured() {
    return (
      /^https:\/\/.+\.supabase\.(co|in)$/.test(URL) &&
      ANON &&
      ANON.indexOf("YOUR-") === -1 &&
      ANON.length > 20
    );
  }

  function init() {
    if (client || !configured()) return client;
    if (!window.supabase || !window.supabase.createClient) {
      console.error(
        "[Backend] Supabase library not found. Add the CDN <script> before backend.js."
      );
      return null;
    }
    client = window.supabase.createClient(URL, ANON, {
      auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false }
    });
    return client;
  }

  /* -------------------- content (the whole site state) -------------------- */
  async function loadContent() {
    if (!configured()) return null;
    init();
    try {
      var r = await client
        .from("site_content")
        .select("data")
        .eq("id", "main")
        .maybeSingle();
      if (r.error) {
        console.warn("[Backend] loadContent:", r.error.message);
        return null;
      }
      if (!r.data) return {};
      return r.data.data && typeof r.data.data === "object" ? r.data.data : {};
    } catch (e) {
      return null;
    }
  }

  async function saveContent(state) {
    if (previewOnly) return previewBlocked();
    if (!configured()) return { ok: false, error: "not-configured" };
    init();
    if (!client) return { ok: false, error: "supabase-unavailable" };
    var r = await client
      .from("site_content")
      .upsert(
        { id: "main", data: state, updated_at: new Date().toISOString() },
        { onConflict: "id" }
      );
    if (r.error) {
      var msg = (r.error.message || "") + " " + (r.error.code || "");
      var auth = /permission|policy|42501|unauthorized|jwt/i.test(msg);
      return { ok: false, error: r.error.message, auth: auth };
    }
    return { ok: true };
  }

  /* -------------------- crypto helpers (no Math.random) -------------------- */
  // Cryptographically secure random hex string (browser crypto).
  function cryptoHex(bytes) {
    try {
      var arr = new Uint8Array(bytes);
      (window.crypto || window.msCrypto).getRandomValues(arr);
      var s = "";
      for (var i = 0; i < arr.length; i++) s += arr[i].toString(16).padStart(2, "0");
      return s;
    } catch (e) {
      // Extremely rare fallback (old browsers) — still large entropy.
      var out = "";
      for (var j = 0; j < bytes * 2; j++) out += Math.floor(Math.random() * 16).toString(16);
      return out;
    }
  }

  // Crypto-secure booking reference, e.g. WO-2026-9F3A1C...
  // 12 random bytes => 96 bits of entropy; collisions are computationally
  // infeasible (no Math.random for the reference itself).
  function generateRef() {
    var yr = new Date().getFullYear();
    return "WO-" + yr + "-" + cryptoHex(12).toUpperCase();
  }

  // Crypto-secure, unguessable receipt token (24 bytes => 192 bits).
  function generateToken() {
    return cryptoHex(24);
  }

  /* -------------------- bookings -------------------- */
  async function submitBooking(b) {
    if (previewOnly) return previewBlocked();
    if (!configured()) return { ok: false, error: "Supabase is not configured." };
    init();
    if (!client) return { ok: false, error: "Supabase client could not start." };

    var ref = b.ref || b.booking_id || generateRef();
    // Batch labels are display text, not SQL dates. Preserve the exact batch
    // separately; derive a start date only when the text supplies an explicit year.
    var rawDate = String(b.travel_date || b.trip_date || "");
    var travelDate = /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : null;
    if (!travelDate && b.batch) {
      var m = String(b.batch).match(/(?:^|[: ]+)(\d{1,2})(?:st|nd|rd|th)?(?:\s*[-–—]\s*\d{1,2})?\s+([A-Za-z]{3,9})\s+(\d{4})\b/i);
      var month = m && ["jan","feb","mar","apr","may","jun","jul","aug","sep","oct","nov","dec"].indexOf(m[2].slice(0,3).toLowerCase());
      if (m && month >= 0) {
        var day = Number(m[1]), year = Number(m[3]), d = new Date(Date.UTC(year,month,day));
        if (d.getUTCDate() === day && d.getUTCMonth() === month) travelDate = d.toISOString().slice(0,10);
      }
    }
    var safeMeta = function(v) { return String(v == null ? "" : v).replace(/\|/g, " / ").replace(/[\r\n]+/g, " ").trim(); };
    var meta = [];
    if (b.payment) meta.push("Payment: " + safeMeta(b.payment));
    if (b.amount != null && b.amount !== "") meta.push("Amount: " + safeMeta(b.amount));
    if (b.txn_ref) meta.push("Transaction reference: " + safeMeta(b.txn_ref));
    if (b.receipt_token && /^[a-f0-9]{48}$/i.test(b.receipt_token)) meta.push("ReceiptToken: " + b.receipt_token);
    if (b.batch) meta.push("Batch: " + safeMeta(b.batch));
    if (b.package_id) meta.push("PackageID: " + safeMeta(b.package_id));
    var notes = safeMeta(b.notes || b.special_req || "").replace(/ReceiptToken\s*:/gi,"Receipt token:");
    if (notes) meta.push("Notes: " + notes);
    var specialReq = meta.join(" | ");
    // Public submissions can never declare themselves confirmed or paid.
    var status = "new";
    // Exact columns/types from the connected public.bookings table.
    var row = {
      ref: String(ref),
      name: String(b.name || "").trim(),
      age: b.age == null || b.age === "" ? null : String(b.age),
      email: String(b.email || "").trim(),
      phone: String(b.phone || "").trim(),
      whatsapp: String(b.whatsapp || b.phone || "").trim(),
      trip_kind: String(b.trip_kind || b.type || "").trim(),
      trip_id: b.trip_id || null,
      trip_title: String(b.trip_title || b.package || "").trim(),
      travel_date: travelDate,
      people: b.people == null || b.people === "" ? "1" : String(b.people),
      special_req: specialReq || null,
      payment_status: String(b.payment_status || "").toLowerCase() === "verification required" ? "Verification Required" : "Pending",
      status: status,
      source: String(b.source || "web")
    };
    if (!row.name) return { ok: false, error: "Please enter the traveller name." };

    var result = await client.from("bookings").insert([row]);
    if (result.error) {
      if (result.error.code === "23505" && b.receipt_token) {
        var existing = await getBookingByToken(b.receipt_token);
        if (existing && existing.ref === ref) return {ok:true,ref:ref,token:b.receipt_token};
      }
      console.error("[Backend] submitBooking failed:", result.error.code || "unknown");
      return { ok: false, error: result.error.message };
    }
    return { ok: true, ref: ref, token: b.receipt_token || null };
  }

  // SECURE public receipt lookup: returns at most ONE booking row for a token.
  // Uses the get_booking_by_token() SECURITY DEFINER function so we never
  // expose the full bookings table to anonymous visitors.
  // If called by an authenticated editor, also allows resolving by ref.
  // Falls back gracefully if the migration (function/columns) hasn't been run.
  async function getBookingByToken(token) {
    if (!configured() || !token) return null;
    init();
    if (!client) return null;
    try {
      // Token lookup is scoped by the server RPC; never query the entire
      // bookings table for a visitor or build a raw PostgREST expression.
      if (/^[a-f0-9]{48}$/i.test(String(token))) {
        var r = await client.rpc("get_booking_by_token", { p_token: String(token) });
        if (!r.error && Array.isArray(r.data) && r.data.length === 1) return r.data[0];
        return null;
      }
      if (/^WO-[0-9]{4}-[A-Z0-9]+$/i.test(String(token)) && await isEditor()) {
        var direct = await client.from("bookings").select("*").eq("ref",token).limit(1).maybeSingle();
        if (!direct.error && direct.data) return direct.data;
      }
      return null;
    } catch (e) {
      return null;
    }
  }

  async function updateBooking(idOrRef, updates) {
    if (previewOnly) return previewBlocked();
    if (!configured()) return { ok: false, error: "Supabase is not configured." };
    init();
    if (!client) return { ok: false, error: "Supabase client could not start." };
    var matchFn = function(q) {
      if (typeof idOrRef === "string" && idOrRef.startsWith("WO")) return q.eq("ref", idOrRef);
      return q.eq("id", idOrRef);
    };
    var allowedStatuses = ["new", "contacted", "confirmed", "cancelled"];
    var patch = {};
    if (updates.status != null) {
      var normalizedStatus = String(updates.status).toLowerCase();
      if (normalizedStatus === "completed") normalizedStatus = "confirmed";
      if (allowedStatuses.indexOf(normalizedStatus) === -1) return { ok: false, error: "Invalid booking status." };
      patch.status = normalizedStatus;
    }
    if (updates.payment_status != null) patch.payment_status = String(updates.payment_status);

    // txn_ref/amount/receipt_token have no dedicated columns in this live schema.
    // Preserve them in special_req instead of sending nonexistent columns.
    var needsMetadata = updates.txn_ref != null || updates.amount != null || updates.receipt_token != null;
    if (needsMetadata) {
      var current = await matchFn(client.from("bookings").select("special_req")).limit(1).maybeSingle();
      if (current.error) return { ok: false, error: current.error.message };
      if (!current.data) return { ok: false, error: "Booking was not found." };
      var existing = String(current.data.special_req || "");
      var parts = existing.split(/\s*\|\s*/).filter(Boolean);
      function replaceMeta(label,value){
        if (value == null) return;
        parts = parts.filter(function(part){ return part.toLowerCase().indexOf(label.toLowerCase()+":") !== 0; });
        var clean = String(value).replace(/\|/g," / ").replace(/[\r\n]+/g," ").trim();
        if (clean) parts.push(label + ": " + clean);
      }
      replaceMeta("Transaction reference",updates.txn_ref);
      replaceMeta("Amount",updates.amount);
      replaceMeta("ReceiptToken",updates.receipt_token);
      patch.special_req = parts.join(" | ") || null;
    }
    if (!Object.keys(patch).length) return { ok: true };
    var result = await matchFn(client.from("bookings").update(patch).select("ref"));
    if (result.error) {
      console.error("[Backend] updateBooking failed:", result.error.code || "unknown");
      return { ok: false, error: result.error.message };
    }
    if (!result.data || result.data.length !== 1) return {ok:false,error:"No single booking was updated. Check authorization and reference."};
    return { ok: true };
  }

  async function loadBookings() {
    if (!configured()) return [];
    init();
    if (!client) return [];
    var r = await client
      .from("bookings")
      .select("*")
      .order("created_at", { ascending: false });
    if (r.error) {
      throw new Error("Bookings could not be loaded. Check connection and editor permissions.");
    }
    return r.data || [];
  }

  /* -------------------- enquiries -------------------- */
  async function submitEnquiry(enq) {
    if (previewOnly) return previewBlocked();
    if (!configured()) return { ok: false, error: "Supabase is not configured." };
    init();
    if (!client) return { ok: false, error: "Supabase client could not start." };
    enq = enq || {};
    var name = String(enq.name || "").trim();
    var email = String(enq.email || "").trim();
    var phone = String(enq.phone || "").trim();
    var message = String(enq.message || "").trim();
    var subject = String(enq.subject || "").trim();
    if (!name || !message || (!email && !phone)) {
      return { ok: false, error: "Please enter your name, message, and either an email or phone number." };
    }
    // Match the actual connected public.enquiries columns. There is no subject column.
    var row = {
      name: name,
      email: email || null,
      phone: phone || null,
      whatsapp: String(enq.whatsapp || phone || "").trim() || null,
      destination: String(enq.destination || "").trim() || null,
      travel_type: String(enq.travel_type || subject || "General enquiry").trim() || null,
      travel_date: String(enq.travel_date || "").trim() || null,
      people: enq.people == null || String(enq.people).trim() === "" ? null : String(enq.people).trim(),
      budget: String(enq.budget || "").trim() || null,
      requirements: String(enq.requirements || "").trim() || null,
      message: subject ? "Subject: " + subject + "\n\n" + message : message
    };
    var r = await client.from("enquiries").insert([row]);
    if (r.error) {
      console.error("[Backend] submitEnquiry failed:", r.error.message, r.error);
      return { ok: false, error: r.error.message };
    }
    return { ok: true };
  }

  async function loadEnquiries() {
    if (!configured()) return { ok: false, error: "Supabase is not configured.", data: [] };
    init();
    if (!client) return { ok: false, error: "Supabase client could not start.", data: [] };
    var r = await client.from("enquiries").select("*").order("created_at", { ascending: false });
    if (r.error) {
      console.error("[Backend] loadEnquiries failed:", r.error.message, r.error);
      return { ok: false, error: r.error.message, data: [] };
    }
    return { ok: true, data: r.data || [] };
  }

  /* -------------------- auth -------------------- */
  async function getSession() {
    if (!configured()) return null;
    init();
    if (!client) return null;
    var r = await client.auth.getSession();
    return r.data && r.data.session ? r.data.session : null;
  }

  function onAuth(cb) {
    if (!configured()) return function () {};
    init();
    var s = client.auth.onAuthStateChange(function (_e, sess) {
      cb(sess);
    });
    return s && s.data && s.data.subscription
      ? function () {
          s.data.subscription.unsubscribe();
        }
      : function () {};
  }

  async function signIn(email, password) {
    if (!configured()) return { ok: false, error: "not-configured" };
    init();
    if (!client) return { ok: false, error: "supabase-unavailable" };
    var r = await client.auth.signInWithPassword({ email: email, password: password });
    if (r.error) return { ok: false, error: r.error.message };
    return { ok: true, session: r.data.session };
  }

  async function signUp(email, password) {
    if (previewOnly) return previewBlocked();
    if (!configured()) return { ok: false, error: "not-configured" };
    init();
    if (!client) return { ok: false, error: "supabase-unavailable" };
    var r = await client.auth.signUp({ email: email, password: password });
    if (r.error) return { ok: false, error: r.error.message };
    return { ok: true, session: r.data.session, user: r.data.user };
  }

  async function signOut() {
    if (client) {
      try {
        await client.auth.signOut();
      } catch (e) {}
    }
  }

  // Safe helper to read site_settings row whether id is INTEGER (1) or TEXT ('main')
  async function getSiteSettingsRow() {
    init();
    if (!client) return null;
    try {
      var r = await client.from("site_settings").select("*").limit(1).maybeSingle();
      if (r && r.data) return r.data;
    } catch (e) {}
    return null;
  }

  async function isEditor() {
    var s = await getSession();
    if (!s || !s.user) return false;
    init();
    if (!client) return false;
    // Prefer server-defined authorization; fail closed on a negative decision.
    try {
      var admin = await client.rpc("is_admin");
      if (!admin.error && admin.data === true) return true;
      var can = await client.rpc("can_edit");
      if (!can.error && typeof can.data === "boolean") return can.data;
    } catch(e) {}
    // 1. Check profiles table if is_admin flag is set
    try {
      var a = await client.from("profiles").select("is_admin").eq("id", s.user.id).maybeSingle();
      if (a && a.data && a.data.is_admin) return true;
      var role = await client.from("profiles").select("role").eq("id", s.user.id).maybeSingle();
      if (role && role.data && role.data.role === "admin") return true;
    } catch (e) {}
    // 2. Check site_settings.editors list
    var email = (s.user.email || "").toLowerCase();
    if (!email) return false;
    try {
      var st = await getSiteSettingsRow();
      var list = (st && st.editors) || [];
      if (Array.isArray(list) && list.length > 0) {
        var match = list.map(String).map(function (x) { return x.toLowerCase(); }).indexOf(email) !== -1;
        if (match) return true;
      }
    } catch (e) {}
    // Authentication alone does not grant editor access.
    return false;
  }

  async function inviteEditor(email) {
    if (previewOnly) return previewBlocked();
    if (!configured()) return { ok: false, error: "not-configured" };
    init();
    var s = await getSession();
    if (!s) return { ok: false, error: "sign-in-required" };
    var a = await client.from("profiles").select("is_admin").eq("id", s.user.id).maybeSingle();
    if (!(a.data && a.data.is_admin)) return { ok: false, error: "admin-only" };
    var e = String(email || "").trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)) return { ok: false, error: "invalid-email" };
    var st = await getSiteSettingsRow();
    var list = (st && st.editors) || [];
    if (list.indexOf(e) === -1) list = list.concat([e]);
    var targetId = (st && st.id) != null ? st.id : 1;
    var r = await client.from("site_settings").update({ editors: list }).eq("id", targetId);
    if (r.error) return { ok: false, error: r.error.message };
    return { ok: true, email: e };
  }

  async function changePassword(newPass) {
    if (previewOnly) return previewBlocked();
    if (!configured()) return { ok: false, error: "not-configured" };
    init();
    var r = await client.auth.updateUser({ password: newPass });
    if (r.error) return { ok: false, error: r.error.message };
    return { ok: true };
  }

  /* -------------------- view lock -------------------- */
  async function getViewLock() {
    if (!configured()) return null;
    init();
    var st = await getSiteSettingsRow();
    return (st && st.view_passcode) || null;
  }

  async function setViewLock(code) {
    if (previewOnly) return previewBlocked();
    if (!configured()) return { ok: false };
    init();
    var c = (code || "").trim();
    var st = await getSiteSettingsRow();
    var targetId = (st && st.id) != null ? st.id : 1;
    var r = await client
      .from("site_settings")
      .update({ view_passcode: c ? c : null })
      .eq("id", targetId);
    if (r.error) return { ok: false, error: r.error.message };
    return { ok: true };
  }

  async function editorEmail() {
    var s = await getSession();
    return (s && s.user && s.user.email) || null;
  }

  /* -------------------- images (Supabase Storage) -------------------- */
  async function uploadImage(file, path) {
    if (previewOnly) return previewBlocked();
    if (!configured()) return { ok: false, error: "not-configured" };
    init();
    if (!client) return { ok: false, error: "supabase-unavailable" };
    if (!file) return { ok: false, error: "no-file" };
    var safe = (file.name || "image.png").replace(/[^a-zA-Z0-9._-]/g, "_");
    var p = path || "imgs/" + Date.now() + "_" + safe;
    var r = await client.storage
      .from("site-images")
      .upload(p, file, { upsert: true, cacheControl: "3600" });
    if (r.error) return { ok: false, error: r.error.message };
    var pub = client.storage.from("site-images").getPublicUrl(p);
    var url = pub && pub.data && pub.data.publicUrl ? pub.data.publicUrl : null;
    return { ok: true, url: url, path: p };
  }

  async function removeImage(path) {
    if (previewOnly) return previewBlocked();
    if (!configured() || !path) return { ok: false };
    init();
    var r = await client.storage.from("site-images").remove([path]);
    if (r.error) return { ok: false, error: r.error.message };
    return { ok: true };
  }

  window.Backend = {
    previewOnly: previewOnly,
    configured: configured,
    init: init,
    loadContent: loadContent,
    saveContent: saveContent,
    submitBooking: submitBooking,
    updateBooking: updateBooking,
    loadBookings: loadBookings,
    getBookingByToken: getBookingByToken,
    submitEnquiry: submitEnquiry,
    loadEnquiries: loadEnquiries,
    getSession: getSession,
    onAuth: onAuth,
    signIn: signIn,
    signUp: signUp,
    signOut: signOut,
    isEditor: isEditor,
    inviteEditor: inviteEditor,
    changePassword: changePassword,
    getViewLock: getViewLock,
    setViewLock: setViewLock,
    editorEmail: editorEmail,
    uploadImage: uploadImage,
    removeImage: removeImage
  };
})();
