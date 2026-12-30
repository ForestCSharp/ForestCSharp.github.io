# /// script
# requires-python = ">=3.11"
# dependencies = ["duckdb", "mapbox-earcut", "numpy", "shapely>=2"]
# ///
import collections
import gzip
import json
import math
import pathlib
import re
import sys
import urllib.parse
import urllib.request

import duckdb
import mapbox_earcut as earcut
import numpy as np
import shapely
from shapely.geometry import LineString, Point, Polygon, box
from shapely.ops import polygonize, split, unary_union

Bounds = collections.namedtuple("Bounds", "south west north east")
Road = collections.namedtuple("Road", "line width lane_count is_one_way highway")

k_city_bounds = Bounds(41.848, -87.668, 41.926, -87.590)
k_ring_bounds = Bounds(41.808, -87.722, 41.962, -87.570)
k_origin_latitude = 41.885
k_origin_longitude = -87.625
k_meters_per_degree_longitude = 111320 * math.cos(math.radians(k_origin_latitude))
k_meters_per_degree_latitude_south = -111132

k_overture_release = "2026-12-16.0"
k_user_agent = "city-model-build/1.0"
k_overpass_timeout_seconds = 180
k_city_data_timeout_seconds = 200
k_city_data_row_limit = 60000

k_file_step_meters = 0.2
k_decimeters_per_meter = 10
k_word_mask = 0xFFFF
k_max_point_difference = 32768
k_max_solid_rings = 64
k_gzip_level = 9

k_record_ground, k_record_solid, k_record_trees, k_record_ribbon = range(1, 5)
k_ground_water, k_ground_street, k_ground_park, k_ground_paved, k_ground_sand, k_ground_rail, k_ground_far = range(7)
k_ribbon_lane, k_ribbon_center, k_ribbon_crossing = 7, 8, 9
k_style_masonry, k_style_glass, k_style_plain, k_style_sears, k_style_regis = 2, 3, 4, 5, 7

k_street_level_meters = 3
k_deck_top_meters = 2.9
k_deck_base_meters = 1.6
k_elevated_track_base_meters = 9.2
k_elevated_track_top_meters = 10.4
k_min_piece_area = 2
k_tile_size_meters = 500
k_tile_columns = 15
k_tile_rows = 19
k_tile_grid_min_x_meters = -3600
k_tile_grid_min_z_meters = -4600
k_oversized_tile = k_tile_columns * k_tile_rows
k_start_eye_x_meters = 2900
k_start_eye_z_meters = 420
k_skyline_min_top_meters = 25
k_skyline_simplify_meters = 4
k_skyline_min_park_area = 500
k_skyline_trees_min_x_meters = -100
k_far_ground_step_meters = 1.0
k_far_ground_tile_meters = 14000
k_far_ground_reach_meters = 28000
k_fan_min_convexity = 0.999

k_home_floor_meters = 3.2
k_office_floor_meters = 3.9
k_roof_extra_meters = 2
k_city_storey_extra_meters = 1
k_stale_survey_min_floors = 8
k_stale_survey_meters_per_floor = 2.2
k_small_building_area = 70
k_small_building_height_meters = 4.5
k_unknown_building_height_meters = 7.5
k_covered_by_parts_fraction = 0.5

k_road_widths_meters = {"motorway": 15, "trunk": 15, "primary": 15, "secondary": 13, "tertiary": 11, "motorway_link": 7, "trunk_link": 7, "primary_link": 8, "secondary_link": 8}
k_default_road_width_meters = 9
k_lane_width_meters = 3.4
k_min_road_width_meters = 6
k_four_lane_width_meters = 12
k_track_half_width_meters = 2.2
k_elevated_track_half_width_meters = 2.4
k_jetty_half_width_meters = 4
k_min_jetty_area = 12
k_min_water_area = 600
k_min_ring_area = 2500
k_tree_strip_meters = 100

k_named_colors = {
    "black": "#1d1f22", "white": "#e4e2dc", "lightgrey": "#c9c9c6", "lightgray": "#c9c9c6", "grey": "#8c8d8e", "gray": "#8c8d8e",
    "darkgrey": "#55575a", "darkgray": "#55575a", "silver": "#b9bdc1", "brown": "#6e4a35", "red": "#7a2118", "beige": "#d3c6a8",
    "tan": "#c4a982", "blue": "#3d6584", "green": "#4c7463", "yellow": "#c9a951", "maroon": "#5e2a2a",
}
k_brick_palette = ["#8a5a44", "#7c4a3a", "#9b6a50", "#a5836a", "#6f4638", "#b09a80"]
k_stone_palette = ["#b9b0a0", "#a89f90", "#c7c0b2", "#8f8a82", "#9c8f7e", "#75716c"]
k_glass_palette = ["#4b6474", "#5d7a88", "#3a4c58", "#6f8790", "#2f3b44", "#52707a"]
k_mast_color = "#b9bdc1"
k_kiosk_color = "#6d6f6c"
k_concrete_color = "#8f8c86"
k_bridge_color = "#6b3f34"
k_elevated_track_color = "#5b5a55"
k_sears_color = "#24262a"
k_regis_color = "#1278a0"

k_glass_min_height_meters = 90
k_stone_min_height_meters = 28
k_max_mast_area = 120
k_max_kiosk_area = 45
k_max_kiosk_height_meters = 6

k_sears_longitude = -87.63591
k_sears_latitude = 41.87887
k_sears_radius_meters = 60
k_sears_min_height_meters = 200
k_hancock_part_id = 232905283
k_hancock_radius_meters = 45
k_hancock_min_height_meters = 300
k_regis_stem_heights_meters = {465242989: 363.0, 465242991: 259.0, 465242992: 179.0}
k_part_built_landmarks = ("Willis Tower", "875 N Michigan", "St. Regis Chicago")

cache = pathlib.Path(sys.argv[1] if len(sys.argv) > 1 else ".cache")
cache.mkdir(exist_ok=True)


def overpass(name, query, output="geom", bounds=k_city_bounds):
    path = cache / f"{name}.json"
    if not path.exists():
        text = f"[out:json][timeout:140][bbox:{",".join(map(str, bounds))}];({query});out {output} qt;"
        request = urllib.request.Request("https://overpass-api.de/api/interpreter",
            urllib.parse.urlencode({"data": text}).encode(), {"User-Agent": k_user_agent})
        path.write_bytes(urllib.request.urlopen(request, timeout=k_overpass_timeout_seconds).read())
    return json.loads(path.read_text())["elements"]


def overture_heights_and_sources():
    path = cache / "ov.json"
    if not path.exists():
        database = duckdb.connect()
        database.execute("install httpfs; load httpfs; set s3_region='us-west-2'; set s3_url_style='path'")
        database.execute(f"""copy (select height, to_json(sources) as src from read_parquet(
            's3://overturemaps-us-west-2/release/{k_overture_release}/theme=buildings/type=building/*', hive_partitioning=1)
            where bbox.xmin > {k_city_bounds.west} and bbox.xmax < {k_city_bounds.east} and bbox.ymin > {k_city_bounds.south} and bbox.ymax < {k_city_bounds.north})
            to '{path}' (format json)""")
    measured_by_id = {}
    for line in path.read_text().splitlines():
        row = json.loads(line)
        sources = row["src"] if isinstance(row["src"], list) else json.loads(row["src"])
        height_source = next((source["dataset"] for source in sources if source["property"] == "/properties/height"), None)
        for source in sources:
            if source["dataset"] == "OpenStreetMap" and source["property"] == "" and height_source:
                openstreetmap_id = source["record_id"].split("@")[0]
                measured_by_id[openstreetmap_id] = row["height"], height_source
    return measured_by_id


def city_storeys():
    path = cache / "city.json"
    if not path.exists():
        bounds = k_city_bounds
        query = urllib.parse.urlencode({"$select": "bldg_id,stories",
            "$where": f"within_box(the_geom,{bounds.north},{bounds.west},{bounds.south},{bounds.east})", "$limit": k_city_data_row_limit})
        path.write_bytes(urllib.request.urlopen(f"https://data.cityofchicago.org/resource/syp8-uezg.json?{query}", timeout=k_city_data_timeout_seconds).read())
    return {row["bldg_id"]: float(row.get("stories") or 0) for row in json.loads(path.read_text())}


def to_meters(points):
    return [((point["lon"] - k_origin_longitude) * k_meters_per_degree_longitude, (point["lat"] - k_origin_latitude) * k_meters_per_degree_latitude_south) for point in points if point]


def make_valid(shape):
    return shape if shape.is_valid else shapely.make_valid(shape)


def polygons_in(shape):
    if shape.geom_type == "Polygon":
        return [shape] if shape.area > 0 else []
    return [polygon for part in getattr(shape, "geoms", []) for polygon in polygons_in(part)]


def close_rings(lines):
    if not lines:
        return Polygon()
    return unary_union(list(polygonize(unary_union(lines))))


def element_area(element):
    if element["type"] == "way":
        points = to_meters(element.get("geometry", []))
        is_closed = len(points) >= 4 and points[0] == points[-1]
        return make_valid(Polygon(points)) if is_closed else Polygon()
    outer_lines, inner_lines = [], []
    for member in element.get("members", []):
        if member["type"] == "way" and len(member.get("geometry", [])) > 1:
            lines = inner_lines if member["role"] == "inner" else outer_lines
            lines.append(LineString(to_meters(member["geometry"])))
    return make_valid(close_rings(outer_lines).difference(close_rings(inner_lines)))


def bounds_rectangle(bounds):
    (west_x, south_z), (east_x, north_z) = to_meters([{"lat": bounds.south, "lon": bounds.west}, {"lat": bounds.north, "lon": bounds.east}])
    return box(west_x, north_z, east_x, south_z)


def tags_of(element):
    return element.get("tags", {})


def leading_number(text):
    found = re.match(r"\s*([\d.]+)", text or "")
    return float(found[1]) if found else 0.0


def is_below_ground(tags):
    return tags.get("layer", "").startswith("-")


def is_water(tags):
    return tags.get("natural") == "water" or tags.get("waterway") == "riverbank"


def union_of_areas(elements):
    return unary_union([area for area in map(element_area, elements) if not area.is_empty])


def rings_of(shape):
    return [list(ring.coords)[:-1] for ring in [shape.exterior, *shape.interiors]]


def points_in(rings):
    return [point for ring in rings for point in ring]


def triangle_indices(rings):
    ring_ends = np.cumsum([len(ring) for ring in rings]).astype(np.uint32)
    return earcut.triangulate_float64(np.array(points_in(rings)), ring_ends).tolist()


def cut_into_tiles(shape, tile_size, corner_x=0, corner_z=0):
    if shape.is_empty:
        return
    min_x, min_z, max_x, max_z = shape.bounds
    for column in range(math.floor((min_x - corner_x) / tile_size), math.ceil((max_x - corner_x) / tile_size)):
        for row in range(math.floor((min_z - corner_z) / tile_size), math.ceil((max_z - corner_z) / tile_size)):
            west_x, north_z = corner_x + column * tile_size, corner_z + row * tile_size
            piece = shapely.intersection(shape, box(west_x, north_z, west_x + tile_size, north_z + tile_size))
            yield from (polygon for polygon in polygons_in(piece) if polygon.area >= k_min_piece_area)


def cut_into_city_tiles(shape):
    return cut_into_tiles(shape, k_tile_size_meters, k_tile_grid_min_x_meters, k_tile_grid_min_z_meters)


def tile_index_at(x, z):
    column = math.floor((x - k_tile_grid_min_x_meters) / k_tile_size_meters)
    row = math.floor((z - k_tile_grid_min_z_meters) / k_tile_size_meters)
    nearest_column = min(max(column, 0), k_tile_columns - 1)
    nearest_row = min(max(row, 0), k_tile_rows - 1)
    return nearest_row * k_tile_columns + nearest_column


def distance_from_start(tile_index):
    if tile_index == k_oversized_tile:
        return 0
    center_x = k_tile_grid_min_x_meters + (tile_index % k_tile_columns + 0.5) * k_tile_size_meters
    center_z = k_tile_grid_min_z_meters + (tile_index // k_tile_columns + 0.5) * k_tile_size_meters
    return math.hypot(center_x - k_start_eye_x_meters, center_z - k_start_eye_z_meters)


def split_line_by_tile(points):
    run_points, run_tile = [points[0]], None
    for segment_start, segment_end in zip(points, points[1:]):
        segment_tile = tile_index_at((segment_start[0] + segment_end[0]) / 2, (segment_start[1] + segment_end[1]) / 2)
        if run_tile not in (None, segment_tile):
            yield run_tile, run_points
            run_points = [segment_start]
        run_points.append(segment_end)
        run_tile = segment_tile
    yield run_tile, run_points


def rgb555(color):
    red, green, blue = color
    return round(red * 31) << 10 | round(green * 31) << 5 | round(blue * 31)


def parse_hex_color(text):
    return tuple(int(text[offset:offset + 2], 16) / 255 for offset in (1, 3, 5))


def to_decimeters(meters):
    return round(meters * k_decimeters_per_meter)


class CityFile:
    def __init__(self, skyline=None):
        self.m_skyline = skyline
        self.m_words_by_tile = collections.defaultdict(list)
        self.expanded_vertex_count = 0
        self.tree_count = 0

    def put(self, tile_index, *values):
        self.m_words_by_tile[tile_index].extend(int(value) & k_word_mask for value in values)

    def put_points(self, tile_index, points, step_meters, last_point=(0, 0)):
        for x, z in points:
            grid_point = round(x / step_meters), round(z / step_meters)
            difference = grid_point[0] - last_point[0], grid_point[1] - last_point[1]
            assert max(map(abs, difference)) < k_max_point_difference, "too far apart for 16 bits"
            self.put(tile_index, *difference)
            last_point = grid_point
        return last_point

    def put_ground_polygon(self, tile_index, polygon, ground_kind, step_meters):
        rings = rings_of(polygon)
        faces = triangle_indices(rings)
        points = points_in(rings)
        self.put(tile_index, k_record_ground, ground_kind, to_decimeters(step_meters), len(points))
        self.put_points(tile_index, points, step_meters)
        self.put(tile_index, len(faces) // 3, *faces)
        self.expanded_vertex_count += len(faces)

    def put_ground(self, shape, ground_kind):
        for polygon in cut_into_city_tiles(shape):
            middle = polygon.representative_point()
            self.put_ground_polygon(tile_index_at(middle.x, middle.y), polygon, ground_kind, k_file_step_meters)

    def put_far_ground(self, shape):
        for polygon in cut_into_tiles(shape, k_far_ground_tile_meters):
            self.put_ground_polygon(k_oversized_tile, polygon, k_ground_far, k_far_ground_step_meters)

    def put_slab(self, shape, base, top, hex_color):
        for polygon in cut_into_city_tiles(shape):
            self.put_solid(polygon, base, top, k_style_plain, parse_hex_color(hex_color))

    def put_solid(self, shape, base, top, style, color, top_at=None, is_pointed=False):
        assert to_decimeters(top) != to_decimeters(k_street_level_meters), "level with the streets, so it would flicker through them"
        if self.m_skyline and to_decimeters(top) >= to_decimeters(k_skyline_min_top_meters):
            self.m_skyline.put_solid(shape, base, top, style, color, top_at, is_pointed)
        for polygon in polygons_in(shape):
            middle = polygon.representative_point()
            tile_index = tile_index_at(middle.x, middle.y)
            rings = [ring for ring in rings_of(polygon.normalize()) if len(ring) >= 3]
            assert len(rings) <= k_max_solid_rings, "city.blood reads 64 rings"
            point_count = sum(map(len, rings))
            is_fan = len(rings) == 1 and polygon.area > polygon.convex_hull.area * k_fan_min_convexity
            flags = bool(top_at) | is_pointed << 1 | is_fan << 2
            self.put(tile_index, k_record_solid, style, rgb555(color), to_decimeters(base), to_decimeters(top), flags, len(rings))
            last_point = 0, 0
            for ring in rings:
                self.put(tile_index, len(ring))
                last_point = self.put_points(tile_index, ring, k_file_step_meters, last_point)
            if top_at:
                self.put(tile_index, *(to_decimeters(max(top_at(x, z), base)) for x, z in points_in(rings)))
            if is_pointed:
                self.expanded_vertex_count += point_count * 3
                continue
            self.expanded_vertex_count += point_count * 6
            if is_fan:
                self.expanded_vertex_count += (point_count - 2) * 3
            else:
                faces = triangle_indices(rings)
                self.put(tile_index, len(faces) // 3, *faces)
                self.expanded_vertex_count += len(faces)

    def put_ribbon(self, ribbon_kind, line, width, half_road_width, is_one_way):
        for part in getattr(line, "geoms", [line]):
            if part.geom_type != "LineString" or part.length < 1:
                continue
            for tile_index, points in split_line_by_tile(list(part.coords)):
                self.put(tile_index, k_record_ribbon, ribbon_kind, to_decimeters(width), to_decimeters(half_road_width), is_one_way, len(points))
                self.put_points(tile_index, points, k_file_step_meters)
                self.expanded_vertex_count += (len(points) - 1) * 6

    def put_trees(self, positions):
        positions_by_tile = collections.defaultdict(list)
        for x, z in positions:
            positions_by_tile[tile_index_at(x, z)].append((x, z))
        for tile_index, tile_positions in positions_by_tile.items():
            self.put(tile_index, k_record_trees, len(tile_positions))
            self.put_points(tile_index, tile_positions, k_file_step_meters)
        self.tree_count += len(positions)

    def save(self, path, header):
        words = list(header)
        for tile_index in sorted(self.m_words_by_tile, key=distance_from_start):
            tile_words = self.m_words_by_tile[tile_index]
            words += [tile_index, *split_u32(len(tile_words)), *tile_words]
        path.write_bytes(gzip.compress(np.array(words, dtype="<u2").tobytes(), k_gzip_level, mtime=0))
        print(path.name, "vertices", self.expanded_vertex_count, "tiles", len(self.m_words_by_tile), "bytes", path.stat().st_size)


def split_u32(value):
    return [value & k_word_mask, value >> 16]


def style_and_color(tags, height, seed, area):
    mapped_color = tags.get("building:colour", "").lower()
    mapped_color = k_named_colors.get(mapped_color, mapped_color)
    known_color = parse_hex_color(mapped_color) if re.fullmatch(r"#[0-9a-f]{6}", mapped_color) else None
    material = tags.get("building:material", "")
    is_usually_glass = height > k_glass_min_height_meters and seed % 5 < 3
    is_glass = material in ("glass", "mirror") or (not material and is_usually_glass)
    is_mast = material == "metal" and area < k_max_mast_area
    if is_mast:
        return k_style_plain, known_color or parse_hex_color(k_mast_color)
    is_kiosk = area < k_max_kiosk_area and height < k_max_kiosk_height_meters
    if is_kiosk:
        return k_style_plain, known_color or parse_hex_color(k_kiosk_color)
    is_stone = height > k_stone_min_height_meters or seed % 6 == 0
    palette = k_glass_palette if is_glass else k_stone_palette if is_stone else k_brick_palette
    return k_style_glass if is_glass else k_style_masonry, known_color or parse_hex_color(palette[seed // 7 % len(palette)])


k_minor_highways = ("residential", "unclassified")
k_fast_junction_gap_meters = 3
k_junction_gap_meters = 11
k_road_simplify_meters = 0.4
k_center_line_width_meters = 0.3
k_lane_line_width_meters = 0.16
k_center_offset_tolerance_meters = 0.1
k_min_marked_width_meters = 7
k_crossing_distance_meters = 9
k_crossing_end_clearance_meters = 0.5
k_crossing_probe_meters = 0.4
k_crossing_curb_gap_meters = 0.4
k_crossing_width_meters = 3.0
k_crossing_min_road_ends = 4


def count_road_ends(roads):
    road_ends_at = collections.Counter()
    for road in roads:
        line_ends = {road.line.coords[0], road.line.coords[-1]}
        for point in set(road.line.coords):
            road_ends_at[point] += 1 if point in line_ends else 2
    return road_ends_at


def paint_lane_lines(city_file, road, junctions, junction_gap, inner):
    clear_line = road.line.intersection(inner)
    if junctions:
        clear_line = clear_line.difference(unary_union([Point(junction).buffer(junction_gap, quad_segs=3) for junction in junctions]))
    clear_line = clear_line.simplify(k_road_simplify_meters)
    lane_count = max(1, round(road.lane_count))
    for lane_index in range(1, lane_count):
        offset = (lane_index - lane_count / 2) * road.width / lane_count
        is_center = not road.is_one_way and abs(offset) < k_center_offset_tolerance_meters
        if road.highway in k_minor_highways and not is_center:
            continue
        ribbon_kind = k_ribbon_center if is_center else k_ribbon_lane
        line = shapely.offset_curve(clear_line, offset) if offset else clear_line
        width = k_center_line_width_meters if is_center else k_lane_line_width_meters
        half_road_width = road.width / 2 if lane_index == lane_count // 2 else 0
        city_file.put_ribbon(ribbon_kind, line, width, half_road_width, road.is_one_way)


def paint_crossings(city_file, road, junctions, road_ends_at, inner):
    for junction in junctions:
        for direction in (-1, 1):
            distance = road.line.project(Point(junction)) + direction * k_crossing_distance_meters
            if not k_crossing_end_clearance_meters < distance < road.line.length - k_crossing_end_clearance_meters:
                continue
            before, after = road.line.interpolate(distance - k_crossing_probe_meters), road.line.interpolate(distance + k_crossing_probe_meters)
            if not inner.contains(before) or road_ends_at[junction] < k_crossing_min_road_ends:
                continue
            probe_length = 2 * k_crossing_probe_meters
            road_dir_x, road_dir_z = (after.x - before.x) / probe_length, (after.y - before.y) / probe_length
            half_length = road.width / 2 - k_crossing_curb_gap_meters
            crossing = LineString([(before.x - road_dir_z * half_length, before.y + road_dir_x * half_length), (before.x + road_dir_z * half_length, before.y - road_dir_x * half_length)])
            city_file.put_ribbon(k_ribbon_crossing, crossing, k_crossing_width_meters, 0, False)


def paint_roads(city_file, roads, inner):
    road_ends_at = count_road_ends(roads)
    for road in roads:
        is_fast = road.highway.startswith(("motorway", "trunk"))
        junctions = [point for point in road.line.coords if road_ends_at[point] > 2]
        paint_lane_lines(city_file, road, junctions, k_fast_junction_gap_meters if is_fast else k_junction_gap_meters, inner)
        is_narrow_minor_road = road.highway in k_minor_highways and road.width < k_min_marked_width_meters
        if not is_fast and not is_narrow_minor_road:
            paint_crossings(city_file, road, junctions, road_ends_at, inner)


def ground_and_parks_beyond_city():
    elements = overpass("ring", 'way[natural=water];relation[natural=water];way[waterway=riverbank];way[leisure~"^(park|golf_course)$"];relation[leisure=park];way[landuse=cemetery];relation[landuse=cemetery];', bounds=k_ring_bounds)
    tagged_areas = [(tags_of(element), element_area(element)) for element in elements]
    lake = unary_union([area for tags, area in tagged_areas if tags.get("name") == "Lake Michigan"])
    assert lake.area > 1e9, "the lake did not close"
    water = unary_union([area for tags, area in tagged_areas if area.area > k_min_ring_area and is_water(tags)])
    reach = k_far_ground_reach_meters
    ground = box(-reach, -reach, reach, reach).difference(water.simplify(3)).difference(bounds_rectangle(k_city_bounds))
    parks = unary_union([area for tags, area in tagged_areas if area.area > k_min_ring_area and ("leisure" in tags or "landuse" in tags)])
    return ground, parks


def jetty_areas(land_elements):
    for element in land_elements:
        structure = tags_of(element).get("man_made")
        if structure not in ("pier", "breakwater", "groyne"):
            continue
        area = element_area(element)
        if structure == "pier" or not area.is_empty:
            yield area
        else:
            yield LineString(to_meters(element["geometry"])).buffer(k_jetty_half_width_meters, cap_style="flat")


def union_where(elements, has_wanted_tags):
    return union_of_areas(element for element in elements if has_wanted_tags(tags_of(element)))


def sort_ways(way_elements):
    street_areas, track_areas, elevated_areas, roads = [], [], [], []
    for element in way_elements:
        tags = tags_of(element)
        points = to_meters(element.get("geometry", []))
        is_tunnel = tags.get("tunnel") not in (None, "no", "building_passage")
        if len(points) < 2 or is_tunnel or is_below_ground(tags):
            continue
        line = LineString(points)
        if "highway" in tags:
            mapped_lane_count = leading_number(tags.get("lanes"))
            width = max(mapped_lane_count * k_lane_width_meters, k_min_road_width_meters) if mapped_lane_count else k_road_widths_meters.get(tags["highway"], k_default_road_width_meters)
            lane_count = mapped_lane_count or (2 if width < k_four_lane_width_meters else 4)
            is_one_way = tags.get("oneway") == "yes" or "_link" in tags["highway"]
            street_areas.append(line.buffer(width / 2, quad_segs=2))
            roads.append(Road(line, width, lane_count, is_one_way, tags["highway"]))
        elif tags["railway"] == "rail":
            track_areas.append(line.buffer(k_track_half_width_meters, cap_style="flat", quad_segs=1))
        elif tags.get("bridge"):
            elevated_areas.append(line.buffer(k_elevated_track_half_width_meters, cap_style="flat", quad_segs=1))
    return unary_union(street_areas), unary_union(track_areas), unary_union(elevated_areas), roads


def put_skyline_ground(skyline, dry_land, sand, green):
    coarse_land = dry_land.simplify(k_skyline_simplify_meters)
    coarse_sand = sand.simplify(k_skyline_simplify_meters).intersection(coarse_land)
    large_parks = unary_union([polygon for polygon in polygons_in(green) if polygon.area > k_skyline_min_park_area])
    coarse_parks = large_parks.simplify(k_skyline_simplify_meters).intersection(coarse_land).difference(coarse_sand)
    skyline.put_ground(coarse_sand, k_ground_sand)
    skyline.put_ground(coarse_parks, k_ground_park)
    skyline.put_ground(coarse_land.difference(unary_union([coarse_sand, coarse_parks])), k_ground_paved)
    skyline.put_slab(coarse_land, 0, k_deck_top_meters, k_concrete_color)
    far_ground, _ = ground_and_parks_beyond_city()
    skyline.put_far_ground(far_ground)


def put_ground_and_roads(city_file, skyline, inner):
    land_elements = overpass("land", 'way[natural=water];relation[natural=water];way[waterway=riverbank];way[natural=coastline];way[leisure~"^(park|garden|pitch|marina|stadium)$"];relation[leisure=park];way[natural=beach];relation[natural=beach];way[man_made~"^(pier|breakwater|groyne)$"];relation[man_made=pier];')
    way_elements = overpass("roads", 'way[highway~"^(motorway|trunk|primary|secondary|tertiary|residential|unclassified|motorway_link|trunk_link|primary_link|secondary_link)$"];way[railway~"^(rail|subway|light_rail)$"];')
    lawn_elements = overpass("green", 'way[landuse~"^(grass|recreation_ground|cemetery|village_green|flowerbed)$"];relation[landuse~"^(grass|recreation_ground)$"];way[natural~"^(wood|scrub|grassland)$"];way[leisure=golf_course];')
    square_elements = overpass("squares", 'way[highway=pedestrian][area=yes];relation[highway=pedestrian][type=multipolygon];')

    water = unary_union([polygon for polygon in polygons_in(union_where(land_elements, is_water)) if polygon.area > k_min_water_area])
    jetties = unary_union([area for area in jetty_areas(land_elements) if area.area > k_min_jetty_area])
    water = water.difference(jetties).intersection(inner).simplify(0.4)
    dry_land = inner.difference(water)

    all_streets, all_tracks, elevated_tracks, roads = sort_ways(way_elements)
    streets = all_streets.intersection(inner).simplify(0.3)
    tracks = all_tracks.intersection(inner).simplify(0.3)
    decks = streets.intersection(water).union(tracks.intersection(water))
    dry_tracks = tracks.intersection(dry_land).difference(streets)
    sand = union_where(land_elements, lambda tags: tags.get("natural") == "beach").intersection(dry_land).difference(streets)
    lawns = union_of_areas(lawn_elements)
    squares = union_of_areas(square_elements)
    parks = union_where(land_elements, lambda tags: tags.get("leisure") in ("park", "garden", "pitch"))
    green = parks.union(lawns).intersection(dry_land).difference(unary_union([streets, dry_tracks, sand, squares])).simplify(0.4)
    paved = dry_land.difference(unary_union([streets, dry_tracks, sand, green]))
    bridge_tracks = dry_tracks.intersection(water).difference(streets)

    for shape, ground_kind in (streets, k_ground_street), (dry_tracks, k_ground_rail), (sand, k_ground_sand), (green, k_ground_park), (paved, k_ground_paved), (bridge_tracks, k_ground_rail):
        city_file.put_ground(shape, ground_kind)
    city_file.put_slab(dry_land.simplify(0.4), 0, k_deck_top_meters, k_concrete_color)
    city_file.put_slab(decks, k_deck_base_meters, k_deck_top_meters, k_bridge_color)
    city_file.put_slab(elevated_tracks.intersection(inner).simplify(0.3), k_elevated_track_base_meters, k_elevated_track_top_meters, k_elevated_track_color)
    put_skyline_ground(skyline, dry_land, sand, green)
    paint_roads(city_file, roads, inner)


class HeightFinder:
    def __init__(self):
        self.m_measured_by_id = overture_heights_and_sources()
        self.m_storeys_by_id = city_storeys()

    def height_and_source(self, element, tags, fallback_height):
        floor_count = leading_number(tags.get("building:levels"))
        is_residential = tags.get("building") in ("apartments", "residential", "hotel", "dormitory", "house")
        floor_height = k_home_floor_meters if is_residential else k_office_floor_meters
        if leading_number(tags.get("height")):
            return leading_number(tags["height"]), "OpenStreetMap"
        measured_height, source = self.m_measured_by_id.get(element["type"][0] + str(element["id"]), (0, None))
        is_survey_older_than_building = floor_count >= k_stale_survey_min_floors and measured_height < floor_count * k_stale_survey_meters_per_floor
        if measured_height and source == "USGS Lidar" and not is_survey_older_than_building:
            return measured_height, source
        if floor_count:
            return floor_count * floor_height + k_roof_extra_meters, "floors"
        if measured_height:
            return measured_height, source
        storey_count = self.m_storeys_by_id.get(tags.get("chicago:building_id"), 0)
        if storey_count:
            return storey_count * k_office_floor_meters + k_city_storey_extra_meters, "city storeys"
        return fallback_height, "guess"


def put_sloped_roof(city_file, shape, base, top, rise, style, color, tags):
    is_gabled = tags["roof:shape"] == "gabled"
    corners = shape.minimum_rotated_rectangle.exterior.coords
    (start_x, start_z), (end_x, end_z), (far_x, far_z) = corners[0], corners[1], corners[2]
    is_first_side_long = math.dist(corners[0], corners[1]) > math.dist(corners[1], corners[2])
    if is_first_side_long:
        (start_x, start_z), (end_x, end_z), (far_x, far_z) = corners[1], corners[2], corners[3]
    middle_x, middle_z = (start_x + end_x) / 2, (start_z + end_z) / 2
    slopes = [shape]
    if is_gabled:
        ridge_x, ridge_z = far_x - end_x, far_z - end_z
        slopes = polygons_in(split(shape, LineString([(middle_x - ridge_x, middle_z - ridge_z), (middle_x + 2 * ridge_x, middle_z + 2 * ridge_z)])))
    for slope in slopes:
        if is_gabled:
            center = slope.centroid
            side = (end_x - start_x) * (center.x - middle_x) + (end_z - start_z) * (center.y - middle_z)
            signed_inverse_length = math.copysign(1 / math.dist((start_x, start_z), (end_x, end_z)), side)
            down_x, down_z = (end_x - start_x) * signed_inverse_length, (end_z - start_z) * signed_inverse_length
        else:
            compass_angle = math.radians(leading_number(tags.get("roof:direction")))
            down_x, down_z = math.sin(compass_angle), -math.cos(compass_angle)
        distances_down = [x * down_x + z * down_z for x, z in slope.exterior.coords]
        ridge_distance = min(distances_down)
        slope_length = max(max(distances_down) - min(distances_down), 0.1)
        city_file.put_solid(slope, base, top, style, color, lambda x, z: top - rise * (x * down_x + z * down_z - ridge_distance) / slope_length)


def put_building(city_file, element, tags, shape, height, base=0.0):
    seed = element["id"] // 3
    style, color = style_and_color(tags, height, seed, shape.area)
    roof_shape, roof_rise = tags.get("roof:shape"), leading_number(tags.get("roof:height"))
    base = max(base, float(k_street_level_meters))
    top = max(height + k_street_level_meters, base + 1)
    if roof_shape == "pyramidal" and roof_rise:
        city_file.put_solid(shape, base, top - roof_rise, style, color)
        city_file.put_solid(shape, top - roof_rise, top, style, color, is_pointed=True)
    elif roof_shape in ("skillion", "gabled") and roof_rise:
        put_sloped_roof(city_file, shape, base, top, min(roof_rise, top - base), style, color, tags)
    else:
        city_file.put_solid(shape, base, top, style, color)


def sort_buildings(building_elements):
    parts, outlines = [], []
    for element in building_elements:
        tags = tags_of(element)
        shape = element_area(element)
        is_hidden = shape.is_empty or tags.get("building") == "roof" or tags.get("location") == "underground" or is_below_ground(tags)
        is_built_in_blood = tags.get("name") == "Centennial Wheel"
        if is_hidden or is_built_in_blood:
            continue
        (parts if "building:part" in tags else outlines).append((element, tags, shape.simplify(0.25)))
    return parts, outlines


def put_outlines(city_file, outlines, parts, height_finder, source_counts):
    part_index = shapely.STRtree([shape for _, _, shape in parts])
    for element, tags, shape in outlines:
        part_shapes = [parts[index][2] for index in part_index.query(shape) if parts[index][2].representative_point().within(shape.buffer(1))]
        covered_fraction = unary_union(part_shapes).area / shape.area if part_shapes else 0
        if covered_fraction > k_covered_by_parts_fraction or tags.get("name") in k_part_built_landmarks:
            continue
        fallback_height = k_small_building_height_meters if shape.area < k_small_building_area else k_unknown_building_height_meters
        height, source = height_finder.height_and_source(element, tags, fallback_height)
        source_counts[source] += 1
        put_building(city_file, element, tags, shape, height)


def put_parts(city_file, parts, height_finder, source_counts):
    sears = Point((k_sears_longitude - k_origin_longitude) * k_meters_per_degree_longitude, (k_sears_latitude - k_origin_latitude) * k_meters_per_degree_latitude_south)
    hancock = element_area(next(element for element, _, _ in parts if element["id"] == k_hancock_part_id)).centroid
    for element, tags, shape in parts:
        mapped_height = leading_number(tags.get("height"))
        is_hancock = shape.distance(hancock) < k_hancock_radius_meters and mapped_height > k_hancock_min_height_meters
        if is_hancock:
            continue
        if element["id"] in k_regis_stem_heights_meters:
            stem_top = k_regis_stem_heights_meters[element["id"]] + k_street_level_meters
            city_file.put_solid(shape, k_street_level_meters, stem_top, k_style_regis, parse_hex_color(k_regis_color))
            continue
        height, source = height_finder.height_and_source(element, tags, 0)
        if not height:
            continue
        source_counts["part: " + source] += 1
        is_sears = shape.distance(sears) < k_sears_radius_meters and mapped_height >= k_sears_min_height_meters and tags.get("building:colour") == "black"
        if is_sears:
            city_file.put_solid(shape, k_street_level_meters, height + k_street_level_meters, k_style_sears, parse_hex_color(k_sears_color))
        else:
            base = leading_number(tags.get("min_height")) + k_street_level_meters if tags.get("min_height") else 0
            put_building(city_file, element, tags, shape, height, base)


def serpentine_order(position):
    x, z = position
    strip = math.floor(x / k_tree_strip_meters)
    return strip, z if strip % 2 else -z


def main():
    inner = bounds_rectangle(k_city_bounds)
    skyline = CityFile()
    city_file = CityFile(skyline)
    put_ground_and_roads(city_file, skyline, inner)

    parts, outlines = sort_buildings(overpass("buildings", 'way[building];relation[building];way["building:part"];relation["building:part"];'))
    height_finder = HeightFinder()
    source_counts = collections.Counter()
    put_outlines(city_file, outlines, parts, height_finder, source_counts)
    put_parts(city_file, parts, height_finder, source_counts)
    print("height sources", dict(source_counts))

    trees = overpass("trees", "node[natural=tree];", "skel")
    tree_positions = [position for position in to_meters(trees) if inner.contains(Point(position))]
    ordered_trees = sorted(tree_positions, key=serpentine_order)
    city_file.put_trees(ordered_trees)
    skyline.put_trees([(x, z) for x, z in ordered_trees if x > k_skyline_trees_min_x_meters])
    world_folder = pathlib.Path(__file__).parent.parent
    total_vertex_count = skyline.expanded_vertex_count + city_file.expanded_vertex_count
    skyline.save(world_folder / "skyline.bin.gz", [*split_u32(total_vertex_count), *split_u32(skyline.tree_count + city_file.tree_count)])
    city_file.save(world_folder / "city.bin.gz", [])


if __name__ == "__main__":
    main()
