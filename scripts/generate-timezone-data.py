import json
import sys
from pathlib import Path
from zoneinfo import _zoneinfo


def offset(info):
    return int(info.utcoff.total_seconds())


def main():
    source = Path(sys.argv[1])
    version = (source.parent / "version").read_text().strip()
    start = -62167219200
    cycle = 13569465600
    cycle_length = 146097 * 86400
    end = cycle + cycle_length
    zones, tables, known = {}, [], {}

    for path in sorted(source.rglob("*")):
        if not path.is_file():
            continue
        with path.open("rb") as stream:
            if stream.read(4) != b"TZif":
                continue
            stream.seek(0)
            zone = _zoneinfo.ZoneInfo.from_file(stream)
        name = path.relative_to(source).as_posix()
        initial = offset(zone._tti_before) if zone._tti_before is not None else None
        changes = list(zip(zone._trans_utc, map(offset, zone._ttinfos)))
        last = zone._trans_utc[-1] if zone._trans_utc else None
        tail = zone._tz_after
        if hasattr(tail, "transitions"):
            assert last is None or last < cycle, name
            standard, daylight = offset(tail.std), offset(tail.dst)
            if last is None:
                initial = offset(tail._get_trans_info_fromutc(start, 0)[0])
            for year in range(-1, 3201):
                first, second = tail.transitions(year)
                if year >= 2800:
                    previous = tail.transitions(year - 400)
                    assert (first - cycle_length, second - cycle_length) == previous, name
                for instant, value in ((int(first - standard), daylight), (int(second - daylight), standard)):
                    if (last is None or instant > last) and start <= instant < end:
                        changes.append((instant, value))
        elif initial is None:
            initial = offset(tail)

        table = []
        for instant, value in sorted(changes):
            if instant < start:
                initial = value
            elif instant < end and value != (table[-1] if table else initial):
                table.extend((instant, value))
        assert initial is not None, name
        table.insert(0, initial)
        key = tuple(table)
        index = known.get(key)
        if index is None:
            index = len(tables)
            known[key] = index
            tables.append(table)
        zones[name] = index

    json.dump({"version": version, "cycle": cycle, "cycleLength": cycle_length, "zones": zones, "tables": tables},
              sys.stdout, separators=(",", ":"))


if __name__ == "__main__":
    main()
