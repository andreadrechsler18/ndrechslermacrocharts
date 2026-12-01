"""
Calendar-aware data pipeline runner.

Reads config/release_calendar.json and only runs fetchers for
datasets that have a release today AND whose release time has passed.
Each source is fetched ~5 minutes after its official release time.

Release times (all Eastern Time):
  BLS (Employment/PPI)  - 8:30 AM ET
  BEA (NIPA/GDP)        - 8:30 AM ET
  Fed NY/Philly         - 8:30 AM ET
  FRED (Ind. Production) - 9:15 AM ET
  Census (M3, Constr.)  - 10:00 AM ET
  Fed Richmond          - 10:00 AM ET
  Fed Dallas            - 11:30 AM ET (10:30 AM CT)
  Fed KC                - 12:00 PM ET (11:00 AM CT)
"""

import os
import sys
import json
import time
from datetime import datetime, timezone, timedelta
from zoneinfo import ZoneInfo

sys.path.insert(0, os.path.dirname(__file__))
from utils import CONFIG_DIR

import fetch_ces
import fetch_nipa
import fetch_m3
import fetch_qss
import fetch_qss_advance
import fetch_construction
import fetch_wholesale
import fetch_fred
import fetch_unemployment
import fetch_ppi
import fetch_ppi_commodity
import fetch_fed_surveys
import fetch_chicago_fed
import fetch_jolts
import post_process

ET = ZoneInfo("America/New_York")

# Map calendar keys to (release_hour, release_minute, fetchers)
# Release times are in Eastern Time (handles EST/EDT automatically)
FETCHER_MAP = {
    "bls": {
        "release_time": (8, 30),
        "fetchers": [
            ("CES Employment Data", fetch_ces.run),
            ("Unemployment by Industry", fetch_unemployment.run),
        ],
    },
    "bls_ppi": {
        "release_time": (8, 30),
        "fetchers": [
            ("PPI by Industry", fetch_ppi.run),
            ("PPI by Commodity", fetch_ppi_commodity.run),
        ],
    },
    "bea": {
        "release_time": (8, 30),
        "fetchers": [
            ("NIPA Tables", fetch_nipa.run),
        ],
    },
    "census_m3": {
        "release_time": (10, 0),
        "fetchers": [
            ("M3 Survey", fetch_m3.run),
        ],
    },
    "census_construction": {
        "release_time": (10, 0),
        "fetchers": [
            ("Construction Spending", fetch_construction.run),
        ],
    },
    "census_wholesale": {
        "release_time": (10, 0),
        "fetchers": [
            ("Monthly Wholesale Trade", fetch_wholesale.run),
        ],
    },
    "census_qss": {
        "release_time": (10, 0),
        "fetchers": [
            ("Quarterly Services Survey", fetch_qss.run),
            # Pull the Advance (NSA) side too — on Advance-release days the
            # main QSS API has only NSA for industry breakdowns; on Full
            # days both are present and the merge is a no-op.
            ("QSS Advance (NSA)", fetch_qss_advance.fetch_qss_advance),
        ],
    },
    "census_qss_advance": {
        "release_time": (10, 0),
        "fetchers": [
            ("QSS Advance (NSA)", fetch_qss_advance.fetch_qss_advance),
        ],
    },
    # BLS publishes JOLTS totals at 10:00 AM ET but industry breakdowns
    # arrive 30-90 minutes later. Catch both: once right at release time,
    # and a second sweep at 12:05 PM ET to pick up late-arriving industry
    # series. write_json's no-op guard skips the commit if nothing changed.
    "jolts_late": {
        "release_time": (12, 0),
        "fetchers": [
            ("JOLTS (late industry data)", fetch_jolts.run),
        ],
    },
    "fred_ip": {
        "release_time": (9, 15),
        "fetchers": [
            ("Industrial Production", fetch_fred.run),
        ],
    },
    "fed_ny": {
        "release_time": (8, 30),
        "fetchers": [
            ("Fed Regional Surveys", fetch_fed_surveys.run),
        ],
    },
    "fed_ny_svc": {
        "release_time": (8, 30),
        "fetchers": [
            ("Fed Regional Surveys", fetch_fed_surveys.run),
        ],
    },
    "fed_philly": {
        "release_time": (8, 30),
        "fetchers": [
            ("Fed Regional Surveys", fetch_fed_surveys.run),
        ],
    },
    "fed_philly_svc": {
        "release_time": (8, 30),
        "fetchers": [
            ("Fed Regional Surveys", fetch_fed_surveys.run),
        ],
    },
    "fed_richmond": {
        "release_time": (10, 0),
        "fetchers": [
            ("Fed Regional Surveys", fetch_fed_surveys.run),
        ],
    },
    "fed_richmond_svc": {
        "release_time": (10, 0),
        "fetchers": [
            ("Fed Regional Surveys", fetch_fed_surveys.run),
        ],
    },
    "fed_dallas": {
        "release_time": (11, 30),
        "fetchers": [
            ("Fed Regional Surveys", fetch_fed_surveys.run),
        ],
    },
    "fed_dallas_svc": {
        "release_time": (11, 30),
        "fetchers": [
            ("Fed Regional Surveys", fetch_fed_surveys.run),
        ],
    },
    "fed_kc": {
        "release_time": (12, 0),
        "fetchers": [
            ("Fed Regional Surveys", fetch_fed_surveys.run),
        ],
    },
    "fed_kc_svc": {
        "release_time": (12, 0),
        "fetchers": [
            ("Fed Regional Surveys", fetch_fed_surveys.run),
        ],
    },
    "fed_chicago": {
        "release_time": (10, 0),
        "fetchers": [
            ("Chicago Fed Survey (CFSEC)", fetch_chicago_fed.run),
        ],
    },
    "jolts": {
        "release_time": (10, 0),
        "fetchers": [
            ("JOLTS", fetch_jolts.run),
        ],
    },
}

# Minutes to wait after release time before fetching
FETCH_DELAY_MINUTES = 5


def load_calendar():
    path = os.path.join(CONFIG_DIR, 'release_calendar.json')
    if not os.path.exists(path):
        print(f"WARNING: {path} not found. Run fetch_calendar.py first.")
        return None
    with open(path) as f:
        return json.load(f)


def get_ready_fetchers(calendar):
    """Return fetchers for datasets releasing today whose release time has passed."""
    now_et = datetime.now(ET)
    today = now_et.strftime('%Y-%m-%d')
    current_time = (now_et.hour, now_et.minute)
    schedules = calendar.get("schedules", {})
    fetchers = []
    seen_funcs = set()
    skipped = []

    # Build iteration list: calendar entries PLUS any FETCHER_MAP keys
    # that end in "_late" and should reuse a base key's release-day calendar
    # (e.g. jolts_late reuses jolts's dates but runs at a later release_time).
    iteration = dict(schedules)
    for fm_key in FETCHER_MAP:
        if fm_key.endswith("_late"):
            base = fm_key[:-len("_late")]
            if base in schedules and fm_key not in iteration:
                iteration[fm_key] = schedules[base]

    for cal_key, dates in iteration.items():
        if today in dates and cal_key in FETCHER_MAP:
            entry = FETCHER_MAP[cal_key]
            rh, rm = entry["release_time"]
            fetch_after = (rh, rm + FETCH_DELAY_MINUTES)
            # Handle minute overflow
            if fetch_after[1] >= 60:
                fetch_after = (fetch_after[0] + 1, fetch_after[1] - 60)

            if current_time >= fetch_after:
                for name, func in entry["fetchers"]:
                    # Deduplicate: skip if same function already queued
                    # (e.g. fetch_fed_surveys.run shared across multiple calendar keys)
                    if func not in seen_funcs:
                        fetchers.append((name, func))
                        seen_funcs.add(func)
            else:
                for name, _ in entry["fetchers"]:
                    skipped.append((name, f"{rh}:{rm:02d} AM ET"))

    return fetchers, skipped, today


def run():
    calendar = load_calendar()
    if not calendar:
        print("No calendar found - running full pipeline as fallback")
        import fetch_all
        return fetch_all.run()

    fetchers, skipped, today = get_ready_fetchers(calendar)
    now_et = datetime.now(ET)

    print("=" * 60)
    print(f"NewCo Charts - Scheduled Update ({today})")
    print(f"  Current time: {now_et.strftime('%I:%M %p %Z')}")
    print("=" * 60)

    if skipped:
        print(f"\nWaiting on {len(skipped)} source(s) (not yet released):")
        for name, release_time in skipped:
            print(f"  - {name} (releases at {release_time})")

    if not fetchers:
        if not skipped:
            print(f"\nNo data releases scheduled for {today}. Nothing to do.")
            # Show next upcoming releases
            schedules = calendar.get("schedules", {})
            upcoming = []
            for key, dates in schedules.items():
                future = [d for d in dates if d > today]
                if future:
                    upcoming.append((future[0], key))
            upcoming.sort()
            if upcoming:
                print("\nNext upcoming releases:")
                for date, key in upcoming[:5]:
                    print(f"  {date}: {key}")
        else:
            print("\nNo sources ready yet. Will run on next scheduled trigger.")
        return True

    print(f"\n{len(fetchers)} fetcher(s) to run today:")
    for name, _ in fetchers:
        print(f"  - {name}")

    total_start = time.time()
    errors = []

    for name, func in fetchers:
        print(f"\n{'-' * 40}")
        print(f"> {name}")
        print(f"{'-' * 40}")
        start = time.time()
        try:
            func()
            elapsed = time.time() - start
            print(f"  Done in {elapsed:.1f}s")
        except Exception as e:
            elapsed = time.time() - start
            print(f"  ERROR after {elapsed:.1f}s: {e}")
            errors.append((name, str(e)))

    # Always run post-processing if any fetcher ran
    print(f"\n{'-' * 40}")
    print(f"> Post-processing")
    print(f"{'-' * 40}")
    try:
        post_process.run()
    except Exception as e:
        print(f"  Post-processing ERROR: {e}")
        errors.append(("Post-processing", str(e)))

    total_elapsed = time.time() - total_start
    print(f"\n{'=' * 60}")
    print(f"Done in {total_elapsed:.1f}s")
    if errors:
        print(f"  {len(errors)} errors:")
        for name, err in errors:
            print(f"    - {name}: {err}")
    print(f"{'=' * 60}")

    return len(errors) == 0


if __name__ == "__main__":
    success = run()
    sys.exit(0 if success else 1)
