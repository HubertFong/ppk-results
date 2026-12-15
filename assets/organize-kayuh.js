/* The organiser page's Kayuh waves (FEAT-109 S1, #382; flag #381).
 *
 * A classic script, loaded after organize.js. It waits for that script's
 * "ppk-organizer" event, which carries the signed-in Supabase client once
 * the club grant is confirmed, so this file opens no second session.
 *
 * The organiser marks a ride as a wave of a Kayuh event (set_kayuh_wave) and
 * downloads one roster CSV per session (kayuh_roster), in the column order of
 * Kayuh's roster schema (FEAT-074, Part 2 section 4). The database decides
 * who may do either. The CSV never has a phone number, email or date of
 * birth: kayuh_roster() doesn't return them. station stays empty, and
 * under_18 and weight_kg are left out, because the operator fills them on
 * the Kayuh laptop. Kayuh's loader allows both to be left out, and takes
 * under_18 only as yes or no (kayuh's note on #381, 15 Dec).
 */
(function () {
  "use strict";

  var HEADER = ["wave", "station", "first_name", "placeholder_name", "share_results", "feb_ftp_w", "gears", "axle"];
  var SESSIONS = { 1: "morning", 2: "afternoon" };

  // One CSV cell: quoted only when it has to be (a comma, a quote or a line
  // break), as RFC 4180 asks. Answers that would start a spreadsheet formula
  // are refused by the database (0026).
  function cell(value) {
    var text = value === null || value === undefined ? "" : String(value);
    return /[",\r\n]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
  }

  // The roster rows as Kayuh reads them. A rider with a booking held at the
  // event's partner is still one row: kayuh_roster() returns one per place.
  function rosterCsv(rows) {
    var lines = [HEADER.join(",")];
    rows.forEach(function (row) {
      lines.push([row.wave, "", row.first_name, row.placeholder_name, row.share_results || "no",
                  row.feb_ftp_w, row.gears, row.axle].map(cell).join(","));
    });
    return lines.join("\r\n") + "\r\n";
  }

  function slug(text) {
    return String(text).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "event";
  }

  function fileName(event, session) {
    return "kayuh-roster-" + slug(event) + "-" + (SESSIONS[session] || "session-" + session) + ".csv";
  }

  // The events and sessions that have waves, for one download button each.
  function sessionsOf(rides) {
    var seen = {};
    var out = [];
    rides.forEach(function (ride) {
      if (!ride.kayuh_event) return;
      var key = ride.kayuh_event + "\n" + ride.kayuh_session;
      if (seen[key]) return;
      seen[key] = true;
      out.push({ event: ride.kayuh_event, session: ride.kayuh_session });
    });
    return out;
  }

  // One wave's places for the organiser (0027, #383): site bookings and
  // partner-ticket holders apart. Each rider is one place either way.
  function placesLine(row) {
    var when = SESSIONS[row.kayuh_session] || "session " + row.kayuh_session;
    return when.charAt(0).toUpperCase() + when.slice(1) + ", wave " + row.kayuh_wave + " (" + row.title + "): " +
      row.site_places + " booked on the site, " + row.partner_places + " with a partner ticket, " +
      row.free_places + " of " + row.capacity + " free";
  }

  function eventsOf(rides) {
    var seen = {};
    return rides.filter(function (ride) {
      if (!ride.kayuh_event || seen[ride.kayuh_event]) return false;
      seen[ride.kayuh_event] = true;
      return true;
    }).map(function (ride) { return ride.kayuh_event; });
  }

  var api = { HEADER: HEADER, cell: cell, rosterCsv: rosterCsv, fileName: fileName, sessionsOf: sessionsOf,
              placesLine: placesLine, eventsOf: eventsOf };
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
    return;
  }

  var rootEl = document.getElementById("organize-root");
  var sectionEl = document.getElementById("kayuh-section");
  var listEl = document.getElementById("kayuh-rides");
  var downloadsEl = document.getElementById("kayuh-downloads");
  var placesEl = document.getElementById("kayuh-places");
  var noteEl = document.getElementById("kayuh-note");
  if (!rootEl || !sectionEl) return;
  var client = null;

  function el(tag, text, className) {
    var node = document.createElement(tag);
    if (text) node.textContent = text;
    if (className) node.className = className;
    return node;
  }

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function say(text, isError) {
    noteEl.textContent = text;
    noteEl.className = isError ? "account-error" : "note";
    noteEl.hidden = !text;
  }

  function reason(error) {
    return String(error && error.message || "something went wrong").replace(/^[a-z_]+: /, "");
  }

  function dayText(iso) {
    return new Date(iso).toLocaleString("en-GB", { timeZone: "Asia/Kuala_Lumpur", weekday: "short", day: "numeric",
      month: "short", hour: "2-digit", minute: "2-digit" });
  }

  function rideRow(ride) {
    var item = el("li", null, "kayuh-ride");
    item.appendChild(el("div", ride.title + " · " + dayText(ride.meet_at) + " · " +
      (ride.capacity === null ? "no limit" : ride.capacity + " places")));
    var form = el("form", null, "kayuh-wave-form");
    form.noValidate = true;
    var event = el("input");
    event.type = "text";
    event.maxLength = 40;
    event.value = ride.kayuh_event || "";
    event.setAttribute("aria-label", "Kayuh event for " + ride.title);
    var session = el("select");
    session.setAttribute("aria-label", "Session for " + ride.title);
    [1, 2].forEach(function (n) {
      var option = el("option", SESSIONS[n]);
      option.value = String(n);
      session.appendChild(option);
    });
    session.value = String(ride.kayuh_session || 1);
    var wave = el("select");
    wave.setAttribute("aria-label", "Wave for " + ride.title);
    for (var n = 1; n <= 10; n += 1) {
      var option = el("option", "Wave " + n);
      option.value = String(n);
      wave.appendChild(option);
    }
    wave.value = String(ride.kayuh_wave || 1);
    var save = el("button", ride.kayuh_event ? "Save" : "Make it a wave", "btn");
    save.type = "submit";
    form.appendChild(event);
    form.appendChild(session);
    form.appendChild(wave);
    form.appendChild(save);
    if (ride.kayuh_event) {
      var plain = el("button", "Not a wave", "btn");
      plain.type = "button";
      plain.addEventListener("click", function () { setWave(ride, null, null, null, plain); });
      form.appendChild(plain);
    }
    form.addEventListener("submit", function (e) {
      e.preventDefault();
      if (!event.value.trim()) {
        say("Type the Kayuh event's name first.", true);
        return;
      }
      setWave(ride, event.value, Number(session.value), Number(wave.value), save);
    });
    item.appendChild(form);
    return item;
  }

  function setWave(ride, event, session, wave, button) {
    button.disabled = true;
    say("");
    client.rpc("set_kayuh_wave", { p_ride_id: ride.id, p_event: event, p_session: session, p_wave: wave })
      .then(function (res) {
        button.disabled = false;
        if (res.error) {
          say(reason(res.error), true);
          return;
        }
        say(res.data === "cleared" ? ride.title + " is an ordinary ride again." : "Saved: " + ride.title + " is a wave.");
        load();
      });
  }

  function downloadButton(group) {
    var button = el("button", "Download Kayuh roster (CSV): " + group.event + ", " +
      (SESSIONS[group.session] || "session " + group.session), "btn");
    button.type = "button";
    button.addEventListener("click", function () {
      button.disabled = true;
      client.rpc("kayuh_roster", { p_event: group.event, p_session: group.session }).then(function (res) {
        button.disabled = false;
        if (res.error) {
          say(reason(res.error), true);
          return;
        }
        var blob = new Blob([rosterCsv(res.data || [])], { type: "text/csv;charset=utf-8" });
        var url = URL.createObjectURL(blob);
        var link = document.createElement("a");
        link.href = url;
        link.download = fileName(group.event, group.session);
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(function () { URL.revokeObjectURL(url); }, 60000);
        say((res.data || []).length + " riders in the file.");
      });
    });
    return button;
  }

  // Each load clears the list; counts from an earlier load that arrive late
  // are dropped, so a wave is never listed twice.
  var placesVersion = 0;

  function loadPlaces(event, version) {
    client.rpc("kayuh_wave_places", { p_event: event }).then(function (res) {
      if (version !== placesVersion) return;
      if (res.error) {
        say("Couldn't count the places: " + reason(res.error), true);
        return;
      }
      placesEl.appendChild(el("li", event, "kayuh-event"));
      (res.data || []).forEach(function (row) { placesEl.appendChild(el("li", placesLine(row))); });
    });
  }

  // Rides from yesterday on: a wave is set up before its event.
  function load() {
    var since = new Date(Date.now() - 86400000).toISOString();
    client.from("sessions")
      .select("id, title, meet_at, capacity, signup_type, kayuh_event, kayuh_session, kayuh_wave")
      .gte("meet_at", since).order("meet_at")
      .then(function (res) {
        clear(listEl);
        clear(downloadsEl);
        if (res.error) {
          say("Couldn't load the rides: " + reason(res.error), true);
          return;
        }
        var rides = res.data || [];
        rides.filter(function (ride) { return ride.signup_type !== "name"; }).forEach(function (ride) {
          listEl.appendChild(rideRow(ride));
        });
        sessionsOf(rides).forEach(function (group) { downloadsEl.appendChild(downloadButton(group)); });
        clear(placesEl);
        placesVersion += 1;
        var version = placesVersion;
        eventsOf(rides).forEach(function (event) { loadPlaces(event, version); });
      });
  }

  rootEl.addEventListener("ppk-organizer", function (event) {
    client = event.detail.client;
    sectionEl.hidden = false;
    load();
  });
  rootEl.addEventListener("ppk-organizer-out", function () {
    client = null;
    sectionEl.hidden = true;
  });
})();
