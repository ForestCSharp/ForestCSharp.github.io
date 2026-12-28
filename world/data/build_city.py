# /// script
# requires-python = ">=3.11"
# dependencies = ["duckdb", "mapbox-earcut", "numpy", "shapely>=2"]
# ///
"""Build ../city.bin.gz, the map of Chicago that city.blood reads.

    uv run build_city.py [CACHE_DIR]

Footprints, parts, water, parks, trees, streets and rail: OpenStreetMap (ODbL).
Heights, best first: OpenStreetMap, USGS LiDAR through Overture Maps, floor counts from
OpenStreetMap or the City of Chicago, Microsoft's estimates through Overture Maps.

The file is little-endian 16-bit words. x is east and z is south of ORIGIN, in STEP metres.
    header   total vertices the meshes expand to, as two words (low, high)
    ground   1, kind, step in decimetres, n, n points, t, 3t indices
    solid    2, style, colour, base dm, top dm, flags, rings, then for each ring n and n points;
             flags & 1: a top in dm for each point; flags & 2: rises to a point, so no roof;
             flags & 4: the roof is a fan of the only ring, else t and 3t indices
    trees    3, n, n points
    ribbon   4, kind, width in 0.1 m, half the road in 0.1 m, one-way, n, n points
    end      0
Every point after the first in a record is the difference from the one before.
"""
import collections, gzip, json, math, pathlib, re, sys, urllib.parse, urllib.request

import duckdb
import mapbox_earcut as earcut
import numpy as np
import shapely
from shapely.geometry import LineString, MultiPolygon, Point, Polygon, box
from shapely.ops import linemerge, polygonize, split, unary_union

SOUTH, WEST, NORTH, EAST = 41.848, -87.668, 41.926, -87.590
ORIGIN = 41.885, -87.625
# How far out build_blocks.py goes.
RING = 41.808, -87.722, 41.962, -87.570
OVERTURE = "2026-12-16.0"
STEP = 0.2

# Keep in step with city.blood and the shader.
WATER, STREET, PARK, PAVED, SAND, RAIL, FAR = range(7)
MASONRY, GLASS, PLAIN, SEARS, REGIS = 2, 3, 4, 5, 7

cache = pathlib.Path(sys.argv[1] if len(sys.argv) > 1 else ".cache")
cache.mkdir(exist_ok=True)


# Download

def overpass(name, query, out="geom", bounds=(SOUTH, WEST, NORTH, EAST)):
    path = cache / f"{name}.json"
    if not path.exists():
        text = f"[out:json][timeout:140][bbox:{",".join(map(str, bounds))}];({query});out {out} qt;"
        request = urllib.request.Request("https://overpass-api.de/api/interpreter",
            urllib.parse.urlencode({"data": text}).encode(), {"User-Agent": "city-model-build/1.0"})
        path.write_bytes(urllib.request.urlopen(request, timeout=180).read())
    return json.loads(path.read_text())["elements"]


def overture_heights():
    """OpenStreetMap id -> (height, who measured it)."""
    path = cache / "ov.json"
    if not path.exists():
        db = duckdb.connect()
        db.execute("install httpfs; load httpfs; set s3_region='us-west-2'; set s3_url_style='path'")
        db.execute(f"""copy (select height, to_json(sources) as src from read_parquet(
            's3://overturemaps-us-west-2/release/{OVERTURE}/theme=buildings/type=building/*', hive_partitioning=1)
            where bbox.xmin > {WEST} and bbox.xmax < {EAST} and bbox.ymin > {SOUTH} and bbox.ymax < {NORTH})
            to '{path}' (format json)""")
    found = {}
    for line in path.read_text().splitlines():
        row = json.loads(line)
        sources = row["src"] if isinstance(row["src"], list) else json.loads(row["src"])
        by = next((s["dataset"] for s in sources if s["property"] == "/properties/height"), None)
        for s in sources:
            if s["dataset"] == "OpenStreetMap" and s["property"] == "" and by:
                found[s["record_id"].split("@")[0]] = row["height"], by
    return found


def city_storeys():
    path = cache / "city.json"
    if not path.exists():
        query = urllib.parse.urlencode({"$select": "bldg_id,stories",
            "$where": f"within_box(the_geom,{NORTH},{WEST},{SOUTH},{EAST})", "$limit": 60000})
        path.write_bytes(urllib.request.urlopen(f"https://data.cityofchicago.org/resource/syp8-uezg.json?{query}", timeout=200).read())
    return {row["bldg_id"]: float(row.get("stories") or 0) for row in json.loads(path.read_text())}


# Geometry, in metres from ORIGIN

EAST_METRES = 111320 * math.cos(math.radians(ORIGIN[0]))
SOUTH_METRES = -111132


def metres(points):
    return [((p["lon"] - ORIGIN[1]) * EAST_METRES, (p["lat"] - ORIGIN[0]) * SOUTH_METRES) for p in points if p]


def valid(shape):
    return shape if shape.is_valid else shapely.make_valid(shape)


def polygons(shape):
    """The polygons in any shape."""
    if shape.geom_type == "Polygon":
        return [shape] if shape.area > 0 else []
    return [p for part in getattr(shape, "geoms", []) for p in polygons(part)]


def area(element):
    if element["type"] == "way":
        points = metres(element.get("geometry", []))
        if len(points) < 4 or points[0] != points[-1]:
            return Polygon()
        return valid(Polygon(points))
    rings = {"outer": [], "inner": []}
    for m in element.get("members", []):
        if m["type"] == "way" and len(m.get("geometry", [])) > 1:
            rings["inner" if m["role"] == "inner" else "outer"].append(LineString(metres(m["geometry"])))
    def close(lines):
        return unary_union(list(polygonize(unary_union(lines)))) if lines else Polygon()
    return valid(close(rings["outer"]).difference(close(rings["inner"])))


def square(south, west, north, east):
    (x0, z0), (x1, z1) = metres([{"lat": south, "lon": west}, {"lat": north, "lon": east}])
    return box(x0, z1, x1, z0)


def tags(element):
    return element.get("tags", {})


def number(text):
    found = re.match(r"\s*([\d.]+)", text or "")
    return float(found[1]) if found else 0.0


# Write

words, expanded = [], 0


def put(*values):
    words.extend(int(v) & 0xFFFF for v in values)


def put_points(points, step, last=(0, 0)):
    for x, z in points:
        here = round(x / step), round(z / step)
        move = here[0] - last[0], here[1] - last[1]
        assert max(map(abs, move)) < 32768, "too far apart for 16 bits"
        put(*move)
        last = here
    return last


def rings_of(shape):
    return [list(r.coords)[:-1] for r in [shape.exterior, *shape.interiors]]


def triangles(rings):
    points = np.array([p for r in rings for p in r])
    return earcut.triangulate_float64(points, np.cumsum([len(r) for r in rings]).astype(np.uint32)).tolist()


def tiles(shape, tile):
    """Cut `shape` into squares, small enough for 16-bit indices and differences."""
    if shape.is_empty:
        return
    x0, z0, x1, z1 = shape.bounds
    for i in range(math.floor(x0 / tile), math.ceil(x1 / tile)):
        for j in range(math.floor(z0 / tile), math.ceil(z1 / tile)):
            piece = shapely.intersection(shape, box(i * tile, j * tile, (i + 1) * tile, (j + 1) * tile))
            yield from (p for p in polygons(piece) if p.area >= 2)


def ground(shape, kind, step=STEP, tile=700):
    global expanded
    for p in tiles(shape, tile):
        rings = rings_of(p)
        faces = triangles(rings)
        points = [q for r in rings for q in r]
        put(1, kind, round(step * 10), len(points))
        put_points(points, step)
        put(len(faces) // 3, *faces)
        expanded += len(faces)


def rgb555(color):
    r, g, b = color
    return round(r * 31) << 10 | round(g * 31) << 5 | round(b * 31)


def solid(shape, base, top, style, color, slope=None, pointed=False):
    """Extrude a polygon. `slope(x, z)` gives the top of each corner in metres."""
    global expanded
    assert round(top * 10) != 30, "level with the streets, so it would flicker through them"
    for p in polygons(shape):
        rings = [r for r in rings_of(p.normalize()) if len(r) >= 3]
        assert len(rings) <= 64, "city.blood reads 64 rings"
        count = sum(map(len, rings))
        hull = p.convex_hull.area
        fan = len(rings) == 1 and p.area > hull * 0.999
        put(2, style, rgb555(color), round(base * 10), round(top * 10), bool(slope) | pointed << 1 | fan << 2, len(rings))
        last = 0, 0
        for r in rings:
            put(len(r))
            last = put_points(r, STEP, last)
        if slope:
            put(*(round(max(slope(x, z), base) * 10) for r in rings for x, z in r))
        if pointed:
            expanded += count * 3
            continue
        expanded += count * 6
        if fan:
            expanded += (count - 2) * 3
        else:
            faces = triangles(rings)
            put(len(faces) // 3, *faces)
            expanded += len(faces)


# Colours

NAMED = {"black": "#1d1f22", "white": "#e4e2dc", "lightgrey": "#c9c9c6", "lightgray": "#c9c9c6", "grey": "#8c8d8e", "gray": "#8c8d8e",
    "darkgrey": "#55575a", "darkgray": "#55575a", "silver": "#b9bdc1", "brown": "#6e4a35", "red": "#7a2118", "beige": "#d3c6a8",
    "tan": "#c4a982", "blue": "#3d6584", "green": "#4c7463", "yellow": "#c9a951", "maroon": "#5e2a2a"}
# Common brick, face brick, limestone and terracotta.
BRICK = ["#8a5a44", "#7c4a3a", "#9b6a50", "#a5836a", "#6f4638", "#b09a80"]
STONE = ["#b9b0a0", "#a89f90", "#c7c0b2", "#8f8a82", "#9c8f7e", "#75716c"]
PANES = ["#4b6474", "#5d7a88", "#3a4c58", "#6f8790", "#2f3b44", "#52707a"]


def unhex(text):
    return tuple(int(text[i:i + 2], 16) / 255 for i in (1, 3, 5))


def look(t, height, seed, area):
    """Style and colour: as mapped, or typical of a Chicago building this tall."""
    named = t.get("building:colour", "").lower()
    named = NAMED.get(named, named)
    known = unhex(named) if re.fullmatch(r"#[0-9a-f]{6}", named) else None
    material = t.get("building:material", "")
    glass = material in ("glass", "mirror") or (not material and height > 90 and seed % 5 < 3)
    if material == "metal" and area < 120:  # A mast or a tank.
        return PLAIN, known or unhex("#b9bdc1")
    if area < 45 and height < 6:  # A kiosk or a bus shelter.
        return PLAIN, known or unhex("#6d6f6c")
    palette = PANES if glass else STONE if height > 28 or seed % 6 == 0 else BRICK
    return GLASS if glass else MASONRY, known or unhex(palette[seed // 7 % len(palette)])


# Roads

LANE, CENTRE, CROSSING = 7, 8, 9


def ribbon(kind, line, width, half, oneway):
    global expanded
    for part in getattr(line, "geoms", [line]):
        if part.geom_type != "LineString" or part.length < 1:
            continue
        points = list(part.coords)
        put(4, kind, round(width * 10), round(half * 10), oneway, len(points))
        put_points(points, STEP)
        expanded += (len(points) - 1) * 6


def paint_roads(roads, inner):
    """Lane lines and crossings. Lines stop short of a junction, where three or more roads meet."""
    meets = collections.Counter()
    for line, *_ in roads:
        ends = {line.coords[0], line.coords[-1]}
        for p in set(line.coords):
            meets[p] += 1 if p in ends else 2
    for line, width, lanes, oneway, kind in roads:
        fast = kind.startswith(("motorway", "trunk"))
        joints = [p for p in line.coords if meets[p] > 2]
        gap = 3 if fast else 11
        clear = line.intersection(inner)
        if joints:
            clear = clear.difference(unary_union([Point(p).buffer(gap, quad_segs=3) for p in joints]))
        clear = clear.simplify(0.4)
        lanes = max(1, round(lanes))
        for i in range(1, lanes):
            offset = (i - lanes / 2) * width / lanes
            centre = not oneway and abs(offset) < 0.1
            if kind in ("residential", "unclassified") and not centre:
                continue
            ribbon(CENTRE if centre else LANE, shapely.offset_curve(clear, offset) if offset else clear, 0.3 if centre else 0.16, width / 2 if i == lanes // 2 else 0, oneway)
        if fast or kind in ("residential", "unclassified") and width < 7:
            continue
        for p in joints:
            for way in (-1, 1):
                at = line.project(Point(p)) + way * 9
                if not 0.5 < at < line.length - 0.5:
                    continue
                a, b = line.interpolate(at - 0.4), line.interpolate(at + 0.4)
                if not inner.contains(a) or meets[p] < 4:
                    continue
                dx, dz = (b.x - a.x) / 0.8, (b.y - a.y) / 0.8
                h = width / 2 - 0.4
                ribbon(CROSSING, LineString([(a.x - dz * h, a.y + dx * h), (a.x + dz * h, a.y - dx * h)]), 3.0, 0, False)


# Build

def beyond():
    """The ground around the detailed map, out to the haze, and the parks of the ring."""
    found = overpass("ring", 'way[natural=water];relation[natural=water];way[waterway=riverbank];way[leisure~"^(park|golf_course)$"];relation[leisure=park];way[landuse=cemetery];relation[landuse=cemetery];', bounds=RING)
    shapes = [(tags(e), area(e)) for e in found]
    lake = unary_union([a for t, a in shapes if t.get("name") == "Lake Michigan"])
    assert lake.area > 1e9, "the lake did not close"
    wet = unary_union([a for t, a in shapes if a.area > 2500 and (t.get("natural") == "water" or t.get("waterway") == "riverbank")])
    dry = box(-28000, -28000, 28000, 28000).difference(wet.simplify(3)).difference(square(SOUTH, WEST, NORTH, EAST))
    parks = unary_union([a for t, a in shapes if a.area > 2500 and ("leisure" in t or "landuse" in t)])
    return dry, parks


def main():
    inner = square(SOUTH, WEST, NORTH, EAST)
    land = overpass("land", 'way[natural=water];relation[natural=water];way[waterway=riverbank];way[natural=coastline];way[leisure~"^(park|garden|pitch|marina|stadium)$"];relation[leisure=park];way[natural=beach];relation[natural=beach];way[man_made~"^(pier|breakwater|groyne)$"];relation[man_made=pier];')
    lines = overpass("roads", 'way[highway~"^(motorway|trunk|primary|secondary|tertiary|residential|unclassified|motorway_link|trunk_link|primary_link|secondary_link)$"];way[railway~"^(rail|subway|light_rail)$"];')
    everything = overpass("buildings", 'way[building];relation[building];way["building:part"];relation["building:part"];')
    lawns = overpass("green", 'way[landuse~"^(grass|recreation_ground|cemetery|village_green|flowerbed)$"];relation[landuse~"^(grass|recreation_ground)$"];way[natural~"^(wood|scrub|grassland)$"];way[leisure=golf_course];')
    squares = overpass("squares", 'way[highway=pedestrian][area=yes];relation[highway=pedestrian][type=multipolygon];')
    trees = overpass("trees", "node[natural=tree];", "skel")
    heights, storeys = overture_heights(), city_storeys()

    # Ground: each square metre belongs to one surface, so nothing flickers.
    def pick(test):
        return unary_union([a for a in (area(e) for e in land if test(tags(e))) if not a.is_empty])
    water = unary_union([p for p in polygons(pick(lambda t: t.get("natural") == "water" or t.get("waterway") == "riverbank")) if p.area > 600])
    jetties = [a for e in land if tags(e).get("man_made") in ("pier", "breakwater", "groyne")
               for a in [area(e) if tags(e)["man_made"] == "pier" or not area(e).is_empty
                         else LineString(metres(e["geometry"])).buffer(4, cap_style="flat")]]
    water = water.difference(unary_union([a for a in jetties if a.area > 12])).intersection(inner).simplify(0.4)
    dry = inner.difference(water)

    WIDTHS = {"motorway": 15, "trunk": 15, "primary": 15, "secondary": 13, "tertiary": 11, "motorway_link": 7, "trunk_link": 7, "primary_link": 8, "secondary_link": 8}
    streets, tracks, elevated, roads = [], [], [], []
    for e in lines:
        t = tags(e)
        points = metres(e.get("geometry", []))
        if len(points) < 2 or t.get("tunnel") not in (None, "no", "building_passage") or number(t.get("layer")) < 0 or t.get("layer", "").startswith("-"):
            continue
        line = LineString(points)
        if "highway" in t:
            lanes = number(t.get("lanes"))
            width = max(lanes * 3.4, 6) if lanes else WIDTHS.get(t["highway"], 9)
            streets.append(line.buffer(width / 2, quad_segs=2))
            roads.append((line, width, lanes or (2 if width < 12 else 4), t.get("oneway") == "yes" or "_link" in t["highway"], t["highway"]))
        elif t["railway"] == "rail":
            tracks.append(line.buffer(2.2, cap_style="flat", quad_segs=1))
        elif t.get("bridge"):
            elevated.append(line.buffer(2.4, cap_style="flat", quad_segs=1))
    street = unary_union(streets).intersection(inner).simplify(0.3)
    decks = street.intersection(water)
    track = unary_union(tracks).intersection(inner).simplify(0.3)
    decks = decks.union(track.intersection(water))
    track = track.intersection(dry).difference(street)
    sand = pick(lambda t: t.get("natural") == "beach").intersection(dry).difference(street)
    lawn = unary_union([a for a in map(area, lawns) if not a.is_empty])
    squares = unary_union([a for a in map(area, squares) if not a.is_empty])
    green = pick(lambda t: t.get("leisure") in ("park", "garden", "pitch")).union(lawn).intersection(dry).difference(unary_union([street, track, sand, squares])).simplify(0.4)
    paved = dry.difference(unary_union([street, track, sand, green]))
    for shape, kind in (street, STREET), (track, RAIL), (sand, SAND), (green, PARK), (paved, PAVED), (track.intersection(water).difference(street), RAIL):
        ground(shape, kind)
    # The shore beyond the detailed map, out to the haze.
    ground(beyond()[0], FAR, 1.0, 14000)
    # Quays, bridge decks and the elevated tracks.
    concrete = unhex("#8f8c86")
    for p in tiles(dry.simplify(0.4), 1400):
        solid(p, 0, 2.9, PLAIN, concrete)
    for p in tiles(decks, 1400):
        solid(p, 1.6, 2.9, PLAIN, unhex("#6b3f34"))
    for p in tiles(unary_union(elevated).intersection(inner).simplify(0.3), 1400):
        solid(p, 9.2, 10.4, PLAIN, unhex("#5b5a55"))

    paint_roads(roads, inner)

    # Buildings
    parts, outlines = [], []
    for e in everything:
        t = tags(e)
        shape = area(e)
        if shape.is_empty or t.get("building") == "roof" or t.get("location") == "underground" or t.get("layer", "").startswith("-"):
            continue
        if t.get("name") == "Centennial Wheel":
            continue  # landmarks.blood builds it.
        (parts if "building:part" in t else outlines).append((e, t, shape.simplify(0.25)))
    part_index = shapely.STRtree([s for _, _, s in parts])
    used = collections.Counter()

    def height_of(e, t, fallback):
        floors = number(t.get("building:levels"))
        homes = t.get("building") in ("apartments", "residential", "hotel", "dormitory", "house")
        by_floors = floors * (3.2 if homes else 3.9) + 2 if floors else 0
        if number(t.get("height")):
            return number(t["height"]), "OpenStreetMap"
        measured, by = heights.get(e["type"][0] + str(e["id"]), (0, None))
        # The survey is older than some towers, so it saw the lot they were built on.
        stale = floors >= 8 and measured < floors * 2.2
        if measured and by == "USGS Lidar" and not stale:
            return measured, by
        if by_floors:
            return by_floors, "floors"
        if measured:
            return measured, by
        count = storeys.get(t.get("chicago:building_id"), 0)
        if count:
            return count * 3.9 + 1, "city storeys"
        return fallback, "guess"

    def build(e, t, shape, height, base=0.0):
        seed = e["id"] // 3
        style, color = look(t, height, seed, shape.area)
        roof, rise = t.get("roof:shape"), number(t.get("roof:height"))
        base = max(base, 3.0)
        top = max(height + 3, base + 1)
        if roof == "pyramidal" and rise:
            solid(shape, base, top - rise, style, color)
            return solid(shape, top - rise, top, style, color, pointed=True)
        if roof in ("skillion", "gabled") and rise:
            rise = min(rise, top - base)
            frame = shape.minimum_rotated_rectangle.exterior.coords
            (ax, az), (bx, bz), (cx, cz) = frame[0], frame[1], frame[2]
            if math.dist(frame[0], frame[1]) > math.dist(frame[1], frame[2]):
                (ax, az), (bx, bz), (cx, cz) = (bx, bz), (cx, cz), frame[3]
            # a-b is the short side; the ridge joins the middles of the short sides.
            halves, down = [shape], None
            if roof == "gabled":
                mx, mz = (ax + bx) / 2, (az + bz) / 2
                dx, dz = cx - bx, cz - bz
                halves = polygons(split(shape, LineString([(mx - dx, mz - dz), (mx + 2 * dx, mz + 2 * dz)])))
            for half in halves:
                if roof == "gabled":
                    c = half.centroid
                    side = (bx - ax) * (c.x - mx) + (bz - az) * (c.y - mz)
                    n = math.copysign(1 / math.dist((ax, az), (bx, bz)), side)
                    down = (bx - ax) * n, (bz - az) * n
                else:
                    a = math.radians(number(t.get("roof:direction")))
                    down = math.sin(a), -math.cos(a)
                along = [x * down[0] + z * down[1] for x, z in half.exterior.coords]
                low, span = min(along), max(max(along) - min(along), 0.1)
                solid(half, base, top, style, color, lambda x, z: top - rise * (x * down[0] + z * down[1] - low) / span)
            return None
        return solid(shape, base, top, style, color)

    tower = Point((-87.63591 - ORIGIN[1]) * EAST_METRES, (41.87887 - ORIGIN[0]) * SOUTH_METRES)
    hancock = area(next(e for e, t, _ in parts if e["id"] == 232905283)).centroid
    stems = {465242989: 363.0, 465242991: 259.0, 465242992: 179.0}
    done = 0
    for e, t, shape in outlines:
        within = [i for i in part_index.query(shape) if parts[i][2].representative_point().within(shape.buffer(1))]
        covered = unary_union([parts[i][2] for i in within]).area / shape.area if within else 0
        if covered > 0.5 or t.get("name") in ("Willis Tower", "875 N Michigan", "St. Regis Chicago"):
            continue
        height, by = height_of(e, t, 4.5 if shape.area < 70 else 7.5)
        used[by] += 1
        build(e, t, shape, height)
        done += 1
    for e, t, shape in parts:
        if shape.distance(hancock) < 45 and number(t.get("height")) > 300:
            continue  # landmarks.blood tapers and braces it.
        if e["id"] in stems:
            solid(shape, 3, stems[e["id"]] + 3, REGIS, unhex("#1278a0"))
            continue
        height, by = height_of(e, t, 0)
        if not height:
            continue
        used["part: " + by] += 1
        if shape.distance(tower) < 60 and number(t.get("height")) >= 200 and t.get("building:colour") == "black":
            solid(shape, 3, height + 3, SEARS, unhex("#24262a"))
        else:
            build(e, t, shape, height, number(t.get("min_height")) + 3 if t.get("min_height") else 0)
        done += 1

    spots = [p for p in metres(trees) if inner.contains(Point(p))]
    # Up one strip of the map and down the next, so neighbours in the file are neighbours outside.
    strip = lambda p: math.floor(p[0] / 100)
    spots.sort(key=lambda p: (strip(p), p[1] if strip(p) % 2 else -p[1]))
    put(3, len(spots))
    put_points(spots, STEP)
    put(0)
    out = pathlib.Path(__file__).parent.parent / "city.bin.gz"
    out.write_bytes(gzip.compress(np.array([expanded & 0xFFFF, expanded >> 16, *words], dtype="<u2").tobytes(), 9, mtime=0))
    print("buildings and parts", done, dict(used))
    print("vertices", expanded, "bytes", out.stat().st_size)


if __name__ == "__main__":
    main()
