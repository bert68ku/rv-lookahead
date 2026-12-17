// Availability providers. Each adapter says whether it can handle a campground,
// and returns a uniform "sites" report. New sources plug in here.
(function (root) {
  'use strict';
  const H = {
    url: '', token: '', caps: {},
    async call(path, opt = {}) {
      if (!this.url) throw new Error('No helper set up');
      const r = await fetch(this.url.replace(/\/+$/, '') + path, { ...opt, headers: { ...(opt.headers || {}), 'X-App-Token': this.token || '' } });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error?.message || j.error || j.detailedError?.message || j.errorText || j.message || ('Helper error ' + r.status));
      return j;
    },
    async health() {
      if (!this.url) { this.caps = {}; return this.caps; }
      try { this.caps = await this.call('/health'); } catch (e) { this.caps = { error: e.message }; }
      return this.caps;
    },
  };

  const addDays = (s, n) => { const d = new Date(s + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
  const rgIdFrom = t => { const m = String(t || '').match(/recreation\.gov\/camping\/campgrounds\/(\d+)/i); return m ? m[1] : null; };

  // Uniform report: {source, url, counts:{sites,open,openFit,openUnknownFit}, sites:[{name,loop,maxFt,open,fits,pullThrough,hookups,url}], maps:[{title,url}], note}
  const adapters = [
    {
      id: 'campflare', label: 'Campflare',
      can: c => !!(H.caps.campflare && c.cf),
      async report(c, stay, rig) {
        const end = addDays(stay.start, stay.nights);
        const [sites, av] = await Promise.all([
          H.call(`/cf/campground/${encodeURIComponent(c.cf.id)}/campsites`),
          H.call(`/cf/campground/${encodeURIComponent(c.cf.id)}/availability?start_date=${stay.start}&end_date=${end}`),
        ]);
        const arr = Array.isArray(av) ? av : (av.campsite_availability || []);
        const byId = Object.fromEntries(arr.map(a => [String(a.campsite_id), a.availability || {}]));
        const dates = []; for (let i = 0; i < stay.nights; i++) dates.push(addDays(stay.start, i));
        const list = (Array.isArray(sites) ? sites : (sites.campsites || [])).map(s => {
          const a = byId[String(s.id)];
          const st = a ? dates.map(d => a[d] || 'unknown') : null;
          const maxFt = s.max_trailer_length || null;   // only the trailer limit says a fifth wheel fits
          return {
            name: s.name || String(s.id), loop: s.loop_name || '', maxFt,
            // Campflare statuses (docs-v2.campflare.com, checked 2026-12-16): available, reserved, closed, first-come-first-serve, not-yet-released, unknown.
            // Full only when a night is reserved or closed. Walk-up, not released yet and missing nights stay unknown.
            open: !st ? null : st.some(x => /^(reserved|closed)$/i.test(x)) ? false : st.every(x => x === 'available') ? true : null, fcfs: st ? st.some(x => x === 'first-come-first-serve') : false,
            fits: maxFt ? maxFt >= rig.trailerFt : null, pullThrough: !!s.pull_through, hookups: [s.electric_hookups && 'Power', s.water_hookups && 'Water', s.sewer_hookups && 'Sewer'].filter(Boolean), url: s.reservation_url || c.cf.reservation_url || '',
          };
        });
        return finish({ source: 'Campflare', url: c.cf.reservation_url || '', sites: list, maps: [] });
      },
    },
    {
      id: 'recgov', label: 'Recreation.gov',
      can: c => !!(H.caps.ridb && (c.kind === 'Federal' || rgIdFrom(c.site) || c.cf?.connections?.ridb_facility_id)),
      async report(c, stay, rig) {
        let id = c.cf?.connections?.ridb_facility_id || rgIdFrom(c.site);
        if (!id) {
          const m = await H.call(`/rg/match?lat=${c.lat}&lon=${c.lon}&name=${encodeURIComponent(c.name)}`);
          if (!m.id) return { source: 'Recreation.gov', none: true, note: 'No unique nearby Recreation.gov match. Check the park directly.' };
          id = m.id;
        }
        const d = await H.call(`/rg/campground/${id}?start=${stay.start}&nights=${stay.nights}&len=${rig.trailerFt}`);
        return finish({ source: 'Recreation.gov', url: d.url, sites: d.sites, maps: d.maps, offline: !d.availabilityOk, note: d.availabilityOk ? '' : 'Live availability unavailable right now (' + (d.availabilityNote || 'no answer') + '). Site sizes still shown.' });
      },
    },
  ];

  function finish(r) {
    const s = r.sites || [];
    r.counts = { sites: s.length, open: s.filter(x => x.open).length, openFit: s.filter(x => x.open && x.fits).length, openUnknownFit: s.filter(x => x.open && x.fits == null).length, unknown: s.filter(x => x.open == null).length };
    r.sites = s.slice().sort((a, b) => (b.open === true) - (a.open === true) || (b.fits === true) - (a.fits === true) || (b.maxFt || 0) - (a.maxFt || 0));
    return r;
  }

  async function report(c, stay, rig) {
    const errs = [];
    for (const a of adapters) {
      if (!a.can(c)) continue;
      try { const r = await a.report(c, stay, rig); if (!r.none) return r; errs.push(r.note); }
      catch (e) { errs.push(a.label + ': ' + e.message); }
    }
    return { source: null, none: true, note: errs.join(' ') || 'No live availability source for this place.' };
  }

  // Campflare search: campgrounds in a box with an open site that fits, for the stay.
  async function cfSearch(bbox, stay, rig) {
    if (!H.caps.campflare) return [];
    const body = {
      bbox, limit: 50, kind: 'established',
      availability: { date_ranges: [{ starting_date: stay.start, nights: stay.nights }], status: ['available'], min_trailer_length: rig.trailerFt },
    };
    const d = await H.call('/cf/search', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return d.campgrounds || [];
  }

  root.RVProviders = { helper: H, report, cfSearch, adapters, addDays, rgIdFrom };
})(this);
