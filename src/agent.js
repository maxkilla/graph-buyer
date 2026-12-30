import { connectGraph, rows } from './graph.js';
import { tp } from './tools.js';

const PULL_SCORE_THRESHOLD = 30;

// The agent's decision loop. Every step either reads the graph or writes to
// it; MCP tools are only called for data the graph doesn't already have.
export async function runBuyer(vin, { sellThrough = false } = {}) {
  const graph = await connectGraph();
  const trace = [];

  // 1. Decode the donor car -> DonorCar node.
  const decoded = await tp.decodeVin(vin);
  const { Make, Model, ModelYear, Trim, EngineModel } = decoded;
  const vehicle = `${ModelYear} ${Make} ${Model}`;
  await graph.query(
    `MERGE (d:DonorCar {vin: $vin})
     SET d.year = $year, d.make = $make, d.model = $model,
         d.trim = $trim, d.engine = $engine`,
    { params: { vin, year: ModelYear, make: Make, model: Model, trim: Trim || '', engine: EngineModel || '' } },
  );
  trace.push(`MERGE (d:DonorCar {vin}) — ${vehicle}`);

  // 2. Memory check: was this donor already priced in a past session?
  const prior = rows(
    await graph.query(`MATCH (d:DonorCar {vin: $vin})-[:HAS_PART]->(p:Part)-[:LED_TO_DECISION]->(dec:Decision {vin: $vin}) RETURN p.name AS part, dec.verdict AS verdict`, { params: { vin } }),
  );
  const priorByPart = Object.fromEntries(prior.map((p) => [p.part, p.verdict]));
  if (prior.length) trace.push(`memory hit: ${prior.length} prior decision(s) for this VIN`);

  // 3. Link to similar donors (same year/make/model) so their outcomes inform this one.
  await graph.query(
    `MATCH (a:DonorCar {vin: $vin}), (b:DonorCar)
     WHERE b.vin <> $vin AND b.year = a.year AND b.make = a.make AND b.model = a.model
     MERGE (a)-[:SIMILAR_TO]->(b)`,
    { params: { vin } },
  );
  const similar = rows(
    await graph.query(
      `MATCH (d:DonorCar {vin: $vin})-[:SIMILAR_TO]->(s:DonorCar)-[:HAS_PART]->(p:Part)-[:LED_TO_DECISION]->(dec:Decision)
       WHERE dec.vin = s.vin
       RETURN s.vin AS donor, p.name AS part, dec.verdict AS verdict`,
      { params: { vin } },
    ),
  );
  trace.push(`${similar.length} decision(s) inherited from similar donors`);

  // 4. Recalls -> RECALL_FLAG edges (agent warns on recall-blocked parts).
  const recalls = await tp.checkRecalls(vehicle);
  const openRecalls = recalls.recalls || [];
  for (const r of openRecalls) {
    await graph.query(
      `MATCH (d:DonorCar {vin: $vin})
       MERGE (rc:Recall {nhtsa: $nhtsa})
       SET rc.component = $component, rc.summary = $summary
       MERGE (d)-[:RECALL_FLAG]->(rc)`,
      { params: { vin, nhtsa: r.NHTSACampaignNumber || 'unknown', component: r.Component || '', summary: r.Summary || '' } },
    );
  }
  trace.push(`${openRecalls.length} open recall(s) flagged`);

  // 4b. Torque Index: heavy-duty truck/van platforms (Power Stroke, Cummins, Duramax, EcoBoost, Sprinter...).
  //     Matched donors get the platform's documented failure modes. Fail-soft; out-of-scope VINs skip.
  let platform = null;
  try {
    const withTimeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);
    const hit = await withTimeout(tp.torqueVin(vin), 8000);
    const match = (hit.matches || [])[0];
    if (match) {
      const [fmR, rcR, tsR] = await Promise.allSettled([
        withTimeout(tp.torqueFailureModes(match.platform), 8000),
        withTimeout(tp.torqueRepairCost(match.platform), 8000),
        withTimeout(tp.torqueSpecs(match.platform), 8000),
      ]);
      if (fmR.status !== 'fulfilled') throw fmR.reason;
      const fm = fmR.value;
      const budgets = rcR.status === 'fulfilled' ? rcR.value.budgets || [] : [];
      const costById = Object.fromEntries(budgets.map((b) => [b.failure_mode, { low: b.low_usd, high: b.high_usd, exact: !!b.prices_exact }]));
      const modes = (fm.failure_modes || [])
        .map((f) => ({ id: f.id, name: f.name, tier: f.tier, prevalence: f.prevalence, first_symptom: f.first_symptom, url: f.url, cost: costById[f.id] || null }))
        .sort((x, y) => (y.cost ? 1 : 0) - (x.cost ? 1 : 0))
        .slice(0, 6);
      const torque = (tsR.status === 'fulfilled' ? tsR.value.values || [] : []).slice(0, 8).map((v) => ({ fastener: v.fastener, group: v.group, torque: v.torque, applies_to: v.applies_to, source_url: v.source_url }));
      await graph.query(
        `MATCH (d:DonorCar {vin: $vin})
         MERGE (pl:Platform {id: $id})
         SET pl.name = $name, pl.url = $url
         MERGE (d)-[:RUNS_PLATFORM]->(pl)`,
        { params: { vin, id: match.platform, name: match.platform_name || match.platform, url: match.platform_url || '' } },
      );
      for (const f of modes) {
        await graph.query(
          `MATCH (pl:Platform {id: $id})
           MERGE (m:FailureMode {id: $fid})
           SET m.name = $name, m.tier = $tier, m.prevalence = $prev, m.first_symptom = $sym, m.url = $url, m.parts_low = $low, m.parts_high = $high
           MERGE (pl)-[:KNOWN_FAILURE]->(m)`,
          { params: { id: match.platform, fid: f.id, name: f.name, tier: f.tier || '', prev: f.prevalence || '', sym: f.first_symptom || '', url: f.url || '', low: f.cost?.low ?? null, high: f.cost?.high ?? null } },
        );
      }
      for (const v of torque) {
        await graph.query(
          `MATCH (pl:Platform {id: $id})
           MERGE (s:TorqueSpec {platform: $id, fastener: $fastener})
           SET s.torque = $torque, s.grp = $grp, s.applies_to = $applies, s.source_url = $src
           MERGE (pl)-[:HAS_TORQUE_SPEC]->(s)`,
          { params: { id: match.platform, fastener: v.fastener || '', torque: v.torque || '', grp: v.group || '', applies: v.applies_to || '', src: v.source_url || '' } },
        );
      }
      platform = { id: match.platform, name: match.platform_name || match.platform, url: match.platform_url || '', failureModes: modes, torque };
      trace.push(`Torque Index: ${match.platform} — ${modes.length} failure mode(s) (${modes.filter((m) => m.cost).length} with parts budgets), ${torque.length} torque spec(s) → Platform→KNOWN_FAILURE / HAS_TORQUE_SPEC`);
    } else {
      trace.push('Torque Index: no truck/van platform match (out of scope)');
    }
  } catch (err) {
    trace.push(`Torque Index: ${err.message}`);
  }

  // 4c. BoltWiki: generation-level recall/TSB counts and the most-reported problems for ANY donor car.
  //     Counts are per generation, not per VIN. Fail-soft.
  let generation = null;
  try {
    const bw = await Promise.race([tp.boltwikiVehicle(vehicle), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 8000))]);
    if (bw.matched) {
      const issues = (bw.top_reported_issues || []).slice(0, 5).map((i) => ({ title: i.title, priority: i.priority, complaints: i.complaints, url: i.url }));
      await graph.query(
        `MATCH (d:DonorCar {vin: $vin})
         MERGE (g:Generation {key: $key})
         SET g.name = $name, g.powertrain = $pt, g.recall_count = $recalls, g.tsb_count = $tsbs
         MERGE (d)-[:IN_GENERATION]->(g)`,
        { params: { vin, key: bw.route_key, name: bw.vehicle, pt: bw.powertrain || '', recalls: bw.recall_count ?? null, tsbs: bw.tsb_count ?? null } },
      );
      for (const i of issues) {
        await graph.query(
          `MATCH (g:Generation {key: $key})
           MERGE (ri:ReportedIssue {generation: $key, title: $title})
           SET ri.priority = $prio, ri.complaints = $complaints, ri.url = $url
           MERGE (g)-[:REPORTED_ISSUE]->(ri)`,
          { params: { key: bw.route_key, title: i.title, prio: i.priority || '', complaints: i.complaints ?? null, url: i.url || '' } },
        );
      }
      generation = { name: bw.vehicle, recalls: bw.recall_count ?? null, tsbs: bw.tsb_count ?? null, issues, dossierUrl: bw.handoff?.dossier_url || '' };
      trace.push(`BoltWiki: ${bw.vehicle} — ${bw.recall_count} recall(s), ${bw.tsb_count} TSB(s) per generation, ${issues.length} reported issue(s) → Donor→IN_GENERATION→Generation→REPORTED_ISSUE`);
    } else {
      trace.push('BoltWiki: no generation match');
    }
  } catch (err) {
    trace.push(`BoltWiki: ${err.message}`);
  }

  // 5. Pricing: reuse fresh graph PriceSignals when this VIN was priced
  //    recently (3-day TTL, same as the pull-sheet cache) — no repeat eBay
  //    searches. Otherwise run the live pull sheet and persist the signals.
  const PRICE_TTL_MS = 3 * 24 * 60 * 60 * 1000;
  const cutoff = new Date(Date.now() - PRICE_TTL_MS).toISOString();
  const donorParts = rows(
    await graph.query(
      `MATCH (d:DonorCar {vin: $vin})-[:HAS_PART]->(p:Part) RETURN p.name AS part`,
      { params: { vin } },
    ),
  ).map((r) => r.part);
  const freshSignals = rows(
    await graph.query(
      `MATCH (d:DonorCar {vin: $vin})-[:HAS_PART]->(p:Part)-[:HAS_PRICE_SIGNAL]->(s:PriceSignal {vin: $vin})
       WHERE s.checked_at > $cutoff
       RETURN p.name AS part, s.score AS score, s.p25 AS p25, s.p75 AS p75, s.checked_at AS checked_at
       ORDER BY s.checked_at DESC`,
      { params: { vin, cutoff } },
    ),
  );
  const signalByPart = {};
  for (const s of freshSignals) signalByPart[s.part] ??= s; // latest wins
  let pricing = donorParts.length > 0 && donorParts.every((p) => signalByPart[p]) ? 'memory' : 'live';

  const decisions = [];
  const topPulls = [];
  if (pricing === 'memory') {
    await graph.query(
      `MATCH (d:DonorCar {vin: $vin}) UNWIND $rows AS r
       MATCH (d)-[:HAS_PART]->(p:Part {name: r.part})
       MERGE (dec:Decision {vin: $vin, part: r.part})
       SET dec.verdict = r.verdict, dec.at = $at
       MERGE (p)-[:LED_TO_DECISION]->(dec)`,
      { params: { vin, at: new Date().toISOString(), rows: donorParts.map((part) => ({ part, verdict: signalByPart[part].score >= PULL_SCORE_THRESHOLD ? 'PULL' : 'SKIP' })) } },
    );
    trace.push(`0 live searches — ${donorParts.length} part(s) priced from graph memory (signals fresh as of ${cutoff.slice(0, 10)})`);
    for (const part of donorParts) {
      const s = signalByPart[part];
      const verdict = s.score >= PULL_SCORE_THRESHOLD ? 'PULL' : 'SKIP';
      decisions.push({ part, verdict, score: s.score, p25: s.p25, p75: s.p75 });
      if (verdict === 'PULL' && topPulls.length < 3) topPulls.push(part);
      trace.push(`Decision(${part}) = ${verdict} via graph memory PriceSignal{score:${s.score}}`);
    }
  } else {
    const sheet = await tp.getPullSheet(vehicle);
    const liveParts = sheet.parts || [];
    if (!liveParts.length && donorParts.length) {
      // Live pull sheet came back empty — fall back to the freshest graph
      // signals instead of showing nothing.
      pricing = 'memory-stale';
      const stale = rows(
        await graph.query(
          `MATCH (d:DonorCar {vin: $vin})-[:HAS_PART]->(p:Part)-[:HAS_PRICE_SIGNAL]->(s:PriceSignal)
           RETURN p.name AS part, s.score AS score, s.p25 AS p25, s.p75 AS p75, s.checked_at AS checked_at
           ORDER BY s.checked_at DESC`,
          { params: { vin } },
        ),
      );
      const staleByPart = {};
      for (const s of stale) staleByPart[s.part] ??= s;
      const covered = donorParts.filter((p) => staleByPart[p]);
      trace.push(`live pull sheet returned 0 parts — fell back to ${covered.length} stale graph signal(s)`);
      for (const part of covered) {
        const s = staleByPart[part];
        const verdict = s.score >= PULL_SCORE_THRESHOLD ? 'PULL' : 'SKIP';
        decisions.push({ part, verdict, score: s.score, p25: s.p25, p75: s.p75 });
        if (verdict === 'PULL' && topPulls.length < 3) topPulls.push(part);
        trace.push(`Decision(${part}) = ${verdict} via stale graph PriceSignal{score:${s.score}}`);
      }
    }
    for (const part of liveParts) {
      const verdict = part.score >= PULL_SCORE_THRESHOLD ? 'PULL' : 'SKIP';
      const cached = priorByPart[part.part_name];
      await graph.query(
        `MATCH (d:DonorCar {vin: $vin})
         MERGE (p:Part {name: $part})
         MERGE (d)-[:HAS_PART]->(p)
         CREATE (s:PriceSignal {vin: $vin, p25: $p25, p75: $p75, listings: $listings, score: $score, checked_at: $at})
         CREATE (p)-[:HAS_PRICE_SIGNAL]->(s)
         MERGE (dec:Decision {vin: $vin, part: $part})
         SET dec.verdict = $verdict, dec.cached = $cached, dec.at = $at
         MERGE (p)-[:LED_TO_DECISION]->(dec)`,
        {
          params: {
            vin,
            part: part.part_name,
            p25: part.price_low, p75: part.price_high,
            listings: part.listing_count, score: part.score,
            verdict, cached: cached || null, at: new Date().toISOString(),
          },
        },
      );
      decisions.push({ part: part.part_name, verdict, score: part.score, p25: part.price_low, p75: part.price_high });
      if (verdict === 'PULL' && topPulls.length < 3) topPulls.push(part.part_name);
      trace.push(`Decision(${part.part_name}) = ${verdict} via Part→HAS_PRICE_SIGNAL→PriceSignal{score:${part.score}}`);
    }
    if (liveParts.length) trace.push(`${liveParts.length} part(s) priced live — PriceSignals persisted to graph`);
  }

  // 6. Sell-through stays on-demand (extra API calls): only for top PULLs.
  if (sellThrough) {
    for (const part of topPulls) {
      const st = await tp.checkSellThrough(vehicle, part);
      await graph.query(
        `MATCH (d:DonorCar {vin: $vin})-[:HAS_PART]->(p:Part {name: $part})
         CREATE (p)-[:SELL_THROUGH]->(:SellSignal {note: $note, at: $at})`,
        { params: { vin, part, note: st.note || '', at: new Date().toISOString() } },
      );
      trace.push(`SellSignal(${part}): ${st.note || 'no signal'}`);
    }
  }

  // 6b. OEM part numbers from factory service manuals (CHARM, model years 1982-2013).
  //     Fail-soft: a slow or missing answer never blocks the report.
  const oem = [];
  if (topPulls.length && Number(ModelYear) >= 1982 && Number(ModelYear) <= 2013) {
    const withTimeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);
    const found = await Promise.allSettled(
      topPulls.map((part) => withTimeout(tp.charmLookup(part, { year: ModelYear, make: Make, model: Model }), 8000)),
    );
    for (let i = 0; i < topPulls.length; i++) {
      const part = topPulls[i];
      if (found[i].status !== 'fulfilled') {
        trace.push(`CHARM(${part}): ${found[i].reason?.message || 'failed'}`);
        continue;
      }
      const seen = new Set();
      const numbers = [];
      for (const n of found[i].value?.results?.part_numbers || []) {
        if (!n.number || n.matches_query === false || seen.has(n.number)) continue;
        seen.add(n.number);
        numbers.push({ number: n.number, component: n.component || n.part_name || '', list_price: n.oem_list_price_usd ?? null, source: n.source || '' });
        if (numbers.length >= 4) break;
      }
      for (const n of numbers) {
        await graph.query(
          `MATCH (d:DonorCar {vin: $vin})-[:HAS_PART]->(p:Part {name: $part})
           MERGE (pn:PartNumber {number: $number})
           SET pn.part = $part, pn.component = $component, pn.oem_list_price = $price, pn.source = 'CHARM'
           MERGE (p)-[:HAS_OEM_NUMBER]->(pn)`,
          { params: { vin, part, number: n.number, component: n.component, price: n.list_price } },
        );
      }
      if (numbers.length) oem.push({ part, numbers });
      trace.push(`CHARM(${part}): ${numbers.length} OEM number(s) from factory manual → Part→HAS_OEM_NUMBER→PartNumber`);
    }
  } else if (topPulls.length) {
    trace.push(`CHARM skipped: model year ${ModelYear} outside 1982-2013 coverage`);
  }

  // 7. Cross-donor reach: shared Part nodes reveal the other donors
  //    carrying the same part — broadens who a pulled part can sell to.
  const pullParts = decisions.filter((d) => d.verdict === 'PULL').map((d) => d.part);
  let sharedParts = [];
  if (pullParts.length) {
    const shared = rows(
      await graph.query(
        `MATCH (d:DonorCar {vin: $vin})-[:HAS_PART]->(p:Part)<-[:HAS_PART]-(o:DonorCar)
         WHERE o.vin <> $vin AND p.name IN $parts
         RETURN p.name AS part, o.year AS year, o.make AS make, o.model AS model`,
        { params: { vin, parts: pullParts } },
      ),
    );
    const byPart = {};
    for (const r of shared) (byPart[r.part] ??= []).push(`${r.year} ${r.make} ${r.model}`.trim());
    sharedParts = pullParts.filter((p) => byPart[p]).map((p) => ({ part: p, donors: [...new Set(byPart[p])] }));
    if (sharedParts.length) trace.push(`Cross-donor reach: ${sharedParts.length} PULL part(s) also appear on ${[...new Set(shared.flatMap((s) => byPart[s.part] ?? []))].length} other donor(s)`);
  }

  return { vin, vehicle, openRecalls: openRecalls.length, similarDonors: similar.length, pricing, decisions, sharedParts, oem, platform, generation, trace };
}

// CLI-friendly printout: verdict table, then the decision trace.
export function printReport(report) {
  console.log(`
Donor: ${report.vehicle} (${report.vin})`);
  console.log(`Open recalls: ${report.openRecalls} | Similar donors consulted: ${report.similarDonors} | Pricing: ${report.pricing}
`);
  console.log('PART'.padEnd(42) + 'VERDICT'.padEnd(8) + 'SCORE'.padEnd(7) + 'P25-P75');
  console.log('-'.repeat(80));
  for (const d of report.decisions) {
    console.log(
      d.part.padEnd(42).slice(0, 42) +
        d.verdict.padEnd(8) +
        String(d.score).padEnd(7) +
        `$${d.p25 ?? '?'}-$${d.p75 ?? '?'}`,
    );
  }
  console.log('\nDecision trace:');
  for (const t of report.trace) console.log('  ' + t);
  console.log();
}
