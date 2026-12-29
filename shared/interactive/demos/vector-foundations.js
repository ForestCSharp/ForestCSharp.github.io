import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { create_button, create_range_control } from "../controls.js?v=20261229a";
import {
	add_help,
	dispose_scene,
	k_background_color,
	k_blue_color,
	k_default_aspect_ratio,
	k_green_color,
	k_grid_line_color,
	k_orange_color,
	k_viewer_far_plane,
	k_viewer_fov_degrees,
	k_viewer_near_plane,
	k_yellow_color,
	orbit_from_keyboard
} from "../scene-tools.js?v=20261229a";

const k_epsilon = 1e-5;
const k_default_camera_position = new THREE.Vector3(8, 6.5, 9);
const k_axis_colors = [0xff7b72, k_green_color, k_blue_color];
const k_result_color = 0x77d9ff;
const k_projection_color = 0xc59cff;
const k_origin = new THREE.Vector3();
const k_pale_color = 0xf4efe5;
const k_grid_axis_color = 0x51615d;
const k_faded_opacity = 0.72;
const k_basis_axis_length = 1.35;
const k_camera_target = new THREE.Vector3(0, 0.7, 0);
const k_camera_min_distance = 6;
const k_camera_max_distance = 24;
const k_fog_start = 16;
const k_fog_end = 34;
const k_grid_size = 14;
const k_grid_height = -0.015;
const k_origin_dot = { radius: 0.11, width_segments: 18, height_segments: 12 };
const k_arrow_head_length = { maximum: 0.32, fraction: 0.18 };
const k_arrow_head_width = { maximum: 0.16, fraction: 0.09 };
const k_component_names = ["x", "y", "z"];
const k_component_range = { min: -4, max: 4, step: 0.25, digits: 2 };
const k_component_label_fraction = 0.58;
const k_displayed_zero_threshold = 0.005;
const k_parallelogram_opacity = 0.1;
const k_residual_dash = { size: 0.14, gap: 0.09 };
const k_vertical_threshold = 0.9;
const k_angle_arc_radius = 1.05;
const k_angle_arc_min_segments = 8;
const k_angle_arc_max_segments = 28;
const k_initial_arrow_head = { length: 0.2, width: 0.1 };
const k_addition_default_a = new THREE.Vector3(2.5, 1.25, 0.75);
const k_addition_default_b = new THREE.Vector3(-0.5, 2.25, 1.5);
const k_dot_default_a = new THREE.Vector3(3, 2, 0.75);
const k_dot_default_b = new THREE.Vector3(-0.75, 2.5, 1.75);
const k_orbit_help = " · Drag to orbit · Arrow keys orbit when the canvas is focused";

function make_arrow(color, opacity = 1)
{
	const arrow = new THREE.ArrowHelper(new THREE.Vector3(1, 0, 0), k_origin, 1, color, k_initial_arrow_head.length, k_initial_arrow_head.width);
	if (opacity < 1)
	{
		arrow.traverse((object) =>
		{
			if (object.material)
			{
				object.material.transparent = true;
				object.material.opacity = opacity;
			}
		});
	}
	return arrow;
}

function set_arrow(arrow, vector, origin = k_origin, maximum_length = Infinity)
{
	const length = vector.length();
	arrow.visible = length > k_epsilon;
	arrow.position.copy(origin);
	if (!arrow.visible)
	{
		return;
	}

	const display_length = Math.min(length, maximum_length);
	arrow.setDirection(vector.clone().normalize());
	arrow.setLength(display_length, Math.min(k_arrow_head_length.maximum, display_length * k_arrow_head_length.fraction), Math.min(k_arrow_head_width.maximum, display_length * k_arrow_head_width.fraction));
}

function make_label(text, modifier)
{
	const label = document.createElement("span");
	label.className = `cg-demo__vector-label ${modifier}`;
	label.textContent = text;
	return label;
}

function make_legend(items)
{
	const legend = document.createElement("div");
	legend.className = "cg-demo__legend";
	for (const item of items)
	{
		const entry = document.createElement("span");
		const swatch = document.createElement("i");
		swatch.className = `cg-demo__swatch cg-demo__swatch--${item.swatch}`;
		entry.append(swatch, document.createTextNode(item.label));
		legend.append(entry);
	}
	return legend;
}

function make_metrics(context, entries)
{
	const metrics = document.createElement("div");
	metrics.className = "cg-demo__metrics";
	metrics.setAttribute("role", "status");
	metrics.setAttribute("aria-live", "polite");
	const outputs = entries.map(() => document.createElement("span"));
	metrics.append(...outputs);
	context.controls.append(metrics);
	return outputs;
}

function format_number(value)
{
	return Math.abs(value) < k_displayed_zero_threshold ? "0.00" : value.toFixed(2);
}

function format_vector(vector)
{
	return `[${format_number(vector.x)}, ${format_number(vector.y)}, ${format_number(vector.z)}]`;
}

function create_environment(context, { show_world_axes = true } = {})
{
	const scene = new THREE.Scene();
	scene.background = new THREE.Color(k_background_color);
	scene.fog = new THREE.Fog(k_background_color, k_fog_start, k_fog_end);

	const camera = new THREE.PerspectiveCamera(k_viewer_fov_degrees, k_default_aspect_ratio, k_viewer_near_plane, k_viewer_far_plane);
	camera.position.copy(k_default_camera_position);
	camera.lookAt(k_camera_target);

	const orbit_controls = new OrbitControls(camera, context.canvas);
	orbit_controls.target.copy(k_camera_target);
	orbit_controls.enableDamping = false;
	orbit_controls.enablePan = false;
	orbit_controls.minDistance = k_camera_min_distance;
	orbit_controls.maxDistance = k_camera_max_distance;

	const grid = new THREE.GridHelper(k_grid_size, k_grid_size, k_grid_axis_color, k_grid_line_color);
	grid.position.y = k_grid_height;
	scene.add(grid);

	const origin = new THREE.Mesh(
		new THREE.SphereGeometry(k_origin_dot.radius, k_origin_dot.width_segments, k_origin_dot.height_segments),
		new THREE.MeshBasicMaterial({ color: k_pale_color })
	);
	scene.add(origin);

	if (show_world_axes)
	{
		k_axis_colors.forEach((color, index) =>
		{
			const axis = new THREE.Vector3().setComponent(index, k_basis_axis_length);
			const arrow = make_arrow(color, k_faded_opacity);
			set_arrow(arrow, axis);
			scene.add(arrow);
		});
	}

	let orbit_callback = () => context.invalidate();
	function handle_orbit_change()
	{
		orbit_callback();
	}

	function handle_keyboard(event)
	{
		orbit_from_keyboard(event, camera, orbit_controls);
	}

	function position_label(label, point, width, height)
	{
		const projected = point.clone().project(camera);
		const is_visible = projected.z > -1 && projected.z < 1;
		label.hidden = !is_visible;
		if (!is_visible)
		{
			return;
		}
		label.style.left = `${(projected.x * 0.5 + 0.5) * width}px`;
		label.style.top = `${(-projected.y * 0.5 + 0.5) * height}px`;
	}

	function reset_camera()
	{
		camera.position.copy(k_default_camera_position);
		orbit_controls.target.copy(k_camera_target);
		camera.lookAt(k_camera_target);
		orbit_controls.update();
	}

	orbit_controls.addEventListener("change", handle_orbit_change);
	context.canvas.addEventListener("keydown", handle_keyboard);

	return {
		scene,
		camera,
		orbit_controls,
		position_label,
		reset_camera,
		set_orbit_callback(callback)
		{
			orbit_callback = callback;
		},
		resize(size)
		{
			if (size.width > 0 && size.height > 0)
			{
				camera.aspect = size.width / size.height;
				camera.updateProjectionMatrix();
				context.invalidate();
			}
		},
		render(frame)
		{
			const { renderer, buffer_width, buffer_height } = frame;
			renderer.setScissorTest(false);
			renderer.setViewport(0, 0, buffer_width, buffer_height);
			renderer.clear(true, true, true);
			renderer.render(scene, camera);
		},
		dispose()
		{
			context.canvas.removeEventListener("keydown", handle_keyboard);
			orbit_controls.removeEventListener("change", handle_orbit_change);
			orbit_controls.dispose();
			dispose_scene(scene);
		}
	};
}

function add_vector_controls(context, component_controls, key, vector_label, get_vector, update_scene)
{
	for (const component_name of k_component_names)
	{
		component_controls[key][component_name] = create_range_control(context.controls, {
			label: `${vector_label}[${component_name}]`,
			...k_component_range,
			value: get_vector()[component_name],
			on_input(value)
			{
				get_vector()[component_name] = value;
				update_scene(false);
			}
		});
	}
}

function describe_relation(dot, angle)
{
	if (!Number.isFinite(angle))
	{
		return "undefined (one vector is zero)";
	}
	if (Math.abs(dot) < k_displayed_zero_threshold)
	{
		return "perpendicular";
	}
	return dot > 0 ? "pointing generally together" : "pointing generally apart";
}

function create_basis_demo(context)
{
	context.controls.classList.add("cg-demo__controls--vectors", "cg-demo__controls--basis");
	const environment = create_environment(context, { show_world_axes: false });
	const { scene } = environment;
	const default_vector = new THREE.Vector3(3, 2, 2);
	const state = { vector: default_vector.clone() };
	const components = new THREE.Vector3();
	const axis = new THREE.Vector3();
	const component_vectors = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
	const component_label_points = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];

	const basis_arrows = k_axis_colors.map((color) => make_arrow(color, k_faded_opacity));
	const component_arrows = k_axis_colors.map((color) => make_arrow(color));
	const vector_arrow = make_arrow(k_yellow_color);
	scene.add(...basis_arrows, ...component_arrows, vector_arrow);

	const basis_label = document.createElement("span");
	basis_label.className = "cg-demo__view-label";
	const legend = make_legend([
		{ swatch: "a", label: "v" },
		{ swatch: "x", label: "v[x] x̂" },
		{ swatch: "y", label: "v[y] ŷ" },
		{ swatch: "z", label: "v[z] ẑ" }
	]);
	const vector_label = make_label("v", "cg-demo__vector-label--a");
	const component_labels = [
		make_label("v[x] x̂", "cg-demo__vector-label--x"),
		make_label("v[y] ŷ", "cg-demo__vector-label--y"),
		make_label("v[z] ẑ", "cg-demo__vector-label--z")
	];
	context.overlay.append(basis_label, legend, vector_label, ...component_labels);

	const component_controls = { vector: {} };
	let vector_metric;
	let magnitude_metric;
	let construction_metric;

	function sync_controls()
	{
		component_controls.vector.x.set_value(state.vector.x);
		component_controls.vector.y.set_value(state.vector.y);
		component_controls.vector.z.set_value(state.vector.z);
	}

	function update_scene(sync = true)
	{
		components.copy(state.vector);
		const component_values = [components.x, components.y, components.z];
		const cursor = new THREE.Vector3();

		for (let index = 0; index < 3; index += 1)
		{
			axis.set(0, 0, 0).setComponent(index, 1);
			set_arrow(basis_arrows[index], axis.clone().multiplyScalar(k_basis_axis_length));
			component_vectors[index].copy(axis).multiplyScalar(component_values[index]);
			component_label_points[index].copy(cursor).addScaledVector(component_vectors[index], k_component_label_fraction);
			set_arrow(component_arrows[index], component_vectors[index], cursor);
			cursor.add(component_vectors[index]);
		}

		set_arrow(vector_arrow, state.vector);
		basis_label.textContent = "World basis";
		vector_metric.textContent = `v = ${format_vector(components)} in this basis`;
		magnitude_metric.textContent = `|v| = ${format_number(state.vector.length())}`;
		construction_metric.textContent = "v = v[x] x̂ + v[y] ŷ + v[z] ẑ";

		if (sync)
		{
			sync_controls();
		}
		context.invalidate();
	}

	for (const component_name of k_component_names)
	{
		component_controls.vector[component_name] = create_range_control(context.controls, {
			label: `v[${component_name}]`,
			...k_component_range,
			value: default_vector[component_name],
			on_input(value)
			{
				state.vector[component_name] = value;
				update_scene(false);
			}
		});
	}

	create_button(context.controls, "Reset", () =>
	{
		state.vector.copy(default_vector);
		environment.reset_camera();
		update_scene(true);
	});

	[vector_metric, magnitude_metric, construction_metric] = make_metrics(context, ["vector", "magnitude", "construction"]);
	add_help(context, `Change the coefficients to rebuild v from the three basis directions${k_orbit_help}`);
	update_scene(true);

	return {
		resize: (size) => environment.resize(size),
		render(frame)
		{
			environment.render(frame);
			environment.position_label(vector_label, state.vector, frame.width, frame.height);
			component_labels.forEach((label, index) =>
			{
				label.hidden = component_vectors[index].lengthSq() < k_epsilon;
				if (!label.hidden)
				{
					environment.position_label(label, component_label_points[index], frame.width, frame.height);
				}
			});
		},
		dispose: () => environment.dispose()
	};
}

function create_addition_demo(context)
{
	context.controls.classList.add("cg-demo__controls--vectors");
	const environment = create_environment(context);
	const { scene } = environment;
	const state = { vector_a: k_addition_default_a.clone(), vector_b: k_addition_default_b.clone() };
	const sum = new THREE.Vector3();
	const vector_a_arrow = make_arrow(k_yellow_color);
	const vector_b_arrow = make_arrow(k_orange_color);
	const translated_b_arrow = make_arrow(k_orange_color, k_faded_opacity);
	const sum_arrow = make_arrow(k_result_color);
	scene.add(vector_a_arrow, vector_b_arrow, translated_b_arrow, sum_arrow);

	const parallelogram_geometry = new THREE.BufferGeometry();
	parallelogram_geometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array(12), 3));
	parallelogram_geometry.setIndex([0, 1, 2, 0, 2, 3]);
	const parallelogram = new THREE.Mesh(
		parallelogram_geometry,
		new THREE.MeshBasicMaterial({
			color: k_result_color,
			transparent: true,
			opacity: k_parallelogram_opacity,
			depthWrite: false,
			side: THREE.DoubleSide
		})
	);
	scene.add(parallelogram);

	const legend = make_legend([
		{ swatch: "a", label: "A" },
		{ swatch: "b", label: "B (translated copy is faded)" },
		{ swatch: "sum", label: "A + B" }
	]);
	const label_a = make_label("A", "cg-demo__vector-label--a");
	const label_b = make_label("B", "cg-demo__vector-label--b");
	const label_sum = make_label("A + B", "cg-demo__vector-label--sum");
	context.overlay.append(legend, label_a, label_b, label_sum);

	let sum_metric;
	let magnitude_metric;
	const component_controls = { vector_a: {}, vector_b: {} };

	function sync_controls()
	{
		for (const key of ["vector_a", "vector_b"])
		{
			for (const component_name of k_component_names)
			{
				component_controls[key][component_name].set_value(state[key][component_name]);
			}
		}
	}

	function update_scene(sync = true)
	{
		sum.copy(state.vector_a).add(state.vector_b);
		set_arrow(vector_a_arrow, state.vector_a);
		set_arrow(vector_b_arrow, state.vector_b);
		set_arrow(translated_b_arrow, state.vector_b, state.vector_a);
		set_arrow(sum_arrow, sum);

		const positions = parallelogram_geometry.attributes.position.array;
		[k_origin, state.vector_a, sum, state.vector_b].forEach((point, index) =>
		{
			positions[index * 3] = point.x;
			positions[index * 3 + 1] = point.y;
			positions[index * 3 + 2] = point.z;
		});
		parallelogram_geometry.attributes.position.needsUpdate = true;
		parallelogram_geometry.computeBoundingSphere();
		sum_metric.textContent = `A + B = ${format_vector(sum)}`;
		magnitude_metric.textContent = `|A + B| = ${format_number(sum.length())}`;
		if (sync)
		{
			sync_controls();
		}
		context.invalidate();
	}

	add_vector_controls(context, component_controls, "vector_a", "A", () => state.vector_a, update_scene);
	create_button(context.controls, "Reset", () =>
	{
		state.vector_a.copy(k_addition_default_a);
		state.vector_b.copy(k_addition_default_b);
		environment.reset_camera();
		update_scene(true);
	});
	add_vector_controls(context, component_controls, "vector_b", "B", () => state.vector_b, update_scene);
	[sum_metric, magnitude_metric] = make_metrics(context, ["sum", "magnitude"]);
	add_help(context, `Move A and B; the faded copy of B completes the head-to-tail sum${k_orbit_help}`);
	update_scene(true);

	return {
		resize: (size) => environment.resize(size),
		render(frame)
		{
			environment.render(frame);
			environment.position_label(label_a, state.vector_a, frame.width, frame.height);
			environment.position_label(label_b, state.vector_b, frame.width, frame.height);
			environment.position_label(label_sum, sum, frame.width, frame.height);
		},
		dispose: () => environment.dispose()
	};
}

function create_dot_product_demo(context)
{
	context.controls.classList.add("cg-demo__controls--vectors");
	const environment = create_environment(context);
	const { scene } = environment;
	const state = { vector_a: k_dot_default_a.clone(), vector_b: k_dot_default_b.clone() };
	const projection = new THREE.Vector3();
	const vector_a_arrow = make_arrow(k_yellow_color);
	const vector_b_arrow = make_arrow(k_orange_color);
	const projection_arrow = make_arrow(k_projection_color);
	scene.add(vector_a_arrow, vector_b_arrow, projection_arrow);

	const residual_geometry = new THREE.BufferGeometry().setFromPoints([k_origin, k_origin]);
	const residual_line = new THREE.Line(
		residual_geometry,
		new THREE.LineDashedMaterial({ color: k_projection_color, dashSize: k_residual_dash.size, gapSize: k_residual_dash.gap })
	);
	scene.add(residual_line);
	const angle_geometry = new THREE.BufferGeometry();
	angle_geometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array((k_angle_arc_max_segments + 1) * 3), 3));
	angle_geometry.setDrawRange(0, 0);
	const angle_line = new THREE.Line(
		angle_geometry,
		new THREE.LineBasicMaterial({ color: k_pale_color, transparent: true, opacity: k_faded_opacity })
	);
	scene.add(angle_line);

	const legend = make_legend([
		{ swatch: "a", label: "A" },
		{ swatch: "b", label: "B" },
		{ swatch: "projection", label: "proj_B(A)" }
	]);
	const label_a = make_label("A", "cg-demo__vector-label--a");
	const label_b = make_label("B", "cg-demo__vector-label--b");
	const label_projection = make_label("proj_B(A)", "cg-demo__vector-label--projection");
	context.overlay.append(legend, label_a, label_b, label_projection);

	let dot_metric;
	let angle_metric;
	let relation_metric;
	const component_controls = { vector_a: {}, vector_b: {} };
	const normal = new THREE.Vector3();
	const start = new THREE.Vector3();
	const angle_quaternion = new THREE.Quaternion();

	function sync_controls()
	{
		for (const key of ["vector_a", "vector_b"])
		{
			for (const component_name of k_component_names)
			{
				component_controls[key][component_name].set_value(state[key][component_name]);
			}
		}
	}

	function update_angle_arc(angle)
	{
		if (!Number.isFinite(angle))
		{
			angle_line.visible = false;
			return;
		}
		start.copy(state.vector_a).normalize();
		normal.crossVectors(state.vector_a, state.vector_b);
		if (normal.lengthSq() < k_epsilon)
		{
			normal.crossVectors(start, Math.abs(start.y) < k_vertical_threshold ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0));
		}
		normal.normalize();
		const segment_count = Math.max(k_angle_arc_min_segments, Math.ceil(k_angle_arc_max_segments * angle / Math.PI));
		const positions = angle_geometry.attributes.position.array;
		for (let index = 0; index <= segment_count; index += 1)
		{
			angle_quaternion.setFromAxisAngle(normal, angle * index / segment_count);
			const point = start.clone().applyQuaternion(angle_quaternion).multiplyScalar(k_angle_arc_radius);
			positions[index * 3] = point.x;
			positions[index * 3 + 1] = point.y;
			positions[index * 3 + 2] = point.z;
		}
		angle_geometry.attributes.position.needsUpdate = true;
		angle_geometry.setDrawRange(0, segment_count + 1);
		angle_geometry.computeBoundingSphere();
		angle_line.visible = true;
	}

	function update_scene(sync = true)
	{
		const length_a = state.vector_a.length();
		const length_b = state.vector_b.length();
		const dot = state.vector_a.dot(state.vector_b);
		const denominator = length_a * length_b;
		const angle = denominator > k_epsilon
			? Math.acos(THREE.MathUtils.clamp(dot / denominator, -1, 1))
			: NaN;

		set_arrow(vector_a_arrow, state.vector_a);
		set_arrow(vector_b_arrow, state.vector_b);
		if (state.vector_b.lengthSq() > k_epsilon)
		{
			projection.copy(state.vector_b).multiplyScalar(dot / state.vector_b.lengthSq());
		}
		else
		{
			projection.set(0, 0, 0);
		}
		set_arrow(projection_arrow, projection);

		const residual_positions = residual_geometry.attributes.position.array;
		residual_positions[0] = projection.x;
		residual_positions[1] = projection.y;
		residual_positions[2] = projection.z;
		residual_positions[3] = state.vector_a.x;
		residual_positions[4] = state.vector_a.y;
		residual_positions[5] = state.vector_a.z;
		residual_geometry.attributes.position.needsUpdate = true;
		residual_geometry.computeBoundingSphere();
		residual_line.computeLineDistances();
		residual_line.visible = state.vector_b.lengthSq() > k_epsilon;
		update_angle_arc(angle);

		dot_metric.textContent = `A · B = ${format_number(dot)}`;
		angle_metric.textContent = `angle = ${Number.isFinite(angle) ? `${THREE.MathUtils.radToDeg(angle).toFixed(1)}°` : "undefined"}`;
		relation_metric.textContent = describe_relation(dot, angle);
		if (sync)
		{
			sync_controls();
		}
		context.invalidate();
	}

	add_vector_controls(context, component_controls, "vector_a", "A", () => state.vector_a, update_scene);
	create_button(context.controls, "Reset", () =>
	{
		state.vector_a.copy(k_dot_default_a);
		state.vector_b.copy(k_dot_default_b);
		environment.reset_camera();
		update_scene(true);
	});
	add_vector_controls(context, component_controls, "vector_b", "B", () => state.vector_b, update_scene);
	[dot_metric, angle_metric, relation_metric] = make_metrics(context, ["dot", "angle", "relation"]);
	add_help(context, `Change A and B to compare alignment, angle, and projection${k_orbit_help}`);
	update_scene(true);

	return {
		resize: (size) => environment.resize(size),
		render(frame)
		{
			environment.render(frame);
			environment.position_label(label_a, state.vector_a, frame.width, frame.height);
			environment.position_label(label_b, state.vector_b, frame.width, frame.height);
			label_projection.hidden = projection.lengthSq() < k_epsilon;
			if (!label_projection.hidden)
			{
				environment.position_label(label_projection, projection, frame.width, frame.height);
			}
		},
		dispose: () => environment.dispose()
	};
}

const k_demo_factories = new Map([
	["vector-from-basis", create_basis_demo],
	["vector-addition", create_addition_demo],
	["vector-dot-product", create_dot_product_demo]
]);

export function create_demo(context)
{
	const name = context.host.getAttribute("demo");
	const create = k_demo_factories.get(name);
	if (!create)
	{
		throw new Error(`Unknown vector foundations demo: ${name}`);
	}
	return create(context);
}
