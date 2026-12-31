const k_places = ["resume", "blog", "about"];
const k_no_place = -1;
const k_control_keys = ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Space"];
const k_bytes_per_float = 4;
const k_bytes_per_word = 2;
const k_bytes_per_megabyte = 2 ** 20;
const k_milliseconds_per_second = 1000;
const k_seconds_per_minute = 60;
const k_vertices_per_triangle = 3;
const k_million = 1e6;
const k_label_margin_pixels = 8;
const k_tile_budget_milliseconds = 5;
const k_allocation_alignment = 16;
const k_max_pixel_ratio = 2;
const k_min_pixel_ratio = 0.7;
const k_wasm_url = "/world/world.wasm?v=20261230i";
const k_skyline_url = "/world/skyline.bin.gz?v=20261230i";
const k_city_url = "/world/city.bin.gz?v=20261230i";
const k_ring_url = "/world/ring.bin.gz?v=20261230i";
const k_page_style_url = "/world/page.css?v=20261230i";

const canvas = document.querySelector("#world");
const labels = k_places.map((name) => document.querySelector(`[data-place="${name}"]`));
const popup = document.querySelector("#page");
const stats_panel = document.querySelector("#stats");
const has_mouse = matchMedia("(pointer: fine)");
const page_parameters = new URLSearchParams(location.search);

async function open_unzipped_stream(url)
{
	const response = await fetch(url);
	if (!response.ok)
	{
		throw new Error(`The request for ${url} failed with ${response.status}.`);
	}
	return response.body.pipeThrough(new DecompressionStream("gzip"));
}

async function fetch_unzipped(url)
{
	return new Uint8Array(await new Response(await open_unzipped_stream(url)).arrayBuffer());
}

const k_tile_header_bytes = 6;
const k_tile_length_offset_bytes = 2;

function tile_byte_length(bytes)
{
	if (bytes.length < k_tile_header_bytes)
	{
		return Infinity;
	}
	const word_count = new DataView(bytes.buffer, bytes.byteOffset).getUint32(k_tile_length_offset_bytes, true);
	return k_tile_header_bytes + word_count * k_bytes_per_word;
}

function join_bytes(first, second)
{
	const joined = new Uint8Array(first.length + second.length);
	joined.set(first);
	joined.set(second, first.length);
	return joined;
}

async function* stream_city_tiles()
{
	const reader = (await open_unzipped_stream(k_city_url)).getReader();
	let unread_bytes = new Uint8Array();
	while (true)
	{
		const { done, value } = await reader.read();
		if (done)
		{
			break;
		}
		unread_bytes = join_bytes(unread_bytes, value);
		while (unread_bytes.length >= tile_byte_length(unread_bytes))
		{
			const byte_length = tile_byte_length(unread_bytes);
			yield unread_bytes.subarray(0, byte_length);
			unread_bytes = unread_bytes.subarray(byte_length);
		}
	}
	if (unread_bytes.length)
	{
		throw new Error("The city file ended in the middle of a tile.");
	}
}

function place_label(place, x_fraction, y_fraction, is_visible)
{
	const label = labels[place];
	label.hidden = !is_visible || x_fraction < 0 || x_fraction > 1;
	label.style.translate = `clamp(${k_label_margin_pixels}px, ${x_fraction * canvas.clientWidth}px - 50%, 100vw - 100% - ${k_label_margin_pixels}px) calc(${y_fraction * canvas.clientHeight}px - 100%)`;
}

async function start()
{
	const adapter = await navigator.gpu?.requestAdapter();
	if (!adapter)
	{
		throw new Error("WebGPU is not available.");
	}
	const has_gpu_timer = adapter.features.has("timestamp-query");
	const device = await adapter.requestDevice({ requiredFeatures: has_gpu_timer ? ["timestamp-query"] : [] });
	device.lost.then(show_fallback);
	device.addEventListener("uncapturederror", (event) => console.error(event.error.message));

	const context = canvas.getContext("webgpu");
	context.configure({ device, format: "bgra8unorm", alphaMode: "opaque" });

	const k_canvas_handle = 0;
	const gpu_objects = [null];
	const allocated_bytes = new Map();
	const vertex_entry_points = new Map();
	const stats = create_stats(device, has_gpu_timer);
	let latest_pass_times = null;
	let encoder = null;
	let pass = null;
	let skipped_entry_points = [];
	let is_skipping_draws = false;

	let wasm;
	const read_text = (address, length) => new TextDecoder().decode(new Uint8Array(wasm.memory.buffer, address, length));
	const resolve_reference = (_, value) => (value && typeof value === "object" && "ref" in value ? gpu_objects[value.ref] : value);
	const read_descriptor = (address, length) => JSON.parse(read_text(address, length), resolve_reference);

	const pending_skyline = fetch_unzipped(k_skyline_url);
	const { instance } = await WebAssembly.instantiateStreaming(fetch(k_wasm_url), {
		env:
		{
			gpu_create(kind_address, kind_length, address, length)
			{
				const descriptor = read_descriptor(address, length);
				const create_method = read_text(kind_address, kind_length);
				const handle = gpu_objects.push(device[create_method](descriptor)) - 1;
				vertex_entry_points.set(handle, descriptor.vertex?.entryPoint);
				if (descriptor.size)
				{
					allocated_bytes.set(handle, resource_bytes(descriptor));
				}
				return handle;
			},
			gpu_view(texture)
			{
				return gpu_objects.push(gpu_objects[texture].createView()) - 1;
			},
			gpu_destroy(handle)
			{
				gpu_objects[handle].destroy?.();
				gpu_objects[handle] = null;
				allocated_bytes.delete(handle);
			},
			gpu_write(buffer, offset_bytes, address, float_count)
			{
				device.queue.writeBuffer(gpu_objects[buffer], offset_bytes, wasm.memory.buffer, address, float_count * k_bytes_per_float);
			},
			gpu_write_words(buffer, address, word_count)
			{
				device.queue.writeBuffer(gpu_objects[buffer], 0, wasm.memory.buffer, address, word_count * k_bytes_per_word);
			},
			gpu_begin_pass(address, length)
			{
				encoder ??= device.createCommandEncoder();
				gpu_objects[k_canvas_handle] = context.getCurrentTexture().createView();
				const descriptor = read_descriptor(address, length);
				pass = encoder.beginRenderPass({ ...descriptor, ...stats.pass_timestamps(descriptor.label) });
			},
			gpu_set_pipeline(pipeline)
			{
				is_skipping_draws = skipped_entry_points.includes(vertex_entry_points.get(pipeline));
				pass.setPipeline(gpu_objects[pipeline]);
			},
			gpu_set_bind_group(slot, group)
			{
				pass.setBindGroup(slot, gpu_objects[group]);
			},
			gpu_set_vertex_buffer(slot, buffer)
			{
				pass.setVertexBuffer(slot, gpu_objects[buffer]);
			},
			gpu_draw(vertex_count, instance_count, first_vertex, first_instance)
			{
				if (is_skipping_draws)
				{
					return;
				}
				pass.draw(vertex_count, instance_count, first_vertex, first_instance);
				stats.count_draw((vertex_count * instance_count) / k_vertices_per_triangle);
			},
			gpu_end_pass()
			{
				pass.end();
			},
			gpu_submit()
			{
				stats.copy_timestamps(encoder);
				device.queue.submit([encoder.finish()]);
				encoder = null;
				latest_pass_times = stats.read_pass_times();
			},
			page_label: place_label,
			page_open(place)
			{
				open_page(labels[place].href);
			},
		},
	});
	wasm = instance.exports;
	wasm.__wasm_call_ctors?.();

	const allocate = (byte_count) =>
	{
		const address = wasm.blood_alloc(byte_count, k_allocation_alignment) >>> 0;
		if (!address)
		{
			throw new Error("Could not allocate the world.");
		}
		return address;
	};
	const skyline = await pending_skyline;
	const world = allocate(wasm.world_size());
	const height_grid_length = wasm.world_grid_len();
	const height_grid_slice = [allocate(height_grid_length * k_bytes_per_float), height_grid_length];
	const with_words_in_wasm = (bytes, use_words) =>
	{
		const address = allocate(bytes.length);
		new Uint8Array(wasm.memory.buffer).set(bytes, address);
		use_words(address, bytes.length / k_bytes_per_word);
		wasm.blood_free(address, bytes.length);
	};
	with_words_in_wasm(skyline, (address, word_count) => wasm.world_init(world, ...height_grid_slice, address, word_count, Number(has_mouse.matches)));

	wasm.world_set_day_length(world, Number(page_parameters.get("day")) * k_seconds_per_minute);

	const travel = (place) => wasm.world_travel(world, ...height_grid_slice, place);
	const held_keys = listen_for_input(wasm, world, height_grid_slice, travel);

	const max_canvas_size = device.limits.maxTextureDimension2D;
	const resize_canvas = (resolution_scale) =>
	{
		const full_ratio = Math.min(devicePixelRatio, k_max_pixel_ratio);
		const pixel_ratio = Math.max(full_ratio * resolution_scale, Math.min(full_ratio, k_min_pixel_ratio));
		const width = Math.min(Math.round(canvas.clientWidth * pixel_ratio), max_canvas_size);
		const height = Math.min(Math.round(canvas.clientHeight * pixel_ratio), max_canvas_size);
		if (width !== canvas.width || height !== canvas.height)
		{
			canvas.width = width;
			canvas.height = height;
			wasm.world_resize(world, width, height);
		}
	};

	document.body.classList.add("is-live");
	const load_rest_of_map = async () =>
	{
		let frame_deadline = 0;
		for await (const tile of stream_city_tiles())
		{
			if (performance.now() > frame_deadline)
			{
				await new Promise(requestAnimationFrame);
				frame_deadline = performance.now() + k_tile_budget_milliseconds;
			}
			with_words_in_wasm(tile, (address, word_count) => wasm.world_add_city_tile(world, ...height_grid_slice, address, word_count));
		}
		wasm.world_finish_city(world);
		await load_ring_tile_by_tile(allocate, wasm, world);
	};
	const map_loaded = load_rest_of_map().catch(console.error);
	if (page_parameters.has("flythru"))
	{
		await map_loaded;
		await run_flythru_benchmark({
			length_seconds: wasm.world_flythru_length(),
			configure(resolution_scale, entry_points_to_skip)
			{
				resize_canvas(resolution_scale);
				skipped_entry_points = entry_points_to_skip;
			},
			draw_at(seconds)
			{
				wasm.world_flythru(world, seconds);
				wasm.world_frame(world, ...height_grid_slice, 0, 0, 0, 0, 1);
				return latest_pass_times;
			},
			wait_until_idle()
			{
				return device.queue.onSubmittedWorkDone();
			},
			stats,
		});
		skipped_entry_points = [];
	}

	const update_clock = listen_to_clock(wasm, world);
	const k_boost_speed = 4;
	const axis_from_keys = (...key_codes) => Number(!popup.open && key_codes.some((key_code) => held_keys.has(key_code)));
	let previous_time = performance.now();
	requestAnimationFrame(function draw_frame(now)
	{
		const cpu_start_time = performance.now();
		const delta_seconds = (now - previous_time) / k_milliseconds_per_second;
		resize_canvas(wasm.world_pace(world, delta_seconds));
		update_clock();
		if (popup.open)
		{
			wasm.world_note_visitor(world);
		}
		wasm.world_frame(
			world,
			...height_grid_slice,
			delta_seconds,
			axis_from_keys("KeyW", "ArrowUp") - axis_from_keys("KeyS", "ArrowDown"),
			axis_from_keys("KeyD", "ArrowRight") - axis_from_keys("KeyA", "ArrowLeft"),
			axis_from_keys("KeyE", "Space") - axis_from_keys("KeyQ"),
			axis_from_keys("ShiftLeft", "ShiftRight") ? k_boost_speed : 1,
		);
		stats.end_frame({
			frame_milliseconds: now - previous_time,
			cpu_milliseconds: performance.now() - cpu_start_time,
			wasm_bytes: wasm.memory.buffer.byteLength,
			sum_gpu_bytes: () => sum(allocated_bytes.values()),
		});
		previous_time = now;
		requestAnimationFrame(draw_frame);
	});
}

async function load_ring_tile_by_tile(allocate, wasm, world)
{
	const ring = await fetch_unzipped(k_ring_url);
	const ring_address = allocate(ring.length);
	new Uint8Array(wasm.memory.buffer).set(ring, ring_address);
	let next_word = 0;
	do
	{
		next_word = wasm.world_add_blocks(world, ring_address, ring.length / k_bytes_per_word, next_word);
		await new Promise(requestAnimationFrame);
	}
	while (next_word);
	wasm.blood_free(ring_address, ring.length);
}

function sum(values)
{
	return [...values].reduce((total, value) => total + value, 0);
}

function mean(values)
{
	return sum(values) / values.length;
}

function percentile(values, fraction)
{
	const sorted_values = values.toSorted((first, second) => first - second);
	return sorted_values[Math.floor((sorted_values.length - 1) * fraction)];
}

function median(values)
{
	return percentile(values, 0.5);
}

const k_flythru_frames_per_second = 60;
const k_flythru_warm_up_frames = 60;
const k_flythru_test_frame_step = 6;
const k_flythru_half_scale = 0.5;
const k_flythru_leg_names = ["lake", "shore", "river", "loop"];
const k_scene_part_entry_points = { city: "scene_vs", ring: "block_vs", trees: "tree_vs", cars: "car_vs" };
const k_flythru_tests = [
	{ name: "all", resolution_scale: 1, entry_points_to_skip: [] },
	{ name: "half size", resolution_scale: k_flythru_half_scale, entry_points_to_skip: [] },
	...Object.entries(k_scene_part_entry_points).map(([part_name, entry_point]) => ({ name: `no ${part_name}`, resolution_scale: 1, entry_points_to_skip: [entry_point] })),
	{ name: "only sky", resolution_scale: 1, entry_points_to_skip: Object.values(k_scene_part_entry_points) },
	{ name: "all again", resolution_scale: 1, entry_points_to_skip: [] },
];

async function draw_flythru({ length_seconds, draw_at, wait_until_idle }, frame_step)
{
	const frames = [];
	const last_frame_index = length_seconds * k_flythru_frames_per_second;
	for (let frame_index = -k_flythru_warm_up_frames; frame_index <= last_frame_index; frame_index += frame_step)
	{
		const start_time = performance.now();
		const pending_pass_times = draw_at(Math.max(frame_index, 0) / k_flythru_frames_per_second);
		const cpu = performance.now() - start_time;
		const passes = await pending_pass_times;
		await wait_until_idle();
		const is_warmed_up = frame_index >= 0;
		if (is_warmed_up)
		{
			const wall_clock_milliseconds = performance.now() - start_time;
			frames.push({ cpu, passes, gpu: passes?.total ?? wall_clock_milliseconds });
		}
	}
	return frames;
}

function summarize_flythru(canvas_size, frames, tests)
{
	const gpu_times = frames.map((frame) => frame.gpu);
	const pass_names = [...new Set(frames.flatMap((frame) => Object.keys(frame.passes ?? {})))].filter((name) => name !== "total");
	const frames_per_leg = gpu_times.length / k_flythru_leg_names.length;
	const leg_median = (leg_index) => median(gpu_times.slice(leg_index * frames_per_leg, (leg_index + 1) * frames_per_leg));
	const pass_median = (pass_name) => median(frames.flatMap((frame) => frame.passes?.[pass_name] ?? []));
	return {
		size: canvas_size,
		frames: frames.length,
		timer: frames[0].passes ? "gpu" : "wall clock",
		mean: mean(gpu_times),
		median: median(gpu_times),
		p95: percentile(gpu_times, 0.95),
		worst: Math.max(...gpu_times),
		cpu: median(frames.map((frame) => frame.cpu)),
		legs: Object.fromEntries(k_flythru_leg_names.map((leg_name, leg_index) => [leg_name, leg_median(leg_index)])),
		passes: Object.fromEntries(pass_names.map((pass_name) => [pass_name, pass_median(pass_name)])),
		redraws: frames.filter((frame) => frame.passes?.shadows).length,
		tests,
	};
}

function format_flythru_report(result)
{
	const k_name_column_width = 10;
	const format_row = ([name, milliseconds]) => `${name.padEnd(k_name_column_width)}${milliseconds.toFixed(2)} ms`;
	const { mean, median, p95, worst, cpu } = result;
	return [
		`flythru, ${result.frames} frames at ${result.size}`,
		`timed by ${result.timer}`,
		"",
		...Object.entries({ mean, median, p95, worst, cpu }).map(format_row),
		"",
		...Object.entries(result.legs).map(format_row),
		"",
		...Object.entries(result.passes).map(format_row),
		`shadows redrawn in ${result.redraws} frames`,
		"",
		"the scene pass, with parts left out",
		...Object.entries(result.tests).map(format_row),
	].join("\n");
}

function round_to_hundredths(value)
{
	return Math.round(value * 100) / 100;
}

async function run_flythru_benchmark(benchmark)
{
	const { configure, stats } = benchmark;
	stats.set_recording(true);
	configure(1, []);
	const canvas_size = `${canvas.width}x${canvas.height}`;
	const frames = await draw_flythru(benchmark, 1);
	const tests = {};
	for (const { name, resolution_scale, entry_points_to_skip } of k_flythru_tests)
	{
		stats.show_report(`flythru, now testing: ${name}`);
		configure(resolution_scale, entry_points_to_skip);
		const test_frames = await draw_flythru(benchmark, k_flythru_test_frame_step);
		tests[name] = median(test_frames.map((frame) => frame.passes?.scene ?? frame.gpu));
	}
	stats.set_recording(false);

	const result = summarize_flythru(canvas_size, frames, tests);
	console.log("flythru", JSON.stringify(result, (_, value) => (typeof value === "number" ? round_to_hundredths(value) : value)));
	stats.show_report(format_flythru_report(result));
}

const k_bytes_per_pixel = { rgba16float: 8, depth32float: 4, rgba8unorm: 4, depth16unorm: 2, r8unorm: 1 };

function resource_bytes({ size, format, sampleCount: sample_count = 1 })
{
	const is_buffer = !Array.isArray(size);
	if (is_buffer)
	{
		return size;
	}
	const pixel_count = size.reduce((product, extent) => product * extent);
	return pixel_count * k_bytes_per_pixel[format] * sample_count;
}

function format_megabytes(byte_count)
{
	return `${(byte_count / k_bytes_per_megabyte).toFixed(0)} MB`;
}

const k_max_timed_passes = 12;
const k_timestamps_per_pass = 2;
const k_bytes_per_timestamp = 8;
const k_bytes_per_pass = k_timestamps_per_pass * k_bytes_per_timestamp;
const k_nanoseconds_per_millisecond = 1e6;
const k_stats_refresh_milliseconds = 500;

function create_timestamp_storage(device)
{
	const storage_bytes = k_max_timed_passes * k_bytes_per_pass;
	return {
		query_set: device.createQuerySet({ type: "timestamp", count: k_max_timed_passes * k_timestamps_per_pass }),
		resolve_buffer: device.createBuffer({ size: storage_bytes, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC }),
		readback_buffer: device.createBuffer({ size: storage_bytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ }),
	};
}

function milliseconds_between(start_timestamp, end_timestamp)
{
	return Number(end_timestamp - start_timestamp) / k_nanoseconds_per_millisecond;
}

function measure_passes_without_overlap(pass_names, timestamps)
{
	const pass_times = {};
	let previous_end = 0n;
	pass_names.forEach((pass_name, pass_index) =>
	{
		const pass_start = timestamps[pass_index * k_timestamps_per_pass];
		const pass_end = timestamps[pass_index * k_timestamps_per_pass + 1];
		const counted_start = pass_start > previous_end ? pass_start : previous_end;
		pass_times[pass_name] = (pass_times[pass_name] ?? 0) + Math.max(milliseconds_between(counted_start, pass_end), 0);
		previous_end = pass_end > previous_end ? pass_end : previous_end;
	});
	const first_start = timestamps.filter((_, timestamp_index) => timestamp_index % k_timestamps_per_pass === 0).sort()[0];
	pass_times.total = milliseconds_between(first_start, previous_end);
	return pass_times;
}

function create_stats(device, has_gpu_timer)
{
	const timestamp_storage = has_gpu_timer ? create_timestamp_storage(device) : null;
	let is_live = false;
	let is_recording = false;
	let pass_names = [];
	let timed_pass_count = 0;
	let copied_pass_count = 0;
	let draw_count = 0;
	let triangle_count = 0;
	let frame_samples = [];
	let cpu_samples = [];
	let gpu_samples = [];
	let samples_start_time = 0;

	const reset_samples = () =>
	{
		frame_samples = [];
		cpu_samples = [];
		gpu_samples = [];
		samples_start_time = performance.now();
	};
	const toggle_panel = () =>
	{
		is_live = stats_panel.togglePopover();
		stats_panel.textContent = "Measuring…";
		reset_samples();
	};
	addEventListener("keydown", (event) =>
	{
		if (event.code === "Backquote" && !event.repeat && !event.metaKey && !event.ctrlKey && !event.altKey)
		{
			toggle_panel();
		}
	});
	if (page_parameters.has("stats"))
	{
		toggle_panel();
	}

	const format_live_stats = (wasm_bytes, gpu_bytes) =>
	{
		const frame_milliseconds = mean(frame_samples);
		const full_width = canvas.clientWidth * Math.min(devicePixelRatio, k_max_pixel_ratio);
		const gpu_time = gpu_samples.length ? `${mean(gpu_samples).toFixed(1)} ms` : "not available";
		return [
			`${(k_milliseconds_per_second / frame_milliseconds).toFixed(0)} fps`,
			`frame  ${frame_milliseconds.toFixed(1)} ms, worst ${Math.max(...frame_samples).toFixed(1)}`,
			`cpu    ${mean(cpu_samples).toFixed(1)} ms`,
			`gpu    ${gpu_time}`,
			`draws  ${draw_count}`,
			`tris   ${(triangle_count / k_million).toFixed(2)} M`,
			`size   ${canvas.width} × ${canvas.height}, ${((100 * canvas.width) / full_width).toFixed(0)}%`,
			`memory ${format_megabytes(wasm_bytes + gpu_bytes)}`,
			`  gpu  ${format_megabytes(gpu_bytes)}`,
			`  wasm ${format_megabytes(wasm_bytes)}`,
		].join("\n");
	};

	return {
		set_recording(should_record)
		{
			is_recording = should_record;
		},
		show_report(report)
		{
			is_live = false;
			stats_panel.showPopover();
			stats_panel.textContent = report;
		},
		pass_timestamps(label)
		{
			const is_measuring = is_live || is_recording;
			if (!has_gpu_timer || !is_measuring || timed_pass_count === k_max_timed_passes)
			{
				return {};
			}
			pass_names[timed_pass_count] = label;
			const first_query = timed_pass_count * k_timestamps_per_pass;
			timed_pass_count++;
			return { timestampWrites: { querySet: timestamp_storage.query_set, beginningOfPassWriteIndex: first_query, endOfPassWriteIndex: first_query + 1 } };
		},
		count_draw(drawn_triangle_count)
		{
			draw_count++;
			triangle_count += drawn_triangle_count;
		},
		copy_timestamps(encoder)
		{
			const is_readback_free = timestamp_storage?.readback_buffer.mapState === "unmapped";
			if (timed_pass_count && is_readback_free)
			{
				encoder.resolveQuerySet(timestamp_storage.query_set, 0, timed_pass_count * k_timestamps_per_pass, timestamp_storage.resolve_buffer, 0);
				encoder.copyBufferToBuffer(timestamp_storage.resolve_buffer, 0, timestamp_storage.readback_buffer, 0, timed_pass_count * k_bytes_per_pass);
				copied_pass_count = timed_pass_count;
			}
			timed_pass_count = 0;
		},
		async read_pass_times()
		{
			if (!copied_pass_count)
			{
				return null;
			}
			const copied_pass_names = pass_names.slice(0, copied_pass_count);
			const copied_bytes = copied_pass_count * k_bytes_per_pass;
			copied_pass_count = 0;
			const { readback_buffer } = timestamp_storage;
			await readback_buffer.mapAsync(GPUMapMode.READ);
			const timestamps = new BigUint64Array(readback_buffer.getMappedRange(0, copied_bytes)).slice();
			readback_buffer.unmap();
			const pass_times = measure_passes_without_overlap(copied_pass_names, timestamps);
			gpu_samples.push(pass_times.total);
			return pass_times;
		},
		end_frame({ frame_milliseconds, cpu_milliseconds, wasm_bytes, sum_gpu_bytes })
		{
			if (is_live)
			{
				frame_samples.push(frame_milliseconds);
				cpu_samples.push(cpu_milliseconds);
				if (performance.now() - samples_start_time > k_stats_refresh_milliseconds)
				{
					stats_panel.textContent = format_live_stats(wasm_bytes, sum_gpu_bytes());
					reset_samples();
				}
			}
			draw_count = 0;
			triangle_count = 0;
		},
	};
}

const k_primary_button = 0;
const k_max_click_travel_pixels = 6;
const k_wheel_line_pixels = 16;
const k_wheel_meters_per_pixel = 0.7;
const k_trackpad_pinch_meters_per_pixel = 5;
const k_touch_pinch_meters_per_pixel = 3;

function has_modifier_key(event)
{
	return event.metaKey || event.ctrlKey || event.altKey;
}

function on_plain_click(link, action)
{
	link.addEventListener("click", (event) =>
	{
		const wants_browser_default = has_modifier_key(event) || event.shiftKey;
		if (wants_browser_default)
		{
			return;
		}
		event.preventDefault();
		action();
	});
}

function listen_for_look_and_pick(wasm, world, height_grid_slice, travel)
{
	const place_under_pointer = (event) => wasm.world_hover(world, ...height_grid_slice, event.clientX / canvas.clientWidth, event.clientY / canvas.clientHeight);
	let drag = null;

	canvas.addEventListener("pointerdown", (event) =>
	{
		if (!event.isPrimary || event.button !== k_primary_button)
		{
			return;
		}
		drag = { x: event.clientX, y: event.clientY, traveled_pixels: 0 };
		canvas.setPointerCapture(event.pointerId);
		wasm.world_hold_view(world);
	});
	canvas.addEventListener("pointermove", (event) =>
	{
		if (!event.isPrimary)
		{
			return;
		}
		if (!drag)
		{
			canvas.style.cursor = place_under_pointer(event) === k_no_place ? "" : "pointer";
			return;
		}
		const delta_x = event.clientX - drag.x;
		const delta_y = event.clientY - drag.y;
		drag = { x: event.clientX, y: event.clientY, traveled_pixels: drag.traveled_pixels + Math.hypot(delta_x, delta_y) };
		const look_direction = event.pointerType === "touch" ? -1 : 1;
		wasm.world_look(world, (look_direction * delta_x) / canvas.clientWidth, (look_direction * delta_y) / canvas.clientHeight);
	});
	canvas.addEventListener("pointerup", (event) =>
	{
		if (drag && drag.traveled_pixels < k_max_click_travel_pixels)
		{
			const place = place_under_pointer(event);
			if (place !== k_no_place)
			{
				travel(place);
			}
		}
		drag = null;
		wasm.world_release_view(world);
	});
	const cancel_drag = () =>
	{
		drag = null;
		wasm.world_hold_view(world);
		wasm.world_release_view(world);
	};
	canvas.addEventListener("pointercancel", cancel_drag);
	return cancel_drag;
}

function listen_for_push(wasm, world, cancel_drag)
{
	canvas.addEventListener("wheel", (event) =>
	{
		event.preventDefault();
		const is_trackpad_pinch = event.ctrlKey;
		const wheel_pixels = event.deltaY * (event.deltaMode === WheelEvent.DOM_DELTA_LINE ? k_wheel_line_pixels : 1);
		wasm.world_push(world, -wheel_pixels * (is_trackpad_pinch ? k_trackpad_pinch_meters_per_pixel : k_wheel_meters_per_pixel));
	}, { passive: false });

	let finger_spread = 0;
	const push_by_pinch = (event) =>
	{
		const [first_touch, second_touch] = event.touches;
		const new_spread = second_touch ? Math.hypot(first_touch.clientX - second_touch.clientX, first_touch.clientY - second_touch.clientY) : 0;
		if (new_spread && finger_spread)
		{
			cancel_drag();
			wasm.world_push(world, (new_spread - finger_spread) * k_touch_pinch_meters_per_pixel);
		}
		finger_spread = new_spread;
	};
	for (const event_type of ["touchstart", "touchmove", "touchend", "touchcancel"])
	{
		canvas.addEventListener(event_type, push_by_pinch, { passive: true });
	}
}

function listen_to_links(wasm, world, travel)
{
	const highlight = (place) => wasm.world_highlight(world, place);
	canvas.addEventListener("pointerleave", () => highlight(k_no_place));
	labels.forEach((label, place) =>
	{
		on_plain_click(label, () => travel(place));
		const header_link = document.querySelector(`header nav a[href="${label.getAttribute("href")}"]`);
		for (const link of [label, header_link])
		{
			link.addEventListener("pointerenter", () => highlight(place));
			link.addEventListener("pointerleave", () => highlight(k_no_place));
			link.addEventListener("focus", () =>
			{
				const is_keyboard_focus = link.matches(":focus-visible");
				if (is_keyboard_focus)
				{
					highlight(place);
				}
			});
			link.addEventListener("blur", () => highlight(k_no_place));
		}
	});
	for (const link of document.querySelectorAll('header nav a[href^="/"]'))
	{
		on_plain_click(link, () => open_page(link.href));
	}
}

const k_milliseconds_per_hour = 3600 * k_milliseconds_per_second;
const k_hours_per_day = 24;
const k_minutes_per_hour = 60;
const k_seconds_per_hour = 3600;
const k_real_time_refresh_milliseconds = 1000;
const k_noon_on_first_day_of_2000 = Date.UTC(2000, 0, 1, 12);
const k_chicago_clock = new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", hourCycle: "h23", hour: "numeric", minute: "numeric", second: "numeric" });

function chicago_hour(time)
{
	const { hour, minute, second } = Object.fromEntries(k_chicago_clock.formatToParts(time).map(({ type, value }) => [type, Number(value)]));
	return hour + minute / k_minutes_per_hour + second / k_seconds_per_hour;
}

function format_hour(clock_hour)
{
	const total_minutes = Math.floor(clock_hour * k_minutes_per_hour);
	const hour = Math.floor(total_minutes / k_minutes_per_hour) % k_hours_per_day;
	const minute = String(total_minutes % k_minutes_per_hour).padStart(2, "0");
	return `${hour % 12 || 12}:${minute} ${hour < 12 ? "am" : "pm"}`;
}

function listen_to_clock(wasm, world)
{
	const ruler = document.querySelector("#hour-ruler");
	const readout = document.querySelector(".clock output");
	const play_button = document.querySelector("#play-pause");
	const real_time_button = document.querySelector("#real-time");
	let is_dragging = false;
	let is_paused = false;
	let is_real_time = false;
	let next_real_time_refresh = 0;

	const set_real_time = (should_follow) =>
	{
		is_real_time = should_follow;
		next_real_time_refresh = 0;
		real_time_button.setAttribute("aria-pressed", should_follow);
	};
	const hold_or_release_day = () =>
	{
		if (is_paused)
		{
			wasm.world_hold_clock_hour(world, wasm.world_clock_hour(world));
		}
		else
		{
			wasm.world_release_day(world);
		}
	};
	const set_paused = (should_pause) =>
	{
		is_paused = should_pause;
		play_button.closest(".clock").classList.toggle("is-paused", should_pause);
		play_button.setAttribute("aria-label", should_pause ? "Play the day" : "Pause the day");
		hold_or_release_day();
	};
	const let_go = () =>
	{
		if (is_dragging)
		{
			is_dragging = false;
			hold_or_release_day();
		}
	};
	const on_button_click = (button, action) =>
	{
		button.addEventListener("click", (event) =>
		{
			action();
			const is_pointer_click = event.detail > 0;
			if (is_pointer_click)
			{
				button.blur();
			}
		});
	};
	ruler.addEventListener("input", () =>
	{
		is_dragging = true;
		set_real_time(false);
		wasm.world_hold_clock_hour(world, ruler.valueAsNumber);
	});
	ruler.addEventListener("change", let_go);
	for (const event_type of ["pointerup", "pointercancel"])
	{
		ruler.addEventListener(event_type, () =>
		{
			let_go();
			ruler.blur();
		});
	}
	on_button_click(play_button, () =>
	{
		set_real_time(false);
		set_paused(!is_paused);
	});
	on_button_click(real_time_button, () =>
	{
		set_paused(false);
		set_real_time(!is_real_time);
	});

	return function update_clock()
	{
		const now = Date.now();
		if (is_real_time && now >= next_real_time_refresh)
		{
			next_real_time_refresh = now + k_real_time_refresh_milliseconds;
			const days_since_2000 = (now - k_noon_on_first_day_of_2000) / (k_milliseconds_per_hour * k_hours_per_day);
			wasm.world_hold_real_time(world, days_since_2000, (now / k_milliseconds_per_hour) % k_hours_per_day, chicago_hour(now));
		}
		const clock_hour = wasm.world_clock_hour(world);
		if (!is_dragging)
		{
			ruler.value = clock_hour;
		}
		const time_text = format_hour(clock_hour);
		if (readout.value !== time_text)
		{
			readout.value = time_text;
			ruler.setAttribute("aria-valuetext", time_text);
		}
	};
}

function listen_for_input(wasm, world, height_grid_slice, travel)
{
	const cancel_drag = listen_for_look_and_pick(wasm, world, height_grid_slice, travel);
	listen_for_push(wasm, world, cancel_drag);
	listen_to_links(wasm, world, travel);
	for (const event_type of ["pointermove", "pointerdown", "wheel", "keydown", "focusin"])
	{
		addEventListener(event_type, () => wasm.world_note_visitor(world), { capture: true, passive: true });
	}

	const held_keys = new Set();
	addEventListener("keydown", (event) =>
	{
		const is_for_control = event.target.matches?.(".clock input, .clock button") && k_control_keys.includes(event.code);
		if (!has_modifier_key(event) && !is_for_control)
		{
			held_keys.add(event.code);
		}
	});
	addEventListener("keyup", (event) => held_keys.delete(event.code));
	addEventListener("blur", () => held_keys.clear());

	popup.addEventListener("click", (event) =>
	{
		const is_backdrop = event.target === popup;
		if (is_backdrop || event.target.closest("button"))
		{
			popup.close();
		}
	});
	popup.addEventListener("close", () =>
	{
		popup.querySelector("iframe").remove();
		held_keys.clear();
		if (history.state?.popup)
		{
			history.back();
		}
	});
	addEventListener("popstate", () => popup.close());
	return held_keys;
}

async function fetch_page_style()
{
	try
	{
		const response = await fetch(k_page_style_url);
		return response.ok ? response.text() : "";
	}
	catch
	{
		return "";
	}
}

const pending_page_style = fetch_page_style();

function first_path_segment(pathname)
{
	return pathname.split("/")[1];
}

function mark_current_section(page_frame)
{
	const current_section = first_path_segment(page_frame.contentWindow.location.pathname);
	for (const link of popup.querySelectorAll("nav a"))
	{
		link.toggleAttribute("aria-current", first_path_segment(link.pathname) === current_section);
	}
}

function forward_page_keys(page_frame)
{
	page_frame.contentWindow.addEventListener("keydown", (event) =>
	{
		const is_stats_key = event.code === "Backquote" && !event.target.closest("input, textarea");
		if (event.key === "Escape")
		{
			popup.close();
		}
		else if (is_stats_key)
		{
			dispatchEvent(new KeyboardEvent("keydown", event));
		}
	});
}

function redirect_page_links(page_frame)
{
	page_frame.contentDocument.addEventListener("click", (event) =>
	{
		const link = event.target.closest("a[href]");
		if (!link)
		{
			return;
		}
		const is_world_link = link.origin === location.origin && ["/", "/index.html"].includes(link.pathname);
		const is_external_link = link.protocol.startsWith("http") && link.origin !== location.origin;
		if (is_world_link)
		{
			event.preventDefault();
			popup.close();
		}
		else if (is_external_link)
		{
			link.target = "_blank";
			link.rel = "noopener";
		}
	});
}

async function reveal_styled_page(page_frame)
{
	const page = page_frame.contentDocument;
	const uses_site_theme = page.querySelector('link[href*="markdeep_theme"]');
	if (uses_site_theme)
	{
		const style = document.createElement("style");
		style.textContent = await pending_page_style;
		page.head.append(style);
	}
	const is_still_current = page === page_frame.contentDocument;
	if (is_still_current)
	{
		page_frame.classList.add("is-loaded");
	}
}

function raise_stats_above_popup()
{
	if (stats_panel.matches(":popover-open"))
	{
		stats_panel.hidePopover();
		stats_panel.showPopover();
	}
}

function open_page(url)
{
	if (popup.open)
	{
		return;
	}
	const page_frame = document.createElement("iframe");
	page_frame.title = "Page";
	page_frame.name = "page-frame";
	page_frame.addEventListener("load", () =>
	{
		mark_current_section(page_frame);
		page_frame.contentWindow.addEventListener("pagehide", () => page_frame.classList.remove("is-loaded"));
		forward_page_keys(page_frame);
		redirect_page_links(page_frame);
		reveal_styled_page(page_frame);
	});
	page_frame.src = url;
	popup.append(page_frame);
	history.pushState({ popup: true }, "");
	popup.showModal();
	raise_stats_above_popup();
}

function show_fallback(reason)
{
	console.error(reason);
	document.body.classList.remove("is-live");
	popup.close();
	document.querySelector("#fallback").hidden = false;
}

start().catch(show_fallback);
