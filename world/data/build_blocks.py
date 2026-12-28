# /// script
# requires-python = ">=3.11"
# dependencies = ["duckdb", "mapbox-earcut", "numpy", "shapely>=2"]
# ///
"""Build ../ring.bin.gz: the city around the detailed map, as plain blocks for blocks.blood.

    uv run build_blocks.py [CACHE_DIR]

Buildings: OpenStreetMap and others, through Overture Maps. Parks, water and streets: OpenStreetMap.
The file is little-endian 16-bit words, tile by tile:
    tile, vertices the tile expands to (low, high), shapes, then for each shape
    n, top dm, colour, fan, n points, and unless the top is a fan: t, 3t indices
A shape no higher than FLAT is ground and has no walls. A tile is TILE metres square, numbered
from GRID. Points are in STEP metres from SPILL outside its corner, because buildings cross its
edges. Every point after a tile's first is the difference from the one before.
"""
import collections, gzip, json, math, pathlib

import duckdb
import numpy as np
import shapely
from shapely.geometry import LineString, Polygon, box

import build_city as city

# Keep in step with blocks.blood and the shader.
GRID, TILE, ACROSS, SPILL, STEP, FLAT = -32000, 1000, 64, 500, 0.4, 40
# Each a little over the last, and all over the ground of the detailed map's surroundings.
LOTS, PARKS, STREETS = 31, 32, 33

ring, inner = city.square(*city.RING), city.square(city.SOUTH, city.WEST, city.NORTH, city.EAST)
tiles = collections.defaultdict(list)


def tile_of(x, z):
    return math.floor((z - GRID) / TILE) * ACROSS + math.floor((x - GRID) / TILE)


def lay(shape, top, color):
    """Flat ground, cut along the edges of the tiles."""
    for p in city.tiles(shape, TILE):
        middle = p.representative_point()
        tiles[tile_of(middle.x, middle.y)].append((p, top, city.unhex(color)))


def buildings():
    path = city.cache / "ring_buildings.json"
    if not path.exists():
        south, west, north, east = city.RING
        db = duckdb.connect()
        db.execute("install httpfs; load httpfs; install spatial; load spatial; set s3_region='us-west-2'; set s3_url_style='path'")
        db.execute(f"""copy (select height, num_floors, facade_color, facade_material, ST_AsGeoJSON(geometry) as shape from read_parquet(
            's3://overturemaps-us-west-2/release/{city.OVERTURE}/theme=buildings/type=building/*', hive_partitioning=1)
            where bbox.xmin > {west} and bbox.xmax < {east} and bbox.ymin > {south} and bbox.ymax < {north}
            and coalesce(is_underground, false) = false) to '{path}.part' (format json)""")
        pathlib.Path(f"{path}.part").rename(path)
    for line in path.open():
        row = json.loads(line)
        shape = json.loads(row["shape"]) if isinstance(row["shape"], str) else row["shape"]
        for rings in [shape["coordinates"]] if shape["type"] == "Polygon" else shape["coordinates"]:
            yield row, city.valid(Polygon(city.metres([{"lon": q[0], "lat": q[1]} for q in rings[0]])))


dry, parks = city.beyond()
land = dry.intersection(ring)
lay(land, LOTS, "#7f7c76")
lay(parks.intersection(land).simplify(3), PARKS, "#47542c")

WIDTHS = {"motorway": 24, "trunk": 20, "primary": 17, "secondary": 15, "tertiary": 12}
for e in city.overpass("ring_roads", 'way[highway~"^(motorway|trunk|primary|secondary|tertiary|residential|unclassified|motorway_link|trunk_link)$"];', bounds=city.RING):
    t = city.tags(e)
    points = city.metres(e.get("geometry", []))
    if len(points) < 2 or t.get("tunnel", "no") != "no" or t.get("layer", "").startswith("-"):
        continue
    line = LineString(points).simplify(2).intersection(ring).difference(inner)
    for part in getattr(line, "geoms", [line]):
        for a, b in zip(part.coords, part.coords[1:]):
            lay(LineString([a, b]).buffer(WIDTHS.get(t["highway"], 9) / 2, cap_style="square"), STREETS, "#3f4043")

guesses = count = 0
for row, whole in buildings():
    # Garages are too small to see from the detailed map.
    if whole.area < 70 or whole.intersects(inner):
        continue
    floors, height = row["num_floors"] or 0, row["height"] or 0
    if floors >= 8 and height < floors * 2.2:
        height = 0  # Measured before it was built.
    height = height or (floors * 3.9 + 2 if floors else 7.5)
    guesses += not (row["height"] or floors)
    known = {"building:colour": row["facade_color"] or "", "building:material": row["facade_material"] or ""}
    seed = int(abs(whole.centroid.x) * 7 + abs(whole.centroid.y) * 13)
    _, color = city.look(known, height, seed, whole.area)
    for p in city.polygons(whole.simplify(1.5)):
        tiles[tile_of(p.centroid.x, p.centroid.y)].append((p, max(round((height + 3) * 10), FLAT + 10), color))
        count += 1

words, total = [], 0
for at, shapes in sorted(tiles.items()):
    x0, z0 = GRID + at % ACROSS * TILE - SPILL, GRID + at // ACROSS * TILE - SPILL
    shapes.sort(key=lambda s: (s[1] if s[1] < FLAT else FLAT, s[0].centroid.x // 60, s[0].centroid.y))
    body, corners, last = [], 0, (0, 0)
    for p, top, color in shapes:
        rings = city.rings_of(p.normalize()) if top < FLAT else city.rings_of(Polygon(p.normalize().exterior))
        points = [q for r in rings for q in r]
        fan = len(rings) == 1 and p.convex_hull.area < Polygon(rings[0]).area * 1.001
        body += [len(points), top, city.rgb555(color), int(fan)]
        for x, z in points:
            here = round((x - x0) / STEP), round((z - z0) / STEP)
            assert 0 <= min(here) and max(here) < 8000, "too far outside its tile"
            body += [here[0] - last[0], here[1] - last[1]]
            last = here
        faces = [] if fan else city.triangles(rings)
        if not fan:
            body += [len(faces) // 3, *faces]
        corners += (len(points) * 6 if top > FLAT else 0) + (len(points) * 3 - 6 if fan else len(faces))
    words += [at, corners & 0xFFFF, corners >> 16, len(shapes), *body]
    total += corners
out = pathlib.Path(__file__).parent.parent / "ring.bin.gz"
out.write_bytes(gzip.compress((np.array(words, dtype=np.int32) & 0xFFFF).astype("<u2").tobytes(), 9, mtime=0))
print("tiles", len(tiles), "buildings", count, "height guessed", guesses, "vertices", total, "bytes", out.stat().st_size)
