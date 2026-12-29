# /// script
# requires-python = ">=3.11"
# dependencies = ["duckdb", "mapbox-earcut", "numpy", "shapely>=2"]
# ///
import collections
import gzip
import json
import math
import pathlib

import duckdb
import numpy as np
from shapely.geometry import LineString, Polygon

import build_city as city

k_grid_min_meters = -32000
k_tile_size_meters = 1000
k_tiles_per_row = 64
k_spill_meters = 500
k_file_step_meters = 0.4
k_max_tile_coordinate = 8000

k_ground_max_decimeters = 40
k_lot_top_decimeters, k_park_top_decimeters, k_street_top_decimeters = 31, 32, 33
k_min_building_top_decimeters = k_ground_max_decimeters + 10
k_lot_color = "#7f7c76"
k_park_color = "#47542c"
k_street_color = "#3f4043"

k_road_widths_meters = {"motorway": 24, "trunk": 20, "primary": 17, "secondary": 15, "tertiary": 12}
k_default_road_width_meters = 9
k_min_building_area = 70
k_building_simplify_meters = 1.5
k_fan_max_hull_ratio = 1.001
k_sort_strip_meters = 60

Shape = collections.namedtuple("Shape", "polygon top_decimeters color")


def tile_number_at(x, z):
    return math.floor((z - k_grid_min_meters) / k_tile_size_meters) * k_tiles_per_row + math.floor((x - k_grid_min_meters) / k_tile_size_meters)


def lay_flat(tiles, shape, top_decimeters, hex_color):
    for polygon in city.cut_into_tiles(shape, k_tile_size_meters):
        middle = polygon.representative_point()
        tiles[tile_number_at(middle.x, middle.y)].append(Shape(polygon, top_decimeters, city.parse_hex_color(hex_color)))


def overture_buildings():
    path = city.cache / "ring_buildings.json"
    if not path.exists():
        bounds = city.k_ring_bounds
        database = duckdb.connect()
        database.execute("install httpfs; load httpfs; install spatial; load spatial; set s3_region='us-west-2'; set s3_url_style='path'")
        database.execute(f"""copy (select height, num_floors, facade_color, facade_material, ST_AsGeoJSON(geometry) as shape from read_parquet(
            's3://overturemaps-us-west-2/release/{city.k_overture_release}/theme=buildings/type=building/*', hive_partitioning=1)
            where bbox.xmin > {bounds.west} and bbox.xmax < {bounds.east} and bbox.ymin > {bounds.south} and bbox.ymax < {bounds.north}
            and coalesce(is_underground, false) = false) to '{path}.part' (format json)""")
        pathlib.Path(f"{path}.part").rename(path)
    for line in path.open():
        row = json.loads(line)
        geometry = json.loads(row["shape"]) if isinstance(row["shape"], str) else row["shape"]
        polygons = [geometry["coordinates"]] if geometry["type"] == "Polygon" else geometry["coordinates"]
        for rings in polygons:
            outline = city.to_meters([{"lon": longitude_latitude[0], "lat": longitude_latitude[1]} for longitude_latitude in rings[0]])
            yield row, city.make_valid(Polygon(outline))


def lay_ground(tiles, ring, inner):
    dry_land, parks = city.ground_and_parks_beyond_city()
    ring_land = dry_land.intersection(ring)
    lay_flat(tiles, ring_land, k_lot_top_decimeters, k_lot_color)
    lay_flat(tiles, parks.intersection(ring_land).simplify(3), k_park_top_decimeters, k_park_color)
    road_elements = city.overpass("ring_roads", 'way[highway~"^(motorway|trunk|primary|secondary|tertiary|residential|unclassified|motorway_link|trunk_link)$"];', bounds=city.k_ring_bounds)
    for element in road_elements:
        tags = city.tags_of(element)
        points = city.to_meters(element.get("geometry", []))
        if len(points) < 2 or tags.get("tunnel", "no") != "no" or city.is_below_ground(tags):
            continue
        road_width = k_road_widths_meters.get(tags["highway"], k_default_road_width_meters)
        line = LineString(points).simplify(2).intersection(ring).difference(inner)
        for part in getattr(line, "geoms", [line]):
            for segment_start, segment_end in zip(part.coords, part.coords[1:]):
                lay_flat(tiles, LineString([segment_start, segment_end]).buffer(road_width / 2, cap_style="square"), k_street_top_decimeters, k_street_color)


def building_height(row):
    floor_count, measured_height = row["num_floors"] or 0, row["height"] or 0
    is_survey_older_than_building = floor_count >= city.k_stale_survey_min_floors and measured_height < floor_count * city.k_stale_survey_meters_per_floor
    if measured_height and not is_survey_older_than_building:
        return measured_height
    if floor_count:
        return floor_count * city.k_office_floor_meters + city.k_roof_extra_meters
    return city.k_unknown_building_height_meters


def add_buildings(tiles, inner):
    guessed_count = building_count = 0
    for row, outline in overture_buildings():
        if outline.area < k_min_building_area or outline.intersects(inner):
            continue
        height = building_height(row)
        guessed_count += not (row["height"] or row["num_floors"])
        tags = {"building:colour": row["facade_color"] or "", "building:material": row["facade_material"] or ""}
        seed = int(abs(outline.centroid.x) * 7 + abs(outline.centroid.y) * 13)
        _, color = city.style_and_color(tags, height, seed, outline.area)
        top_decimeters = max(city.to_decimeters(height + city.k_street_level_meters), k_min_building_top_decimeters)
        for polygon in city.polygons_in(outline.simplify(k_building_simplify_meters)):
            tiles[tile_number_at(polygon.centroid.x, polygon.centroid.y)].append(Shape(polygon, top_decimeters, color))
            building_count += 1
    return building_count, guessed_count


def draw_order(shape):
    centroid = shape.polygon.centroid
    return min(shape.top_decimeters, k_ground_max_decimeters), centroid.x // k_sort_strip_meters, centroid.y


def encode_tile(tile_number, shapes):
    corner_x = k_grid_min_meters + tile_number % k_tiles_per_row * k_tile_size_meters - k_spill_meters
    corner_z = k_grid_min_meters + tile_number // k_tiles_per_row * k_tile_size_meters - k_spill_meters
    words, vertex_count, last_point = [], 0, (0, 0)
    for polygon, top_decimeters, color in sorted(shapes, key=draw_order):
        outline = polygon.normalize()
        rings = city.rings_of(outline if top_decimeters < k_ground_max_decimeters else Polygon(outline.exterior))
        points = city.points_in(rings)
        is_fan = len(rings) == 1 and polygon.convex_hull.area < Polygon(rings[0]).area * k_fan_max_hull_ratio
        words += [len(points), top_decimeters, city.rgb555(color), int(is_fan)]
        for x, z in points:
            grid_point = round((x - corner_x) / k_file_step_meters), round((z - corner_z) / k_file_step_meters)
            assert 0 <= min(grid_point) and max(grid_point) < k_max_tile_coordinate, "too far outside its tile"
            words += [grid_point[0] - last_point[0], grid_point[1] - last_point[1]]
            last_point = grid_point
        if is_fan:
            vertex_count += len(points) * 3 - 6
        else:
            faces = city.triangle_indices(rings)
            words += [len(faces) // 3, *faces]
            vertex_count += len(faces)
        if top_decimeters > k_ground_max_decimeters:
            vertex_count += len(points) * 6
    header = [tile_number, vertex_count & city.k_word_mask, vertex_count >> 16, len(shapes)]
    return header + words, vertex_count


def main():
    ring, inner = city.bounds_rectangle(city.k_ring_bounds), city.bounds_rectangle(city.k_city_bounds)
    tiles = collections.defaultdict(list)
    lay_ground(tiles, ring, inner)
    building_count, guessed_count = add_buildings(tiles, inner)
    words, total_vertex_count = [], 0
    for tile_number, shapes in sorted(tiles.items()):
        tile_words, vertex_count = encode_tile(tile_number, shapes)
        words += tile_words
        total_vertex_count += vertex_count
    output_path = pathlib.Path(__file__).parent.parent / "ring.bin.gz"
    file_words = (np.array(words, dtype=np.int32) & city.k_word_mask).astype("<u2")
    output_path.write_bytes(gzip.compress(file_words.tobytes(), city.k_gzip_level, mtime=0))
    print("tiles", len(tiles), "buildings", building_count, "height guessed", guessed_count, "vertices", total_vertex_count, "bytes", output_path.stat().st_size)


if __name__ == "__main__":
    main()
