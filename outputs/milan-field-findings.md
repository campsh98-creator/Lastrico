# Milan field evidence: 27 November

The supplied trace contains 681 GPS fixes and three recorded route versions. Offline replay of the existing tile scoring reproduces all reported totals: first route 25 m confirmed stone / 0 m unknown; first reroute 25 / 0; second reroute 128 / 365. The journey objective remains `safe` in all three records; the displayed fallback changes to `fast` in the final one. This trace does not prove the stored objective was lost.

Via Giuseppe Ripamonti is matched on the first reroute to OSM ways 286801535, 289838478, 46661922 and 286801530, about 148 m combined. Both archived source data and compiled tiles classify these as asphalt. The user reports cobblestones, so this is a source disagreement to resolve, not evidence of a missing material normalization. The exact observation was not geotagged. The import fixture under `data/evidence/milan-ripamonti-pending.json` records six individual OSM edges as tentative locations, keeps status pending, and explicitly avoids treating GPS geometry as surface verification. These records must not silently become verified street corrections.

The Corso Lodi part of the recorded routes matches a lateral carriageway: approximately 116 m on OSM `concrete:plates` (way 37869609) and 191 m on asphalt. A blanket prohibition or surface override based on the street name would incorrectly penalize separate carriageways. The OSM material tags may still disagree with the physical condition; fresh localized evidence is needed to establish that.

The last candidate pool contains no route with less known stone than the 128 m fallback. One candidate has 133 m stone and 64 m unknown, versus 128 m stone and 365 m unknown on the selected route, at +78 seconds. Choosing it would exchange more known stone for less uncertainty; it is not a measured anti-pave improvement. The diagnostic script evaluates all avoidance levels because the trace does not record the actual preference/time cap. No live provider search or new road survey has been performed.

Reproduce the private-input audit locally:

```
node scripts/audit-milan-field-evidence.mjs outputs/private-field-trace.json outputs/milan-field-audit.json
```

The output contains aggregate public-road matches and candidate metrics only. Keep the input trace private and out of commits. The sanitized test fixture contains candidate metrics without GPS geometry, origin or destination.
