// Runs inside https://goshare.co/trucks/order and prices a job through the page's own store (its Google
// places and route, its endpoints), with no clicks: what its checkout would show for that date and time.
// __ARGS__ is replaced with the request as JSON: {pickup, dropoff: {address, stairs, elevator}, date
// "YYYY-MM-DD", time "HH:mm", items: [{name, quantity, weight_lb?, length_in?, width_in?, height_in?}],
// helper: "both" | "yes" | "no"}. It answers JSON text: {error} (with refused: true when it's the request GoShare
// won't price, not the page failing) or {route, when, ..., quotes}.
(async () => {
  const A = __ARGS__;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const root = document.querySelector("#bookingVue");
  const missing = [
    !root ? "#bookingVue" : !root.__vue__ && "#bookingVue's store",
    !(window.google && google.maps) ? "Google Maps" : !google.maps.places && "Google Maps places",
  ].filter(Boolean);
  if (missing.length) {
    const at = `"${document.title}" at ${location.origin}${location.pathname}, ${document.readyState}`;
    return { error: `GoShare's booking page didn't load (no ${missing.join(" or ")}; ${at})` };
  }
  const refused = (error) => ({ error, refused: true });
  const st = root.__vue__.$store;
  const fail = (e) => (e && (e.message || e.statusText)) || String(e || "it failed");

  // A place as the page's address box takes one: its first Google prediction, then its details.
  const auto = new google.maps.places.AutocompleteService();
  const places = new google.maps.places.PlacesService(document.createElement("div"));
  const token = new google.maps.places.AutocompleteSessionToken();
  const place = (input) =>
    new Promise((resolve, reject) => {
      auto.getPlacePredictions({ input, sessionToken: token, componentRestrictions: { country: "us" } }, (preds, status) => {
        if (status !== "OK" || !preds || !preds.length) {
          const none = new Error(`Google found no place for "${input}" (${status})`);
          return reject(Object.assign(none, { refused: status === "ZERO_RESULTS" }));
        }
        const p = preds[0];
        places.getDetails(
          { placeId: p.place_id, fields: ["formatted_address", "geometry", "name", "types", "address_components", "place_id"], sessionToken: token },
          (d, s) => (s === "OK" && d ? resolve({ d, p }) : reject(new Error(`Google had no details for "${input}" (${s})`))),
        );
      });
    });
  const setPlace = async (order, loc) => {
    const { d, p } = await place(loc.address);
    let placeName = "";
    if (d.name !== undefined && d.types.indexOf("establishment") > -1 && !d.formatted_address.startsWith(d.name)) placeName = d.name;
    st.commit("changeProjectLocationPlaceDetails", {
      placeId: d.place_id,
      placeName,
      placeTypes: d.types.join(", "),
      address: d.formatted_address,
      coordinates: { lat: d.geometry.location.lat(), lng: d.geometry.location.lng() },
      addressOrder: order,
      customerSelectedAddress: d.types.some((t) => t === "route") ? p.description : undefined,
      addressComponents: d.address_components,
    });
    const stairs = Math.max(0, Math.round(Number(loc.stairs) || 0));
    st.commit("changeProjectLocationDetails", {
      addressOrder: order,
      details: { needsCarryCargo: stairs > 0 || !!loc.elevator, stairsFlightsCount: stairs, hasElevator: !!loc.elevator, additionalInformation: "", contact: null },
    });
    return d.formatted_address;
  };

  // The catalog search the page's item box uses (its own endpoint and key, read from its own script).
  let catalog = null;
  const catalogSearch = async (name) => {
    if (!catalog) {
      const src = [...document.scripts].map((s) => s.src).find((s) => /bundle\/booking\/goshare-[^/]*\.js/.test(s));
      if (!src) throw new Error("GoShare's booking script isn't on the page");
      const js = await (await fetch(src)).text();
      const m = js.match(/axios\.get\("(https:\/\/[^"]+\/cargoitems)",\{params:\{q:[^}]*\},headers:\{[^}]*"x-api-key":"([^"]+)"/);
      if (!m) throw new Error("GoShare's item catalog search changed (no cargoitems endpoint in its script)");
      catalog = { url: m[1], key: m[2] };
    }
    const words = name.trim().split(/\s+/);
    const q = words.concat(words.map((w) => w + "*")).join("|");
    const r = await fetch(`${catalog.url}?q=${encodeURIComponent(q)}`, {
      headers: { "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8", "x-api-key": catalog.key },
    });
    if (!r.ok) throw new Error(`GoShare's item catalog answered ${r.status}`);
    const hits = ((await r.json()).hits || {}).hit || [];
    return hits.map((h) => h.fields).find((f) => f && f.name && f.name.toLowerCase() === name.trim().toLowerCase()) || null;
  };

  try {
    // A clean project each time: the page as it loads, with two stops.
    while (st.state.project.cargoItems.length) st.commit("removeCargoItem", 0);
    const pickup = await setPlace(1, A.pickup);
    await st.dispatch("getTimeZone");
    const dropoff = await setPlace(2, A.dropoff);

    st.commit("changeProjectDate", A.date);
    await wait(150); // the date picker clears the time on the tick after a date changes
    st.commit("changeProjectTime", A.time);
    await wait(150);
    if (st.getters.projectDateTimeString !== `${A.date} ${A.time}:00`) {
      return { error: `GoShare's page wouldn't take ${A.date} ${A.time} (it has "${st.getters.projectDateTimeString}")` };
    }
    const zone = st.state.project.firstLocationTimeZone;
    if (st.getters.projectDateTime.isBefore(moment().tz(zone).add(30, "minutes"))) {
      return refused(`GoShare books at least 30 minutes ahead: ${A.date} ${A.time} (${zone}) is too soon`);
    }

    const items = [];
    for (const c of A.items) {
      const quantity = Math.max(1, Math.round(Number(c.quantity) || 1));
      const hit = c.weight_lb == null ? await catalogSearch(c.name) : null;
      if (hit) {
        const info = (await axios.get("/trucks/cargo-items/" + hit.item_id)).data.data || {};
        if (info.allowedItem === false) return refused(`GoShare doesn't move "${hit.name}"${info.notice ? `: ${info.notice}` : ""}`);
        st.commit("addCargoItem", {
          item: { id: +hit.item_id, name: hit.name, requiredEquipmentList: info.requiredEquipmentList || [], allowedAssembly: info.allowedAssembly, requiresHelper: info.requiresHelper, allowedItem: info.allowedItem, notice: info.notice },
          quantity, estimatedWeight: null, weight: null, weightUnit: "LB", length: null, width: null, height: null, dimensionUnit: "IN", provideDimensions: false,
          loadAddressOrder: 1, unloadAddressOrder: 2,
        });
        items.push({ name: hit.name, quantity, catalog: true, requires_helper: !!info.requiresHelper, notice: info.notice || null });
      } else if (c.weight_lb != null) {
        const dims = c.length_in != null && c.width_in != null && c.height_in != null;
        st.commit("addCargoItem", {
          item: { id: null, name: c.name, requiredEquipmentList: [] },
          quantity, estimatedWeight: null, weight: Number(c.weight_lb), weightUnit: "LB",
          length: dims ? Number(c.length_in) : null, width: dims ? Number(c.width_in) : null, height: dims ? Number(c.height_in) : null,
          dimensionUnit: "IN", provideDimensions: dims, loadAddressOrder: 1, unloadAddressOrder: 2,
        });
        items.push({ name: c.name, quantity, catalog: false, weight_lb: Number(c.weight_lb) });
      } else {
        return refused(`GoShare needs a weight for "${c.name}" (weight_lb), or one of its catalog items by its exact name`);
      }
    }

    await st.dispatch("hasService");
    const svc = st.state.project.serviceAvailable || {};
    if (!svc.status) return refused(`GoShare doesn't serve this route${svc.errorCode ? ` (${svc.errorCode})` : ""}`);
    await st.dispatch("getPriceMultiplier");
    await st.dispatch("getAvailableVehicleTypes");
    const types = st.state.availableVehicleTypeList.map((t) => ({
      id: t.vehicle_type_id, name: t.vehicle_type_title, allow_helper: ![false, 0, "0", null, undefined].includes(t.allow_helper), description: t.description, examples: t.examples, gvwr: t.gvwr,
    }));
    const needsHelper = items.some((i) => i.requires_helper);
    const quotes = [];
    for (const t of types) {
      for (const helper of [false, true]) {
        if (helper && !t.allow_helper) continue;
        if (A.helper === "no" && helper) continue;
        if (A.helper === "yes" && !helper) continue;
        if (!helper && needsHelper) continue;
        st.commit("changeProjectVehicleType", t.id);
        st.commit("changeProjectType", helper ? 3 : 1);
        st.commit("changeProjectEstimate", undefined);
        try {
          await st.dispatch("getEstimate");
          const e = st.state.project.estimate;
          quotes.push({ vehicle_id: t.id, helper, ok: true, estimate: JSON.parse(JSON.stringify(e)) });
        } catch (err) {
          quotes.push({ vehicle_id: t.id, helper, ok: false, error: "GoShare gave no estimate" });
        }
      }
    }
    const route = st.state.project.route;
    return {
      pickup, dropoff, when: st.getters.projectDateTimeString, time_zone: zone,
      route: { miles: route.distance, minutes: route.duration },
      multiplier: st.state.project.priceMultiplier.multiplier, pricing_model: st.state.project.pricingModel,
      items, vehicle_types: types, quotes,
    };
  } catch (e) {
    return { error: fail(e), refused: !!(e && e.refused) };
  }
})().then((r) => JSON.stringify(r))
