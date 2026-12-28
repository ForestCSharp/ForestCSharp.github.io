// The browser half of the world. Blood (world.wasm) owns the scene, camera and every draw.
// This file lends it WebGPU and passes input along.
// The map in city.bin.gz comes from data/build_city.py.

const PLACES = ["blog", "resume", "about"]; // Hancock, Sears, St. Regis: the order of PLACES in landmarks.blood.

const canvas = document.querySelector("#world");
const labels = PLACES.map((name) => document.querySelector(`[data-place="${name}"]`));
const popup = document.querySelector("#page");
const still = matchMedia("(prefers-reduced-motion: reduce)");

async function start() {
	const adapter = await navigator.gpu?.requestAdapter();
	if (!adapter) {
		throw new Error("WebGPU is not available.");
	}
	const timed = adapter.features.has("timestamp-query");
	const device = await adapter.requestDevice({ requiredFeatures: timed ? ["timestamp-query"] : [] });
	device.lost.then(showFallback);
	device.addEventListener("uncapturederror", (event) => console.error(event.error.message));

	const context = canvas.getContext("webgpu");
	context.configure({ device, format: "bgra8unorm", alphaMode: "opaque" });

	const handles = [null]; // Handle 0 is the canvas, filled in as each frame needs it.
	const sizes = new Map(); // The bytes of each buffer and texture, because browsers do not tell.
	const stats = createStats(device, timed);
	let reading = null; // The GPU times of the latest frame, once they arrive.
	let encoder = null;
	let pass = null;
	const entries = new Map(); // The vertex shader of each pipeline, to tell /?flythru what is drawn.
	let left = []; // The vertex shaders whose draws it leaves out.
	let skipping = false;

	let wasm;
	const text = (at, length) => new TextDecoder().decode(new Uint8Array(wasm.memory.buffer, at, length));
	const describe = (at, length) =>
		JSON.parse(text(at, length), (_, value) => (value && typeof value === "object" && "ref" in value ? handles[value.ref] : value));

	const unzip = async (path) => {
		const response = await fetch(path);
		if (!response.ok) {
			throw new Error(`The request for ${path} failed with ${response.status}.`);
		}
		return new Uint8Array(await new Response(response.body.pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());
	};
	const map = unzip("/world/city.bin.gz");
	const { instance } = await WebAssembly.instantiateStreaming(fetch("/world/world.wasm"), {
		env: {
			gpu_create(kind, kindLength, at, length) {
				const description = describe(at, length);
				const handle = handles.push(device[text(kind, kindLength)](description)) - 1;
				entries.set(handle, description.vertex?.entryPoint);
				if (description.size) {
					sizes.set(handle, bytesOf(description));
				}
				return handle;
			},
			gpu_view: (texture) => handles.push(handles[texture].createView()) - 1,
			gpu_destroy(handle) {
				handles[handle].destroy?.(); // Views have nothing to destroy.
				handles[handle] = null;
				sizes.delete(handle);
			},
			gpu_write: (buffer, offset, at, length) => device.queue.writeBuffer(handles[buffer], offset, wasm.memory.buffer, at, length * 4),
			gpu_write_words: (buffer, at, length) => device.queue.writeBuffer(handles[buffer], 0, wasm.memory.buffer, at, length * 2),
			gpu_begin_pass(at, length) {
				encoder ??= device.createCommandEncoder();
				handles[0] = context.getCurrentTexture().createView();
				const description = describe(at, length);
				pass = encoder.beginRenderPass({ ...description, ...stats.pass(description.label) });
			},
			gpu_set_pipeline(pipeline) {
				skipping = left.includes(entries.get(pipeline));
				pass.setPipeline(handles[pipeline]);
			},
			gpu_set_bind_group: (slot, group) => pass.setBindGroup(slot, handles[group]),
			gpu_set_vertex_buffer: (slot, buffer) => pass.setVertexBuffer(slot, handles[buffer]),
			gpu_draw: (vertices, instances, firstVertex, firstInstance) => {
				if (skipping) {
					return;
				}
				pass.draw(vertices, instances, firstVertex, firstInstance);
				stats.draw((vertices * instances) / 3);
			},
			gpu_end_pass: () => pass.end(),
			gpu_submit() {
				stats.resolve(encoder);
				device.queue.submit([encoder.finish()]);
				encoder = null;
				reading = stats.read();
			},
			page_label(place, x, y, visible) {
				labels[place].hidden = !visible || x < 0 || x > 1;
				// Stay above the tower, but keep the whole label on screen.
				labels[place].style.translate = `clamp(8px, ${x * canvas.clientWidth}px - 50%, 100vw - 100% - 8px) calc(${y * canvas.clientHeight}px - 100%)`;
			},
			page_open: (place) => openPage(labels[place].href),
		},
	});
	wasm = instance.exports;
	wasm.__wasm_call_ctors?.();

	const allocate = (bytes) => {
		const at = wasm.blood_alloc(bytes, 16) >>> 0;
		if (!at) {
			throw new Error("Could not allocate the world.");
		}
		return at;
	};
	const city = await map;
	const world = allocate(wasm.world_size());
	const grid = [allocate(wasm.world_grid_len() * 4), wasm.world_grid_len()]; // A slice: address and length.
	const cityAt = allocate(city.length);
	new Uint8Array(wasm.memory.buffer).set(city, cityAt);
	wasm.world_init(world, ...grid, cityAt, city.length / 2);
	wasm.blood_free(cityAt, city.length);

	const travel = (place) => (still.matches ? openPage(labels[place].href) : wasm.world_travel(world, ...grid, place));
	const keys = listen(wasm, world, grid, travel);

	const limit = device.limits.maxTextureDimension2D;
	/** Size the picture, at `scale` of full resolution. Draw straight after, because resizing clears it. */
	const fit = (scale) => {
		const full = Math.min(devicePixelRatio, 2);
		const ratio = Math.max(full * scale, Math.min(full, 0.7)); // Coarser than this is hard to look at.
		const width = Math.min(Math.round(canvas.clientWidth * ratio), limit);
		const height = Math.min(Math.round(canvas.clientHeight * ratio), limit);
		if (width !== canvas.width || height !== canvas.height) {
			canvas.width = width;
			canvas.height = height;
			wasm.world_resize(world, width, height);
		}
	};

	document.body.classList.add("is-live");
	// The rest of the city turns up tile by tile, nothing waits for it.
	const settled = addRing(unzip, allocate, wasm, world).catch(console.error);
	if (new URLSearchParams(location.search).has("flythru")) {
		await settled;
		await flyThru({
			length: wasm.world_flythru_length(),
			setUp(scale, without) {
				fit(scale);
				left = without;
			},
			draw(seconds) {
				wasm.world_flythru(world, seconds);
				wasm.world_frame(world, ...grid, 0, 0, 0, 0, 0, 1);
				return reading;
			},
			idle: () => device.queue.onSubmittedWorkDone(),
			stats,
		});
		left = [];
	}

	let last = performance.now();
	requestAnimationFrame(function draw(now) {
		const held = (...codes) => Number(!popup.open && codes.some((code) => keys.has(code)));
		const began = performance.now();
		const elapsed = (now - last) / 1000;
		fit(wasm.world_pace(world, elapsed));
		wasm.world_frame(
			world,
			...grid,
			elapsed,
			still.matches ? 0 : 1,
			held("KeyW", "ArrowUp") - held("KeyS", "ArrowDown"),
			held("KeyD", "ArrowRight") - held("KeyA", "ArrowLeft"),
			held("KeyE", "Space") - held("KeyQ"),
			held("ShiftLeft", "ShiftRight") ? 4 : 1,
		);
		stats.frame(now - last, performance.now() - began, wasm.memory.buffer.byteLength, sizes);
		last = now;
		requestAnimationFrame(draw);
	});
}

async function addRing(unzip, allocate, wasm, world) {
	const ring = await unzip("/world/ring.bin.gz");
	const at = allocate(ring.length);
	new Uint8Array(wasm.memory.buffer).set(ring, at);
	let next = 0;
	do {
		next = wasm.world_add_blocks(world, at, ring.length / 2, next);
		await new Promise(requestAnimationFrame);
	} while (next);
	wasm.blood_free(at, ring.length);
}

/**
 * The benchmark behind /?flythru. Every run draws the same frames, one straight after another:
 * waiting for the display would let the GPU slow its clock and blur the timings.
 * Then it flies again, faster, leaving something out each time to find what the scene pass spends.
 */
async function flyThru({ length, setUp, draw, idle, stats }) {
	const RATE = 60;
	const PARTS = { city: "scene_vs", ring: "block_vs", trees: "tree_vs", cars: "car_vs" };
	const TESTS = [
		["all", 1, []],
		["half size", 0.5, []],
		...Object.entries(PARTS).map(([name, entry]) => [`no ${name}`, 1, [entry]]),
		["only sky", 1, Object.values(PARTS)],
		["all again", 1, []], // Slower than the first "all" means the device is getting hot.
	];
	const LEGS = ["lake", "shore", "river", "loop"];
	const middle = (list, part = 0.5) => list.toSorted((a, b) => a - b)[Math.floor((list.length - 1) * part)];
	/** Draw every `step`th frame. The first second only warms up. */
	const fly = async (step) => {
		const frames = [];
		for (let i = -60; i <= length * RATE; i += step) {
			const began = performance.now();
			const reading = draw(Math.max(i, 0) / RATE);
			const cpu = performance.now() - began;
			const passes = await reading;
			await idle();
			if (i >= 0) {
				// Without GPU timers, the wait for the frame has to do.
				frames.push({ cpu, passes, gpu: passes?.total ?? performance.now() - began });
			}
		}
		return frames;
	};
	stats.record(true);
	setUp(1, []); // Always all of it, or runs could not be compared.
	const size = `${canvas.width}x${canvas.height}`;
	const frames = await fly(1);
	const tests = {};
	for (const [name, scale, without] of TESTS) {
		stats.show(`flythru, now testing: ${name}`);
		setUp(scale, without);
		tests[name] = middle((await fly(6)).map((frame) => frame.passes?.scene ?? frame.gpu));
	}
	stats.record(false);

	const gpu = frames.map((frame) => frame.gpu);
	const names = [...new Set(frames.flatMap((frame) => Object.keys(frame.passes ?? {})))].filter((name) => name !== "total");
	const result = {
		size,
		frames: frames.length,
		timer: frames[0].passes ? "gpu" : "wall clock",
		mean: gpu.reduce((sum, value) => sum + value, 0) / gpu.length,
		median: middle(gpu),
		p95: middle(gpu, 0.95),
		worst: Math.max(...gpu),
		cpu: middle(frames.map((frame) => frame.cpu)),
		legs: Object.fromEntries(LEGS.map((name, i) => [name, middle(gpu.slice((i * gpu.length) / LEGS.length, ((i + 1) * gpu.length) / LEGS.length))])),
		// Of the frames that have the pass.
		passes: Object.fromEntries(names.map((name) => [name, middle(frames.flatMap((frame) => frame.passes?.[name] ?? []))])),
		redraws: frames.filter((frame) => frame.passes?.shadows).length,
		tests,
	};
	console.log("flythru", JSON.stringify(result, (_, value) => (typeof value === "number" ? Math.round(value * 100) / 100 : value)));
	const row = ([name, value]) => `${name.padEnd(10)}${value.toFixed(2)} ms`;
	const { mean, median, p95, worst, cpu } = result;
	stats.show(
		[
			`flythru, ${result.frames} frames at ${result.size}`,
			`timed by ${result.timer}`,
			"",
			...Object.entries({ mean, median, p95, worst, cpu }).map(row),
			"",
			...Object.entries(result.legs).map(row),
			"",
			...Object.entries(result.passes).map(row),
			`shadows redrawn in ${result.redraws} frames`,
			"",
			"the scene pass, with parts left out",
			...Object.entries(tests).map(row),
		].join("\n"),
	);
}

const megabytes = (bytes) => (bytes / 2 ** 20).toFixed(0);

/** What a buffer or texture takes up, from its description. The driver may round up or compress. */
function bytesOf({ size, format, sampleCount = 1 }) {
	const pixel = { rgba16float: 8, depth32float: 4, rgba8unorm: 4, depth16unorm: 2 };
	return Array.isArray(size) ? size.reduce((a, b) => a * b) * pixel[format] * sampleCount : size;
}

/** The panel that ` shows and hides, and /?stats opens for phones. It measures nothing while hidden. */
function createStats(device, timed) {
	const panel = document.querySelector("#stats");
	const passes = 8; // A frame has 3, or 4 when the nearby shadows move.
	const queries = timed && device.createQuerySet({ type: "timestamp", count: passes * 2 });
	const resolved = timed && device.createBuffer({ size: passes * 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
	const readable = timed && device.createBuffer({ size: passes * 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
	let shown = false;
	let recording = false;
	let labels = [];
	let used = 0;
	let copied = 0;
	let draws = 0;
	let triangles = 0;
	let frames = [];
	let cpu = [];
	let gpu = [];
	let since = 0;

	const toggle = () => {
		shown = panel.togglePopover();
		panel.textContent = "Measuring…";
		[frames, cpu, gpu, since] = [[], [], [], performance.now()];
	};
	addEventListener("keydown", (event) => {
		if (event.code === "Backquote" && !event.repeat && !event.metaKey && !event.ctrlKey && !event.altKey) {
			toggle();
		}
	});
	if (new URLSearchParams(location.search).has("stats")) {
		toggle();
	}

	const mean = (list) => list.reduce((sum, value) => sum + value, 0) / list.length;
	return {
		record(on) {
			recording = on;
		},
		/** Hold a finished report on the panel until ` hides it. */
		show(report) {
			shown = false;
			panel.showPopover();
			panel.textContent = report;
		},
		pass(label) {
			if (!timed || !(shown || recording) || used === passes) {
				return {};
			}
			labels[used] = label;
			const at = used++ * 2;
			return { timestampWrites: { querySet: queries, beginningOfPassWriteIndex: at, endOfPassWriteIndex: at + 1 } };
		},
		draw(count) {
			draws++;
			triangles += count;
		},
		resolve(encoder) {
			// Skip frames while the last reading is still on its way back.
			if (used && readable.mapState === "unmapped") {
				encoder.resolveQuerySet(queries, 0, used * 2, resolved, 0);
				encoder.copyBufferToBuffer(resolved, 0, readable, 0, used * 16);
				copied = used;
			}
			used = 0;
		},
		/** Answers the milliseconds of each pass, and of them all as `total`. */
		async read() {
			if (!copied) {
				return null;
			}
			const count = copied * 2;
			const names = labels.slice(0, copied);
			copied = 0;
			await readable.mapAsync(GPUMapMode.READ);
			const times = new BigUint64Array(readable.getMappedRange(0, count * 8)).slice();
			readable.unmap();
			const starts = times.filter((_, i) => i % 2 === 0).sort();
			const ends = times.filter((_, i) => i % 2 === 1).sort();
			// Passes overlap on some GPUs, so count each from when the one before it finished.
			const spent = {};
			let finished = 0n;
			names.forEach((name, i) => {
				const [start, end] = [times[i * 2], times[i * 2 + 1]];
				spent[name] = Math.max(Number(end - (start > finished ? start : finished)) / 1e6, 0);
				finished = end > finished ? end : finished;
			});
			spent.total = Number(ends.at(-1) - starts[0]) / 1e6;
			gpu.push(spent.total);
			return spent;
		},
		frame(elapsed, busy, memory, sizes) {
			if (shown) {
				frames.push(elapsed);
				cpu.push(busy);
				if (performance.now() - since > 500) {
					const held = [...sizes.values()].reduce((sum, bytes) => sum + bytes, 0);
					panel.textContent = [
						`${(1000 / mean(frames)).toFixed(0)} fps`,
						`frame  ${mean(frames).toFixed(1)} ms, worst ${Math.max(...frames).toFixed(1)}`,
						`cpu    ${mean(cpu).toFixed(1)} ms`,
						`gpu    ${gpu.length ? `${mean(gpu).toFixed(1)} ms` : "not available"}`,
						`draws  ${draws}`,
						`tris   ${(triangles / 1e6).toFixed(2)} M`,
						`size   ${canvas.width} × ${canvas.height}, ${((100 * canvas.width) / canvas.clientWidth / Math.min(devicePixelRatio, 2)).toFixed(0)}%`,
						`memory ${megabytes(memory + held)} MB`,
						`  gpu  ${megabytes(held)} MB`,
						`  wasm ${megabytes(memory)} MB`,
					].join("\n");
					[frames, cpu, gpu, since] = [[], [], [], performance.now()];
				}
			}
			draws = 0;
			triangles = 0;
		},
	};
}

/** Wire up pointer, label and keyboard input. Returns the set of held keys. */
function listen(wasm, world, grid, travel) {
	const at = (event) => [event.clientX / canvas.clientWidth, event.clientY / canvas.clientHeight];
	let drag = null;

	canvas.addEventListener("pointerdown", (event) => {
		if (!event.isPrimary || event.button !== 0) {
			return;
		}
		drag = { x: event.clientX, y: event.clientY, moved: 0 };
		canvas.setPointerCapture(event.pointerId);
	});
	canvas.addEventListener("pointermove", (event) => {
		if (!event.isPrimary) {
			return;
		}
		if (!drag) {
			canvas.style.cursor = wasm.world_hover(world, ...grid, ...at(event)) < 0 ? "" : "pointer";
			return;
		}
		const x = event.clientX - drag.x;
		const y = event.clientY - drag.y;
		drag = { x: event.clientX, y: event.clientY, moved: drag.moved + Math.hypot(x, y) };
		const way = event.pointerType === "touch" ? -1 : 1; // A finger pulls the scene along, a mouse turns the camera.
		wasm.world_look(world, (way * x) / canvas.clientWidth, (way * y) / canvas.clientHeight);
	});
	canvas.addEventListener("pointerup", (event) => {
		if (drag && drag.moved < 6) {
			const place = wasm.world_hover(world, ...grid, ...at(event));
			if (place >= 0) {
				travel(place);
			}
		}
		drag = null;
	});
	canvas.addEventListener("pointercancel", () => (drag = null));

	// Scroll, or pinch on a trackpad or a touch screen, to fly forwards and back.
	canvas.addEventListener(
		"wheel",
		(event) => {
			event.preventDefault();
			const pixels = event.deltaY * (event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : 1);
			wasm.world_push(world, -pixels * (event.ctrlKey ? 5 : 0.7));
		},
		{ passive: false },
	);
	let spread = 0;
	const fingers = (event) => {
		const [a, b] = event.touches;
		const now = b ? Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) : 0;
		if (now && spread) {
			drag = null;
			wasm.world_push(world, (now - spread) * 3);
		}
		spread = now;
	};
	for (const type of ["touchstart", "touchmove", "touchend", "touchcancel"]) {
		canvas.addEventListener(type, fingers, { passive: true });
	}

	const onClick = (link, action) =>
		link.addEventListener("click", (event) => {
			// Leave "open in a new tab" to the browser.
			if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
				return;
			}
			event.preventDefault();
			action();
		});
	labels.forEach((label, place) => onClick(label, () => travel(place)));

	const highlight = (place) => wasm.world_highlight(world, place);
	canvas.addEventListener("pointerleave", () => highlight(-1));
	labels.forEach((label, place) => {
		for (const link of [label, document.querySelector(`header nav a[href="${label.getAttribute("href")}"]`)]) {
			link.addEventListener("pointerenter", () => highlight(place));
			link.addEventListener("pointerleave", () => highlight(-1));
			// Only for keyboards: closing the popup also puts focus back on the link.
			link.addEventListener("focus", () => link.matches(":focus-visible") && highlight(place));
			link.addEventListener("blur", () => highlight(-1));
		}
	});
	for (const link of document.querySelectorAll('header nav a[href^="/"]')) {
		onClick(link, () => openPage(link.href));
	}

	popup.addEventListener("click", (event) => {
		// Only the backdrop and the button are outside the frame.
		if (event.target === popup || event.target.closest("button")) {
			popup.close();
		}
	});
	popup.addEventListener("close", () => {
		popup.querySelector("iframe").remove();
		keys.clear();
		if (history.state?.popup) {
			history.back();
		}
	});
	addEventListener("popstate", () => popup.close());

	const keys = new Set();
	addEventListener("keydown", (event) => {
		if (!event.metaKey && !event.ctrlKey && !event.altKey) {
			keys.add(event.code);
		}
	});
	addEventListener("keyup", (event) => keys.delete(event.code));
	addEventListener("blur", () => keys.clear());
	return keys;
}

// Kept as text: Markdeep can rebuild a page's <head> late, which would drop a link's load event.
const pageStyle = fetch("/world/page.css").then((response) => (response.ok ? response.text() : "")).catch(() => "");

/** Show a page over the world. The browser's Back button closes it. */
function openPage(href) {
	if (popup.open) {
		return;
	}
	// A new frame each time, because changing `src` would add a history entry.
	const frame = document.createElement("iframe");
	frame.title = "Page";
	frame.name = "page-frame"; // The links in the popup's bar open here.
	frame.addEventListener("load", async () => {
		for (const link of popup.querySelectorAll("nav a")) {
			// A blog post counts as part of the blog.
			const here = frame.contentWindow.location.pathname.split("/")[1] === link.pathname.split("/")[1];
			link.toggleAttribute("aria-current", here);
		}
		// Hide the next page until it is styled too.
		frame.contentWindow.addEventListener("pagehide", () => frame.classList.remove("is-loaded"));
		frame.contentWindow.addEventListener("keydown", (event) => {
			if (event.key === "Escape") {
				popup.close();
			} else if (event.code === "Backquote" && !event.target.closest("input, textarea")) {
				dispatchEvent(new KeyboardEvent("keydown", event)); // For the stats.
			}
		});
		frame.contentDocument.addEventListener("click", (event) => {
			const link = event.target.closest("a[href]");
			if (!link) {
				return;
			}
			if (link.origin === location.origin && ["/", "/index.html"].includes(link.pathname)) {
				event.preventDefault(); // The world is already here, behind the popup.
				popup.close();
			} else if (link.protocol.startsWith("http") && link.origin !== location.origin) {
				link.target = "_blank"; // Other sites refuse to load in a frame.
				link.rel = "noopener";
			}
		});
		const page = frame.contentDocument;
		// The print version of the resume keeps its own look.
		if (page.querySelector('link[href*="markdeep_theme"]')) {
			const style = document.createElement("style");
			style.textContent = await pageStyle;
			page.head.append(style);
		}
		if (page === frame.contentDocument) {
			frame.classList.add("is-loaded");
		}
	});
	frame.src = href;
	popup.append(frame);
	history.pushState({ popup: true }, "");
	popup.showModal();
	// The newest thing in the browser's top layer is drawn last, so put the stats back over the popup.
	const stats = document.querySelector("#stats");
	if (stats.matches(":popover-open")) {
		stats.hidePopover();
		stats.showPopover();
	}
}

function showFallback(reason) {
	console.error(reason);
	document.body.classList.remove("is-live");
	popup.close();
	document.querySelector("#fallback").hidden = false;
}

start().catch(showFallback);
