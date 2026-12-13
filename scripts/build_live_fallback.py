"""
Build data/live-fallback.json: a simulated fleet sailing real sea lanes, used by the
Live Vessel Overview when no live AIS feed is available (no key, rate-limited, timeout).

Standalone and additive: it only reads data/sea-graph.json and data/ports.json (written by
preprocess.py) and reuses preprocess.py's Router; it changes nothing else.

  python scripts/build_live_fallback.py
"""

import json
import math
import random
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from preprocess import DATA, DEFAULT_BLOCKED, HUBS, Router, haversine_km  # noqa: E402

N_LANES = 160
N_VESSELS = 1100
SEED = 2030


def simplify(pts, min_km=25.0):
    """Drop vertices closer than min_km to the previous kept one (keeps endpoints)."""
    out = [pts[0]]
    for p in pts[1:-1]:
        if haversine_km(out[-1], p) >= min_km:
            out.append(p)
    out.append(pts[-1])
    return out


def main():
    graph = json.loads((DATA / "sea-graph.json").read_text(encoding="utf-8"))
    ports = {p[0]: p for p in json.loads((DATA / "ports.json").read_text(encoding="utf-8"))["ports"]}
    router = Router(graph)
    rng = random.Random(SEED)

    hubs = [(c, w, ports[c]) for c, w in HUBS.items() if c in ports]
    pairs = [(a, b, a[1] * b[1]) for i, a in enumerate(hubs) for b in hubs[i + 1:]]
    total = sum(w for _, _, w in pairs)

    chosen = {}
    while len(chosen) < N_LANES:
        r = rng.random() * total
        for a, b, w in pairs:
            r -= w
            if r <= 0:
                chosen[(a[0], b[0])] = (a, b, w)
                break

    lanes = []
    for (ca, cb), (a, b, w) in chosen.items():
        src = router.nearest(a[2][3], a[2][4])
        dst = router.nearest(b[2][3], b[2][4])
        dist, prev = router.sssp(src, DEFAULT_BLOCKED)
        if dst not in dist:
            continue
        coords = []
        node = dst
        chain = []
        while node in prev:
            u, ei = prev[node]
            pts = router.edge_coords(ei)
            if graph["edges"][ei][0] != u:  # edge stored v->u relative to travel
                pts = pts[::-1]
            chain.append(pts)
            node = u
        for pts in reversed(chain):
            coords += pts if not coords else pts[1:]
        if len(coords) < 2:
            continue
        coords = simplify([[a[2][3], a[2][4]]] + coords + [[b[2][3], b[2][4]]])
        # unwrap longitudes so interpolation never jumps across the antimeridian
        un, off = [coords[0]], 0.0
        for p, q in zip(coords, coords[1:]):
            d = q[0] - p[0]
            off += -360 if d > 180 else 360 if d < -180 else 0
            un.append([q[0] + off, q[1]])
        lanes.append({
            "from": a[2][1], "to": b[2][1], "weight": w,
            "path": [[round(x, 3), round(y, 3)] for x, y in un],
        })

    types = [("container", 0.34, (16, 21)), ("tanker", 0.26, (11, 15)), ("bulk", 0.24, (11, 14)),
             ("general cargo", 0.08, (10, 15)), ("lng", 0.04, (16, 19)), ("ro-ro", 0.04, (16, 20))]
    lw = [l["weight"] for l in lanes]
    vessels = []
    for k in range(N_VESSELS):
        li = rng.choices(range(len(lanes)), lw)[0]
        t = rng.choices(types, [x[1] for x in types])[0]
        vessels.append({
            "id": f"SIM-{k:04d}",
            "name": f"SIM-{k:04d}",
            "type": t[0],
            "lane": li,
            "phase": round(rng.random(), 4),      # start position as a fraction of the lane
            "sog": round(rng.uniform(*t[2]), 1),  # knots
        })

    out = {
        "source": "simulated fleet on modelled sea lanes (fallback when live AIS is unavailable)",
        "lanes": lanes,
        "vessels": vessels,
    }
    path = DATA / "live-fallback.json"
    path.write_text(json.dumps(out, separators=(",", ":")), encoding="utf-8")
    print(f"wrote {path.name}: {len(lanes)} lanes, {len(vessels)} vessels, {path.stat().st_size // 1024} KiB")


if __name__ == "__main__":
    main()
