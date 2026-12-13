"""
Collect a short AIS snapshot from AISStream.io (free API key) into data/raw/ais_positions.jsonl.

AISStream is a WebSocket feed and does not allow browser connections, and Vercel functions
cannot hold a socket open, so Bathym samples it offline (GitHub Actions cron) and
preprocess.py turns the sample into data/vessels.json and data/traffic-density.json.

  AISSTREAM_API_KEY=... python scripts/ais_snapshot.py --minutes 10
"""

import argparse
import asyncio
import json
import os
import sys
import time
from pathlib import Path

RAW = Path(__file__).resolve().parent.parent / "data" / "raw"


async def collect(key: str, minutes: float, out: Path) -> int:
    try:
        import websockets
    except ImportError:
        sys.exit("pip install websockets")
    sub = {
        "APIKey": key,
        "BoundingBoxes": [[[-90, -180], [90, 180]]],
        "FilterMessageTypes": ["PositionReport"],
    }
    n, deadline = 0, time.time() + minutes * 60
    out.parent.mkdir(parents=True, exist_ok=True)
    with out.open("w", encoding="utf-8") as fh:
        async with websockets.connect("wss://stream.aisstream.io/v0/stream") as ws:
            await ws.send(json.dumps(sub))
            while time.time() < deadline:
                try:
                    raw = await asyncio.wait_for(ws.recv(), timeout=30)
                except asyncio.TimeoutError:
                    continue
                msg = json.loads(raw)
                if msg.get("MessageType") != "PositionReport":
                    continue
                meta, pr = msg["MetaData"], msg["Message"]["PositionReport"]
                lat, lon = meta.get("latitude"), meta.get("longitude")
                if lat is None or lon is None or abs(lat) > 90 or abs(lon) > 180:
                    continue
                fh.write(json.dumps({
                    "mmsi": meta["MMSI"], "name": (meta.get("ShipName") or "").strip(),
                    "lat": lat, "lon": lon, "sog": pr.get("Sog"), "cog": pr.get("Cog"),
                    "t": meta.get("time_utc"),
                }) + "\n")
                n += 1
    return n


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--minutes", type=float, default=10)
    args = ap.parse_args()
    key = os.environ.get("AISSTREAM_API_KEY")
    if not key:
        print("AISSTREAM_API_KEY not set; skipping AIS snapshot (preprocess will simulate vessels)")
        return
    n = asyncio.run(collect(key, args.minutes, RAW / "ais_positions.jsonl"))
    print(f"collected {n} position reports")


if __name__ == "__main__":
    main()
