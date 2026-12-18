/* The PPK member rides page: the upcoming group rides and their meet-up
 * points, with sign-up, cancel and the join point for signed-in members; a
 * signed-out visitor can sign up for a ride with no limit by typing a name.
 *
 * A classic script, loaded at the end of the body by site_rides.py, so every
 * element below already exists when it runs. Its only dependency is the
 * global `supabase` from the pinned supabase-js tag on the same page.
 * Config comes from #rides-root's data attributes, never from inline text.
 */
(function () {
  "use strict";

  // Exactly the columns 0006_rides.sql, 0016, 0018 and 0026 grant. select("*") is refused,
  // because created_by is not readable.
  var RIDE_SELECT =
    "id, title, meeting_point, meeting_map_link, meet_at, depart_at, " +
    "route_link, distance_m, climbing_m, regroup_policy, pace_note, " +
    "capacity, signup_deadline, status, signup_type, required_fields, " +
    "difficulty, speed_low_kmh, speed_high_kmh" +
    ", kayuh_event, kayuh_session, kayuh_wave";

  // The details a type 3 ride may ask for (0016), as a rider reads them.
  var DETAIL_TEXT = { bike_type: "bike type", gender: "gender" };

  // An organizer's own session can read drafts as well, so the list names the
  // three statuses a rider may see: a draft must never show here.
  var VISIBLE_STATUSES = ["published", "postponed", "cancelled"];

  var rootEl = document.getElementById("rides-root");
  var sessionEl = document.getElementById("rides-session");
  var organizeEl = document.getElementById("rides-organize");
  var loadingEl = document.getElementById("rides-loading");
  var listEl = document.getElementById("rides-list");
  var emptyEl = document.getElementById("rides-empty");
  var errorEl = document.getElementById("rides-error");
  var announceEl = document.getElementById("rides-announce");

  // Said only on a phone set to a zone other than Malaysia's (UTC+8), where
  // the times could look wrong (RP-1218-1).
  var tzNoteEl = document.getElementById("rides-tz");
  if (tzNoteEl && new Date().getTimezoneOffset() !== -480) tzNoteEl.hidden = false;

  var client = supabase.createClient(rootEl.dataset.supabaseUrl, rootEl.dataset.supabaseKey);

  var currentUser = null; // the signed-in member, or null
  var loadedUserId;       // whose session the list holds; undefined until the first report
  var listVersion = 0;    // bumped on every rides reload, drops stale replies
  var sharedRideShown = false; // the ?ride= card is found on the first list build only
  var sharedRideItem = null;    // that card, until the list around it stops growing
  var placesPending = 0;        // places reads still out for the current list
  var heldWaves = {};           // Kayuh event -> the wave ride this member holds a place on

  // A ride's messages go in its own card, beside the button that was pressed:
  // a line under the whole list is off-screen on a phone (#93). There is one
  // note at a time, as before, kept by ride id so that the reload after a
  // save shows it again in the rebuilt card.
  var cardNote = null; // { rideId, parts, isError, scroll }
  var noteEls = {};    // ride id -> its card's note line, for the current list
  var notedItem = null; // the rebuilt card to scroll back to, once the list settles

  function clearChildren(el) {
    while (el.firstChild) el.removeChild(el.firstChild);
  }

  // Nodes are built from data with textContent and properties, never markup.
  function textBlock(tag, text, className) {
    var el = document.createElement(tag);
    el.textContent = text;
    if (className) el.className = className;
    return el;
  }

  function actionButton(label, onClick) {
    var button = document.createElement("button");
    button.type = "button";
    button.className = "btn";
    button.textContent = label;
    button.addEventListener("click", onClick);
    return button;
  }

  function clearError() {
    errorEl.textContent = "";
    errorEl.hidden = true;
  }

  // One paragraph for whatever went wrong. A refusal from join_ride() or
  // cancel_ride_signup() is shown as the server's own message: it names the
  // rule that was hit, which this page cannot word better.
  function showError(message) {
    errorEl.textContent = message;
    errorEl.hidden = false;
  }

  function renderNote(el, note) {
    clearChildren(el);
    el.hidden = !note;
    el.className = note && note.isError ? "ride-note account-error" : "ride-note";
    if (!note) return;
    note.parts.forEach(function (part) {
      el.appendChild(typeof part === "string" ? document.createTextNode(part) : part);
    });
  }

  // parts are strings and, at most, a link built for this note. The card's
  // line is for the eye. A screen reader hears the note from one status line
  // outside the list, which stays on the page: a rebuilt card's line is
  // already filled when it appears, and is not read out.
  function showCardNote(ride, parts, isError) {
    cardNote = { rideId: ride.id, parts: parts, isError: !!isError, scroll: false };
    Object.keys(noteEls).forEach(function (id) {
      renderNote(noteEls[id], id === ride.id ? cardNote : null);
    });
    announceEl.textContent = parts.map(function (part) {
      return typeof part === "string" ? part : part.textContent;
    }).join("");
  }

  // For a save that reloads the list. Rebuilding the list loses the member's
  // place on the page, so the rebuilt card is scrolled back into view.
  function noteAfterReload(ride, text) {
    showCardNote(ride, [text], false);
    cardNote.scroll = true;
  }

  function clearCardNote() {
    cardNote = null;
    Object.keys(noteEls).forEach(function (id) { renderNote(noteEls[id], null); });
  }

  function accountLink() {
    var link = document.createElement("a");
    link.href = returnToHref();
    link.textContent = "go to your account page";
    return link;
  }

  // join_ride() refuses an incomplete safety set with this hint (#97).
  function showSafetyNeeded(ride) {
    showCardNote(ride, ["Complete your safety details first: ", accountLink(), "."], true);
  }

  // join_ride() refuses a type 3 ride whose details the member hasn't
  // filled (0016). Its message names them: "Add your bike type on your
  // account page first".
  function showDetailsNeeded(ride, message) {
    showCardNote(ride, [refusalText(message).replace(/\.$/, "") + ": ", accountLink(), "."], true);
  }

  // A button says it is saving while its call runs (#93), and gets its own
  // label back after.
  function busy(button) {
    var label = button.textContent;
    button.disabled = true;
    button.textContent = "Saving...";
    return function () {
      button.disabled = false;
      button.textContent = label;
    };
  }

  // The server words a refusal as "join_ride: this ride is full"; the member
  // needs the reason, not the function's name.
  function refusalText(message) {
    var reason = String(message || "something went wrong").replace(/^[a-z_]+: /, "");
    reason = reason.charAt(0).toUpperCase() + reason.slice(1);
    return /[.!?]$/.test(reason) ? reason : reason + ".";
  }

  // A full stop, unless the text already ends a sentence: a ride's title
  // often ends with "!".
  function sentence(text) {
    return /[.!?]$/.test(text) ? text : text + ".";
  }

  // --------------------------------------------------------------- session

  // Where to come back to after signing in: this page, query string and all.
  function returnToHref() {
    return "account.html?returnTo=" + encodeURIComponent(location.pathname + location.search);
  }

  function showSessionLine(user) {
    clearChildren(sessionEl);
    if (user) {
      sessionEl.textContent = "You're signed in as " + (user.email || "");
      return;
    }
    // A ride that takes typed names (0014) says so on its own card, so this
    // line is true whether or not any ride on the page does.
    sessionEl.appendChild(document.createTextNode(
      "Sign in on your account page to sign up as a member: "));
    var link = document.createElement("a");
    link.id = "rides-signin-link";
    link.href = returnToHref();
    link.textContent = "sign in";
    sessionEl.appendChild(link);
  }

  // The link is a convenience for the ride organizer: organize.html and the
  // organizer functions check the grant again on the server (#75).
  function showOrganizeLink(user) {
    organizeEl.hidden = true;
    if (!user) return;
    client.rpc("has_club_role", { required_role: "event_organizer" }).then(function (res) {
      // A reply for a member who has since signed out is dropped.
      if (!currentUser || currentUser.id !== user.id) return;
      organizeEl.hidden = res.data !== true;
    });
  }

  // A signed-in member must complete their safety details before joining a
  // ride (#97), so they go to the account page first and come back here.
  // Only a clear "false" sends them: an error leaves the page as it is, and
  // join_ride() still refuses on the server.
  function checkSafetySet(user) {
    if (!user) return;
    client.rpc("safety_set_complete").then(function (res) {
      if (!currentUser || currentUser.id !== user.id) return;
      if (!res.error && res.data === false) window.location.assign(returnToHref());
    });
  }

  function applySession(session) {
    var user = session ? session.user : null;
    currentUser = user;
    showSessionLine(user);
    showOrganizeLink(user);
    checkSafetySet(user);
    // getSession() and INITIAL_SESSION report the same session, so only a
    // change of member re-reads the rides.
    var userId = user ? user.id : null;
    if (userId === loadedUserId) return;
    loadedUserId = userId;
    // A note for the member who just left is not this visitor's.
    cardNote = null;
    announceEl.textContent = "";
    loadRides();
  }

  // ---------------------------------------------------------- ride details

  function formatTime(value) {
    var date = new Date(value);
    if (Number.isNaN(date.getTime())) {
      // An unreadable timestamp still says something rather than nothing.
      return value === null || value === undefined ? "" : String(value);
    }
    return date.toLocaleString("en-GB", { timeZone: "Asia/Kuala_Lumpur", dateStyle: "medium", timeStyle: "short" });
  }

  // "Sat 10 Oct": the weekday tells a rider at a glance which Saturday they
  // are registered for.
  function dayText(value) {
    var date = new Date(value);
    if (Number.isNaN(date.getTime())) return formatTime(value);
    return date.toLocaleDateString("en-GB", { timeZone: "Asia/Kuala_Lumpur", weekday: "short", day: "numeric", month: "short" });
  }

  // "Sat 10 Oct, 06:30".
  function whenText(value) {
    var date = new Date(value);
    if (Number.isNaN(date.getTime())) return formatTime(value);
    return dayText(value) + ", " + date.toLocaleTimeString("en-GB", { timeZone: "Asia/Kuala_Lumpur", hour: "2-digit", minute: "2-digit" });
  }

  function isBefore(value) {
    var date = new Date(value);
    return !Number.isNaN(date.getTime()) && Date.now() < date.getTime();
  }

  function distanceLine(ride) {
    if (ride.distance_m === null || ride.distance_m === undefined) return null;
    return textBlock("div", "Distance: " + (ride.distance_m / 1000).toFixed(1) + " km");
  }

  function climbingLine(ride) {
    if (ride.climbing_m === null || ride.climbing_m === undefined) return null;
    return textBlock("div", "Climbing: " + ride.climbing_m + " m");
  }

  // Difficulty 1 to 4 (#140), in Hubert's labels (Ascent D206, 9 Oct).
  var DIFFICULTY_LABELS = { 1: "Easy", 2: "Moderate", 3: "Hard", 4: "Very hard" };

  // "Difficulty: ★★ Moderate", or null for a ride with no level set.
  function difficultyText(level) {
    var label = DIFFICULTY_LABELS[level];
    if (!label) return null;
    return "Difficulty: " + "\u2605\u2605\u2605\u2605".slice(0, level) + " " + label;
  }

  // "Average speed: 25–28 km/h", or one number when both ends match.
  function speedText(ride) {
    if (ride.speed_low_kmh === null || ride.speed_low_kmh === undefined ||
        ride.speed_high_kmh === null || ride.speed_high_kmh === undefined) return null;
    var range = ride.speed_low_kmh === ride.speed_high_kmh
      ? String(ride.speed_low_kmh) : ride.speed_low_kmh + "\u2013" + ride.speed_high_kmh;
    return "Average speed: " + range + " km/h";
  }

  // The riding time from the distance at the lower speed (#140), so a new
  // rider plans for the longer time. Rounded to the half hour, never under
  // half an hour. Stops are not counted. An end point with a time is the
  // organizer's own finish, which wins (Hubert, D206), so then there is none.
  // Points that didn't load (null) may hide that finish, so then there is
  // none either (REV-016).
  function rideTimeText(ride, points) {
    if (points === null) return null;
    var end = endPoint(points);
    if (end && end.start_at) return null;
    if (!ride.distance_m || !ride.speed_low_kmh) return null;
    var halves = Math.max(1, Math.round(ride.distance_m / 1000 / ride.speed_low_kmh * 2));
    var hours = Math.floor(halves / 2);
    var time = (hours ? hours + " h" : "") + (hours && halves % 2 ? " " : "") + (halves % 2 ? "30 min" : "");
    return "Ride time: about " + time + " riding, not counting stops";
  }

  function lineOf(text) {
    return text ? textBlock("div", text) : null;
  }

  // The regroup policies the organizer picks from (#136), with the meaning a
  // rider reads. Hubert approved the wording on 9 Oct (Ascent D206). Older
  // rides keep their free text, so a saved value is matched by regroupKey()
  // and shown as it is when it matches none.
  var REGROUP_POLICIES = [
    { label: "No drop",
      meaning: "No one is left behind. The group waits for the last rider, and the sweep stays with anyone who falls back." },
    { label: "Regroup at set points",
      meaning: "The group may split on the road and waits at named points." },
    { label: "Self-supported",
      meaning: "No regroup. Riders ride at their own pace and are responsible for themselves." }
  ];

  // A saved policy matches whatever its case, spaces or hyphens: "no-drop"
  // is "No drop". organize.js's form has the same function, and a test keeps
  // the two the same, so the form and the card always agree (REV-012).
  function regroupKey(value) {
    return value.toLowerCase().replace(/[\s-]+/g, " ").trim();
  }

  function regroupPolicy(value) {
    if (typeof value !== "string") return null;
    var key = regroupKey(value);
    for (var i = 0; i < REGROUP_POLICIES.length; i += 1) {
      if (regroupKey(REGROUP_POLICIES[i].label) === key) return REGROUP_POLICIES[i];
    }
    return null;
  }

  // "Regroup: No drop. <meaning>", or the saved text as it is.
  function regroupText(value) {
    if (typeof value !== "string" || value.trim() === "") return null;
    var policy = regroupPolicy(value);
    return "Regroup: " + (policy ? policy.label + ". " + policy.meaning : value.trim());
  }

  function regroupLine(ride) {
    var text = regroupText(ride.regroup_policy);
    return text ? textBlock("div", text) : null;
  }

  // The same notes on every ride (#139), in the words Hubert approved on
  // 9 Oct (Ascent D206). Note 7 follows the regroup policy; with no known
  // policy it keeps only the part that holds on every ride.
  var RIDE_NOTES = [
    "Bring a spare tube, a pump or CO2, tyre levers and a multi-tool. Others will help, but bring your own.",
    "Bring enough to drink. Check the route for refill stops, and carry at least two bottles if there are none.",
    "Wear sunscreen and sunglasses. Rides often finish in full sun.",
    "We ride on open roads. Stop at red lights and junctions. Don't try to beat an amber light.",
    "This is a group ride, not a race. Stay with the group and don't break away.",
    "Leaving early? Message the captain, and the sweep if there is one."
  ];
  var TROUBLE_NOTE = "Puncture, fall or other trouble: call it out and raise a hand.";
  var TROUBLE_BY_POLICY = {
    "No drop": " On a no-drop ride, the group waits for you.",
    "Self-supported": " On a self-supported ride, you deal with it, with help from whoever is near."
  };

  function rideNotes(value) {
    var policy = regroupPolicy(value);
    var extra = policy ? TROUBLE_BY_POLICY[policy.label] || "" : "";
    return RIDE_NOTES.concat([TROUBLE_NOTE + extra]);
  }

  // A closed block under each card, so the list stays short on a phone.
  function rideNotesBlock(ride) {
    var block = document.createElement("details");
    block.className = "ride-notes";
    block.id = "ride-notes-" + ride.id;
    block.appendChild(textBlock("summary", "Ride notes"));
    var list = document.createElement("ol");
    rideNotes(ride.regroup_policy).forEach(function (note) {
      list.appendChild(textBlock("li", note));
    });
    block.appendChild(list);
    return block;
  }

  // A "Label: value" line, or null when the ride has nothing to say there.
  function textLine(label, value) {
    if (value === null || value === undefined || String(value).trim() === "") return null;
    return textBlock("div", label + ": " + value);
  }

  // A link only for a URL the browser reads as http(s): a stored javascript:
  // or data: URL would otherwise become a live link.
  function externalLink(url, label) {
    if (typeof url !== "string" || url === "") return null;
    var protocol;
    try {
      protocol = new URL(url).protocol;
    } catch (error) {
      return null;
    }
    if (protocol !== "http:" && protocol !== "https:") return null;
    var link = document.createElement("a");
    link.href = url;
    link.textContent = label;
    link.rel = "noopener noreferrer";
    link.target = "_blank";
    return link;
  }

  // The kinds of point on a route (0019, #137). Rows saved before then
  // have no other kind than start.
  var POINT_LABELS = { regroup: "Regroup point", refuel: "Refuel stop", end: "Ends" };
  var END_NOTE = "Riders go their own ways here.";

  function isStart(point) {
    return !point.kind || point.kind === "start";
  }

  function endPoint(points) {
    return (points || []).filter(function (point) { return point.kind === "end"; })[0] || null;
  }

  // "Or start: <time> at <place>", "Refuel stop: <time> at <place>", or for
  // the end "Ends: <time> at <place>. Riders go their own ways here." The
  // end's time is optional (Hubert, D206): without it, "Ends at <place>."
  function pointText(point) {
    if (isStart(point)) return "Or start: " + formatTime(point.start_at) + " at " + point.place;
    var label = POINT_LABELS[point.kind] || point.kind;
    var text = point.start_at
      ? label + ": " + formatTime(point.start_at) + " at " + point.place
      : label + " at " + point.place;
    return point.kind === "end" ? text + ". " + END_NOTE : text;
  }

  // One line per point: the ride's own point (1) first, then each extra
  // point in route (position) order, with its own Map link. The lines are
  // siblings, so they come back as an array for the caller to append.
  function meetLine(ride, points) {
    var lines = [];
    var line = textBlock("div",
      "Meet: " + formatTime(ride.meet_at) + " at " + (ride.meeting_point || ""));
    var mapLink = externalLink(ride.meeting_map_link, "Map");
    if (mapLink) {
      line.appendChild(document.createTextNode(" "));
      line.appendChild(mapLink);
    }
    lines.push(line);
    (points || []).forEach(function (point) {
      var also = textBlock("div", pointText(point));
      var pointMap = externalLink(point.map_link, "Map");
      if (pointMap) {
        also.appendChild(document.createTextNode(" "));
        also.appendChild(pointMap);
      }
      lines.push(also);
    });
    return lines;
  }

  // The departure is worth its own line only when it differs from the
  // meet-up time; the same time twice tells the rider nothing.
  function departsLine(ride) {
    if (new Date(ride.depart_at).getTime() === new Date(ride.meet_at).getTime()) {
      return null;
    }
    return textBlock("div", "Departs: " + formatTime(ride.depart_at));
  }

  // A ride stays listed for an hour after its last start leaves, so riders
  // joining at a later start (Q1) can still open it and see who's riding
  // (RP-1203-1, #346). The list asks for rides up to 6 hours old; the hour
  // after the last start decides which of them stay.
  var LOOKBACK_MS = 6 * 60 * 60 * 1000;
  var SHOWN_AFTER_MS = 60 * 60 * 1000;

  // points is null when they didn't load: then only depart_at counts.
  function lastStartTime(ride, points) {
    var last = new Date(ride.depart_at).getTime();
    (points || []).filter(isStart).forEach(function (point) {
      var at = new Date(point.start_at).getTime();
      if (!Number.isNaN(at) && (Number.isNaN(last) || at > last)) last = at;
    });
    return last;
  }

  function stillListed(ride, points, now) {
    var last = lastStartTime(ride, points);
    return Number.isNaN(last) || now < last + SHOWN_AFTER_MS;
  }

  // A published ride whose first start has left. Sign-up, cancel and
  // Change start are already closed by then (actionLine).
  function underWayLine(ride) {
    if (ride.status !== "published" || isBefore(ride.depart_at)) return null;
    var date = new Date(ride.depart_at);
    if (Number.isNaN(date.getTime())) return null;
    return textBlock("div", "Under way: left at " +
      date.toLocaleTimeString("en-GB", { timeZone: "Asia/Kuala_Lumpur", hour: "2-digit", minute: "2-digit" }), "note");
  }

  function routeLine(ride) {
    var routeLink = externalLink(ride.route_link, "Route");
    if (!routeLink) return null;
    var line = document.createElement("div");
    line.appendChild(routeLink);
    return line;
  }

  // A ride with no limit (#96) shows how many riders are joining instead of
  // places left.
  function placesLine(ride, taken) {
    if (ride.capacity === null) return textBlock("div", "Riders joining: " + taken);
    // An organizer can lower the capacity below the places already taken, so
    // the difference is never shown as a negative number.
    var left = Math.max(0, ride.capacity - taken);
    return textBlock("div", "Places left: " + left + " of " + ride.capacity);
  }

  // Hubert, 2026-09-30 (#93): most rides have no limit, and riders who
  // haven't signed up are still welcome at the start.
  // A ride for members only (0016) needs the sign-up, so it is optional only
  // on a type 1 ride.
  function optionalLine(ride) {
    if (ride.capacity !== null || ride.signup_type !== "name") return null;
    return textBlock("div", "Sign-up is optional. You can still join us at the meeting point.", "note");
  }

  // Who can sign up, on a ride that isn't open to typed names (0016).
  function typeLine(ride) {
    if (ride.signup_type === "account") return textBlock("div", "PPK members only.", "note");
    if (ride.signup_type !== "fields") return null;
    var details = (ride.required_fields || []).map(function (column) {
      return DETAIL_TEXT[column] || column;
    }).join(" and ");
    return textBlock("div", "PPK members only, with your " + details + " on your account page.", "note");
  }

  // -------------------------------------------------------------- sharing

  // What the WhatsApp message carries: the ride's own words, where it ends
  // and the finish time if set (#137), its difficulty and average speed
  // (#140), the regroup policy with its meaning, and a link to the card,
  // where the ride notes are (#136, #139). Where sign-up is optional, the
  // message says so (#93).
  function shareText(ride, url, points) {
    var optional = ride.capacity === null && ride.signup_type === "name";
    var end = endPoint(points);
    var lines = [end ? pointText(end) : null, difficultyText(ride.difficulty), speedText(ride),
      regroupText(ride.regroup_policy)].filter(function (line) { return line; });
    return ride.title + "\n" + formatTime(ride.meet_at) + " at " +
      (ride.meeting_point || "") + "\n" + lines.map(function (line) { return line + "\n"; }).join("") +
      "Ride notes are on the ride page.\n" + (optional ? "RSVP (optional): " : "Sign up: ") + url;
  }

  // Only a published or postponed ride is worth sharing: a cancelled ride is
  // a message nobody should send. The ride's card on this page is the link at
  // first; the per-ride share page (r/<ride id>.html) is written only when
  // the site is published, so a HEAD asks whether it exists and, if so, it
  // becomes the link. A failed HEAD leaves the fallback in place.
  function shareLink(ride, points) {
    var link = document.createElement("a");
    link.className = "btn share-btn";
    link.textContent = "Share on WhatsApp";
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    var url = new URL("rides.html?ride=" + encodeURIComponent(ride.id),
      window.location.href).href;
    link.href = "https://wa.me/?text=" + encodeURIComponent(shareText(ride, url, points));
    var sharePage = new URL("r/" + ride.id.toLowerCase() + ".html",
      window.location.href).href;
    fetch(sharePage, { method: "HEAD", cache: "no-store" }).then(function (res) {
      if (!res.ok) return;
      link.href = "https://wa.me/?text=" + encodeURIComponent(shareText(ride, sharePage, points));
    }).catch(function () {
      // Offline, or the page was never written: keep the card link.
    });
    return link;
  }

  function canShare(ride) {
    return ride.status === "published" || ride.status === "postponed";
  }

  // The share link's own line, or null for a ride that cannot be shared.
  function shareLine(ride, points) {
    if (!canShare(ride)) return null;
    var line = document.createElement("div");
    line.className = "ride-share";
    line.appendChild(shareLink(ride, points));
    return line;
  }

  // -------------------------------------------------------------- actions

  // A member whose earlier sign-up was cancelled is signing up again: the row
  // is still there, and join_ride() sends a rejoin to the back of the queue.
  function joinButton(ride, signupStatus) {
    var label = signupStatus === "cancelled" ? "Sign up again" : "Sign up";
    var button = actionButton(label, function () { joinRide(ride, button); });
    return button;
  }

  function joinRide(ride, button) {
    clearError();
    clearCardNote();
    var done = busy(button);
    var caller = loadedUserId;
    client.rpc("join_ride", { ride_id: ride.id }).then(function (res) {
      done();
      // A reply for a member who has since signed out is dropped.
      if (loadedUserId !== caller) return;
      if (res.error) {
        if (res.error.hint === "safety_set_incomplete") {
          showSafetyNeeded(ride);
          return;
        }
        if (String(res.error.hint || "").indexOf("fields_missing:") === 0) {
          showDetailsNeeded(ride, res.error.message);
          return;
        }
        showCardNote(ride, [refusalText(res.error.message)], true);
        return;
      }
      // 'confirmed', or 'already_confirmed' for a member who was in already.
      // The rebuilt card's own line then gives the day, time and start.
      noteAfterReload(ride, res.data === "already_confirmed"
        ? sentence("You were already registered for " + ride.title)
        : sentence("Saved: you're registered for " + ride.title));
      loadRides();
    });
  }

  function cancelButton(ride) {
    var button = actionButton("Cancel my place", function () { cancelSignup(ride, button); });
    return button;
  }

  function cancelSignup(ride, button) {
    if (!window.confirm("Cancel your place on this ride?")) return;
    clearError();
    clearCardNote();
    var done = busy(button);
    var caller = loadedUserId;
    client.rpc("cancel_ride_signup", { ride_id: ride.id }).then(function (res) {
      done();
      if (loadedUserId !== caller) return;
      if (res.error) {
        showCardNote(ride, [refusalText(res.error.message)], true);
        return;
      }
      // 'cancelled', or 'not_signed_up' when there was no confirmed place.
      noteAfterReload(ride, res.data === "not_signed_up"
        ? "You weren't signed up."
        : "Your place is cancelled.");
      loadRides();
    });
  }

  // A signed-out visitor types a name on a ride with no limit (0014, #108).
  // join_ride_by_name() checks the name and the ride again, so its refusal
  // is shown as it comes.
  function nameForm(ride) {
    var form = document.createElement("form");
    form.className = "name-form";
    form.noValidate = true;
    var label = document.createElement("label");
    label.htmlFor = "name-" + ride.id;
    label.textContent = "Sign up with your name";
    var input = document.createElement("input");
    input.type = "text";
    input.id = "name-" + ride.id;
    input.maxLength = 60;
    input.autocomplete = "name";
    var button = document.createElement("button");
    button.type = "submit";
    button.className = "btn";
    button.textContent = "Sign up";
    var note = textBlock("div",
      "Your name is shown on this page to anyone who opens it, and deleted " +
      "the day after the ride. Don't add a phone number or email. To take " +
      "it off, ask the organizer.", "note");
    // Hubert's account campaign wording (FEAT-050 G1, D491).
    var account = document.createElement("div");
    account.appendChild(document.createTextNode("First time with PPK? Type your name. Riding regularly? "));
    var signInLink = document.createElement("a");
    signInLink.href = returnToHref();
    signInLink.textContent = "Sign in";
    account.appendChild(signInLink);
    account.appendChild(document.createTextNode("."));
    var wrongName = textBlock("div", "Typed the wrong name? Tell the ride lead.", "note");
    form.appendChild(label);
    form.appendChild(input);
    form.appendChild(button);
    form.appendChild(note);
    form.appendChild(account);
    form.appendChild(wrongName);
    form.addEventListener("submit", function (event) {
      event.preventDefault();
      clearError();
      clearCardNote();
      var done = busy(button);
      var caller = loadedUserId;
      client.rpc("join_ride_by_name", { ride_id: ride.id, rider_name: input.value })
        .then(function (res) {
          done();
          if (loadedUserId !== caller) return;
          if (res.error) {
            showCardNote(ride, [refusalText(res.error.message)], true);
            return;
          }
          noteAfterReload(ride, res.data === "already_on_list"
            ? sentence("That name is already on the list for " + ride.title)
            : "You're on the list: " + ride.title + ", " + whenText(ride.meet_at) + ".");
          loadRides();
        });
    });
    return form;
  }

  // A Kayuh FTP-test wave (0026, #382): the member gives the answers Kayuh's
  // roster needs as they sign up, and can change them until the deadline.
  // join_kayuh_wave() checks every answer, keeps one wave per event and joins
  // through join_ride(), so its refusals are shown as they come. Weight and
  // date of birth are never asked here.
  var SHARE_CHOICES = [
    ["tv_and_post", "Show on the TV and post it"],
    ["tv_only", "Show on the TV only"],
    ["no", "Don't show it"]
  ];

  function waveField(ride, key, labelText, help, attrs) {
    var wrap = document.createElement("div");
    wrap.className = "wave-field";
    var label = document.createElement("label");
    label.htmlFor = "wave-" + key + "-" + ride.id;
    label.textContent = labelText;
    var input = document.createElement("input");
    input.type = "text";
    input.id = label.htmlFor;
    Object.keys(attrs || {}).forEach(function (name) { input[name] = attrs[name]; });
    wrap.appendChild(label);
    wrap.appendChild(input);
    if (help) wrap.appendChild(textBlock("div", help, "note"));
    return { wrap: wrap, input: input };
  }

  function waveForm(ride, signedUp) {
    var form = document.createElement("form");
    form.className = "wave-form";
    form.noValidate = true;
    var nick = waveField(ride, "nick", "Name on the TV (optional)",
      "Shown instead of your first name. If you give a nickname, your watts and FTP show on the TV under it. " +
      "2 to 30 characters, no phone number or email.", { maxLength: 30 });
    var share = document.createElement("fieldset");
    share.appendChild(textBlock("legend", "Your result"));
    var shareInputs = SHARE_CHOICES.map(function (choice) {
      var label = document.createElement("label");
      var radio = document.createElement("input");
      radio.type = "radio";
      radio.name = "wave-share-" + ride.id;
      radio.value = choice[0];
      radio.checked = choice[0] === "no";
      label.appendChild(radio);
      label.appendChild(document.createTextNode(" " + choice[1]));
      share.appendChild(label);
      return radio;
    });
    var ftp = waveField(ride, "ftp", "Your February FTP in watts (optional)", null,
      { inputMode: "numeric", maxLength: 4 });
    var gears = waveField(ride, "gears", "Gears (optional)", null, { maxLength: 40 });
    var axle = waveField(ride, "axle", "Rear axle (optional)", null, { maxLength: 40 });
    var partner = waveField(ride, "partner", "Already booked with the venue? Booking name or reference (optional)",
      "So you're counted once.", { maxLength: 40 });
    var button = document.createElement("button");
    button.type = "submit";
    button.className = "btn";
    button.textContent = signedUp ? "Save my answers" : "Book my place";
    [nick.wrap, share, ftp.wrap, gears.wrap, axle.wrap, partner.wrap].forEach(function (part) {
      form.appendChild(part);
    });
    form.appendChild(textBlock("div",
      "These answers go to the test laptop for your wave. We never ask your weight or date of birth here. " +
      "No payment is taken on this site.", "note"));
    form.appendChild(button);

    if (signedUp) {
      var caller = loadedUserId;
      client.rpc("my_kayuh_entry", { p_ride_id: ride.id }).then(function (res) {
        if (loadedUserId !== caller || res.error || !res.data || !res.data.length) return;
        var entry = res.data[0];
        nick.input.value = entry.placeholder_name || "";
        shareInputs.forEach(function (radio) { radio.checked = radio.value === entry.share_results; });
        ftp.input.value = entry.feb_ftp_w === null ? "" : String(entry.feb_ftp_w);
        gears.input.value = entry.gears || "";
        axle.input.value = entry.axle || "";
        partner.input.value = entry.partner_ref || "";
      });
    }

    form.addEventListener("submit", function (event) {
      event.preventDefault();
      clearError();
      clearCardNote();
      var watts = ftp.input.value.trim();
      if (watts && !/^\d{2,4}$/.test(watts)) {
        showCardNote(ride, ["An FTP is a whole number of watts, such as 215."], true);
        return;
      }
      var chosen = "no";
      shareInputs.forEach(function (radio) { if (radio.checked) chosen = radio.value; });
      var done = busy(button);
      var caller = loadedUserId;
      client.rpc("join_kayuh_wave", {
        p_ride_id: ride.id,
        p_placeholder_name: nick.input.value,
        p_share_results: chosen,
        p_feb_ftp_w: watts ? Number(watts) : null,
        p_gears: gears.input.value,
        p_axle: axle.input.value,
        p_partner_ref: partner.input.value
      }).then(function (res) {
        done();
        if (loadedUserId !== caller) return;
        if (res.error) {
          if (res.error.hint === "safety_set_incomplete") {
            showSafetyNeeded(ride);
            return;
          }
          showCardNote(ride, [refusalText(res.error.message)], true);
          return;
        }
        noteAfterReload(ride, res.data === "already_confirmed"
          ? sentence("Saved: your answers for " + ride.title)
          : sentence("Saved: you're registered for " + ride.title));
        loadRides();
      });
    });
    return form;
  }

  // A member holds one place per Kayuh event (0026). On the event's other
  // waves they can move it: move_kayuh_wave() takes the new place before it
  // gives up the old one, so a full wave leaves them where they were.
  function moveButton(held, ride) {
    var button = actionButton("Move my place to this wave", function () {
      clearError();
      clearCardNote();
      var done = busy(button);
      var caller = loadedUserId;
      client.rpc("move_kayuh_wave", { p_from_ride_id: held.id, p_to_ride_id: ride.id }).then(function (res) {
        done();
        if (loadedUserId !== caller) return;
        if (res.error) {
          showCardNote(ride, [refusalText(res.error.message)], true);
          return;
        }
        noteAfterReload(ride, sentence("Moved: your place is now in " + ride.title));
        loadRides();
      });
    });
    return button;
  }

  // A signed-up member's answers sit behind one line until they open them.
  function waveAnswers(ride) {
    var box = document.createElement("details");
    box.appendChild(textBlock("summary", "Change my answers for the test"));
    var opened = false;
    box.addEventListener("toggle", function () {
      if (box.open && !opened) {
        opened = true;
        box.appendChild(waveForm(ride, true));
      }
    });
    return box;
  }

  // What a confirmed member is registered for, at the start they chose
  // (#93). No choice, or 1, is the ride's own point. A later choice with no
  // matching point means the start points could not be read
  // (set_ride_starts() clears a choice whose point goes), so its time and
  // place are not guessed.
  function registeredText(ride, points, chosen) {
    var registered = "You're registered: " + ride.title + ", ";
    if (!chosen || chosen === 1) {
      return registered + whenText(ride.meet_at) + ", starting at " + (ride.meeting_point || "") + ".";
    }
    var start = null;
    points.forEach(function (point) {
      if (point.position === chosen) start = point;
    });
    if (!start) return registered + dayText(ride.meet_at) + ", at the start you chose.";
    return registered + whenText(start.start_at) + ", starting at " + start.place + ".";
  }

  // A confirmed rider on a ride that has extra start points picks where
  // they start. choose_start() checks the ride, the sign-up and the point
  // again, so a refusal from the server is shown as it comes.
  function startChoice(ride, points, chosen, registered) {
    var label = document.createElement("label");
    label.appendChild(document.createTextNode("Change start: "));
    var select = document.createElement("select");
    var mainOption = document.createElement("option");
    mainOption.value = "1";
    mainOption.textContent = formatTime(ride.meet_at) + " at " +
      (ride.meeting_point || "");
    select.appendChild(mainOption);
    points.forEach(function (point) {
      var option = document.createElement("option");
      option.value = String(point.position);
      option.textContent = formatTime(point.start_at) + " at " + point.place;
      select.appendChild(option);
    });
    // A null choice is the ride's own point; so is a chosen point that has
    // since been removed from the ride.
    select.value = String(chosen || 1);
    if (select.selectedIndex < 0) select.value = "1";
    var previous = select.value;
    select.addEventListener("change", function () {
      clearError();
      select.disabled = true;
      var wanted = Number(select.value);
      // A select has no label to change, so its card says it is saving.
      showCardNote(ride, ["Saving..."], false);
      var caller = loadedUserId;
      client.rpc("choose_start", { ride_id: ride.id, start_point: wanted })
        .then(function (res) {
          select.disabled = false;
          if (loadedUserId !== caller) return;
          if (res.error) {
            showCardNote(ride, [refusalText(res.error.message)], true);
            select.value = previous;
            return;
          }
          previous = select.value;
          registered.textContent = registeredText(ride, points, wanted);
          showCardNote(ride, ["Saved: you're starting at " +
            select.options[select.selectedIndex].textContent + "."], false);
        });
    });
    label.appendChild(select);
    return label;
  }

  // The one thing this member can do about this ride, or a line saying why
  // there is nothing to do. Only a published ride takes sign-ups: a postponed
  // ride may still run, but it cannot be joined, and a member already on it
  // keeps their place and can still cancel it.
  function actionLine(ride, signupStatus, placesTaken, points, chosen) {
    if (ride.status === "cancelled") return null;
    var line = document.createElement("div");
    line.className = "ride-actions";
    if (signupStatus === "confirmed") {
      var registered = textBlock("div", registeredText(ride, points, chosen), "registered");
      line.appendChild(registered);
      // A ride that has started takes no change any more: cancel goes, and
      // so does the start choice, which choose_start() would refuse.
      if (isBefore(ride.depart_at)) {
        if (points.length > 0) {
          var change = document.createElement("div");
          change.appendChild(startChoice(ride, points, chosen, registered));
          line.appendChild(change);
        }
        if (ride.kayuh_event && isBefore(ride.signup_deadline)) line.appendChild(waveAnswers(ride));
        line.appendChild(cancelButton(ride));
      }
      return line;
    }
    if (ride.status !== "published") return null;
    if (!isBefore(ride.signup_deadline)) {
      line.appendChild(textBlock("span", ride.capacity === null
        ? "RSVPs are closed. You can still join us at the meeting point."
        : "Sign-up has closed."));
      return line;
    }
    if (!currentUser) {
      // A ride with no limit takes a typed name (0014); one with a limit
      // needs an account.
      if (ride.signup_type === "name" && ride.capacity === null) {
        line.appendChild(nameForm(ride));
        return line;
      }
      var signInLink = document.createElement("a");
      signInLink.href = returnToHref();
      signInLink.textContent = "Sign in to sign up";
      line.appendChild(signInLink);
      return line;
    }
    // A count that could not be read is not proof the ride is full:
    // join_ride() counts again under the ride lock, and refuses with a
    // message this page shows.
    if (ride.capacity !== null && placesTaken !== null && placesTaken >= ride.capacity) {
      line.appendChild(textBlock("span", "This ride is full."));
      return line;
    }
    var held = ride.kayuh_event ? heldWaves[ride.kayuh_event] : null;
    if (held && held.id !== ride.id) {
      line.appendChild(moveButton(held, ride));
      return line;
    }
    line.appendChild(ride.kayuh_event ? waveForm(ride, false) : joinButton(ride, signupStatus));
    return line;
  }

  // ------------------------------------------------------------- rides list

  function appendDetail(item, line) {
    if (line) item.appendChild(line);
  }

  function rideHeading(ride) {
    var heading = document.createElement("div");
    heading.appendChild(textBlock("strong", ride.title));
    if (ride.status === "postponed" || ride.status === "cancelled") {
      heading.appendChild(document.createTextNode(" "));
      heading.appendChild(textBlock("span",
        ride.status === "postponed" ? "Postponed" : "Cancelled", "badge"));
    }
    return heading;
  }

  // Who's riding (#74): signed-in members see each confirmed rider's
  // preferred name, or "A rider" for one who set none. ride_riders() returns
  // names only and refuses a signed-out caller. Typed names (0014) follow
  // the members' names, from ride_typed_names(), which everyone may read
  // since 0015. A long list is cut, so the card stays readable, and its
  // "N more" opens the rest (G1).
  var RIDERS_SHOWN = 12;

  // The line's pieces in order: strings, and { more: N } where the list is
  // cut. `names` is every name the caller may see. `members` is null for a
  // signed-in member, whose `names` already hold the members' names. For a
  // signed-out visitor it is a count: they see the typed names, so someone
  // who signed up by name can find theirs (Hubert, 2026-10-06, #113), but the
  // members' names stay for signed-in members only (D83), even in the full list.
  function ridersParts(names, members, showAll) {
    var total = names.length + (members || 0);
    if (total === 0) return ["Who's riding: nobody yet. Be the first!"];
    var parts = showAll ? names.slice() : names.slice(0, RIDERS_SHOWN);
    var more = names.length - parts.length;
    if (more > 0) parts.push({ more: more });
    if (members > 0) parts.push(members + (members === 1 ? " member" : " members"));
    var out = ["Who's riding (" + total + "): "];
    parts.forEach(function (part, i) {
      if (i > 0) out.push(i === parts.length - 1 ? " and " : ", ");
      out.push(part);
    });
    return out;
  }

  function showRiders(line, names, members) {
    clearChildren(line);
    ridersParts(names, members, false).forEach(function (part) {
      if (typeof part === "string") {
        line.appendChild(document.createTextNode(part));
        return;
      }
      var button = document.createElement("button");
      button.type = "button";
      button.className = "riders-more";
      button.textContent = part.more + " more";
      button.addEventListener("click", function () {
        line.textContent = ridersParts(names, members, true).join("");
        // The button has gone, so focus stays on the list it opened.
        line.tabIndex = -1;
        line.focus();
      });
      line.appendChild(button);
    });
  }

  function publicRidersLine(ride, version) {
    var line = textBlock("div", "Who's riding: ...", "ride-riders");
    Promise.all([
      client.rpc("ride_typed_names", { ride_id: ride.id }),
      client.rpc("ride_places_taken", { ride_id: ride.id })
    ]).then(function (results) {
      if (version !== listVersion) return;
      if (results[0].error || results[1].error) {
        line.textContent = "Couldn't read who's riding.";
        return;
      }
      var names = (results[0].data || []).map(function (row) { return row.display_name; });
      // On a ride with no limit the count includes the typed names; on a
      // ride with a limit it counts members only (0014).
      var taken = Number(results[1].data || 0);
      var members = Math.max(0, ride.capacity === null ? taken - names.length : taken);
      showRiders(line, names, members);
    });
    return line;
  }

  function ridersLine(ride, version) {
    if (!canShare(ride)) return null;
    if (!currentUser) return publicRidersLine(ride, version);
    var line = textBlock("div", "Who's riding: ...", "ride-riders");
    Promise.all([
      client.rpc("ride_riders", { ride_id: ride.id }),
      client.rpc("ride_typed_names", { ride_id: ride.id })
    ]).then(function (results) {
      // A reply for a list that has been reloaded away is dropped.
      if (version !== listVersion) return;
      if (results[0].error || results[1].error) {
        line.textContent = "Couldn't read who's riding.";
        return;
      }
      var names = (results[0].data || []).map(function (row) {
        return row.display_name;
      }).concat((results[1].data || []).map(function (row) {
        return row.display_name;
      }));
      showRiders(line, names, null);
    });
    return line;
  }

  // A card whose points didn't load says so (REV-016). A cancelled ride has
  // no share button to come back, so its line doesn't promise one.
  function pointsNotLoadedLine(ride) {
    return textBlock("div", "This ride's other starts, stops and end didn't load. Reload the page to see them" +
      (canShare(ride) ? " and to share the ride." : "."), "note");
  }

  function rideItem(ride, signupStatus, version, pointsByRide, choices) {
    // pointsByRide is null when the points didn't load. The card then leaves
    // out what they decide: the worked-out ride time, the WhatsApp message
    // and the start choice (REV-016).
    var points = pointsByRide ? pointsByRide[ride.id] || [] : null;
    var chosen = choices[ride.id] || null;
    var item = document.createElement("li");
    // A stable id lets a shared link (rides.html?ride=<id>) find this card.
    item.id = "ride-" + ride.id;
    item.appendChild(rideHeading(ride));
    appendDetail(item, underWayLine(ride));
    // One line for the ride's own start point, then each extra point's.
    meetLine(ride, points).forEach(function (line) {
      appendDetail(item, line);
    });
    if (points === null) appendDetail(item, pointsNotLoadedLine(ride));
    appendDetail(item, departsLine(ride));
    appendDetail(item, routeLine(ride));
    appendDetail(item, distanceLine(ride));
    appendDetail(item, climbingLine(ride));
    appendDetail(item, lineOf(difficultyText(ride.difficulty)));
    appendDetail(item, lineOf(speedText(ride)));
    appendDetail(item, lineOf(rideTimeText(ride, points)));
    appendDetail(item, regroupLine(ride));
    appendDetail(item, textLine("Pace", ride.pace_note));
    var closesLine = textBlock("div", "Sign-up closes: " + formatTime(ride.signup_deadline));
    item.appendChild(closesLine);
    appendDetail(item, optionalLine(ride));
    appendDetail(item, typeLine(ride));
    appendDetail(item, ridersLine(ride, version));
    appendDetail(item, rideNotesBlock(ride));
    // Sharing does not depend on the places count, so its line is here from
    // the start rather than waiting for the second read below.
    if (points !== null) appendDetail(item, shareLine(ride, points));
    // This card's messages, below its action line once that arrives.
    var noteEl = document.createElement("div");
    noteEls[ride.id] = noteEl;
    renderNote(noteEl, cardNote && cardNote.rideId === ride.id ? cardNote : null);
    item.appendChild(noteEl);
    // The places count is a second read, and the action line waits for it:
    // the count chooses between a sign-up button and "This ride is full."
    client.rpc("ride_places_taken", { ride_id: ride.id }).then(function (res) {
      // A reply for a ride that has been reloaded away is dropped.
      if (version !== listVersion) return;
      var taken = null;
      if (res.error) {
        showError("Couldn't read the places taken: " + res.error.message);
      } else {
        taken = Number(res.data || 0);
      }
      if (taken !== null) item.insertBefore(placesLine(ride, taken), closesLine);
      // Riders choose among the starts only; choose_start() refuses the rest.
      var actions = actionLine(ride, signupStatus, taken, (points || []).filter(isStart), chosen);
      if (actions) item.insertBefore(actions, noteEl);
      if (cardNote && cardNote.rideId === ride.id && cardNote.scroll) notedItem = item;
      placesPending -= 1;
      if (placesPending === 0) {
        settleSharedRide();
        settleNotedRide();
      }
    });
    return item;
  }

  // A link shared from this page carries the ride in ?ride=<id>. The list is
  // rebuilt on every sign-in and sign-out, so the card is found and scrolled
  // to on the first build only. A past or draft ride is not in this list:
  // then there is nothing to show.
  function showSharedRide() {
    if (sharedRideShown) return;
    sharedRideShown = true;
    var wanted = new URLSearchParams(window.location.search).get("ride");
    if (!wanted) return;
    var item = document.getElementById("ride-" + wanted);
    if (!item) return;
    item.classList.add("ride-highlight");
    item.scrollIntoView({ behavior: "smooth", block: "center" });
    sharedRideItem = item;
  }

  // Every card grows when its places count arrives, which pushes a shared
  // ride further down after the first scroll. Once the last count is in,
  // scroll to it again, and then leave the page where the member puts it.
  function settleSharedRide() {
    if (!sharedRideItem) return;
    if (document.body.contains(sharedRideItem)) {
      sharedRideItem.scrollIntoView({ behavior: "smooth", block: "center" });
    }
    sharedRideItem = null;
  }

  // After a save, the list is rebuilt and the member's place on the page is
  // lost. Once every card has its count, and so its full height, the card
  // they acted on is brought back into view.
  function settleNotedRide() {
    if (!notedItem) return;
    if (cardNote) cardNote.scroll = false;
    if (document.body.contains(notedItem)) {
      notedItem.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
    notedItem = null;
  }

  function appendRides(rides, statuses, choices, pointsByRide, version) {
    placesPending = rides.length;
    heldWaves = {};
    rides.forEach(function (ride) {
      if (ride.kayuh_event && statuses[ride.id] === "confirmed") heldWaves[ride.kayuh_event] = ride;
    });
    rides.forEach(function (ride) {
      listEl.appendChild(
        rideItem(ride, statuses[ride.id] || null, version, pointsByRide, choices));
    });
    showSharedRide();
  }

  // The member's own sign-ups, by ride id, and the start point each one
  // chose (null means the ride's own point). RLS limits this read to their
  // own rows: another rider's sign-up cannot come back, whatever is asked
  // for.
  function loadSignupStatuses(rides, pointsByRide, version) {
    var ids = rides.map(function (ride) { return ride.id; });
    client.from("session_signups")
      .select("session_id, status, start_position")
      .in("session_id", ids)
      .then(function (res) {
        if (version !== listVersion) return;
        if (res.error) {
          // The rides themselves still show: a stale guess about a sign-up is
          // corrected by join_ride(), which refuses with a message.
          showError("Couldn't read your sign-ups: " + res.error.message);
        }
        var statuses = {};
        var choices = {};
        (res.data || []).forEach(function (row) {
          statuses[row.session_id] = row.status;
          choices[row.session_id] = row.start_position;
        });
        appendRides(rides, statuses, choices, pointsByRide, version);
      });
  }

  function loadRides() {
    clearError();
    listVersion += 1;
    var version = listVersion;
    clearChildren(listEl);
    noteEls = {};
    emptyEl.hidden = true;
    loadingEl.hidden = false;
    client.from("sessions")
      .select(RIDE_SELECT)
      .in("status", VISIBLE_STATUSES)
      .gte("depart_at", new Date(Date.now() - LOOKBACK_MS).toISOString())
      .order("meet_at", { ascending: true })
      .then(function (res) {
        if (version !== listVersion) return;
        loadingEl.hidden = true;
        if (res.error) {
          showError("Couldn't load the rides: " + res.error.message);
          return;
        }
        var rides = res.data || [];
        emptyEl.hidden = rides.length > 0;
        if (rides.length === 0) return;
        // The rides' extra start points, by ride id. A failed read costs
        // only those points and what they decide (null, not empty: see
        // rideItem()): point 1 is part of the ride itself, and
        // choose_start() refuses any point it does not know.
        var ids = rides.map(function (ride) { return ride.id; });
        client.from("session_starts")
          .select("session_id, position, kind, place, map_link, start_at")
          .in("session_id", ids)
          .order("position", { ascending: true })
          .then(function (pointsRes) {
            if (version !== listVersion) return;
            var pointsByRide = {};
            if (pointsRes.error) {
              showError("Couldn't read the start points: " +
                pointsRes.error.message);
              pointsByRide = null;
            } else {
              (pointsRes.data || []).forEach(function (point) {
                if (!pointsByRide[point.session_id]) pointsByRide[point.session_id] = [];
                pointsByRide[point.session_id].push(point);
              });
            }
            var now = Date.now();
            rides = rides.filter(function (ride) {
              return stillListed(ride, pointsByRide ? pointsByRide[ride.id] || [] : null, now);
            });
            emptyEl.hidden = rides.length > 0;
            if (rides.length === 0) return;
            // A visitor who is not signed in has no sign-ups to look up.
            if (!currentUser) {
              appendRides(rides, {}, {}, pointsByRide, version);
              return;
            }
            loadSignupStatuses(rides, pointsByRide, version);
          });
      });
  }

  // ---------------------------------------------------------------- wiring

  client.auth.getSession().then(function (res) {
    applySession(res.data.session);
  });
  client.auth.onAuthStateChange(function (event, session) {
    applySession(session);
  });
})();
